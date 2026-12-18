// worker/lib/ratings-v2.js — proposed tenant-scoped ratings, evidence and
// stress reads (#797). Contract: docs/api/v2/README.md and
// docs/api/v2/openapi.json.
// ----------------------------------------------------------------------------
// Pure module. Everything it reads comes from an injected store, and the
// caller's authority comes from an injected context, so the same code serves
// fixtures, the sandbox (#798), batch rows (#799) and MCP tools (#800).
//
// Resolution order, before any rating value is read:
//   1 authentication (tenant, scopes, books, environment)
//   2 kind              → 422 unsupported_kind
//   3 subject           → 404 (also for subjects of another tenant: no oracle)
//   4 grant             → 403 denied_book / missing_scope
//   5 quota             → 429 with Retry-After, 503 when the counter is lost
//   6 publication authority freshness → 503 stale with Retry-After
//   7 revision at as_of (current or historical, with supersession)
//   8 evidence pointer (same book, final) and data rights (null + "licence")
//
// Never: a null turned into a number, a field copied from the store without
// being named in the projection below, or a response a shared cache may keep.
// ----------------------------------------------------------------------------

import { isDecimal, add, mul, div, round, cmp, isZero, normalize } from './decimal.js';
import { hashOf } from './pi-hash.js';

export const API_VERSION = '2.0.0-proposed';
// The four subject kinds served by /v2/ratings/{kind}/{subject}. Asset and
// protocol ratings are public publications; wallet and position ratings live
// in a customer book and need a grant for that book.
export const RATING_KINDS = Object.freeze(['asset', 'protocol', 'wallet', 'position']);
export const BOOK_KINDS = Object.freeze(['wallet', 'position']);
export const SCOPES = Object.freeze(['ratings:read', 'evidence:read', 'stress:run']);
export const STATUSES = Object.freeze(['approved', 'unavailable', 'withheld']);
export const MAX_AUTHORITY_AGE_MS = 15 * 60 * 1000;
export const STRESS_LIMITS = Object.freeze({ min_pct: '-95', max_pct: '0', max_dp: 4, hf_dp: 4, max_scenarios: 4, min_shock: "-0.95", max_shock: "0.5", max_shock_places: 4, max_body_bytes: 4096 });
const SUBJECT_RE = /^subj_[0-9a-f]{16}$/;
const EVIDENCE_RE = /^ev_[0-9a-f]{16}$/;

export const ERRORS = Object.freeze({
  unauthenticated: 401, missing_scope: 403, denied_book: 403, cross_book_evidence: 403, wrong_environment: 403,
  not_found: 404, no_revision_at_as_of: 404,
  not_final: 409,
  unsupported_kind: 422, invalid_subject: 422, invalid_as_of: 422, invalid_body: 422, shock_out_of_bounds: 422,
  quota_exhausted: 429,
  stale: 503, quota_unavailable: 503, parity_failed: 503,
});

const fail = (code, extra = {}) => ({ ok: false, http: ERRORS[code], code, ...extra });

/** Opaque, tenant-independent subject id. The internal identifier is not recoverable from it. */
export function opaqueSubjectId(kind, internalId, salt) {
  if (!salt) throw new TypeError('opaqueSubjectId needs a salt');
  return 'subj_' + hashOf({ kind, internalId, salt }).slice(7, 23);
}

/** Parse an as_of query value: null for "now", a UTC ms timestamp otherwise. */
function mainParseAsOf(v, now) {
  if (v == null || v === '') return { ok: true, at: null };
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(v)) return fail('invalid_as_of');
  const at = Date.parse(v);
  if (!Number.isFinite(at) || at > now) return fail('invalid_as_of');
  return { ok: true, at };
}

// ---------------------------------------------------------------- steps 1–6

function authorize(ctx, { scope, book }) {
  const a = ctx.auth;
  if (!a || !a.tenant) return fail('unauthenticated');
  if (!a.scopes || !a.scopes.includes(scope)) return fail('missing_scope');
  if (book != null) {
    if (book.tenant !== a.tenant) return fail('not_found');
    if (!(a.books || []).includes(book.id)) return fail('denied_book');
  }
  return { ok: true };
}

function environmentOk(ctx, store) {
  // A sandbox key reads only the fixture store, a production key only production data.
  return (ctx.auth.env || 'sandbox') === (store.environment || 'sandbox');
}

function chargeQuota(ctx, op) {
  let r;
  try {
    r = ctx.quota.consume({ tenant: ctx.auth.tenant, key_id: ctx.auth.key_id, op, now: ctx.now });
  } catch {
    return fail('quota_unavailable', { retry_after_s: 30 });   // lost counter: fail closed, count nothing
  }
  if (!r || r.ok !== true) {
    if (r && r.ok === false && Number.isInteger(r.retry_after_s)) return fail('quota_exhausted', { retry_after_s: r.retry_after_s });
    return fail('quota_unavailable', { retry_after_s: 30 });
  }
  return { ok: true, remaining: r.remaining };
}

function authorityFresh(ctx, store) {
  const p = store.publication;
  const max = ctx.max_authority_age_ms ?? MAX_AUTHORITY_AGE_MS;
  if (!p || !Number.isFinite(p.checked_at) || ctx.now - p.checked_at > max) {
    return fail('stale', { retry_after_s: 60 });
  }
  return { ok: true };
}

/** Steps 1–6 shared by every read. */
function gate(ctx, store, { scope, subjectId, kind, op }) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  if (!environmentOk(ctx, store)) return fail('wrong_environment');
  if (kind != null && !RATING_KINDS.includes(kind)) return fail('unsupported_kind');
  if (!SUBJECT_RE.test(subjectId || '')) return fail('invalid_subject');
  const subj = store.subjects.get(subjectId);
  if (!subj || (kind != null && subj.kind !== kind)) return fail('not_found');
  const book = subj.book ? store.books.get(subj.book) : null;
  if (subj.book && !book) return fail('not_found');
  const az = authorize(ctx, { scope, book });
  if (!az.ok) return az;
  const fresh = authorityFresh(ctx, store);
  if (!fresh.ok) return fresh;
  const q = chargeQuota(ctx, op);
  if (!q.ok) return q;
  return { ok: true, subj, book, quota_remaining: q.remaining };
}

// ---------------------------------------------------------------- revisions

/** The revision in force at `at` (null = now), plus who superseded it. */
export function revisionAt(revisions, at, now) {
  const t = at ?? now;
  const live = revisions
    .filter((r) => r.published_at <= t && (r.superseded_at == null || r.superseded_at > t))
    .sort((a, b) => b.published_at - a.published_at);
  return live[0] || null;
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function decimalOrNull(v, reason) {
  if (v == null) return { value: null, reason: reason || 'not-available' };
  if (!isDecimal(v)) throw new TypeError('store value is not a decimal string');
  return { value: v, reason: null };
}

/** Field-by-field projection. Store fields that are not named here never leave. */
function projectRating(subjectId, kind, rev, evidence, ctx, withheld) {
  const approved = rev.status === 'approved';
  const value = approved ? decimalOrNull(rev.value, 'not-available') : { value: null, reason: rev.unavailable_reason || 'not-available' };
  const lic = (f) => withheld.has(f);
  const body = {
    api_version: API_VERSION,
    kind,
    subject: subjectId,
    status: approved ? (value.value == null ? 'unavailable' : 'approved') : 'unavailable',
    rating: {
      value: value.value,
      value_reason: value.reason,
      scale: rev.scale,
      direction: rev.direction,
    },
    components: (rev.components || []).map((c) => {
      if (lic('components.' + c.name)) return { name: c.name, value: null, reason: 'licence' };
      const v = decimalOrNull(c.value, c.reason);
      return { name: c.name, value: v.value, reason: v.reason };
    }),
    assessed_denominator: rev.assessed
      ? { assessed: rev.assessed.assessed, total: rev.assessed.total, unit: rev.assessed.unit }
      : null,
    reason_codes: [...(rev.reason_codes || [])].sort(),
    timing: {
      as_of: iso(ctx.as_of ?? ctx.now),
      observed_at: iso(rev.observed_at),
      published_at: iso(rev.published_at),
      block: rev.block ?? null,
      deployment: rev.deployment ?? null,
    },
    revision: { id: rev.revision, superseded_by: rev.superseded_by ?? null, superseded_at: iso(rev.superseded_at) },
    method: { id: rev.method.id, version: rev.method.version },
    source: lic('source') ? null : (rev.sources || []).map((s) => ({ id: s.id, class: s.class })),
    source_reason: lic('source') ? 'licence' : null,
    evidence: evidence ? { id: evidence.id, digest: evidence.digest } : null,
  };
  if (!approved && body.rating.value !== null) throw new Error('unreachable: value on unapproved rating');
  body.digest = hashOf(body);
  return body;
}

// ---------------------------------------------------------------- endpoints

/** GET /v2/ratings/{kind}/{subject}?as_of= */
function mainGetRating(ctx, store, { kind, subject, as_of }) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  if (!RATING_KINDS.includes(kind)) return fail('unsupported_kind');
  const asOf = mainParseAsOf(as_of, ctx.now);
  if (!asOf.ok) return asOf;
  const g = gate(ctx, store, { scope: 'ratings:read', subjectId: subject, kind, op: 'rating' });
  if (!g.ok) return g;
  const rev = revisionAt(store.ratings.get(subject) || [], asOf.at, ctx.now);
  if (!rev) return fail('no_revision_at_as_of');
  let evidence = null;
  if (rev.evidence_id) {
    const ev = store.evidence.get(rev.evidence_id);
    if (!ev || ev.book !== (g.subj.book ?? null)) return fail('cross_book_evidence');
    evidence = ev;
  }
  const withheld = new Set(ctx.rights ? ctx.rights({ subject, kind, revision: rev.revision }) : []);
  const body = projectRating(subject, kind, rev, evidence, { ...ctx, as_of: asOf.at }, withheld);
  return { ok: true, http: 200, body, quota_remaining: g.quota_remaining };
}

/** GET /v2/evidence/{id} */
function mainGetEvidence(ctx, store, { id }) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  if (!EVIDENCE_RE.test(id || '')) return fail('invalid_subject');
  const ev = store.evidence.get(id);
  if (!ev) return fail('not_found');
  const g = gate(ctx, store, { scope: 'evidence:read', subjectId: ev.subject, kind: null, op: 'evidence' });
  if (!g.ok) return g;
  if ((ev.book ?? null) !== (g.subj.book ?? null)) return fail('cross_book_evidence');
  if (ev.final !== true) return fail('not_final');
  const body = {
    api_version: API_VERSION,
    id: ev.id,
    subject: ev.subject,
    revision: ev.revision,
    block: ev.block,
    deployment: ev.deployment ?? null,
    captured_at: iso(ev.captured_at),
    final: true,
    method: { id: ev.method.id, version: ev.method.version },
    inputs: (ev.inputs || []).map((i) => ({ name: i.name, value: i.value ?? null, reason: i.value == null ? (i.reason || 'not-available') : null, unit: i.unit ?? null })),
    exclusions: [...(ev.exclusions || [])],
    digest: ev.digest,
  };
  return { ok: true, http: 200, body, quota_remaining: g.quota_remaining };
}

const STRESS_KEYS = ['position', 'shock_pct', 'as_of'];

/** Validate the bounded stress input: exactly one position and one shock. */
export function validateStress(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_body');
  for (const k of Object.keys(body)) if (!STRESS_KEYS.includes(k)) return fail('invalid_body', { field: k });
  if (!SUBJECT_RE.test(body.position || '')) return fail('invalid_subject');
  const p = body.shock_pct;
  if (!isDecimal(p)) return fail('invalid_body', { field: 'shock_pct' });
  const dp = (p.split('.')[1] || '').length;
  if (dp > STRESS_LIMITS.max_dp || cmp(p, STRESS_LIMITS.min_pct) < 0 || cmp(p, STRESS_LIMITS.max_pct) > 0) {
    return fail('shock_out_of_bounds');
  }
  return { ok: true };
}

/** Health factor = collateral × (1 + pct/100) × liquidation threshold / debt, half-even to 4 dp. */
export function stressedHealthFactor({ collateral_usd, debt_usd, liquidation_threshold }, pct) {
  if (isZero(debt_usd)) return { value: null, reason: 'no_debt' };
  const factor = add('1', div(pct, '100', 8));
  const hf = div(mul(mul(collateral_usd, factor), liquidation_threshold), debt_usd, 12);
  return { value: round(hf, STRESS_LIMITS.hf_dp), reason: null };
}

const MAIN_STRESS_ASSUMPTIONS = Object.freeze([
  'collateral price falls by shock_pct; every other price is held at the evidence block',
  'debt is unchanged and denominated as recorded in the evidence',
  'liquidation threshold is the evidence value; no parameter change is modelled',
  'no liquidation, interest accrual, slippage or liquidation bonus is applied',
  'missing prices are excluded, never filled',
]);

/** POST /v2/stress */
function mainPostStress(ctx, store, body) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  const v = validateStress(body);
  if (!v.ok) return v;
  const asOf = mainParseAsOf(body.as_of, ctx.now);
  if (!asOf.ok) return asOf;
  const subj = store.subjects.get(body.position);
  if (subj && subj.kind !== 'position') return fail('unsupported_kind');
  const g = gate(ctx, store, { scope: 'stress:run', subjectId: body.position, kind: 'position', op: 'stress' });
  if (!g.ok) return g;
  const rev = revisionAt(store.ratings.get(body.position) || [], asOf.at, ctx.now);
  if (!rev) return fail('no_revision_at_as_of');
  const ev = rev.evidence_id ? store.evidence.get(rev.evidence_id) : null;
  if (!ev) return fail('not_found');
  if ((ev.book ?? null) !== g.subj.book) return fail('cross_book_evidence');
  if (ev.final !== true) return fail('not_final');
  const pos = ev.position;
  if (!pos || ![pos.collateral_usd, pos.debt_usd, pos.liquidation_threshold].every(isDecimal)) return fail('not_found');
  const baseline = stressedHealthFactor(pos, '0');
  const stressed = stressedHealthFactor(pos, body.shock_pct);
  // Parity: a report published from the same revision must show the same number.
  const report = store.reports ? store.reports.get(rev.revision) : null;
  let parity = { report_revision: null, report_value: null, match: null };
  if (report && report.stress && report.stress[body.shock_pct] !== undefined) {
    const rv = report.stress[body.shock_pct];
    const match = rv === stressed.value;
    if (!match) return fail('parity_failed', { retry_after_s: 300 });
    parity = { report_revision: rev.revision, report_value: rv, match };
  }
  const out = {
    api_version: API_VERSION,
    position: body.position,
    shock: { asset: 'collateral', pct: body.shock_pct },
    health_factor: { value: stressed.value, value_reason: stressed.reason, scale: 'ratio', direction: 'higher_is_safer', dp: STRESS_LIMITS.hf_dp },
    baseline: { value: baseline.value, value_reason: baseline.reason },
    inputs: { collateral_usd: pos.collateral_usd, debt_usd: pos.debt_usd, liquidation_threshold: pos.liquidation_threshold },
    excluded: [...(ev.exclusions || [])],
    assumptions: [...MAIN_STRESS_ASSUMPTIONS],
    revision: rev.revision,
    timing: { as_of: iso(asOf.at ?? ctx.now), block: ev.block, captured_at: iso(ev.captured_at) },
    method: { id: ev.method.id, version: ev.method.version },
    evidence: { id: ev.id, digest: ev.digest },
    parity,
  };
  out.digest = hashOf(out);
  return { ok: true, http: 200, body: out, quota_remaining: g.quota_remaining };
}

// ---------------------------------------------------------------- HTTP adapter

export const DEPRECATION_POLICY = '/docs/api/v2/#deprecation';
const ERROR_MESSAGES = Object.freeze({
  unauthenticated: 'A valid API key is required.',
  missing_scope: 'The key does not carry the scope this read needs.',
  denied_book: 'The key has no grant for this book.',
  cross_book_evidence: 'Evidence belongs to another book.',
  wrong_environment: 'Sandbox keys read fixtures only; production keys read production only.',
  not_found: 'No such subject or evidence.',
  no_revision_at_as_of: 'No publication was in force at that time.',
  not_final: 'The evidence block is not final.',
  unsupported_kind: 'Kind must be one of asset, protocol, wallet, position.',
  invalid_subject: 'Identifiers are opaque subj_ or ev_ values.',
  invalid_as_of: 'as_of must be an ISO-8601 UTC time not in the future.',
  invalid_body: 'Body must contain position, shock_pct and optionally as_of.',
  shock_out_of_bounds: 'shock_pct must be between -95 and 0 with at most 4 decimals.',
  quota_exhausted: 'Quota exhausted.',
  stale: 'Publication authority could not be confirmed recently; retry later.',
  quota_unavailable: 'Usage could not be counted; the request was not served.',
  parity_failed: 'The computed value disagrees with the published report; not served.',
});

/** Turn a resolver result into a Response. Every v2 response is no-store. */
export function toResponse(r) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-api-version': API_VERSION,
    link: `<${DEPRECATION_POLICY}>; rel="deprecation"`,
  };
  if (r.retry_after_s) headers['retry-after'] = String(r.retry_after_s);
  if (Number.isInteger(r.quota_remaining)) headers['x-quota-remaining'] = String(r.quota_remaining);
  const body = r.ok ? r.body : { api_version: API_VERSION, error: { code: r.code, message: ERROR_MESSAGES[r.code] } };
  return new Response(JSON.stringify(body), { status: r.http, headers });
}

/** Route a /v2 request. `deps` = { store, ctxFor(request) → ctx }. */
export async function routeV2(request, deps) {
  const url = new URL(request.url);
  const ctx = await deps.ctxFor(request);
  let m;
  if (request.method === 'GET' && (m = /^\/v2\/ratings\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
    return toResponse(mainGetRating(ctx, deps.store, { kind: m[1], subject: m[2], as_of: url.searchParams.get('as_of') }));
  }
  if (request.method === 'GET' && (m = /^\/v2\/evidence\/([^/]+)$/.exec(url.pathname))) {
    return toResponse(mainGetEvidence(ctx, deps.store, { id: m[1] }));
  }
  if (request.method === 'POST' && url.pathname === '/v2/stress') {
    const text = await request.text();
    if (text.length > 2048) return toResponse(fail('invalid_body'));
    let body;
    try { body = JSON.parse(text); } catch { return toResponse(fail('invalid_body')); }
    return toResponse(mainPostStress(ctx, deps.store, body));
  }
  return toResponse(fail('not_found'));
}

// worker/lib/ratings-v2.js
// ----------------------------------------------------------------------------
// Tenant-scoped ratings, evidence and stress reads for /api/v2 (#797).
// Contract: docs/data-contracts/ratings-v2.md; OpenAPI:
// docs/data-contracts/schemas/ratings-v2.openapi.json.
//
// Versioned on its own: nothing here reads or changes the legacy wallet
// score route, the protocols route, or /api/v1/*.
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

export const RATINGS_V2_SCHEMA = "ratings-v2/1";
export const KINDS = Object.freeze(["wallet", "protocol", "asset", "portfolio"]);
export const SUBJECT_ID = /^sub_[a-z0-9]{8,40}$/;
export const EVIDENCE_ID = /^ev_[a-z0-9_]{2,60}$/;
// Bounded stress input (#797: "bounded scenario input").
export const HF_SCALE = 4;

/** HTTP status for each typed error. */
export const BRANCH_ERRORS = Object.freeze({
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

const err = (code, detail = null, extra = {}) => ({ ok: false, error: code, status: BRANCH_ERRORS[code], detail, ...extra });

function branchParseAsOf(s) {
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
async function branchGetRating({ tenant, store, kind, subjectId, asOf, nowMs }) {
  const t = branchParseAsOf(asOf);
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
async function branchGetEvidence({ tenant, store, id }) {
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
async function branchPostStress({ tenant, store, rawBody, nowMs }) {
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

// Both call shapes stay: main's (ctx, store, args) and the contract handler's
// single options object. Constants that differ keep both names; STRESS_LIMITS
// carries every limit either side reads.
export function parseAsOf(v, now) {
  if (arguments.length >= 2) return mainParseAsOf(v, now);
  return branchParseAsOf(v);
}
export function getRating(a, b, c) {
  if (arguments.length >= 2) return mainGetRating(a, b, c);
  return branchGetRating(a);
}
export function getEvidence(a, b, c) {
  if (arguments.length >= 2) return mainGetEvidence(a, b, c);
  return branchGetEvidence(a);
}
export function postStress(a, b, c) {
  if (arguments.length >= 2) return mainPostStress(a, b, c);
  return branchPostStress(a);
}
