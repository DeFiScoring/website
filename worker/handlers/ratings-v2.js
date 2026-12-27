// worker/handlers/ratings-v2.js — /v2 ratings, evidence and stress over HTTP (#797, #798).
// ----------------------------------------------------------------------------
// Off unless RATINGS_V2_ENABLED is "true". While it is off the path does not
// exist: the handler returns null and the Worker answers as before.
//
// Sandbox only. It serves the invented publication of v2-sandbox.js and says
// so in X-Environment. Real ratings need a stored publication, scoped keys and
// recorded data rights, which wait for the migration hold.
//
// Keys and counting are the ones customers already have (lib/api-keys.js):
//   - a revoked key, a suspended or deleted account → 401
//   - a plan without API access → 403 missing_scope
//   - calls count per customer, in D1, apart from their live API calls, up to
//     the plan's daily limit; a counter that cannot be read → 503, not served
// ----------------------------------------------------------------------------

import { authenticateApiKey, QUOTA_KEY } from '../lib/api-keys.js';
import { consumeQuota, tierLimit } from '../lib/tiers.js';
import { routeV2, SCOPES, toResponse } from '../lib/ratings-v2.js';
import { SANDBOX_BOOK, sandboxStore } from '../lib/v2-sandbox.js';

export const SANDBOX_COUNT = 'bulk_api.sandbox.day';
export const ratingsV2Enabled = (env) => env.RATINGS_V2_ENABLED === 'true';

const refuse = (http, code, extra = {}) => toResponse({ ok: false, http, code, ...extra });
const unavailable = () => refuse(503, 'quota_unavailable', { retry_after_s: 30 });

async function answer(request, env, now) {
  let key;
  try { key = await authenticateApiKey(request, env); } catch { return unavailable(); }
  if (key?.error && key.status !== 401) return unavailable();
  if (!key || key.error) return refuse(401, 'unauthenticated');

  const scopes = tierLimit(key.tier, QUOTA_KEY) > 0 ? [...SCOPES] : [];
  // The resolver asks for the count only after every permission check. It is not
  // async, so its answer waits here until the call is really counted.
  let counted = false;
  const res = await routeV2(request, { store: sandboxStore({ tenant: key.user_id, now }), ctxFor: () => ({
    auth: { tenant: key.user_id, key_id: key.key_id, env: 'sandbox', scopes, books: [SANDBOX_BOOK] }, now,
    quota: { consume() { counted = true; return { ok: true }; } },
  }) });
  if (!counted) return res;

  let used;
  try { used = await consumeQuota(env, key.user_id, key.tier, QUOTA_KEY, 1, { countAs: SANDBOX_COUNT }); } catch { return unavailable(); }
  if (!used.ok) return refuse(429, 'quota_exhausted', { retry_after_s: Math.max(1, Math.ceil((used.retry_at - Date.now()) / 1000)) });
  // The key list shows when a key was last used. Losing this write loses no count.
  try { await env.HEALTH_DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now, key.key_id).run(); } catch { /* best effort */ }
  res.headers.set('x-quota-remaining', String(used.limit - used.used));
  return res;
}

/** A Response, or null while the interface is off. */
export async function handleRatingsV2(request, env, { now = Date.now() } = {}) {
  if (!ratingsV2Enabled(env)) return null;
  const res = await answer(request, env, now);
  res.headers.set('x-environment', 'sandbox');
  return res;
}
