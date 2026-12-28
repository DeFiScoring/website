// worker/lib/v2-sandbox.js — the synthetic publication behind /v2 while it is a sandbox (#797, #798).
// ----------------------------------------------------------------------------
// Invented data only: no real asset, address, customer or price. The subject
// and evidence ids are the ones in the examples of docs/api/v2/openapi.json, so
// a documented call works as written. The one book belongs to whoever asks,
// so every caller can try a book-scoped read and nobody sees another's.
// ----------------------------------------------------------------------------

import { hashOf } from './pi-hash.js';

export const SANDBOX_BOOK = 'book_north';
const T = Date.parse('2026-12-15T12:00:00Z'), H = 3600_000;
const ASSET = 'subj_2f530f42eca11375', PROTOCOL = 'subj_79b95a85fad3ede5', POSITION = 'subj_943dcfff62398ad9';
export const SANDBOX_SUBJECTS = Object.freeze({ asset: ASSET, protocol: PROTOCOL, position: POSITION });

const evidence = (id, o) => {
  const facts = { final: true, method: { id: 'hf-demo', version: '1' }, block: 24_000_000, deployment: 'dep_fixture_lend_eth', captured_at: T, exclusions: [], inputs: [], ...o };
  return [id, { id, digest: hashOf({ id, ...o }), ...facts }];
};
const EVIDENCE = new Map([
  evidence('ev_0000000000000104', { book: SANDBOX_BOOK, subject: POSITION, revision: 'rev-p01-2',
    position: { collateral_usd: '12500', debt_usd: '8000', liquidation_threshold: '0.8' },
    inputs: [{ name: 'collateral_usd', value: '12500', unit: 'USD' }, { name: 'debt_usd', value: '8000', unit: 'USD' }, { name: 'liquidation_threshold', value: '0.8', unit: 'ratio' }],
    exclusions: ['P-02: oracle price missing', 'P-03: Base not supported'] }),
  evidence('ev_00000000000000a1', { book: null, subject: ASSET, revision: 'rev-a-1' }),
  evidence('ev_00000000000000a2', { book: null, subject: ASSET, revision: 'rev-a-2' }),
  evidence('ev_00000000000000b1', { book: null, subject: PROTOCOL, revision: 'rev-pr-1' }),
]);

const base = { scale: '0-100', direction: 'higher_is_safer', method: { id: 'fixture-rating', version: '2.0' }, observed_at: T - H, block: 24_000_000,
  deployment: 'dep_fixture_lend_eth', sources: [{ id: 'src_fixture_chain', class: 'chain' }], components: [], reason_codes: [] };
const RATINGS = new Map([
  [ASSET, [
    { ...base, revision: 'rev-a-1', status: 'approved', value: '71.5', published_at: T - 48 * H, superseded_at: T - 24 * H, superseded_by: 'rev-a-2', evidence_id: 'ev_00000000000000a1',
      components: [{ name: 'liquidity', value: '70' }, { name: 'governance', value: '73' }], assessed: { assessed: '100', total: '100', unit: 'percent' } },
    { ...base, revision: 'rev-a-2', status: 'approved', value: '68.25', published_at: T - 24 * H, evidence_id: 'ev_00000000000000a2',
      components: [{ name: 'liquidity', value: '66.5' }, { name: 'governance', value: null, reason: 'not-recorded' }],
      assessed: { assessed: '50', total: '100', unit: 'percent' }, reason_codes: ['component_unavailable'] },
  ]],
  [PROTOCOL, [{ ...base, revision: 'rev-pr-1', status: 'unavailable', value: null, unavailable_reason: 'insufficient', published_at: T - 10 * H, evidence_id: 'ev_00000000000000b1',
    assessed: { assessed: '0', total: '4', unit: 'deployments' }, reason_codes: ['insufficient_coverage'] }]],
  [POSITION, [{ ...base, revision: 'rev-p01-2', status: 'approved', value: '60', published_at: T - 6 * H, evidence_id: 'ev_0000000000000104', assessed: { assessed: '12500', total: '12500', unit: 'USD' } }]],
]);
const SUBJECTS = new Map([[ASSET, { kind: 'asset', book: null }], [PROTOCOL, { kind: 'protocol', book: null }], [POSITION, { kind: 'position', book: SANDBOX_BOOK }]]);

/** The store for one caller. Invented data has no source that could go stale. */
export function sandboxStore({ tenant, now }) {
  return { environment: 'sandbox', subjects: SUBJECTS, books: new Map([[SANDBOX_BOOK, { id: SANDBOX_BOOK, tenant }]]), ratings: RATINGS, evidence: EVIDENCE,
    reports: new Map(), publication: { checked_at: now, revision: 'sandbox-1' } };
}
