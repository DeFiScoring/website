/**
 * worker/lib/plan-membership-sync.js — carry a plan or wallet change into the
 * account's portfolios (#1024).
 *
 * The account tables are the count (owner decision, 2026-12-22). After the
 * plan changes, or a wallet leaves the account, the members that no longer fit
 * stop being monitored (applyPlanCapacity) and the shared-observation index is
 * rebuilt for each portfolio (syncBook). Nothing is deleted from a portfolio.
 *
 * Callers: billing, the admin plan change, unlinking or unwatching a wallet,
 * and the portfolio routes, which repeat it before a snapshot. That last call
 * covers a plan that simply ran out, for which no event arrives.
 *
 * Off unless PORTFOLIO_API_ENABLED is "true".
 */

import { D1MembershipStore } from "./membership-store-d1.js";
import { D1SharedObservationStore } from "./shared-observation-store-d1.js";

export const portfolioApiOn = (env) => env?.PORTFOLIO_API_ENABLED === "true";

/**
 * Apply the current plan to every portfolio of one account. Returns the
 * applyPlanCapacity result. While an account over its plan has not chosen
 * which linked wallets to keep (`selection_required`), the membership is left
 * as it was and none of its linked wallets are observed.
 */
export async function applyPlanToPortfolios(db, userId, { selection = null, clock = Date.now } = {}) {
  const membership = new D1MembershipStore(db, { clock });
  let r = await membership.applyPlanCapacity(userId, { selection });
  if (r.error === "stale_version") r = await membership.applyPlanCapacity(userId, { selection });
  if (!r.ok && r.error !== "selection_required") return r;
  const { results } = await db.prepare(
    `SELECT p.id, EXISTS (SELECT 1 FROM shared_observation_subscriptions s WHERE s.portfolio_id = p.id AND s.alerting = 1) AS alerting
       FROM portfolios p WHERE p.user_id = ? ORDER BY p.id`).bind(userId).all();
  const shared = new D1SharedObservationStore(db, membership, { clock });
  for (const p of results) await shared.syncBook(userId, p.id, { alerting: p.alerting === 1, hold: r.ok ? null : "linked" });
  return r;
}

/**
 * The same, for a caller whose own write has already succeeded. A failure here
 * must not undo or repeat that write, so it is logged without any account
 * detail and left to the next change or snapshot request.
 */
export async function syncPlanMembership(env, userId) {
  if (!portfolioApiOn(env) || !env.HEALTH_DB || !userId) return;
  try {
    const r = await applyPlanToPortfolios(env.HEALTH_DB, userId);
    if (!r.ok && r.error !== "selection_required") console.error("plan membership sync refused:", r.error);
  } catch (e) {
    console.error("plan membership sync failed:", e?.name || "Error");
  }
}
