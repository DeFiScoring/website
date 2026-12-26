/* DeFiScoring – Telegram delivery via Bot API
 *
 * Required secret (set via Replit Secrets):
 *   TELEGRAM_BOT_TOKEN  — the token from BotFather, format "123456789:ABC..."
 *
 * A bot may write to a person only after they have opened it and pressed
 * Start; until then Telegram answers 400 or 403. Nothing here reads what is
 * sent to the bot. A chat is confirmed like every other channel, with a code
 * that is sent to it and typed on the Alerts page (lib/channel-code.js).
 */

const API_BASE = (token) => `https://api.telegram.org/bot${token}`;
const TIMEOUT_MS = 10000; // as for webhooks and mail

export function isConfigured(env) {
  return Boolean(env.TELEGRAM_BOT_TOKEN);
}

/**
 * send({ chatId, text, parseMode? }) — returns { ok, error?, status?, message_id? }
 * where status is the HTTP status of a refusal. Throws when nobody knows
 * whether the message arrived: no answer in time, or a broken connection.
 *
 * `text` should be already-escaped per the chosen parse mode. The default
 * parse mode is HTML because it's easier to escape correctly than MarkdownV2.
 */
export async function send(env, { chatId, text, parseMode = "HTML" }) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: "telegram_not_configured" };
  if (!chatId || !text) return { ok: false, error: "missing_chat_id_or_text" };

  const res = await fetch(`${API_BASE(env.TELEGRAM_BOT_TOKEN)}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const t = await res.text();
    return { ok: false, status: res.status, error: `telegram_send_failed: ${res.status} ${t.slice(0, 200)}` };
  }
  const data = await res.json();
  if (!data.ok) return { ok: false, error: `telegram_api_error: ${data.description || "unknown"}` };
  return { ok: true, message_id: data.result.message_id };
}

/**
 * The bot's own data. Its username makes the link (https://t.me/<username>)
 * that a person needs to open the bot and press Start.
 */
export async function getMe(env) {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const res = await fetch(`${API_BASE(env.TELEGRAM_BOT_TOKEN)}/getMe`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  const data = await res.json();
  return data.ok ? data.result : null;
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
