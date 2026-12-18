// Lending liquidation reference case (#509). Research tooling, SYNTHETIC
// inputs only. Spec: docs/models/lending-liquidation.md.
//
// A bounded-step, path-dependent replay of liquidations for one synthetic
// lending market against a depth ladder. Exact rational arithmetic (BigInt),
// no random draws: the same input always gives the same output, and the
// expected values in the doc are computed by hand. Outputs are scenario
// results under stated assumptions, not probabilities or forecasts. Missing
// depth or parameter evidence gives `insufficient` and no number.
// No network, no Worker code, no thresholds.

export const REFERENCE_VERSION = "liquidation-reference/0.1.0";

// ── exact rationals ─────────────────────────────────────────────────────────
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
const Q = (n, d = 1n) => { if (d === 0n) throw new Error("division by zero"); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d) || 1n; return { n: n / g, d: d / g }; };
/** Parse "12", "0.8", "1/20" or an integer number. */
export function q(x) {
  if (typeof x === "object" && x && "n" in x) return x;
  if (typeof x === "number") { if (!Number.isInteger(x)) throw new Error(`pass non-integers as strings: ${x}`); return Q(BigInt(x)); }
  const s = String(x).trim();
  if (s.includes("/")) { const [a, b] = s.split("/"); return Q(BigInt(a), BigInt(b)); }
  const m = s.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`not a decimal: ${s}`);
  const frac = m[3] || "";
  return Q(BigInt(m[1] + m[2] + frac), 10n ** BigInt(frac.length));
}
const add = (a, b) => Q(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a, b) => Q(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => Q(a.n * b.n, a.d * b.d);
const div = (a, b) => Q(a.n * b.d, a.d * b.n);
const cmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
const min = (a, b) => (cmp(a, b) <= 0 ? a : b);
const max = (a, b) => (cmp(a, b) >= 0 ? a : b);
const ZERO = Q(0n), ONE = Q(1n);
/** Exact string: a terminating decimal when the denominator is 2^a·5^b, else "n/d". */
export function str(x) {
  let d = x.d, k = 0n;
  while (d % 2n === 0n) { d /= 2n; k++; }
  let j = 0n;
  while (d % 5n === 0n) { d /= 5n; j++; }
  if (d !== 1n) return `${x.n}/${x.d}`;
  const places = k > j ? k : j;
  const scaled = x.n * (10n ** places) / x.d;
  const neg = scaled < 0n, abs = neg ? -scaled : scaled;
  const s = abs.toString().padStart(Number(places) + 1, "0");
  const out = places ? `${s.slice(0, s.length - Number(places))}.${s.slice(s.length - Number(places))}` : s;
  return (neg ? "-" : "") + out;
}

const PARAMS = ["liquidation_threshold", "close_factor", "liquidation_bonus", "gas_cost", "reserve"];

/** Inputs that are absent: named, so the result is `insufficient` and carries no number. */
export function missingInputs(m) {
  const miss = [];
  for (const k of PARAMS) if (m.params?.[k] == null) miss.push(`params.${k}`);
  if (!Array.isArray(m.price_path) || m.price_path.length < 2 || m.price_path.some((p) => p == null)) miss.push("price_path");
  if (!Number.isInteger(m.oracle_delay_steps) || m.oracle_delay_steps < 0) miss.push("oracle_delay_steps");
  if (!Array.isArray(m.depth) || !m.depth.length || m.depth.some((l) => l.quantity == null || l.price_fraction == null)) miss.push("depth");
  if (!Array.isArray(m.positions) || !m.positions.length || m.positions.some((p) => p.collateral == null || p.debt == null)) miss.push("positions");
  return miss;
}

/**
 * Run the reference simulation.
 *   market: { params: { liquidation_threshold, close_factor, liquidation_bonus, gas_cost, reserve },
 *             price_path: [p0, p1, …] (debt-asset units per collateral unit; p0 is the pre-shock price),
 *             oracle_delay_steps, depth: [{ quantity, price_fraction }] (bids, best first, price = fraction × market price),
 *             positions: [{ id, collateral, debt }] }
 * Rules per step t = 1..T (stated in the doc):
 *   oracle price o_t = p_{max(0, t − delay)}; eligible when collateral·o·LT < debt; order by health factor, then id;
 *   repay r = close_factor·debt, seize s = r·(1 + bonus)/o, capped at the collateral (then r = s·o/(1 + bonus));
 *   the seized collateral is sold into the remaining depth at p_t. If depth cannot absorb s: refused (depth_exhausted).
 *   If proceeds − gas < r: refused (unprofitable). Refusals consume nothing. Depth is not replenished in the run.
 * End: shortfall = Σ max(0, debt − collateral·p_T); reserve drawdown = min(reserve, shortfall); bad debt = the rest.
 */
export function simulate(market) {
  const missing = missingInputs(market);
  if (missing.length) return { version: REFERENCE_VERSION, state: "insufficient", missing };
  const P = Object.fromEntries(PARAMS.map((k) => [k, q(market.params[k])]));
  const path = market.price_path.map(q);
  const T = path.length - 1, delay = market.oracle_delay_steps;
  const ladder = market.depth.map((l) => ({ left: q(l.quantity), frac: q(l.price_fraction) }));
  const pos = [...market.positions].sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => ({ id: p.id, coll: q(p.collateral), debt: q(p.debt),
    first_market_eligible: null, first_oracle_eligible: null, liquidated_at: [], refused: [] }));
  const hf = (x, price) => div(mul(mul(x.coll, price), P.liquidation_threshold), x.debt);
  const below = (x, price) => cmp(mul(mul(x.coll, price), P.liquidation_threshold), x.debt) < 0;
  const liquidations = [], refusals = [];

  for (let t = 1; t <= T; t++) {
    const p = path[t], o = path[Math.max(0, t - delay)];
    for (const x of pos) if (cmp(x.debt, ZERO) > 0 && x.first_market_eligible == null && below(x, p)) x.first_market_eligible = t;
    const eligible = pos.filter((x) => cmp(x.debt, ZERO) > 0 && below(x, o))
      .sort((a, b) => cmp(hf(a, o), hf(b, o)) || (a.id < b.id ? -1 : 1));
    for (const x of eligible) {
      if (x.first_oracle_eligible == null) x.first_oracle_eligible = t;
      let r = mul(P.close_factor, x.debt), s = div(mul(r, add(ONE, P.liquidation_bonus)), o);
      if (cmp(s, x.coll) > 0) { s = x.coll; r = div(mul(s, o), add(ONE, P.liquidation_bonus)); }
      let need = s, proceeds = ZERO;
      const take = [];
      for (let i = 0; i < ladder.length && cmp(need, ZERO) > 0; i++) {
        const a = min(need, ladder[i].left);
        if (cmp(a, ZERO) > 0) { take.push([i, a]); proceeds = add(proceeds, mul(mul(a, ladder[i].frac), p)); need = sub(need, a); }
      }
      const attempt = { step: t, position: x.id, repay: str(r), seize: str(s) };
      if (cmp(need, ZERO) > 0) { refusals.push({ ...attempt, reason: "depth_exhausted", unsold: str(need) }); x.refused.push(t); continue; }
      if (cmp(sub(proceeds, P.gas_cost), r) < 0) { refusals.push({ ...attempt, reason: "unprofitable", proceeds: str(proceeds) }); x.refused.push(t); continue; }
      for (const [i, a] of take) ladder[i].left = sub(ladder[i].left, a);
      x.debt = sub(x.debt, r); x.coll = sub(x.coll, s); x.liquidated_at.push(t);
      liquidations.push({ ...attempt, proceeds: str(proceeds) });
    }
  }

  const pT = path[T];
  let shortfall = ZERO;
  for (const x of pos) shortfall = add(shortfall, max(ZERO, sub(x.debt, mul(x.coll, pT))));
  const drawdown = min(P.reserve, shortfall);
  const everEligible = pos.filter((x) => x.first_oracle_eligible != null);
  const delays = pos.filter((x) => x.liquidated_at.length && x.first_market_eligible != null).map((x) => ({ position: x.id, steps: x.liquidated_at[0] - x.first_market_eligible }));
  return {
    version: REFERENCE_VERSION, state: "computed", basis: "scenario result for the stated synthetic inputs and rules; not a probability or forecast",
    steps: T,
    results: {
      shortfall: str(shortfall), reserve_drawdown: str(drawdown), bad_debt: str(sub(shortfall, drawdown)),
      liquidations: liquidations.length, refused_attempts: refusals.length,
      positions_eligible: everEligible.length,
      positions_not_profitably_liquidatable: everEligible.filter((x) => x.refused.length).length,
      liquidation_delay_steps: delays,
      depth_remaining: ladder.map((l) => str(l.left)),
      positions_after: pos.map((x) => ({ id: x.id, collateral: str(x.coll), debt: str(x.debt) })),
    },
    // The existing single-step calculation (worker/lib/scenarios.js oracle template): breaches at the shocked price, no depth.
    baseline_single_step: { positions_breaching: market.positions.filter((p) => cmp(mul(mul(q(p.collateral), path[1]), P.liquidation_threshold), q(p.debt)) < 0).length },
    liquidations: liquidations, refusals,
  };
}

/** The synthetic reference market of docs/models/lending-liquidation.md. `over` replaces top-level fields. */
export function referenceMarket(over = {}) {
  return {
    params: { liquidation_threshold: "0.8", close_factor: "0.5", liquidation_bonus: "0.05", gas_cost: "1", reserve: "50" },
    price_path: ["100", "90", "90"], oracle_delay_steps: 0,
    depth: [{ quantity: "5", price_fraction: "0.98" }, { quantity: "3", price_fraction: "0.97" }],
    positions: [{ id: "A", collateral: "10", debt: "600" }, { id: "B", collateral: "10", debt: "750" }, { id: "C", collateral: "4", debt: "300" }],
    ...over,
  };
}

/** The five reference scenarios: R1 clears, R2 depth runs out, R3 oracle delay, R4 unprofitable, R5 missing depth. */
export const REFERENCE_SCENARIOS = Object.freeze({
  R1_all_clear: () => referenceMarket(),
  R2_depth_exhausted: () => referenceMarket({ price_path: ["100", "60", "60"] }),
  R3_oracle_delay: () => referenceMarket({ oracle_delay_steps: 1 }),
  R4_unprofitable: () => referenceMarket({ params: { ...referenceMarket().params, gas_cost: "10" } }),
  R5_missing_depth: () => referenceMarket({ depth: null }),
});
