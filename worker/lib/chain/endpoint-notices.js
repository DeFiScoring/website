/* DeFiScoring – operator notices for the automatic endpoint guard (#214)
 *
 * When the guard quarantines an endpoint it leaves a `guard_quarantine` row in
 * endpoint_events (0035). relayEndpointNotices() sends each such row once:
 *
 *   await relayEndpointNotices(env.HEALTH_DB, { sender, now });
 *
 * The claim → send → finish rule is dispatch() from alert-delivery.js (#228).
 * A notice is claimed before it is sent, so two overlapping runs send it once.
 * A definite refusal is retried with backoff up to `max_attempts`. If it is not
 * known whether the message went out (the process died, or the sender throws
 * OutcomeUnknown), the notice is recorded as failed: outcome_unknown and never
 * repeated; unresolvedNotices() lists it for a person to look at.
 *
 * `sender` is { send(message) }: it resolves when the message was accepted,
 * throws OutcomeUnknown when that is not known, and throws anything else when
 * it was refused. With no sender nothing is claimed or written.
 *
 * Nothing in the Worker calls this yet: who receives notices is an owner
 * decision. A message holds registry ids only, no locator or credential.
 */

import { dispatch, STATUS, REASON, DEFAULT_POLICY } from "../alert-delivery.js";

export const NOTICE_KIND = "guard_quarantine";

export class OutcomeUnknown extends Error {
  constructor() { super("outcome_unknown"); this.code = "outcome_unknown"; }
}

const SIGNAL_TEXT = Object.freeze({
  finalized_divergence: "it disagreed with the reference on a finalized block",
  wrong_network: "it answered for another network",
  unhealthy: "it stayed unhealthy",
});

/** The operator message for one event row joined with its endpoint. */
export function noticeMessage(row) {
  let detail = {};
  try { detail = JSON.parse(row.detail_json) || {}; } catch { /* the event itself is still reported */ }
  const why = SIGNAL_TEXT[row.signal] || `signal ${row.signal}`;
  const share = Number.isInteger(detail.from_bps) ? `${detail.from_bps / 100}%` : "unknown";
  return {
    id: row.id,
    delivery_ids: [row.id],
    idempotency_key: row.id,
    content: {
      subject: `Endpoint ${row.endpoint_id} was quarantined automatically`,
      text: [
        `Endpoint ${row.endpoint_id} on ${row.chain_id || "an unknown chain"} was quarantined because ${why}.`,
        `Before: ${detail.from_state || "unknown"}, ${share} of its traffic. Now it receives none.`,
        `Time: ${new Date(row.created_at).toISOString()}. Event: ${row.id}.`,
        "Its history and evidence are in the admin console under Nodes.",
      ].join("\n"),
    },
  };
}

const EVENT_COLUMNS = "e.id, e.endpoint_id, e.signal, e.detail_json, e.created_at, p.chain_id";
const DUE = `(n.event_id IS NULL OR n.status = '${STATUS.QUEUED}' OR (n.status = '${STATUS.RETRY_SCHEDULED}' AND n.next_at <= ?))`;

/** Send every due notice, oldest first. Returns counts by outcome. */
export async function relayEndpointNotices(db, { sender, now = Date.now(), limit = 20, policy = DEFAULT_POLICY } = {}) {
  if (!sender || typeof sender.send !== "function") return { configured: false, abandoned: 0, outcomes: {} };

  // A claim older than the lease belongs to a run that died: sent or not, nobody knows.
  const stale = await db.prepare(
    "UPDATE endpoint_notices SET status = ?, reason = ?, updated_at = ? WHERE status = ? AND claimed_at <= ?"
  ).bind(STATUS.FAILED, REASON.OUTCOME_UNKNOWN, now, STATUS.SENDING, now - policy.sending_lease_ms).run();

  const due = (await db.prepare(
    `SELECT ${EVENT_COLUMNS}, n.attempt FROM endpoint_events e
       LEFT JOIN endpoint_notices n ON n.event_id = e.id
       LEFT JOIN provider_endpoints p ON p.id = e.endpoint_id
      WHERE e.kind = ? AND e.delivered_at IS NULL AND ${DUE}
      ORDER BY e.created_at, e.id LIMIT ?`
  ).bind(NOTICE_KIND, now, limit).all()).results || [];

  const attempts = new Map(due.map((r) => [r.id, r.attempt || 0]));
  const unknown = new Set();
  const ledger = {
    get: (id) => ({ attempt: attempts.get(id) }),
    async claim([id], at) {
      const [, won] = await db.batch([
        db.prepare("INSERT INTO endpoint_notices (event_id, status, created_at, updated_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM endpoint_notices WHERE event_id = ?)")
          .bind(id, STATUS.QUEUED, at, at, id),
        db.prepare("UPDATE endpoint_notices SET status = ?, claimed_at = ?, next_at = NULL, reason = NULL, updated_at = ? " +
          "WHERE event_id = ? AND attempt = ? AND (status = ? OR (status = ? AND next_at <= ?))")
          .bind(STATUS.SENDING, at, at, id, attempts.get(id), STATUS.QUEUED, STATUS.RETRY_SCHEDULED, at),
      ]);
      return won.meta.changes === 1;
    },
    async finish([id], patch) {
      const p = unknown.has(id) ? { status: STATUS.FAILED, reason: REASON.OUTCOME_UNKNOWN, attempt: patch.attempt } : patch;
      const [done] = await db.batch([
        db.prepare("UPDATE endpoint_notices SET status = ?, reason = ?, attempt = ?, next_at = ?, delivered_at = ?, updated_at = ? WHERE event_id = ? AND status = ? AND claimed_at = ?")
          .bind(p.status, p.reason ?? null, p.attempt, p.next_at ?? null, p.delivered_at ?? null, now, id, STATUS.SENDING, now),
        db.prepare("UPDATE endpoint_events SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL AND EXISTS (SELECT 1 FROM endpoint_notices WHERE event_id = ? AND status = ?)")
          .bind(now, id, id, STATUS.SENT),
      ]);
      if (done.meta.changes !== 1) throw new Error("notice_claim_lost");
    },
  };
  const wrapped = {
    async send(m) {
      try { await sender.send(m); }
      catch (e) { if (e instanceof OutcomeUnknown) unknown.add(m.id); throw e; }
    },
  };

  const report = await dispatch(due.map(noticeMessage), { ledger, sender: wrapped, now, policy });
  const outcomes = {};
  for (const r of report) {
    const k = unknown.has(r.message_id) ? REASON.OUTCOME_UNKNOWN : r.outcome;
    outcomes[k] = (outcomes[k] || 0) + 1;
  }
  return { configured: true, abandoned: stale.meta.changes, outcomes };
}

/** Automatic quarantines whose notice was not confirmed as sent: waiting, retrying, or given up. */
export async function unresolvedNotices(db, { limit = 100 } = {}) {
  const rows = (await db.prepare(
    `SELECT ${EVENT_COLUMNS}, n.status, n.reason, n.attempt, n.next_at FROM endpoint_events e
       LEFT JOIN endpoint_notices n ON n.event_id = e.id
       LEFT JOIN provider_endpoints p ON p.id = e.endpoint_id
      WHERE e.kind = ? AND e.delivered_at IS NULL ORDER BY e.created_at, e.id LIMIT ?`
  ).bind(NOTICE_KIND, limit).all()).results || [];
  return rows.map((r) => ({
    event_id: r.id, endpoint_id: r.endpoint_id, chain_id: r.chain_id ?? null, signal: r.signal, created_at: r.created_at,
    status: r.status || STATUS.QUEUED, reason: r.reason ?? null, attempt: r.attempt || 0, next_at: r.next_at ?? null,
  }));
}
