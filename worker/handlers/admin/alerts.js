/* DeFiScoring – Admin: alerts (deliveries view + replay)
 *
 *   GET   /api/admin/alerts/deliveries?status=&limit=&offset=
 *   POST  /api/admin/alerts/deliveries/{id}/replay
 *   POST  /api/admin/alerts/deliveries/{id}/reconcile  { outcome, reason }
 *
 * With ?source=subject the list holds the alerts of subject rules (assets,
 * watchlists, portfolios; #227) instead of wallet rules. Those can be
 * reconciled in the same way but not replayed: their content is dated.
 *
 * A replay goes only where a live alert may go: to a channel that is still
 * verified, of a member who is not suspended. An alert still held or queued
 * is not replayed, because the scan will send it.
 *
 * "Replay" re-sends the original payload through email or telegram via
 * the existing libs. We never mutate the original delivery row — we
 * append a NEW row with status='sent'|'failed' and a payload that
 * references the source delivery in `payload_json.replayed_from`.
 *
 * A row still in 'sending' has no known outcome: the message may have
 * arrived. It cannot be replayed. Someone finds out what happened and
 * records it with "reconcile" (#757), which sends nothing.
 */

import { requirePermission, checkActions, recordAudited, readReason } from "../../lib/admin.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { newId } from "../../lib/auth.js";
import { send as sendEmail, isConfigured as emailConfigured } from "../../lib/email.js";
import { send as sendTelegram, isConfigured as telegramConfigured } from "../../lib/telegram.js";
import { send as sendWebhook } from "../../lib/webhook.js";
import { formatAlertHtml, formatAlertText, formatAlertTelegram, titleFor } from "../../lib/alerts.js";
import { knownRejection } from "../cron.js";
import { DEFAULT_POLICY } from "../../lib/alert-delivery.js";
import { allWithOptionalColumns } from "../../lib/schema-window.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

// The deliveries list is a support view: it says where an alert went and
// whether it arrived, never the secret part of the destination or the
// tenant's alert content (#759/S03 support-view check). A webhook URL can
// carry its token in the path or query, so only its origin is shown; an
// email keeps its first character and domain; a telegram chat id keeps its
// last four digits. The replay route still reads the full destination
// server-side; nothing here changes what is sent.
export function maskDestination(kind, destination) {
  if (destination == null || destination === "") return null;
  const d = String(destination);
  if (kind === "webhook") {
    try { const u = new URL(d); return `${u.protocol}//${u.host}/…`; } catch { return "[unparseable webhook]"; }
  }
  if (kind === "email") {
    const at = d.lastIndexOf("@");
    return at > 0 ? `${d[0]}…@${d.slice(at + 1)}` : "[email]";
  }
  if (kind === "telegram") return d.length > 4 ? `…${d.slice(-4)}` : "…";
  return "[hidden]";
}

// Error text from a failed send can quote the URL it called: keep its origin only.
export function scrubErrorText(text) {
  if (text == null) return null;
  return String(text).replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (m) => {
    try { const u = new URL(m); return `${u.protocol}//${u.host}/…`; } catch { return "[url]"; }
  });
}

const REPLAYABLE = ["sent", "failed", "suppressed"];
const LATER = ["reason", "claimed_at", "message_id"];
const LISTED = ["id", "rule_id", "channel_id", "user_id", "fired_at", "status", "reason", "claimed_at", "message_id", "delivered_at", "primary_wallet", "channel_kind"];

export async function handleAdminAlertDeliveries(request, env, url) {
  const auth = await requirePermission(request, env, "alerts.read");
  if (auth instanceof Response) return auth;

  const status = url.searchParams.get("status");
  const subject = url.searchParams.get("source") === "subject";
  const limit  = Math.max(1, Math.min(500, parseInt(url.searchParams.get("limit")  || "100", 10) || 100));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);

  const where = []; const binds = [];
  if (status) { where.push("d.status = ?"); binds.push(status); }
  const condition = where.join(" AND ") || "1";

  if (subject && !(await hasSubjectAlerts(env.HEALTH_DB))) return json({ success: false, error: "subject_alerts_not_installed" }, 503);
  binds.push(limit, offset);
  // These columns arrive with migration 0040; before it, no delivery has them (#82). The alert content is not read.
  const { result: rows } = await allWithOptionalColumns((col) => env.HEALTH_DB.prepare(fromSource(subject,
    `SELECT d.id, d.rule_id, d.channel_id, d.user_id, d.fired_at, d.status, d.error_message, d.delivered_at,
            ${LATER.map(col).join(", ")},
            u.primary_wallet, u.suspended_at, c.kind AS channel_kind, c.destination, c.is_verified
     FROM alert_deliveries d
     LEFT JOIN users u ON u.id = d.user_id
     LEFT JOIN alert_channels c ON c.id = d.channel_id
     WHERE ${condition}
     ORDER BY d.fired_at DESC LIMIT ? OFFSET ?`
  )).bind(...binds).all(), LATER);

  // Who may only read is offered no action: it would be refused.
  const mayAct = checkActions(auth, "alerts.replay") === null;
  const deliveries = (rows.results || []).map((r) => ({
    ...Object.fromEntries(LISTED.map((k) => [k, r[k] ?? null])),
    destination: maskDestination(r.channel_kind, r.destination),
    error_message: scrubErrorText(r.error_message),
    outcome_unknown: uncertain(r),
    can_reconcile: mayAct && uncertain(r),
    can_replay: mayAct && !subject && REPLAYABLE.includes(r.status) && r.reason !== "outcome_unknown" && !!r.is_verified && r.suspended_at == null,
  }));
  return json({ success: true, deliveries, limit, offset });
}

// Nobody knows the outcome: a claim whose lease has run out, or a subject
// alert that the next scan has since moved to failed: outcome_unknown.
const uncertain = (row, now = Date.now()) => (row.status === "failed" && row.reason === "outcome_unknown") ||
  (row.status === "sending" && now - (row.claimed_at ?? row.fired_at) >= DEFAULT_POLICY.sending_lease_ms);
// Migration 0071 may not be applied yet.
const hasSubjectAlerts = async (db) => !!(await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'subject_alert_deliveries'").first());
// The two delivery tables have the same columns. A statement names the wallet table, so that it can be planned (test/query-plans.mjs).
const fromSource = (subject, sql) => (subject ? sql.replace(/\balert_deliveries\b/g, "subject_alert_deliveries") : sql);
const OUTCOMES = Object.freeze({ delivered: "sent", not_delivered: "failed" });

/** Records what became of a send with no known outcome. Never sends. */
export async function handleAdminAlertReconcile(request, env, deliveryId) {
  const auth = await requirePermission(request, env, "alerts.replay");
  if (auth instanceof Response) return auth;
  let body; try { body = await request.json(); } catch { body = null; }
  const outcome = body && typeof body.outcome === "string" && Object.hasOwn(OUTCOMES, body.outcome) ? body.outcome : null;
  if (!outcome) return json({ success: false, error: "outcome_invalid", allowed: Object.keys(OUTCOMES) }, 400);

  const db = env.HEALTH_DB;
  const COLUMNS = "id, event_id, user_id, channel_id, status, reason, fired_at, claimed_at, message_id";
  const find = (subject) => db.prepare(fromSource(subject, `SELECT ${COLUMNS} FROM alert_deliveries WHERE id = ?`)).bind(deliveryId).first();
  let subject = false, row = await find(subject);
  if (!row && (await hasSubjectAlerts(db))) row = await find(subject = true);
  if (!row) return json({ success: false, error: "delivery_not_found" }, 404);
  if (!uncertain(row)) return json({ success: false, ...(row.status === "sending" ? { error: "still_sending" } : { error: "outcome_already_known", status: row.status }) }, 409);

  // One message can carry several alerts (a digest or a group). It arrived for
  // all of them or for none, so each gets the outcome, in one batch.
  const { results } = row.message_id == null ? { results: [row] }
    : await db.prepare(fromSource(subject, `SELECT ${COLUMNS} FROM alert_deliveries WHERE message_id = ? AND user_id = ? AND channel_id IS ?`)).bind(row.message_id, row.user_id, row.channel_id).all();
  const ids = results.filter((r) => uncertain(r)).map((r) => r.id);
  const status = OUTCOMES[outcome], reason = `confirmed_${outcome}`;
  try {
    await recordAudited(env, request, auth, {
      action: "alert.reconcile", targetId: row.id, before: { status: row.status },
      after: { status, event_id: row.event_id, source: subject ? "subject" : "wallet", alerts: ids.length }, reason: readReason(request, body),
    }, [
      // delivered_at stays empty: when it arrived is not known. row_json is the stored copy of a row (alert-store-d1.js).
      db.prepare(fromSource(subject, `UPDATE alert_deliveries SET status = ?, reason = ?, error_message = NULL,
          row_json = CASE WHEN row_json IS NULL THEN NULL ELSE json_set(row_json, '$.status', ?, '$.reason', ?) END
        WHERE id IN (SELECT value FROM json_each(?)) AND (status = 'sending' OR (status = 'failed' AND reason = 'outcome_unknown'))`)).bind(status, reason, status, reason, JSON.stringify(ids)),
      db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = ?").bind(ids.length),
    ]);
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }
  return json({ success: true, delivery_id: row.id, status, alerts: ids.length });
}

export async function handleAdminAlertReplay(request, env, deliveryId) {
  const auth = await requirePermission(request, env, "alerts.replay");
  if (auth instanceof Response) return auth;

  const orig = await env.HEALTH_DB.prepare(
    `SELECT d.id, d.rule_id, d.channel_id, d.user_id, d.payload_json, d.status, d.error_message,
            c.kind AS channel_kind, c.destination, c.is_verified, c.secret,
            u.suspended_at, r.kind AS rule_kind, r.wallet_address
     FROM alert_deliveries d
     LEFT JOIN alert_channels c ON c.id = d.channel_id
     LEFT JOIN users u ON u.id = d.user_id
     LEFT JOIN alert_rules r ON r.id = d.rule_id
     WHERE d.id = ?`
  ).bind(deliveryId).first();
  if (!orig) return json({ success: false, error: "delivery_not_found" }, 404);
  // It may have arrived: sending again could deliver it twice (#757).
  if (orig.status === "sending" || (orig.status === "failed" && /^outcome_unknown/.test(orig.error_message || ""))) return json({ success: false, error: "outcome_unknown" }, 409);
  if (!orig.channel_kind) return json({ success: false, error: "channel_no_longer_exists" }, 400);
  // Held or queued: the scan sends it, so a replay would make two.
  if (!REPLAYABLE.includes(orig.status)) return json({ success: false, error: "not_finished" }, 409);
  if (!orig.is_verified) return json({ success: false, error: "channel_not_verified" }, 409);
  if (orig.suspended_at != null) return json({ success: false, error: "user_suspended" }, 409);

  let payload;
  try { payload = JSON.parse(orig.payload_json || "{}") || {}; } catch { payload = {}; }
  // A stored alert keeps its figures, not its words: write those again.
  let words = payload.text || payload.html ? payload : null;
  if (!words && payload.snapshot && orig.wallet_address) {
    const rule = { id: orig.rule_id, kind: payload.kind || orig.rule_kind, wallet_address: orig.wallet_address };
    words = { subject: titleFor(rule.kind), html: formatAlertHtml(rule, payload), text: formatAlertText(rule, payload), telegram: formatAlertTelegram(rule, payload) };
  }
  if (!words && orig.channel_kind !== "webhook") return json({ success: false, error: "no_stored_content" }, 409);

  // Re-sending is an external effect: record the intent first (#236). If the
  // audit store cannot take it, nothing is sent.
  let body; try { body = await request.json(); } catch { body = {}; }
  const reason = readReason(request, body);
  let intent;
  try {
    intent = await recordAudited(env, request, auth, {
      action: "alert.replay", targetId: orig.id, before: null, after: {}, reason, outcome: "intent",
    });
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }

  let status = "failed", errorMsg = null, unknown = false;
  // The email and Telegram senders return a refusal, they do not throw it.
  const settle = (res) => { if (!res?.ok) { unknown = !knownRejection(res || {}); throw new Error("send_failed"); } };
  try {
    if (orig.channel_kind === "email") {
      if (!emailConfigured(env)) throw new Error("email_not_configured");
      settle(await sendEmail(env, {
        to:      orig.destination,
        subject: `[DeFi Scoring] Sent again: ${words.subject || "alert"}`,
        html:    words.html || words.text,
        text:    words.text || words.html,
      }));
      status = "sent";
    } else if (orig.channel_kind === "telegram") {
      if (!telegramConfigured(env)) throw new Error("telegram_not_configured");
      settle(await sendTelegram(env, {
        chatId: orig.destination,
        text:   words.telegram || words.text,
      }));
      status = "sent";
    } else if (orig.channel_kind === "webhook") {
      // Signed and SSRF-checked by lib/webhook.js exactly as a live delivery
      // is; `replayed_from` in the body tells the receiver this is not a new
      // firing so it can dedupe.
      const res = await sendWebhook(env, {
        url: orig.destination,
        secret: orig.secret,
        deliveryId: orig.id,
        payload: { ...payload, event: "alert.replayed", replayed_from: orig.id },
      });
      settle(res);
      status = "sent";
    } else {
      throw new Error("unsupported_channel_kind:" + orig.channel_kind);
    }
  } catch (e) {
    // A connection that broke after the request left: it may have arrived.
    if (!/^(send_failed|[a-z]+_not_configured|unsupported_channel_kind)/.test(String(e?.message))) unknown = true;
    errorMsg = unknown ? "outcome_unknown" : "delivery_failed";
  }

  // Append a new delivery row tagged as a replay.
  const now = Date.now();
  const newRow = {
    id: newId(),
    rule_id: orig.rule_id,
    channel_id: orig.channel_id,
    user_id: orig.user_id,
    fired_at: now,
    status,
    payload_json: JSON.stringify({ ...payload, replayed_from: orig.id, replayed_by: auth.user.id }),
    error_message: errorMsg,
    delivered_at: status === "sent" ? now : null,
  };
  // The new delivery row and the completion row commit together.
  const insertDelivery = env.HEALTH_DB.prepare(
    `INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at,
        status, payload_json, error_message, delivered_at${unknown ? ", reason" : ""})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${unknown ? ", 'outcome_unknown'" : ""})`
  ).bind(newRow.id, newRow.rule_id, newRow.channel_id, newRow.user_id,
         newRow.fired_at, newRow.status, newRow.payload_json,
         newRow.error_message, newRow.delivered_at);
  const completed = await recordAudited(env, request, auth, {
    action: "alert.replay", targetId: orig.id, before: null,
    after: { new_delivery_id: newRow.id, status, error: errorMsg },
    reason, outcome: status === "sent" ? "succeeded" : "failed",
    completesId: intent.id, reqId: intent.request_id,
  }, [insertDelivery]).catch(() => null);
  // The send happened whatever the audit store says: keep the delivery
  // history even if the completion row could not commit (the intent row
  // already records the attempt).
  if (!completed) await insertDelivery.run().catch(() => {});

  return json({ success: status === "sent", delivery_id: newRow.id, status, error: errorMsg, ...(completed ? {} : { audit: "intent_only" }) });
}
