/* Financial invariants for lending-position math (INT-046, DeFiScoring/website#1114).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * Declarative invariant specs:
 *   { id, area, sut, statement, applicability: [explicit assumptions], units,
 *     rounding, fixture, known_divergences, gen(ctx), check(input, sut, ctx) }
 * The system under test is INJECTED (no import of worker/ code: tools/intel
 * may import nothing outside tools/intel). Its shape is SUT_INTERFACE:
 *   { positionMeasures, scopeHealth, decimal: { add, sub, mul, div, cmp, round, normalize } }
 * which test/intel-financial-invariants.mjs fills from worker/lib/position-math.js,
 * worker/lib/loan-health.js and worker/lib/decimal.js.
 *
 * Expected values come from an injected numerical REFERENCE (REFERENCE_INTERFACE).
 * defaultReference below is a small exact rational oracle over BigInt that
 * shares no code with worker/lib. It is PROVISIONAL UNTIL DeFiScoring/website#1112
 * (INT-044, independent numerical references) supplies the qualified one.
 * Chain-state examples come from an injected FIXTURE SOURCE (FIXTURE_INTERFACE),
 * PROVISIONAL UNTIL DeFiScoring/website#1113 (INT-045, chain-state fixtures);
 * only synthetic sources exist today.
 *
 * A check returns true / { ok: true }, { ok: false, reason, detail },
 * { discard: true, reason } when an applicability condition is not met, or
 * { ok: true, known_divergence: "DIV-NNN", detail } for an input inside a
 * documented divergence of the system under test (see DIVERGENCES). The
 * contract is tools/intel/contracts/financial-invariants.v1.json; the test
 * fails when the two drift.
 */
import { G, formatScaled } from "./prng.js";
import { checkProperty, validateRegister } from "./property.js";

export const INVARIANTS_VERSION = "1";
export const REPORT_SCHEMA = "intel.financial-invariants.report/1";
export const AREAS = Object.freeze([
  "Shock", "Monotonicity", "Bounds", "Liquidation boundary", "Scaling", "Permutation", "Conservation",
  "Display rounding", "Protocol rounding", "Applicability", "Scope netting", "Rounding direction", "Decimal rounding",
]);
export const SUTS = Object.freeze(["position-math", "loan-health", "decimal"]);
export const SUT_INTERFACE = Object.freeze({
  positionMeasures: "function", scopeHealth: "function",
  decimal: Object.freeze({ add: "function", sub: "function", mul: "function", div: "function", cmp: "function", round: "function", normalize: "function" }),
});
export const REFERENCE_INTERFACE = Object.freeze({
  id: "string", provisional_until: "array",
  positionTotals: "function", protocolHealth: "function", scopeTotals: "function", scopeOf: "function",
});
export const FIXTURE_INTERFACE = Object.freeze({ id: "string", provisional_until: "array", synthetic: "boolean", legs: "function", positions: "function" });
export const PROVISIONAL = Object.freeze({ reference: "DeFiScoring/website#1112", fixtures: "DeFiScoring/website#1113" });

/** Documented divergences of the system under test, found by these properties. */
export const DIVERGENCES = Object.freeze({
  "DIV-002": Object.freeze({ sut: "loan-health", kind: "resolution-conservative", summary: "18-place fixed point truncates collateral products (since #850 the state compares the truncated sums, not the truncated health factor): within that resolution a scope can be reported one state worse than its exact value (breached or at_threshold for an exactly at or above position)." }),
  "DIV-003": Object.freeze({ sut: "loan-health", kind: "resolution-non-conservative", summary: "A shocked debt value is truncated (rounded down) to 18 places, so a scope breached by less than 1e-18 USD per shocked debt position can be reported at_threshold or healthy, and a shocked dust debt below 1e-18 USD becomes no_debt." }),
  "DIV-005": Object.freeze({ sut: "position-math", kind: "order", summary: "When one leg is stale and another unknown, the outcome kind (stale_input or unknown_price) is that of the first such leg in input order." }),
});

// ---------------------------------------------------------------- exact rationals (oracle)

const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
export function q(n, d = 1n) {
  if (d === 0n) throw new RangeError("q: zero denominator");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}
const DEC_RE = /^(-)?(\d+)(?:\.(\d+))?$/;
export function qDec(s) {
  const m = DEC_RE.exec(String(s));
  if (!m) throw new TypeError(`qDec: not a decimal ${JSON.stringify(s)}`);
  const f = m[3] || "";
  const n = BigInt(m[2] + f);
  return q(m[1] ? -n : n, 10n ** BigInt(f.length));
}
export const qFrac = (s) => { const [a, b] = String(s).split("/"); return q(BigInt(a), BigInt(b)); };
export const qAdd = (a, b) => q(a.n * b.d + b.n * a.d, a.d * b.d);
export const qSub = (a, b) => q(a.n * b.d - b.n * a.d, a.d * b.d);
export const qMul = (a, b) => q(a.n * b.n, a.d * b.d);
export const qDiv = (a, b) => q(a.n * b.d, a.d * b.n);
export const qCmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
export const qSum = (list) => list.reduce(qAdd, q(0n));
export const qAbs = (a) => q(a.n < 0n ? -a.n : a.n, a.d);
export const qIsZero = (a) => a.n === 0n;
export const qPow10 = (k) => (k >= 0 ? q(10n ** BigInt(k)) : q(1n, 10n ** BigInt(-k)));
export const ULP18 = q(1n, 10n ** 18n);

/** Mantissa of x at `places`, rounded by mode: half_even | half_up (away from zero) | trunc | floor | ceil. */
export function qRoundMantissa(x, places, mode = "half_even") {
  const num = x.n * 10n ** BigInt(places), den = x.d;
  let t = num / den; const r = num % den;                // trunc toward zero
  if (r === 0n) return t;
  const neg = num < 0n, ar = r < 0n ? -r : r;
  const away = () => { t += neg ? -1n : 1n; };
  if (mode === "trunc") return t;
  if (mode === "floor") { if (neg) away(); return t; }
  if (mode === "ceil") { if (!neg) away(); return t; }
  const twice = 2n * ar;
  if (twice > den || (twice === den && (mode === "half_up" || t % 2n !== 0n))) away();
  return t;
}
/** x rounded to `places`, as a decimal string with exactly that many places. */
export const qFixed = (x, places, mode = "half_even") => formatScaled(qRoundMantissa(x, places, mode), places);
export const qRound = (x, places, mode = "half_even") => q(qRoundMantissa(x, places, mode), 10n ** BigInt(places));
export const qOnGrid = (x, places) => (x.n * 10n ** BigInt(places)) % x.d === 0n;
/** Exact canonical decimal string of a terminating rational, or null. */
export function qToDecimal(x) {
  for (let p = 0; p <= 80; p++) if (qOnGrid(x, p)) return formatScaled(x.n * 10n ** BigInt(p) / x.d, p).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") || "0";
  return null;
}
const qStr = (x) => `${x.n}/${x.d}`;

// ---------------------------------------------------------------- reference (provisional until #1112)

const BASE_DECIMALS = 8, PERCENT = 10_000n, WAD = 10n ** 18n;
function shockFactor(pct) { return pct == null || pct === "" ? q(1n) : qAdd(q(1n), qDiv(qDec(pct), q(100n))); }
function legTerms(legs, shocks = {}) {
  const c = shockFactor(shocks.collateral_pct), d = shockFactor(shocks.debt_pct);
  return legs.map((l) => {
    const value = qMul(qMul(qDec(l.amount), qDec(l.price)), l.side === "collateral" ? c : d);
    const lt = l.side === "collateral" ? (shocks.lt_bps ?? l.lt_bps) : null;
    // Aave V3 skips a reserve with a zero liquidation threshold in every collateral total.
    const eligible = l.side === "collateral" && l.collateral_enabled !== false && lt !== 0;
    return { id: l.id, side: l.side, value, eligible, lt, weighted: eligible ? qMul(value, q(BigInt(lt), PERCENT)) : q(0n) };
  });
}
/** Independent exact rational reference. PROVISIONAL until DeFiScoring/website#1112. */
export const defaultReference = Object.freeze({
  id: "intel-fininv-rational/1",
  provisional_until: Object.freeze([PROVISIONAL.reference]),
  /** Exact eligible collateral, weighted collateral and debt; legs must have numeric prices. */
  positionTotals({ legs, shocks = {} }) {
    const t = legTerms(legs, shocks);
    return {
      per_leg: t,
      eligible: qSum(t.filter((x) => x.eligible).map((x) => x.value)),
      weighted: qSum(t.filter((x) => x.eligible).map((x) => x.weighted)),
      debt: qSum(t.filter((x) => x.side === "debt").map((x) => x.value)),
    };
  },
  /** Aave V3 style protocol health factor: base values truncated to 8 places, average threshold
   * truncated, percentMul and wadDiv half up. { wad, avg_lt_bps } or null when base debt is 0. */
  protocolHealth({ legs, shocks = {} }) {
    const t = legTerms(legs, shocks);
    const base = (x) => qRoundMantissa(x, BASE_DECIMALS, "trunc");
    const cBase = t.filter((x) => x.eligible).reduce((a, x) => a + base(x.value), 0n);
    const dBase = t.filter((x) => x.side === "debt").reduce((a, x) => a + base(x.value), 0n);
    const wBase = t.filter((x) => x.eligible).reduce((a, x) => a + base(x.value) * BigInt(x.lt), 0n);
    if (dBase === 0n) return null;
    const avg = cBase === 0n ? 0n : wBase / cBase;
    const pm = (cBase * avg + PERCENT / 2n) / PERCENT;
    return { wad: (pm * WAD + dBase / 2n) / dBase, avg_lt_bps: avg, base_debt: dBase };
  },
  /** Scope identity, independent of the module's scopeKey. */
  scopeOf(p) { return JSON.stringify([p.protocol, p.account_id, p.scope === "market" ? p.market : null]); },
  /** Exact per-scope totals for loan-health positions (claim ids must be unique: LH-08 covers repeats). */
  scopeTotals(positions, { shock = {} } = {}) {
    const seen = new Set(), out = new Map();
    const parse18 = (s) => (typeof s === "string" && /^-?\d+(\.\d{1,18})?$/.test(s) ? qDec(s) : null);
    for (const p of positions) {
      if (seen.has(p.claim_id)) continue;
      seen.add(p.claim_id);
      const k = this.scopeOf(p);
      if (!out.has(k)) out.set(k, { key: k, W: q(0n), D: q(0n), G: q(0n), nCol: 0, nDebt: 0, colTruncated: false, debtTruncated: false, missing: 0 });
      const s = out.get(k);
      const v = parse18(p.value_usd);
      const sh = shock[p.asset_id] == null ? q(0n) : qDec(shock[p.asset_id]);
      if (p.side === "debt") {
        if (v === null) { s.missing++; continue; }
        const dv = qMul(v, qAdd(q(1n), sh));
        s.D = qAdd(s.D, dv); s.nDebt++;
        if (!qOnGrid(dv, 18)) s.debtTruncated = true;
      } else {
        const t = parse18(p.threshold ?? "");
        if (v === null || t === null) { s.missing++; continue; }
        const sv = qMul(v, qAdd(q(1n), sh));
        s.W = qAdd(s.W, qMul(sv, t)); s.G = qAdd(s.G, sv); s.nCol++;
        if (!qOnGrid(sv, 18) || !qOnGrid(qMul(qRound(sv, 18, "trunc"), t), 18)) s.colTruncated = true;
      }
    }
    return out;
  },
});

function shapeProblems(obj, iface, at) {
  const p = [];
  for (const [k, t] of Object.entries(iface)) {
    const v = obj?.[k];
    if (t && typeof t === "object") p.push(...shapeProblems(v, t, `${at}.${k}`));
    else if (t === "array" ? !Array.isArray(v) : typeof v !== t) p.push(`${at}.${k} must be ${t}`);
  }
  return p;
}
export const validateSut = (sut) => shapeProblems(sut, SUT_INTERFACE, "sut");
export function validateReference(ref) {
  const p = shapeProblems(ref, REFERENCE_INTERFACE, "reference");
  if (Array.isArray(ref?.provisional_until) && ref.provisional_until.length && !ref.provisional_until.includes(PROVISIONAL.reference)) p.push(`reference.provisional_until must name ${PROVISIONAL.reference} until it lands`);
  return p;
}
/** A chain-state fixture source: { id, provisional_until, synthetic, legs(), positions() }. Provisional until #1113. */
export function validateFixtureSource(src) {
  const p = shapeProblems(src, FIXTURE_INTERFACE, "fixtures");
  if (p.length) return p;
  if (!src.provisional_until.includes(PROVISIONAL.fixtures)) p.push(`fixtures.provisional_until must name ${PROVISIONAL.fixtures}`);
  if (src.synthetic !== true) p.push("fixtures.synthetic must be true until chain-state fixtures are admitted (#1113)");
  for (const [i, x] of src.legs().entries()) if (!Array.isArray(x?.legs)) p.push(`fixtures.legs()[${i}].legs must be an array`);
  for (const [i, x] of src.positions().entries()) if (!Array.isArray(x?.positions)) p.push(`fixtures.positions()[${i}].positions must be an array`);
  return p;
}

// ---------------------------------------------------------------- generators

const shockPct = (n) => (n === 0 ? "0" : `-${formatScaled(BigInt(n), 4)}`);     // 0 .. -100, 4 places
const amountGen = G.decimal({ maxInt: 9, maxScale: 18, edges: ["0", "1", "1" + "0".repeat(30), "0.000000000000000001", "0.00000001"] });
const priceGen = G.decimal({ maxInt: 6, maxScale: 8, positive: true, edges: ["1", "0.00000001", "100000000"] });
const ltGen = G.int(0, 10_000, { edges: [5000, 8000, 8250, 9999] });
const statusGen = (pNon) => G.weighted([[1 - pNon, G.constant("observed")], [pNon / 2, G.constant("stale")], [pNon / 2, G.constant("unknown")]]);

/** Legs: 1–3 collateral and 0–2 debt legs; `nonObserved` is the chance a leg is stale or unknown. */
export function legsGen({ nonObserved = 0.02, minDebt = 0 } = {}) {
  const status = statusGen(nonObserved);
  const nc = G.int(1, 3), nd = G.int(minDebt, 2), enabled = G.weighted([[9, G.constant(true)], [1, G.constant(false)]]);
  return (rnd) => {
    const legs = [];
    for (let i = 0, n = nc(rnd); i < n; i++) {
      const l = { id: `c${i}`, side: "collateral", amount: amountGen(rnd), price: priceGen(rnd), price_status: status(rnd), lt_bps: ltGen(rnd) };
      if (!enabled(rnd)) l.collateral_enabled = false;
      legs.push(l);
    }
    for (let i = 0, n = nd(rnd); i < n; i++) legs.push({ id: `d${i}`, side: "debt", amount: amountGen(rnd), price: priceGen(rnd), price_status: status(rnd) });
    return legs;
  };
}
/** A percentage with 4 places in [lo, hi] (integers), boundary-biased toward lo, hi and 0. */
export function pctGen(lo, hi, edges = []) {
  return G.map(G.int(lo * 10_000, hi * 10_000, { edges: [0, ...edges.map((e) => e * 10_000)] }), (n) => (n === 0 ? "0" : `${n < 0 ? "-" : ""}${formatScaled(BigInt(Math.abs(n)), 4)}`));
}
/** Hypothetical shocks: collateral_pct in [-100, 50], debt_pct in [-50, 100], lt_bps override in [0, 10000]; each present independently. */
export function shocksGen() {
  const c = pctGen(-100, 50, [-15, -20, -25]), d = pctGen(-50, 100, [10]), lt = G.int(0, 10_000, { edges: [6400, 8000] });
  return (rnd) => {
    const s = {};
    if (rnd() < 0.7) s.collateral_pct = c(rnd);
    if (rnd() < 0.6) s.debt_pct = d(rnd);
    if (rnd() < 0.4) s.lt_bps = lt(rnd);
    return s;
  };
}
/**
 * Legs, with a boundary mode that adds a debt leg making debt exactly equal to, one step above or one step below
 * weighted collateral. opts.shocks (a shocks generator) makes the input hypothetical; the boundary leg is then sized
 * under the shocks (skipped when its amount does not terminate).
 */
export function positionGen(ref = defaultReference, opts = {}) {
  const legs = legsGen(opts);
  const mode = G.weighted([[5, G.constant("free")], [2, G.constant("at")], [1, G.constant("above")], [1, G.constant("below")]]);
  return (rnd) => {
    const shocks = opts.shocks ? opts.shocks(rnd) : {};
    const out = { legs: legs(rnd), shocks, basis: opts.shocks ? "hypothetical" : "observed", mode: mode(rnd) };
    if (out.mode !== "free" && out.legs.every((l) => l.price_status === "observed")) {
      const t = ref.positionTotals(out);
      const scale = Math.max(1, (qToDecimal(t.weighted)?.split(".")[1] ?? "").length);
      const step = qPow10(-scale);
      const target = out.mode === "at" ? t.weighted : out.mode === "above" ? qAdd(t.weighted, step) : qSub(t.weighted, step);
      const dF = shockFactor(shocks.debt_pct);
      const amt = qIsZero(dF) ? q(-1n) : qDiv(qSub(target, t.debt), dF);
      const a = qCmp(amt, q(0n)) >= 0 ? qToDecimal(amt) : null;
      if (a != null) out.legs.push({ id: "dB", side: "debt", amount: a, price: "1", price_status: "observed" });
    }
    return out;
  };
}

/**
 * The outcome positionMeasures should return, from its documented input rules, computed independently:
 * basis, then "any shock on an observed basis" (a shock is any provided value, 0 included), then the
 * lt_bps override range, then each leg in order (duplicate id, side and non-negative amount, unknown
 * price, stale price, positive price, collateral threshold in [0, 10000]), then no legs, then shock
 * factors below zero. { outcome, reason?, leg? }.
 */
export function expectedOutcome({ legs = [], shocks = {}, basis = "observed" } = {}) {
  const DEC_NN = /^(0|[1-9]\d*)(\.\d+)?$/;
  if (!["observed", "hypothetical", "historical"].includes(basis)) return { outcome: "invalid_input", reason: "basis" };
  const present = (v) => v != null && v !== "";
  if (["collateral_pct", "debt_pct", "lt_bps"].some((k) => present(shocks[k])) && basis === "observed") return { outcome: "invalid_input", reason: "shocked_result_must_be_hypothetical" };
  if (present(shocks.lt_bps) && !(Number.isInteger(shocks.lt_bps) && shocks.lt_bps >= 0 && shocks.lt_bps <= 10_000)) return { outcome: "invalid_input", reason: "lt_bps_shock" };
  const ids = new Set();
  for (const l of legs) {
    if (ids.has(l.id)) return { outcome: "duplicate_input", leg: l.id };
    ids.add(l.id);
    if (!["collateral", "debt"].includes(l.side) || typeof l.amount !== "string" || !DEC_NN.test(l.amount)) return { outcome: "invalid_input", leg: l.id };
    if (l.price_status === "unknown" || l.price == null) return { outcome: "unknown_price", leg: l.id };
    if (l.price_status === "stale") return { outcome: "stale_input", leg: l.id };
    if (l.price_status !== "observed") return { outcome: "invalid_input", reason: "price_status", leg: l.id };
    if (typeof l.price !== "string" || !DEC_NN.test(l.price) || qIsZero(qDec(l.price))) return { outcome: "invalid_input", leg: l.id };
    if (l.side === "collateral" && !(Number.isInteger(l.lt_bps) && l.lt_bps >= 0 && l.lt_bps <= 10_000)) return { outcome: "invalid_input", leg: l.id };
  }
  if (!legs.length) return { outcome: "no_position" };
  if (qCmp(shockFactor(shocks.collateral_pct), q(0n)) < 0 || qCmp(shockFactor(shocks.debt_pct), q(0n)) < 0) return { outcome: "invalid_input", reason: "shock_below_minus_100" };
  return { outcome: "computed" };
}

const LH_SCOPES = [
  { protocol: "lend-x", account_id: "acct_A", scope: "account" },
  { protocol: "lend-x", account_id: "acct_B", scope: "account" },
  { protocol: "iso-y", account_id: "acct_A", scope: "market", market: "m1" },
  { protocol: "iso-y", account_id: "acct_A", scope: "market", market: "m2" },
  { protocol: "iso-y", account_id: "acct_B", scope: "market", market: "m1" },
];
const lhValue = G.decimal({ maxInt: 7, maxScale: 18, edges: ["0", "1", "0.000000000000000001", "9999999.999999999999999999"] });
const lhValueShort = G.decimal({ maxInt: 7, maxScale: 14, edges: ["0", "1", "0.00000000000001"] });
const lhThreshold = G.map(G.int(0, 10_000, { edges: [8000, 10_000, 1] }), (n) => formatScaled(BigInt(n), 4));
const lhShock = (deep) => G.map(G.int(0, deep ? 10_000 : 5_000, { edges: [10_000, 1500] }), (n) => (n === 0 ? "0" : `-${formatScaled(BigInt(n), 4)}`));
const lhSmall = G.map(G.bigint(1n, 10n ** 14n - 1n, { edges: [10n ** 13n] }), (n) => formatScaled(n, 14));
const lhSubUlpShock = G.weighted([[1, G.constant("-0.000000000000000001")], [1, G.map(G.bigint(1n, 10n ** 18n - 1n), (n) => `-${formatScaled(n, 18)}`)]]);

/**
 * Loan-health positions over 1–3 scopes.
 *   mode: "free" | "boundary" (adds per scope a debt equal to, or one 1e-18 step around, exact weighted collateral)
 *   shocks: "none" | "collateral" | "both"; subUlp: draw 18-place values so products truncate
 */
export function scopesGen(ref = defaultReference, { mode = "free", shocks = "none", subUlp = false, missing = 0, small = false } = {}) {
  const nScopes = G.int(1, 3), nCol = G.int(1, 2), nDebt = G.int(0, 2), scopePick = G.pick(LH_SCOPES);
  const colAsset = G.pick(["ast_c0", "ast_c1", "ast_c2"]), debtAsset = G.pick(["ast_d0", "ast_d1"]);
  const boundary = G.pick(["at", "at", "floor", "ceil", "plus", "minus"]);
  // small: values below 1 with at most 14 places, so 4-place thresholds never truncate and debt stays below 1.
  const valGen = small ? lhSmall : subUlp ? G.decimal({ maxInt: 3, minScale: 18, maxScale: 18, positive: true }) : mode === "boundary" ? lhValueShort : lhValue;
  const tGen = subUlp ? G.map(G.int(1, 9999), (n) => formatScaled(BigInt(n), 4)) : lhThreshold;
  return (rnd) => {
    let id = 0;
    const positions = [], shock = {};
    const used = new Set();
    for (let s = 0, n = nScopes(rnd); s < n; s++) {
      const sc = scopePick(rnd);
      const k = ref.scopeOf(sc);
      if (used.has(k)) continue;
      used.add(k);
      const mine = [];
      for (let i = 0, m = nCol(rnd); i < m; i++) mine.push({ claim_id: `p${id++}`, ...sc, side: "collateral", asset_id: colAsset(rnd), value_usd: valGen(rnd), threshold: tGen(rnd) });
      for (let i = 0, m = nDebt(rnd); i < m; i++) mine.push({ claim_id: `p${id++}`, ...sc, side: "debt", asset_id: debtAsset(rnd), value_usd: valGen(rnd) });
      positions.push(...mine);
    }
    if (shocks !== "none") for (const a of ["ast_c0", "ast_c1", "ast_c2"]) if (rnd() < 0.5) shock[a] = lhShock(true)(rnd);
    if (shocks === "both") for (const a of ["ast_d0", "ast_d1"]) if (rnd() < 0.5) shock[a] = subUlp ? lhSubUlpShock(rnd) : lhShock(false)(rnd);
    if (mode === "boundary") {
      for (const [k, t] of ref.scopeTotals(positions, { shock })) {
        if (t.missing) continue;
        const how = boundary(rnd);
        const target = how === "at" ? t.W : how === "floor" ? qRound(t.W, 18, "floor") : how === "ceil" ? qRound(t.W, 18, "ceil")
          : how === "plus" ? qAdd(qRound(t.W, 18, "floor"), ULP18) : qSub(qRound(t.W, 18, "ceil"), ULP18);
        const amt = qSub(target, t.D);
        if (!qOnGrid(amt, 18) || qCmp(amt, q(0n)) < 0) continue;
        const sc = JSON.parse(k);
        positions.push({ claim_id: `p${id++}`, protocol: sc[0], account_id: sc[1], scope: sc[2] == null ? "account" : "market", ...(sc[2] == null ? {} : { market: sc[2] }), side: "debt", asset_id: "ast_dB", value_usd: qFixed(amt, 18) });
      }
    }
    if (missing) for (const p of positions) if (rnd() < missing) { if (p.side === "debt" || rnd() < 0.5) p.value_usd = rnd() < 0.5 ? null : "1.0000000000000000001"; else delete p.threshold; }
    return { positions, shock, keys: positions.map(() => rnd()) };
  };
}

/**
 * One scope where collateral (threshold 1, below 1 USD, at most 14 places) equals the unshocked debt value and
 * the debt is shocked by a tiny negative amount: exactly healthy by less than one 18-place step relative to debt.
 * The case that separates "debt rounded down" (the module) from "debt rounded up".
 */
export function mirrorGen() {
  const shock = G.weighted([[2, G.constant("-0.000000000000000001")], [1, lhSubUlpShock]]);
  return (rnd) => {
    const c = lhSmall(rnd);
    const sc = { protocol: "lend-x", account_id: "acct_A", scope: "account" };
    const positions = [{ claim_id: "p0", ...sc, side: "collateral", asset_id: "ast_c0", value_usd: c, threshold: "1" }, { claim_id: "p1", ...sc, side: "debt", asset_id: "ast_d0", value_usd: c }];
    return { positions, shock: { ast_d0: shock(rnd) }, keys: [rnd(), rnd()] };
  };
}

// ---------------------------------------------------------------- check helpers

const fail = (reason, detail = null) => ({ ok: false, reason, detail });
const discard = (reason) => ({ discard: true, reason });
const PASS = { ok: true };
const divergence = (id, detail = null) => ({ ok: true, known_divergence: id, detail });
const RANK_PM = { below: 0, at: 1, above: 2 };
const RANK_LH = { breached: 0, at_threshold: 1, healthy: 2 };

/** Call positionMeasures; any throw is a failure. */
function measure(sut, args) {
  try { return { r: sut.positionMeasures(args) }; } catch (e) { return { err: fail(`positionMeasures threw ${e?.name}: ${e?.message}`) }; }
}
/** The protocol HF against the reference: null, with its reason, exactly when the base debt is 0. */
function protocolMismatch(hf, p) {
  if (!p) return hf.protocol_wad === null && hf.protocol_reason === "debt_below_base_unit" ? null : { got: [hf.protocol_wad, hf.protocol_reason], want: [null, "debt_below_base_unit"] };
  return hf.protocol_wad === p.wad.toString() && hf.protocol_reason === undefined ? null : { got: [hf.protocol_wad, hf.protocol_reason], want: [p.wad.toString()] };
}
/** Measure, or the early result (discard / divergence / failure) when not applicable. */
function computed(sut, ref, args, { needDebt = false } = {}) {
  const m = measure(sut, args);
  if (m.err) return { early: m.err };
  if (m.r.outcome !== "computed") {
    const want = expectedOutcome(args);
    if (want.outcome === "computed") return { early: fail(`a valid input was not computed (${m.r.outcome}${m.r.reason ? ": " + m.r.reason : ""})`, { outcome: m.r.outcome, reason: m.r.reason, leg: m.r.leg }) };
    return { early: discard(`outcome:${m.r.outcome}`) };
  }
  if (needDebt && !m.r.health_factor.defined) return { early: discard("no_debt") };
  return { r: m.r };
}
const eqQ = (s, x) => qCmp(qDec(s), x) === 0;
const AGG = (r) => ({ outcome: r.outcome, eligible: r.eligible_collateral, weighted: r.weighted_collateral, debt: r.debt, buffer: r.buffer, ltv: r.ltv, wt: r.weighted_threshold, hf: r.health_factor, relation: r.relation });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const withAmounts = (legs, f) => legs.map((l) => ({ ...l, amount: f(l.amount, l) }));
const scaleStr = (s, k) => qToDecimal(qMul(qDec(s), qPow10(k)));

/** Exact display under the module's documented rule. Rounding twice (to 8 places, then 2) fails: it was DIV-001. An HF below 1 never displays as 1 (`belowOne`). */
function displayCheck(label, shown, exact, factor, belowOne = false) {
  const rounded = qFixed(qMul(exact, factor), 2), want = belowOne && qCmp(exact, q(1n)) < 0 && rounded === "1.00" ? "0.99" : rounded;
  if (shown === want) return null;
  return { fail: { label, shown, want, exact: qStr(exact) } };
}

/** Compare a reported loan-health state with the exact relation; DIV-002/003 inside the documented resolution. */
function lhStateCheck(scope, t) {
  const c = qCmp(t.W, t.D);
  const exact = c < 0 ? "breached" : c === 0 ? "at_threshold" : "healthy";
  if (scope.state === exact) return null;
  const gap = qAbs(qSub(t.W, t.D));
  const truncTol = q(BigInt(2 * t.nCol));            // collateral truncation only: debt truncation never makes a state worse
  const within = (x) => qCmp(gap, qMul(x, ULP18)) <= 0;
  const rr = RANK_LH[scope.state], re = RANK_LH[exact];
  const detail = { scope: scope.scope, reported: scope.state, exact, W: qStr(t.W), D: qStr(t.D) };
  // A positive exact debt that truncation turned into zero (dust below one 18-place step per shocked debt).
  if (scope.state === "no_debt") return t.debtTruncated && qCmp(t.D, qMul(q(BigInt(t.nDebt)), ULP18)) <= 0 ? { divergence: ["DIV-003", detail] } : { fail: detail };
  if (rr === undefined) return { fail: detail };
  if (rr < re) {
    const divRes = scope.state === "at_threshold" && exact === "healthy" && qCmp(gap, qAdd(qMul(t.D, ULP18), t.colTruncated ? qMul(truncTol, ULP18) : q(0n))) <= 0;
    if ((t.colTruncated && within(truncTol)) || divRes) return { divergence: ["DIV-002", detail] };
  } else if (t.debtTruncated && within(q(BigInt(t.nDebt)))) return { divergence: ["DIV-003", detail] };
  return { fail: detail };
}
function lhScopesCheck(res, totals, onlyIf = () => true) {
  let div = null;
  const tags = new Set();
  for (const s of res.scopes) {
    const t = totals.get(JSON.stringify([s.protocol, s.account_id, s.market]));
    if (!t) return fail("a reported scope is not in the reference", s.scope);
    if (t.missing || qIsZero(t.D) || !onlyIf(t)) continue;
    const x = lhStateCheck(s, t);
    if (x?.fail) return fail("state differs from the exact relation", x.fail);
    if (x?.divergence) div ??= x.divergence;
    else tags.add(`state:${s.state}`);
  }
  return div ? divergence(div[0], div[1]) : pass([...tags]);
}

// ---------------------------------------------------------------- the invariants

const PM_BUDGETS = Object.freeze({ "outcome:stale_input": 0.1, "outcome:unknown_price": 0.1, no_debt: 0.2 });
const relTag = (r) => (r.relation === "at" ? ["relation:at", "hf:1"] : [`relation:${r.relation}`]);
const pass = (tags = []) => (tags.length ? { ok: true, tags } : PASS);
/** Boundary-biased legs with positive debt (positionGen's at / one-step modes), without the boundary debt being sized under a shock. */
const boundaryLegs = (ref) => G.map(positionGen(ref, { minDebt: 1 }), (x) => x.legs);
const PM_APPLIES = [
  "outcome is computed: every leg observed, prices positive, ids unique (unknown_price, stale_input, invalid_input, duplicate_input and no_position cases are discarded, but only when expectedOutcome agrees the input is not valid: a valid input that is not computed FAILS)",
  "shock percentages have at most 16 decimal places (the module rounds the shock factor to 18 places)",
];

export const INVARIANTS = Object.freeze([
  {
    id: "PM-01", area: "Shock", sut: "position-math",
    statement: "The health factor is non-increasing as the collateral price shock deepens, and the relation to the threshold never improves.",
    applicability: [...PM_APPLIES, "debt is positive", "both shocks lie in [-100%, 0%] and only collateral is shocked", "basis is hypothetical"],
    units: "shock in percent; HF dimensionless", rounding: "exact fractions compared", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ legs: boundaryLegs(ctx.reference), a: G.weighted([[1, G.constant(0)], [3, G.int(0, 1_000_000, { edges: [200_000, 1_000_000] })]]), b: G.int(0, 1_000_000, { edges: [150_000, 250_000] }) }),
    check(x, sut, { reference: ref }) {
      const [sh, dp] = [Math.min(x.a, x.b), Math.max(x.a, x.b)];
      const A = computed(sut, ref, { legs: x.legs, basis: "hypothetical", shocks: { collateral_pct: shockPct(sh) } }, { needDebt: true });
      if (A.early) return A.early;
      const B = computed(sut, ref, { legs: x.legs, basis: "hypothetical", shocks: { collateral_pct: shockPct(dp) } }, { needDebt: true });
      if (B.early) return B.early;
      if (qCmp(qFrac(B.r.health_factor.exact), qFrac(A.r.health_factor.exact)) > 0) return fail("HF rose under a deeper shock", { shallow: shockPct(sh), deep: shockPct(dp), hf: [A.r.health_factor.exact, B.r.health_factor.exact] });
      if (RANK_PM[B.r.relation] > RANK_PM[A.r.relation]) return fail("relation improved under a deeper shock", [A.r.relation, B.r.relation]);
      return pass(relTag(A.r));
    },
  },
  {
    id: "PM-02", area: "Monotonicity", sut: "position-math",
    statement: "The health factor is non-decreasing in any collateral amount and non-increasing in any debt amount.",
    applicability: [...PM_APPLIES, "debt is positive before and after", "only one leg amount changes, by a positive amount"],
    units: "amounts in asset units; HF dimensionless", rounding: "exact fractions compared", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ legs: boundaryLegs(ctx.reference), index: G.int(0, 5), extra: G.decimal({ maxInt: 6, maxScale: 18, positive: true, edges: ["0.000000000000000001", "1"] }) }),
    check(x, sut, { reference: ref }) {
      const i = x.index % x.legs.length;
      const A = computed(sut, ref, { legs: x.legs }, { needDebt: true });
      if (A.early) return A.early;
      const legs = x.legs.map((l, j) => (j === i ? { ...l, amount: qToDecimal(qAdd(qDec(l.amount), qDec(x.extra))) } : l));
      const B = computed(sut, ref, { legs }, { needDebt: true });
      if (B.early) return B.early;
      const c = qCmp(qFrac(B.r.health_factor.exact), qFrac(A.r.health_factor.exact));
      if (x.legs[i].side === "collateral" ? c < 0 : c > 0) return fail(`HF moved the wrong way when ${x.legs[i].side} leg ${x.legs[i].id} grew`, { before: A.r.health_factor.exact, after: B.r.health_factor.exact });
      return pass(relTag(A.r));
    },
  },
  {
    id: "PM-03", area: "Bounds", sut: "position-math",
    statement: "0 ≤ weighted collateral ≤ eligible collateral; the weighted threshold lies in [0, 1]; LTV = debt / eligible ≥ 0; buffer = weighted − debt; HF = weighted / debt; each ratio is defined exactly when its denominator is positive.",
    applicability: [...PM_APPLIES],
    units: "base currency; ratios dimensionless", rounding: "exact", fixture: "legs", known_divergences: [],
    gen: (ctx) => positionGen(ctx.reference),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, x);
      if (A.early) return A.early;
      const r = A.r, E = qDec(r.eligible_collateral), W = qDec(r.weighted_collateral), D = qDec(r.debt), Z = q(0n);
      if (qCmp(W, Z) < 0 || qCmp(W, E) > 0 || qCmp(D, Z) < 0) return fail("weighted collateral outside [0, eligible] or negative debt", AGG(r));
      if (!eqQ(r.buffer, qSub(W, D))) return fail("buffer is not weighted − debt", AGG(r));
      if (r.ltv.defined !== !qIsZero(E) || r.weighted_threshold.defined !== !qIsZero(E)) return fail("LTV / threshold definedness", AGG(r));
      if (r.ltv.defined) {
        if (qCmp(qFrac(r.ltv.exact), qDiv(D, E)) !== 0) return fail("LTV is not debt / eligible", AGG(r));
        const wt = qFrac(r.weighted_threshold.exact);
        if (qCmp(wt, Z) < 0 || qCmp(wt, q(1n)) > 0 || qCmp(wt, qDiv(W, E)) !== 0) return fail("weighted threshold outside [0, 1] or not weighted / eligible", AGG(r));
      }
      if (r.health_factor.defined !== !qIsZero(D)) return fail("HF definedness", AGG(r));
      if (r.health_factor.defined && qCmp(qFrac(r.health_factor.exact), qDiv(W, D)) !== 0) return fail("HF is not weighted / debt", AGG(r));
      return PASS;
    },
  },
  {
    id: "PM-04", area: "Liquidation boundary", sut: "position-math",
    statement: "The position is below the threshold (liquidatable, HF < 1) if and only if exact weighted collateral < exact debt; at iff equal; above iff greater, including at the exact boundary.",
    applicability: [...PM_APPLIES, "debt is positive", "the expectation is computed by the injected reference from the inputs, not from the module's outputs"],
    units: "base currency", rounding: "exact; displays are not consulted", fixture: "legs", known_divergences: [],
    gen: (ctx) => positionGen(ctx.reference, { minDebt: 1 }),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, x, { needDebt: true });
      if (A.early) return A.early;
      const t = ref.positionTotals(x);
      const c = qCmp(t.weighted, t.debt), want = c < 0 ? "below" : c === 0 ? "at" : "above";
      if (A.r.relation !== want) return fail("relation differs from the exact reference", { relation: A.r.relation, want, W: qStr(t.weighted), D: qStr(t.debt), mode: x.mode });
      const hf = qFrac(A.r.health_factor.exact);
      if ((qCmp(hf, q(1n)) < 0) !== (want === "below") || (qCmp(hf, q(1n)) === 0) !== (want === "at")) return fail("HF < 1 does not coincide with below", { hf: A.r.health_factor.exact, want });
      return pass(relTag(A.r));
    },
  },
  {
    id: "PM-05", area: "Scaling", sut: "position-math",
    statement: "Results are invariant to how a value is written: moving k decimal places between amount and price, appending trailing zeros, or rescaling every price by 10^m leaves HF, LTV, weighted threshold, relation and displays unchanged (amount totals scale by 10^m).",
    applicability: [...PM_APPLIES, "the protocol (Aave base-currency) fields are excluded under price rescaling: 8-place base truncation is unit dependent by design", "k in [1, 10], m in [-4, 4]"],
    units: "base currency and asset units", rounding: "exact", fixture: null, known_divergences: [],
    gen: () => G.record({ legs: legsGen({ minDebt: 0 }), k: G.int(1, 10), m: G.int(-4, 4) }),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, { legs: x.legs });
      if (A.early) return A.early;
      const shifted = x.legs.map((l) => ({ ...l, amount: scaleStr(l.amount, x.k), price: scaleStr(l.price, -x.k) }));
      const B = computed(sut, ref, { legs: shifted });
      if (B.early) return B.early.discard ? fail("shifting decimals changed applicability", B.early) : B.early;
      if (!same(AGG(A.r), AGG(B.r))) return fail(`moving ${x.k} places from price to amount changed the result`, { a: AGG(A.r), b: AGG(B.r) });
      const padded = x.legs.map((l) => ({ ...l, amount: l.amount.includes(".") ? l.amount + "00" : l.amount + ".00", price: l.price.includes(".") ? l.price + "0" : l.price + ".0" }));
      const C = computed(sut, ref, { legs: padded });
      if (C.early) return C.early.discard ? fail("trailing zeros changed applicability", C.early) : C.early;
      if (!same(AGG(A.r), AGG(C.r))) return fail("trailing zeros changed the result", { a: AGG(A.r), c: AGG(C.r) });
      if (x.m !== 0) {
        const D = computed(sut, ref, { legs: x.legs.map((l) => ({ ...l, price: scaleStr(l.price, x.m) })) });
        if (D.early) return D.early.discard ? fail("price rescaling changed applicability", D.early) : D.early;
        const k = qPow10(x.m), ra = A.r, rd = D.r;
        const unitless = (r) => ({ ltv: r.ltv, wt: r.weighted_threshold, relation: r.relation, hf: r.health_factor.defined ? { exact: r.health_factor.exact, display: r.health_factor.display } : r.health_factor });
        if (!same(unitless(ra), unitless(rd))) return fail(`rescaling prices by 10^${x.m} changed a ratio`, { a: unitless(ra), d: unitless(rd) });
        for (const f of ["eligible_collateral", "weighted_collateral", "debt", "buffer"]) if (!eqQ(rd[f], qMul(qDec(ra[f]), k))) return fail(`${f} did not scale by 10^${x.m}`, [ra[f], rd[f]]);
      }
      return PASS;
    },
  },
  {
    id: "PM-06", area: "Permutation", sut: "position-math",
    statement: "Every aggregate (totals, LTV, threshold, HF exact, display and protocol values, relation) is invariant to the order of the legs.",
    applicability: ["legs have unique ids", "for non-computed outcomes only the outcome kind is compared; the reported leg id is the first offending leg in input order (documented)", "DIV-005: with both stale and unknown legs the outcome kind depends on order; accepted only when each order reports stale_input or unknown_price for its own first stale-or-unknown leg"],
    units: "-", rounding: "exact", fixture: null, known_divergences: ["DIV-005"],
    gen: () => G.record({ legs: legsGen({ nonObserved: 0.05 }), keys: G.array(G.int(0, 1_000_000), { min: 5, max: 5 }) }),
    check(x, sut, { reference: ref }) {
      const perm = x.legs.map((l, i) => [x.keys[i] ?? i, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, i]) => x.legs[i]);
      const A = measure(sut, { legs: x.legs }), B = measure(sut, { legs: perm });
      if (A.err || B.err) return A.err || B.err;
      if (A.div || B.div) return A.div || B.div;
      const a = A.r, b = B.r;
      if (a.outcome !== b.outcome) {
        // DIV-005 only: each outcome is stale_input / unknown_price for the FIRST stale-or-unknown leg of its own order.
        const firstBad = (legs) => { const f = legs.find((l) => l.price_status !== "observed" || l.price == null); return f && { outcome: f.price == null || f.price_status === "unknown" ? "unknown_price" : "stale_input", leg: f.id }; };
        const ea = firstBad(x.legs), eb = firstBad(perm);
        const matches = (r, e) => e && r.outcome === e.outcome && r.leg === e.leg;
        if (matches(a, ea) && matches(b, eb)) return divergence("DIV-005", [a.outcome, b.outcome]);
        return fail("outcome depends on leg order", { a: [a.outcome, a.leg ?? a.reason], b: [b.outcome, b.leg ?? b.reason], expected: [ea, eb] });
      }
      if (a.outcome !== "computed") return PASS;
      if (!same(AGG(a), AGG(b))) return fail("aggregates depend on leg order", { a: AGG(a), b: AGG(b) });
      const byId = (r) => [...r.per_leg].sort((p, s) => (p.id < s.id ? -1 : 1));
      if (!same(byId(a), byId(b))) return fail("per-leg values depend on leg order");
      return PASS;
    },
  },
  {
    id: "PM-07", area: "Conservation", sut: "position-math",
    statement: "Weighted collateral equals the sum of per-leg weighted values, eligible collateral the sum of eligible leg values and debt the sum of debt leg values, each equal to the reference Σ amount × price × shock (× threshold); disabled collateral and collateral with a zero threshold contribute nothing.",
    applicability: [...PM_APPLIES],
    units: "base currency", rounding: "exact", fixture: "legs", known_divergences: [],
    gen: (ctx) => positionGen(ctx.reference),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, x);
      if (A.early) return A.early;
      const r = A.r, t = ref.positionTotals(x);
      const sumOf = (rows) => qSum(rows.map((l) => qDec(l)));
      if (!eqQ(r.weighted_collateral, t.weighted) || qCmp(sumOf(r.per_leg.filter((l) => l.eligible).map((l) => l.weighted)), t.weighted) !== 0) return fail("weighted collateral is not conserved", { got: r.weighted_collateral, want: qToDecimal(t.weighted) });
      if (!eqQ(r.eligible_collateral, t.eligible) || qCmp(sumOf(r.per_leg.filter((l) => l.eligible).map((l) => l.value)), t.eligible) !== 0) return fail("eligible collateral is not conserved", { got: r.eligible_collateral, want: qToDecimal(t.eligible) });
      if (!eqQ(r.debt, t.debt) || qCmp(sumOf(r.per_leg.filter((l) => l.side === "debt").map((l) => l.value)), t.debt) !== 0) return fail("debt is not conserved", { got: r.debt, want: qToDecimal(t.debt) });
      for (const [i, l] of r.per_leg.entries()) {
        const want = t.per_leg[i];
        if (l.id !== want.id || l.eligible !== want.eligible || !eqQ(l.value, want.value) || !eqQ(l.weighted, want.weighted)) return fail(`leg ${l.id} value, eligibility or weight differs from the reference`, { got: l, want: { eligible: want.eligible, value: qToDecimal(want.value) } });
      }
      return PASS;
    },
  },
  {
    id: "PM-08", area: "Display rounding", sut: "position-math",
    statement: "Displays are the exact value rounded half even to two places (HF) or two places of percent (LTV, threshold), rounded once; an HF below 1 never displays as 1.00, it displays as 0.99; display rounding never decides the relation, which follows the exact comparison.",
    applicability: PM_APPLIES,
    units: "HF dimensionless; LTV and threshold in percent", rounding: "half even, 2 places", fixture: "legs", known_divergences: [],
    gen: (ctx) => positionGen(ctx.reference),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, x);
      if (A.early) return A.early;
      const r = A.r, t = ref.positionTotals(x);
      const checks = [];
      if (r.health_factor.defined) checks.push(displayCheck("hf", r.health_factor.display, qDiv(t.weighted, t.debt), q(1n), true));
      if (r.ltv.defined) checks.push(displayCheck("ltv", r.ltv.display_pct, qDiv(t.debt, t.eligible), q(100n)));
      if (r.weighted_threshold.defined) checks.push(displayCheck("threshold", r.weighted_threshold.display_pct, qDiv(t.weighted, t.eligible), q(100n)));
      const bad = checks.find((c) => c?.fail);
      if (bad) return fail("a display is not the correctly rounded exact value", bad.fail);
      if (r.health_factor.defined) {
        const c = qCmp(t.weighted, t.debt);
        if (r.relation !== (c < 0 ? "below" : c === 0 ? "at" : "above")) return fail("relation does not follow the exact comparison", { relation: r.relation, display: r.health_factor.display });
      }
      return PASS;
    },
  },
  {
    id: "PM-09", area: "Protocol rounding", sut: "position-math",
    statement: "The protocol health factor equals the Aave V3 style reference: base values truncated to 8 places, average threshold truncated, percentMul and wadDiv half up.",
    applicability: [...PM_APPLIES, "debt is positive", "the reference rounding is the injected one, provisional until DeFiScoring/website#1112 qualifies it against the protocol source"],
    units: "WAD (1e18) and basis points", rounding: "trunc 8 places; half up (percentMul, wadDiv)", fixture: "legs", known_divergences: [],
    gen: (ctx) => positionGen(ctx.reference, { minDebt: 1 }),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, x, { needDebt: true });
      if (A.early) return A.early;
      const p = ref.protocolHealth(x);
      const bad = protocolMismatch(A.r.health_factor, p);
      if (bad) return fail("protocol HF differs from the reference", bad);
      if (p && A.r.health_factor.protocol_avg_lt_bps !== Number(p.avg_lt_bps)) return fail("protocol average threshold differs from the reference", { got: A.r.health_factor.protocol_avg_lt_bps, want: Number(p.avg_lt_bps) });
      return PASS;
    },
  },
  {
    id: "PM-10", area: "Applicability", sut: "position-math",
    statement: "A stale or unknown price is never computed through: the outcome is stale_input or unknown_price for the first such leg in input order, with no health factor, ratio or relation.",
    applicability: ["at least one leg is stale, unknown or has no price; all other fields valid"],
    units: "-", rounding: "-", fixture: null, known_divergences: [],
    gen: () => G.chain(G.record({ legs: legsGen({ nonObserved: 0.3 }), which: G.int(0, 4), how: G.pick(["stale", "unknown", "null"]) }), (x) => () => {
      const i = x.which % x.legs.length;
      return { legs: x.legs.map((l, j) => (j === i ? (x.how === "null" ? { ...l, price: null, price_status: "observed" } : { ...l, price_status: x.how }) : l)) };
    }),
    check(x, sut, { reference: ref }) {
      const m = measure(sut, x);
      if (m.err) return m.err;
      const r = m.r;
      const first = x.legs.find((l) => l.price_status !== "observed" || l.price == null);
      const want = first.price_status === "stale" && first.price != null ? "stale_input" : "unknown_price";
      if (r.outcome !== want || r.leg !== first.id) return fail("a stale or unknown input was not reported as such", { outcome: r.outcome, leg: r.leg, want, first: first.id });
      if ("health_factor" in r || "ltv" in r || "relation" in r) return fail("a non-computed outcome carries measures");
      return PASS;
    },
  },
  {
    id: "PM-11", area: "Shock", sut: "position-math",
    statement: "Under any hypothetical collateral, debt and threshold shock, each leg's value, eligibility and weight, the eligible, weighted and debt totals, the exact HF and the protocol HF equal the reference computed from the inputs and shocks; a shock of exactly -100% is valid.",
    applicability: ["basis hypothetical; every leg observed and valid (expectedOutcome is computed, otherwise discarded)", "collateral_pct in [-100, 50], debt_pct in [-50, 100], lt_bps override in [0, 10000], each present independently", "shock percentages have 4 decimal places (the module rounds the shock factor to 18 places)", "fixture examples: the #791 table at -15%, -20%, -25%, -15% with +10% debt, and a 64% threshold"],
    units: "percent shocks; base currency; HF dimensionless; WAD", rounding: "exact; protocol HF as PM-09", fixture: null, known_divergences: [],
    examples: [["-15"], ["-20"], ["-25"], ["-15", "10"], [null, null, 6400]].map(([c, d, lt]) => ({
      legs: [{ id: "weth", side: "collateral", amount: "12500", price: "1", price_status: "observed", lt_bps: 8000 }, { id: "usdc", side: "debt", amount: "8000", price: "1", price_status: "observed" }],
      basis: "hypothetical", shocks: { ...(c ? { collateral_pct: c } : {}), ...(d ? { debt_pct: d } : {}), ...(lt != null ? { lt_bps: lt } : {}) },
    })),
    gen: (ctx) => positionGen(ctx.reference, { nonObserved: 0, shocks: shocksGen() }),
    check(x, sut, { reference: ref }) {
      const want = expectedOutcome(x);
      if (want.outcome !== "computed") return discard(`expected:${want.outcome}`);
      const m = measure(sut, x);
      if (m.err) return m.err;
      const r = m.r;
      if (r.outcome !== "computed") return fail("a valid shocked input was not computed", { outcome: r.outcome, reason: r.reason, shocks: x.shocks });
      const t = ref.positionTotals(x);
      for (const [i, l] of r.per_leg.entries()) {
        const w = t.per_leg[i];
        if (l.id !== w.id || l.eligible !== w.eligible || l.lt_bps !== w.lt || !eqQ(l.value, w.value) || !eqQ(l.weighted, w.weighted)) return fail(`leg ${l.id} under shock differs from the reference`, { got: { value: l.value, weighted: l.weighted, lt: l.lt_bps }, want: { value: qToDecimal(w.value), weighted: qToDecimal(w.weighted), lt: w.lt }, shocks: x.shocks });
      }
      if (!eqQ(r.eligible_collateral, t.eligible) || !eqQ(r.weighted_collateral, t.weighted) || !eqQ(r.debt, t.debt)) return fail("shocked totals differ from the reference", { got: [r.eligible_collateral, r.weighted_collateral, r.debt], want: [qToDecimal(t.eligible), qToDecimal(t.weighted), qToDecimal(t.debt)], shocks: x.shocks });
      if (r.health_factor.defined !== !qIsZero(t.debt)) return fail("HF definedness under shock", { hf: r.health_factor, debt: qToDecimal(t.debt) });
      if (r.health_factor.defined) {
        if (qCmp(qFrac(r.health_factor.exact), qDiv(t.weighted, t.debt)) !== 0) return fail("shocked HF differs from the reference", { got: r.health_factor.exact, shocks: x.shocks });
        const bad = protocolMismatch(r.health_factor, ref.protocolHealth(x));
        if (bad) return fail("shocked protocol HF differs from the reference", bad);
      }
      const k = Object.keys(x.shocks).sort().join("+") || "none";
      return pass([`shocks:${k}`, ...(r.health_factor.defined ? relTag(r) : [])]);
    },
  },
  {
    id: "PM-12", area: "Shock", sut: "position-math",
    statement: "The health factor is non-increasing as the debt shock rises and non-decreasing as the threshold override rises.",
    applicability: [...PM_APPLIES, "debt is positive", "debt_pct in [-50, 100]; lt_bps override in [0, 10000]; basis hypothetical; one shock varied at a time"],
    units: "percent and basis points; HF dimensionless", rounding: "exact fractions compared", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ legs: boundaryLegs(ctx.reference), d1: G.int(-500_000, 1_000_000, { edges: [0, 100_000] }), d2: G.int(-500_000, 1_000_000, { edges: [0] }), l1: G.int(0, 10_000, { edges: [6400, 8000] }), l2: G.int(0, 10_000) }),
    check(x, sut, { reference: ref }) {
      const pct = (n) => (n === 0 ? "0" : `${n < 0 ? "-" : ""}${formatScaled(BigInt(Math.abs(n)), 4)}`);
      const hfAt = (shocks) => { const A = computed(sut, ref, { legs: x.legs, basis: "hypothetical", shocks }, { needDebt: true }); return A.early ? A : { hf: qFrac(A.r.health_factor.exact), r: A.r }; };
      const [dl, dh] = [Math.min(x.d1, x.d2), Math.max(x.d1, x.d2)], [ll, lh] = [Math.min(x.l1, x.l2), Math.max(x.l1, x.l2)];
      const a = hfAt({ debt_pct: pct(dl) }); if (a.early) return a.early;
      const b = hfAt({ debt_pct: pct(dh) }); if (b.early) return b.early;
      if (qCmp(b.hf, a.hf) > 0) return fail("HF rose with a larger debt shock", { low: pct(dl), high: pct(dh), hf: [a.r.health_factor.exact, b.r.health_factor.exact] });
      const c = hfAt({ lt_bps: ll }); if (c.early) return c.early;
      const d = hfAt({ lt_bps: lh }); if (d.early) return d.early;
      if (qCmp(d.hf, c.hf) < 0) return fail("HF fell with a higher threshold override", { low: ll, high: lh, hf: [c.r.health_factor.exact, d.r.health_factor.exact] });
      return pass(qCmp(b.hf, a.hf) < 0 ? ["debt_strict"] : []);
    },
  },
  {
    id: "PM-13", area: "Applicability", sut: "position-math",
    statement: "The outcome is the one the documented input rules give (expectedOutcome): a valid input is computed; a duplicate id, an empty position, a shock on an observed basis, an unknown basis, a threshold outside [0, 10000], a negative amount, a price of zero or below, a price status that is none of the three known ones, a shock below -100% and an out-of-range threshold override are each refused with their own outcome, reason or leg.",
    applicability: ["every leg observed (stale and unknown prices are PM-10)", "exactly one rule is broken per generated case, chosen from a fixed list of kinds"],
    units: "-", rounding: "-", fixture: null, known_divergences: [],
    gen: () => {
      const legs = legsGen({ nonObserved: 0 }), sh = shocksGen();
      const kind = G.pick(["valid", "valid_hypothetical", "historical", "duplicate", "empty", "observed_with_shock", "bad_basis", "lt_out_of_range", "lt_edge", "negative_amount", "zero_amount", "price_not_positive", "price_status_unknown", "shock_below", "shock_floor", "lt_shock_zero_observed", "lt_shock_out_of_range"]);
      const nonEmpty = (s) => (Object.keys(s).length ? s : { collateral_pct: "-10" });
      return (rnd) => {
        const k = kind(rnd);
        const x = { legs: legs(rnd), shocks: {}, basis: "observed", kind: k };
        const at = (arr) => Math.floor(rnd() * arr.length);
        const cols = x.legs.filter((l) => l.side === "collateral");
        const pick = (arr) => arr[at(arr)];
        switch (k) {
          case "valid_hypothetical": x.shocks = nonEmpty(sh(rnd)); x.basis = pick(["hypothetical", "historical"]); break;
          case "historical": x.basis = "historical"; break;
          case "duplicate": { const i = at(x.legs); const j = i + 1 + Math.floor(rnd() * (x.legs.length - i)); x.legs.splice(j, 0, { ...x.legs[i], side: pick(["collateral", "debt"]), lt_bps: 8000 }); break; }
          case "empty": x.legs = []; break;
          case "observed_with_shock": x.shocks = nonEmpty(sh(rnd)); break;
          case "bad_basis": x.basis = pick(["simulated", "", "Observed"]); break;
          case "lt_out_of_range": pick(cols).lt_bps = pick([-1, 10_001, 20_000, 80.5]); break;
          case "lt_edge": pick(cols).lt_bps = pick([0, 10_000]); break;
          case "negative_amount": { const l = pick(x.legs); l.amount = /^0(\.0*)?$/.test(l.amount) ? "-1" : `-${l.amount}`; break; }
          case "zero_amount": pick(x.legs).amount = pick(["0", "0.000"]); break;
          case "price_not_positive": pick(x.legs).price = pick(["0", "0.00", "-1"]); break;
          case "price_status_unknown": pick(x.legs).price_status = pick(["retracted", "", "Observed", null]); break;
          case "shock_below": x.basis = "hypothetical"; x.shocks = pick([{ collateral_pct: "-100.0001" }, { debt_pct: "-150" }]); break;
          case "shock_floor": x.basis = "hypothetical"; x.shocks = pick([{ collateral_pct: "-100" }, { debt_pct: "-100" }, { collateral_pct: "-100", debt_pct: "-100" }]); break;
          case "lt_shock_zero_observed": x.shocks = { lt_bps: 0 }; break;
          case "lt_shock_out_of_range": x.basis = "hypothetical"; x.shocks = { lt_bps: pick([-1, 10_001, 15_000, 80.5]) }; break;
          default: break;
        }
        return x;
      };
    },
    check(x, sut, { reference: ref }) {
      const args = { legs: x.legs, shocks: x.shocks, basis: x.basis };
      const want = expectedOutcome(args);
      const m = measure(sut, args);
      if (m.err) return m.err;
      const r = m.r;
      const ok = r.outcome === want.outcome && (want.leg === undefined || r.leg === want.leg) && (want.reason === undefined || r.reason === want.reason);
      if (ok) return pass([`outcome:${want.outcome}`]);
      return fail(`outcome is not the documented one (${x.kind})`, { got: { outcome: r.outcome, reason: r.reason, leg: r.leg }, want });
    },
  },
  {
    id: "PM-14", area: "Bounds", sut: "position-math",
    statement: "Debt counts in full whatever a debt leg's collateral_enabled says: setting it to false on every debt leg changes no total, ratio or relation.",
    applicability: [...PM_APPLIES, "debt is positive", "only collateral_enabled of debt legs differs between the two runs"],
    units: "USD; HF dimensionless", rounding: "exact values compared", fixture: null, known_divergences: [],
    gen: () => G.record({ legs: legsGen({ minDebt: 1 }) }),
    check(x, sut, { reference: ref }) {
      const A = computed(sut, ref, { legs: x.legs }, { needDebt: true });
      if (A.early) return A.early;
      const B = measure(sut, { legs: x.legs.map((l) => (l.side === "debt" ? { ...l, collateral_enabled: false } : l)) });
      if (B.err) return B.err;
      for (const f of ["outcome", "relation", "debt", "eligible_collateral", "weighted_collateral", "buffer"]) if (!same(A.r[f], B.r[f])) return fail(`${f} depends on collateral_enabled of a debt leg`, [A.r[f], B.r[f]]);
      for (const f of ["health_factor", "ltv"]) if (!same(A.r[f], B.r[f])) return fail(`${f} depends on collateral_enabled of a debt leg`, [A.r[f]?.exact, B.r[f]?.exact]);
      return PASS;
    },
  },
  {
    id: "LH-01", area: "Liquidation boundary", sut: "loan-health",
    statement: "Per scope, the state is breached iff exact weighted collateral < exact debt, at_threshold iff equal, healthy iff greater, including at the exact boundary.",
    applicability: ["values and thresholds have at most 18 decimal places (more is treated as a missing price by the module)", "the scope has no missing price and positive debt", "no shocks (LH-02 covers shocked, sub-step values)", "DIV-002: a state one step worse than exact within the 18-place fixed-point resolution is a known divergence"],
    units: "USD", rounding: "exact reference; module truncates to 18 places", fixture: "positions", known_divergences: ["DIV-002"],
    gen: (ctx) => G.weighted([[3, scopesGen(ctx.reference, { mode: "boundary" })], [1, scopesGen(ctx.reference, { mode: "boundary", small: true })]]),
    check(x, sut, { reference: ref }) {
      return lhScopesCheck(sut.scopeHealth(x.positions, { shock: x.shock }), ref.scopeTotals(x.positions, { shock: x.shock }));
    },
  },
  {
    id: "LH-02", area: "Rounding direction", sut: "loan-health",
    statement: "Fixed-point rounding is conservative, except DIV-003 (shocked debt truncated down): an exactly breached scope is never reported at_threshold or healthy, and rounding never reports a scope better than its exact state; a worse state is accepted only within the collateral truncation and HF resolution of DIV-002.",
    applicability: ["values with 18 decimal places and thresholds with 4, so products fall below the 18-place step; one case in four is a single exactly healthy scope below 1 USD whose only rounding is a tiny debt shock (mirrorGen)", "collateral and debt shocks allowed; shocked assets are drawn independently", "DIV-003: a better-than-exact state caused only by truncating a shocked debt, within one step per shocked debt, is a known divergence", "DIV-002 as LH-01"],
    units: "USD", rounding: "module: trunc at 18 places for every product and the HF", fixture: null, known_divergences: ["DIV-002", "DIV-003"],
    gen: (ctx) => G.weighted([[3, scopesGen(ctx.reference, { mode: "boundary", shocks: "both", subUlp: true })], [1, mirrorGen()]]),
    check(x, sut, { reference: ref }) {
      return lhScopesCheck(sut.scopeHealth(x.positions, { shock: x.shock }), ref.scopeTotals(x.positions, { shock: x.shock }));
    },
  },
  {
    id: "LH-03", area: "Scope netting", sut: "loan-health",
    statement: "No netting across collateral scopes: there is one result per (protocol, account, isolated market) scope, each scope's result equals its result computed alone, and no cross-scope health factor is produced.",
    applicability: ["claim ids are unique", "scope identity comes from the reference (protocol, account, market when scope is market), not from the module's key"],
    units: "USD", rounding: "-", fixture: "positions", known_divergences: [],
    gen: (ctx) => scopesGen(ctx.reference, { shocks: "collateral" }),
    check(x, sut, { reference: ref }) {
      const res = sut.scopeHealth(x.positions, { shock: x.shock });
      const keys = new Set(x.positions.map((p) => ref.scopeOf(p)));
      if (res.scopes.length !== keys.size) return fail("scope count differs from distinct protocol/account/market scopes", { got: res.scopes.map((s) => s.scope), want: [...keys] });
      if (Object.keys(res).sort().join() !== "conflicting_claims,duplicate_claims,scopes,unidentified") return fail("an extra (possibly cross-scope) field appeared", Object.keys(res));
      for (const k of keys) {
        const alone = sut.scopeHealth(x.positions.filter((p) => ref.scopeOf(p) === k), { shock: x.shock }).scopes;
        const inAll = res.scopes.filter((s) => JSON.stringify([s.protocol, s.account_id, s.market]) === k);
        if (alone.length !== 1 || inAll.length !== 1 || !same(alone[0], inAll[0])) return fail("a scope's result depends on other scopes", { scope: k, alone, inAll });
      }
      return PASS;
    },
  },
  {
    id: "LH-04", area: "Shock", sut: "loan-health",
    statement: "Per scope, a deeper collateral price shock never raises the health factor and never improves the state, and under any shock the reported gross collateral, weighted collateral and debt are the reference's shocked values to the cent.",
    applicability: ["the deepened asset is held only as collateral (a shock also moves debt in the same asset, which can raise HF; that case is excluded)", "collateral shocks in [-100%, 0%], debt shocks in [-50%, 0%] on other assets", "no missing price", "USD totals within half a cent plus (2·collateral + debt + 1) × 1e-18 of the exact shocked values"],
    units: "shock as a fraction; HF dimensionless; USD", rounding: "4-place HF compared (monotone rounding preserves order); USD half up to 2 places", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ base: scopesGen(ctx.reference, { shocks: "both" }), asset: G.pick(["ast_c0", "ast_c1", "ast_c2"]), a: G.int(0, 10_000, { edges: [10_000, 1500] }), b: G.int(0, 10_000, { edges: [2000] }) }),
    check(x, sut, { reference: ref }) {
      const sh = (n) => (n === 0 ? "0" : `-${formatScaled(BigInt(n), 4)}`);
      const [s, d] = [Math.min(x.a, x.b), Math.max(x.a, x.b)];
      const shockA = { ...x.base.shock, [x.asset]: sh(s) }, shockB = { ...x.base.shock, [x.asset]: sh(d) };
      const A = sut.scopeHealth(x.base.positions, { shock: shockA }).scopes, B = sut.scopeHealth(x.base.positions, { shock: shockB }).scopes;
      for (const [scopes, shock] of [[A, shockA], [B, shockB]]) {
        const totals = ref.scopeTotals(x.base.positions, { shock });
        for (const sc of scopes) {
          const t = totals.get(JSON.stringify([sc.protocol, sc.account_id, sc.market]));
          if (!t || t.missing) continue;
          const tol = qAdd(q(5n, 1000n), qMul(q(BigInt(2 * t.nCol + t.nDebt + 1)), ULP18));
          for (const [f, want] of [["known_collateral_usd", t.G], ["weighted_collateral_usd", t.W], ["known_debt_usd", t.D]]) {
            if (qCmp(qAbs(qSub(qDec(sc[f]), want)), tol) > 0) return fail(`${f} is not the shocked reference value`, { scope: sc.scope, shock, got: sc[f], want: qFixed(want, 6) });
          }
        }
      }
      let strict = 0;
      for (const [i, a] of A.entries()) {
        const b = B[i];
        if (a.state === "unknown" || a.state === "no_debt") { if (b.state !== a.state) return fail("a shock changed unknown/no_debt", [a, b]); continue; }
        if (RANK_LH[b.state] > RANK_LH[a.state] || qCmp(qDec(b.health_factor), qDec(a.health_factor)) > 0) return fail("a deeper collateral shock improved a scope", { scope: a.scope, shallow: [sh(s), a.state, a.health_factor], deep: [sh(d), b.state, b.health_factor] });
        if (qCmp(qDec(b.weighted_collateral_usd), qDec(a.weighted_collateral_usd)) < 0) strict++;
      }
      return pass(strict ? ["strictly_lower"] : []);
    },
  },
  {
    id: "LH-05", area: "Display rounding", sut: "loan-health",
    statement: "The 4-place HF and 2-place deficit/buffer are within half a display step (plus the fixed-point resolution) of the exact values, except that a breached scope never displays an HF of 1.0000 or a deficit of 0.00: it displays 0.9999 and 0.01; the display is consistent with the state (breached ⇒ HF < 1.0000, healthy ⇒ HF ≥ 1.0000); a deficit is shown only for breached scopes and a buffer only for at_threshold or healthy ones.",
    applicability: ["the scope has no missing price and positive debt", "tolerance adds (2·collateral + debt positions) × 1e-18 / debt for 18-place truncation"],
    units: "HF dimensionless; USD", rounding: "half even, 4 places HF; half up (away from zero), 2 places USD", fixture: "positions", known_divergences: [],
    gen: (ctx) => G.weighted([[1, scopesGen(ctx.reference, { shocks: "collateral" })], [1, scopesGen(ctx.reference, { mode: "boundary" })]]),
    check(x, sut, { reference: ref }) {
      const res = sut.scopeHealth(x.positions, { shock: x.shock }), totals = ref.scopeTotals(x.positions, { shock: x.shock });
      for (const s of res.scopes) {
        // A deficit is shown exactly for breached scopes, a buffer exactly for at_threshold and healthy ones.
        const wantDeficit = s.state === "breached", wantBuffer = s.state === "at_threshold" || s.state === "healthy";
        if ((s.deficit_usd != null) !== wantDeficit || (s.buffer_usd != null) !== wantBuffer) return fail("deficit/buffer presence does not match the state", { scope: s.scope, state: s.state, deficit: s.deficit_usd, buffer: s.buffer_usd });
        const t = totals.get(JSON.stringify([s.protocol, s.account_id, s.market]));
        if (!t || t.missing || qIsZero(t.D) || s.health_factor == null) continue;
        const res18 = qMul(q(BigInt(2 * t.nCol + t.nDebt + 1)), ULP18);
        const tolHf = qAdd(q(5n, 100_000n), qDiv(res18, t.D)), tolUsd = qAdd(q(5n, 1000n), res18);
        const hf = qDec(s.health_factor), exact = qDiv(t.W, t.D);
        const nearest = s.state === "breached" && s.health_factor === "0.9999" ? q(1n) : hf; // the one display that is not the nearest
        if (qCmp(qAbs(qSub(hf, exact)), tolHf) > 0 && qCmp(qAbs(qSub(nearest, exact)), tolHf) > 0) return fail("HF display is more than half a step from the exact HF", { scope: s.scope, display: s.health_factor, exact: qFixed(exact, 8) });
        if (s.state === "breached" && (qCmp(hf, q(1n)) >= 0 || qIsZero(qDec(s.deficit_usd)))) return fail("breached but HF displays 1 or more, or the deficit 0", s);
        if (s.state === "healthy" && qCmp(hf, q(1n)) < 0) return fail("healthy but HF displays below 1", s);
        const gap = qSub(t.D, t.W), shown = s.deficit_usd ?? (s.buffer_usd == null ? null : `-${s.buffer_usd}`.replace(/^--/, ""));
        const least = s.deficit_usd === "0.01" ? q(0n) : null; // nor is this one
        if (shown != null && qCmp(qAbs(qSub(qDec(shown), gap)), tolUsd) > 0 && !(least && qCmp(qAbs(qSub(least, gap)), tolUsd) <= 0)) return fail("deficit/buffer is more than half a cent from exact", { scope: s.scope, shown, exact: qFixed(gap, 8) });
      }
      return PASS;
    },
  },
  {
    id: "LH-06", area: "Permutation", sut: "loan-health",
    statement: "scopeHealth is invariant to the order of positions.",
    applicability: ["claim ids are unique (LH-08 covers repeated ids, also in any order)"],
    units: "-", rounding: "-", fixture: null, known_divergences: [],
    gen: (ctx) => scopesGen(ctx.reference, { shocks: "both" }),
    check(x, sut) {
      const perm = x.positions.map((p, i) => [x.keys[i], i]).sort((a, b) => a[0] - b[0]).map(([, i]) => x.positions[i]);
      const a = sut.scopeHealth(x.positions, { shock: x.shock }), b = sut.scopeHealth(perm, { shock: x.shock });
      return same(a, b) ? PASS : fail("result depends on position order");
    },
  },
  {
    id: "LH-07", area: "Applicability", sut: "loan-health",
    statement: "A scope with a missing price or threshold is unknown with no health factor and counts every missing input; scopes without missing inputs are unaffected.",
    applicability: ["missing means value_usd null or with more than 18 decimals, or a collateral threshold absent"],
    units: "-", rounding: "-", fixture: "positions", known_divergences: [],
    gen: (ctx) => scopesGen(ctx.reference, { missing: 0.25 }),
    check(x, sut, { reference: ref }) {
      const res = sut.scopeHealth(x.positions, { shock: x.shock }), totals = ref.scopeTotals(x.positions, { shock: x.shock });
      for (const s of res.scopes) {
        const t = totals.get(JSON.stringify([s.protocol, s.account_id, s.market]));
        if (!t) return fail("a reported scope is not in the reference", s.scope);
        if (t.missing) {
          if (s.state !== "unknown" || s.health_factor !== null || s.missing_prices !== t.missing) return fail("a scope with missing inputs is not unknown", { scope: s.scope, state: s.state, missing: [s.missing_prices, t.missing] });
        } else if (s.state === "unknown" || s.missing_prices !== 0) return fail("a complete scope was reported unknown", s);
      }
      return PASS;
    },
  },
  {
    id: "LH-08", area: "Scope netting", sut: "loan-health",
    statement: "A claim is counted once, whatever the order: rows that agree on scope, side, value and threshold count once and the repeats are listed in duplicate_claims; when rows with one claim id disagree, every scope any of them names is unknown with no health factor and the id is listed in conflicting_claims. Scopes the repeated claim does not touch are unchanged.",
    applicability: ["copies are inserted among the originals in a random order, sometimes in another scope or with another value", "portfolioLoans (portfolio ranking and the suppressed cross-scope HF) is outside the injected interface and not covered"],
    units: "USD", rounding: "-", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ base: scopesGen(ctx.reference, { shocks: "collateral" }), picks: G.array(G.int(0, 50), { min: 1, max: 3 }), moves: G.array(G.pick([false, true]), { min: 3, max: 3 }), values: G.array(lhValue, { min: 3, max: 3 }), exact: G.array(G.pick([false, true]), { min: 3, max: 3 }), at: G.array(G.int(0, 50), { min: 3, max: 3 }) }),
    check(x, sut, { reference: ref }) {
      const ps = x.base.positions;
      if (!ps.length) return discard("no positions");
      const copies = x.picks.map((n, i) => ({ ...ps[n % ps.length], ...(x.exact[i] ? {} : { value_usd: x.values[i] }), ...(!x.exact[i] && x.moves[i] ? { account_id: "acct_Z", protocol: "lend-z", scope: "account" } : {}) }));
      const mixed = [...ps];
      copies.forEach((c, i) => mixed.splice(x.at[i] % (mixed.length + 1), 0, c));
      const got = sut.scopeHealth(mixed, { shock: x.base.shock }), want = sut.scopeHealth(ps, { shock: x.base.shock });
      // Written from the rule: two rows agree when they differ in nothing a loan is computed from.
      const agree = (a, b) => ref.scopeOf(a) === ref.scopeOf(b) && a.side === b.side && qCmp(qDec(a.value_usd), qDec(b.value_usd)) === 0
        && (a.side === "debt" || qCmp(qDec(a.threshold), qDec(b.threshold)) === 0);
      const byId = new Map();
      for (const p of mixed) byId.set(p.claim_id, [...(byId.get(p.claim_id) ?? []), p]);
      const conflicts = [...byId].filter(([, rows]) => rows.some((r) => !agree(r, rows[0])));
      const repeats = [...byId].filter(([id, rows]) => rows.length > 1 && !conflicts.some(([c]) => c === id)).flatMap(([id, rows]) => rows.slice(1).map(() => id));
      const touched = new Set(conflicts.flatMap(([, rows]) => rows.map((r) => ref.scopeOf(r))));
      if (!same([...got.conflicting_claims].sort(), conflicts.map(([id]) => id).sort())) return fail("conflicting_claims is not the set of ids whose rows disagree", { got: got.conflicting_claims });
      if (!same([...got.duplicate_claims].sort(), repeats.sort())) return fail("duplicate_claims does not list every exact repeat", { got: got.duplicate_claims });
      const keyOf = (s) => JSON.stringify([s.protocol, s.account_id, s.market]);
      const seen = new Set(got.scopes.map(keyOf));
      for (const k of [...touched, ...want.scopes.map(keyOf)]) if (!seen.has(k)) return fail("a scope named by a row is missing from the result", { scope: k });
      for (const s of got.scopes) {
        if (touched.has(keyOf(s))) { if (s.state !== "unknown" || s.health_factor !== null) return fail("a scope with a disputed claim is not unknown", s); }
        else if (!same(s, want.scopes.find((w) => keyOf(w) === keyOf(s)))) return fail("a repeated claim id changed a scope it does not touch", s);
      }
      return PASS;
    },
  },
  {
    id: "LH-09", area: "Applicability", sut: "loan-health",
    statement: "An out-of-domain input is never computed through: a negative value, a threshold outside [0, 1] or a shock below -100% makes its scope unknown with no health factor, deficit or buffer, counts as one missing input and adds nothing to the known totals; other scopes are unaffected.",
    applicability: ["exactly one position (or one asset's shock) of an otherwise complete input is out of domain", "a shock below -100% applies to every position of that asset, so each of them counts as missing", "a value of zero, a threshold of exactly 0 or 1 and a shock of exactly -100% are in domain and must be computed"],
    units: "USD", rounding: "-", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ base: scopesGen(ctx.reference), index: G.int(0, 50), kind: G.pick(["value", "threshold_above", "threshold_below", "shock", "edge"]), v: G.pick(["-0.000000000000000001", "-1", "-250.5"]), t: G.pick(["1.000000000000000001", "1.5", "80"]), sh: G.pick(["-1.000000000000000001", "-1.5", "-100"]) }),
    check(x, sut) {
      const ps = x.base.positions;
      const col = ps.map((p, i) => i).filter((i) => ps[i].side === "collateral");
      if (!ps.length || !col.length) return discard("no collateral");
      const i = x.kind.startsWith("threshold") ? col[x.index % col.length] : x.index % ps.length, p = ps[i];
      const swap = (patch) => ps.map((o, j) => (j === i ? { ...o, ...patch } : o));
      const clean = sut.scopeHealth(ps, {});
      if (x.kind === "edge") {
        const j = col[x.index % col.length];
        for (const [patch, shock] of [[{ value_usd: "0" }, {}], [{ threshold: "0" }, {}], [{ threshold: "1" }, {}], [{}, { [ps[j].asset_id]: "-1" }]]) {
          const r = sut.scopeHealth(ps.map((o, k) => (k === j ? { ...o, ...patch } : o)), { shock });
          if (r.scopes.some((s) => s.state === "unknown" || s.missing_prices !== 0)) return fail("an in-domain edge value was refused", { patch, shock });
        }
        return pass(["domain:edge"]);
      }
      const bad = x.kind === "value" ? swap({ value_usd: x.v }) : x.kind === "threshold_above" ? swap({ threshold: x.t }) : x.kind === "threshold_below" ? swap({ threshold: x.v }) : ps;
      const hit = (o, j) => (x.kind === "shock" ? o.asset_id === p.asset_id : j === i);
      const got = sut.scopeHealth(bad, x.kind === "shock" ? { shock: { [p.asset_id]: x.sh } } : {});
      const rest = sut.scopeHealth(ps.filter((o, j) => !hit(o, j)), {});
      const key = (s) => JSON.stringify([s.protocol, s.account_id, s.market]);
      const idOf = (o) => JSON.stringify([o.protocol, o.account_id, o.scope === "market" ? o.market : null]);
      for (const s of got.scopes) {
        const n = ps.filter((o, j) => hit(o, j) && idOf(o) === key(s)).length;
        if (!n) { if (!same(s, clean.scopes.find((c) => c.scope === s.scope))) return fail("another scope changed", s.scope); continue; }
        if (s.state !== "unknown" || s.health_factor !== null || s.deficit_usd !== null || s.buffer_usd !== null || s.missing_prices !== n) return fail(`an out-of-domain ${x.kind} was computed through`, { state: s.state, hf: s.health_factor, missing: s.missing_prices, want: n });
        const k = rest.scopes.find((c) => c.scope === s.scope);
        for (const f of ["known_debt_usd", "known_collateral_usd", "weighted_collateral_usd"]) if (s[f] !== (k ? k[f] : "0.00")) return fail(`${f} includes the out-of-domain position`, [s[f], k?.[f]]);
      }
      return pass([`domain:${x.kind}`]);
    },
  },
  {
    id: "LH-10", area: "Shock", sut: "loan-health",
    statement: "A claim reported under several assets takes the worst shock named for any of them, whichever row comes first: the lowest for collateral, the highest for debt. A repeat whose threshold differs is a dispute: the claim is listed in conflicting_claims and its scope is unknown.",
    applicability: ["one claim is repeated under a second asset; no other position uses either asset", "shocks in [-100%, 100%]; the case where only one of the two assets is shocked is drawn too"],
    units: "USD; shock as a fraction", rounding: "-", fixture: null, known_divergences: [],
    gen: (ctx) => G.record({ base: scopesGen(ctx.reference), index: G.int(0, 50), a: G.int(-10_000, 10_000, { edges: [0, -1500] }), b: G.int(-10_000, 10_000, { edges: [0, 1500] }), one: G.weighted([[3, G.constant(false)], [1, G.constant(true)]]), before: G.pick([false, true]), dispute: G.weighted([[3, G.constant(false)], [1, G.constant(true)]]) }),
    check(x, sut, { reference: ref }) {
      const ps = x.base.positions;
      if (!ps.length) return discard("no positions");
      const i = x.index % ps.length, p = { ...ps[i], asset_id: "ast_r1" };
      const text = (n) => `${n < 0 ? "-" : ""}${formatScaled(BigInt(Math.abs(n)), 4)}`;
      const dispute = x.dispute && p.side === "collateral";
      const twin = { ...p, asset_id: "ast_r2", ...(dispute ? { threshold: qCmp(qDec(p.threshold), q(0n)) === 0 ? "0.5" : "0" } : {}) };
      const put = (...rows) => [...ps.slice(0, i), ...rows, ...ps.slice(i + 1)];
      const got = sut.scopeHealth(put(...(x.before ? [twin, p] : [p, twin])), { shock: { ast_r1: text(x.a), ...(x.one ? {} : { ast_r2: text(x.b) }) } });
      const worst = x.one ? x.a : p.side === "debt" ? Math.max(x.a, x.b) : Math.min(x.a, x.b);
      const want = sut.scopeHealth(put(p), { shock: { ast_r1: text(worst) } });
      const mine = (s) => JSON.stringify([s.protocol, s.account_id, s.market]) === ref.scopeOf(p);
      if (dispute) {
        const s = got.scopes.find(mine);
        if (!got.conflicting_claims.includes(p.claim_id) || s?.state !== "unknown" || s.health_factor !== null) return fail("two thresholds for one claim are not a dispute", { conflicting: got.conflicting_claims, state: s?.state });
        return pass(["repeat:dispute"]);
      }
      if (!same(got.scopes, want.scopes)) return fail("a claim known under two assets did not take the worst shock", { side: p.side, shocks: [x.a, x.one ? null : x.b], got: got.scopes.find(mine), want: want.scopes.find(mine) });
      return pass([`repeat:${p.side}`]);
    },
  },
  {
    id: "DEC-01", area: "Decimal rounding", sut: "decimal",
    statement: "div(a, b, s) is a / b rounded half even to s places, exactly.",
    applicability: ["b ≠ 0", "scale s in [0, 20]", "a, b canonical decimal strings (no exponent)"],
    units: "-", rounding: "half even", fixture: null, known_divergences: [],
    gen: () => G.record({
      a: G.map(G.record({ v: G.decimal({ maxInt: 6, maxScale: 6, edges: ["1", "3", "5", "0.5", "25"] }), neg: G.pick([false, true]) }), ({ v, neg }) => (neg && v !== "0" ? "-" + v : v)),
      b: G.map(G.record({ v: G.decimal({ maxInt: 4, maxScale: 4, positive: true, edges: ["2", "4", "8", "0.2", "0.04", "3"] }), neg: G.pick([false, true]) }), ({ v, neg }) => (neg ? "-" + v : v)),
      s: G.int(0, 20, { edges: [2, 8, 18] }),
    }),
    check(x, sut) {
      if (qIsZero(qDec(x.b))) return discard("b = 0");
      const got = sut.decimal.div(x.a, x.b, x.s), want = qRound(qDiv(qDec(x.a), qDec(x.b)), x.s);
      return qCmp(qDec(got), want) === 0 ? PASS : fail("div is not correctly rounded half even", { got, want: qFixed(want, x.s) });
    },
  },
  {
    id: "DEC-02", area: "Decimal rounding", sut: "decimal",
    statement: "add, sub, mul are exact; cmp is the sign of a − b; round(a, s) is half even; normalize keeps the value and drops trailing zeros.",
    applicability: ["canonical decimal strings (no exponent, no leading zeros)", "scale s in [0, 20]"],
    units: "-", rounding: "half even for round(); none otherwise", fixture: null, known_divergences: [],
    gen: () => {
      const sd = G.map(G.record({ v: G.decimal({ maxInt: 20, maxScale: 20, edges: ["0", "0.5", "2.5", "1.25"] }), neg: G.pick([false, true]) }), ({ v, neg }) => (neg && !/^0(\.0*)?$/.test(v) ? "-" + v : v));
      return G.record({ a: sd, b: sd, s: G.int(0, 20, { edges: [1, 2] }) });
    },
    check(x, sut) {
      const D = sut.decimal, a = qDec(x.a), b = qDec(x.b);
      if (!eqQ(D.add(x.a, x.b), qAdd(a, b)) || !eqQ(D.sub(x.a, x.b), qSub(a, b)) || !eqQ(D.mul(x.a, x.b), qMul(a, b))) return fail("add/sub/mul not exact");
      if (D.cmp(x.a, x.b) !== qCmp(a, b)) return fail("cmp is not the sign of a − b");
      if (!eqQ(D.round(x.a, x.s), qRound(a, x.s))) return fail("round is not half even", { got: D.round(x.a, x.s), want: qFixed(qRound(a, x.s), x.s) });
      const n = D.normalize(x.a);
      if (!eqQ(n, a) || (/\./.test(n) && /0$/.test(n)) || n === "-0") return fail("normalize changed the value or kept trailing zeros", n);
      return PASS;
    },
  },
  {
    id: "DEC-03", area: "Decimal rounding", sut: "decimal",
    statement: "Division by zero, however zero is written, throws RangeError; it never returns a number.",
    applicability: ["b is zero, written 0, 0.0, 0.000 or -0", "scale s in [0, 20]"],
    units: "-", rounding: "-", fixture: null, known_divergences: [],
    gen: () => G.record({ a: G.decimal({ maxInt: 6, maxScale: 6, edges: ["0", "1"] }), b: G.pick(["0", "0.0", "0.000", "-0"]), s: G.int(0, 20) }),
    check(x, sut) {
      let got;
      try { got = sut.decimal.div(x.a, x.b, x.s); } catch (e) { return e instanceof RangeError ? PASS : fail(`threw ${e?.name}, not RangeError`); }
      return fail("division by zero returned a value", { got });
    },
  },
].map((s) => Object.freeze({ ...s, applicability: Object.freeze([...s.applicability]), known_divergences: Object.freeze([...s.known_divergences]), ...(s.examples ? { examples: Object.freeze([...s.examples]) } : {}) })));

export const byId = (id) => INVARIANTS.find((s) => s.id === id);

/** Problems with the invariant catalogue itself: [] when well formed. */
export function validateCatalogue(list = INVARIANTS) {
  const p = [], ids = new Set();
  for (const s of list) {
    if (!/^(PM|LH|DEC)-\d{2}$/.test(s.id) || ids.has(s.id)) p.push(`id ${s.id}`);
    ids.add(s.id);
    if (!AREAS.includes(s.area)) p.push(`${s.id}: area ${s.area}`);
    if (!SUTS.includes(s.sut)) p.push(`${s.id}: sut ${s.sut}`);
    if (!s.statement || !Array.isArray(s.applicability) || !s.applicability.length) p.push(`${s.id}: statement and applicability required`);
    if (typeof s.units !== "string" || typeof s.rounding !== "string") p.push(`${s.id}: units and rounding required`);
    for (const d of s.known_divergences) if (!DIVERGENCES[d]) p.push(`${s.id}: unknown divergence ${d}`);
    if (typeof s.gen !== "function" || typeof s.check !== "function") p.push(`${s.id}: gen and check required`);
    if (![null, "legs", "positions"].includes(s.fixture)) p.push(`${s.id}: fixture`);
  }
  return p;
}

/** The checkProperty arguments for one invariant against an injected SUT and reference. */
export function propertyFor(spec, { sut, reference = defaultReference, seed, runs, examples = [], maxDiscardRatio } = {}) {
  const ctx = { reference };
  return {
    name: spec.id, gen: spec.gen(ctx), prop: (x) => spec.check(x, sut, ctx), seed, runs, examples,
    ...(maxDiscardRatio == null ? {} : { maxDiscardRatio }),
    discardBudgets: spec.discard_budgets ?? (spec.sut === "position-math" ? PM_BUDGETS : {}),
  };
}
/** The catalogue validateRegister checks entries against: every property id, its declared divergences, and DIVERGENCES. */
export const registerCatalogue = () => ({ properties: Object.fromEntries(INVARIANTS.map((s) => [s.id, s])), divergences: DIVERGENCES });
/** validateRegister against this catalogue. */
export const validateRegisterEntries = (reg) => validateRegister(reg, registerCatalogue());
/** Examples for an invariant from a fixture source (provisional until #1113). */
export function examplesFor(spec, fixtures) {
  const own = spec.examples ? [...spec.examples] : [];
  if (!fixtures || !spec.fixture) return own;
  return own.concat(spec.fixture === "legs" ? fixtures.legs().map((f) => ({ shocks: {}, basis: "observed", ...f }))
    : fixtures.positions().map((f) => ({ shock: {}, keys: f.positions.map((_, i) => i), ...f })));
}
/** Run every invariant (or `only`) and build the report described by the contract. */
export function runInvariants({ sut, reference = defaultReference, fixtures = null, seed, runs = 200, only = null, provenance = {} } = {}) {
  const problems = [...validateSut(sut), ...validateReference(reference), ...(fixtures ? validateFixtureSource(fixtures) : [])];
  if (problems.length) throw new TypeError(`runInvariants: ${problems.join("; ")}`);
  if (only !== null && (!Array.isArray(only) || !only.length || only.some((id) => !INVARIANTS.some((s) => s.id === id)))) throw new TypeError("runInvariants: only must list known invariant ids");
  const results = INVARIANTS.filter((s) => !only || only.includes(s.id)).map((spec) => {
    const r = checkProperty(propertyFor(spec, { sut, reference, seed, runs, examples: examplesFor(spec, fixtures) }));
    return { id: spec.id, area: spec.area, sut: spec.sut, ...r };
  });
  return {
    schema: REPORT_SCHEMA, seed, runs, provenance,
    reference: { id: reference.id, provisional_until: [...reference.provisional_until] },
    fixtures: fixtures ? { id: fixtures.id, synthetic: fixtures.synthetic, provisional_until: [...fixtures.provisional_until] } : null,
    results, ok: results.every((r) => r.ok),
  };
}
