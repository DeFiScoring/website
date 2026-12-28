/**
 * worker/lib/held-alerts.js — quiet hours for wallet alerts (#228).
 *
 * The live scan (worker/handlers/cron.js) records an alert that fires in the
 * user's quiet hours as a `deferred` row instead of sending it. sendHeld()
 * runs at the start of each scan and sends what is due: one message for each
 * channel, listing every alert with its own time.
 *
 * As in the scan, nothing is sent without a claim, and a send with no known
 * outcome is never repeated: a person settles it (admin, reconcile).
 *
 * The quiet hours are read again before sending. If they were made longer
 * meanwhile, the alerts wait for the new end, at most two days in all.
 */
import { quietState, SEVERITY, DEFAULT_POLICY } from "./alert-delivery.js";
import { breachSeverity } from "./alert-pipeline.js";
import { whatFired, escapeHtml } from "./alerts.js";
import { onPlanSql } from "./tiers.js";
import { sha256Hex } from "./audit.js";

/** Most D1 calls that one channel's held alerts cost, and channels handled in one tick. */
export const HELD_MAX_D1 = 5;
const RETRY_MS = 15 * 60_000;
const MAX_GROUPS = 20, MAX_ROWS = 200, EXPIRY_MS = 24 * 3600_000;
const IDS = "(SELECT value FROM json_each(?))";

/** The user's stored preferences, or null. A failed read never holds an alert back. */
export async function readPrefs(db, userId) {
  try {
    const r = await db.prepare("SELECT prefs_json FROM alert_preferences WHERE user_id = ?").bind(userId).first();
    return r ? JSON.parse(r.prefs_json) : null;
  } catch { return null; }
}

/** When this alert may be sent on this channel: null for now, else the end of the quiet period (ms). */
export function heldUntil(prefs, channelId, rule, now) {
  if (!prefs) return null;
  const q = quietState(prefs, channelId, now);
  if (!q.quiet || SEVERITY[breachSeverity(rule)] >= (SEVERITY[prefs.bypass_severity] ?? Infinity)) return null;
  return q.until;
}

/** One message for `rows`, oldest first. Each row has wallet_address, kind, reason, snapshot, fired_at. */
export function heldMessage(rows, max = DEFAULT_POLICY.digest_max_items) {
  const shown = rows.slice(0, max), more = rows.length - shown.length, n = rows.length;
  const when = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const line = (r) => [whatFired(r.kind, r.snapshot), `wallet ${r.wallet_address.slice(0, 6)}…${r.wallet_address.slice(-4)}`, when(r.fired_at)];
  const head = n === 1 ? "1 alert held during your quiet hours" : `${n} alerts held during your quiet hours`;
  const rest = more ? `${more} more are listed on your alerts page.` : "";
  const note = "These are the values at the time of each alert. They may have changed since.";
  const url = "https://defiscoring.com/dashboard/alerts/";
  const lines = shown.map(line), h = (x) => escapeHtml(x);
  // Telegram refuses more than 4096 characters: drop whole items, never cut a tag.
  const tg = [];
  let size = 400;
  for (const l of lines) { const s = `• <b>${h(l[0])}</b>, ${h(l[1])}, ${h(l[2])}`; if (size + s.length > 4000) break; size += s.length + 1; tg.push(s); }
  const tgMore = n - tg.length;
  return {
    subject: `[DeFi Scoring] ${head}`,
    text: [head, "", ...lines.map((l) => "- " + l.join(", ")), ...(rest ? ["", rest] : []), "", note, url].join("\n"),
    html: `<h2>${head}</h2><ul>${lines.map((l) => `<li><strong>${h(l[0])}</strong>, ${h(l[1])}, ${h(l[2])}</li>`).join("")}</ul>${rest ? `<p>${rest}</p>` : ""}<p>${note}</p><p><a href="${url}">Your alerts</a></p>`,
    telegram: [`<b>${head}</b>`, ...tg, ...(tgMore ? [`${tgMore} more are listed on your alerts page.`] : []), note, `<a href="${url}">Your alerts</a>`].join("\n"),
    webhook: { event: "alert.digest", held: "quiet_period", count: n, omitted: more,
      alerts: shown.map((r) => ({ fired_at: r.fired_at, rule: { id: r.rule_id, kind: r.kind, wallet_address: r.wallet_address }, reason: r.reason, snapshot: r.snapshot })) },
  };
}

/**
 * Sends the held alerts whose quiet period is over.
 * send(channel, message, messageId) → { ok, error?, status?, not_configured? };
 * known(result): the receiver certainly did not get it. mayPass(result): it only
 * said "not now", so the message is tried again RETRY_MS later.
 * left(): D1 calls still allowed. Returns { messages, sent, failed, unknown, expired, removed, waiting }.
 */
export async function sendHeld(db, { now, send, known, mayPass = () => false, left = () => Infinity, reserve = 0 }) {
  const out = { messages: 0, sent: 0, failed: 0, unknown: 0, expired: 0, removed: 0, waiting: 0 };
  if (left() < reserve + 1 + HELD_MAX_D1 + 1) return out;
  const { results: groups } = await db.prepare(`SELECT d.user_id, d.channel_id FROM alert_deliveries d JOIN users u ON u.id = d.user_id AND u.suspended_at IS NULL
      WHERE d.status = 'deferred' AND d.until_at <= ? AND ${onPlanSql("d.user_id", "pro")} GROUP BY d.user_id, d.channel_id ORDER BY MIN(d.until_at) LIMIT ?`).bind(now, MAX_GROUPS + 1).all();
  for (const g of groups.slice(0, MAX_GROUPS)) {
    if (left() < reserve + HELD_MAX_D1 + 1) { out.waiting++; continue; }
    // One channel that cannot be handled does not hold up the others.
    try { await sendGroup(db, g, { now, send, known, mayPass }, out); }
    catch (e) { out.waiting++; console.warn("[cron] a held message could not be sent:", String(e.message).slice(0, 120)); }
  }
  if (groups.length > MAX_GROUPS) out.waiting++;
  return out;
}

/** The held alerts of one channel: drop, hold again, or claim and send. */
async function sendGroup(db, g, { now, send, known, mayPass }, out) {
  const { results } = await db.prepare(`SELECT d.id, d.rule_id, d.fired_at, d.until_at, d.payload_json, r.wallet_address, r.channels_json, c.id AS cid, c.kind AS ckind, c.destination, c.secret,
        c.is_verified AND u.suspended_at IS NULL AND (c.kind <> 'webhook' OR ${onPlanSql("d.user_id", "plus")}) AS usable
      FROM alert_deliveries d JOIN alert_rules r ON r.id = d.rule_id JOIN users u ON u.id = d.user_id LEFT JOIN alert_channels c ON c.id = d.channel_id AND c.user_id = d.user_id
      WHERE d.user_id = ? AND d.channel_id IS ? AND d.status = 'deferred' AND d.until_at <= ? ORDER BY d.fired_at, d.id LIMIT ?`).bind(g.user_id, g.channel_id, now, MAX_ROWS).all();
  const due = [], dropped = [];
  for (const r of results) {
    const named = JSON.parse(r.channels_json || "[]").includes(r.ckind);
    const why = !r.usable || !named ? "recipient_removed" : now - r.until_at > EXPIRY_MS || now - r.fired_at > 2 * EXPIRY_MS ? "expired" : null;
    if (why) dropped.push([r.id, why]); else due.push({ ...r, ...JSON.parse(r.payload_json) });
  }
  if (dropped.length) {
    await db.prepare(`UPDATE alert_deliveries SET status = 'suppressed', reason = (SELECT json_extract(value, '$[1]') FROM json_each(?) WHERE json_extract(value, '$[0]') = alert_deliveries.id)
        WHERE status = 'deferred' AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))`).bind(JSON.stringify(dropped), JSON.stringify(dropped)).run();
    for (const [, why] of dropped) out[why === "expired" ? "expired" : "removed"]++;
  }
  if (!due.length) return;

  const quiet = quietState(await readPrefs(db, g.user_id) || {}, g.channel_id, now);
  if (quiet.quiet) {
    await db.prepare(`UPDATE alert_deliveries SET until_at = ? WHERE id IN ${IDS} AND status = 'deferred'`).bind(quiet.until, JSON.stringify(due.map((r) => r.id))).run();
    return;
  }

  // Claim all of them or none: an overlapping tick that holds one sends the message.
  const ids = JSON.stringify(due.map((r) => r.id)), message_id = "msg_" + sha256Hex(ids).slice(0, 32);
  const claim = await db.prepare(`UPDATE alert_deliveries SET status = 'sending', claimed_at = ?, message_id = ? WHERE id IN ${IDS} AND status = 'deferred'
      AND (SELECT COUNT(*) FROM alert_deliveries WHERE id IN ${IDS} AND status = 'deferred') = ?`).bind(now, message_id, ids, ids, due.length).run();
  if (claim.meta.changes !== due.length) return;
  out.messages++;
  let r;
  try { r = await send({ id: due[0].cid, kind: due[0].ckind, destination: due[0].destination, secret: due[0].secret }, heldMessage(due), message_id); }
  catch (e) { r = { ok: false, error: e.message }; }
  if (!r.ok && mayPass(r)) {
    out.waiting++;
    await db.prepare(`UPDATE alert_deliveries SET status = 'deferred', until_at = ?, claimed_at = NULL, message_id = NULL WHERE id IN ${IDS} AND status = 'sending'`).bind(now + RETRY_MS, ids).run();
    return;
  }
  const result = r.ok ? "sent" : known(r) ? "failed" : "unknown";
  out[result]++;
  // Unknown stays `sending`, as in the scan. If this write fails, so does a sent one.
  const patch = { sent: ["sent", "digest", null, now], failed: ["failed", null, r.error || null, null], unknown: ["sending", "outcome_unknown", `outcome_unknown:${String(r.error || "").slice(0, 200)}`, null] }[result];
  await db.prepare(`UPDATE alert_deliveries SET status = ?, reason = ?, error_message = ?, delivered_at = ? WHERE id IN ${IDS} AND status = 'sending'`).bind(...patch, ids).run()
    .catch((e) => console.warn("[cron] could not record a held message:", String(e.message).slice(0, 120)));
}
