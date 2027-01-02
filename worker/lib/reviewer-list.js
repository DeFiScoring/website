// worker/lib/reviewer-list.js
// ----------------------------------------------------------------------------
// Reviewer list queries: the incident queue (#232) and the research review
// queue (#235). Filter, sort and keyset cursor over records a store returns.
// Pure: no D1, KV, fetch or clock. Contract: docs/data-contracts/reviewer-api.md
// ("List queries").
//
//   parseIncidentQuery(params) → { ok, query } | { ok: false, error, field }
//   listIncidents(incidents, query, { session, now })
//   parseItemQuery(params)     → { ok, query } | { ok: false, error, field }
//   listItems(items, query, { role, user_id, authorize, now })
//
// `params` is a URLSearchParams or a plain object of strings, so a route can
// pass `url.searchParams` unchanged. Unknown parameters are refused (400),
// so a misspelt filter never silently returns everything.
//
// Scope: the incident list only contains incidents inside the session's scope
// (reviewer-api.js inScope). Out-of-scope incidents are left out, not counted,
// and nothing in the answer says that they exist.
//
// The cursor is opaque to clients: base64url of [sort, key, id]. It is bound
// to the sort it was made for; a cursor reused with another sort is refused.
// It carries no filter, so a client changing filters starts from page one.
// ----------------------------------------------------------------------------

import { STATUS } from "./incidents.js";
import { ITEM_TYPES, STATE, itemPermissions, subjectView, linkedEvidenceState } from "./review-queue.js";

export const REVIEWER_LIST_VERSION = "1.0.0";
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;

const SEVERITIES = ["info", "warning", "critical"];
const SEVERITY_RANK = { info: 1, warning: 2, critical: 3 };
const ATTRIBUTION = ["complete", "partial", "unavailable", "none"];
const SUBJECT_TYPES = { ast: "asset", dep: "deployment", col: "collection", ent: "entity", prt: "protocol" };

const INCIDENT_SORTS = {
  // newest first is the queue default: what just happened.
  "-opened_at": { key: (i) => i.opened_at, dir: -1 },
  opened_at: { key: (i) => i.opened_at, dir: 1 },
  "-last_event_at": { key: (i) => i.last_event_at ?? i.opened_at, dir: -1 },
  "-severity": { key: (i) => SEVERITY_RANK[i.severity] ?? 0, dir: -1 },
};
const ITEM_SORTS = {
  // "sort by age or due date" (#235). Oldest first: the longest wait leads.
  age: { key: (i) => i.created_at, dir: 1 },
  due: { key: (i) => (i.due_at == null ? Number.MAX_SAFE_INTEGER : i.due_at), dir: 1 },
};

/* ---------- parameter parsing ---------- */

function entries(params) {
  if (!params) return [];
  if (typeof params.entries === "function" && typeof params.get === "function") return [...params.entries()];
  return Object.entries(params).map(([k, v]) => [k, v == null ? "" : String(v)]);
}

function parse(params, spec) {
  const out = {};
  const seen = new Set();
  for (const [k, raw] of entries(params)) {
    if (!(k in spec)) return { ok: false, error: "unknown_parameter", field: k };
    if (seen.has(k)) return { ok: false, error: "repeated_parameter", field: k };
    seen.add(k);
    const v = spec[k](raw.trim());
    if (v === undefined) return { ok: false, error: "invalid_parameter", field: k };
    out[k] = v;
  }
  return { ok: true, query: out };
}

const csvOf = (allowed) => (s) => {
  const parts = s.split(",").map((x) => x.trim()).filter(Boolean);
  if (!parts.length || parts.some((p) => !allowed.includes(p))) return undefined;
  return [...new Set(parts)];
};
const nonNegInt = (s) => (/^\d{1,15}$/.test(s) ? Number(s) : undefined);
const limitOf = (s) => { const n = nonNegInt(s); return n >= 1 && n <= MAX_LIMIT ? n : undefined; };
const idOf = (s) => (/^[A-Za-z0-9_.:-]{1,80}$/.test(s) ? s : undefined);
const boolOf = (s) => (s === "true" ? true : s === "false" ? false : undefined);
const oneOf = (allowed) => (s) => (allowed.includes(s) ? s : undefined);

export function parseIncidentQuery(params) {
  const r = parse(params, {
    status: csvOf(Object.values(STATUS)),
    severity: csvOf(SEVERITIES),
    subject_type: csvOf(Object.values(SUBJECT_TYPES).concat("other")),
    class: (s) => (/^[a-z][a-z0-9_]{0,40}$/.test(s) ? s : undefined),
    attribution: csvOf(ATTRIBUTION),
    // "none" means unassigned; any other value is a user id.
    assignee: idOf,
    min_age_ms: nonNegInt,
    sort: oneOf(Object.keys(INCIDENT_SORTS)),
    limit: limitOf,
    cursor: (s) => (s ? s : undefined),
  });
  if (!r.ok) return r;
  return withCursor({ sort: "-opened_at", limit: DEFAULT_LIMIT, ...r.query });
}

export function parseItemQuery(params) {
  const r = parse(params, {
    type: csvOf(ITEM_TYPES),
    // Default: the active queue (open and claimed). Resolved and dismissed
    // items are listed only when asked for.
    state: csvOf(Object.values(STATE)),
    subject_id: idOf,
    // "me", "none" or a user id.
    holder: idOf,
    overdue: boolOf,
    sort: oneOf(Object.keys(ITEM_SORTS)),
    limit: limitOf,
    cursor: (s) => (s ? s : undefined),
  });
  if (!r.ok) return r;
  return withCursor({ state: [STATE.OPEN, STATE.CLAIMED], sort: "age", limit: DEFAULT_LIMIT, ...r.query });
}

function withCursor(query) {
  if (query.cursor === undefined) return { ok: true, query: Object.freeze(query) };
  const c = decodeCursor(query.cursor);
  if (!c) return { ok: false, error: "invalid_cursor", field: "cursor" };
  if (c.sort !== query.sort) return { ok: false, error: "cursor_sort_mismatch", field: "cursor" };
  return { ok: true, query: Object.freeze({ ...query, after: c }) };
}

/* ---------- cursor ---------- */

export function encodeCursor(sort, key, id) {
  return b64url(JSON.stringify([sort, key, id]));
}
export function decodeCursor(s) {
  try {
    const v = JSON.parse(unb64url(s));
    if (!Array.isArray(v) || v.length !== 3) return null;
    const [sort, key, id] = v;
    if (typeof sort !== "string" || typeof id !== "string" || !Number.isFinite(key)) return null;
    return { sort, key, id };
  } catch { return null; }
}
function b64url(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(s) {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(s)) throw new Error("bad cursor");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/* ---------- paging ---------- */

/** Stable order: sort key in its direction, then id ascending. Keyset after `after`. */
function page(rows, sortName, sorts, limit, after) {
  const { key, dir } = sorts[sortName];
  const keyed = rows.map((r) => ({ r, k: key(r) }));
  keyed.sort((a, b) => (a.k - b.k) * dir || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
  const start = after
    ? keyed.findIndex(({ r, k }) => (k - after.key) * dir > 0 || (k === after.key && r.id > after.id))
    : 0;
  const rest = start < 0 ? [] : keyed.slice(start);
  const slice = rest.slice(0, limit);
  const last = slice[slice.length - 1];
  return {
    rows: slice.map((x) => x.r),
    next_cursor: rest.length > limit ? encodeCursor(sortName, last.k, last.r.id) : null,
  };
}

/* ---------- incidents (#232) ---------- */

export function subjectTypeOf(subjectId) {
  const m = /^([a-z]{3})_/.exec(String(subjectId ?? ""));
  return (m && SUBJECT_TYPES[m[1]]) || "other";
}
const attributionOf = (i) => i.attribution?.status ?? "none";
const assigneeOf = (i) => i.assignee ?? null;

/** One queue row. No events, snapshots, history or disposition text: those are in the detail read. */
export function incidentSummary(i, now) {
  return {
    id: i.id,
    status: i.status,
    severity: i.severity ?? null,
    subject: { type: subjectTypeOf(i.subject), id: i.subject },
    class: i.class ?? null,
    kind: i.kind ?? null,
    opened_at: i.opened_at,
    last_event_at: i.last_event_at ?? null,
    age_ms: Math.max(0, now - i.opened_at),
    event_count: Array.isArray(i.event_ids) ? i.event_ids.length : 0,
    attribution: attributionOf(i),
    assignee: assigneeOf(i),
    version: i.version,
  };
}

/**
 * inScope(session, subjectId) decides visibility; it is passed in so this
 * module does not depend on the API layer.
 * → { rows, next_cursor, matched } — `matched` counts in-scope matches only.
 */
export function listIncidents(incidents, query, { session, now, inScope }) {
  const q = query;
  const visible = incidents.filter((i) => inScope(session, i.subject));
  const matched = visible.filter((i) =>
    (!q.status || q.status.includes(i.status)) &&
    (!q.severity || q.severity.includes(i.severity)) &&
    (!q.subject_type || q.subject_type.includes(subjectTypeOf(i.subject))) &&
    (!q.class || i.class === q.class) &&
    (!q.attribution || q.attribution.includes(attributionOf(i))) &&
    (!q.assignee || (q.assignee === "none" ? assigneeOf(i) === null : assigneeOf(i) === q.assignee)) &&
    (q.min_age_ms == null || now - i.opened_at >= q.min_age_ms));
  const p = page(matched, q.sort, INCIDENT_SORTS, q.limit, q.after);
  return { rows: p.rows.map((i) => incidentSummary(i, now)), next_cursor: p.next_cursor, matched: matched.length };
}

/* ---------- review-queue items (#235) ---------- */

/**
 * Every item of a listed type is shown, including ones the role cannot act
 * on; those carry `permissions.reason` (#235 "shown, not actionable").
 * → { rows, next_cursor, matched }
 */
export function listItems(items, query, { role, user_id, authorize, now, registry = null, evidenceLookup = null, lapsed = null }) {
  const q = query;
  const holder = q.holder === "me" ? user_id : q.holder;
  const matched = items.filter((i) =>
    (!q.type || q.type.includes(i.type)) &&
    (!q.state || q.state.includes(i.state)) &&
    (!q.subject_id || i.subject_id === q.subject_id) &&
    (!q.holder || (holder === "none" ? i.holder == null : i.holder === holder)) &&
    (q.overdue == null || isOverdue(i, now) === q.overdue));
  const p = page(matched, q.sort, ITEM_SORTS, q.limit, q.after);
  return {
    rows: p.rows.map((i) => ({
      id: i.id, type: i.type, subject_id: i.subject_id, reason: i.reason, source: i.source,
      state: i.state, holder: i.holder, created_at: i.created_at, due_at: i.due_at,
      age_ms: Math.max(0, now - i.created_at), links: i.links, resolution: i.resolution, version: i.version,
      permissions: itemPermissions(i, role, authorize, now, { user_id, registry, holder_lapsed: !!lapsed?.has(i.id) }),
      // Only when the route injects the lookups: merged/retired subject and
      // superseded linked evidence, shown on the row rather than discovered on claim.
      ...(registry ? { subject: subjectView(i, registry) } : {}),
      ...(evidenceLookup ? { linked_evidence: linkedEvidenceState(i, evidenceLookup) } : {}),
    })),
    next_cursor: p.next_cursor,
    matched: matched.length,
  };
}

const isOverdue = (i, now) => i.due_at != null && (i.state === STATE.OPEN || i.state === STATE.CLAIMED) && i.due_at < now;

/** True when the role may act on at least one item type: the queue is theirs to see. */
export function mayListItems(role, authorize) {
  return ITEM_TYPES.some((t) => ["claim", "release", "resolve", "dismiss"].some((a) => authorize(role, a, t)));
}
