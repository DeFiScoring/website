/**
 * worker/lib/reviewer-api.js — HTTP-shaped handlers for reviewer records over
 * a ReviewerStore (worker/lib/reviewer-store.js). Each handler returns
 * { status, body }, so a route can return it as JSON unchanged. No route is
 * wired here: routes in worker/index.js go through session 03 (#200).
 *
 * Contract: docs/data-contracts/reviewer-api.md.
 *
 *   readReport          permitted read of a stored report (#234)
 *   verifyReportPublic  hash check, no content (#234)
 *   regenerateReport    regenerate-and-compare from stored identifiers (#234)
 *   incidentAction      scoped acknowledge / disposition / reopen (#232)
 *   replayAttribution   re-run attribution from stored snapshots (#232)
 *   itemAction          review-queue claim / release / resolve / dismiss (#235)
 *   recordHistory       append-only history and chain status (#232–#235)
 *
 * Common rules:
 *   - A session is checked first; an invalid one is 401 and returns nothing.
 *   - A record the caller may not read is 404, the same answer as a missing
 *     one, so existence is not disclosed.
 *   - Every state change and every refused change is appended to the history
 *     before the handler answers. If the append fails, the change is refused.
 *   - State is committed with compare-and-set. If another writer won between
 *     load and commit, a `not_applied` entry references the orphaned audit
 *     entry, and the answer is 409 stale_version.
 */

import { verifyStored, verifyRegeneration, reportStatus, publicVerify, canonicalJson } from "./report-record.js";
import { applyAction, attribute } from "./incidents.js";
import { transition } from "./review-queue.js";

export const REVIEWER_API_VERSION = "1.0.0";

const res = (status, body) => ({ status, body });
const err = (status, error, extra = {}) => res(status, { error, ...extra });

function sessionError(s, now) {
  if (!s || !s.user_id) return err(401, "not_authenticated");
  if (s.revoked || !(s.expires_at > now)) return err(401, "session_invalid");
  return null;
}
const isReviewer = (s) => s.role === "reviewer";
/** scope: { all: true } | { subjects: [id…] }. No scope means nothing. */
export function inScope(session, subjectId) {
  const sc = session?.scope;
  return !!sc && (sc.all === true || (Array.isArray(sc.subjects) && sc.subjects.includes(subjectId)));
}

/* ---------- #234 reports ---------- */

/**
 * Owner (requested_by) or an in-scope reviewer may read. Others get 404.
 * The stored copy is re-hashed on every read; a mismatch is 500 with no
 * content, and is recorded.
 */
export async function readReport(store, { report_id, session, now, retained, changes }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const record = await store.getReport(report_id);
  if (record?.deleted_at) {
    // Deleted (#234): the owner is told so; anyone else gets the usual 404.
    return record.requested_by === session.user_id
      ? err(410, "deleted", { report_id, deleted_at: record.deleted_at }) : err(404, "not_found");
  }
  const allowed = record && (record.requested_by === session.user_id ||
    (isReviewer(session) && inScope(session, record.subject.id)));
  if (!allowed) return err(404, "not_found");
  const v = verifyStored(record);
  if (!v.matches) {
    store.append({ report_id, action: "integrity_failure", actor: session.user_id, at: now,
      stored_hash: v.stored_hash, computed_hash: v.computed_hash });
    return err(500, "integrity_check_failed", { report_id });
  }
  store.append({ report_id, action: "read", actor: session.user_id, role: session.role ?? null, at: now });
  return res(200, {
    report: record,
    verification: { content_hash: record.content_hash, matches: true },
    status: reportStatus(record, { retained, changes }),
  });
}

/** Public: { id, hash } → known or not. No content, same shape for unknown id and wrong hash. */
export function verifyReportPublic(store, { id, hash }) {
  const r = publicVerify((x) => store.lookupReportHash(x), id, hash);
  return r.ok ? res(200, { known: r.known, created_at: r.created_at }) : err(r.http, r.error);
}

/**
 * Reviewer only. regenerate(inputs) → snapshot rebuilt from the stored
 * identifiers (injected; the tests use a fixture renderer).
 */
export async function regenerateReport(store, { report_id, session, now, regenerate, retained }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const record = await store.getReport(report_id);
  if (!record || record.deleted_at || !isReviewer(session) || !inScope(session, record.subject.id)) return err(404, "not_found");
  const st = reportStatus(record, { retained });
  if (!st.can_regenerate) return err(409, "inputs_not_retained", { reason: st.regenerate_disabled_reason });
  const regenerated = await regenerate(structuredClone(record.inputs), record.type);
  const v = verifyRegeneration(record, regenerated);
  store.append({ report_id, action: "regenerate", actor: session.user_id, at: now,
    matches: v.matches, regenerated_hash: v.regenerated_hash, differences: v.differences.length });
  return res(200, v);
}

/* ---------- #232 incidents ---------- */

export async function incidentAction(store, { incident_id, action, session, if_match, now }) {
  const incident = await store.getIncident(incident_id);
  const refuse = (r) => {
    try { store.append({ incident_id, action: action?.type ?? null, actor: session?.user_id ?? null, at: now, refused: r.body.error }); }
    catch { /* a refusal stays a refusal */ }
    return r;
  };
  const bad = sessionError(session, now);
  if (bad) return refuse(bad);
  if (!incident || !isReviewer(session)) return refuse(err(404, "not_found"));
  if (!inScope(session, incident.subject)) return refuse(err(403, "out_of_scope", { subject: incident.subject }));

  const out = applyAction(incident, action, { session, now, if_match, writeAudit: (e) => store.append(e) });
  if (!out.ok) {
    const { ok, http, error, ...extra } = out;
    return http === 500 ? err(500, error) : refuse(err(http, error, extra));
  }
  if (!(await store.casIncident(incident_id, incident.version, out.incident))) {
    const cur = await store.getIncident(incident_id);
    store.append({ incident_id, action: "not_applied", actor: session.user_id, at: now,
      reason: "concurrent_update", superseded_entry: { action: out.audit.action, after_version: out.audit.after.version } });
    return err(409, "stale_version", { current_version: cur.version, status: cur.status });
  }
  return res(200, { incident: out.incident, audit: out.audit });
}

/**
 * Re-run attribution from the incident's stored before/after snapshots and
 * compare with the stored attribution. Reviewer only.
 */
export async function replayAttribution(store, { incident_id, session, now, evaluate }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const incident = await store.getIncident(incident_id);
  if (!incident || !isReviewer(session) || !inScope(session, incident.subject)) return err(404, "not_found");
  if (!incident.snapshots?.before || !incident.snapshots?.after) {
    return res(200, { matches: null, status: "unavailable", reason: "incident has no stored snapshots" });
  }
  const precision = incident.attribution?.precision ?? 0;
  const replayed = attribute(incident.snapshots.before, incident.snapshots.after, evaluate, { precision });
  const matches = incident.attribution ? canonicalJson(replayed) === canonicalJson(incident.attribution) : null;
  store.append({ incident_id, action: "replay_attribution", actor: session.user_id, at: now, matches });
  return res(200, { matches, stored: incident.attribution ?? null, replayed });
}

/* ---------- #235 review queue ---------- */

export async function itemAction(store, { item_id, action, actor, session, if_match, now, authorize }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const item = await store.getItem(item_id);
  if (!item) return err(404, "not_found");
  const out = transition(item, action, {
    actor: actor ?? { user_id: session.user_id, role: session.role }, now, if_match, authorize,
    writeAudit: (e) => store.append(e),
  });
  if (!out.ok) {
    const { ok, http, error, ...extra } = out;
    return err(http, error, extra);
  }
  if (!(await store.casItem(item_id, item.version, out.item))) {
    const cur = await store.getItem(item_id);
    store.append({ item_id, action: "not_applied", actor: session.user_id, at: now,
      reason: "concurrent_update", superseded_entry: { action: out.audit.action, after_version: out.audit.after.version } });
    return err(409, "stale_version", { current_version: cur.version, state: cur.state, holder: cur.holder });
  }
  return res(200, { item: out.item, audit: out.audit });
}

/* ---------- history ---------- */

/** ref: "incident:<id>" | "item:<id>" | "report:<id>". Reviewer only. */
export async function recordHistory(store, { ref, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  if (!isReviewer(session)) return err(404, "not_found");
  const entries = await store.history(ref);
  const chain = await store.verifyChain();
  return res(200, { ref, entries, chain });
}
