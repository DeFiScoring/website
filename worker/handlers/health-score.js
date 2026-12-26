import { optionalSession } from "../lib/auth.js";
import { json } from "../lib/json-response.js";
import { getSubscription, tierLimit } from "../lib/tiers.js";
import { scoreAndPersistWallet, heldScore } from "./wallet-score.js";

/* ------------------------------ Health Score ------------------------------- */
//
// The legacy four-pillar model, its on-chain readers and its unversioned row
// writer were removed (#532, 2026-12-17): nothing called them after #173 moved
// POST /api/health-score onto worker/lib/score.js. History reads stay here.

// Null when the history could not be read, which is not "no history".
async function fetchHistory(env, wallet, limit) {
  if (!env.HEALTH_DB) return null;
  try {
    const r = await env.HEALTH_DB.prepare(
      "SELECT score, loan_reliability, liquidity_provision, governance, account_age, computed_at " +
      "FROM health_scores WHERE wallet = ? ORDER BY computed_at DESC LIMIT ?"
    ).bind(wallet.toLowerCase(), Math.max(1, Math.min(200, limit || 30))).all();
    return (r.results || []).reverse(); // oldest → newest for charting
  } catch (e) {
    return null;
  }
}

// T6.5 — time-windowed companion to fetchHistory(). Used by the tier-gated
// /api/health-score/.../history endpoint so a free user who scans many
// times in one day still gets a full 7d window (rather than 7 rows of
// today's repeats). Hard cap of 1000 rows protects D1 from a hot wallet.
async function fetchHistoryByDays(env, wallet, days) {
  if (!env.HEALTH_DB) return null;
  const sinceMs = Date.now() - Math.max(1, Math.min(36500, days || 7)) * 86400000;
  try {
    const r = await env.HEALTH_DB.prepare(
      "SELECT score, loan_reliability, liquidity_provision, governance, account_age, computed_at, source_json " +
      "FROM health_scores WHERE wallet = ? AND computed_at >= ? " +
      "ORDER BY computed_at DESC LIMIT 1000"
    ).bind(wallet.toLowerCase(), sinceMs).all();
    // Surface which scoring model produced each row so the trend chart can
    // mark a model change instead of drawing the step as wallet movement.
    // Rows written before model versioning have no `model` key, and the blob
    // is free-form enough that a bad parse must not take the history down —
    // both cases degrade to null rather than throwing.
    return (r.results || []).reverse().map((row) => {
      const { source_json, ...rest } = row;
      let model = null;
      if (typeof source_json === "string" && source_json) {
        try {
          const parsed = JSON.parse(source_json);
          if (parsed && typeof parsed.model === "string") model = parsed.model;
        } catch { /* pre-versioning or malformed blob — leave null */ }
      }
      return { ...rest, model };
    });
  } catch (e) {
    return null;
  }
}

// The score still answers without its history; the flag says the list is not known to be empty.
const historyFields = (history) => (history ? { history } : { history: [], history_unavailable: true });

export async function handleHealthScore(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const wallet = body && body.wallet;
  if (!wallet || !/^0x[a-fA-F0-9]{40}$/.test(wallet)) {
    return json({ success: false, error: "Valid wallet address required" }, 400);
  }
  const walletLower = wallet.toLowerCase();

  // #173: this legacy route used its own four-pillar model with no abstention
  // gate — an empty wallet scored 520 · Poor, an all-sources-down scan 575 —
  // and persisted rows with no model id that the public badge then showed.
  // It now computes through the current engine (the same call as
  // GET /api/wallet-score), returns its abstention shape (scored:false,
  // score:null, reason) and persists only scored results, tagged with the
  // model. Field names existing callers read are kept.
  // Cache key bumped from health:v1: so a number cached by the old model is
  // never replayed.
  const cacheKey = "health:v2:" + walletLower;
  if (env.DEFI_CACHE) {
    const hit = await env.DEFI_CACHE.get(cacheKey, "json");
    if (hit) {
      const history = await fetchHistory(env, walletLower, body.history_limit || 30);
      return json({ ...hit, ...historyFields(history), cached: true, ...(await heldScore(env, hit)) });
    }
  }

  const origin = new URL(request.url).origin;
  const { result, persisted } = await scoreAndPersistWallet(env, origin, walletLower, { source: "health-score" });
  const payload = {
    ...result,
    success: true,
    wallet: walletLower,
    route: "legacy /api/health-score (current wallet model)",
    adjustments: result.adjustments || [],
    timestamp: new Date().toISOString(),
    cached: false,
    persisted,
  };
  Object.assign(payload, historyFields(await fetchHistory(env, walletLower, body.history_limit || 30)));

  if (env.DEFI_CACHE) {
    // A withheld or partial (#551) result is cached briefly so an outage is not
    // replayed for half an hour; a complete score keeps 30 minutes.
    const ttl = payload.scored === false || payload.status === "partial"
      ? Number(env.HEALTH_ABSTAIN_TTL_SECONDS || "120")
      : Number(env.HEALTH_CACHE_TTL_SECONDS || "1800");
    const { history, history_unavailable, ...cacheable } = payload;
    await env.DEFI_CACHE.put(cacheKey, JSON.stringify(cacheable), { expirationTtl: ttl });
  }
  // #820: added after the cache write, so a cached score is held or shown by
  // the feed's state now, not by its state when the score was stored.
  return json({ ...payload, ...(await heldScore(env, payload)) });
}

export async function handleHealthHistory(wallet, env, url, request) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(wallet)) {
    return json({ success: false, error: "Invalid wallet address" }, 400);
  }
  // T6.5 — tier-gate the depth of historical data.
  // Anonymous callers get the free-tier window (`history.days`); signed-in
  // callers get whatever their current subscription tier allows. We clamp
  // by row count (one row per fresh compute) which is a close proxy for
  // days for users who scan at most a few times a day.
  let tier = "free";
  try {
    const sess = await optionalSession(request, env);
    if (sess && sess.user) {
      const sub = await getSubscription(env, sess.user.id);
      tier = sub.tier || "free";
    }
  } catch {
    // Unknown, not free: a paying member would be shown a cut history and told to upgrade.
    return json({ success: false, error: "history_unavailable" }, 503);
  }
  const tierCap = tierLimit(tier, "history.days") || 7;
  // Caller may opt for either a time window (?days=) or a row cap (?limit=).
  // Whichever they supply we clamp to the tier's history.days entitlement.
  // Default behaviour: 30-day window (or the tier cap if smaller). Time-
  // based clamping is fairer than a row cap for users who scan many times
  // in one day and would otherwise see a "history" of just today.
  const requestedDays = Number(url.searchParams.get("days")) || Math.min(30, tierCap);
  const days = Math.min(requestedDays, tierCap);
  const history = await fetchHistoryByDays(env, wallet.toLowerCase(), days);
  if (!history) return json({ success: false, error: "history_unavailable" }, 503);
  return json({
    success: true,
    wallet: wallet.toLowerCase(),
    history,
    count: history.length,
    tier,
    days_applied: days,
    tier_cap_days: tierCap,
  });
}
