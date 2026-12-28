# Telegram message when Claude Code finishes — design

Date: 2026-12-15 · Size: small change (one module, one manifest, tests, README)

Updated 2026-12-28 to match the code. The first version (0.4.0) sent Claude's
final reply, split over up to three messages, with a 60-second threshold. Now
only fixed texts are sent, a message also marks the session's start, background
shells count as work, and the threshold is 300 seconds.

## Intent

When a Claude Code run is completely finished — the main reply is done and no
background agent, subagent or background shell still counts as working — send a
short Telegram message, so the run can be left unattended. A similar message
says when a session starts.

## Goals

- One Telegram message per finish, and one per session start.
- The message carries the project folder name and a fixed text, nothing else.
- The bot token and chat ID live in the plugin's settings on the user's
  machine, never in the repo.

## Non-goals

- No replies from Telegram back into Claude Code.
- No per-subagent messages; only the "everything is idle" moment counts.
- No Markdown/HTML formatting: plain text, so nothing in a folder name can
  break Telegram's parser.

## Anti-goals

- Anything Claude wrote being sent to Telegram.
- The token appearing in git, in logs, in a toast or in an error message.
- A Telegram failure delaying, blocking or interrupting Claude.
- A message for every five-second answer while the user is at the keyboard.

## Constraints

- The repo is pushed to GitHub; the token must stay out of it.
- Module state is lost on a hot reload; a reload mid-run may lose that run's
  message. Accepted.

## Approaches

1. **Inside the busy-dancer mod, at its existing busy → idle edge (chosen).**
   The mod already knows the exact moment everything is idle and can call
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
  just before Claude's follow-up turn would otherwise end the run early.)
- **Background shells:** a shell the main conversation left running holds the
  run open until it reports back, Claude stops it, or it has run for
  `backgroundShellMaxMinutes` (default 30; 0 = no limit). A subagent held
  `waiting` that long is let go too.
- **Reply required:** a run is reported only if the main conversation completed
  a turn (`turn.complete` with no `agentId`) in it. Subagent turns are ignored,
  and the reply's text is never kept. If Claude replies again later because a
  background agent finished, that is a new run and a new message.
- **Threshold:** send only when the run lasted at least `telegramMinSeconds`
  (default 300; 0 = always). A value that is not a number counts as 300.
- **Message:** one line of plain text, the same for an interrupted run.

  ```
  ✅ run_status · Claude Code completed
  ```

- **Start message:** `🚀 run_status · Claude Code started`, once a session, only
  when a person is at the prompt, and not again after a reload. Turned off with
  `telegramNotifyStart`.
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
| `telegramMinSeconds` | number | 300 | 0 = every finish |
| `telegramNotifyStart` | boolean | true | the start message |
| `backgroundShellMaxMinutes` | number | 30 | 0 = no limit |

None is required, so the mod still loads with nothing set.

## Setup after the build

The token goes in through `/plugin configure busy-dancer`; being a secret, it
does not appear in `/config`. The chat ID is found by sending the bot any
message and reading `getUpdates` once.
