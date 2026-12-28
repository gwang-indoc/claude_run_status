import { atom, read, update } from 'claude-code'
import type { EngineInterface, ProcessSpawnChunk, ProcessSpawnResult, Register } from 'claude-code'

import type { BackgroundShell, BusyView } from '../types'
import { completedMessage, sendTelegram, startedMessage } from './telegram'

const IDLE: BusyView = { isBusy: false, frame: 0, agents: 0, shells: 0, isAwake: false }
const view = atom({ plugin: 'busy-dancer', key: 'view' } as const, IDLE)
// Whether this session's start has been reported. Session state, not a module
// variable: a reload runs session.start again, and that is not a restart.
const startSent = atom({ plugin: 'busy-dancer', key: 'startSent' } as const, false)
// The main conversation's background shells still running. Session state, so a
// reload in the middle of a long test run still knows to wait for it.
const shellsAtom = atom({ plugin: 'busy-dancer', key: 'shells' } as const, [] as BackgroundShell[])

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
// When each subagent now `waiting` was first seen so, by agent id.
let waitingSince = new Map<string, number>()
// A copy of shellsAtom, read every tick; session.start reloads it.
let shells: BackgroundShell[] = []
// How long a background shell counts as work. Nothing tells a dev server, which
// never reports back, from a long build, which will; so each gets this long and
// is then taken for one that stays up. Infinity (a setting of 0) never gives up.
let shellMaxMs = 30 * 60_000
let tick = 0
// Rows the band last had. A short terminal with a tall status line leaves it
// none, and the engine then draws nothing: the dancer moves to the status line.
let bandRows = 1
// The status line last sent; null until the first send. The engine keeps the
// line across a reload, so a fresh load can't assume it holds nothing.
let statusText: string | undefined | null = null
let caffeinate: Child | null = null
// caffeinate could not run (Linux and Windows have none). The tick would start
// it again four times a second, so it is left alone until everything goes idle:
// one try for each stretch of work.
let caffeinateFailed = false
let stopTimer: (() => void) | null = null

// Telegram: where a finished run is reported, from the plugin's settings.
// An empty token or chat ID turns it off.
let telegram = { token: '', chatId: '', minMs: 60_000, notifyStart: true }
// The session folder's name, which heads the message.
let project = ''
// A run is one stretch of busy: from idle to busy and back. `runStart` is when
// it began (null while idle); `hasReply` whether the main conversation has
// answered in it. The answer itself is never kept: it is not sent anywhere.
let runStart: number | null = null
let hasReply = false
// When the run was first seen idle (null while busy). The run is over only
// once idle has held for IDLE_HOLD_MS: between a background agent finishing and
// Claude's follow-up turn starting nothing is busy, and that is not the end.
let idleSince: number | null = null
const IDLE_HOLD_MS = 2000

function caffeinateDown($: EngineInterface, reason: string) {
  caffeinate = null
  caffeinateFailed = true
  $.ui.log(`busy-dancer: caffeinate failed: ${reason}`, { to: 'debug' })
}

async function drain($: EngineInterface, child: Child) {
  // The loop is the child's life: drain it until it exits or we return() it.
  // Once we have let go of it (caffeinate !== child), how it ended is no matter.
  try {
    let step = await child.next()
    // caffeinate writes nothing
    while (!step.done) step = await child.next()
    if (caffeinate !== child) return
    // Killed from outside (`pkill caffeinate`): it does work here, so the next
    // tick starts another. Ending by itself means it can't do its job.
    if (step.value?.signal) caffeinate = null
    else caffeinateDown($, `exit code ${step.value?.code}`)
  } catch (err) {
    if (caffeinate === child) caffeinateDown($, String(err))
  }
}

function startCaffeinate($: EngineInterface) {
  try {
    const child: Child = $.process.spawn({ argv: CAFFEINATE })
    caffeinate = child
    void drain($, child)
  } catch (err) {
    // Must not reach the tick: the dancer goes on without keep-awake.
    caffeinateDown($, String(err))
  }
}

function stopCaffeinate() {
  const child = caffeinate
  caffeinate = null
  void child?.return(undefined as never)
}

async function setShells($: EngineInterface, next: BackgroundShell[]) {
  shells = next
  await update($, shellsAtom, () => next)
}

// A task notification ends the shells it names. Its text carries the task id
// and the starting call's id; a shell it does not name keeps running.
async function endShellsNamedIn($: EngineInterface, text: string) {
  const left = shells.filter(s => !text.includes(s.taskId) && !(s.toolUseId !== '' && text.includes(s.toolUseId)))
  if (left.length !== shells.length) await setShells($, left)
}

// Lets go of the shells that have run past the limit. They keep running; only
// the wait for them ends.
async function expireShells($: EngineInterface) {
  if (shells.length === 0) return
  const now = await $.clock.now()
  const left = shells.filter(s => now - s.startedAt < shellMaxMs)
  if (left.length !== shells.length) await setShells($, left)
}

function label(v: BusyView) {
  const who = v.agents > 0 ? ` · ${v.agents} subagent${v.agents === 1 ? '' : 's'}` : ''
  const sh = v.shells > 0 ? ` · ${v.shells} background shell${v.shells === 1 ? '' : 's'}` : ''
  const awake = v.isAwake ? ' · ☕ screen kept awake' : ''
  return `Claude is working${who}${sh}${awake}`
}

function setStatus($: EngineInterface, text: string | undefined) {
  if (text === statusText) return
  statusText = text
  $.ui.status(text)
}

async function pollAgents($: EngineInterface) {
  try {
    const busy = (await $.agent.list()).filter(a => BUSY_AGENT.has(a.status))
    const now = await $.clock.now()
    // A subagent can wait on a shell that never finishes too, so waiting has the
    // same limit. Subagents it waits on are in the list themselves.
    const since = new Map<string, number>()
    for (const a of busy) if (a.status === 'waiting') since.set(a.id, waitingSince.get(a.id) ?? now)
    waitingSince = since
    agents = busy.filter(a => now - (since.get(a.id) ?? now) < shellMaxMs).length
  } catch {
    // keep the last count
  }
}

// Idle, with a run open: once idle has held, the run is over; report it.
async function settleRun($: EngineInterface) {
  if (runStart === null) {
    // No run (a reload mid-turn): a reply with no start has nothing to head it.
    hasReply = false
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
  const replied = hasReply
  runStart = null
  hasReply = false
  idleSince = null
  if (!replied || telegram.token === '' || telegram.chatId === '') return
  if (durationMs < telegram.minMs) return
  // Not awaited: Telegram being slow or down must never hold the tick.
  void sendTelegram($, telegram, [completedMessage(project)])
}

// Reports that Claude Code started: once a session, and only one a person is at.
async function announceStart($: EngineInterface, isInteractive: boolean) {
  if (!telegram.notifyStart || !isInteractive) return
  if (telegram.token === '' || telegram.chatId === '') return
  if (await read($, startSent)) return
  await update($, startSent, () => true)
  // Not awaited: Telegram being slow or down must never hold the start.
  void sendTelegram($, telegram, [startedMessage(project)])
}

async function onTick($: EngineInterface) {
  tick += 1
  if (tick % AGENT_POLL_EVERY === 0) await pollAgents($)
  await expireShells($)

  const isBusy = mainTurns.size > 0 || agents > 0 || shells.length > 0
  if (isBusy) {
    idleSince = null
    if (runStart === null) runStart = await $.clock.now()
  } else {
    await settleRun($)
  }
  if (isBusy && caffeinate === null && !caffeinateFailed) startCaffeinate($)
  if (!isBusy) {
    caffeinateFailed = false
    if (caffeinate !== null) stopCaffeinate()
  }

  const current = await read($, view)
  if (!isBusy && !current.isBusy) return setStatus($, undefined)
  const next = isBusy ? { isBusy, frame: tick % FRAMES.length, agents, shells: shells.length, isAwake: caffeinate !== null } : IDLE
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
  const maxMinutes = Number(options.backgroundShellMaxMinutes ?? 30)
  shellMaxMs = maxMinutes === 0 ? Infinity : (maxMinutes > 0 ? maxMinutes : 30) * 60_000

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    project = e.cwd.split('/').filter(Boolean).at(-1) ?? e.cwd
    // A shell kept by a version that did not record its start counts from now.
    const now = await $.clock.now()
    shells = (await read($, shellsAtom)).map(s => ({ ...s, startedAt: s.startedAt ?? now }))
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
      hasReply = true
      // Count the agents before letting go of the turn: one it started in its
      // last second is not in the polled count yet, and the run isn't over.
      await pollAgents($)
      mainTurns.delete(e.turnId)
    }
    return next(e)
  })

  // A Bash call of the main conversation left running in the background: the
  // run is not over until it reports back or outlasts shellMaxMs. A subagent's own shells are already
  // in its `waiting` status.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    const out = ran.result as { backgroundTaskId?: unknown; backgroundEndsWithFinalResponse?: unknown } | undefined
    const taskId = out?.backgroundTaskId
    if (e.agentId === undefined && typeof taskId === 'string' && taskId !== '' && out?.backgroundEndsWithFinalResponse !== true) {
      const startedAt = await $.clock.now()
      if (!shells.some(s => s.taskId === taskId)) await setShells($, [...shells, { taskId, toolUseId: e.tool_use_id ?? '', startedAt }])
    }
    return ran
  })

  // Claude stopped one itself: it will not report back.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e)
    const id = e.task_id ?? e.shell_id
    if (ran.deny === undefined && ran.isError !== true && id !== undefined) {
      await setShells($, shells.filter(s => s.taskId !== id))
    }
    return ran
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification' && shells.length > 0) await endShellsNamedIn($, e.text)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    mainTurns.clear()
    agents = 0
    waitingSince.clear()
    await setShells($, [])
    runStart = null
    hasReply = false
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
