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
import { accountWallets } from "./wallet-capacity.js";

export const portfolioApiOn = (env) => env?.PORTFOLIO_API_ENABLED === "true";

const ATTEMPTS = 5;

/**
 * Apply the current plan to every portfolio of one account. Returns the
 * applyPlanCapacity result. While an account over its plan has not chosen
 * which linked wallets to keep (`selection_required`), the membership is left
 * as it was and none of its linked wallets are observed.
 *
 * Two requests can do this at once, for example an edit and a downgrade. The
 * plan and the wallet list are therefore read again at the end, and the work
 * repeats when they moved: the last one to finish leaves the state of the
 * current plan, not of the plan it started with.
 *
 * When the plan cannot be applied, reads that no longer belong still stop and
 * no new one starts.
 */
export async function applyPlanToPortfolios(db, userId, { selection = null, clock = Date.now } = {}) {
  const membership = new D1MembershipStore(db, { clock });
  const shared = new D1SharedObservationStore(db, membership, { clock });
  const rights = async () => JSON.stringify(await accountWallets(db, userId));
  let r;
  for (let i = 0; i < ATTEMPTS; i++) {
    const before = await rights();
    r = await membership.applyPlanCapacity(userId, { selection });
    if (r.error === "stale_version" && i < ATTEMPTS - 1) continue;
    const applied = r.ok || r.error === "selection_required";
    const { results } = await db.prepare("SELECT id FROM portfolios WHERE user_id = ? ORDER BY id").bind(userId).all();
    let settled = true;
    for (const p of results) {
      const s = await shared.syncBook(userId, p.id, { hold: r.error === "selection_required" ? "linked" : null, add: applied });
      if (!s.ok && s.error !== "not_found") settled = false;   // not_found: deleted meanwhile
    }
    if (!applied || (settled && (await rights()) === before)) break;
  }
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

/** After an alert rule of the account was written: the same guards, and it never undoes that write. */
export async function syncAlertLanes(env, userId) {
  if (!portfolioApiOn(env) || !env.HEALTH_DB || !userId) return;
  try {
    await new D1SharedObservationStore(env.HEALTH_DB, new D1MembershipStore(env.HEALTH_DB)).refreshAlertLanes(userId);
  } catch (e) {
    console.error("alert lane sync failed:", e?.name || "Error");
  }
}
