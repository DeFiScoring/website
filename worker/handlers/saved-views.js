/**
 * worker/handlers/saved-views.js — signed-in routes for saved views (#233).
 *
 *   GET    /api/v1/views?kind=          the caller's views and quota
 *   POST   /api/v1/views                { kind, name, params, params_schema_version?, pin_mode?, as_of? }
 *   PATCH  /api/v1/views/{id}           { name?, is_default?, opened? }
 *   DELETE /api/v1/views/{id}
 *   GET    /api/v1/views/{id}/changes   rows changed since the view was last opened
 *
 * Dispatched by handleV1 only when SAVED_VIEWS_API_ENABLED is "true".
 * Returns null for any other path. Every route needs a session, checked
 * before any view is read. Contract: docs/data-contracts/saved-views.md.
 */

import { requireSession } from "../lib/auth.js";
import { getSubscription, TIERS } from "../lib/tiers.js";
import { D1SavedViews, QUOTA_KEY, schemaOf } from "../lib/saved-views-d1.js";

export const SAVED_VIEW_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/views", issue: 233 },
  { method: "POST", path: "/api/v1/views", issue: 233 },
  { method: "PATCH", path: "/api/v1/views/{id}", issue: 233 },
  { method: "DELETE", path: "/api/v1/views/{id}", issue: 233 },
  { method: "GET", path: "/api/v1/views/{id}/changes", issue: 233 },
]);

const MAX_BODY = 16 * 1024;

function json(data, status = 200, extra = {}) {
  return new Response(data == null ? null : JSON.stringify(data), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const methodNotAllowed = (allow) => json({ error: "method_not_allowed" }, 405, { allow });

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return { error: json({ error: "payload_too_large" }, 413) };
  try { return { body: JSON.parse(text) }; } catch { return { error: json({ error: "invalid_json" }, 400) }; }
}

/** The owner has set no value yet (#223). Undefined means "not configured", never 0 or unlimited. */
function viewLimit(tier) {
  const v = (TIERS[tier] || TIERS.free)?.limits?.[QUOTA_KEY];
  return Number.isInteger(v) ? v : undefined;
}

/** opts (tests): { now, savedViewLimit }. */
export async function handleSavedViews(request, env, opts = {}) {
  const url = new URL(request.url);
  const m = /^\/api\/v1\/views(?:\/([^/]+)(\/changes)?)?\/?$/.exec(url.pathname);
  if (!m) return null;
  const [, id, changes] = m, method = request.method;
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const user = auth.user.id;
  const store = new D1SavedViews(env.HEALTH_DB, { clock: opts.now || Date.now });
  const send = (r, status = 200) => json(r, r.ok ? status : r.http);
  const limit = async () => opts.savedViewLimit ?? viewLimit((await getSubscription(env, user)).tier);

  if (id !== undefined && !/^vw_[0-9a-z]{26}$/.test(id)) return json({ error: "not_found" }, 404);
  if (changes) return method === "GET" ? send(await store.changes(user, id)) : methodNotAllowed("GET");
  if (id) {
    if (method === "DELETE") { const r = await store.remove(user, id); return r.ok ? json(null, 204) : send(r); }
    if (method !== "PATCH") return methodNotAllowed("PATCH, DELETE");
    const b = await readBody(request);
    return b.error || send(await store.update(user, id, b.body));
  }
  if (method === "GET") {
    const kind = url.searchParams.get("kind");
    if (kind !== null && !schemaOf(kind)) return json({ error: "invalid_request", field: "kind" }, 400);
    return json({ ok: true, views: await store.list(user, kind), quota: await store.quota(user, await limit()) });
  }
  if (method !== "POST") return methodNotAllowed("GET, POST");
  const b = await readBody(request);
  return b.error || send(await store.create(user, b.body, await limit()), 201);
}
