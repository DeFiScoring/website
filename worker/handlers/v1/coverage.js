// worker/handlers/v1/coverage.js — coverage series, /api/v1 (#167).
// ----------------------------------------------------------------------------
//   GET /api/v1/coverage?cohort=&chain=&metric=&from=&to=   series, oldest first
//   GET /api/v1/coverage?snapshot=                          every row of one snapshot
// Returns null for any other path. Rows are immutable with their snapshot,
// so a snapshot-addressed read is stamped with the snapshot's publication
// time and is byte-identical on every fetch.
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';
import { coverageSeries, WORDING, CHAIN_RULE, COVERAGE_RULES_VERSION } from '../../lib/coverage.js';

const METRICS = new Set(['entity', 'entity_catalogued', 'cap_weighted']);
const METHODOLOGY_URL = '/docs/data-contracts/capitalization/#coverage';
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/;

export async function handleV1Coverage(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/v1/coverage') return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const q = url.searchParams;
  const snapshotId = q.get('snapshot');
  const metric = q.get('metric');
  if (metric && !METRICS.has(metric)) return fail('invalid_parameter', 'metric must be entity, entity_catalogued or cap_weighted');
  for (const k of ['from', 'to']) if (q.get(k) && !ISO.test(q.get(k))) return fail('invalid_parameter', `${k} must be an ISO-8601 date or time`);
  if (!snapshotId && !q.get('cohort')) return fail('invalid_parameter', 'cohort or snapshot is required');
  const db = env.HEALTH_DB;
  let rows, header = null;
  try {
    if (!db) throw new Error('no database binding');
    if (snapshotId) {
      header = await db.prepare(
        `SELECT snapshot_id, published_at FROM rank_snapshots WHERE snapshot_id = ? AND status IN ('published', 'restated', 'superseded')`,
      ).bind(snapshotId).first();
      if (!header) return fail('not_found', 'no published snapshot with this id');
    }
    rows = await coverageSeries(db, {
      snapshotId, cohort: q.get('cohort'), chain: q.get('chain') || '*', metric,
      from: q.get('from'), to: q.get('to'),
    });
  } catch (e) {
    console.error('[v1 coverage] read failed:', e?.message || e);
    return fail('registry_unavailable', 'coverage cannot be read; this is not zero coverage');
  }
  const data = rows.map((r) => ({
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
