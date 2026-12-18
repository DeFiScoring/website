// worker/handlers/ratings-v2.js
// ----------------------------------------------------------------------------
// /api/v2 ratings, evidence and stress (#797). Contract:
// docs/data-contracts/ratings-v2.md; OpenAPI:
// docs/data-contracts/schemas/ratings-v2.openapi.json.
//
// NOT routed yet: the worker/index.js line is requested from session 03 on
// #200:
//   if (/^\/api\/v2\/(ratings|evidence|stress)(\/|$)/.test(url.pathname))
//     return handleRatingsV2(request, env, { tenant: <API-key tenant resolver>, store: <publication store> });
//
//   GET  /api/v2/ratings/{kind}/{subject}[?as_of=<UTC>]
//   GET  /api/v2/evidence/{id}
//   POST /api/v2/stress
//
// Off unless env.RATINGS_V2_ENABLED === "true" (404 feature_disabled), so
// nothing is reachable in production. Every answer is no-store. The legacy
// routes are not touched: this handler returns null for any other path.
// ----------------------------------------------------------------------------

import { getRating, getEvidence, postStress, ERRORS, BRANCH_ERRORS, RATINGS_V2_SCHEMA } from "../lib/ratings-v2.js";

export const V2_RATINGS_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v2/ratings/{kind}/{subject}" },
  { method: "GET", path: "/api/v2/evidence/{id}" },
  { method: "POST", path: "/api/v2/stress" },
]);

const HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-api-version": RATINGS_V2_SCHEMA };
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });

function errorResponse(r) {
  const extra = r.retry_after_s ? { "retry-after": String(r.retry_after_s) } : {};
  return json({ schema: RATINGS_V2_SCHEMA, error: r.error, detail: r.detail ?? null }, r.status || BRANCH_ERRORS[r.error] || ERRORS[r.error] || 500, extra);
}

const OWNED = /^\/api\/v2\/(ratings|evidence|stress)(\/|$)/;

/**
 * deps: { tenant(request, env) → tenant | null, store, now() → ms }
 * tenant = { tenant_id, kinds: [...], books: [...], quota: { take() → { ok, retry_after_s } } }
 */
export async function handleRatingsV2(request, env, deps = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (!OWNED.test(path + "/")) return null;
  if (env?.RATINGS_V2_ENABLED !== "true") return errorResponse({ error: "feature_disabled", status: 404 });
  if (!deps.store) return errorResponse({ error: "store_unavailable", status: 503, retry_after_s: 60 });
  const nowMs = (deps.now || Date.now)();
  let tenant = null;
  try { tenant = deps.tenant ? await deps.tenant(request, env) : null; } catch { tenant = null; }
  const parts = path.split("/").slice(3); // after /api/v2
  let r;
  try {
    if (parts[0] === "ratings" && parts.length === 3 && request.method === "GET")
      r = await getRating({ tenant, store: deps.store, kind: parts[1], subjectId: parts[2], asOf: url.searchParams.get("as_of"), nowMs });
    else if (parts[0] === "evidence" && parts.length === 2 && request.method === "GET")
      r = await getEvidence({ tenant, store: deps.store, id: parts[1] });
    else if (parts[0] === "stress" && parts.length === 1 && request.method === "POST")
      r = await postStress({ tenant, store: deps.store, rawBody: await request.text(), nowMs });
    else if (["ratings", "evidence", "stress"].includes(parts[0]) && parts.length === (parts[0] === "ratings" ? 3 : parts[0] === "evidence" ? 2 : 1))
      return json({ schema: RATINGS_V2_SCHEMA, error: "method_not_allowed", detail: null }, 405, { allow: parts[0] === "stress" ? "POST" : "GET" });
    else return errorResponse({ error: "not_found", status: 404, detail: "route" });
  } catch {
    return errorResponse({ error: "store_unavailable", status: 503, retry_after_s: 60 });
  }
  return r.ok ? json(r.body) : errorResponse(r);
}
