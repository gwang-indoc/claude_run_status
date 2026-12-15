import { atom, read, update } from 'claude-code'
import type { EngineInterface, ProcessSpawnChunk, ProcessSpawnResult, Register } from 'claude-code'

import type { BusyView } from '../types'
import { buildMessages, sendTelegram } from './telegram'

const IDLE: BusyView = { isBusy: false, frame: 0, agents: 0, isAwake: false }
const view = atom({ plugin: 'busy-dancer', key: 'view' } as const, IDLE)
// Whether this session's start has been reported. Session state, not a module
// variable: a reload runs session.start again, and that is not a restart.
const startSent = atom({ plugin: 'busy-dancer', key: 'startSent' } as const, false)

// She dances left and right, notes alternating.
export const FRAMES = ['💃 ♪    ', ' 💃 ♫   ', '  💃 ♪  ', '   💃 ♫ ', '  💃 ♪  ', ' 💃 ♫   ']
export const CAFFEINATE = ['caffeinate', '-d', '-i'] as const

const TICK_MS = 250
// agent.list is polled every Nth tick (once a second).
const AGENT_POLL_EVERY = 4
// `waiting` is a subagent held on background work it owns (a backgrounded
// shell, its own subagents): still working, just not mid-turn.
const BUSY_AGENT = new Set(['pending', 'running', 'waiting'])

type Child = AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>

// Module state; a reload starts it over (and kills the old caffeinate).
// Main-loop turns in flight, by turnId. Subagent turns also raise turn.start
// (with agentId); those are left to agent.list, or they'd never be removed.
const mainTurns = new Set<string>()
let agents = 0
let tick = 0
// Rows the band last had. A short terminal with a tall status line leaves it
// none, and the engine then draws nothing: the dancer moves to the status line.
let bandRows = 1
// The status line last sent; null until the first send. The engine keeps the
// line across a reload, so a fresh load can't assume it holds nothing.
let statusText: string | undefined | null = null
let caffeinate: Child | null = null
let stopTimer: (() => void) | null = null

// Telegram: where a finished run is reported, from the plugin's settings.
// An empty token or chat ID turns it off.
let telegram = { token: '', chatId: '', minMs: 60_000, notifyStart: true }
// The session folder's name, which heads the message.
let project = ''
// A run is one stretch of busy: from idle to busy and back. `runStart` is when
// it began (null while idle); `lastReply` the main conversation's latest answer
// in it (null until there is one).
let runStart: number | null = null
let lastReply: { answer: string; isAborted: boolean } | null = null
// When the run was first seen idle (null while busy). The run is over only
// once idle has held for IDLE_HOLD_MS: between a background agent finishing and
// Claude's follow-up turn starting nothing is busy, and that is not the end.
let idleSince: number | null = null
const IDLE_HOLD_MS = 2000

async function drain($: EngineInterface, child: Child) {
  // The loop is the child's life: drain it until it exits or we return() it.
  try {
    for await (const _ of child) {
      // caffeinate writes nothing
    }
  } catch (err) {
    $.ui.log(`busy-dancer: caffeinate failed: ${String(err)}`, { to: 'debug' })
  } finally {
    if (caffeinate === child) caffeinate = null
  }
}

function startCaffeinate($: EngineInterface) {
  const child: Child = $.process.spawn({ argv: CAFFEINATE })
  caffeinate = child
  void drain($, child)
}

function stopCaffeinate() {
  const child = caffeinate
  caffeinate = null
  void child?.return(undefined as never)
}

function label(v: BusyView) {
  const who = v.agents > 0 ? ` · ${v.agents} subagent${v.agents === 1 ? '' : 's'}` : ''
  const awake = v.isAwake ? ' · ☕ screen kept awake' : ''
  return `Claude is working${who}${awake}`
}

function setStatus($: EngineInterface, text: string | undefined) {
  if (text === statusText) return
  statusText = text
  $.ui.status(text)
}

async function pollAgents($: EngineInterface) {
  try {
    agents = (await $.agent.list()).filter(a => BUSY_AGENT.has(a.status)).length
  } catch {
    // keep the last count
  }
}

// Idle, with a run open: once idle has held, the run is over; report it.
async function settleRun($: EngineInterface) {
  if (runStart === null) {
    // No run (a reload mid-turn): a reply with no start has nothing to head it.
    lastReply = null
    return
  }
  const now = await $.clock.now()
  if (runStart === null) return
  if (idleSince === null) {
    idleSince = now
    return
  }
  if (now - idleSince < IDLE_HOLD_MS) return
  // The run ended when it went idle, not when the hold ran out.
  const durationMs = idleSince - runStart
  const reply = lastReply
  runStart = null
  lastReply = null
  idleSince = null
  if (reply === null || telegram.token === '' || telegram.chatId === '') return
  if (durationMs < telegram.minMs) return
  // Not awaited: Telegram being slow or down must never hold the tick.
  void sendTelegram($, telegram, buildMessages({ project, durationMs, ...reply }))
}

// Reports that Claude Code started: once a session, and only one a person is at.
async function announceStart($: EngineInterface, isInteractive: boolean) {
  if (!telegram.notifyStart || !isInteractive) return
  if (telegram.token === '' || telegram.chatId === '') return
  if (await read($, startSent)) return
  await update($, startSent, () => true)
  // Not awaited: Telegram being slow or down must never hold the start.
  void sendTelegram($, telegram, [`🚀 ${project} · Claude Code started`])
}

async function onTick($: EngineInterface) {
  tick += 1
  if (tick % AGENT_POLL_EVERY === 0) await pollAgents($)

  const isBusy = mainTurns.size > 0 || agents > 0
  if (isBusy) {
    idleSince = null
    if (runStart === null) runStart = await $.clock.now()
  } else {
    await settleRun($)
  }
  if (isBusy && caffeinate === null) startCaffeinate($)
  if (!isBusy && caffeinate !== null) stopCaffeinate()

  const current = await read($, view)
  if (!isBusy && !current.isBusy) return setStatus($, undefined)
  const next = isBusy ? { isBusy, frame: tick % FRAMES.length, agents, isAwake: caffeinate !== null } : IDLE
  await update($, view, () => next)
  setStatus($, isBusy && bandRows < 1 ? `${FRAMES[next.frame]} ${label(next)}` : undefined)
}

export const register: Register = (on, options) => {
  const minSeconds = Number(options.telegramMinSeconds ?? 300)
  telegram = {
    token: String(options.telegramBotToken ?? '').trim(),
    chatId: String(options.telegramChatId ?? '').trim(),
    minMs: (Number.isFinite(minSeconds) ? minSeconds : 60) * 1000,
    notifyStart: options.telegramNotifyStart !== false,
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    project = e.cwd.split('/').filter(Boolean).at(-1) ?? e.cwd
    stopTimer?.()
    const timer = $.clock.every(TICK_MS, () => void onTick($))
    stopTimer = () => timer.cancel()
    await announceStart($, e.isInteractive)
    return started
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurns.add(e.turnId)
      idleSince = null
      if (runStart === null) runStart = await $.clock.now()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      lastReply = { answer: e.answer, isAborted: e.isAborted }
      // Count the agents before letting go of the turn: one it started in its
      // last second is not in the polled count yet, and the run isn't over.
      await pollAgents($)
      mainTurns.delete(e.turnId)
    }
    return next(e)
  })

  on('session.end', ($, e, next) => {
    mainTurns.clear()
    agents = 0
    runStart = null
    lastReply = null
    idleSince = null
    stopCaffeinate()
    setStatus($, undefined)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandRows = e.props.maxRows
    const v = await read($, view)
    if (e.props.hasSurvey || !v.isBusy) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box>
        <Text color="magenta">{FRAMES[v.frame % FRAMES.length]}</Text>
        <Text dimColor>
          {' '}{label(v)}
        </Text>
      </Box>
    )
  })
}
