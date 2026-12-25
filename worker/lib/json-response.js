export const BASE_CORS = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};
// Legacy export kept for the few code paths that don't have request/env yet.
// All new handlers should go through corsHeadersFor(request, env).
export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  ...BASE_CORS,
};

// ---------------------------------------------------------------------------
// Phase 4 — short, machine-readable disclaimer attached to every scoring
// response (full text lives at /disclaimer/). `json()` below stamps it
// onto the body so the dashboard does not have to re-fetch it.
// ---------------------------------------------------------------------------
export const DISCLAIMER_TEXT =
  "Not financial advice. DeFi Scoring outputs are research opinions, " +
  "not audits and not investment guidance. See https://defiscoring.com/disclaimer/.";

export function json(data, status = 200) {
  // Phase 4: stamp the disclaimer onto every successful scoring-shaped
  // response. We detect by field name rather than by route so admin tools
  // that call internal helpers also pick it up. Errors and non-scoring
  // success payloads (watchlist confirmations, consent acks, etc.) are
  // left alone so the field doesn't appear in places it would only confuse.
  let body = data;
  if (
    data && typeof data === "object" && !Array.isArray(data) && data.success === true && (
      "score" in data || "scores" in data || "profile" in data || "audit" in data ||
      "breakdown" in data || "riskProfile" in data || "history" in data
    )
  ) {
    body = { ...data, disclaimer: DISCLAIMER_TEXT };
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}
