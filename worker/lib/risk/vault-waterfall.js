// worker/lib/risk/vault-waterfall.js
// ----------------------------------------------------------------------------
// Risk R11 (#770): vault curator authority and a versioned senior/junior loss
// waterfall. The output keeps three things apart: current exposure, reachable
// exposure (a scenario, never a second booked holding) and the conditional
// waterfall. Subordination is never inferred from a share or token name.
// Contract: docs/data-contracts/risk-vault-waterfall.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const VAULT_WATERFALL_VERSION = "vault-waterfall/1";
const q = Q.of;
const within = (name, v, ok) => { const x = q(v); if (!ok(x)) throw new RangeError(`${name} is out of range`); return x; };
const notNegative = (x) => x.cmp(0) >= 0;

/**
 * vault: { assets, allocations: { [market]: amount }, caps: { [market]: cap },
 *          roles: { curator, allocator, guardian } (each { holder, active }), timelock_hours }
 * A role that is not stated is unknown, which is not the same as disabled. Allocations above the
 * assets contradict each other, so nothing is said about what is reachable.
 */
export function vaultExposure(vault, market) {
  const current = q(vault.allocations[market] ?? "0");
  const allocated = Object.values(vault.allocations).reduce((a, x) => a.add(x), q(0));
  const idle = q(vault.assets).sub(allocated);
  const cap = vault.caps[market] != null ? q(vault.caps[market]) : null;
  const allocator = vault.roles?.allocator?.active, curator = vault.roles?.curator?.active;
  let additional, reason = null;
  if (allocator === false) { additional = q(0); reason = "allocator_disabled"; }
  else if (curator === false) { additional = q(0); reason = "curator_revoked"; }
  else if (allocator !== true) { additional = null; reason = "allocator_unknown"; }
  else if (curator !== true) { additional = null; reason = "curator_unknown"; }
  else if (idle.cmp(0) < 0) { additional = null; reason = "allocations_exceed_assets"; }
  else if (cap == null) { additional = null; reason = "cap_unknown"; }
  else additional = cap.sub(current).max(0).min(idle);
  return {
    current_exposure: current.toString(),
    reachable: { kind: "scenario", additional: additional == null ? null : additional.toString(), reason,
      timelock_hours: vault.timelock_hours ?? null, booked: false },
  };
}

/**
 * Explicit tranche terms: { version, reviewed, order: ["junior","senior"] (loss order), tranches: { junior: "20", senior: "80" } }.
 * Without an explicit order, tranche recovery is withheld and observed holdings are preserved.
 */
export function waterfall(terms, loss) {
  const holdings = Object.fromEntries(Object.entries(terms?.tranches ?? {}).map(([k, v]) => [k, q(v).toString()]));
  if (!terms?.order || !terms.order.length || !terms.reviewed)
    return { state: "withheld", reason: terms?.order ? "terms_unreviewed" : "priority_order_missing", observed_holdings: holdings };
  // The selected terms version governs every tranche: the order must name each
  // tranche of those terms exactly once, and no tranche may be bound to another
  // version. Otherwise nothing is allocated (#770).
  const names = Object.keys(terms.tranches ?? {});
  if (terms.order.length !== names.length || new Set(terms.order).size !== terms.order.length || !terms.order.every((n) => names.includes(n)))
    return { state: "withheld", reason: "order_not_a_permutation", terms_version: terms.version, observed_holdings: holdings };
  const bound = terms.tranche_versions ?? {};
  if (Object.values(bound).some((v) => v !== terms.version))
    return { state: "withheld", reason: "tranche_version_mismatch", terms_version: terms.version, observed_holdings: holdings };
  let left = within("loss", loss, notNegative);
  const losses = {}, residual = {};
  for (const name of terms.order) {
    const size = within("tranche", terms.tranches[name], notNegative);
    const take = left.min(size);
    losses[name] = take.toString(); residual[name] = size.sub(take).toString();
    left = left.sub(take);
  }
  const total = Object.values(terms.tranches).reduce((a, x) => a.add(x), q(0));
  const sumRes = Object.values(residual).reduce((a, x) => a.add(x), q(0));
  const sumLoss = Object.values(losses).reduce((a, x) => a.add(x), q(0));
  return { state: "allocated", terms_version: terms.version, losses, residual, unabsorbed: left.toString(),
    conserved: sumRes.add(sumLoss).add(left).cmp(total.add(left)) === 0 && sumLoss.add(left).cmp(loss) === 0 };
}

/** Never infer seniority from a share name. */
export function seniorityFromName() { return { state: "unknown", reason: "name_is_not_evidence" }; }

/**
 * Redemption before or after loss recognition, with an optional queue cap.
 * Before recognition a redeemer exits at the pre-loss price and the loss falls
 * on the remaining holders. After recognition everyone bears it pro rata.
 * The vault cannot pay more than it still has: what is owed above that is
 * `unpaid`. remaining_price is null when no share is left.
 */
export function redemptionTiming({ assets, shares, loss, redeem_shares, recognized_before_redeem, queue_cap }) {
  const S = within("shares", shares, (x) => x.cmp(0) > 0), A = within("assets", assets, notNegative);
  const L = within("loss", loss, (x) => notNegative(x) && x.cmp(A) <= 0);
  let r = within("redeem_shares", redeem_shares, (x) => notNegative(x) && x.cmp(S) <= 0), queued = q(0);
  if (queue_cap != null && !A.isZero()) { const capShares = within("queue_cap", queue_cap, notNegative).mul(S).div(A); if (r.cmp(capShares) > 0) { queued = r.sub(capShares); r = capShares; } }
  const price = recognized_before_redeem ? A.sub(L).div(S) : A.div(S);
  const claim = r.mul(price), paid = claim.min(A.sub(L));
  const remainingAssets = A.sub(L).sub(paid), remainingShares = S.sub(r);
  return { paid: paid.toString(), unpaid: claim.sub(paid).toString(), queued_shares: queued.toString(),
    remaining_price: remainingShares.isZero() ? null : remainingAssets.div(remainingShares).toString() };
}

/**
 * Synchronous ERC-4626-style fixture: convertToAssets, previewRedeem (fee-adjusted)
 * and maxWithdraw are three different numbers, each tied to a version and a manifest.
 */
export function syncReadings({ shares, price, redeem_fee, max_withdraw, version, manifest }) {
  const conv = q(shares).mul(price);
  return {
    convert_to_assets: { value: conv.toString(), version, manifest },
    preview_redeem: { value: conv.mul(q(1).sub(redeem_fee)).toString(), version, manifest },
    max_withdraw: { value: q(max_withdraw).toString(), version, manifest },
  };
}
