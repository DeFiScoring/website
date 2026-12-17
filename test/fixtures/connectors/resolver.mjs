// Ratings resolver for the connector suites (#798, #800, #867–#870).
// ----------------------------------------------------------------------------
// The MCP Worker and the key resolver are written against the /api/v2
// resolver contract of #797 (PR #898, worker/lib/ratings-v2.js):
//
//   getRating({ tenant, store, kind, subjectId, asOf, nowMs })
//   getEvidence({ tenant, store, id })
//   postStress({ tenant, store, rawBody, nowMs })
//   tenant = { tenant_id, kinds, books, quota: { take() → { ok, retry_after_s } } }
//   store  = { subject, revisions, evidence, report }
//   → { ok: true, body } | { ok: false, error, status, detail, retry_after_s? }
//
// When that file exists on the revision under test (after #898 merges) the
// suites use it. Until then they use the double below, which follows the same
// refusal order and body shape but serves only this fixture. `IMPL` says
// which one ran, and every suite prints it.
//
// All ids, values, blocks and digests are synthetic.
// ----------------------------------------------------------------------------
import fs from 'node:fs';
import { buildRevision } from '../../../assets/js/pro/revision.js';
import { add, mul, div, cmp, normalize } from '../../../worker/lib/decimal.js';

const EX = JSON.parse(fs.readFileSync(new URL('../pro-reports/ex-104.json', import.meta.url), 'utf8'));
export const REV = buildRevision(EX).revision;           // EX-104: book bk_ex104
export const NOW = Date.parse('2026-12-02T00:00:00Z');
export const KINDS = Object.freeze(['wallet', 'protocol', 'asset', 'portfolio']);
export const SCHEMA = 'ratings-v2/1';

const rights = { api: true, purposes: ['api'] };
const rev = (id, o) => ({
  revision: id, published_at: '2026-12-01T00:10:00Z', superseded_by: null, withdrawn: false, withhold_at: null,
  rating: { value: '70.0', min: '0', max: '100', places: 2, direction: 'higher_is_safer', reason: null },
  denominator: { assessed: '1', total: '1' }, components: [], reasons: [], observed_at: '2026-12-01T00:00:00Z',
  block: '21300000', deployment: 'dep_ethereum_main', method: { id: 'fixture-method', version: '1.0.0' }, source: 'fixture',
  digest: 'sha256:' + id.replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64), evidence_ids: [],
  raw_upstream: { body: 'must never leave' }, notes: 'internal only', ...o,
});

export const DATA = {
  subjects: [
    { id: 'sub_asset00001', kind: 'asset', book_id: null, rights },
    { id: 'sub_protocol01', kind: 'protocol', book_id: null, rights },
    { id: 'sub_wallet0001', kind: 'wallet', book_id: 'bk_ex104', rights },
    { id: 'sub_wallet0002', kind: 'wallet', book_id: 'bk_other', rights },
    { id: 'sub_asset00003', kind: 'asset', book_id: null, rights: { api: false, purposes: [] } },
    { id: 'sub_asset00004', kind: 'asset', book_id: null, rights },
    { id: 'sub_wallet0003', kind: 'wallet', book_id: null, rights },     // no book: only the kind gate refuses it
  ],
  revisions: {
    sub_asset00001: [rev('rv_a1_1', { rating: { value: '68.25', min: '0', max: '100', places: 2, direction: 'higher_is_safer', reason: null },
      denominator: { assessed: '50', total: '60' }, components: [{ id: 'liquidity', value: '71.5', status: 'approved', reason: null }, { id: 'oracle', value: null, status: 'approved', reason: 'insufficient' }],
      evidence_ids: ['ev_asset_1'] })],
    sub_protocol01: [rev('rv_p1_1', { rating: { value: null, min: '0', max: '100', places: 2, direction: 'higher_is_safer', reason: 'insufficient' }, evidence_ids: ['ev_proto_1'] })],
    sub_wallet0001: [rev('rv_w1_1', { rating: { value: '72.5', min: '0', max: '100', places: 1, direction: 'higher_is_safer', reason: null }, evidence_ids: ['ev_pos_c1', 'ev_pos_d1'] })],
    sub_wallet0002: [rev('rv_w2_1', { evidence_ids: ['ev_other_1'] })],
    sub_wallet0003: [rev('rv_w3_1', { evidence_ids: [] })],
    sub_asset00004: [rev('rv_a4_1', { withhold_at: '2026-12-01T12:00:00Z', evidence_ids: ['ev_asset_4'] })],
  },
  evidence: [
    { id: 'ev_pos_c1', book_id: 'bk_ex104', subject_id: 'sub_wallet0001', digest: 'sha256:' + '1'.repeat(64), observed_at: '2026-12-01T00:00:00Z', block: '21300000', final: true, source: 'fixture', method: { id: 'position-read', version: '1.0.0' }, notes: 'internal only' },
    { id: 'ev_pos_d1', book_id: 'bk_ex104', subject_id: 'sub_wallet0001', digest: 'sha256:' + '2'.repeat(64), observed_at: '2026-12-01T00:00:00Z', block: '21300000', final: true, source: 'fixture', method: { id: 'position-read', version: '1.0.0' } },
    { id: 'ev_asset_1', book_id: null, subject_id: 'sub_asset00001', digest: 'sha256:' + '5'.repeat(64), observed_at: '2026-11-30T12:00:00Z', block: '21295000', final: true, source: 'fixture', method: null },
    { id: 'ev_asset_4', book_id: null, subject_id: 'sub_asset00004', digest: 'sha256:' + '7'.repeat(64), observed_at: '2026-11-30T12:00:00Z', block: '21295000', final: true, source: 'fixture', method: null },
    { id: 'ev_proto_1', book_id: null, subject_id: 'sub_protocol01', digest: 'sha256:' + '4'.repeat(64), observed_at: '2026-11-19T00:00:00Z', block: '21200000', final: true, source: 'fixture', method: null },
    { id: 'ev_other_1', book_id: 'bk_other', subject_id: 'sub_wallet0002', digest: 'sha256:' + '6'.repeat(64), observed_at: '2026-12-01T00:00:00Z', block: '21300000', final: true, source: 'fixture', method: null },
  ],
};

/** The store interface of #797, over DATA. `reads` counts every lookup. */
export function memoryStore(over = {}) {
  const ev = new Map(DATA.evidence.map((e) => [e.id, { ...e, ...(over.evidence?.[e.id] || {}) }]));
  return {
    reads: 0,
    async subject(id) { this.reads++; return DATA.subjects.find((s) => s.id === id) || null; },
    async revisions(id) { this.reads++; return DATA.revisions[id] || []; },
    async evidence(id) { this.reads++; return ev.get(id) || null; },
    async report(book, digest) { this.reads++; return book === REV.book_id && digest === REV.digest ? REV : null; },
  };
}

/* ------------------------------- the double ------------------------------- */
const ERR = { not_authenticated: 401, grant_missing: 403, book_denied: 403, data_rights: 403, cross_book_evidence: 403, not_found: 404,
  unsupported_kind: 422, invalid_subject: 422, invalid_as_of: 422, invalid_scenario: 422, finality_missing: 422, quota_exhausted: 429, stale: 503 };
const err = (code, detail = null, extra = {}) => ({ ok: false, error: code, status: ERR[code], detail, ...extra });

async function gate({ tenant, store, kind, subjectId }) {
  if (!tenant || !tenant.tenant_id) return err('not_authenticated');
  if (!KINDS.includes(kind)) return err('unsupported_kind', kind);
  if (!/^sub_[a-z0-9]{8,40}$/.test(subjectId || '')) return err('invalid_subject');
  const s = await store.subject(subjectId);
  if (!s || s.kind !== kind) return err('not_found', 'subject');
  if (!(tenant.kinds || []).includes(kind)) return err('grant_missing', kind);
  if (s.book_id != null && !(tenant.books || []).includes(s.book_id)) return err('book_denied');
  const q = await tenant.quota.take();
  if (!q.ok) return err('quota_exhausted', null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
  if (!s.rights || s.rights.api !== true) return err('data_rights');
  return { ok: true, subject: s };
}

const double = {
  async getRating({ tenant, store, kind, subjectId, asOf, nowMs }) {
    if (asOf != null && asOf !== '' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(asOf)) return err('invalid_as_of');
    const a = await gate({ tenant, store, kind, subjectId });
    if (!a.ok) return a;
    const at = asOf ? Date.parse(asOf) : nowMs;
    const r = (await store.revisions(subjectId)).filter((x) => Date.parse(x.published_at) <= at).at(-1);
    if (!r) return err('not_found', 'no published revision');
    if (!asOf && r.withhold_at && Date.parse(r.withhold_at) <= nowMs) return err('stale', r.revision, { retry_after_s: 300 });
    const value = r.withdrawn ? null : r.rating.value;
    const reasons = [...r.reasons]; if (value == null && r.rating.reason) reasons.push(r.rating.reason);
    return { ok: true, body: {
      schema: SCHEMA, subject: { id: a.subject.id, kind }, revision: r.revision,
      status: value == null ? 'unavailable' : r.superseded_by ? 'superseded' : 'approved', superseded_by: r.superseded_by, historical: !!asOf,
      rating: { value: value == null ? null : normalize(value), scale: { min: r.rating.min, max: r.rating.max, places: r.rating.places }, direction: r.rating.direction },
      assessed_denominator: { assessed: r.denominator.assessed, total: r.denominator.total },
      components: r.components.map((c) => ({ id: c.id, value: c.value == null ? null : normalize(c.value), status: c.value == null ? 'unavailable' : c.status, reason: c.reason })),
      reasons, timing: { observed_at: r.observed_at, published_at: r.published_at, block: r.block, deployment: r.deployment, served_at: new Date(nowMs).toISOString() },
      method: r.method, source: r.source, digest: r.digest, evidence: r.evidence_ids.map((id) => `/api/v2/evidence/${id}`),
    } };
  },
  async getEvidence({ tenant, store, id }) {
    if (!tenant || !tenant.tenant_id) return err('not_authenticated');
    const e = await store.evidence(id);
    if (!e) return err('not_found', 'evidence');
    if (e.subject_id) {
      const s = await store.subject(e.subject_id);
      if (!(tenant.kinds || []).includes(s.kind)) return err('grant_missing', s.kind);
      if (s.book_id != null && !(tenant.books || []).includes(s.book_id)) return err('book_denied');
      if (!s.rights || s.rights.api !== true) return err('data_rights');
    }
    if (e.book_id != null && !(tenant.books || []).includes(e.book_id)) return err('book_denied');
    const q = await tenant.quota.take();
    if (!q.ok) return err('quota_exhausted', null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
    return { ok: true, body: { schema: SCHEMA, id: e.id, digest: e.digest, observed_at: e.observed_at, block: e.block, final: e.final === true, source: e.source, method: e.method } };
  },
  async postStress({ tenant, store, rawBody, nowMs }) {
    if (!tenant || !tenant.tenant_id) return err('not_authenticated');
    let b; try { b = JSON.parse(rawBody); } catch { return err('invalid_scenario', 'json'); }
    if (!b || !/^bk_[a-z0-9_]{1,60}$/.test(b.book_id || '') || !/^sha256:[0-9a-f]{64}$/.test(b.report_revision || '') || !Array.isArray(b.scenarios) || !b.scenarios.length || b.scenarios.length > 4) return err('invalid_scenario');
    if (!(tenant.kinds || []).includes('portfolio')) return err('grant_missing', 'portfolio');
    if (!(tenant.books || []).includes(b.book_id)) return err('book_denied');
    const q = await tenant.quota.take();
    if (!q.ok) return err('quota_exhausted', null, { retry_after_s: Math.max(1, q.retry_after_s | 0) });
    const r = await store.report(b.book_id, b.report_revision);
    if (!r) return err('not_found', 'report revision');
    for (const p of r.positions) for (const id of (p.kind === 'collateral' || p.kind === 'debt') ? p.evidence_ids || [] : []) {
      const e = await store.evidence(id);
      if (!e) return err('not_found', `evidence ${id}`);
      if (e.book_id !== b.book_id) return err('cross_book_evidence', id);
      if (e.final !== true) return err('finality_missing', id);
    }
    const markets = (shock) => {
      const m = new Map();
      for (const p of r.positions) {
        if ((p.kind !== 'collateral' && p.kind !== 'debt') || p.status !== 'assessed') continue;
        const x = m.get(p.market_id) || { coll: '0', debt: '0' };
        if (p.kind === 'collateral') x.coll = add(x.coll, mul(mul(p.value, add('1', shock)), p.liquidation_threshold)); else x.debt = add(x.debt, p.value);
        m.set(p.market_id, x);
      }
      return [...m].map(([market, x]) => { const hf = normalize(div(x.coll, x.debt, 4)); return { market, status: 'computed', health_factor: hf, buffer: normalize(add(x.coll, mul(x.debt, '-1'))), at_or_below_threshold: cmp(hf, '1') <= 0, reason: null }; });
    };
    return { ok: true, body: { schema: SCHEMA, book_id: b.book_id, report_revision: r.digest, cutoff: r.cutoff, currency: r.currency,
      assumptions: ['shock applies to collateral prices only', 'debt is valued at its recorded price'],
      scenarios: b.scenarios.map((s) => ({ id: s.id, shock: normalize(s.shock), markets: markets(s.shock), excluded: [] })), served_at: new Date(nowMs).toISOString() } };
  },
};

/** The resolver under test: #898's when present on this revision, else the double. */
export async function loadResolver() {
  const url = new URL('../../../worker/lib/ratings-v2.js', import.meta.url);
  if (fs.existsSync(url)) {
    const m = await import(url);
    if (m.getRating && m.getEvidence && m.postStress) return { IMPL: 'pr898', getRating: m.getRating, getEvidence: m.getEvidence, postStress: m.postStress };
  }
  return { IMPL: 'double', ...double };
}

/** A tenant in #797's shape with a countable quota. */
export function tenantOf({ id = 'tn_a', kinds = [...KINDS], books = ['bk_ex104'], quota = 1000 } = {}) {
  let left = quota;
  return { tenant_id: id, kinds, books, quota: { taken: 0, async take() { this.taken++; return left-- > 0 ? { ok: true } : { ok: false, retry_after_s: 30 }; } } };
}

/**
 * The /api/v2 HTTP handler: #898's handleRatingsV2 when present, else a
 * fixture router with the same routes, error body and Retry-After header.
 * deps: { tenant(request, env), store, now() }
 */
export async function loadHandler() {
  const url = new URL('../../../worker/handlers/ratings-v2.js', import.meta.url);
  if (fs.existsSync(url)) {
    const m = await import(url);
    if (m.handleRatingsV2) return { IMPL: 'pr898', handle: m.handleRatingsV2 };
  }
  const R = await loadResolver();
  const json = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...h } });
  async function handle(request, env, deps) {
    const u = new URL(request.url);
    const parts = u.pathname.replace(/\/+$/, '').split('/').slice(3);
    if (u.pathname.split('/')[2] !== 'v2' || !['ratings', 'evidence', 'stress'].includes(parts[0])) return null;
    if (env?.RATINGS_V2_ENABLED !== 'true') return json({ schema: SCHEMA, error: 'feature_disabled', detail: null }, 404);
    const nowMs = deps.now();
    let tenant = null; try { tenant = await deps.tenant(request, env); } catch { tenant = null; }
    let r;
    if (parts[0] === 'ratings' && parts.length === 3) r = await R.getRating({ tenant, store: deps.store, kind: parts[1], subjectId: parts[2], asOf: u.searchParams.get('as_of'), nowMs });
    else if (parts[0] === 'evidence' && parts.length === 2) r = await R.getEvidence({ tenant, store: deps.store, id: parts[1] });
    else if (parts[0] === 'stress' && request.method === 'POST') r = await R.postStress({ tenant, store: deps.store, rawBody: await request.text(), nowMs });
    else return json({ schema: SCHEMA, error: 'not_found', detail: 'route' }, 404);
    return r.ok ? json(r.body) : json({ schema: SCHEMA, error: r.error, detail: r.detail ?? null }, r.status, r.retry_after_s ? { 'retry-after': String(r.retry_after_s) } : {});
  }
  return { IMPL: 'double', handle };
}
