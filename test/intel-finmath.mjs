/* INT-043 (#1111): qualified financial mathematics library.
 * Unit, boundary, property, regression and adversarial checks for
 * tools/intel/lib/finmath.js. Offline, synthetic inputs, deterministic.
 *   node --import ./test/lib/net-guard.mjs test/intel-finmath.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../tools/intel/lib/finmath.js";
import * as N from "../tools/intel/lib/numref.js";
import * as prodDecimal from "../worker/lib/decimal.js";
import { roundHalfEven as capRoundHalfEven } from "../worker/lib/cap-math.js";
import * as tailRisk from "../scripts/validation/tail-risk.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? `${v}n` : v))).slice(0, 500)));
}
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e instanceof F.FinMathError ? e.code : `not FinMathError: ${e && e.message}`; } };
const close = (a, b, { abs = 0, rel = 0 } = {}) => a === b || Math.abs(a - b) <= Math.max(abs, rel * Math.abs(b));

// Deterministic PRNG (mulberry32) for property checks.
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/* ---------- boundary fixtures (data-driven) ---------- */
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/intel/finmath/boundary.json"), "utf8"));
check("boundary fixtures: contract version matches the module", fx.contract === F.CONTRACT_VERSION, fx.contract);
const revive = (v) => {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === "object") {
    if ("$num" in v) return { NaN, Infinity, "-Infinity": -Infinity, "-0": -0 }[v.$num];
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  }
  return v;
};
let nErr = 0, nVal = 0;
for (const c of fx.cases) {
  const fn = F[c.fn];
  const label = `boundary ${c.fn}(${JSON.stringify(c.args).slice(0, 70)})`;
  if (typeof fn !== "function") { check(`${label}: function exists`, false, c.fn); continue; }
  const args = revive(c.args);
  if (c.error) {
    nErr++;
    const got = codeOf(() => fn(...args));
    check(`${label} → ${c.error}`, got === c.error, got);
  } else {
    nVal++;
    let got, err = null;
    try { got = fn(...args); } catch (e) { err = e.code || e.message; }
    const ok = err === null && (typeof c.value === "number" ? close(got, c.value, c) : JSON.stringify(got) === JSON.stringify(c.value));
    check(`${label} = ${JSON.stringify(c.value)}`, ok, err ?? got);
  }
}
check("boundary fixtures: both refusals and values are covered", nErr >= 30 && nVal >= 30, { nErr, nVal });
check("every error code is reachable from a fixture or documented", F.ERROR_CODES.every((code) => fx.cases.some((c) => c.error === code) || ["unknown_method", "methodology_pending", "invalid_method", "invalid_number"].includes(code)), F.ERROR_CODES);

/* ---------- primitives ---------- */
// #sum
{
  check("sum: compensation beats naive summation on 0.1 x 10", F.sum(Array(10).fill(0.1)) === 1 && Array(10).fill(0.1).reduce((a, b) => a + b) !== 1);
  const r = rng(1);
  const xs = Array.from({ length: 10000 }, () => (r() - 0.5) * 10 ** Math.floor(r() * 30));
  const fwd = F.sum(xs), rev = F.sum(xs.slice().reverse());
  check("sum: order-independent to within one ulp-scale bound on 10k mixed-magnitude values", Math.abs(fwd - rev) <= 4 * Number.EPSILON * F.sum(xs.map(Math.abs)), { fwd, rev });
  check("sum: does not mutate its input", (() => { const a = [3, 1, 2]; F.sum(a); return a.join() === "3,1,2"; })());
}
// #variance
{
  const shifted = [1e9 + 4, 1e9 + 7, 1e9 + 13, 1e9 + 16];
  check("variance: shift-invariant at 1e9 offset (naive E[x^2]-E[x]^2 fails here)", F.variance(shifted) === 30, F.variance(shifted));
  // Values so close to their mean that its rounding error is as large as the spread.
  const tight = [85893556484.55124, 85893556484.55261, 85893556484.55254], want = N.ratToNumber(N.varianceRef(tight, 1));
  check("variance: the rounding error of the mean is taken out", close(F.variance(tight), want, { rel: 1e-12 }) && F.variance([1e16, 1e16 + 2]) === 2 && F.variance([1, 1 + 2 ** -52]) === 2 ** -105, [F.variance(tight), want]);
  const rnd = (() => { let a = 20261225; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  let off = 0;
  for (let i = 0; i < 400; i++) {
    const base = 10 ** Math.floor(rnd() * 14), xs = Array.from({ length: 2 + Math.floor(rnd() * 8) }, () => base + Math.floor(rnd() * 8) * base * 2 ** -50);
    const w = N.ratToNumber(N.varianceRef(xs, 1)), g = F.variance(xs);
    if (w === 0 ? g !== 0 : Math.abs(g / w - 1) > 1e-12) off++;
  }
  check("variance: 400 samples a few steps apart agree with the exact fraction", off === 0, off);
  check("ES: an alpha too small for its denominator to be a double still gives the average loss", [1.234567890123e-300, 1e-310, 5e-324].every((a) => close(F.historicalEs([1, 2, 3, -4], a), -0.5, { rel: 1e-15 })));
  check("variance: population ddof=0", F.variance([1, 2, 3, 4], { ddof: 0 }) === 1.25);
  check("stddev of tiny values does not underflow to zero", Math.abs(F.stddev([1e-200, 2e-200]) / 7.0710678118654752e-201 - 1) < 1e-15 && F.stddev([5e-324, 5e-324]) === 0 && F.stddev([0, 0]) === 0);
  check("stddev = sqrt(variance)", F.stddev([2, 4, 4, 4, 5, 5, 7, 9], { ddof: 0 }) === 2);
}
// #decimal
{
  const d = F.parseDecimal("-0012.3400");
  check("parseDecimal keeps scale and sign", d.units === -123400n && d.scale === 4, d);
  check("formatDecimal round-trips", F.formatDecimal(F.parseDecimal("-0.000123")) === "-0.000123" && F.formatDecimal({ units: 5n, scale: 0 }) === "5");
  check("parseDecimal exponent forms", F.formatDecimal(F.parseDecimal("1.5e3")) === "1500" && F.formatDecimal(F.parseDecimal("1.5e-3")) === "0.0015");
  check("decAdd/decSub exact across scales", F.formatDecimal(F.decAdd(F.parseDecimal("0.1"), F.parseDecimal("0.2"))) === "0.3" && F.formatDecimal(F.decSub(F.parseDecimal("1"), F.parseDecimal("0.000001"))) === "0.999999");
  check("decMul exact, then rounded in a named mode", F.formatDecimal(F.decMul(F.parseDecimal("1.25"), F.parseDecimal("0.5"))) === "0.625" && F.formatDecimal(F.decMul(F.parseDecimal("1.25"), F.parseDecimal("0.5"), 2, "half_even")) === "0.62");
  check("rescale up is exact (adds zeros, never rounds)", F.formatDecimal(F.rescale(F.parseDecimal("-1.5"), 4, "floor")) === "-1.5000");
  check("decDiv: 2/3 at 4 places in each mode", ["floor", "ceil", "half_even"].map((m) => F.formatDecimal(F.decDiv(F.parseDecimal("2"), F.parseDecimal("3"), 4, m))).join() === "0.6666,0.6667,0.6667");
  check("decDiv refuses a missing rounding mode (no default)", codeOf(() => F.decDiv(F.parseDecimal("1"), F.parseDecimal("3"), 2)) === "invalid_rounding");
  check("decDiv by zero refused", codeOf(() => F.decDiv(F.parseDecimal("1"), F.parseDecimal("0"), 2, "floor")) === "division_by_zero");
  check("decCompare orders across scales", F.decCompare(F.parseDecimal("1.10"), F.parseDecimal("1.1")) === 0 && F.decCompare(F.parseDecimal("-1"), F.parseDecimal("0.5")) === -1);
  check("non-BigInt decimal refused", codeOf(() => F.formatDecimal({ units: 5, scale: 0 })) === "invalid_decimal");
  // every rounding mode at every half and non-half position, signed: definitional table
  const table = { // value: [half_even, half_up, half_down, floor, ceil, toward_zero, away_from_zero]
    "2.5": ["2", "3", "2", "2", "3", "2", "3"], "3.5": ["4", "4", "3", "3", "4", "3", "4"],
    "-2.5": ["-2", "-3", "-2", "-3", "-2", "-2", "-3"], "2.51": ["3", "3", "3", "2", "3", "2", "3"],
    "-2.49": ["-2", "-2", "-2", "-3", "-2", "-2", "-3"], "7": ["7", "7", "7", "7", "7", "7", "7"],
  };
  const bad = [];
  for (const [v, want] of Object.entries(table)) F.ROUNDING_MODES.forEach((m, i) => { const got = F.formatDecimal(F.rescale(F.parseDecimal(v), 0, m)); if (got !== want[i]) bad.push({ v, m, got, want: want[i] }); });
  check("rescale: all 7 modes on the definitional table", bad.length === 0, bad);
  check("exactDecimalOfNumber(0.1) is the exact binary value", F.formatDecimal(F.exactDecimalOfNumber(0.1)) === "0.1000000000000000055511151231257827021181583404541015625");
  check("exactDecimalOfNumber of the smallest subnormal has 1074 places", F.exactDecimalOfNumber(5e-324).scale === 1074);
  check("exactDecimalOfNumber(2^60) exact integer", F.formatDecimal(F.exactDecimalOfNumber(2 ** 60)) === "1152921504606846976");
  check("roundNumber uses the exact value, decimalOfNumberText the printed one", F.roundNumber(1.005, 2, "half_up") === "1.00" && F.formatDecimal(F.rescale(F.decimalOfNumberText(1.005), 2, "half_up")) === "1.01");
  // properties: floor <= x <= ceil, |half-even - x| <= half unit
  const r = rng(7); const fails = [];
  for (let i = 0; i < 2000; i++) {
    const x = { units: BigInt(Math.floor((r() - 0.5) * 2e12)), scale: 6 };
    const lo = F.rescale(x, 2, "floor"), hi = F.rescale(x, 2, "ceil"), he = F.rescale(x, 2, "half_even");
    if (F.decCompare(lo, x) > 0 || F.decCompare(hi, x) < 0) fails.push(["bracket", x]);
    const diff = F.decSub(he, x); const twice = { units: 2n * (diff.units < 0n ? -diff.units : diff.units), scale: diff.scale };
    if (F.decCompare(twice, F.parseDecimal("0.01")) > 0) fails.push(["half", x]);
    if (F.decCompare(F.rescale(x, 2, "toward_zero"), x) * Number(x.units < 0n ? -1 : 1) > 0) fails.push(["tz", x]);
  }
  check("rounding properties hold on 2000 seeded decimals", fails.length === 0, fails.slice(0, 3));
}

/* ---------- regression: agreement with existing production helpers ---------- */
{
  const r = rng(11); const diffs = [];
  for (let i = 0; i < 1000; i++) {
    const s = `${r() < 0.5 ? "-" : ""}${Math.floor(r() * 1e6)}.${String(Math.floor(r() * 1e8)).padStart(8, "0")}`;
    const k = Math.floor(r() * 8);
    const prod = prodDecimal.round(s, k);
    const ours = F.rescale(F.parseDecimal(s), k, "half_even");
    if (F.decCompare(F.parseDecimal(prod), ours) !== 0) diffs.push({ s, k, prod, ours: F.formatDecimal(ours) });
    const b = `${Math.floor(r() * 1e4)}.${Math.floor(r() * 1e4)}`, c = `${1 + Math.floor(r() * 1e3)}.${Math.floor(r() * 100)}`;
    const pd = prodDecimal.div(b, c, 9), od = F.decDiv(F.parseDecimal(b), F.parseDecimal(c), 9, "half_even");
    if (F.decCompare(F.parseDecimal(pd), od) !== 0) diffs.push({ b, c, pd, od: F.formatDecimal(od) });
  }
  check("regression: half_even matches worker/lib/decimal.js round and div on 2000 cases", diffs.length === 0, diffs.slice(0, 3));
  const capDiffs = [];
  for (let i = 0; i < 1000; i++) {
    const int = BigInt(Math.floor(r() * 1e15)), from = 6 + Math.floor(r() * 10), to = Math.floor(r() * 6);
    const ours = F.divRound(int, 10n ** BigInt(from - to), "half_even");
    if (ours !== capRoundHalfEven(int, from, to)) capDiffs.push({ int, from, to });
  }
  check("regression: half_even matches worker/lib/cap-math roundHalfEven on non-negative values (its domain)", capDiffs.length === 0, capDiffs.slice(0, 3));
  // Documented difference, not a defect of either: cap-math truncates negatives (its inputs are never negative).
  check("documented: cap-math roundHalfEven truncates negative values; finmath rounds them half-even", capRoundHalfEven(-25n, 1, 0) === -2n && F.divRound(-26n, 10n, "half_even") === -3n);

  // scripts/validation/tail-risk.mjs (#511) is a separate implementation of the same rank, VaR and ES.
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  check("regression: both quantiles pick the 7th value at p = 0.07, n = 100, although 0.07*100 = 7.000000000000001 in binary",
    tailRisk.quantile(xs, 0.07) === 7 && F.quantile(xs, 0.07, "type1") === 7);
  const r2 = rng(3); let agree = 0, total = 0; const differ = [];
  for (let i = 0; i < 300; i++) {
    const n = 50 + Math.floor(r2() * 500);
    const pnl = Array.from({ length: n }, () => (r2() - 0.55) * 100);
    for (const a of [0.9, 0.95, 0.975, 0.99]) {
      total++;
      if (tailRisk.varEs(pnl.map((x) => -x), a).var === F.historicalVar(pnl, a)) agree++;
      else differ.push({ n, a });
    }
  }
  check("regression: historical VaR equals tail-risk VaR on 1200 seeded cases, with no exception", agree === total && total === 1200, { agree, differ: differ.slice(0, 3) });
  // Both ES figures are Acerbi-Tasche, on samples with and without ties.
  const r3 = rng(9); const esDiffs = []; let compared = 0;
  for (const n of [10, 20, 50, 333]) for (let i = 0; i < 40; i++) for (const tied of [false, true]) {
    const pnl = Array.from({ length: n }, (_, j) => -(tied ? Math.floor(j / 4) : j + 1 - r3() * 0.5)).sort(() => r3() - 0.5);
    for (const a of [0.85, 0.9, 0.95]) {
      compared++;
      const theirs = tailRisk.varEs(pnl.map((x) => -x), a).es, ours = F.historicalEs(pnl, a);
      if (!close(theirs, ours, { rel: 1e-13 })) esDiffs.push({ n, a, tied, theirs, ours });
    }
  }
  check("regression: tail-risk ES = Acerbi-Tasche ES at the same level on 960 seeded samples, half of them with ties", compared === 960 && esDiffs.length === 0, esDiffs.slice(0, 3));
  const ten = [-1, -2, -3, -4, -5, -6, -7, -8, -9, -10];
  check("regression: n(1-alpha) = 1.5 takes half of the second-worst loss in both: (10 + 0.5*9)/1.5 = 9.667",
    [tailRisk.varEs(ten.map((x) => -x), 0.85).es, F.historicalEs(ten, 0.85)].every((x) => close(x, 29 / 3, { rel: 1e-14 })));
  const tied = [-1, -2, -3, -4, -5, -6, -8, -8, -9, -10];
  check("regression: ties at VaR: both take exactly the n(1-alpha) = 2 worst losses (9.5)",
    [tailRisk.varEs(tied.map((x) => -x), 0.8).es, F.historicalEs(tied, 0.8)].every((x) => close(x, 9.5, { rel: 1e-14 })));
  let worst = 0;
  for (let i = 1; i < 1000; i++) { const p = i / 1000; worst = Math.max(worst, Math.abs(tailRisk.normInv(p) - F.normInv(p)) / Math.max(1, Math.abs(F.normInv(p)))); }
  check("regression: tail-risk normInv (Acklam, no refinement) within its stated 1.15e-9 of finmath", worst < 1.2e-9, worst);
}

/* ---------- normal distribution ---------- */
// #normal
{
  check("normCdf symmetric: N(x) + N(-x) = 1", [0.1, 1, 1.96, 3, 5].every((x) => close(F.normCdf(x) + F.normCdf(-x), 1, { abs: 2e-16 })));
  check("normCdf monotone on a fine grid", (() => { let prev = -1; for (let x = -38; x <= 9; x += 0.01) { const v = F.normCdf(x); if (v < prev) return false; prev = v; } return true; })());
  check("normCdf far lower tail is positive (no underflow to 0 before -37.5)", F.normCdf(-37.5) > 0 && F.normCdf(-37) > 5.7e-300 && F.normCdf(-37) < 5.8e-300);
  check("normInv(normCdf(x)) = x on the lower half", [-30, -20, -10, -5, -2, -1, -0.1].every((x) => close(F.normInv(F.normCdf(x)), x, { rel: 1e-13 })));
  check("normInv symmetric: z(p) = -z(1-p) for p with exact 1-p", [0.75, 0.875, 0.9375].every((p) => F.normInv(p) === -F.normInv(1 - p)));
  check("normInv monotone across the 1e-250 log-space switch", F.normInv(9e-251) < F.normInv(1.1e-250) && F.normInv(1e-250) < F.normInv(1.0000001e-250));
  // Pinned values from the INT-044 reference (tools/intel/lib/numref.js, 30 digits,
  // rounded to the nearest double). Relative tolerance 1e-14 is the contract's claim.
  const pinned = [[-37, 5.725571222524577e-300], [-35.17, 2.8753413432970636e-271], [-30.123, 1.2111162284970148e-199], [-12.3, 4.5287069561587846e-35], [-2.7775, 0.0027389420040942495], [-1.5428, 0.061439654746526476]];
  check("normCdf matches pinned INT-044 reference values to 1e-14 relative (tail splitting, branch threshold)", pinned.every(([x, v]) => close(F.normCdf(x), v, { rel: 1e-14 })), pinned.map(([x, v]) => [x, F.normCdf(x), v]));
  check("normPdf(0) = 1/sqrt(2 pi)", close(F.normPdf(0), 0.3989422804014327, { rel: 1e-16 }));
  check("normSf(x) = normCdf(-x)", F.normSf(2) === F.normCdf(-2));
}

/* ---------- quantiles ---------- */
// #quantile
{
  const xs = [7, 1, 3, 5];
  check("quantile type7 interpolates (R default)", F.quantile(xs, 0.5, "type7") === 4 && F.quantile(xs, 0.25, "type7") === 2.5);
  check("quantile type1 is an order statistic", F.quantile(xs, 0.5, "type1") === 3 && F.quantile(xs, 0.51, "type1") === 5);
  check("quantile does not sort its input in place", xs.join() === "7,1,3,5");
  check("quantile with all ties", F.quantile([2, 2, 2], 0.9, "type7") === 2 && F.quantile([2, 2, 2], 0.9, "type1") === 2);
}

/* ---------- PD ---------- */
// #pd
{
  check("pdHorizon(PD, 1) = PD", F.pdHorizon(0.0237, 1) === 0.0237 || close(F.pdHorizon(0.0237, 1), 0.0237, { rel: 1e-15 }));
  check("pdHorizon is consistent with hazard rates both ways", close(F.pdFromHazard(F.hazardFromPd(0.3, 2), 2), 0.3, { rel: 1e-15 }));
  check("pdHorizon composes: 1-(1-PD(2))(1-PD(3)) = PD(5)", close(1 - (1 - F.pdHorizon(0.04, 2)) * (1 - F.pdHorizon(0.04, 3)), F.pdHorizon(0.04, 5), { rel: 1e-14 }));
  check("pdHorizon for a quarter exceeds the linear pro-rata PD*t (concavity): 1 - 0.92^0.25 = 0.020629...", F.pdHorizon(0.08, 0.25) > 0.02 && close(F.pdHorizon(0.08, 0.25), 0.020629, { abs: 1e-6 }));
  check("marginalPds sums back to the final cumulative PD", close(F.sum(F.marginalPds([0.01, 0.025, 0.04, 0.06])), 0.06, { rel: 1e-15 }));
  check("Vasicek: conditional PD rises with the factor quantile and with rho", F.vasicekConditionalPd(0.01, 0.12, 0.999) > F.vasicekConditionalPd(0.01, 0.12, 0.99) && F.vasicekConditionalPd(0.01, 0.24, 0.999) > F.vasicekConditionalPd(0.01, 0.12, 0.999));
  check("Vasicek: averaging over the factor recovers the unconditional PD (E[PD(q)] = PD, midpoint rule on 20000 quantiles)", (() => { const n = 20000; const v = []; for (let i = 0; i < n; i++) v.push(F.vasicekConditionalPd(0.02, 0.15, (i + 0.5) / n)); return close(F.sum(v) / n, 0.02, { rel: 2e-3 }); })());
}

/* ---------- ECL ---------- */
// #ecl
{
  const base = { pd12: 0.03, lgd: 0.4, ead: 250000 };
  check("ecl12m without discounting = PD*LGD*EAD", close(F.ecl12m(base), 3000, { rel: 1e-15 }));
  check("ecl12m discounting at mid-year timing", close(F.ecl12m({ ...base, eir: 0.21, timing: 0.5 }), 3000 / 1.1, { rel: 1e-14 }));
  const life = { marginalPd: [0.03, 0.03, 0.03], lgd: [0.4, 0.45, 0.5], ead: [250000, 200000, 150000], eir: 0.05 };
  const manual = 0.03 * 0.4 * 250000 / 1.05 + 0.03 * 0.45 * 200000 / 1.05 ** 2 + 0.03 * 0.5 * 150000 / 1.05 ** 3;
  check("eclLifetime matches the period-by-period sum", close(F.eclLifetime(life), manual, { rel: 1e-14 }), [F.eclLifetime(life), manual]);
  check("eclLifetime first period with eir 0 equals ecl12m", close(F.eclLifetime({ marginalPd: [0.03], lgd: 0.4, ead: [250000] }), F.ecl12m(base), { rel: 1e-15 }));
  check("eclLifetime: quarterly periods discount at (1+eir)^-(t/4)", close(F.eclLifetime({ marginalPd: [0.01, 0.01], lgd: 1, ead: [100, 100], eir: 0.1, periodYears: 0.25 }), 1 * 1.1 ** -0.25 + 1 * 1.1 ** -0.5, { rel: 1e-14 }));
  check("eclLifetime >= ecl12m when later periods add positive loss", F.eclLifetime(life) > F.ecl12m({ pd12: 0.03, lgd: 0.4, ead: 250000, eir: 0.05 }));
}

/* ---------- ECL receipt (decimal) ---------- */
// #ecl_receipt
{
  const arch = { pd12: "0.02", lgd: "0.45", ead: "100000", currency: "USD", rounding: "half_even", provenance: "architecture proposal, financial receipt example" };
  const r = F.ecl12mReceipt(arch);
  check("receipt: the architecture example PD 0.02, LGD 0.45, EAD 100000 USD gives exactly 900.00 USD", r.expected === "900.00" && r.units.expected === "USD" && r.rounded === false, r);
  check("receipt: the binary64 ecl12m on the same inputs is not exactly 900 (why the receipt exists)", F.ecl12m({ pd12: 0.02, lgd: 0.45, ead: 100000 }) !== 900);
  check("receipt: states algorithm, formula, formula version, normalised inputs, units, rounding and provenance", r.algorithm === "expected_credit_loss_12m" && r.formula_version === "intel-finmath/1#ecl12mReceipt/1" && r.inputs.ead === "100000" && r.inputs.eir === "0" && r.units.pd12 === "probability" && r.rounding.mode === "half_even" && r.rounding.scale === 2 && r.provenance === arch.provenance);
  check("receipt: is frozen, inputs and units included", Object.isFrozen(r) && Object.isFrozen(r.inputs) && Object.isFrozen(r.units) && Object.isFrozen(r.rounding));
  // 0.0125 * 1 * 1 = 0.0125 -> scale 3: tie between 0.012 and 0.013.
  const tie = { ...arch, pd12: "0.0125", lgd: "1", ead: "1", scale: 3 };
  check("receipt: a tie rounds half-even to 0.012, half-up to 0.013, and is marked rounded", F.ecl12mReceipt(tie).expected === "0.012" && F.ecl12mReceipt({ ...tie, rounding: "half_up" }).expected === "0.013" && F.ecl12mReceipt(tie).rounded === true);
  check("receipt: discounting divides once by (1 + eir): 900 / 1.05 = 857.142857... -> 857.14, and the receipt records eir as given", (() => { const d = F.ecl12mReceipt({ ...arch, eir: "0.050" }); return d.expected === "857.14" && d.inputs.eir === "0.050" && d.rounded === true; })());
  check("receipt: 1/3-style repeating results round once, not per step: 0.01 * 1 * 100 / 1.5 = 0.666... -> 0.67", F.ecl12mReceipt({ ...arch, pd12: "0.01", lgd: "1", ead: "100", eir: "0.5" }).expected === "0.67");
  check("receipt: zero PD, LGD or EAD gives 0.00", ["pd12", "lgd", "ead"].every((k) => F.ecl12mReceipt({ ...arch, [k]: "0" }).expected === "0.00"));
  check("receipt: scale 0 and scale 18 are honoured", F.ecl12mReceipt({ ...arch, scale: 0 }).expected === "900" && F.ecl12mReceipt({ ...arch, scale: 18 }).expected === "900.000000000000000000");
  const refused = [
    [{ ...arch, pd12: 0.02 }, "invalid_decimal"], [{ ...arch, ead: "1e" }, "invalid_decimal"],
    [{ ...arch, pd12: "1.01" }, "out_of_range"], [{ ...arch, lgd: "-0.1" }, "out_of_range"], [{ ...arch, ead: "-1" }, "out_of_range"], [{ ...arch, eir: "-0.01" }, "out_of_range"],
    [{ ...arch, currency: "usd" }, "invalid_unit"], [{ ...arch, currency: undefined }, "invalid_unit"],
    [{ ...arch, scale: 19 }, "invalid_scale"], [{ ...arch, scale: -1 }, "invalid_scale"], [{ ...arch, scale: "2" }, "invalid_scale"], [{ ...arch, scale: 1.5 }, "invalid_scale"],
    [{ ...arch, rounding: undefined }, "invalid_rounding"], [{ ...arch, rounding: "bankers" }, "invalid_rounding"],
    [{ ...arch, provenance: undefined }, "missing_provenance"], [{ ...arch, provenance: "  " }, "missing_provenance"],
  ];
  const wrong = refused.filter(([a, c]) => codeOf(() => F.ecl12mReceipt(a)) !== c).map(([a, c]) => [c, codeOf(() => F.ecl12mReceipt(a))]);
  check("receipt: refuses binary inputs, bad decimals, out-of-range values, bad units, bad scale, missing rounding mode and missing provenance (14 cases)", wrong.length === 0, wrong);
}

/* ---------- VaR / ES ---------- */
// #var
{
  const r = rng(5); const bad = [];
  for (let i = 0; i < 300; i++) {
    const n = 20 + Math.floor(r() * 300);
    const pnl = Array.from({ length: n }, () => Math.round((r() - 0.5) * 2000) / 10);
    for (const a of [0.9, 0.95, 0.975, 0.99, 0.999]) {
      const v = F.historicalVar(pnl, a), e = F.historicalEs(pnl, a);
      if (!(e >= v - 1e-9)) bad.push({ n, a, v, e });
      if (!(e <= Math.max(...pnl.map((x) => -x)) + 1e-9)) bad.push({ n, a, e, worst: "exceeds max loss" });
    }
  }
  check("ES >= VaR and ES <= worst loss on 1500 seeded samples", bad.length === 0, bad.slice(0, 3));
  const pnl = [3, -1, 4, -1, -5, 9, -2, 6, -5, 3];
  check("VaR/ES translation equivariance: adding c to every P&L shifts VaR and ES by -c", close(F.historicalVar(pnl.map((x) => x + 2.5), 0.9), F.historicalVar(pnl, 0.9) - 2.5) && close(F.historicalEs(pnl.map((x) => x + 2.5), 0.85), F.historicalEs(pnl, 0.85) - 2.5, { rel: 1e-15 }));
  check("VaR/ES positive homogeneity: scaling P&L by 3 scales VaR and ES by 3", F.historicalVar(pnl.map((x) => 3 * x), 0.9) === 3 * F.historicalVar(pnl, 0.9) && close(F.historicalEs(pnl.map((x) => 3 * x), 0.85), 3 * F.historicalEs(pnl, 0.85), { rel: 1e-15 }));
  const A = [-10, 0, 0, 0, 0, 0, 0, 0, 0, 0], B = [0, 0, 0, 0, 0, 0, 0, 0, 0, -10];
  const AB = A.map((x, i) => x + B[i]);
  check("ES is subadditive on a counter-example where VaR is not", F.historicalEs(AB, 0.9) <= F.historicalEs(A, 0.9) + F.historicalEs(B, 0.9) && F.historicalVar(AB, 0.85) > F.historicalVar(A, 0.85) + F.historicalVar(B, 0.85), { esAB: F.historicalEs(AB, 0.9), varAB: F.historicalVar(AB, 0.85), varA: F.historicalVar(A, 0.85) });
  check("historical ES does not depend on input order", F.historicalEs(pnl, 0.85) === F.historicalEs(pnl.slice().reverse(), 0.85));
  check("normal VaR at 0.5 = -mu", F.normalVar({ mu: 7, sigma: 3, alpha: 0.5 }) === -7);
  check("normal ES > normal VaR for sigma > 0", F.normalEs({ mu: 0, sigma: 1, alpha: 0.99 }) > F.normalVar({ mu: 0, sigma: 1, alpha: 0.99 }));
}

/* ---------- extreme inputs: a finite answer or a named refusal ---------- */
{
  const M = Number.MAX_VALUE, T = Number.MIN_VALUE;
  check("normCdf: 0 and 1 at the ends of the double range", F.normCdf(-M) === 0 && F.normCdf(M) === 1 && F.normSf(M) === 0);
  check("normCdf: no step where the tail is cut to zero", F.normCdf(-40) === 0 && F.normCdf(-38.4) > 0 && F.normCdf(-38.4) < 1e-320);
  check("hazardFromPd: overflow is refused", codeOf(() => F.hazardFromPd(0.5, T)) === "non_finite");
  check("normalVar and normalEs: overflow is refused", codeOf(() => F.normalVar({ mu: -M, sigma: M, alpha: 0.99 })) === "non_finite" && codeOf(() => F.normalEs({ mu: -M, sigma: M, alpha: 0.99 })) === "non_finite");
  check("quantile type7: a gap wider than the double range interpolates", F.quantile([-M, M], 0.5, "type7") === 0 && close(F.quantile([-M, M], 0.75, "type7"), M / 2, { rel: 1e-15 }));
  check("a hole in an array is refused, not skipped", codeOf(() => F.quantile([1, , 3], 0.5, "type1")) === "invalid_number" && codeOf(() => F.sum([1, , 3])) === "invalid_number"); // eslint-disable-line no-sparse-arrays
  const low = [], high = [];
  for (const c of [0.1, 0.3, 0.7, 1.1, 1 / 3]) for (let n = 1; n <= 60; n++) for (let a = 1; a < 100; a += 4) {
    const xs = Array(n).fill(-c), v = F.historicalVar(xs, a / 100), e = F.historicalEs(xs, a / 100);
    if (e < v) low.push([c, n, a]); if (e > c) high.push([c, n, a]);
  }
  check("ES is never below VaR or above the worst loss, even by one rounding step (7,500 equal-loss samples)", low.length === 0 && high.length === 0, [low.slice(0, 3), high.slice(0, 3)]);
  const calls = [];
  const V = [-M, -1, -T, 0, T, 0.5, 1, M];
  const tryAll = (name, f) => { let r; try { r = f(); } catch (e) { if (!(e instanceof F.FinMathError)) calls.push([name, String(e)]); return; } for (const x of [r].flat()) if (!Number.isFinite(x)) calls.push([name, String(x)]); };
  for (const a of V) {
    for (const f of ["normPdf", "normCdf", "normSf", "normInv"]) tryAll(f, () => F[f](a));
    for (const b of V) {
      for (const f of ["safeDivide", "pdHorizon", "hazardFromPd", "pdFromHazard"]) tryAll(`${f}(${a},${b})`, () => F[f](a, b));
      tryAll(`variance(${a},${b})`, () => F.variance([a, b])); tryAll(`mean(${a},${b})`, () => F.mean([a, b]));
      for (const p of [0.01, 0.5, 0.99]) {
        tryAll(`q7(${a},${b},${p})`, () => F.quantile([a, b], p, "type7"));
        tryAll(`normalVar(${a},${b})`, () => F.normalVar({ mu: a, sigma: b, alpha: p })); tryAll(`normalEs(${a},${b})`, () => F.normalEs({ mu: a, sigma: b, alpha: p }));
        tryAll(`hVar(${a},${b})`, () => F.historicalVar([a, b], p)); tryAll(`hEs(${a},${b})`, () => F.historicalEs([a, b], p));
        tryAll(`vas(${a},${b})`, () => F.vasicekConditionalPd(a, b, p));
        tryAll(`ecl(${a},${b})`, () => F.ecl12m({ pd12: p, lgd: p, ead: a, eir: b })); tryAll(`life(${a},${b})`, () => F.eclLifetime({ marginalPd: [p], lgd: p, ead: [a], eir: b }));
      }
    }
  }
  check("extreme grid: every call returns finite numbers or raises FinMathError", calls.length === 0, calls.slice(0, 6));
}

/* ---------- methodology registry, contract, isolation ---------- */
{
  const ids = Object.keys(F.METHODS);
  const q = ids.filter((id) => F.METHODS[id].status === "qualified"), p = ids.filter((id) => F.METHODS[id].status === "pending");
  check("registry: every method is qualified or pending", ids.every((id) => ["qualified", "pending"].includes(F.METHODS[id].status)));
  check("registry: qualified methods state units, rounding, assumptions, failure modes, references and evidence", q.every((id) => { const m = F.METHODS[id]; return m.units && m.rounding && Array.isArray(m.assumptions) && m.failure_modes?.length && m.references?.length && m.evidence?.length; }), q);
  check("registry: pending methods state why", p.length >= 8 && p.every((id) => typeof F.METHODS[id].reason === "string" && F.METHODS[id].reason.length > 10), p);
  check("pending methods refuse to run (methodology_pending)", p.every((id) => codeOf(() => F.pending[id]()) === "methodology_pending"));
  check("requireQualified: qualified passes, pending and unknown refuse", F.requireQualified("var_historical").status === "qualified" && codeOf(() => F.requireQualified("var_monte_carlo")) === "methodology_pending" && codeOf(() => F.requireQualified("nope")) === "unknown_method");
  check("registry is frozen", Object.isFrozen(F.METHODS) && Object.isFrozen(F.pending));
  try { F.METHODS.var_monte_carlo.status = "qualified"; } catch { /* frozen */ }
  check("a caller cannot promote a pending method", codeOf(() => F.requireQualified("var_monte_carlo")) === "methodology_pending" && ids.every((id) => Object.isFrozen(F.METHODS[id]) && Object.values(F.METHODS[id]).every((v) => Object.isFrozen(v))));
  check("requireQualified: names from Object.prototype are unknown methods", codeOf(() => F.requireQualified("constructor")) === "unknown_method" && codeOf(() => F.requireQualified("__proto__")) === "unknown_method");
  const evidence = [...new Set(q.flatMap((id) => F.METHODS[id].evidence.map((e) => e.split("#")[0])))];
  const missing = evidence.filter((f) => !fs.existsSync(path.join(root, f)));
  check("registry: evidence files exist, except the INT-044 comparison that lands with #1112", missing.every((f) => f === "test/intel-numref.mjs"), missing);
  const anchors = [...new Set(q.flatMap((id) => F.METHODS[id].evidence.filter((e) => e.startsWith("test/intel-finmath.mjs#")).map((e) => e.split("#")[1])))];
  const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  check("registry: every finmath evidence anchor names a section of this test file", anchors.every((a) => self.includes(`// #${a}`)), anchors.filter((a) => !self.includes(`// #${a}`)));
  const file = path.join(root, "tools/intel/contracts/finmath.v1.json");
  const onDisk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  check("contract file matches the module (regenerate with: node tools/intel/lib/finmath-contract.mjs)", JSON.stringify(onDisk) === JSON.stringify(F.contract()));
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/finmath.js"), "utf8");
  check("finmath.js imports nothing (pure; no worker/, no network)", !/\bimport\s|\brequire\s*\(|\bfetch\s*\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
  check("finmath.js uses no randomness or clock", !/Math\.random|Date\.now|new Date|performance\.now/.test(src));
  const prodImports = execImports(path.join(root, "worker"));
  check("production worker/ never imports finmath", !prodImports.some((l) => l.includes("finmath")), prodImports.filter((l) => l.includes("finmath")));
}

function execImports(dir) {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(m?js|ts)$/.test(e.name)) for (const line of fs.readFileSync(p, "utf8").split("\n")) if (/\bimport\b|\brequire\(/.test(line) && /tools\/intel/.test(line)) out.push(`${path.relative(root, p)}: ${line.trim()}`); } };
  walk(dir);
  return out;
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
