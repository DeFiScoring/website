// worker/handlers/v1/history.js — model history, coverage history and the
// revision log, /api/v1 (#252).
// ----------------------------------------------------------------------------
//   GET /api/v1/models/history?family=      periods in which each version was active
//   GET /api/v1/coverage/history?cohort=    one row per snapshot date, newest dates
//   GET /api/v1/revisions?cohort=           changed fields of the newest revisions
// The two cohort reads take ?limit= and ?before=; links.next is the older page.
// Returns null for any other path. Dispatched before handleV1Models, because
// "history" is a literal path there, not a model id.
//
// The records are those of historyPayload (worker/lib/model-history.js), which
// the public page renders. Read-only; never a forecast and never a score.
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';
import { HISTORY_ROUTES, HISTORY_PAGE, historyPage } from '../../lib/model-history.js';

export const HISTORY_READ_VERSION = '1';
const METHODOLOGY_URL = '/docs/data-contracts/model-history-api/';
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BEFORE = { '/api/v1/coverage/history': /^\d{4}-\d{2}-\d{2}$/, '/api/v1/revisions': /^[0-9a-f]{64}$/ };

export async function handleV1History(request, env, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!Object.hasOwn(HISTORY_ROUTES, path)) return null;
  const now = (opts.now || Date.now)();
  const self = path + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');

  const q = url.searchParams;
  const scope = path === '/api/v1/models/history' ? 'family' : 'cohort';
  const id = q.get(scope);
  if (!NAME.test(id || '')) return fail('invalid_parameter', `${scope} is required`);
  const args = { path, [scope]: id, as_of: new Date(now).toISOString() };
  if (scope === 'cohort') {
    const max = HISTORY_PAGE[path], limit = q.get('limit'), before = q.get('before');
    if (limit != null && !(/^\d{1,3}$/.test(limit) && +limit >= 1 && +limit <= max)) return fail('invalid_parameter', `limit is 1 to ${max}`);
    if (before != null && !BEFORE[path].test(before)) return fail('invalid_parameter', 'before is not a value this route returned');
    Object.assign(args, { limit: limit == null ? max : +limit, before });
  }

  let page;
  try {
    if (!env?.HEALTH_DB) throw new Error('no database binding');
    page = await historyPage(env.HEALTH_DB, args);
  } catch (e) {
    if (e?.code === 'unknown_before') return fail('invalid_parameter', 'before is not a revision of this cohort');
    console.error('[v1 history] read failed:', e?.message || e);
    return fail('registry_unavailable', 'the history cannot be read; this is not an empty history');
  }
  let next = null;
  if (page.next) { q.set('before', page.next); next = `${path}?${q}`; }
  const status = page.body[HISTORY_ROUTES[path]].length ? 'populated' : 'none-yet';
  return respond(envelope({ data: page.body, status, asOf: now, knownAt: now, now, policyVersion: HISTORY_READ_VERSION, self, next, methodologyUrl: METHODOLOGY_URL }), { request });
}
