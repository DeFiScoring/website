// worker/lib/pro/account.js
// ----------------------------------------------------------------------------
// The plan behind a report action, from the subscription row (#774, #780).
//
//   accountFor(env, user, nowMs)  → { id, plan, plan_status }   an unreadable row is null and `unreadable`, never "free"
//   planRefusal(account)          → null while a paid plan is in force, else plan_required | plan_expired | plan_unknown
// ----------------------------------------------------------------------------

import { PLAN_CATALOG, planStateOf } from "../../../assets/js/pro/capabilities.js";

/**
 * Same paid-period cutoff as getSubscription() in worker/lib/tiers.js: a past_due
 * or cancel-at-period-end plan whose current_period_end (epoch ms) has passed is
 * "expired" (lapsed: new work denied, local reopen/export of authorized work kept).
 */
export async function accountFor(env, user, nowMs = Date.now()) {
  try {
    const row = await env.HEALTH_DB.prepare("SELECT tier, status, current_period_end, cancel_at_period_end FROM subscriptions WHERE user_id = ?").bind(user.id).first();
    if (!row) return { id: user.id, plan: "free", plan_status: "active" };
    const ended = row.current_period_end != null && Number(row.current_period_end) < nowMs;
    if (ended && (row.status === "past_due" || row.cancel_at_period_end)) return { id: user.id, plan: row.tier, plan_status: "expired" };
    return { id: user.id, plan: row.tier, plan_status: row.status };
  } catch {
    return { id: user.id, plan: null, plan_status: null, unreadable: true };
  }
}

export function planRefusal(account) {
  const state = planStateOf(account);
  if (state === "lapsed") return "plan_expired";
  if (state !== "active") return "plan_unknown";
  return PLAN_CATALOG[account.plan]?.personal_reports ? null : "plan_required";
}
