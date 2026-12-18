// worker/lib/pro/instant.js
// ----------------------------------------------------------------------------
// Expiry boundaries for recipient grants and mandates. A boundary is compared
// as an instant, never as text: "2026-12-20T00:00:00Z" and the clock's
// "2026-12-20T00:00:00.500Z" sort the wrong way as strings, which kept access
// open for up to a second after it should have closed.
//
//   instant(x)          canonical ISO-8601 UTC with milliseconds, or null if not a time
//   stillValid(exp, now) true only while now is strictly before exp; anything unreadable is expired
// ----------------------------------------------------------------------------

export function instant(x) {
  if (x == null || x === "") return null;
  const t = typeof x === "number" ? x : Date.parse(String(x));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function stillValid(expiresAt, now) {
  const e = Date.parse(expiresAt), n = Date.parse(now);
  return Number.isFinite(e) && Number.isFinite(n) && n < e;
}
