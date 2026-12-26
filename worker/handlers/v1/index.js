// worker/handlers/v1/index.js — one entry point for the public /api/v1 reads (#157, #158, #166, #167).
// ----------------------------------------------------------------------------
// The router (worker/index.js, owned by Session 03 / #200) needs a single
// call:
//
//   import { handleV1 } from "./handlers/v1/index.js";
//   ...
//   if (url.pathname.startsWith("/api/v1/")) {
//     const res = await handleV1(request, env, { rateLimit: (r) => rateLimit(r, env, "/api/v1/corrections", 5, 60) });
//     if (res) return res;
//   }
//
// Every handler returns null for a path it does not own; the order below
// makes each path owned by exactly one handler (test/v1-dispatch.mjs).
// A /api/v1 path no handler owns is a typed 404 here, never the site's HTML.
// The public reads read no cookie, session or key. POST /api/v1/corrections
// writes, and it fails closed without a limiter or without the KV store the
// limiter needs. The signed-in customer routes for asset watchlists, subject
// alert rules and alert preferences (#226–#228, handleAccountRiskV1, declared
// in ACCOUNT_RISK_ROUTES, not V1_ROUTES) need a session, and answer only when
// ACCOUNT_RISK_API_ENABLED is "true"; otherwise
// their paths get this dispatcher's typed 404, as before they existed. The
// variable goes on once migration 0060 is applied (owner / session 03).
// Saved views (#233, handleSavedViews, SAVED_VIEW_ROUTES) work the same way,
// behind SAVED_VIEWS_API_ENABLED and migration 0064. So do look-through,
// concentration and scenarios (#230, #231, handlePortfolioRiskV1,
// PORTFOLIO_RISK_ROUTES), behind PORTFOLIO_RISK_API_ENABLED and migration 0066,
// and portfolios, members, imports and snapshots (#847, handlePortfolioV1,
// PORTFOLIO_ROUTES), behind PORTFOLIO_API_ENABLED and migrations 0056, 0059, 0069.
// The staff review queue (#235, handleReviewQueue, REVIEW_QUEUE_ROUTES) needs a
// session and a role, behind REVIEW_QUEUE_API_ENABLED and migration 0053.
// Reviewer incidents (#232, handleReviewIncidents, REVIEW_INCIDENT_ROUTES)
// likewise, behind REVIEW_INCIDENTS_ENABLED and migrations 0053 and 0073.
// Stored reports (#234, handleReportRecords, REPORT_RECORD_ROUTES) sit behind
// REPORT_RECORDS_ENABLED and migration 0072.
//
// Read limit (#166, "rate limiting uses the existing per-IP mechanism"):
// when the router passes opts.readRateLimit (the site's rateLimit() bound to
// a v1 read key), every GET/HEAD is counted per IP before dispatch. A refusal
// is the typed v1 error `rate_limited` (HTTP 429, Retry-After, no-store), not
// the site's legacy JSON. Reads fail open like every other read limit here:
// without the option, or when the limiter itself has no KV, nothing is
// refused. Router line for Session 03:
//
//   handleV1(request, env, { rateLimit: ..., readRateLimit: (r) => rateLimit(r, env, "/api/v1:read", 120, 60) })
// ----------------------------------------------------------------------------

import { handleV1Corrections } from './corrections.js';
import { handleV1Rankings } from './rankings.js';
import { handleV1Coverage } from './coverage.js';
import { handleV1Directory } from './assets.js';
import { handleV1History } from './history.js';
import { handleV1Models } from './models.js';
import { handleReportSections } from '../report-sections.js';
import { handleSnapshots } from '../snapshots.js';
import { handleV1Evidence } from './evidence.js';
import { handleV1Status, STATUS_ROUTES } from './status.js';
import { handleV1Compare } from './compare.js';
import { handleV1Ratings } from './ratings.js';
import { handleV1Timeline } from './timeline.js';
import { handleV1MethodologyChanges } from './methodology-changes.js';
import { handleAccountRiskV1, ACCOUNT_RISK_ROUTES } from '../account-risk-v1.js';
import { handleSavedViews, SAVED_VIEW_ROUTES } from '../saved-views.js';
import { handleReviewQueue, REVIEW_QUEUE_ROUTES } from '../review-queue.js';
import { handleReviewIncidents, REVIEW_INCIDENT_ROUTES } from '../review-incidents.js';
import { handlePortfolioRiskV1, PORTFOLIO_RISK_ROUTES } from '../portfolio-risk-v1.js';
import { handlePortfolioV1, PORTFOLIO_ROUTES } from '../portfolio-v1.js';
import { handleReportRecords, REPORT_RECORD_ROUTES } from '../report-records.js';
import { respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';
import { publicStatusEnabled } from '../../lib/public-status.js';

export const V1_ROUTES = Object.freeze([
  { method: 'POST', path: '/api/v1/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/assets/{id}/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/rankings/{cohort}', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/rankings/{cohort}/snapshots', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/assets/{id}/capitalization', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/assets/{id}/capitalization/history', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/assets/{id}/evidence', handler: 'handleV1Evidence' },
  { method: 'GET', path: '/api/v1/assets/{id}/peers', handler: 'handleV1Compare' },
  { method: 'GET', path: '/api/v1/compare', handler: 'handleV1Compare' },
  { method: 'GET', path: '/api/v1/ratings', handler: 'handleV1Ratings' },
  { method: 'GET', path: '/api/v1/assets/{id}/timeline', handler: 'handleV1Timeline' },
  { method: 'GET', path: '/api/v1/methodology/changes', handler: 'handleV1MethodologyChanges' },
  { method: 'GET', path: '/api/v1/coverage', handler: 'handleV1Coverage' },
  { method: 'GET', path: '/api/v1/assets', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/assets/{id}', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/resolve', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/excluded', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/entities/{id}', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/registry/changes', handler: 'handleV1Directory' },
  // Model registry reads (#176, #185). changelog is a literal path, not an {id}.
  { method: 'GET', path: '/api/v1/models', handler: 'handleV1Models' },
  { method: 'GET', path: '/api/v1/models/changelog', handler: 'handleV1Models' },
  { method: 'GET', path: '/api/v1/models/{id}', handler: 'handleV1Models' },
  { method: 'GET', path: '/api/v1/models/{id}/transitions', handler: 'handleV1Models' },
  // Model history, coverage history and revisions (#252).
  { method: 'GET', path: '/api/v1/models/history', handler: 'handleV1History' },
  { method: 'GET', path: '/api/v1/coverage/history', handler: 'handleV1History' },
  { method: 'GET', path: '/api/v1/revisions', handler: 'handleV1History' },
  // Snapshot reads (#179, owner decision 2026-12-16). They keep the
  // handler's own body shape, not the read envelope; that ruling is S03's.
  { method: 'GET', path: '/api/v1/snapshots/latest', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}/reconstruct', handler: 'handleSnapshots' },
]);
// V1_ROUTES is the public read registry: the API client and the contract index
// treat every entry as public and served. The signed-in routes (#226–#228) are
// declared in ACCOUNT_RISK_ROUTES instead and dispatched below, behind
// ACCOUNT_RISK_API_ENABLED. Saved views (#233) are in SAVED_VIEW_ROUTES, behind
// SAVED_VIEWS_API_ENABLED. Portfolio risk (#230, #231) is in
// PORTFOLIO_RISK_ROUTES, behind PORTFOLIO_RISK_API_ENABLED. Portfolios (#847)
// are in PORTFOLIO_ROUTES, behind PORTFOLIO_API_ENABLED.
// Stored reports (#234) are in REPORT_RECORD_ROUTES, behind REPORT_RECORDS_ENABLED.
// The public status read (#820) is in STATUS_ROUTES, behind PUBLIC_STATUS_ENABLED.
export { ACCOUNT_RISK_ROUTES, SAVED_VIEW_ROUTES, PORTFOLIO_RISK_ROUTES, PORTFOLIO_ROUTES, REPORT_RECORD_ROUTES, STATUS_ROUTES, REVIEW_QUEUE_ROUTES, REVIEW_INCIDENT_ROUTES };

const ORDER = [
  ['handleV1Corrections', handleV1Corrections],
  ['handleV1Rankings', handleV1Rankings],
  ['handleV1Coverage', handleV1Coverage],
  ['handleV1Evidence', handleV1Evidence],
  ['handleV1Compare', handleV1Compare],
  ['handleV1Ratings', handleV1Ratings],
  ['handleV1Timeline', handleV1Timeline],
  ['handleV1MethodologyChanges', handleV1MethodologyChanges],
  ['handleV1Directory', handleV1Directory],
  ['handleV1History', handleV1History],   // before handleV1Models: "history" is not a model id
  ['handleV1Models', handleV1Models],
  ['handleSnapshots', handleSnapshots],
  // Treasury and performance report sections (#783, #784). Off unless the variable is exactly "true".
  ['handleReportSections', (request, env, opts) => (env?.REPORT_SECTIONS_ENABLED === 'true' ? handleReportSections(request, env, opts) : null)],
  // Off unless the variable is exactly "true": null falls through to the typed 404.
  ['handleAccountRiskV1', (request, env, opts) => (env?.ACCOUNT_RISK_API_ENABLED === 'true' ? handleAccountRiskV1(request, env, opts) : null)],
  ['handleV1Status', (request, env, opts) => (publicStatusEnabled(env) ? handleV1Status(request, env, opts) : null)],
  ['handleSavedViews', (request, env, opts) => (env?.SAVED_VIEWS_API_ENABLED === 'true' ? handleSavedViews(request, env, opts) : null)],
  ['handleReviewIncidents', (request, env, opts) => (env?.REVIEW_INCIDENTS_ENABLED === 'true' ? handleReviewIncidents(request, env, opts) : null)],
  ['handleReviewQueue', (request, env, opts) => (env?.REVIEW_QUEUE_API_ENABLED === 'true' ? handleReviewQueue(request, env, opts) : null)],
  ['handlePortfolioRiskV1', (request, env, opts) => (env?.PORTFOLIO_RISK_API_ENABLED === 'true' ? handlePortfolioRiskV1(request, env, opts) : null)],
  ['handlePortfolioV1', (request, env, opts) => (env?.PORTFOLIO_API_ENABLED === 'true' ? handlePortfolioV1(request, env, opts) : null)],
  ['handleReportRecords', (request, env, opts) => (env?.REPORT_RECORDS_ENABLED === 'true' ? handleReportRecords(request, env, opts) : null)],
];

// The typed v1 refusal for a read over its limit. Never cached: the next
// request after the window must reach the dispatcher.
function rateLimited(url, refused, opts) {
  const now = (opts.now || Date.now)();
  const body = errorBody('rate_limited', 'too many requests from this address; retry after the window', { now, self: url.pathname + url.search });
  const retry = refused.headers && refused.headers.get('retry-after');
  return new Response(JSON.stringify(body), {
    status: ERROR_CODES.rate_limited,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      ...(retry && /^\d+$/.test(retry) ? { 'retry-after': retry } : {}) },
  });
}

export async function handleV1(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/v1' && !url.pathname.startsWith('/api/v1/')) return null;
  const notFound = (message) => respond(errorBody('not_found', message, {
    now: (opts.now || Date.now)(), self: url.pathname + url.search,
  }), { httpStatus: ERROR_CODES.not_found });
  if (env?.V1_API_ENABLED === 'false') return notFound('the /api/v1 API is disabled');
  // The site's rateLimit() fails open without KV; submissions must not, so
  // without DEFI_CACHE no limiter is passed and corrections answers 503.
  const limiter = typeof opts.rateLimit === 'function' && env?.DEFI_CACHE ? opts.rateLimit : undefined;
  if ((request.method === 'GET' || request.method === 'HEAD') && typeof opts.readRateLimit === 'function') {
    let refused = null;
    try { refused = await opts.readRateLimit(request); } catch { refused = null; }   // fail open
    if (refused && refused.status === 429) return rateLimited(url, refused, opts);
  }
  for (const [name, h] of ORDER) {
    const res = await h(request, env, { ...opts, rateLimit: limiter });
    if (res) {
      if (opts.onRoute) opts.onRoute(name);
      return res;
    }
  }
  return notFound('no such /api/v1 route');
}
