/* DeFiScoring – Quota observability
 *
 *   GET /api/quota
 *
 * Returns a flat snapshot of every quota key in the active tier alongside
 * the user's current consumption + window reset time. A count the server
 * could not confirm is `status: "unknown"` with `used` and `remaining` null,
 * never 0 (#463); `complete` is false when any key is unknown. The dashboard
 * topbar widget polls this on load (and after any quota-consuming action)
 * to render a "AI explain: 12/20 today" bar.
 *
 * Why a dedicated endpoint instead of X-Quota-* headers on every JSON
 * response: there are ~30 handlers in worker/index.js and only a handful
 * actually consume quota. Sprinkling header logic into every handler
 * (and remembering to do it for new ones) is far more error-prone than
 * a single read endpoint that the UI calls explicitly. The dashboard
 * widget only needs a snapshot, not per-request deltas.
 */

import { requireSession } from "../lib/auth.js";
import { getSubscription, TIERS } from "../lib/tiers.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Quota keys that map onto a tier_quotas row (rolling-window counters).
// Capacity-style limits like "wallets.linked" / "watchlist.size" are
// *current cardinality* limits, not rate-windowed — we surface those
// separately via a live SELECT COUNT.
const ROLLING_KEYS = new Set([
  "ai.explain.day",
  "simulator.runs.day",
  "bulk_api.requests.day",
]);

const CARDINALITY_KEYS = new Set([
  "wallets.linked",
  "alerts.rules",
  "alerts.channels",
  "watchlist.size",
  "asset_watchlist.size",
  "saved_views.count",
]);

// Keys whose feature is off by default. Until its switch is "true" the key is
// left out: its table may not exist yet, and a failed count would mark the
// whole answer incomplete for a feature nobody can use.
const FEATURE_SWITCH = {
  "asset_watchlist.size": "ACCOUNT_RISK_API_ENABLED",
  "saved_views.count":    "SAVED_VIEWS_API_ENABLED",
};

// Live COUNT(*) per capacity key. One query per key, scoped to the user.
// Each counts what the write path counts before it refuses (alerts.js counts
// every row of the user's; neither alerts table has a deleted_at column, so
// the previous `deleted_at IS NULL` filter failed on every call and, caught,
// showed 0 used next to a refusal at the limit, #463).
const CARDINALITY_SQL = {
  "wallets.linked":  "SELECT COUNT(*) AS n FROM wallet_connections WHERE user_id = ?",
  "alerts.rules":    "SELECT COUNT(*) AS n FROM alert_rules WHERE user_id = ?",
  "alerts.channels": "SELECT COUNT(*) AS n FROM alert_channels WHERE user_id = ?",
  "watchlist.size":  "SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?",
  "asset_watchlist.size": "SELECT COUNT(*) AS n FROM asset_watchlist_items i JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ?",
  "saved_views.count":    "SELECT COUNT(*) AS n FROM saved_views WHERE user_id = ?",
};

const isCount = (n) => Number.isInteger(n) && n >= 0;

// An allowance the server could not confirm (#463). `used` and `remaining`
// are null, never 0: a client must not read a failed count as "none used".
const unknownEntry = (kind, limit, reason) => ({ kind, used: null, limit, remaining: null, reset_at: null, status: "unknown", reason });
const knownEntry = (kind, limit, used, reset_at = null) => ({ kind, used, limit, remaining: Math.max(0, limit - used), reset_at, status: "known" });

/**
 * { used } when the count was observed (0 included), or { unknown: reason }
 * when it failed, came back malformed, or the key has no count.
 */
async function cardinalityFor(env, userId, key) {
  const sql = CARDINALITY_SQL[key];
  if (!sql) return { unknown: "unsupported_key" };
  if (!env.HEALTH_DB) return { unknown: "store_unavailable" };
  let r;
  try {
    r = await env.HEALTH_DB.prepare(sql).bind(userId).first();
  } catch {
    return { unknown: "count_failed" };
  }
  return r && isCount(r.n) ? { used: r.n } : { unknown: "count_malformed" };
}

/**
 * Rolling-window rows for the user, or { unknown } when the read failed.
 * A key with no row, or whose window has ended, has a genuine zero.
 */
async function rollingFor(env, userId, now) {
  if (!env.HEALTH_DB) return { unknown: "store_unavailable" };
  let rows;
  try {
    rows = await env.HEALTH_DB.prepare(
      "SELECT quota_key, used, window_end FROM tier_quotas WHERE user_id = ?"
    ).bind(userId).all();
  } catch {
    return { unknown: "count_failed" };
  }
  const map = {};
  for (const r of (rows && rows.results) || []) {
    if (Number(r.window_end) > now) map[r.quota_key] = r;
  }
  return { map };
}

export async function handleQuota(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  let sub;
  try {
    sub = await getSubscription(env, auth.user.id);
  } catch {
    // Without the plan the limits are unknown too: say so, don't guess "free".
    return json({ success: false, error: "quota_unavailable", reason: "subscription_lookup_failed" }, 503);
  }
  const tier = sub.tier;
  const limits = (TIERS[tier] || TIERS.free).limits;
  const now = Date.now();

  let rolling = null;  // read once, only if the tier has a rolling key
  const out = {};
  for (const [key, limit] of Object.entries(limits)) {
    if (FEATURE_SWITCH[key] && env[FEATURE_SWITCH[key]] !== "true") continue;
    if (ROLLING_KEYS.has(key)) {
      rolling = rolling || await rollingFor(env, auth.user.id, now);
      if (rolling.unknown) { out[key] = unknownEntry("rolling", limit, rolling.unknown); continue; }
      const row = rolling.map[key];
      if (!row) { out[key] = knownEntry("rolling", limit, 0); continue; }
      const used = row.used;
      out[key] = isCount(used) ? knownEntry("rolling", limit, used, row.window_end) : unknownEntry("rolling", limit, "count_malformed");
    } else if (CARDINALITY_KEYS.has(key)) {
      const c = await cardinalityFor(env, auth.user.id, key);
      out[key] = c.unknown ? unknownEntry("cardinality", limit, c.unknown) : knownEntry("cardinality", limit, c.used);
    } else {
      // Plain entitlement (e.g. history.days) — surface limit only.
      out[key] = { kind: "entitlement", limit };
    }
  }

  const complete = Object.values(out).every((q) => q.status !== "unknown");
  return json({ success: true, tier, status: sub.status, complete, quotas: out });
}
