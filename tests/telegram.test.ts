import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, HttpResponse, On } from 'claude-code'

type Sent = { url: string; body: { chat_id: string; text: string; parse_mode?: string } }
type Seen = { sent: Sent[]; toasts: string[] }

const OK: HttpResponse = { status: 200, ok: true, headers: {}, text: '{"ok":true}' }

// The engine's side, with Telegram's end of the wire and the toasts recorded.
function fakeEngine(on: On, agents: () => AgentInfo[], reply: () => HttpResponse | Error = () => OK): Seen {
  const seen: Seen = { sent: [], toasts: [] }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('agent.list', () => ({ value: agents() }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('process.spawn', async function* (_$, _e, next) {
    await new Promise<void>(resolve => {
      if (next.signal.aborted) resolve()
      else next.signal.addEventListener('abort', () => resolve())
    })
    return { value: { code: null, signal: 'SIGTERM' } }
  })
  on('http.fetch', (_$, e) => {
    seen.sent.push({ url: e.url, body: JSON.parse(e.init?.body ?? '{}') })
    const r = reply()
    if (r instanceof Error) throw r
    return { value: r }
  })
  return seen
}

function agentRow(id: string, status: AgentInfo['status']): AgentInfo {
  return { id, description: 'work', type: 'general-purpose', status } as AgentInfo
}

// The start message is off here so each test counts only its finish messages.
const OPTIONS = { telegramBotToken: 'TEST:TOKEN', telegramChatId: '42', telegramMinSeconds: 60, telegramNotifyStart: false }
const START_ON = { ...OPTIONS, telegramNotifyStart: true }
const SESSION = { cwd: '/Users/me/run_status', surface: 'terminal' as const, isInteractive: true }
const MINUTE = 60_000
const done = (turnId: string, answer: string, extra: object = {}) => ({
  answer,
  durationMs: 10,
  isAborted: false,
  turnId,
  reason: 'answer' as const,
  ...extra,
})

test("a long run sends the completed message, not Claude's reply, when everything is idle", { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  expect(seen.sent.length).toBe(0)

  await $.turn.complete(done('t1', 'All done.'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.url).toBe('https://api.telegram.org/botTEST:TOKEN/sendMessage')
  expect(seen.sent[0]!.body.chat_id).toBe('42')
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
  expect(seen.sent[0]!.body.parse_mode).toBeUndefined()
  expect(seen.toasts).toEqual([])
})

test('a short run sends nothing', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 'quick'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(0)
})

test('a threshold of 0 reports every finish', { options: { ...OPTIONS, telegramMinSeconds: 0 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(1000)
  await $.turn.complete(done('t1', 'quick'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
})

test('a threshold that is not a number falls back to 300 seconds', { options: { ...OPTIONS, telegramMinSeconds: 'soon' } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(299_000)
  await $.turn.complete(done('t1', 'just short of it'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(0)

  await $.turn.start({ text: 'more', turnId: 't2' })
  await clock.advance(301_000)
  await $.turn.complete(done('t2', 'just past it'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
})

for (const missing of ['telegramBotToken', 'telegramChatId'] as const) {
  test(`nothing is sent without ${missing}`, { options: { ...OPTIONS, [missing]: '' } }, async ($, on) => {
    const clock = mock.clock(on)
    const seen = fakeEngine(on, () => [])

    await $.session.start(SESSION)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await clock.advance(90_000)
    await $.turn.complete(done('t1', 'All done.'))
    await clock.advance(3000)
    expect(seen.sent.length).toBe(0)
    expect(seen.toasts).toEqual([])
  })
}

test('a running subagent holds the message until it is done', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  let agents = [agentRow('a1', 'running')]
  const seen = fakeEngine(on, () => agents)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'Started the agent.'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(0)

  agents = [agentRow('a1', 'completed')]
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test('a subagent started during the turn holds the message', { options: OPTIONS }, async ($, on) => {
  // The agent list is polled once a second: an agent started just before the
  // main turn ends must not slip through as "nothing left running".
  const clock = mock.clock(on)
  let agents: AgentInfo[] = []
  const seen = fakeEngine(on, () => agents)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  agents = [agentRow('a1', 'running')]
  await $.turn.complete(done('t1', 'Started the agent.'))
  await clock.advance(500)
  expect(seen.sent.length).toBe(0)
})

test("a subagent's own turn is not the reply", { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 'main' })
  await $.turn.start({ text: 'sub', turnId: 'sub1', agentId: 'a1' })
  await clock.advance(90_000)
  await $.turn.complete(done('main', 'main reply'))
  await $.turn.complete(done('sub1', 'sub report', { agentId: 'a1' }))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test('a run with no main reply sends nothing', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  let agents = [agentRow('a1', 'running')]
  const seen = fakeEngine(on, () => agents)

  await $.session.start(SESSION)
  await clock.advance(90_000)
  agents = []
  await clock.advance(3000)
  expect(seen.sent.length).toBe(0)
})

test('a later reply is a new run and a new message', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'first'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)

  await $.turn.start({ text: 'more', turnId: 't2' })
  await clock.advance(90_000)
  await $.turn.complete(done('t2', 'second'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(2)
  expect(seen.sent[1]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test('an interrupted turn sends the same completed message', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'partial', { isAborted: true, reason: 'aborted' as const }))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test('a refused send raises one toast without the token', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [], () => ({ status: 401, ok: false, headers: {}, text: '' }))

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'x'.repeat(9000)))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.toasts).toEqual(['busy-dancer: Telegram send failed (401)'])
})

test('a network failure raises a toast without the token', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const refused = new Error('connect ECONNREFUSED https://api.telegram.org/botTEST:TOKEN/sendMessage')
  const seen = fakeEngine(on, () => [], () => refused)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'All done.'))
  await clock.advance(3000)
  expect(seen.toasts).toEqual(['busy-dancer: Telegram send failed (network error)'])
})

test('a follow-up reply right after an agent finishes is one run and one message', { options: OPTIONS }, async ($, on) => {
  // Between a background agent finishing and Claude's follow-up turn starting,
  // nothing is busy for a moment. That gap is not the end of the run.
  const clock = mock.clock(on)
  let agents = [agentRow('a1', 'running')]
  const seen = fakeEngine(on, () => agents)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'Started the agent.'))
  await clock.advance(1000)

  agents = [agentRow('a1', 'completed')]
  await clock.advance(1000)
  await $.turn.start({ text: 'agent finished', turnId: 't2' })
  await clock.advance(5000)
  await $.turn.complete(done('t2', 'Final report.'))
  await clock.advance(3000)

  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test('starting Claude Code sends a start message', { options: START_ON }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await clock.advance(250)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.url).toBe('https://api.telegram.org/botTEST:TOKEN/sendMessage')
  expect(seen.sent[0]!.body.chat_id).toBe('42')
  expect(seen.sent[0]!.body.text).toBe('🚀 run_status · Claude Code started')
})

test('a reload in the same session does not send the start message again', { options: START_ON }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await $.session.start(SESSION)
  await clock.advance(250)
  expect(seen.sent.length).toBe(1)
})

test('a run with nobody at the prompt sends no start message', { options: START_ON }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start({ ...SESSION, surface: null, isInteractive: false })
  await clock.advance(250)
  expect(seen.sent.length).toBe(0)
})

test('the start message can be turned off', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await clock.advance(250)
  expect(seen.sent.length).toBe(0)
})

test('no start message without a token', { options: { ...START_ON, telegramBotToken: '' } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])

  await $.session.start(SESSION)
  await clock.advance(250)
  expect(seen.sent.length).toBe(0)
  expect(seen.toasts).toEqual([])
})

// A Bash call answered as one left running in the background, as the engine does.
function backgroundShells(on: On) {
  on('tool.call', (_$, e) => {
    if (e.tool === 'TaskStop') return { result: { message: 'stopped', task_id: e.task_id ?? '', task_type: 'local_bash' } } as never
    const id = `bg-${e.tool_use_id}`
    return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } } as never
  })
}

const notification = (taskId: string, status = 'completed') =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n<summary>Background command "pytest" ${status}</summary>\n</task-notification>`

test('a background shell holds the message until it reports back', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)
  on('prompt.submit', (_$, e) => ({ text: e.text, origin: e.origin }))

  await $.session.start(SESSION)
  await $.turn.start({ text: 'run the integration suite', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'pytest tests/integration', run_in_background: true, tool_use_id: 'u1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', "Run 2 is still going. I'll continue when it reports back."))
  await clock.advance(30_000)
  expect(seen.sent.length).toBe(0)

  await $.prompt.submit({ text: notification('bg-u1'), origin: { kind: 'task-notification' }, wait: false })
  await $.turn.start({ text: notification('bg-u1'), turnId: 't2' })
  await clock.advance(5000)
  await $.turn.complete(done('t2', 'Integration suite green.'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')
})

test("another task's notification does not end the shell", { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)
  on('prompt.submit', (_$, e) => ({ text: e.text, origin: e.origin }))

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'pytest', run_in_background: true, tool_use_id: 'u1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'waiting'))
  await $.prompt.submit({ text: notification('something-else'), origin: { kind: 'task-notification' }, wait: false })
  await $.turn.start({ text: 'n', turnId: 't2' })
  await $.turn.complete(done('t2', 'still waiting'))
  await clock.advance(10_000)
  expect(seen.sent.length).toBe(0)
})

test('a background shell Claude stops does not hold the message', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true, tool_use_id: 'u1' })
  await clock.advance(90_000)
  await $.tool.call({ tool: 'TaskStop', task_id: 'bg-u1', tool_use_id: 'u2' })
  await $.turn.complete(done('t1', 'Stopped the server.'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
})

test("a subagent's background shell is left to its agent status", { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'pytest', run_in_background: true, tool_use_id: 'u1', agentId: 'a1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'done'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(1)
})

// Starts a run whose turn leaves one background shell behind, `u1`.
async function runLeavingShell($: Engine, clock: { advance(ms: number): Promise<unknown> }, command: string) {
  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command, run_in_background: true, tool_use_id: 'u1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'Started it.'))
}

test('a shell that never finishes stops holding the message after 30 minutes', { options: OPTIONS }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await runLeavingShell($, clock, 'npm run dev')
  await clock.advance(28 * MINUTE)
  expect(seen.sent.length).toBe(0)

  await clock.advance(MINUTE)
  expect(seen.sent.length).toBe(1)
  expect(seen.sent[0]!.body.text).toBe('✅ run_status · Claude Code completed')

  // Still running, but it no longer holds back later runs, nor repeats the message.
  await $.turn.start({ text: 'more', turnId: 't2' })
  await clock.advance(90_000)
  await $.turn.complete(done('t2', 'second'))
  await clock.advance(3000)
  expect(seen.sent.length).toBe(2)
  await clock.advance(5 * MINUTE)
  expect(seen.sent.length).toBe(2)
})

test('each shell has its own limit', { options: { ...OPTIONS, backgroundShellMaxMinutes: 5 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await runLeavingShell($, clock, 'npm run dev')
  await $.turn.start({ text: 'now test it', turnId: 't2' })
  await clock.advance(2 * MINUTE)
  await $.tool.call({ tool: 'Bash', command: 'pytest', run_in_background: true, tool_use_id: 'u2' })
  await $.turn.complete(done('t2', 'Tests are running.'))
  // The server is past its limit here; the tests, started later, are not.
  await clock.advance(3 * MINUTE)
  expect(seen.sent.length).toBe(0)
  await clock.advance(3 * MINUTE)
  expect(seen.sent.length).toBe(1)
})

test('a reload does not restart the limit', { options: { ...OPTIONS, backgroundShellMaxMinutes: 5 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await runLeavingShell($, clock, 'npm run dev')
  await clock.advance(2 * MINUTE)
  await $.session.start(SESSION)
  await clock.advance(2 * MINUTE)
  expect(seen.sent.length).toBe(1)
})

test('a limit of 0 waits for a shell however long it runs', { options: { ...OPTIONS, backgroundShellMaxMinutes: 0 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [])
  backgroundShells(on)

  await runLeavingShell($, clock, 'pytest tests/integration')
  await clock.advance(60 * MINUTE)
  expect(seen.sent.length).toBe(0)
})

test('a subagent waiting on a shell that never finishes stops holding the message', { options: { ...OPTIONS, backgroundShellMaxMinutes: 5 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [agentRow('a1', 'waiting')])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90_000)
  await $.turn.complete(done('t1', 'The agent started the server.'))
  await clock.advance(3 * MINUTE)
  expect(seen.sent.length).toBe(0)
  await clock.advance(MINUTE)
  expect(seen.sent.length).toBe(1)
})

test('a running subagent has no limit', { options: { ...OPTIONS, backgroundShellMaxMinutes: 5 } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = fakeEngine(on, () => [agentRow('a1', 'running')])

  await $.session.start(SESSION)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete(done('t1', 'Started the agent.'))
  await clock.advance(20 * MINUTE)
  expect(seen.sent.length).toBe(0)
})
