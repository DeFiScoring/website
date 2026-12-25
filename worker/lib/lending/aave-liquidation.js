// The liquidation boundary of one replayed Aave V3 position (C6 #790, pilot #712).
//
// aave-replay.js gives an account's balances and health factor at the cutoff.
// This module says whether the pool would accept a liquidation there, how much
// of one debt it would let a liquidator repay, and how much of one collateral
// that takes, with the integer arithmetic of the LiquidationLogic of the
// contract version the manifest names (aave-versions.js):
//
//   eligible        health factor < 1e18, the collateral is in use as collateral
//                   (to 3.5 also with a threshold of its own above 0), and the
//                   account has that debt
//   close factor    to 3.2: half of the debt while the health factor is above
//                   0.95e18, all of it at or below. From 3.3 all of it, unless the
//                   health factor is above 0.95e18 and both this debt and this
//                   collateral are worth 2,000 or more: then no more than half of
//                   the account's whole debt
//   seized          debt in collateral units × liquidation bonus (the category's
//                   bonus in eMode); if the account holds less, all of it is
//                   taken and less debt is repaid
//   leftover        from 3.3 a call that closes neither side must leave 1,000 or
//                   more of both
//   protocol fee    a share of the bonus part only, out of what is seized
//
// Anything missing is withheld with its reason, never assumed. Not looked at:
// paused or inactive reserves, the grace period, the oracle sentinel and who the
// liquidator is. This is a calculation on replayed data: it is not advice, and
// it sends nothing.
import { percentMul, big } from "./fixed.js";
import { ltAt } from "./aave-replay.js";
import { CONTRACT_VERSIONS, SCALING, divUp, reserveTerms } from "./aave-versions.js";

const BPS = 10_000n, HF_ONE = 10n ** 18n, HF_FULL_CLOSE = 95n * 10n ** 16n;
// LiquidationLogic.sol, 3.3 on: MIN_BASE_MAX_CLOSE_FACTOR_THRESHOLD and MIN_LEFTOVER_BASE, 8 decimals.
export const VALUE_FLOOR_BASE = 2_000n * 10n ** 8n, MIN_LEFTOVER_BASE = VALUE_FLOOR_BASE / 2n;
/** One rule set per contract version: "aave-v3.0" to "aave-v3.7". */
export const RULE_SETS = Object.freeze(Object.fromEntries(Object.values(CONTRACT_VERSIONS).map((V) => [`aave-v${V.version}`, V])));
/** Aave PercentageMath.percentDiv: (value × 10000 + bps / 2) / bps. */
export const percentDiv = (value, bps) => (value * BPS + bps / 2n) / bps;
const withheld = (...reasons) => ({ withheld: true, reasons });
const whole = (v) => Number.isInteger(v);

/**
 * sealed, run  from sealManifest() and replay()
 * q: { rules: "aave-v3.x" of the manifest's own version, account, debt_reserve,
 *      collateral_reserve, debt_to_cover?  units of the debt asset, "max" by default }
 * The collateral reserve's metadata must state `liquidation_bonus_bps` (10,500
 * means 5% on top) and `liquidation_protocol_fee_bps`.
 */
export function liquidationBounds(sealed, run, { rules, account, debt_reserve: dr, collateral_reserve: cr, debt_to_cover = "max" }) {
  if (!Object.hasOwn(RULE_SETS, rules ?? "")) return withheld("unsupported_rule_set");
  const V = RULE_SETS[rules], L = V.liquidation, S = SCALING[V.rounding], m = sealed.manifest;
  if (run.manifest_digest !== sealed.manifest_digest) return withheld("manifest_mismatch");
  if (run.contract_version !== V.version) return withheld("rule_set_not_of_this_version");
  const agg = run.aggregates.accounts[account];
  if (!agg) return withheld("unknown_account");
  if (agg.withheld) return withheld(...agg.reasons);
  const cMeta = m.reserves[cr], dMeta = m.reserves[dr];
  if (!cMeta || !dMeta) return withheld("unknown_reserve");
  const cat = run.emode[account] ?? null, own_lt = ltAt(m, cr, m.cutoff.block), terms = reserveTerms(m, V, cat, cr, own_lt);
  const bonus = terms.bonus_bps, feeBps = cMeta.liquidation_protocol_fee_bps;
  if (!whole(bonus) || bonus < 10_000 || bonus > 20_000 || !whole(feeBps) || feeBps < 0 || feeBps > 10_000) return withheld("liquidation_terms_missing");
  if (debt_to_cover !== "max" && !(typeof debt_to_cover === "string" && /^[1-9]\d*$/.test(debt_to_cover))) return withheld("invalid_debt_to_cover");

  const base = { withheld: false, rules, account, debt_reserve: dr, collateral_reserve: cr, block: m.cutoff.block, health_factor_wad: agg.health_factor_wad };
  const no = (reason, more) => ({ ...base, eligible: false, reason, ...more });
  const pos = run.balances[account], debt = big(pos[dr]?.debt ?? "0") + big(pos[dr]?.stable_debt ?? "0"), held = big(pos[cr]?.supply ?? "0");
  if (agg.health_factor_wad === null) return no("no_debt");
  const hf = big(agg.health_factor_wad);
  if (hf >= HF_ONE) return no("health_factor_not_below_one");
  if (held === 0n || !pos[cr].collateral || !terms.counts) return no("collateral_cannot_be_liquidated");
  if (debt === 0n) return no("no_debt_in_reserve");

  // To 3.1 a category's price source also prices the debt, whatever its reserve.
  const debtKey = V.emode === "category" && cat && cat.price_source !== null ? cat.price_source : dr;
  const cUnit = 10n ** BigInt(cMeta.decimals), dUnit = 10n ** BigInt(dMeta.decimals), b = BigInt(bonus);
  if (m.oracle_rounds[terms.price_key] == null || m.oracle_rounds[debtKey] == null) return withheld("missing_reserve_price");
  const cPrice = big(m.oracle_rounds[terms.price_key].price), dPrice = big(m.oracle_rounds[debtKey].price);
  const cBase = (v) => (v * cPrice) / cUnit, dBase = (v) => S.debt_base(v * dPrice, dUnit);

  let maxDebt = debt, half = false;
  if (L.close === "reserve_half") { half = hf > HF_FULL_CLOSE; if (half) maxDebt = percentMul(debt, 5_000n); }
  else if (hf > HF_FULL_CLOSE && cBase(held) >= VALUE_FLOOR_BASE && dBase(debt) >= VALUE_FLOOR_BASE) {
    const limit = percentMul(big(agg.debt_base), 5_000n);
    if (dBase(debt) > limit) { half = true; maxDebt = (limit * dUnit) / dPrice; }
  }
  const asked = debt_to_cover === "max" ? maxDebt : big(debt_to_cover);
  const cover = asked > maxDebt ? maxDebt : asked;
  const against = L.split === "against_liquidator";   // 3.7: each rounding goes against the liquidator
  const plain = (dPrice * cover * cUnit) / (cPrice * dUnit);
  let seized = against ? (plain * b) / BPS : percentMul(plain, b), repaid = cover;
  const short = seized > held;
  if (short) {
    const worth = (cPrice * held * dUnit) / (dPrice * cUnit);
    seized = held; repaid = L.needed === "up" ? divUp(worth * BPS, b) : percentDiv(worth, b);
  }
  const bonusPart = seized - (against ? (seized * BPS) / b : percentDiv(seized, b));
  const fee = against ? divUp(bonusPart * BigInt(feeBps), BPS) : percentMul(bonusPart, BigInt(feeBps));
  const limits = {
    close_factor_bps: half ? 5_000 : 10_000, max_debt: maxDebt.toString(),
    // What stopped a larger repayment.
    limited_by: short ? "collateral_balance" : asked >= maxDebt ? "close_factor" : "debt_to_cover",
  };
  if (L.close === "value_floor" && repaid < debt && seized < held) {
    const left = { debt_left_base: dBase(debt - repaid).toString(), collateral_left_base: cBase(held - seized).toString() };
    if (big(left.debt_left_base) < MIN_LEFTOVER_BASE || big(left.collateral_left_base) < MIN_LEFTOVER_BASE) return no("must_not_leave_dust", { ...limits, debt_to_cover: cover.toString(), ...left });
  }
  // From 3.3, when nothing is left to seize, the pool writes the rest of the debt off.
  let spent = false;
  if (L.no_collateral_left === "base") spent = cBase(seized) === big(agg.collateral_base);
  else if (L.no_collateral_left === "scaled") {
    const li = big(run.indices[cr].liquidity_index), all = big(pos[cr].scaled_supply), out = S.withdraw(seized - fee, li) + S.transfer(fee, li);
    spent = cBase(S.supplied(out > all ? all : out, li)) === big(agg.collateral_base);
  }
  const rest = debt - repaid;
  return {
    ...base, eligible: true, ...limits,
    debt_repaid: repaid.toString(), collateral_seized: seized.toString(), protocol_fee: fee.toString(), to_liquidator: (seized - fee).toString(),
    debt_left: (spent ? 0n : rest).toString(), collateral_left: (held - seized).toString(),
    ...(V.deficit ? { deficit: (spent ? rest : 0n).toString() } : {}),
  };
}
