// worker/handlers/v1/corrections.js — corrections intake and public log, /api/v1 (#158).
// ----------------------------------------------------------------------------
// Policy: docs/methodology/corrections.md. Envelope: worker/lib/read-envelope.js.
//
//   POST /api/v1/corrections             public intake; no account. The router
//                                        passes opts.rateLimit (the existing
//                                        per-IP limiter of /api/report-issue);
//                                        without one, intake is refused (fail
//                                        closed), never unlimited.
//   GET  /api/v1/assets/{id}/corrections the subject's marker and public log
//   GET  /api/v1/corrections             global log and counts (#118)
//
// Steward actions are not routes here: they are library calls
// (worker/lib/corrections.js stewardAction) to be wired behind admin auth
// (#117). Returns null for any other path.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from '../../lib/ids.js';
import { submitRequest, publicLog, subjectMarker, metrics, CorrectionsUnavailable, POLICY_URL, SUBJECT_TYPE_BY_KIND } from '../../lib/corrections.js';
import { envelope, respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';

const PREFIX = '/api/v1';
const MAX_BODY = 16 * 1024;

export async function handleV1Corrections(request, env, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
  if (path == null) return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  // Answers to a write are never cached: every intake answer passes noStore.
  const fail = (code, message, extra = {}, { noStore = request.method !== 'GET' && request.method !== 'HEAD' } = {}) => {
    const body = errorBody(code, message, { now, self });
    Object.assign(body.data.error, extra);
    return respond(body, { httpStatus: extra.httpStatus || ERROR_CODES[code] || 400, noStore });
  };
  const db = env.HEALTH_DB;

  let m;
  if (path === '/corrections' && request.method === 'POST') return intake(request, db, opts, { now, self, fail });
  if (path === '/corrections' && request.method === 'GET') {
    try {
      const since = Number(url.searchParams.get('since') || 0);
      const [log, counts] = await Promise.all([publicLog(db, { since: Number.isFinite(since) ? since : 0 }), metrics(db)]);
      return respond(envelope({
        data: log, status: log.length ? 'populated' : 'empty', asOf: now, knownAt: now, now,
        coverage: { scope: 'corrections', ...counts.counts, median_handling_ms: counts.median_handling_ms },
        self, methodologyUrl: POLICY_URL,
      }), { request });
    } catch { return fail('registry_unavailable', 'corrections cannot be read'); }
  }
  if ((m = path.match(/^\/assets\/([^/]+)\/corrections$/)) && request.method === 'GET') {
    const p = parseId(decodeURIComponent(m[1]));
    if (p.status !== PARSE_STATUS.valid) return fail('invalid_id', 'not a canonical id');
    try {
      const [log, marker] = await Promise.all([publicLog(db, { subjectId: p.id }), subjectMarker(db, p.id)]);
      return respond(envelope({
        data: { subject: { subject_type: SUBJECT_TYPE_BY_KIND[p.kind], subject_id: p.id }, subject_id: p.id, marker, policy_url: POLICY_URL, entries: log },
        status: 'populated', asOf: now, knownAt: now, now, self, methodologyUrl: POLICY_URL,
      }), { request });
    } catch { return fail('registry_unavailable', 'corrections cannot be read'); }
  }
  if (path === '/corrections' || /^\/assets\/[^/]+\/corrections$/.test(path)) return fail('method_not_allowed', 'method not allowed');
  return null;
}

async function intake(request, db, opts, { now, self, fail }) {
  if (typeof opts.rateLimit !== 'function') {
    return fail('registry_unavailable', 'intake is not configured; the request was not recorded', { recorded: false });
  }
  const limited = await opts.rateLimit(request);
  if (limited) return fail('rate_limited', 'too many requests; the request was not recorded', { recorded: false });
  const text = await request.text();
  if (text.length > MAX_BODY) return fail('payload_too_large', 'payload too large; the request was not recorded', { recorded: false });
  let payload;
  try { payload = JSON.parse(text); } catch { return fail('invalid_parameter', 'payload must be JSON', { recorded: false }); }
  try {
    const r = await submitRequest(db, payload, { now });
    if (r.status === 'invalid') return fail('invalid_parameter', 'invalid payload', { recorded: false, errors: r.errors });
    return respond(envelope({
      data: { recorded: true, request_id: r.request_id, state: r.state, duplicate_of: r.duplicate_of, policy_url: POLICY_URL },
      status: 'populated', asOf: now, knownAt: now, now, self, methodologyUrl: POLICY_URL,
    }), { httpStatus: 202, noStore: true });
  } catch (e) {
    if (e instanceof CorrectionsUnavailable) return fail('registry_unavailable', 'storage is unavailable; the request was NOT recorded', { recorded: false });
    throw e;
  }
}
