// worker/lib/review-queue.js
// ----------------------------------------------------------------------------
// Research review queue (#235). Contract: docs/data-contracts/review-queue.md.
//
// One item model for every kind of research work. Producing subsystems create
// items through one contract; the queue never computes findings itself and
// never holds the decision. A resolution is a link to the record in the owning
// workflow. Pure: no D1, KV, fetch or clock. Authorization (#239) and the
// durable audit write (#236) are injected.
//
//   createItem(items, request, now)              → { item, created } (duplicate cause → existing item)
//   evidenceDueRequests(evidence, now)           → create requests (no manual action)
//   overrideExpiryRequests(overrides, now, ms)   → create requests
//   transition(item, action, ctx)                → { ok, item, audit } | { ok: false, http, error, holder? }
//   subjectView(item, registry)                  → merged / retired subject display
//   queueMetrics(items, now)                     → counts and oldest open age per type
//   publicResearchStatus(items, subjectId)       → { research_pending } and nothing else
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";

export const REVIEW_QUEUE_CONTRACT_VERSION = "1.0.0";

export const ITEM_TYPES = Object.freeze([
  "evidence_review_due", "override_expiring", "correction_request",
  "reconciliation_finding", "withheld_missing_fact", "model_card_review_due",
  "model_monitoring_breach",
]);
export const STATE = Object.freeze({ OPEN: "open", CLAIMED: "claimed", RESOLVED: "resolved", DISMISSED: "dismissed" });
const ACTIVE = new Set([STATE.OPEN, STATE.CLAIMED]);

/* ---------- creation ---------- */

/**
 * request: { type, subject_id, cause_ref, reason, due_at?, links?: { evidence_id?, snapshot_id?, … }, source }
 * cause_ref identifies the cause inside the producer (an evidence id and its
 * review-by date, an override id and its expiry, a correction request id).
 * Same (type, subject, cause) while an item is open or claimed → that item.
 */
export function createItem(items, request, now) {
  if (!ITEM_TYPES.includes(request?.type)) throw new TypeError("unknown item type " + JSON.stringify(request?.type));
  for (const k of ["subject_id", "cause_ref", "reason", "source"]) {
    if (typeof request[k] !== "string" || !request[k]) throw new TypeError(`${k} required`);
  }
  const cause_key = `${request.type}|${request.subject_id}|${request.cause_ref}`;
  const existing = items.find((i) => i.cause_key === cause_key && ACTIVE.has(i.state));
  if (existing) return { item: existing, created: false };
  const item = Object.freeze({
    id: "rqi_" + hex(sha256(utf8(`${cause_key}\u0000${now}`))).slice(0, 24),
    type: request.type,
    subject_id: request.subject_id,
    cause_key,
    reason: request.reason,
    source: request.source,
    links: Object.freeze({ ...(request.links || {}) }),
    created_at: now,
    due_at: request.due_at ?? null,
    state: STATE.OPEN,
    holder: null,
    resolution: null,
    version: 1,
  });
  return { item, created: true };
}

/** Evidence records at or past their review-by date. */
// review_by is epoch ms, or an ISO date as curated evidence stores it.
const dueMs = (v) => (typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN);
export function evidenceDueRequests(evidence, now) {
  return evidence.filter((e) => e.status !== "superseded" && Number.isFinite(dueMs(e.review_by)) && dueMs(e.review_by) <= now)
    .map((e) => ({
      type: "evidence_review_due", subject_id: e.subject_id, cause_ref: `${e.id}@${dueMs(e.review_by)}`,
      reason: "evidence reached its review-by date", due_at: dueMs(e.review_by), source: "evidence",
      links: { evidence_id: e.id },
    }));
}

/** Overrides whose expiry falls within the notice period (and not yet expired long ago). */
export function overrideExpiryRequests(overrides, now, notice_ms = 14 * 86400_000) {
  return overrides.filter((o) => o.active && Number.isFinite(o.expires_at) && o.expires_at - now <= notice_ms)
    .map((o) => ({
      type: "override_expiring", subject_id: o.subject_id, cause_ref: `${o.id}@${o.expires_at}`,
      reason: o.expires_at <= now ? "override has expired" : "override expires within the notice period",
      due_at: o.expires_at, source: "overrides", links: { override_id: o.id },
    }));
}

/* ---------- transitions ---------- */

const ACTIONS = {
  claim:   { from: [STATE.OPEN] },
  release: { from: [STATE.CLAIMED] },
  resolve: { from: [STATE.OPEN, STATE.CLAIMED] },
  dismiss: { from: [STATE.OPEN, STATE.CLAIMED] },
};
const fail = (http, error, extra = {}) => ({ ok: false, http, error, ...extra });

/**
 * action: { type: claim|release|resolve|dismiss, reason?, resolved_by? { kind, id } }
 * ctx:    { actor { user_id, role }, now, if_match, authorize(role, action, itemType) → bool, writeAudit(record),
 *           holder_lapsed? }   true when the holder may no longer act (holder-access.js): claim takes the item over
 *
 * Every attempt, allowed or refused, is written to the audit log. A refused
 * transition is logged with `refused: <error>` and changes nothing. If the
 * audit write throws, the transition fails.
 */
export function transition(item, action, ctx) {
  const actor = ctx?.actor;
  const record = (extra) => ({
    item_id: item.id, item_type: item.type, action: action?.type ?? null,
    actor: actor?.user_id ?? null, role: actor?.role ?? null, at: ctx?.now ?? null,
    before: { state: item.state, holder: item.holder, version: item.version },
    reason: typeof action?.reason === "string" ? action.reason.trim() || null : null,
    ...extra,
  });
  const refuse = (http, error, extra = {}) => {
    try { ctx?.writeAudit?.(record({ refused: error })); } catch { /* a refusal stays a refusal */ }
    return fail(http, error, extra);
  };

  if (!actor?.user_id) return refuse(401, "not_authenticated");
  const spec = Object.hasOwn(ACTIONS, action?.type) ? ACTIONS[action.type] : null;
  if (!spec) return refuse(400, "unknown_action");
  if (!ctx.authorize?.(actor.role, action.type, item.type)) return refuse(403, "forbidden");
  if (ctx.if_match !== item.version) {
    return refuse(409, "stale_version", { current_version: item.version, state: item.state, holder: item.holder });
  }
  const takeover = action.type === "claim" && item.state === STATE.CLAIMED && item.holder !== actor.user_id && ctx.holder_lapsed === true;
  if (!takeover && !spec.from.includes(item.state)) return refuse(409, "invalid_transition", { state: item.state, holder: item.holder });
  if (item.state === STATE.CLAIMED && item.holder !== actor.user_id && action.type !== "claim") {
    return refuse(409, "claimed_by_other", { holder: item.holder });
  }

  const reason = typeof action.reason === "string" ? action.reason.trim() : "";
  let next;
  switch (action.type) {
    case "claim": next = { state: STATE.CLAIMED, holder: actor.user_id }; break;
    case "release": next = { state: STATE.OPEN, holder: null }; break;
    case "resolve": {
      const r = action.resolved_by;
      if (!r || typeof r.kind !== "string" || typeof r.id !== "string" || !r.kind || !r.id) {
        return refuse(422, "resolution_link_required");
      }
      next = { state: STATE.RESOLVED, holder: null, resolution: Object.freeze({ kind: r.kind, id: r.id }) };
      break;
    }
    case "dismiss":
      if (!reason) return refuse(422, "reason_required");
      next = { state: STATE.DISMISSED, holder: null, resolution: Object.freeze({ kind: "dismissed", reason }) };
      break;
  }
  const audit = Object.freeze(record({ after: { state: next.state, holder: next.holder, version: item.version + 1 },
    resolution: next.resolution ?? null, ...(takeover ? { takeover: "holder_without_access" } : {}) }));
  try { ctx.writeAudit(audit); } catch { return fail(500, "audit_write_failed"); }
  return { ok: true, item: Object.freeze({ ...item, ...next, version: item.version + 1 }), audit };
}

/* ---------- views ---------- */

/** registry(subject_id) → { status: active|merged|retired, merged_into? } | null (#152). */
export function subjectView(item, registry) {
  const s = registry(item.subject_id);
  if (!s) return { subject_id: item.subject_id, status: "unknown", actionable: false, note: "subject not found in the registry" };
  if (s.status === "merged") {
    return { subject_id: item.subject_id, status: "merged", merged_into: s.merged_into, actionable: true,
      note: `subject was merged into ${s.merged_into} after this item was created` };
  }
  if (s.status === "retired") return { subject_id: item.subject_id, status: "retired", actionable: true, note: "subject was retired" };
  return { subject_id: item.subject_id, status: "active", actionable: true, note: null };
}

/** Whether the item's linked evidence has been superseded since the item was created. */
export function linkedEvidenceState(item, evidenceLookup) {
  const id = item.links?.evidence_id;
  if (!id) return null;
  const e = evidenceLookup(id);
  if (!e) return { evidence_id: id, status: "missing" };
  return { evidence_id: id, status: e.status === "superseded" ? "superseded" : "current", superseded_by: e.superseded_by ?? null };
}

/**
 * For the reviewer list: whether this role can act on the item. Items the
 * role can't act on are still shown, with the reason.
 *
 * The top-level booleans and `reason` say what the ROLE may do with this item
 * type. `actions` says, per action, whether THIS user can do it now and, if
 * not, why, using the same rules as transition() (so the list never offers an
 * action the server would refuse):
 *   role_not_permitted  the role may not take this action on this item type
 *   subject_unknown     the subject is not in the registry (registry injected)
 *   final_state         the item is resolved or dismissed
 *   claimed_by_other    another reviewer holds it (`holder` names them)
 *   already_holder      claim on an item this user already holds
 *   not_claimed         release on an item nobody holds
 * opts: { user_id?, registry?(subject_id) } — without user_id, holder checks
 * treat the caller as not the holder. `holder_lapsed` as in transition().
 */
export const NOT_ACTIONABLE_REASONS = Object.freeze([
  "role_not_permitted", "subject_unknown", "final_state", "claimed_by_other", "already_holder", "not_claimed",
]);
export function itemPermissions(item, role, authorize, now, { user_id = null, registry = null, holder_lapsed = false } = {}) {
  const can = Object.fromEntries(Object.keys(ACTIONS).map((a) => [a, !!authorize(role, a, item.type)]));
  const subjectKnown = !registry || subjectView(item, registry).actionable;
  const mine = user_id != null && item.holder === user_id;
  const why = (a) => {
    if (!can[a]) return "role_not_permitted";
    if (!subjectKnown) return "subject_unknown";
    if (!ACTIVE.has(item.state)) return "final_state";
    if (item.state === STATE.CLAIMED && !mine) return a === "claim" && holder_lapsed ? null : "claimed_by_other";
    if (a === "claim" && item.state === STATE.CLAIMED) return "already_holder";
    if (a === "release" && item.state === STATE.OPEN) return "not_claimed";
    return null;
  };
  const actions = Object.fromEntries(Object.keys(ACTIONS).map((a) => {
    const r = why(a);
    return [a, r ? { allowed: false, reason: r, ...(r === "claimed_by_other" ? { holder: item.holder } : {}) } : { allowed: true, reason: null }];
  }));
  return {
    ...can,
    overdue: item.due_at != null && ACTIVE.has(item.state) && item.due_at < now,
    reason: Object.values(can).some(Boolean) ? null : `role ${role} cannot act on ${item.type} items`,
    actionable: Object.values(actions).some((x) => x.allowed),
    actions,
  };
}

/** Counts per type and state, and the age of the oldest open or claimed item per type. */
export function queueMetrics(items, now) {
  const out = {};
  for (const t of ITEM_TYPES) out[t] = { open: 0, claimed: 0, resolved: 0, dismissed: 0, oldest_active_age_ms: null, overdue: 0 };
  for (const i of items) {
    const m = out[i.type];
    m[i.state]++;
    if (ACTIVE.has(i.state)) {
      const age = now - i.created_at;
      if (m.oldest_active_age_ms == null || age > m.oldest_active_age_ms) m.oldest_active_age_ms = age;
      if (i.due_at != null && i.due_at < now) m.overdue++;
    }
  }
  return out;
}

/** Public site: only that research is pending for a withheld subject. */
export function publicResearchStatus(items, subjectId) {
  return { research_pending: items.some((i) => i.subject_id === subjectId && ACTIVE.has(i.state)) };
}

function utf8(s) { return new TextEncoder().encode(s); }
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
