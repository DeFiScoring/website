// worker/handlers/v1/coverage.js — coverage series, /api/v1 (#167).
// ----------------------------------------------------------------------------
//   GET /api/v1/coverage?cohort=&chain=&metric=&from=&to=   series, oldest first
//   GET /api/v1/coverage?snapshot=                          every row of one snapshot
//   GET /api/v1/coverage?scope=crosswalk&as_of=&known_at=   provider crosswalk, per provider and chain (#154)
// Returns null for any other path. Rows are immutable with their snapshot,
// so a snapshot-addressed read is stamped with the snapshot's publication
// time and is byte-identical on every fetch while the source licences stay
// the same. cap_weighted is a sum of ranked values, so it is withheld, reason
// licence, when any source of the snapshot may not be published (#114, #195).
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, parseAsOf, ERROR_CODES } from '../../lib/read-envelope.js';
import { coverageSeries, WORDING, CHAIN_RULE, COVERAGE_RULES_VERSION } from '../../lib/coverage.js';
import { coverageSummary } from '../../lib/crosswalk-store.js';
import { clearedSums, permission, sumWithheld } from './rankings.js';
import { registryAvailable } from '../../lib/registry.js';
import { publicationsReadable } from '../../lib/publication-fence.js';

const METRICS = new Set(['entity', 'entity_catalogued', 'cap_weighted']);
const METHODOLOGY_URL = '/methodology/capitalization/#coverage';
const MAX_SUMS = 90; // Snapshots whose sources one request looks up; from and to reach older ones.
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/;

export async function handleV1Coverage(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/v1/coverage') return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const q = url.searchParams;
  if (q.get('scope') === 'crosswalk') return crosswalk({ request, db: env.HEALTH_DB, q, now, self, fail });
  if (q.get('scope') && q.get('scope') !== 'catalogue') return fail('invalid_parameter', 'scope must be catalogue or crosswalk');
  const snapshotId = q.get('snapshot');
  const metric = q.get('metric');
  if (metric && !METRICS.has(metric)) return fail('invalid_parameter', 'metric must be entity, entity_catalogued or cap_weighted');
  for (const k of ['from', 'to']) if (q.get(k) && !ISO.test(q.get(k))) return fail('invalid_parameter', `${k} must be an ISO-8601 date or time`);
  if (!snapshotId && !q.get('cohort')) return fail('invalid_parameter', 'cohort or snapshot is required');
  const db = env.HEALTH_DB;
  let rows, header = null, sums = new Set(), looked = new Set();
  try {
    if (!db) throw new Error('no database binding');
    if (snapshotId) {
      header = await db.prepare(
        `SELECT snapshot_id, published_at FROM rank_snapshots WHERE snapshot_id = ? AND status IN ('published', 'restated', 'superseded')`,
      ).bind(snapshotId).first();
      if (!header) return fail('not_found', 'no published snapshot with this id');
    }
    if (!(await publicationsReadable(db))) throw new Error('a database restore is being checked');
    rows = await coverageSeries(db, {
      snapshotId, cohort: q.get('cohort'), chain: q.get('chain') || '*', metric,
      from: q.get('from'), to: q.get('to'),
    });
    looked = new Set([...new Set(rows.filter((r) => r.metric === 'cap_weighted' && r.numerator != null).map((r) => r.snapshot_id))].slice(-MAX_SUMS));
    sums = await clearedSums(db, [...looked], permission(opts, now));
  } catch (e) {
    console.error('[v1 coverage] read failed:', e?.message || e);
    return fail('registry_unavailable', 'coverage cannot be read; this is not zero coverage');
  }
  const data = rows.map((r) => (r.metric !== 'cap_weighted' || r.numerator == null || sums.has(r.snapshot_id) ? r
    : sumWithheld(r, looked.has(r.snapshot_id) ? 'licence' : 'licence-not-checked'))).map((r) => ({
    snapshot_id: r.snapshot_id, cohort: r.cohort_id, snapshot_at: r.snapshot_at, chain: r.chain, metric: r.metric,
    status: r.status, numerator: r.numerator, denominator: r.denominator, ratio: r.ratio, reason: r.reason,
    reference: r.metric === 'cap_weighted' ? { source: r.reference_source, as_of: r.reference_as_of, licence: r.reference_licence } : null,
    remainder: r.remainder, rules_version: r.rules_version, wording: WORDING[r.metric],
  }));
  const stampedAt = header ? Date.parse(header.published_at) : now;
  const body = envelope({
    data, status: data.length ? 'populated' : (header ? 'empty' : 'none-yet'),
    asOf: stampedAt, knownAt: stampedAt, now: stampedAt, policyVersion: COVERAGE_RULES_VERSION,
    coverage: { scope: 'catalogue', chain_rule: CHAIN_RULE }, self, methodologyUrl: METHODOLOGY_URL,
  });
  return respond(body, { explicitAsOf: !!header, request });
}

// Provider crosswalk coverage (#154): of the registry's deployments, how many
// each provider's listing maps, per chain. Counts and run times only: no
// provider value is served here, and the wording says what is counted.
const CROSSWALK_WORDING = 'counts are of deployments in the registry, not of every contract that exists; a provider with no run has not been compared';

async function crosswalk({ request, db, q, now, self, fail }) {
  const asOf = parseAsOf(q.get('as_of'), now), knownAt = parseAsOf(q.get('known_at'), now);
  if (!asOf.ok || !knownAt.ok) return fail('invalid_as_of', 'as_of and known_at must be ISO-8601 or unix ms');
  const iso = (t) => (t == null ? null : new Date(t).toISOString());
  let s;
  try {
    if (!db || !(await registryAvailable(db))) throw new Error('registry not readable');
    s = await coverageSummary(db, { asOf: asOf.ms, knownAt: knownAt.ms });
  } catch (e) {
    console.error('[v1 coverage] crosswalk read failed:', e?.message || e);
    return fail('registry_unavailable', 'crosswalk coverage cannot be read; this is not zero coverage');
  }
  if (!s.reconciles) return fail('registry_unavailable', 'crosswalk counts do not reconcile to the registry; not served');
  const count = ({ mapped, disputed, unmapped, registry }) => ({ mapped, disputed, unmapped, registry });
  const data = Object.entries(s.providers).map(([provider, p]) => ({
    provider,
    last_run: p.last_run && { status: p.last_run.status, observed_at: iso(p.last_run.observed_at), recorded_at: iso(p.last_run.recorded_at) },
    reason: p.last_run ? null : s.store === 'available' ? 'no-run-recorded' : 'run-ledger-unavailable',
    last_complete: p.last_complete && { observed_at: iso(p.last_complete.observed_at), freshness: p.last_complete.freshness, budget: p.last_complete.budget },
    totals: count(p.totals),
    by_chain: Object.entries(p.by_chain).sort(([a], [b]) => (a < b ? -1 : 1)).map(([chain, c]) => ({ chain, ...count(c) })),
    open_findings: p.open_findings,
  }));
  const body = envelope({
    data, status: data.length ? 'populated' : 'none-yet', asOf: asOf.ms, knownAt: knownAt.ms, now, policyVersion: s.version,
    coverage: { scope: 'crosswalk', wording: CROSSWALK_WORDING, registry: s.registry }, self,
  });
  const fixed = (t) => t.explicit && !t.clamped;
  return respond(body, { explicitAsOf: fixed(asOf) && fixed(knownAt), request });
}
