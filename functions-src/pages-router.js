// Cloudflare Pages router for defiscoring.com — bundled to dist/_worker.js.
//
// Pages serves the static site; the existing API Worker (`defiscoring`) keeps
// everything dynamic: scoring, SIWE, signed Stripe webhooks, API keys,
// D1/KV/AI, alerts, retention and the crons. This file decides which of the
// two answers a request, and forwards to the API through a service binding
// named API — same origin, so cookies, Origin/CSRF checks and the webhook's
// raw body reach the Worker untouched.
//
// The split mirrors worker/index.js exactly, and test/pages-router.mjs pins
// that by running every case through the REAL worker and comparing. Where it
// deliberately differs, the difference is listed in DEVIATIONS below and that
// test asserts each one goes the documented way.
//
// Isolation: a Pages *preview* deployment has no API binding unless one is
// configured for the preview environment. Dynamic routes then answer 503
// `api_not_bound` instead of reaching production — a preview can never write
// production data, send a real alert or call Stripe by accident.
//
// Canonical host: a request on the www host is answered here with a 301 to
// the same path and query on the apex, before any routing, bound or not. The
// API Worker does the same with the same helper, so whichever of the two
// receives www gives one identical redirect and never a second copy of the
// site. A pages.dev host is never redirected.
import { applySecurityHeaders, withAssetCaching, canonicalRedirect } from "../worker/lib/edge-headers.js";

// GET/HEAD prefixes the API Worker owns (worker/index.js routes each with
// `pathname.startsWith`).
const API_PREFIXES = ["/api/", "/onchain/", "/badge/", "/card/", "/share/"];
// GET/HEAD exact paths the API Worker owns.
const API_EXACT = new Set(["/health"]);
// Static pages that sit at the root of an API prefix.
//   /api/    the API documentation page
//   /badge/  the "Embed your DeFi Score" page — see DEVIATIONS
const STATIC_EXACT = new Set(["/api/", "/badge/"]);
// Read-only dynamic resources where HEAD is answered as a body-less GET.
const HEAD_AS_GET = ["/badge/", "/card/", "/share/"];

export const DEVIATIONS = {
  "GET /badge/":
    "Production returns a 400 SVG here: the badge handler claims every path under /badge/, " +
    "so the static embed page has been unreachable at its own URL. Pages serves the page.",
  "GET <unknown path>":
    "Production serves the home page with 200 for any unknown path (single-page-application " +
    "not_found_handling). Pages serves 404.html with a real 404 status.",
  "HEAD on a read-only dynamic resource":
    "Production routes only GET for /badge/*, /card/* and /share/*, so HEAD falls through " +
    "to the HTML fallback (why the old deploy smoke test could never pass). Pages answers HEAD " +
    "with the GET response's status and headers and an empty body.",
};

// Routed differently but answered identically today: an unknown /api/ path
// goes to the API Worker on Pages (to the static fallback in production), and
// the API Worker still has that same static fallback, so both serve the home
// page. Once the API Worker's assets binding is removed (#81) it becomes the
// API's 404 — which is the intended answer for the API namespace.
//
// HEAD on a JSON GET endpoint (HEAD /api/auth/methods, …) is the same kind of
// case: it goes to the API Worker on Pages and to the Worker in production,
// the Worker routes only GET there, and so both answer with its static
// fallback (the home page's headers, 200 text/html, no body). Identical today
// (test/pages-router.mjs); once that fallback is removed (#81) it becomes the
// API's 404. HEAD_AS_GET is deliberately limited to the read-only resources
// that need it for embeds and smoke checks.
//
// What a Pages deployment can run: the default export has fetch and nothing
// else (no scheduled, queue or email handler), so a preview can never run the
// Worker's crons, consume its queues or send its alerts. test/pages-router.mjs
// pins that.

export function routeFor(method, pathname) {
  // Every other method goes to the API: it answers CORS preflight (OPTIONS)
  // on every path and applies its CSRF guard to every mutating request before
  // routing, and it owns legacy POST / and POST /profile.
  if (method !== "GET" && method !== "HEAD") return "api";
  if (STATIC_EXACT.has(pathname)) return "static";
  if (API_EXACT.has(pathname)) return "api";
  if (API_PREFIXES.some((p) => pathname.startsWith(p))) return "api";
  return "static";
}

const notBound = () =>
  new Response(JSON.stringify({
    success: false,
    error: "api_not_bound",
    detail: "This deployment has no API service binding. Preview deployments are isolated from " +
      "production by design; dynamic routes are unavailable here.",
  }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function toApi(request, env, pathname) {
  if (!env.API) return applySecurityHeaders(notBound());
  if (request.method === "HEAD" && HEAD_AS_GET.some((p) => pathname === p || pathname.startsWith(p))) {
    const res = await env.API.fetch(new Request(request, { method: "GET" }));
    return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  // The API Worker applies its own security and CORS headers.
  return env.API.fetch(request);
}

export default {
  async fetch(request, env) {
    const canonical = canonicalRedirect(request);
    if (canonical) return applySecurityHeaders(canonical);
    const url = new URL(request.url);
    if (routeFor(request.method, url.pathname) === "api") return toApi(request, env, url.pathname);
    const res = await env.ASSETS.fetch(request);
    return applySecurityHeaders(withAssetCaching(res, url, { override: true }));
  },
};
