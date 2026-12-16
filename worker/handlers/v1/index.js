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
// Reads are public: no cookie, session or key is read. Only
// POST /api/v1/corrections writes, and it fails closed without a limiter
// or without the KV store the limiter needs.
// ----------------------------------------------------------------------------

import { handleV1Corrections } from './corrections.js';
import { handleV1Rankings } from './rankings.js';
import { handleV1Coverage } from './coverage.js';
import { handleV1Directory } from './assets.js';
import { handleSnapshots } from '../snapshots.js';
import { respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';

export const V1_ROUTES = Object.freeze([
  { method: 'POST', path: '/api/v1/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/assets/{id}/corrections', handler: 'handleV1Corrections' },
  { method: 'GET', path: '/api/v1/rankings/{cohort}', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/rankings/{cohort}/snapshots', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/assets/{id}/capitalization', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/assets/{id}/capitalization/history', handler: 'handleV1Rankings' },
  { method: 'GET', path: '/api/v1/coverage', handler: 'handleV1Coverage' },
  { method: 'GET', path: '/api/v1/assets', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/assets/{id}', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/resolve', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/excluded', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/entities/{id}', handler: 'handleV1Directory' },
  { method: 'GET', path: '/api/v1/registry/changes', handler: 'handleV1Directory' },
  // Snapshot reads (#179, owner decision 2026-12-16). They keep the
  // handler's own body shape, not the read envelope; that ruling is S03's.
  { method: 'GET', path: '/api/v1/snapshots/latest', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}', handler: 'handleSnapshots' },
  { method: 'GET', path: '/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}/reconstruct', handler: 'handleSnapshots' },
]);

const ORDER = [
  ['handleV1Corrections', handleV1Corrections],
  ['handleV1Rankings', handleV1Rankings],
  ['handleV1Coverage', handleV1Coverage],
  ['handleV1Directory', handleV1Directory],
  ['handleSnapshots', handleSnapshots],
];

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
  for (const [name, h] of ORDER) {
    const res = await h(request, env, { ...opts, rateLimit: limiter });
    if (res) {
      if (opts.onRoute) opts.onRoute(name);
      return res;
    }
  }
  return notFound('no such /api/v1 route');
}
