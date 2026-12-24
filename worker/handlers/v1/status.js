// worker/handlers/v1/status.js — GET /api/v1/status (#820).
// Contract: docs/data-contracts/public-status.md. Off unless
// PUBLIC_STATUS_ENABLED is exactly "true" (the dispatcher checks it).

import { envelope, respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';
import { publicHealth, holdFrom, STATUS_COMPONENTS } from '../../lib/public-status.js';

export const STATUS_ROUTES = Object.freeze([{ method: 'GET', path: '/api/v1/status' }]);

export async function handleV1Status(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/v1/status') return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return respond(errorBody('method_not_allowed', 'read-only API', { now, self }), { httpStatus: ERROR_CODES.method_not_allowed });
  }
  const health = await publicHealth(env, { now });
  const hold = holdFrom(health);
  const components = STATUS_COMPONENTS.map((component) => ({ component, ...(health[component] || { state: 'unknown', last_verified_at: null, checked_at: null, max_age_s: null }) }));
  const known = components.filter((c) => c.state !== 'unknown').length;
  const body = envelope({
    data: { components, current_scores_held: hold !== null, held_since_verified_at: hold ? hold.last_verified_at : null },
    status: known === components.length ? 'populated' : known ? 'partial' : 'none-yet',
    asOf: now, knownAt: now, now, self, methodologyUrl: '/trust/',
  });
  // It describes this moment, so no cache may replay it.
  return respond(body, { request, noStore: true });
}
