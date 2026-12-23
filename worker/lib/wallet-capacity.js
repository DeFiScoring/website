/**
 * worker/lib/wallet-capacity.js — the one count of an account's linked and
 * watched wallets (#1024).
 *
 * Owner decision, 2026-12-22: the account tables are the count. A wallet
 * counts once per account, however many portfolios hold it and on however many
 * chains. GET /api/quota, the wallet handlers' refusals and the portfolio
 * membership store all count these rows.
 */
import { TIERS, getSubscription } from "./tiers.js";
import { planKindForTier } from "../../assets/js/pro/plan-kinds.js";

export const WALLET_KEYS = Object.freeze({ linked: "wallets.linked", watched: "watchlist.size" });
export const WALLET_COUNT_SQL = Object.freeze({
  "wallets.linked": "SELECT COUNT(*) AS n FROM wallet_connections WHERE user_id = ?",
  "watchlist.size": "SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?",
});

/** The plan as plan-rights.js names it. An ended subscription is already "free" here. */
const kindOf = (tier) => planKindForTier(tier) ?? "free";

/**
 * The account's wallets, oldest first, with the plan's limits:
 * { kind, linked: { key, wallets, used, limit }, watched: { … } }.
 */
export async function accountWallets(db, userId) {
  const sub = await getSubscription({ HEALTH_DB: db }, userId);
  const limits = (TIERS[sub.tier] || TIERS.free).limits;
  const read = async (key, sql) => {
    const { results } = await db.prepare(sql).bind(userId).all();
    const wallets = results.map((r) => r.w);
    return { key, wallets, used: wallets.length, limit: limits[key] };
  };
  return {
    kind: kindOf(sub.tier),
    linked: await read(WALLET_KEYS.linked, "SELECT lower(wallet_address) AS w FROM wallet_connections WHERE user_id = ? ORDER BY connected_at, w"),
    watched: await read(WALLET_KEYS.watched, "SELECT lower(wallet) AS w FROM watched_wallets WHERE user_id = ? ORDER BY created_at, w"),
  };
}

/** The wallet address inside a canonical account id (eip155:<chain>:<address>). */
export const walletOf = (account_id) => String(account_id).split(":")[2] ?? "";
