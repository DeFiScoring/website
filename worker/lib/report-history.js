// worker/lib/report-history.js
// ----------------------------------------------------------------------------
// Export history (#234): the owner's list of stored report records, and user
// deletion. HTTP-shaped like reviewer-api.js: each handler returns
// { status, body }. Pure over a ReviewerStore (worker/lib/reviewer-store.js);
// no route is wired here (routes go through session 03, #200).
// Contract: docs/data-contracts/reviewer-api.md ("Export history").
//
//   listReports(store, { params, session, now, retained, changes, statusOf })
//     GET /api/v1/reports?type=&subject=&incident=&status=&limit=&cursor=
//   deleteReport(store, { report_id, session, now })
//     DELETE /api/v1/reports/{id}
//
// Only the owner (requested_by) lists or deletes. A record that is not the
// caller's is 404, the same as a missing one. Deleted records are never
// listed; reading one as its owner is 410 (reviewer-api.js readReport).
// ----------------------------------------------------------------------------

import { REPORT_TYPES, reportStatus } from "./report-record.js";

export const REPORT_HISTORY_VERSION = "1.0.0";
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 25;
const STATUSES = ["current", "superseded", "corrected", "inputs_not_retained"];

const res = (status, body) => ({ status, body });
const err = (status, error, extra = {}) => res(status, { error, ...extra });
function sessionError(s, now) {
  if (!s || !s.user_id) return err(401, "not_authenticated");
  if (s.revoked || !(s.expires_at > now)) return err(401, "session_invalid");
  return null;
}

/* ---------- query ---------- */

const csvOf = (allowed) => (v) => {
  const parts = v.split(",").map((x) => x.trim()).filter(Boolean);
  return parts.length && parts.every((p) => allowed.includes(p)) ? [...new Set(parts)] : undefined;
};
const idOf = (v) => (/^[A-Za-z0-9_.:-]{1,130}$/.test(v) ? v : undefined);
const SPEC = {
  type: csvOf(Object.keys(REPORT_TYPES)),
  subject: idOf,
  incident: idOf,
  status: csvOf(STATUSES),
  limit: (v) => (/^\d{1,3}$/.test(v) && +v >= 1 && +v <= MAX_LIMIT ? +v : undefined),
  cursor: (v) => decodeCursor(v) ?? undefined,
};

export function parseReportQuery(params) {
  const list = params && typeof params.entries === "function" ? [...params.entries()]
    : Object.entries(params || {}).map(([k, v]) => [k, String(v ?? "")]);
  const q = { limit: DEFAULT_LIMIT };
  const seen = new Set();
  for (const [k, raw] of list) {
    if (!(k in SPEC)) return { ok: false, error: "unknown_parameter", field: k };
    if (seen.has(k)) return { ok: false, error: "repeated_parameter", field: k };
    seen.add(k);
    const v = SPEC[k](raw.trim());
    if (v === undefined) return { ok: false, error: k === "cursor" ? "invalid_cursor" : "invalid_parameter", field: k };
    q[k] = v;
  }
  return { ok: true, query: q };
}

/* ---------- cursor: newest first, id breaks ties ---------- */

export function encodeCursor(createdMs, id) {
  return btoa(JSON.stringify([createdMs, id])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(s) {
  try {
    if (!/^[A-Za-z0-9_-]{1,400}$/.test(s)) return null;
    const v = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
    return Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && typeof v[1] === "string" ? { ms: v[0], id: v[1] } : null;
  } catch { return null; }
}
const before = (ms, id, c) => ms < c.ms || (ms === c.ms && id > c.id);

/* ---------- list ---------- */

/** One history row: metadata and status only. Content comes from readReport, which re-hashes it. */
export function historyRow(record, { retained, changes, statusOf = (r) => reportStatus(r, { retained, changes }) } = {}) {
  return {
    id: record.id,
    type: record.type,
    subject: record.subject,
    created_at: record.created_at,
    content_hash: record.content_hash,
    snapshot_schema: record.snapshot_schema,
    incident_id: record.inputs?.incident_id ?? null,
    scenario_run_id: record.inputs?.run_id ?? null,
    ...statusOf(record),
  };
}

export async function listReports(store, { params, session, now, retained, changes, statusOf }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const p = parseReportQuery(params);
  if (!p.ok) return err(400, p.error, { field: p.field });
  const q = p.query;
  const rows = (await store.scanReports())
    .filter((r) => !r.deleted_at && r.requested_by === session.user_id)
    .filter((r) => (!q.type || q.type.includes(r.type)) &&
      (!q.subject || r.subject?.id === q.subject) &&
      (!q.incident || r.inputs?.incident_id === q.incident))
    .map((r) => ({ r, ms: Date.parse(r.created_at), row: historyRow(r, { retained, changes, statusOf }) }))
    .filter(({ row }) => !q.status || q.status.includes(row.status))
    .sort((a, b) => b.ms - a.ms || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
  const rest = q.cursor ? rows.filter(({ ms, r }) => before(ms, r.id, q.cursor)) : rows;
  const page = rest.slice(0, q.limit);
  const last = page[page.length - 1];
  return res(200, {
    reports: page.map((x) => x.row),
    next_cursor: rest.length > q.limit ? encodeCursor(last.ms, last.r.id) : null,
    matched: rows.length,
  });
}

/* ---------- delete ---------- */

/**
 * Owner only. The history entry is appended first; if that fails nothing is
 * deleted. The entry names the report id and the actor, not the content
 * hash or subject, so the log does not keep what the user deleted.
 * Earlier history entries (reads, regenerations) stay: the log is append-only.
 */
export async function deleteReport(store, { report_id, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const record = await store.getReport(report_id);
  if (!record || record.requested_by !== session.user_id) return err(404, "not_found");
  if (record.deleted_at) return err(410, "deleted", { report_id, deleted_at: record.deleted_at });
  const at = new Date(now).toISOString();
  try {
    store.append({ report_id, action: "delete", actor: session.user_id, at: now });
  } catch { return err(500, "audit_write_failed"); }
  const d = await store.deleteReport(report_id, at);
  if (!d.ok) {
    try { store.append({ report_id, action: "not_applied", actor: session.user_id, at: now, reason: d.error, superseded_entry: { action: "delete" } }); }
    catch { /* the delete was already refused */ }
    if (d.error === "already_deleted") {
      const cur = await store.getReport(report_id);
      return err(410, "deleted", { report_id, deleted_at: cur.deleted_at });
    }
    return err(404, "not_found");
  }
  return res(200, { report_id, deleted: true, deleted_at: at });
}
