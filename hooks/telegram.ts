import type { EngineInterface } from 'claude-code'

// Telegram refuses a message over 4096 characters; the margin is for safety.
export const CHUNK_LIMIT = 4000
export const MAX_CHUNKS = 3
export const TRUNCATED = '\n… (truncated)'

export type FinishedRun = { project: string; durationMs: number; answer: string; isAborted: boolean }

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff
}

// Where to cut `text` so the piece is at most `limit` long and no emoji
// (a surrogate pair) is left in two halves.
function cutAt(text: string, limit: number) {
  return isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit
}

export function buildMessages(run: FinishedRun): string[] {
  const mark = run.isAborted ? '⏹' : '✅'
  let rest = `${mark} ${run.project} · ${formatDuration(run.durationMs)}\n\n${run.answer || '(no reply text)'}`
  const chunks: string[] = []

  while (rest.length > 0) {
    if (rest.length <= CHUNK_LIMIT) {
      chunks.push(rest)
      break
    }
    if (chunks.length === MAX_CHUNKS - 1) {
      chunks.push(rest.slice(0, cutAt(rest, CHUNK_LIMIT - TRUNCATED.length)) + TRUNCATED)
      break
    }
    // Prefer a line break, unless that would leave the message half empty.
    const lineBreak = rest.lastIndexOf('\n', CHUNK_LIMIT)
    if (lineBreak > CHUNK_LIMIT / 2) {
      chunks.push(rest.slice(0, lineBreak))
      rest = rest.slice(lineBreak + 1)
    } else {
      const cut = cutAt(rest, CHUNK_LIMIT)
      chunks.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
  }
  return chunks
}

export type TelegramConfig = { token: string; chatId: string }

// Sends the texts in order and stops at the first one Telegram refuses.
// Never rejects, and never puts the caught error in a message: its text can
// carry the request URL, and the URL carries the bot token.
export async function sendTelegram($: EngineInterface, cfg: TelegramConfig, texts: readonly string[]): Promise<void> {
  let failure: string | null = null
  try {
    for (const text of texts) {
      const res = await $.http.fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
      })
      if (!res.ok) {
        failure = String(res.status)
        break
      }
    }
  } catch {
    failure = 'network error'
  }
  if (failure === null) return
  const message = `busy-dancer: Telegram send failed (${failure})`
  try {
    $.ui.toast(message)
    $.ui.log(message, { to: 'debug' })
  } catch {
    // nowhere left to say it
  }
}
