// The liquidation boundary of one replayed Aave V3 position (C6 #790, pilot #712).
//
// aave-replay.js gives an account's balances and health factor at the cutoff.
// This module says whether the pool would accept a liquidation there, how much
// of one debt it would let a liquidator repay, and how much of one collateral
// that takes, with the integer arithmetic of the Aave V3.0 LiquidationLogic:
//
//   eligible        health factor < 1e18, the collateral is in use as collateral
//                   with a threshold above 0, and the account has that debt
//   close factor    50% of the debt while the health factor is above 0.95e18,
//                   100% at or below it
//   seized          debt in collateral units × liquidation bonus; if the account
//                   holds less, all of it is taken and less debt is repaid
//   protocol fee    a share of the bonus part only, out of what is seized
//
// Later versions change these rules (3.3 changed the close factor and added
// minimum leftovers), so only the named rule set is computed. Anything missing
// is withheld with its reason, never assumed. This is a calculation on replayed
// data: it is not advice, and it sends nothing.
import { percentMul, big } from "./fixed.js";
import { ltAt } from "./aave-replay.js";

export const RULE_SETS = Object.freeze({
  "aave-v3.0": Object.freeze({ hf_liquidation: 10n ** 18n, hf_full_close: 95n * 10n ** 16n, close_factor_bps: 5_000n, full_close_factor_bps: 10_000n }),
});
const BPS = 10_000n;
/** Aave PercentageMath.percentDiv: (value × 10000 + bps / 2) / bps. */
export const percentDiv = (value, bps) => (value * BPS + bps / 2n) / bps;
const withheld = (...reasons) => ({ withheld: true, reasons });
const whole = (v) => Number.isInteger(v);

/**
 * sealed, run  from sealManifest() and replay()
 * q: { rules: "aave-v3.0", account, debt_reserve, collateral_reserve,
 *      debt_to_cover?  units of the debt asset, "max" by default }
 * The collateral reserve's metadata must state `liquidation_bonus_bps` (10,500
 * means 5% on top) and `liquidation_protocol_fee_bps`.
 */
export function liquidationBounds(sealed, run, { rules, account, debt_reserve: dr, collateral_reserve: cr, debt_to_cover = "max" }) {
  if (!Object.hasOwn(RULE_SETS, rules ?? "")) return withheld("unsupported_rule_set");
  const R = RULE_SETS[rules], m = sealed.manifest;
  if (run.manifest_digest !== sealed.manifest_digest) return withheld("manifest_mismatch");
  const agg = run.aggregates.accounts[account];
  if (!agg) return withheld("unknown_account");
  if (agg.withheld) return withheld(...agg.reasons);
  const cMeta = m.reserves[cr], dMeta = m.reserves[dr];
  if (!cMeta || !dMeta) return withheld("unknown_reserve");
  const bonus = cMeta.liquidation_bonus_bps, feeBps = cMeta.liquidation_protocol_fee_bps;
  if (!whole(bonus) || bonus < 10_000 || bonus > 20_000 || !whole(feeBps) || feeBps < 0 || feeBps > 10_000) return withheld("liquidation_terms_missing");
  if (debt_to_cover !== "max" && !(typeof debt_to_cover === "string" && /^[1-9]\d*$/.test(debt_to_cover))) return withheld("invalid_debt_to_cover");

  const base = { withheld: false, rules, account, debt_reserve: dr, collateral_reserve: cr, block: m.cutoff.block, health_factor_wad: agg.health_factor_wad };
  const no = (reason) => ({ ...base, eligible: false, reason });
  const pos = run.balances[account], debt = big(pos[dr]?.debt ?? "0"), held = big(pos[cr]?.supply ?? "0");
  if (agg.health_factor_wad === null) return no("no_debt");
  const hf = big(agg.health_factor_wad);
  if (hf >= R.hf_liquidation) return no("health_factor_not_below_one");
  if (held === 0n || !pos[cr].collateral || ltAt(m, cr, m.cutoff.block) === 0) return no("collateral_cannot_be_liquidated");
  if (debt === 0n) return no("no_debt_in_reserve");

  const closeBps = hf > R.hf_full_close ? R.close_factor_bps : R.full_close_factor_bps;
  const maxDebt = percentMul(debt, closeBps);
  const asked = debt_to_cover === "max" ? maxDebt : big(debt_to_cover);
  const cover = asked > maxDebt ? maxDebt : asked;
  const cUnit = 10n ** BigInt(cMeta.decimals), dUnit = 10n ** BigInt(dMeta.decimals);
  const cPrice = big(m.oracle_rounds[cr].price), dPrice = big(m.oracle_rounds[dr].price), b = BigInt(bonus);
  let seized = percentMul((dPrice * cover * cUnit) / (cPrice * dUnit), b), repaid = cover;
  const short = seized > held;
  if (short) { seized = held; repaid = percentDiv((cPrice * held * dUnit) / (dPrice * cUnit), b); }
  const fee = percentMul(seized - percentDiv(seized, b), BigInt(feeBps));
  return {
    ...base, eligible: true, close_factor_bps: Number(closeBps), max_debt: maxDebt.toString(),
    debt_repaid: repaid.toString(), collateral_seized: seized.toString(), protocol_fee: fee.toString(), to_liquidator: (seized - fee).toString(),
    // What stopped a larger repayment.
    limited_by: short ? "collateral_balance" : asked >= maxDebt ? "close_factor" : "debt_to_cover",
    debt_left: (debt - repaid).toString(), collateral_left: (held - seized).toString(),
  };
}
