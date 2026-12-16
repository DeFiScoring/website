/**
 * Route guards applied by the Worker entry (#80). Kept out of worker/index.js
 * (size ratchet, #532).
 *
 * methodGuard: /health and the Worker-owned prefixes /onchain/, /badge/,
 * /card/ and /share/ (and /profile/ with a slash) answer GET and HEAD only.
 * Any other method is a JSON 405, never the site HTML from the assets
 * fallback (#80 items 3, 10, 11-14). Legacy POST /profile (no slash) and
 * POST / are routed before this and are not affected.
 *
 * privateCache: an answer to a credentialed request (session cookie or
 * Authorization), or one that sets a cookie, never reaches a shared cache
 * (#80 item 25). Unmarked → `private, no-store`; `public` → `private` with the
 * same lifetime (s-maxage dropped), so a browser may still reuse it.
 * Credentialed answers also vary on Cookie. Anonymous answers are untouched.
 */
const GET_ONLY_PREFIXES = ['/onchain/', '/badge/', '/card/', '/share/'];

export function methodGuard(request, url) {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  const p = url.pathname;
  if (p !== '/health' && p !== '/profile/' && !GET_ONLY_PREFIXES.some((x) => p.startsWith(x))) return null;
  return new Response(JSON.stringify({ success: false, error: 'method_not_allowed' }), {
    status: 405,
    headers: { 'Content-Type': 'application/json', Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
  });
}

export function privateCache(headers, request) {
  const credentialed = request.headers.has('Cookie') || request.headers.has('Authorization');
  if (!credentialed && !headers.has('Set-Cookie')) return headers;
  const cc = headers.get('Cache-Control');
  if (!cc) headers.set('Cache-Control', 'private, no-store');
  else if (/\bpublic\b/i.test(cc)) headers.set('Cache-Control', cc.replace(/\bpublic\b/i, 'private').replace(/,?\s*s-maxage=\d+/i, ''));
  if (credentialed) {
    const vary = headers.get('Vary');
    if (!vary || !/\b(cookie|\*)\b/i.test(vary)) headers.set('Vary', vary ? vary + ', Cookie' : 'Cookie');
  }
  return headers;
}
