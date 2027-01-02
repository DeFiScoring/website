/**
 * worker/lib/subject-alert-message.js — the words of a subject alert (#227,
 * #228) for email, Telegram and webhooks, and the sender dispatch() calls.
 *
 * A message states what was observed, against which limit, as of when and by
 * which model. It never says a subject is safe: "back inside your limit" is
 * about the limit, and lost data is reported as not knowing.
 */
import { send as sendEmail, isConfigured as emailConfigured } from "./email.js";
import { send as sendTelegram, isConfigured as telegramConfigured, escapeHtml } from "./telegram.js";
import { send as sendWebhook, validateWebhookUrl, NO_ANSWER_BEHIND } from "./webhook.js";
import { onPlanSql } from "./tiers.js";

const SITE = "https://defiscoring.com";
const NOT_ADVICE = "This is a notice about published data. It is not investment advice.";

const num = (v) => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "not available");
const unit = (u) => (u ? String(u) : "");
const val = (v, u) => (Number.isFinite(v) ? num(v) + unit(u) : "not available");
const day = (t) => { const d = new Date(t); return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown"; };
const subjectName = (c) => (c.subject_type === "asset_watchlist" ? "your watchlist" : c.subject_id) + (c.subject_label ? ` (${c.subject_label})` : "");

const HEAD = {
  breached: (c) => `${c.metric_label} is ${c.comparator} your limit for ${subjectName(c)}`,
  cleared: (c) => (c.value == null ? `${c.metric_label} no longer has a value for ${subjectName(c)}` : `${c.metric_label} is back inside your limit for ${subjectName(c)}`),
  coverage_lost: (c) => `We cannot check ${c.metric_label} for ${subjectName(c)}`,
  coverage_restored: (c) => `We can check ${c.metric_label} for ${subjectName(c)} again`,
  corrected: (c) => `Correction: ${c.metric_label} for ${subjectName(c)}`,
};

/** The lines of one event, first the headline. Plain text, not escaped. */
export function eventLines(item) {
  const p = item.payload || {}, c = p.content || {};
  const out = [(HEAD[p.type] || ((x) => `Alert for ${subjectName(x)}`))(c)];
  if (p.type === "coverage_lost") {
    out.push(`No usable value since ${day(p.since ?? p.at)} (${String(p.reason || p.status || "no data").replace(/_/g, " ")}). Your rule cannot fire until data returns.`);
    out.push(p.state === "breached" ? "The last value we saw was past your limit." : "This does not mean that nothing changed.");
  } else {
    if (p.type === "cleared" && c.value == null) out.push("The published figure no longer applies, so your limit is not crossed. This does not mean that the risk is gone.");
    out.push(`Value: ${val(c.value, c.unit)}. Your limit: ${c.comparator} ${val(c.trigger, c.unit)}.`);
  }
  if (p.type === "corrected") out.push(`An earlier alert gave ${val(p.previous_value, c.unit)}. The published figure was revised.`);
  if (c.correction && p.type !== "corrected") out.push("The published figure behind an earlier alert was revised.");
  if (c.correction?.reason) out.push(`Reason given: ${c.correction.reason}`);
  if (c.published_as === "rolled_back") out.push("An earlier published figure was put back in place of a later one. This change may not be a market move.");
  if (c.published_as === "restated") out.push(`This figure replaces one published earlier. This change may not be a market move.${c.revision_reason ? ` Reason given: ${c.revision_reason}` : ""}`);
  if (c.members && c.members.usable < c.members.total) out.push(`Based on ${c.members.usable} of ${c.members.total} assets. The others had no usable value.`);
  if (c.coincides_with_model_change) out.push("The model version changed at the same time, so part of this change may come from the method.");
  if (c.as_of) out.push(`Data as of ${day(c.as_of)}${c.model_version ? `, model ${c.model_version}` : ""}.`);
  if (c.permalink) out.push(SITE + c.permalink);
  return out;
}

export function render(message) {
  const blocks = message.items.map(eventLines);
  const n = blocks.length + (message.overflow?.count || 0);
  const part = message.digest_part ? ` (part ${message.digest_part.index} of ${message.digest_part.of})` : "";
  const subject = "[DeFi Scoring] " + (n === 1 ? blocks[0][0] : message.digest ? `${n} alerts held during your quiet hours${part}` : `${n} alerts`);
  const tail = [];
  if (message.overflow) tail.push(`${message.overflow.count} more alerts are listed on your alerts page.`);
  tail.push(`Your alerts: ${SITE}/dashboard/alerts/`, NOT_ADVICE);
  const text = [...blocks.map((b) => b.join("\n")), tail.join("\n")].join("\n\n");
  const line = (l) => (l.startsWith(SITE + "/") ? `<a href="${escapeHtml(encodeURI(l)).replace(/"/g, "%22")}">Open the published figure</a>` : escapeHtml(l));
  const html = blocks.map(([h, ...rest]) => `<h2 style="font:600 16px Inter,sans-serif">${escapeHtml(h)}</h2><p style="font:14px Inter,sans-serif">${rest.map(line).join("<br>")}</p>`).join("\n") +
    `\n<p style="font:12px Inter,sans-serif">${tail.map(escapeHtml).join("<br>")}</p>`;
  const telegram = clip([...blocks.map(([h, ...rest]) => [`<b>${escapeHtml(h)}</b>`, ...rest.map(line)].join("\n")), tail.map(escapeHtml).join("\n")]);
  return { subject: subject.replace(/[\r\n]+/g, " ").slice(0, 200), text, html, telegram };
}

// Telegram refuses more than 4096 characters. Whole blocks are dropped, so no tag is cut open.
function clip(blocks, max = 4000) {
  const tail = blocks.pop();
  const kept = [];
  let size = tail.length + 80;
  for (const b of blocks) { if (size + b.length + 2 > max) break; kept.push(b); size += b.length + 2; }
  if (kept.length < blocks.length) kept.push(`${blocks.length - kept.length} more alerts are listed on your alerts page.`);
  return [...kept, tail].join("\n\n");
}

export function webhookBody(message) {
  return {
    event: "alert.subject", idempotency_key: message.idempotency_key, digest: message.digest === true,
    ...(message.digest_part ? { digest_part: message.digest_part } : {}), ...(message.overflow ? { overflow: message.overflow } : {}),
    alerts: message.items.map((i) => ({ event_id: i.event_id, rule_id: i.rule_id, occurred_at: new Date(i.occurred_at).toISOString(), type: i.payload?.type ?? null, ...(i.payload?.content || {}) })),
  };
}

/** An error dispatch() reads: "rejected" and "unknown" are final, null is retried. */
export function sendError(message, outcome = null) { const e = new Error(message); if (outcome) e.outcome = outcome; return e; }

/** A transport answer → nothing, or the error that says whether to try again. */
export function settle(res) {
  if (res?.ok) return;
  const error = String(res?.error || "send_failed");
  const status = res?.status ?? Number(/^[a-z_]+_failed: (\d{3})\b/.exec(error)?.[1] || 0);
  // Nothing left for the receiver: the request was never made.
  if (/^gmail_token_failed/.test(error)) throw sendError(error);
  if (/^(unsafe_url|missing_|signing_failed|telegram_api_error|[a-z]+_not_configured)/.test(error)) throw sendError(error, "rejected");
  if (NO_ANSWER_BEHIND.has(status)) throw sendError(error, "unknown");
  if (status === 408 || status === 429 || status >= 500) throw sendError(error);
  if (status >= 300) throw sendError(error, "rejected");
  throw sendError(error, "unknown");
}

/**
 * The sender for one user's messages. The address is read when sending, and
 * only for a channel that is still the user's and still verified, so a removed
 * or unverified channel, or an account suspended or without its plan
 * meanwhile, receives nothing. A webhook needs Plus, as in handlers/cron.js.
 */
export function alertSender(env, db, userId, transports = {}) {
  const t = { email: sendEmail, telegram: sendTelegram, webhook: sendWebhook, ...transports };
  return {
    async send(m) {
      const ch = await db.prepare(`SELECT kind, destination, secret, (kind <> 'webhook' OR ${onPlanSql("alert_channels.user_id", "plus")}) AS in_plan FROM alert_channels
        WHERE id = ? AND user_id = ? AND is_verified = 1 AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id AND u.suspended_at IS NULL) AND ${onPlanSql("alert_channels.user_id", "pro")}`).bind(m.channel_id, userId).first();
      if (!ch) throw sendError("channel_removed_or_unverified", "rejected");
      if (!ch.in_plan) throw sendError("webhook_not_in_plan", "rejected");
      const r = render(m);
      const call = async (f) => { let res; try { res = await f(); } catch (e) { throw sendError(String(e?.message || e), "unknown"); } settle(res); };
      if (ch.kind === "email") {
        if (!transports.email && !emailConfigured(env)) throw sendError("email_not_configured", "rejected");
        return call(() => t.email(env, { to: ch.destination, subject: r.subject, html: r.html, text: r.text }));
      }
      if (ch.kind === "telegram") {
        if (!transports.telegram && !telegramConfigured(env)) throw sendError("telegram_not_configured", "rejected");
        return call(() => t.telegram(env, { chatId: ch.destination, text: r.telegram }));
      }
      if (ch.kind === "webhook") {
        const guard = validateWebhookUrl(ch.destination);
        if (!guard.ok) throw sendError(`unsafe_url:${guard.error}`, "rejected");
        if (!ch.secret) throw sendError("missing_secret", "rejected");
        return call(() => t.webhook(env, { url: guard.url, secret: ch.secret, deliveryId: m.idempotency_key, payload: webhookBody(m) }));
      }
      throw sendError("unknown_channel_kind", "rejected");
    },
  };
}
