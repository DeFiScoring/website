// worker/lib/ratings-v2.js
// ----------------------------------------------------------------------------
// Tenant-scoped ratings, evidence and stress reads for /api/v2 (#797).
// Contract: docs/data-contracts/ratings-v2.md; OpenAPI:
// docs/data-contracts/schemas/ratings-v2.openapi.json.
//
// Versioned on its own: nothing here reads or changes the legacy wallet and
// protocol routes (/api/wallet-score, /api/protocols, /api/v1/*).
//
// Every request resolves, in this order and before any rating or evidence is
// read: tenant → subject → grant → quota → data rights → publication
// revision → evidence pointer. A refusal at any step returns a typed error
// and reads nothing further.
//
// Pure: storage is an injected `store` (see STORE_INTERFACE); quota is the
// tenant's own `quota.take()`. No fetch, no upstream passthrough: a response
// is built field by field from the stored record, so a field the store holds
// beyond the contract (raw upstream bodies, notes) never leaves.
// ----------------------------------------------------------------------------

import { add, mul, div, cmp, isDecimal, normalize } from "./decimal.js";

export const RATINGS_V2_SCHEMA = "ratings-v2/1";
export const KINDS = Object.freeze(["wallet", "protocol", "asset", "portfolio"]);
export const SUBJECT_ID = /^sub_[a-z0-9]{8,40}$/;
export const EVIDENCE_ID = /^ev_[a-z0-9_]{2,60}$/;
// Bounded stress input (#797: "bounded scenario input").
export const STRESS_LIMITS = Object.freeze({ max_scenarios: 4, min_shock: "-0.95", max_shock: "0.5", max_shock_places: 4, max_body_bytes: 4096 });
export const HF_SCALE = 4;

/** HTTP status for each typed error. */
export const ERRORS = Object.freeze({
  not_authenticated: 401,
  grant_missing: 403, book_denied: 403, data_rights: 403, cross_book_evidence: 403,
  not_found: 404, feature_disabled: 404,
  unsupported_kind: 422, invalid_subject: 422, invalid_as_of: 422, invalid_scenario: 422, finality_missing: 422, body_too_large: 413,
  quota_exhausted: 429,
  stale: 503, store_unavailable: 503,
});

/**
 * store = {
 *   subject(id)                → { id, kind, book_id|null, rights: { api: bool, purposes: [..] } } | null
 *   revisions(subject_id)      → [{ revision, published_at, superseded_by|null, withdrawn: bool, withhold_at|null,
 *                                   rating: { value: "dec"|null, min, max, places, direction, reason|null },
 *                                   denominator: { assessed: "dec", total: "dec" }|null,
 *                                   components: [{ id, value: "dec"|null, status, reason|null }],
 *                                   reasons: [..], observed_at, block, deployment, method: { id, version },
 *                                   source, digest, evidence_ids: [..] }]
 *   evidence(id)               → { id, book_id|null, subject_id|null, digest, observed_at, block, final: bool, source, method } | null
 *   report(book_id, digest)    → a frozen Pro report revision (assets/js/pro/revision.js) | null
 * }
 */
export const STORE_INTERFACE = Object.freeze(["subject", "revisions", "evidence", "report"]);

const err = (code, detail = null, extra = {}) => ({ ok: false, error: code, status: ERRORS[code], detail, ...extra });

export function parseAsOf(s) {
  if (s == null || s === "") return { ok: true, ms: null };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s)) return err("invalid_as_of", "UTC ISO-8601 with Z");
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? { ok: true, ms } : err("invalid_as_of", s);
}

/** Steps 1–5: tenant, subject, grant, quota, data rights. */
export async function authorizeSubject({ tenant, store, kind, subjectId, purpose = "api" }) {
  if (!tenant || !tenant.tenant_id) return err("not_authenticated");
  if (!KINDS.includes(kind)) return err("unsupported_kind", kind);
  if (!SUBJECT_ID.test(subjectId || "")) return err("invalid_subject", "opaque subject id sub_…");
  const subject = await store.subject(subjectId);
  if (!subject || subject.kind !== kind) return err("not_found", "subject");
  if (!(tenant.kinds || []).includes(kind)) return err("grant_missing", kind);
  if (subject.book_id != null && !(tenant.books || []).includes(subject.book_id)) return err("book_denied");
  const q = await tenant.quota.take();
  if (!q.ok) return err("quota_exhausted", null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
  if (!subject.rights || subject.rights.api !== true || !(subject.rights.purposes || []).includes(purpose)) return err("data_rights");
  return { ok: true, subject };
}

/** Step 6: the publication revision current at `asOfMs` (null = now). */
export function pickRevision(revs, asOfMs, nowMs) {
  const at = asOfMs ?? nowMs;
  const published = revs.filter((r) => Date.parse(r.published_at) <= at).sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
  return published.at(-1) || null;
}

function ratingValue(r) {
  const v = r.rating && r.rating.value;
  return {
    value: v == null ? null : normalize(v),
    scale: { min: r.rating.min, max: r.rating.max, places: r.rating.places },
    direction: r.rating.direction,
  };
}

/** The public body of one revision; whitelist only. */
export function ratingBody(subject, r, { historical, nowMs }) {
  const superseded = r.superseded_by != null;
  const value = r.withdrawn ? null : (r.rating?.value ?? null);
  let status = r.withdrawn ? "withdrawn" : value == null ? "unavailable" : superseded ? "superseded" : "approved";
  const reasons = [...(r.reasons || [])];
  if (value == null && r.rating?.reason && !reasons.includes(r.rating.reason)) reasons.push(r.rating.reason);
  return {
    schema: RATINGS_V2_SCHEMA,
    subject: { id: subject.id, kind: subject.kind },
    revision: r.revision,
    status,
    superseded_by: r.superseded_by ?? null,
    historical: !!historical,
    rating: { ...ratingValue(r), value: value == null ? null : normalize(value) }, // null stays null, never a score
    assessed_denominator: r.denominator ? { assessed: r.denominator.assessed, total: r.denominator.total } : null,
    components: (r.components || []).map((c) => ({ id: c.id, value: c.value == null ? null : normalize(c.value), status: c.value == null ? (c.status === "approved" ? "unavailable" : c.status) : c.status, reason: c.reason ?? null })),
    reasons,
    timing: { observed_at: r.observed_at, published_at: r.published_at, block: r.block ?? null, deployment: r.deployment ?? null, served_at: new Date(nowMs).toISOString() },
    method: { id: r.method.id, version: r.method.version },
    source: r.source,
    digest: r.digest,
    evidence: (r.evidence_ids || []).map((id) => `/api/v2/evidence/${id}`),
  };
}

/** GET /api/v2/ratings/{kind}/{subject}[?as_of=] */
export async function getRating({ tenant, store, kind, subjectId, asOf, nowMs }) {
  const t = parseAsOf(asOf);
  if (!t.ok) return t;
  const a = await authorizeSubject({ tenant, store, kind, subjectId });
  if (!a.ok) return a;
  const revs = await store.revisions(a.subject.id);
  const r = pickRevision(revs || [], t.ms, nowMs);
  if (!r) return err("not_found", t.ms == null ? "no published revision" : "no revision at or before as_of");
  const historical = t.ms != null;
  // A current read past the withhold time is refused, never served as current.
  if (!historical && r.withhold_at && Date.parse(r.withhold_at) <= nowMs) return err("stale", r.revision, { retry_after_s: 300 });
  // Evidence pointers must resolve (step 7).
  for (const id of r.evidence_ids || []) if (!(await store.evidence(id))) return err("not_found", `evidence ${id}`);
  return { ok: true, body: ratingBody(a.subject, r, { historical, nowMs }) };
}

/** GET /api/v2/evidence/{id} */
export async function getEvidence({ tenant, store, id }) {
  if (!tenant || !tenant.tenant_id) return err("not_authenticated");
  if (!EVIDENCE_ID.test(id || "")) return err("not_found", "evidence");
  const e = await store.evidence(id);
  if (!e) return err("not_found", "evidence");
  if (e.subject_id) {
    const s = await store.subject(e.subject_id);
    if (!s) return err("not_found", "evidence");
    if (!(tenant.kinds || []).includes(s.kind)) return err("grant_missing", s.kind);
    if (s.book_id != null && !(tenant.books || []).includes(s.book_id)) return err("book_denied");
    if (!s.rights || s.rights.api !== true) return err("data_rights");
  }
  if (e.book_id != null && !(tenant.books || []).includes(e.book_id)) return err("book_denied");
  const q = await tenant.quota.take();
  if (!q.ok) return err("quota_exhausted", null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
  return { ok: true, body: { schema: RATINGS_V2_SCHEMA, id: e.id, digest: e.digest, observed_at: e.observed_at, block: e.block ?? null, final: e.final === true, source: e.source, method: e.method ?? null } };
}

/** Validate the stress body; bounded. */
export function parseStress(raw) {
  if (typeof raw !== "string") return err("invalid_scenario", "body");
  if (new TextEncoder().encode(raw).length > STRESS_LIMITS.max_body_bytes) return err("body_too_large");
  let b;
  try { b = JSON.parse(raw); } catch { return err("invalid_scenario", "json"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) return err("invalid_scenario", "body");
  const allowed = new Set(["book_id", "report_revision", "scenarios"]);
  const extra = Object.keys(b).filter((k) => !allowed.has(k));
  if (extra.length) return err("invalid_scenario", `unknown fields: ${extra.join(",")}`);
  if (typeof b.book_id !== "string" || !/^bk_[a-z0-9_]{1,60}$/.test(b.book_id)) return err("invalid_scenario", "book_id");
  if (typeof b.report_revision !== "string" || !/^sha256:[0-9a-f]{64}$/.test(b.report_revision)) return err("invalid_scenario", "report_revision");
  if (!Array.isArray(b.scenarios) || b.scenarios.length < 1 || b.scenarios.length > STRESS_LIMITS.max_scenarios) return err("invalid_scenario", `1–${STRESS_LIMITS.max_scenarios} scenarios`);
  const ids = new Set();
  for (const s of b.scenarios) {
    if (!s || typeof s.id !== "string" || !/^[a-z0-9_]{1,40}$/.test(s.id) || ids.has(s.id)) return err("invalid_scenario", "scenario id");
    ids.add(s.id);
    if (!isDecimal(s.shock)) return err("invalid_scenario", `${s.id}: shock must be a decimal string`);
    const places = (s.shock.split(".")[1] || "").length;
    if (places > STRESS_LIMITS.max_shock_places || cmp(s.shock, STRESS_LIMITS.min_shock) < 0 || cmp(s.shock, STRESS_LIMITS.max_shock) > 0)
      return err("invalid_scenario", `${s.id}: shock in [${STRESS_LIMITS.min_shock}, ${STRESS_LIMITS.max_shock}], at most ${STRESS_LIMITS.max_shock_places} places`);
    const keys = Object.keys(s).filter((k) => k !== "id" && k !== "shock");
    if (keys.length) return err("invalid_scenario", `${s.id}: unknown fields`);
  }
  return { ok: true, body: b };
}

/**
 * Health factor per lending market of a frozen report revision under a
 * collateral price shock. Assumptions (returned with every answer): the shock
 * moves collateral prices only; debt stays at its recorded price; each
 * collateral position keeps its own liquidation threshold; positions not
 * `assessed` are excluded and named.
 */
export const STRESS_ASSUMPTIONS = Object.freeze([
  "shock applies to collateral prices only",
  "debt is valued at its recorded price",
  "each collateral position keeps its recorded liquidation threshold",
  "positions that are not assessed are excluded and listed",
  "health factor = Σ(collateral value × (1 + shock) × liquidation threshold) / Σ debt value",
]);

export function stressMarkets(revision, shock) {
  const byMarket = new Map();
  const excluded = [];
  for (const p of revision.positions || []) {
    if (p.kind !== "collateral" && p.kind !== "debt") continue;
    if (p.status !== "assessed" || p.value == null) { excluded.push({ id: p.id, reason: p.reason || p.status }); continue; }
    const m = byMarket.get(p.market_id) || { market: p.market_id, coll: "0", debt: "0" };
    if (p.kind === "collateral") m.coll = add(m.coll, mul(mul(p.value, add("1", shock)), p.liquidation_threshold));
    else m.debt = add(m.debt, p.value);
    byMarket.set(p.market_id, m);
  }
  return {
    markets: [...byMarket.values()].sort((a, b) => a.market.localeCompare(b.market)).map((m) => {
      if (cmp(m.debt, "0") === 0) return { market: m.market, status: "no_debt", health_factor: null, buffer: null, reason: "no_debt" };
      const hf = normalize(div(m.coll, m.debt, HF_SCALE));
      return { market: m.market, status: "computed", health_factor: hf, buffer: normalize(add(m.coll, mul(m.debt, "-1"))), at_or_below_threshold: cmp(hf, "1") <= 0, reason: null };
    }),
    excluded,
  };
}

/** POST /api/v2/stress */
export async function postStress({ tenant, store, rawBody, nowMs }) {
  if (!tenant || !tenant.tenant_id) return err("not_authenticated");
  const p = parseStress(rawBody);
  if (!p.ok) return p;
  const { book_id, report_revision, scenarios } = p.body;
  if (!(tenant.kinds || []).includes("portfolio")) return err("grant_missing", "portfolio");
  if (!(tenant.books || []).includes(book_id)) return err("book_denied");
  const q = await tenant.quota.take();
  if (!q.ok) return err("quota_exhausted", null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
  const rev = await store.report(book_id, report_revision);
  if (!rev || rev.book_id !== book_id || rev.digest !== report_revision) return err("not_found", "report revision");
  // Every evidence pointer behind a lending position must belong to this book and be final.
  for (const pos of rev.positions || []) {
    if (pos.kind !== "collateral" && pos.kind !== "debt") continue;
    for (const id of pos.evidence_ids || []) {
      const e = await store.evidence(id);
      if (!e) return err("not_found", `evidence ${id}`);
      if (e.book_id !== book_id) return err("cross_book_evidence", id);
      if (e.final !== true) return err("finality_missing", id);
    }
  }
  return {
    ok: true,
    body: {
      schema: RATINGS_V2_SCHEMA,
      book_id,
      report_revision: rev.digest,
      cutoff: rev.cutoff,
      currency: rev.currency,
      assumptions: STRESS_ASSUMPTIONS,
      scenarios: scenarios.map((s) => ({ id: s.id, shock: normalize(s.shock), ...stressMarkets(rev, s.shock) })),
      served_at: new Date(nowMs).toISOString(),
    },
  };
}
