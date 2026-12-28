# Telegram Finish Message Implementation Plan

> **Historical.** This is the plan for the first version (0.4.0), kept as it was carried out. Since then the message no longer carries Claude's reply, and the default threshold is 300 seconds. The [design doc](../specs/2026-12-15-telegram-notify-design.md) describes the current behaviour.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the busy-dancer mod goes from busy to idle, send Claude's final reply to a Telegram chat.

**Architecture:** A new pure module `hooks/telegram.ts` builds the message texts and performs the send through `$.http.fetch`. `hooks/register.tsx` tracks one "run" (idle → busy → idle), remembers the last main-turn answer, and fires the send at the busy → idle edge without awaiting it. Settings arrive as `register(on, options)` from `userConfig` in `plugin.json`.

**Tech Stack:** Claude Code mod (TypeScript hooks module), `claude-code/testing`. API types: `.claude-plugin/types/claude-code/index.d.ts`.

**Spec:** `docs/superpowers/specs/2026-12-15-telegram-notify-design.md`

## Global Constraints

- The bot token never appears in the repo, a test fixture, a log line, a toast or an error string. Tests use the fake token `TEST:TOKEN`.
- Never interpolate a caught error into user-visible or logged text (it may carry the request URL, which contains the token).
- Plain text only: no `parse_mode` in the request.
- One Telegram message ≤ 4,000 characters; at most 3 messages; overflow ends with `… (truncated)`.
- A send is never awaited by `onTick` or by any hook (`void`).
- With `telegramBotToken` or `telegramChatId` empty, no request is made.
- Default threshold: `telegramMinSeconds` = 60; 0 = every finish.
- Failure copy, exact: `busy-dancer: Telegram send failed (<status>)`, where `<status>` is the HTTP status or `network error`.
- All 6 existing tests in `tests/busy.test.ts` keep passing unchanged.

## Review Focus

1. **A background agent starts just as the main turn ends.** The agent count is polled once a second, so it can still read 0 → a premature "finished" message. Expected: no message until the agent is done. (Task 2, test "a subagent started during the turn holds the message".)
2. **A reply whose 4,000th character is half of an emoji.** Expected: no chunk ends on a lone surrogate. (Task 1 test.)
3. **A reply with no line breaks at all** (one 9,000-character line). Expected: hard split at the limit, still ≤ 3 messages. (Task 1 test.)
4. **Telegram answers 401/400, or the network is down.** Expected: one toast with the exact copy, no token in it, Claude unaffected, later chunks not sent. (Task 2 tests.)
5. **A run with no main reply** (only a subagent was busy, e.g. after a reload). Expected: no message. (Task 2 test.)

---

### Task 1: Message building

**Files:**
- Create: `hooks/telegram.ts`
- Test: `tests/telegram-text.test.ts`

**Interfaces:**
- Produces:
  - `export const CHUNK_LIMIT = 4000`
  - `export const MAX_CHUNKS = 3`
  - `export const TRUNCATED = '\n… (truncated)'`
  - `export function formatDuration(ms: number): string`
  - `export function buildMessages(run: { project: string; durationMs: number; answer: string; isAborted: boolean }): string[]`

- [ ] **Step 1: Write the failing tests** in `tests/telegram-text.test.ts` (import `expect, test` from `claude-code/testing`; the functions from `../hooks/telegram`):

```ts
test('formats durations', () => {
  expect(formatDuration(45_400)).toBe('45s')
  expect(formatDuration(252_000)).toBe('4m 12s')
  expect(formatDuration(3_780_000)).toBe('1h 03m')
})

const RUN = { project: 'run_status', durationMs: 252_000, isAborted: false }

test('a short reply is one message under a header', () => {
  expect(buildMessages({ ...RUN, answer: 'All done.' })).toEqual(['✅ run_status · 4m 12s\n\nAll done.'])
})

test('an interrupted run and an empty reply are labelled', () => {
  expect(buildMessages({ ...RUN, isAborted: true, answer: '' })).toEqual(['⏹ run_status · 4m 12s\n\n(no reply text)'])
})

test('a long reply splits at a line break', () => {
  const answer = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`
  const out = buildMessages({ ...RUN, answer })
  expect(out.length).toBe(2)
  expect(out[0]!.endsWith('a')).toBe(true)
  expect(out[1]).toBe('b'.repeat(3000))
})

test('a reply with no line breaks splits hard and truncates after three messages', () => {
  const out = buildMessages({ ...RUN, answer: 'x'.repeat(20_000) })
  expect(out.length).toBe(3)
  for (const m of out) expect(m.length <= CHUNK_LIMIT).toBe(true)
  expect(out[2]!.endsWith('… (truncated)')).toBe(true)
})

test('a split never lands inside an emoji', () => {
  const out = buildMessages({ ...RUN, answer: '💃'.repeat(5000) })
  for (const m of out.slice(0, 2)) {
    const last = m.charCodeAt(m.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
  }
})
```

- [ ] **Step 2: Run to verify they fail**

Run: `claude plugin test .`
Expected: FAIL — `../hooks/telegram` not found.

- [ ] **Step 3: Implement `hooks/telegram.ts`**

- `formatDuration`: whole seconds, rounded down. `< 60s` → `45s`; `< 1h` → `4m 12s`; otherwise `1h 03m` (minutes zero-padded to 2, seconds dropped).
- `buildMessages`: full text = `${isAborted ? '⏹' : '✅'} ${project} · ${formatDuration(durationMs)}\n\n${answer || '(no reply text)'}`. Cut chunks of at most `CHUNK_LIMIT`: cut at the last `\n` inside the window when that index is past half the window (the `\n` itself is dropped), otherwise at the limit; step the cut back one if it would leave a high surrogate last. Stop at `MAX_CHUNKS`; if text remains, shorten the last chunk so that it plus `TRUNCATED` fits `CHUNK_LIMIT` (same surrogate rule) and append `TRUNCATED`.

- [ ] **Step 4: Run to verify they pass**

Run: `claude plugin test .`
Expected: PASS, 12 tests (6 existing + 6 new).

- [ ] **Step 5: Commit**

```bash
git add hooks/telegram.ts tests/telegram-text.test.ts
git commit -m "Build Telegram message texts from a finished run"
```

---

### Task 2: Send at the busy → idle edge

**Files:**
- Modify: `.claude-plugin/plugin.json` (add `userConfig`, version `0.4.0`)
- Modify: `hooks/telegram.ts` (add `sendTelegram`)
- Modify: `hooks/register.tsx`
- Modify: `README.md` (feature row, "Telegram" section, version badge `0.4.0`, tests badge count, file tree)
- Test: `tests/telegram.test.ts`

**Interfaces:**
- Consumes: `buildMessages` from Task 1.
- Produces:
  - `export type TelegramConfig = { token: string; chatId: string }`
  - `export async function sendTelegram($: EngineInterface, cfg: TelegramConfig, texts: readonly string[]): Promise<void>` — never rejects.

**Settings** — add to `plugin.json`:

```json
"userConfig": {
  "telegramBotToken": { "type": "string", "title": "Telegram bot token", "description": "From @BotFather. Leave empty to turn Telegram messages off.", "sensitive": true, "default": "" },
  "telegramChatId": { "type": "string", "title": "Telegram chat ID", "description": "The chat the bot messages when Claude finishes.", "default": "" },
  "telegramMinSeconds": { "type": "number", "title": "Telegram: shortest run to report (seconds)", "description": "0 reports every finish.", "default": 60 }
}
```

If `claude plugin validate .` rejects a key, follow its message (the field docs are at `PluginOptions` in the API types) and keep the three names and defaults.

- [ ] **Step 1: Write the failing tests** in `tests/telegram.test.ts`.

Fixture (same shape as `fakeEngine` in `tests/busy.test.ts`, plus HTTP and toast capture):

```ts
type Sent = { url: string; body: { chat_id: string; text: string; parse_mode?: string } }
function fakeEngine(on: On, agents: () => AgentInfo[], reply: () => HttpResponse | Error = () => OK) {
  const seen = { sent: [] as Sent[], toasts: [] as string[] }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('agent.list', () => ({ value: agents() }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => { seen.toasts.push(e.text); return { value: undefined } })
  on('process.spawn', /* copy the fake caffeinate from tests/busy.test.ts */)
  on('http.fetch', (_$, e) => {
    seen.sent.push({ url: e.url, body: JSON.parse(e.init?.body ?? '{}') })
    const r = reply()
    if (r instanceof Error) throw r
    return { value: r }
  })
  return seen
}
const OK: HttpResponse = { status: 200, ok: true, headers: {}, text: '{"ok":true}' }
const OPTIONS = { telegramBotToken: 'TEST:TOKEN', telegramChatId: '42', telegramMinSeconds: 60 }
const SESSION = { cwd: '/Users/me/run_status', surface: 'terminal' as const, isInteractive: true }
const done = (turnId: string, answer: string, extra = {}) =>
  ({ answer, durationMs: 10, isAborted: false, turnId, reason: 'answer' as const, ...extra })
```

Tests (each: `mock.clock(on)`, `fakeEngine`, `$.session.start(SESSION)`; pass settings as `test(name, { options }, body)`):

| Test name | Steps | Assertions |
| --- | --- | --- |
| `a long run sends Claude's reply when everything is idle` | start `t1`; advance 90_000; complete `t1` answer `All done.`; advance 1500 | `sent.length` 1; `url` is `https://api.telegram.org/botTEST:TOKEN/sendMessage`; `body.chat_id` `'42'`; `body.text` `'✅ run_status · 1m 30s\n\nAll done.'`; `body.parse_mode` undefined |
| `a short run sends nothing` | start; advance 5_000; complete; advance 1500 | `sent.length` 0 |
| `a threshold of 0 reports every finish` | options `telegramMinSeconds: 0`; start; advance 1000; complete; advance 1500 | `sent.length` 1 |
| `nothing is sent without a token or a chat ID` | once with `telegramBotToken: ''`, once with `telegramChatId: ''`; 90 s run | `sent.length` 0 |
| `a running subagent holds the message until it is done` | agents `[running]`; start; advance 90_000; complete; advance 3000 → expect 0 sent; set agents `[completed]`; advance 1500 | then `sent.length` 1, text contains the answer and `1m 34s` (the agent poll lands on the next whole second) |
| `a subagent started during the turn holds the message` | agents `[]`; start; advance 90_000; **immediately before** `$.turn.complete`, set agents `[running]` (no clock advance in between); complete; advance 500 | `sent.length` 0 |
| `a subagent's own turn is not the reply` | start `main`; start `sub1` with `agentId: 'a1'`; advance 90_000; complete `main` answer `main reply`; complete `sub1` (`agentId: 'a1'`) answer `sub report`; advance 1500 | one message, text ends `main reply` |
| `a run with no main reply sends nothing` | agents `[running]`; advance 90_000; agents `[]`; advance 1500 | `sent.length` 0 |
| `a later reply is a new run and a new message` | 90 s run → 1 sent; start `t2`; advance 90_000; complete answer `second`; advance 1500 | `sent.length` 2; second text `'✅ run_status · 1m 30s\n\nsecond'` |
| `an interrupted turn is marked` | complete with `isAborted: true, reason: 'aborted'` | text starts `⏹ run_status` |
| `a refused send raises one toast without the token` | `reply` → `{ status: 401, ok: false, headers: {}, text: '' }`; answer 9,000 × `x` | `sent.length` 1 (later chunks not sent); `toasts` equals `['busy-dancer: Telegram send failed (401)']` |
| `a network failure raises a toast without the token` | `reply` → `new Error('connect ECONNREFUSED https://api.telegram.org/botTEST:TOKEN/sendMessage')` | `toasts` equals `['busy-dancer: Telegram send failed (network error)']` |

- [ ] **Step 2: Run to verify they fail**

Run: `claude plugin test .`
Expected: the 12 new tests FAIL (no request is made); the 12 from before PASS.

- [ ] **Step 3: Implement `sendTelegram` in `hooks/telegram.ts`**

For each text in order: `$.http.fetch(\`https://api.telegram.org/bot${cfg.token}/sendMessage\`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }) })`. On `!ok` or a throw: `$.ui.toast(msg)` and `$.ui.log(msg, { to: 'debug' })` with the exact failure copy, then return (remaining texts are not sent). The whole body is inside one `try`, so it never rejects.

- [ ] **Step 4: Wire it into `hooks/register.tsx`**

- `register` becomes `(on, options) => …`; read `telegramBotToken` and `telegramChatId` as trimmed strings and `telegramMinSeconds` as a number (fallback 60 when not finite) into module variables.
- New module state: `project = ''` (basename of `e.cwd`, set in `session.start`), `runStart: number | null = null`, `lastReply: { answer: string; isAborted: boolean } | null = null`.
- `turn.start` (main only): if `runStart === null`, set it to `await $.clock.now()`.
- `turn.complete` (main only), **before** deleting the turn from `mainTurns`: set `lastReply`, then refresh `agents` from `$.agent.list()` with the same filter and the same keep-on-error rule as `onTick` (extract a shared `pollAgents($)`). This closes the window where a just-started agent is still counted as 0.
- `onTick`: when busy and `runStart === null`, set `runStart` to `await $.clock.now()`. When not busy and `runStart !== null` (the busy → idle edge): take `runStart` and `lastReply`, reset both to `null`, and if a reply exists, both settings are non-empty and `now - runStart >= telegramMinSeconds * 1000`, call `void sendTelegram($, cfg, buildMessages({ project, durationMs: now - runStart, ...reply }))`. Do this before the early `return setStatus($, undefined)`.
- `session.end`: also reset `runStart` and `lastReply` (no send).

- [ ] **Step 5: Run to verify everything passes**

Run: `claude plugin test . && claude plugin validate .`
Expected: 24 tests PASS; validation reports no errors.

- [ ] **Step 6: Update `README.md` and the version**

- `plugin.json` `version` → `0.4.0`; README version badge → `0.4.0`; tests badge → `24 passing`.
- Features table: add a row `📨 | **Telegram message when it's all done** — Claude's final reply on your phone once nothing is left running`.
- "Zero config" row: reword to `**Zero config to dance** — one install line; Telegram is optional`.
- New `## 📨 Telegram` section after "How it works": the three settings and their defaults (set through `/config`), what the message looks like (the sample from the spec), the 60-second default, splitting at 4,000 characters into at most 3 messages, and how to find a chat ID (message the bot, then open `https://api.telegram.org/bot<token>/getUpdates` and read `message.chat.id`). Use `<token>` as the placeholder — never a real token.
- File tree: add `hooks/telegram.ts` and the two new test files.

- [ ] **Step 7: Commit**

```bash
git add .claude-plugin/plugin.json hooks/telegram.ts hooks/register.tsx tests/telegram.test.ts README.md
git commit -m "Send Claude's reply to Telegram when everything is idle"
```
