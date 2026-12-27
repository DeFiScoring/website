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
//   5 purpose           → 403 purpose_denied, 503 when it cannot be decided (#745)
//   6 publication authority freshness → 503 stale with Retry-After
//   7 quota             → 429 with Retry-After, 503 when the counter is lost
//   8 revision at as_of (current or historical, with supersession)
//   9 evidence pointer (same book, final) and data rights (null + "licence")
//
// Data rights are resolved here, for every channel: `store.rights` holds for
// all of them and `ctx.rights` can only withhold more. A policy that fails or
// names an unknown field refuses the read (rights_unavailable), and so does a
// production store with no policy at all.
//
// Never: a null turned into a number, a field copied from the store without
// being named in the projection below, or a response a shared cache may keep.
// ----------------------------------------------------------------------------

import { isDecimal, add, mul, div, divBelowOne, cmp, isZero } from './decimal.js';
import { hashOf } from './pi-hash.js';
import { readBoundedJson } from './bounded-json.js';

export const API_VERSION = '2.0.0-proposed';
// The four subject kinds served by /v2/ratings/{kind}/{subject}. Asset and
// protocol ratings are public publications; wallet and position ratings live
// in a customer book and need a grant for that book.
export const RATING_KINDS = Object.freeze(['asset', 'protocol', 'wallet', 'position']);
export const BOOK_KINDS = Object.freeze(['wallet', 'position']);
export const SCOPES = Object.freeze(['ratings:read', 'evidence:read', 'stress:run']);
export const STATUSES = Object.freeze(['approved', 'unavailable', 'withheld']);
export const MAX_AUTHORITY_AGE_MS = 15 * 60 * 1000;
export const STRESS_LIMITS = Object.freeze({ min_pct: '-95', max_pct: '0', max_dp: 4, hf_dp: 4 });
const SUBJECT_RE = /^subj_[0-9a-f]{16}$/;
const EVIDENCE_RE = /^ev_[0-9a-f]{16}$/;
const AS_OF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const INPUT_SCHEMA = Object.freeze({
  kind: Object.freeze({ type: 'string', enum: RATING_KINDS }),
  subject: Object.freeze({ type: 'string', pattern: SUBJECT_RE.source }),
  evidence: Object.freeze({ type: 'string', pattern: EVIDENCE_RE.source }),
  asOf: Object.freeze({ type: 'string', format: 'date-time', pattern: AS_OF_RE.source }),
  shock: Object.freeze({ type: 'string', pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' }),
});

export const ERRORS = Object.freeze({
  unauthenticated: 401, missing_scope: 403, denied_book: 403, cross_book_evidence: 403, wrong_environment: 403, purpose_denied: 403,
  not_found: 404, no_revision_at_as_of: 404,
  not_final: 409,
  unsupported_kind: 422, invalid_subject: 422, invalid_as_of: 422, invalid_query: 422, invalid_body: 422, shock_out_of_bounds: 422,
  quota_exhausted: 429,
  stale: 503, quota_unavailable: 503, rights_unavailable: 503, purpose_unavailable: 503, parity_failed: 503,
});

const fail = (code, extra = {}) => ({ ok: false, http: ERRORS[code], code, ...extra });

/** Opaque, tenant-independent subject id. The internal identifier is not recoverable from it. */
export function opaqueSubjectId(kind, internalId, salt) {
  if (!salt) throw new TypeError('opaqueSubjectId needs a salt');
  return 'subj_' + hashOf({ kind, internalId, salt }).slice(7, 23);
}

/** Parse an as_of query value: null for "now", a UTC ms timestamp otherwise. */
export function parseAsOf(v, now) {
  if (v == null || v === '') return { ok: true, at: null };
  if (typeof v !== 'string' || !AS_OF_RE.test(v)) return fail('invalid_as_of');
  const at = Date.parse(v);
  if (!Number.isFinite(at) || at > now) return fail('invalid_as_of');
  if (new Date(at).toISOString().slice(0, 19) !== v.slice(0, 19)) return fail('invalid_as_of');
  return { ok: true, at };
}

// ---------------------------------------------------------------- steps 1–7

function authorize(ctx, { scope, book }) {
  const a = ctx.auth;
  if (!a || !a.tenant) return fail('unauthenticated');
  // Tenant first: a missing scope must not reveal that another tenant's subject exists.
  if (book != null && book.tenant !== a.tenant) return fail('not_found');
  if (!a.scopes || !a.scopes.includes(scope)) return fail('missing_scope');
  if (book != null && !(a.books || []).includes(book.id)) return fail('denied_book');
  return { ok: true };
}

function environmentOk(ctx, store) {
  // A sandbox key reads only the fixture store, a production key only production data.
  return (ctx.auth.env || 'sandbox') === (store.environment || 'sandbox');
}

/**
 * Whose daily allowance a request uses: the customer's (owner decision of 2026-12-26, #798). Every key
 * and every assistant connection of a tenant draws on one count, so another key brings no more. Test
 * traffic is counted apart from production. Built from the checked authority only, never from a value
 * on a key or in a request; without a tenant or a known environment there is no allowance to use.
 */
export function customerQuotaId({ tenant, env = 'sandbox' } = {}) {
  if (typeof tenant !== 'string' || !tenant || !['sandbox', 'production'].includes(env)) throw new TypeError('no customer to count for');
  return `customer:${env}:${tenant}`;
}

export function chargeQuota(ctx, op) {
  let r;
  try {
    r = ctx.quota.consume({ tenant: ctx.auth.tenant, key_id: ctx.auth.key_id, quota_id: customerQuotaId(ctx.auth), op, now: ctx.now });
  } catch {
    return fail('quota_unavailable', { retry_after_s: 30 });   // lost counter: fail closed, count nothing
  }
  if (!r || r.ok !== true) {
    if (r && r.ok === false && Number.isInteger(r.retry_after_s)) return fail('quota_exhausted', { retry_after_s: r.retry_after_s });
    return fail('quota_unavailable', { retry_after_s: 30 });
  }
  return { ok: true, remaining: r.remaining };
}

/** Whether a check at `checked_at` still counts at `now`. A time in the future proves nothing; a minute allows for clock skew. */
export const checkCounts = (checked_at, now, max = MAX_AUTHORITY_AGE_MS) =>
  Number.isFinite(checked_at) && now - checked_at <= max && checked_at - now <= 60_000;

export function authorityFresh(ctx, store) {
  if (!checkCounts(store.publication?.checked_at, ctx.now, ctx.max_authority_age_ms)) {
    return fail('stale', { retry_after_s: 60 });
  }
  return { ok: true };
}

/** Authorization shared by live reads and cached batch results. */
export function authorizeSubject(ctx, store, { scope, subjectId, kind, requiredKind = kind }) {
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
  if (requiredKind != null && subj.kind !== requiredKind) return fail('unsupported_kind');
  return { ok: true, subj };
}

/**
 * Whether the recorded authorizations cover this use (#745). `store.purpose`
 * is shared by all channels, as `store.rights` is; purpose-gate.js builds it.
 * It runs only for a caller who already holds the book, so a denial tells
 * nobody that a subject exists. Anything but a clear yes refuses the read, and
 * so does a production store without a policy when customer data is asked for.
 */
export function purposeAllows(ctx, store, { subject, kind, book = null, op }) {
  if (store.purpose == null) {
    const isPublic = RATING_KINDS.includes(kind) && !BOOK_KINDS.includes(kind);
    return isPublic || (store.environment || 'sandbox') === 'sandbox' ? { ok: true } : fail('purpose_unavailable', { retry_after_s: 60 });
  }
  let d;
  try {
    d = store.purpose({ subject, kind, book, op, tenant: ctx.auth.tenant, channel: ctx.channel ?? 'rest', recipient: ctx.recipient ?? null, at: new Date(ctx.now).toISOString() });
  } catch { d = null; }
  if (d?.allowed === true) return { ok: true };
  if (d?.allowed === false && typeof d.code === 'string') return fail('purpose_denied', { reason: d.code });
  return fail('purpose_unavailable', { retry_after_s: 60 });
}

function gate(ctx, store, { scope, subjectId, kind, requiredKind, op }) {
  const access = authorizeSubject(ctx, store, { scope, subjectId, kind, requiredKind });
  if (!access.ok) return access;
  const purpose = purposeAllows(ctx, store, { subject: subjectId, kind: access.subj.kind, book: access.subj.book ?? null, op });
  if (!purpose.ok) return purpose;
  const fresh = authorityFresh(ctx, store);
  if (!fresh.ok) return fresh;
  const q = chargeQuota(ctx, op);
  if (!q.ok) return q;
  return { ...access, quota_remaining: q.remaining };
}

// ---------------------------------------------------------------- data rights

const RIGHTS_FIELD_RE = /^(?:source|rating\.value|(?:components|inputs)\.[^.\s]+)$/;
const NOTHING_WITHHELD = Object.freeze(new Set());

/**
 * Fields withheld for this read, from every policy that applies. `store.rights`
 * is shared by all channels, so REST, MCP and batch withhold the same fields;
 * `ctx.rights` adds a caller's own restrictions. Each returns a list of
 * "source", "rating.value", "components.<name>" or "inputs.<name>".
 */
export function withheldFields(ctx, store, { subject, kind, revision }) {
  // Only fixtures may be read without a policy: a production store that was never given one is refused.
  if (store.rights == null && (store.environment || 'sandbox') !== 'sandbox') return fail('rights_unavailable', { retry_after_s: 60 });
  const policies = [store.rights, ctx.rights].filter((p) => p != null);
  if (!policies.length) return { ok: true, withheld: NOTHING_WITHHELD };
  const withheld = new Set();
  for (const policy of policies) {
    let fields;
    try {
      fields = policy({ subject, kind, revision, channel: ctx.channel ?? 'rest', recipient: ctx.recipient ?? null });
    } catch {
      return fail('rights_unavailable', { retry_after_s: 60 });
    }
    if (!Array.isArray(fields) || !fields.every((f) => typeof f === 'string' && RIGHTS_FIELD_RE.test(f))) {
      return fail('rights_unavailable', { retry_after_s: 60 });
    }
    for (const f of fields) withheld.add(f);
  }
  return { ok: true, withheld };
}

// An input may also be a rated component under the same name; either rule withholds it.
const inputWithheld = (withheld, name) => withheld.has('inputs.' + name) || withheld.has('components.' + name);

/**
 * The evidence digest covers every input, so a reader who sees all but one could
 * test guesses for the hidden one against it. It goes with the first withheld field.
 */
const evidenceDigest = (digest, withheld) => (withheld.size ? null : digest);

/** Blank the withheld fields of a projected rating body and seal it again. Can only remove data. */
export function redactRating(body, withheld) {
  const { digest: _sealed, ...open } = body;
  const out = {
    ...open,
    ...(withheld.has('rating.value') && open.rating.value !== null
      ? { status: 'withheld', rating: { ...open.rating, value: null, value_reason: 'licence' } } : {}),
    components: open.components.map((c) => (inputWithheld(withheld, c.name) ? { name: c.name, value: null, reason: 'licence' } : c)),
    // The totals are made from the inputs: with one withheld they would give it away.
    ...([...withheld].some((f) => f !== 'source') ? { assessed_denominator: null } : {}),
    ...(withheld.has('source') ? { source: null, source_reason: 'licence' } : {}),
    evidence: open.evidence ? { ...open.evidence, digest: evidenceDigest(open.evidence.digest, withheld) } : null,
  };
  out.digest = hashOf(out);
  return out;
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
      checked_at: iso(ctx.checked_at),
      block: rev.block ?? null,
      deployment: rev.deployment ?? null,
    },
    revision: { id: rev.revision, superseded_by: rev.superseded_by ?? null, superseded_at: iso(rev.superseded_at) },
    method: { id: rev.method.id, version: rev.method.version },
    source: (rev.sources || []).map((s) => ({ id: s.id, class: s.class })),
    source_reason: null,
    evidence: evidence ? { id: evidence.id, digest: evidence.digest } : null,
  };
  if (!approved && body.rating.value !== null) throw new Error('unreachable: value on unapproved rating');
  return redactRating(body, withheld);
}

// ---------------------------------------------------------------- endpoints

/** GET /v2/ratings/{kind}/{subject}?as_of= */
export function getRating(ctx, store, { kind, subject, as_of }) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  if (!RATING_KINDS.includes(kind)) return fail('unsupported_kind');
  const asOf = parseAsOf(as_of, ctx.now);
  if (!asOf.ok) return asOf;
  const g = gate(ctx, store, { scope: 'ratings:read', subjectId: subject, kind, op: 'rating' });
  if (!g.ok) return g;
  const rev = revisionAt(store.ratings.get(subject) || [], asOf.at, ctx.now);
  if (!rev) return fail('no_revision_at_as_of');
  let evidence = null;
  if (rev.evidence_id) {
    const ev = store.evidence.get(rev.evidence_id);
    if (!ev || ev.book !== (g.subj.book ?? null)) return fail('cross_book_evidence');
    if (ev.final !== true) return fail('not_final');
    evidence = ev;
  }
  const rights = withheldFields(ctx, store, { subject, kind, revision: rev.revision });
  if (!rights.ok) return rights;
  const body = projectRating(subject, kind, rev, evidence, { ...ctx, as_of: asOf.at, checked_at: store.publication.checked_at }, rights.withheld);
  return { ok: true, http: 200, body, quota_remaining: g.quota_remaining };
}

/** GET /v2/evidence/{id} */
export function getEvidence(ctx, store, { id }) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  if (!EVIDENCE_RE.test(id || '')) return fail('invalid_subject');
  if (!environmentOk(ctx, store)) return fail('wrong_environment');   // before the lookup, or the code would tell which ids exist
  const ev = store.evidence.get(id);
  if (!ev) return fail('not_found');
  const g = gate(ctx, store, { scope: 'evidence:read', subjectId: ev.subject, kind: null, op: 'evidence' });
  if (!g.ok) return g;
  if ((ev.book ?? null) !== (g.subj.book ?? null)) return fail('cross_book_evidence');
  if (ev.final !== true) return fail('not_final');
  const rights = withheldFields(ctx, store, { subject: ev.subject, kind: g.subj.kind, revision: ev.revision });
  if (!rights.ok) return rights;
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
    inputs: (ev.inputs || []).map((i) => (inputWithheld(rights.withheld, i.name)
      ? { name: i.name, value: null, reason: 'licence', unit: i.unit ?? null }
      : { name: i.name, value: i.value ?? null, reason: i.value == null ? (i.reason || 'not-available') : null, unit: i.unit ?? null })),
    exclusions: [...(ev.exclusions || [])],
    digest: evidenceDigest(ev.digest, rights.withheld),
  };
  return { ok: true, http: 200, body, quota_remaining: g.quota_remaining };
}

const STRESS_KEYS = ['position', 'shock_pct', 'as_of'];
const STRESS_INPUTS = Object.freeze(['collateral_usd', 'debt_usd', 'liquidation_threshold']);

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

/** Health factor = collateral × (1 + pct/100) × liquidation threshold / debt, half-even to 4 dp; below 1 it never shows as 1. */
export function stressedHealthFactor({ collateral_usd, debt_usd, liquidation_threshold }, pct) {
  if (isZero(debt_usd)) return { value: null, reason: 'no_debt' };
  const factor = add('1', div(pct, '100', 8));
  return { value: divBelowOne(mul(mul(collateral_usd, factor), liquidation_threshold), debt_usd, STRESS_LIMITS.hf_dp), reason: null };
}

export const STRESS_ASSUMPTIONS = Object.freeze([
  'collateral price falls by shock_pct; every other price is held at the evidence block',
  'debt is unchanged and denominated as recorded in the evidence',
  'liquidation threshold is the evidence value; no parameter change is modelled',
  'no liquidation, interest accrual, slippage or liquidation bonus is applied',
  'missing prices are excluded, never filled',
]);

/** POST /v2/stress */
export function postStress(ctx, store, body) {
  if (!ctx.auth || !ctx.auth.tenant) return fail('unauthenticated');
  const v = validateStress(body);
  if (!v.ok) return v;
  const asOf = parseAsOf(body.as_of, ctx.now);
  if (!asOf.ok) return asOf;
  const g = gate(ctx, store, { scope: 'stress:run', subjectId: body.position, requiredKind: 'position', op: 'stress' });
  if (!g.ok) return g;
  const rev = revisionAt(store.ratings.get(body.position) || [], asOf.at, ctx.now);
  if (!rev) return fail('no_revision_at_as_of');
  const ev = rev.evidence_id ? store.evidence.get(rev.evidence_id) : null;
  if (!ev) return fail('not_found');
  if ((ev.book ?? null) !== g.subj.book) return fail('cross_book_evidence');
  if (ev.final !== true) return fail('not_final');
  const pos = ev.position;
  if (!pos || ![pos.collateral_usd, pos.debt_usd, pos.liquidation_threshold].every(isDecimal)) return fail('not_found');
  const rights = withheldFields(ctx, store, { subject: body.position, kind: g.subj.kind, revision: rev.revision });
  if (!rights.ok) return rights;
  // The health factor is computed from these inputs, so one withheld input withholds the result too.
  const hidden = (name) => inputWithheld(rights.withheld, name);
  const anyHidden = STRESS_INPUTS.some(hidden);
  const baseline = stressedHealthFactor(pos, '0');
  const stressed = stressedHealthFactor(pos, body.shock_pct);
  // Parity: a report published from the same revision must show the same number.
  const report = store.reports ? store.reports.get(rev.revision) : null;
  let parity = { report_revision: null, report_value: null, match: null };
  if (!anyHidden && report && report.stress && report.stress[body.shock_pct] !== undefined) {
    const rv = report.stress[body.shock_pct];
    const match = rv === stressed.value;
    if (!match) return fail('parity_failed', { retry_after_s: 300 });
    parity = { report_revision: rev.revision, report_value: rv, match };
  }
  const out = {
    api_version: API_VERSION,
    position: body.position,
    shock: { asset: 'collateral', pct: body.shock_pct },
    health_factor: { value: anyHidden ? null : stressed.value, value_reason: anyHidden ? 'licence' : stressed.reason, scale: 'ratio', direction: 'higher_is_safer', dp: STRESS_LIMITS.hf_dp },
    baseline: { value: anyHidden ? null : baseline.value, value_reason: anyHidden ? 'licence' : baseline.reason },
    inputs: Object.fromEntries(STRESS_INPUTS.map((name) => [name, hidden(name) ? null : pos[name]])),
    excluded: [...(ev.exclusions || [])],
    assumptions: [...STRESS_ASSUMPTIONS],
    revision: rev.revision,
    timing: { as_of: iso(asOf.at ?? ctx.now), block: ev.block, captured_at: iso(ev.captured_at) },
    method: { id: ev.method.id, version: ev.method.version },
    evidence: { id: ev.id, digest: evidenceDigest(ev.digest, rights.withheld) },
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
  invalid_query: 'The only query parameter is as_of, on ratings, given once.',
  invalid_body: 'Body must contain position, shock_pct and optionally as_of.',
  shock_out_of_bounds: 'shock_pct must be between -95 and 0 with at most 4 decimals.',
  quota_exhausted: 'Quota exhausted.',
  stale: 'Publication authority could not be confirmed recently; retry later.',
  quota_unavailable: 'Usage could not be counted; the request was not served.',
  rights_unavailable: 'Data rights could not be resolved; the request was not served.',
  purpose_denied: 'No recorded authorization covers this use.',
  purpose_unavailable: 'The authorization for this use could not be checked; the request was not served.',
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
  const body = r.ok ? r.body : { api_version: API_VERSION, error: { code: r.code, message: ERROR_MESSAGES[r.code], ...(r.code === 'purpose_denied' && { reason: r.reason }) } };
  return new Response(JSON.stringify(body), { status: r.http, headers });
}

/** Route a /v2 request. `deps` = { store, ctxFor(request) → ctx }. */
export async function routeV2(request, deps) {
  const url = new URL(request.url);
  const ctx = await deps.ctxFor(request);
  let m;
  // A misspelled or repeated as_of must not quietly return the current rating.
  const queryOk = (allowed) => [...new Set(url.searchParams.keys())].every((k) => allowed.includes(k) && url.searchParams.getAll(k).length === 1);
  if (request.method === 'GET' && (m = /^\/v2\/ratings\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
    if (ctx.auth?.tenant && !queryOk(['as_of'])) return toResponse(fail('invalid_query'));
    return toResponse(getRating(ctx, deps.store, { kind: m[1], subject: m[2], as_of: url.searchParams.get('as_of') }));
  }
  if (request.method === 'GET' && (m = /^\/v2\/evidence\/([^/]+)$/.exec(url.pathname))) {
    if (ctx.auth?.tenant && !queryOk([])) return toResponse(fail('invalid_query'));
    return toResponse(getEvidence(ctx, deps.store, { id: m[1] }));
  }
  if (request.method === 'POST' && url.pathname === '/v2/stress') {
    if (ctx.auth?.tenant && !queryOk([])) return toResponse(fail('invalid_query'));
    const input = await readBoundedJson(request, 2048);
    if (!input.ok) return toResponse(fail('invalid_body'));
    return toResponse(postStress(ctx, deps.store, input.body));
  }
  return toResponse(fail('not_found'));
}
