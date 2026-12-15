# Telegram message when Claude Code finishes — design

Date: 2026-12-15 · Size: small change (one module, one manifest, tests, README)

## Intent

When a Claude Code run is completely finished — the main reply is done and no
background agent or subagent is still working — send a Telegram message with
what Claude wrote, so the run can be left unattended and its result read on a
phone.

## Goals

- One Telegram message (or a few, for a long reply) per finish.
- The message carries the project folder name, how long the run took, and
  Claude's final reply.
- The bot token and chat ID live in the plugin's settings on the user's
  machine, never in the repo.

## Non-goals

- No replies from Telegram back into Claude Code.
- No per-subagent messages; only the "everything is idle" moment counts.
- No Markdown/HTML formatting of the reply: plain text, so nothing in Claude's
  output can break Telegram's parser.

## Anti-goals

- The token appearing in git, in logs, in a toast or in an error message.
- A Telegram failure delaying, blocking or interrupting Claude.
- A message for every five-second answer while the user is at the keyboard.

## Constraints

- The repo is pushed to GitHub; the token must stay out of it.
- Telegram caps one message at 4,096 characters.
- Module state is lost on a hot reload; a reload mid-run may lose that run's
  message. Accepted.

## Approaches

1. **Inside the busy-dancer mod, at its existing busy → idle edge (chosen).**
   The mod already knows the exact moment everything is idle, already sees the
   main turn's final text (`turn.complete`'s `answer`) and can call
   `$.http.fetch`. No new process, no new install step. Settings come from
   `userConfig` in `plugin.json`, where a `sensitive` field is kept in secure
   storage.
2. **A classic `Stop` shell hook calling `curl`.** Simple, but `Stop` fires
   when the main turn ends, not when background agents are done — the opposite
   of what was asked — and it would need its own place for the token.
3. **A separate mod.** Clean separation, but it would have to duplicate the
   busy/idle tracking (turns plus the agent poll) that this mod already tested.

Approach 1 was picked: it is the only one that fires at the right moment
without duplicating logic.

## Behaviour

- **Run:** starts when the mod goes idle → busy, ends when it goes busy → idle
  (the same edge that stops `caffeinate`).
- **Idle must hold:** the run is over only once idle has held for 2 seconds;
  busy again inside that window continues the same run. The duration is
  measured to the moment idle began. (Added after review: an agent finishing
  just before Claude's follow-up turn would otherwise report the stale reply.)
- **Reply:** the `answer` of the most recent main-conversation `turn.complete`
  (no `agentId`) during the run. Subagent turns are ignored. If Claude replies
  again later because a background agent finished, that is a new run and a new
  message.
- **Threshold:** send only when the run lasted at least `telegramMinSeconds`
  (default 60; 0 = always).
- **Message:** plain text.

  ```
  ✅ run_status · 4m 12s

  <Claude's final reply>
  ```

  An empty reply reads `(no reply text)`. An interrupted turn is headed `⏹`
  instead of `✅`.
- **Long replies:** split into chunks of at most 4,000 characters, preferring
  a line break; at most 3 messages; anything beyond ends with `… (truncated)`.
- **Not configured:** with no token or no chat ID the feature is silent and
  makes no request.
- **Failure:** a rejected or failed request raises one toast
  (`busy-dancer: Telegram send failed (<status>)`) and a debug log line.
  Neither contains the token. Nothing is retried.
- **Never blocks:** the send is not awaited by the tick or by any hook.

## Settings (`userConfig` in `plugin.json`)

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `telegramBotToken` | string, sensitive | — | from @BotFather |
| `telegramChatId` | string | — | the chat to message |
| `telegramMinSeconds` | number | 60 | 0 = every finish |

None is required, so the mod still loads with nothing set.

## Left to the builder

- Exact names of helpers and where the splitting function lives (exported, so
  it can be tested directly).
- Duration formatting (`45s`, `4m 12s`, `1h 03m`).
- README section and version bump (0.3.4 → 0.4.0).

## Setup after the build

The token goes into the plugin's settings through `/config`. The chat ID is
found by sending the bot any message and reading `getUpdates` once.
