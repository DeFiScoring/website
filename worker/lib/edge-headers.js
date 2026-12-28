// Edge response headers shared by the API Worker (worker/index.js) and the
// Cloudflare Pages router (functions-src/pages-router.js). One definition, so
// the security headers, the asset-caching policy and the canonical-host
// redirect cannot drift between the two while both serve parts of
// defiscoring.com.

// ---------------------------------------------------------------------------
// Canonical host. The apex is the one origin: sign-in, cookies and badge URLs
// all live there. A request on the www host is answered with a permanent
// redirect to the same path and query on the apex, for every method, by
// whichever of the two receives it. Any other host (a pages.dev preview, a
// workers.dev host, localhost) is left alone: null.
// ---------------------------------------------------------------------------
export const CANONICAL_HOST = "defiscoring.com";
export const WWW_HOST = "www.defiscoring.com";

export function canonicalRedirect(request) {
  const url = new URL(request.url);
  if (url.hostname !== WWW_HOST) return null;
  url.hostname = CANONICAL_HOST;
  return Response.redirect(url.toString(), 301);
}

// ---------------------------------------------------------------------------
// Security headers applied to every response (HTML and API).
//
// CSP allows Google Fonts and the upstream APIs called from the browser. It
// still names jsdelivr and unpkg, which no page loads from any more: the
// libraries are in assets/vendor/ (#1731). Removing the two is a policy change
// with its own approval, and so is `'unsafe-inline'` for scripts: only the
// design prototypes under /prototype/ still have one. STRICT_CSP is the policy
// without all three.
// ---------------------------------------------------------------------------
// connect-src must list every origin the dashboard JS can fetch directly:
//   - the worker itself (API)
//   - Etherscan v2 + DeFiLlama + Snapshot (some calls go direct from browser)
//   - CoinGecko (assets/js/defi-onchain.js, assets/js/market-strip.js)
//   - Public RPC endpoints used as fallbacks (assets/js/defi-onchain.js)
//   - LiveReload websocket (dev only) — covered by 'self' on localhost
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' " +
    "https://api.etherscan.io " +
    "https://api.llama.fi " +
    "https://hub.snapshot.org " +
    "https://api.coingecko.com " +
    "https://ethereum-rpc.publicnode.com " +
    "https://eth.llamarpc.com " +
    "https://arb1.arbitrum.io " +
    "https://polygon-rpc.com " +
    "wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

/**
 * The stricter policy the pages already work under (#1731): scripts from this
 * site only, none inline, no bare WebSocket scheme. NOT SENT. The browser check
 * test/vendor-scripts-browser.cjs runs the pages under it. Sending it as
 * report-only waits for a decision on where the reports go.
 */
export const STRICT_CSP = CSP
  .replace(/script-src [^;]*/, "script-src 'self'")
  .replace(" wss:", "");

export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy":
    "geolocation=(), microphone=(), camera=(), payment=(), usb=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-site",
  "Content-Security-Policy": CSP,
};

export function applySecurityHeaders(response) {
  // Workers Response headers are immutable on the original; clone if needed.
  const h = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!h.has(k)) h.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}

/* Cache-Control for the static site.
 *
 * The ASSETS binding sets no Cache-Control of its own, so every asset was
 * revalidated (or refetched) on each navigation -- which is what put the LCP
 * P90 at ~9.9s for repeat visitors on a slow connection.
 *
 * Two classes, and the distinction is load-bearing:
 *
 *   - A URL carrying ?v=<build-stamp> is content-addressed by that stamp:
 *     `site.time` changes on every Jekyll build, so a new deploy produces a
 *     NEW url. The old one can therefore never go stale, and is safe to pin
 *     for a year as immutable.
 *   - An unversioned /assets/ URL is the same URL across deploys, so it gets
 *     a short TTL plus stale-while-revalidate: fast on repeat views, and at
 *     most 10 minutes behind a deploy.
 *
 * HTML is deliberately excluded from both. It carries the asset URLs, so
 * caching the document is what would actually pin a user to an old build.
 */
// `override`: replace a Cache-Control the asset server already set. The
// Worker's ASSETS binding sets none, so it never needs this; Cloudflare Pages
// sets its own on every static response, which would otherwise make this
// policy silently never apply on the Pages origin.
export function withAssetCaching(response, url, { override = false } = {}) {
  if (response.status !== 200) return response;
  const h = new Headers(response.headers);
  if (h.has("Cache-Control") && !override) return response;

  const type = h.get("Content-Type") || "";
  if (type.includes("text/html")) {
    h.set("Cache-Control", "public, max-age=0, must-revalidate");
  } else if (url.pathname.startsWith("/assets/")) {
    h.set(
      "Cache-Control",
      url.searchParams.has("v")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=600, stale-while-revalidate=86400"
    );
  } else {
    return response;
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}
