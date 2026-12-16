import type { EngineInterface } from 'claude-code'

// The only two texts ever sent. Nothing Claude wrote goes to Telegram.
export function startedMessage(project: string): string {
  return `🚀 ${project} · Claude Code started`
}

export function completedMessage(project: string): string {
  return `✅ ${project} · Claude Code completed`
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
