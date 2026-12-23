import { errorBody } from "../lib/error-body.js";
import { json } from "../lib/json-response.js";

/* --------------------------------- Watchlists ------------------------------ */
/* Storage: D1 table `watchlists` (see migrations/0002_watchlists.sql).
 * Auth: address-keyed only — there is no signature challenge yet, so anyone
 * who knows a wallet address can read or replace its list. This matches the
 * "wallet = identity" model used everywhere else in the MVP. Documented in
 * replit.md so it can be hardened (SIWE) before any production launch. */

const WL_VALID_KIND = { protocol: 1, token: 1 };

export function isValidWallet(w) { return /^0x[a-fA-F0-9]{40}$/.test(w || ""); }

export async function handleWatchlistGet(wallet, env) {
  if (!isValidWallet(wallet)) return json({ success: false, error: "Invalid wallet address" }, 400);
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  try {
    const res = await env.HEALTH_DB.prepare(
      "SELECT item, kind, label, alert_threshold, added_at FROM watchlists WHERE wallet = ? ORDER BY added_at DESC"
    ).bind(wallet.toLowerCase()).all();
    return json({ success: true, wallet: wallet.toLowerCase(), items: res.results || [] });
  } catch (e) {
    return json(errorBody("watchlist get", e, "DB read failed"), 500);
  }
}

export async function handleWatchlistPut(wallet, request, env) {
  if (!isValidWallet(wallet)) return json({ success: false, error: "Invalid wallet address" }, 400);
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }
  if (!body || !Array.isArray(body.items)) return json({ success: false, error: "Body must be { items: [...] }" }, 400);
  if (body.items.length > 100) return json({ success: false, error: "Max 100 items per wallet" }, 400);

  const now = Date.now();
  const w = wallet.toLowerCase();
  const cleaned = [];
  for (const it of body.items) {
    if (!it || typeof it.item !== "string" || !it.item.length || it.item.length > 200) {
      return json({ success: false, error: "Each item needs a non-empty `item` (≤200 chars)" }, 400);
    }
    if (!WL_VALID_KIND[it.kind]) {
      return json({ success: false, error: "Each item needs kind ∈ {protocol, token}" }, 400);
    }
    cleaned.push({
      item: it.item.slice(0, 200),
      kind: it.kind,
      label: typeof it.label === "string" ? it.label.slice(0, 120) : null,
      alert_threshold: typeof it.alert_threshold === "number" ? it.alert_threshold : null,
      added_at: typeof it.added_at === "number" ? it.added_at : now,
    });
  }

  try {
    const stmts = [env.HEALTH_DB.prepare("DELETE FROM watchlists WHERE wallet = ?").bind(w)];
    for (const it of cleaned) {
      stmts.push(env.HEALTH_DB.prepare(
        "INSERT INTO watchlists (wallet, item, kind, label, alert_threshold, added_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(w, it.item, it.kind, it.label, it.alert_threshold, it.added_at));
    }
    await env.HEALTH_DB.batch(stmts);
    return json({ success: true, wallet: w, count: cleaned.length });
  } catch (e) {
    return json(errorBody("watchlist put", e, "DB write failed"), 500);
  }
}

export async function handleWatchlistDelete(wallet, env) {
  if (!isValidWallet(wallet)) return json({ success: false, error: "Invalid wallet address" }, 400);
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  try {
    await env.HEALTH_DB.prepare("DELETE FROM watchlists WHERE wallet = ?").bind(wallet.toLowerCase()).run();
    return json({ success: true });
  } catch (e) {
    return json(errorBody("watchlist delete", e, "DB delete failed"), 500);
  }
}
