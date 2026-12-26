// Exact lending-position measures and boundaries (#791, pilot #712).
//
// Returns eligible collateral, weighted collateral, debt, LTV, weighted
// liquidation threshold, health factor and the threshold-adjusted buffer for
// one account, from priced legs, with a methodology version. Every quantity
// is an exact decimal string; ratios that do not terminate are kept as exact
// fractions and given two roundings:
//   - protocol: Aave V3 style, base currency at 8 decimals, threshold in basis
//     points (percentMul, half up) and the health factor in WAD (wadDiv, half up)
//   - display: two places, half even; a health factor below 1 shows at most
//     0.99, because that position can already be liquidated
// The position's relation to the threshold (below / at / above) is decided
// from the exact values, never from a rounded one, so two positions that both
// display 1.00 still classify differently.
//
// Shocks to price, debt and threshold are independent. Observed, hypothetical
// and historical results are labelled and never mixed. No trade, safety score
// or credit decision is inferred. Unknown or stale inputs, zero debt, zero
// collateral, several reserves and duplicate inputs each have an explicit
// outcome; nothing divides by zero and nothing falls back to a neutral value.
import { add, cmp, div, divBelowOne, isDecimal, isZero, mul, normalize, round, sub, sum } from "./decimal.js";

export const METHODOLOGY_VERSION = "position-math/1.1.0";
export const BASES = Object.freeze(["observed", "hypothetical", "historical"]);
export const OUTCOMES = Object.freeze(["computed", "unknown_price", "stale_input", "duplicate_input", "invalid_input", "no_position"]);
const WAD = 10n ** 18n;
const BASE_DECIMALS = 8;
const PERCENT = 10_000n;

const isBps = (v) => Number.isInteger(v) && v >= 0 && v <= 10_000;

// ---- exact fractions over BigInt ----
const pow10 = (n) => 10n ** BigInt(n);
function frac(decimal) {
  const [i, f = ""] = normalize(decimal).replace("-", "").split(".");
  const neg = decimal.startsWith("-");
  const n = BigInt(i + f) * (neg ? -1n : 1n);
  return { n, d: pow10(f.length) };
}
function ratio(a, b) {
  const x = frac(a), y = frac(b);
  let n = x.n * y.d, d = x.d * y.n;
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n < 0n ? -n : n, d);
  return { n: n / g, d: d / g };
}
function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }
const fracString = (f) => `${f.n}/${f.d}`;
/** Round half even to `places` and always show that many places. */
export function fixed(decimal, places) {
  const [i, f = ""] = round(decimal, places).split(".");
  return places ? `${i}.${f.padEnd(places, "0")}` : i;
}

// Rounded once, from the exact ratio. Rounding to 8 places first and to 2
// afterwards showed a health factor of 1.01499999999 as 1.02.
const percent = (a, b) => fixed(div(mul(a, "100"), b, 2), 2);

/** Aave V3 PercentageMath.percentMul: (value × bps + 5000) / 10000. */
export function percentMul(value, bps) { return (value * bps + PERCENT / 2n) / PERCENT; }
/** Aave V3 WadRayMath.wadDiv: (a × WAD + b/2) / b. */
export function wadDiv(a, b) { return (a * WAD + b / 2n) / b; }
/** A decimal amount in base currency units (8 decimals), truncated as an oracle-priced base value is. */
export function toBase(decimal) {
  const [i, f = ""] = normalize(decimal).split(".");
  return BigInt(i + f.padEnd(BASE_DECIMALS, "0").slice(0, BASE_DECIMALS));
}

/**
 * legs: [{ id, side: "collateral"|"debt", amount, price, price_status, lt_bps?, collateral_enabled? }]
 *   amount, price: decimal strings; price_status: "observed"|"stale"|"unknown"
 *   lt_bps: liquidation threshold in basis points (collateral legs)
 * shocks: { collateral_pct?, debt_pct?, lt_bps? } — decimals, e.g. "-15" and "10"
 * basis: "observed" | "hypothetical" | "historical"
 */
export function positionMeasures({ legs = [], shocks = {}, basis = "observed", as_of = null } = {}) {
  const base = { methodology_version: METHODOLOGY_VERSION, basis, as_of, shocks: { ...shocks } };
  if (!BASES.includes(basis)) return { ...base, outcome: "invalid_input", reason: "basis" };
  // A threshold shock of 0 is a shock: test for presence, not truth.
  const shocked = ["collateral_pct", "debt_pct", "lt_bps"].filter((k) => shocks[k] != null && shocks[k] !== "");
  if (shocked.length && basis === "observed") return { ...base, outcome: "invalid_input", reason: "shocked_result_must_be_hypothetical" };
  for (const k of ["collateral_pct", "debt_pct"]) if (shocked.includes(k) && !isDecimal(shocks[k])) return { ...base, outcome: "invalid_input", reason: `shock_${k}` };
  if (shocked.includes("lt_bps") && !isBps(shocks.lt_bps)) return { ...base, outcome: "invalid_input", reason: "lt_bps_shock" };
  const ids = new Set();
  for (const l of legs) {
    if (ids.has(l.id)) return { ...base, outcome: "duplicate_input", leg: l.id };
    ids.add(l.id);
    if (!["collateral", "debt"].includes(l.side) || !isDecimal(l.amount) || cmp(l.amount, "0") < 0) return { ...base, outcome: "invalid_input", leg: l.id };
    if (l.price_status === "unknown" || l.price == null) return { ...base, outcome: "unknown_price", leg: l.id };
    if (l.price_status === "stale") return { ...base, outcome: "stale_input", leg: l.id };
    if (l.price_status !== "observed") return { ...base, outcome: "invalid_input", reason: "price_status", leg: l.id };
    if (!isDecimal(l.price) || cmp(l.price, "0") <= 0) return { ...base, outcome: "invalid_input", leg: l.id };
    if (l.side === "collateral" && !isBps(l.lt_bps)) return { ...base, outcome: "invalid_input", leg: l.id };
  }
  if (!legs.length) return { ...base, outcome: "no_position" };
  const cShock = shocks.collateral_pct ? add("1", div(shocks.collateral_pct, "100", 18)) : "1";
  const dShock = shocks.debt_pct ? add("1", div(shocks.debt_pct, "100", 18)) : "1";
  if (cmp(cShock, "0") < 0 || cmp(dShock, "0") < 0) return { ...base, outcome: "invalid_input", reason: "shock_below_minus_100" };

  const per_leg = legs.map((l) => {
    const shock = l.side === "collateral" ? cShock : dShock;
    const value = mul(mul(l.amount, l.price), shock);
    const lt = l.side === "collateral" ? (shocks.lt_bps ?? l.lt_bps) : null;
    // Aave V3 leaves collateral with a zero threshold out of every total. Counted
    // in, it would pull the truncated average threshold to 0 and report a
    // healthy position as liquidatable, and it would understate the LTV.
    const eligible = l.side === "collateral" && l.collateral_enabled !== false && lt !== 0;
    return {
      id: l.id, side: l.side, amount: l.amount, price: l.price, price_status: l.price_status, shock,
      value: normalize(value), eligible, lt_bps: lt,
      weighted: eligible ? normalize(mul(value, div(String(lt), "10000", 4))) : "0",
    };
  });
  const eligible_collateral = sum(per_leg.filter((l) => l.eligible).map((l) => l.value));
  const weighted_collateral = sum(per_leg.filter((l) => l.eligible).map((l) => l.weighted));
  const debt = sum(per_leg.filter((l) => l.side === "debt").map((l) => l.value));
  const out = {
    ...base, outcome: "computed", per_leg,
    eligible_collateral: normalize(eligible_collateral), weighted_collateral: normalize(weighted_collateral), debt: normalize(debt),
    buffer: normalize(sub(weighted_collateral, debt)),
  };
  out.weighted_threshold = isZero(eligible_collateral)
    ? { defined: false, reason: "no_eligible_collateral" }
    : { defined: true, exact: fracString(ratio(weighted_collateral, eligible_collateral)), display_pct: percent(weighted_collateral, eligible_collateral) };
  out.ltv = isZero(eligible_collateral)
    ? { defined: false, reason: "no_eligible_collateral" }
    : { defined: true, exact: fracString(ratio(debt, eligible_collateral)), display_pct: percent(debt, eligible_collateral) };
  if (isZero(debt)) {
    out.health_factor = { defined: false, reason: "no_debt" };
    out.relation = "no_debt";
  } else {
    const hf = ratio(weighted_collateral, debt);
    // Protocol rounding: Aave V3 computes in base units with an average threshold.
    const cBase = per_leg.filter((l) => l.eligible).reduce((a, l) => a + toBase(l.value), 0n);
    const dBase = per_leg.filter((l) => l.side === "debt").reduce((a, l) => a + toBase(l.value), 0n);
    const wBase = per_leg.filter((l) => l.eligible).reduce((a, l) => a + toBase(l.value) * BigInt(l.lt_bps), 0n);
    const avgLt = cBase === 0n ? 0n : wBase / cBase;          // Aave: avgLiquidationThreshold = Σ(value×lt) / Σvalue, truncated
    // Debt under one base unit truncates to zero there. The exact value above
    // still stands; the protocol-rounded one does not exist.
    const wad = dBase === 0n ? null : wadDiv(percentMul(cBase, avgLt), dBase);
    out.health_factor = {
      defined: true, exact: fracString(hf),
      protocol_wad: wad === null ? null : wad.toString(), protocol_avg_lt_bps: Number(avgLt),
      ...(wad === null ? { protocol_reason: "debt_below_base_unit" } : {}),
      display: fixed(divBelowOne(weighted_collateral, debt, 2), 2),
    };
    const c = cmp(weighted_collateral, debt);
    out.relation = c < 0 ? "below" : c === 0 ? "at" : "above";
  }
  return out;
}

/** The record a personal report persists, so the same revision can be recomputed. */
export function reportRecord(result, inputs) {
  return { methodology_version: result.methodology_version, basis: result.basis, as_of: result.as_of, inputs, outputs: result };
}
/** Recompute from a persisted record; refuses another methodology version. */
export function recompute(record) {
  if (record.methodology_version !== METHODOLOGY_VERSION) return { outcome: "methodology_mismatch", stored: record.methodology_version, current: METHODOLOGY_VERSION };
  return positionMeasures(record.inputs);
}
