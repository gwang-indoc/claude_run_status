<div align="center">

# 💃 busy-dancer

**A Claude Code mod that dances while Claude works, keeps your Mac awake until it's done — and can message you on Telegram when it is.**

[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757?style=flat-square)](https://github.com/gwang-indoc/claude_run_status)
[![Version](https://img.shields.io/badge/version-0.6.1-blue?style=flat-square)](.claude-plugin/plugin.json)
[![Platform](https://img.shields.io/badge/platform-macOS-lightgrey?style=flat-square&logo=apple)](#-requirements)
[![Tests](https://img.shields.io/badge/tests-37%20passing-brightgreen?style=flat-square)](tests/busy.test.ts)

```
 💃 ♪      Claude is working · 2 subagents · ☕ screen kept awake
```

[Install](#-install) · [How it works](#%EF%B8%8F-how-it-works) · [Telegram](#-telegram) · [Develop](#%EF%B8%8F-develop) · [FAQ](#-faq)

</div>

---

## ✨ Features

|     | What you get |
| :-: | --- |
| 💃 | **A dancer above the prompt** that sways left and right, four frames a second, whenever Claude is busy |
| 🤖 | **Subagent aware** — counts running subagents, including background ones that outlive the main reply |
| ☕ | **No more locked screens** — runs `caffeinate -d -i` while busy so the display stays on and the Mac won't idle-sleep |
| 🧹 | **Cleans up after itself** — the dancer and `caffeinate` both stop within about a second of everything going idle |
| 📨 | **Telegram message when it's all done** — a short "completed" note on your phone once nothing is left running |
| 🪶 | **Zero config to dance** — one install line; Telegram is optional |

## 📦 Install

At the prompt of a Claude Code terminal session:

```
/plugin install busy-dancer --marketplace gwang-indoc/claude_run_status
```

Answer `y` to add the marketplace, then pick a scope — **user** scope loads it in every session.

<details>
<summary>Prefer the shell?</summary>

```sh
claude plugin marketplace add gwang-indoc/claude_run_status
claude plugin install busy-dancer@claude-run-status --scope user
```

Then run `/reload-plugins` in any open session, or start a new one.

</details>

## ⚙️ How it works

```mermaid
flowchart LR
    T["Main turn<br/>turn.start → turn.complete"] --> B{"Busy?"}
    A["Subagents<br/>polled every 1s"] --> B
    B -- yes --> D["💃 dancer above prompt"]
    B -- yes --> C["☕ caffeinate -d -i"]
    B -- no --> I["Band hidden ·<br/>caffeinate stopped"]
```

- **Main conversation** — busy from the moment a turn starts until it completes, whether answered, interrupted or errored.
- **Subagents** — the agent list is checked once a second; any agent that is `pending`, `running` or `waiting` (held on a background shell or its own subagents) counts.
- **Background shells** — a command Claude runs in the background (an integration suite, a long build) keeps the run going until its notification reports back, or until Claude stops it, for up to 30 minutes. While one runs, Claude may say "I'll continue when it reports back": that is not the end.
- **Shells that never finish** — a dev server or a watcher never reports back, and nothing marks it as different from a long build. So a background shell still running after 30 minutes stops counting as work: the Mac may sleep and the completed message goes out, while the shell itself keeps running. A subagent held waiting that long is let go too. If your builds or test suites take longer, raise **Longest wait for a background shell (minutes)** in `/config`; `0` waits however long it takes.
- **Short terminals** — when the band above the prompt has no room (a short window with a tall status line), the dancer shows on the line under the prompt instead.
- **Keep-awake** — `caffeinate -d -i` starts the moment anything is busy (`-d` keeps the display on, `-i` prevents idle sleep). It stops when everything goes idle, when the mod reloads, or when the session ends.

## 📨 Telegram

When everything goes idle — the main reply is done and no subagent, background agent or background shell still counts as working — the mod can send a short note to a Telegram chat:

```
✅ my-project · Claude Code completed
```

That line is the whole message. Nothing Claude wrote is ever sent to Telegram.

It is off until you fill in two settings. Run `/plugin configure busy-dancer` to set them — the token is a secret, so it does not appear in `/config`; the others do:

| Setting | Default | What it is |
| --- | --- | --- |
| **Telegram bot token** | empty | The token [@BotFather](https://t.me/BotFather) gave you. Kept in secure storage, never in this repo. |
| **Telegram chat ID** | empty | The chat the bot writes to. |
| **Telegram: shortest run to report (seconds)** | `300` | Runs shorter than this stay quiet. `0` reports every finish. |
| **Telegram: message when Claude Code starts** | on | Sends `🚀 my-project · Claude Code started` each time a session starts. |

Then restart Claude Code.

**Finding your chat ID** — send your bot any message, then open `https://api.telegram.org/bot<token>/getUpdates` in a browser and read `message.chat.id`.

Good to know:

- A run is reported only if the main conversation replied in it. If Claude answers again later because a background agent finished, that is a new run and a new message.
- It waits until everything has been idle for two seconds, so the short gap between a background agent finishing and Claude's follow-up reply doesn't count as done.
- The start message is sent once a session, when a person is at the prompt: not for `claude -p` runs, and not again after `/reload-plugins`.
- A run you interrupt sends the same message.
- If Telegram refuses a message you get a small on-screen notice. Claude is never held up by it.

## 📋 Requirements

- **macOS** — `caffeinate` ships with it
- **Claude Code** with function-hook plugins (mods)

## 🛠️ Develop

```sh
claude --plugin-dir .       # run the mod from this folder
claude plugin validate .    # check the manifest and hooks
claude plugin test .        # run the tests
```

```
.
├── .claude-plugin/
│   ├── plugin.json         # plugin manifest
│   └── marketplace.json    # makes this repo installable
├── hooks/
│   ├── hooks.json
│   ├── register.tsx        # busy tracking, dancer, keep-awake
│   └── telegram.ts         # the two message texts and the send
├── types/index.d.ts        # state contract
└── tests/
    ├── busy.test.ts
    ├── telegram-text.test.ts
    └── telegram.test.ts
```

To ship a change: bump `version` in `.claude-plugin/plugin.json`, push, then run `claude plugin update busy-dancer@claude-run-status` and `/reload-plugins`.

## 💬 FAQ

<details>
<summary><b>Claude Code crashed — is <code>caffeinate</code> still running?</b></summary>

It can be left behind after a hard crash. Stop it with:

```sh
pkill caffeinate
```

</details>

<details>
<summary><b>I see two dancers.</b></summary>

Two copies of the mod are loaded — usually a `--plugin-dir` dev copy plus the installed one. Start a fresh session with just one of them.

</details>

<details>
<summary><b>Does it work on Linux or Windows?</b></summary>

The dancer would, but keep-awake relies on macOS's `caffeinate`, so it's macOS only for now.

</details>

## 📄 License

[MIT](LICENSE)

---

<div align="center">
<sub>Made for <a href="https://claude.com/claude-code">Claude Code</a> · 💃 keep dancing</sub>
</div>
