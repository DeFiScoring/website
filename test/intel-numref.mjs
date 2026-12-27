/* INT-044 (#1112): independent numerical reference implementations.
 * 1. Qualify the reference itself against textbook constants and exact
 *    identities (so a wrong reference cannot pass silently).
 * 2. Compare tools/intel/lib/finmath.js (INT-043) with it on known-answer and
 *    adversarial fixtures, using the documented tolerances in
 *    test/fixtures/intel/finmath/tolerances.json.
 * Offline, synthetic, deterministic.
 *   node --import ./test/lib/net-guard.mjs test/intel-numref.mjs
 *   node test/intel-numref.mjs --write-known-answers   (regenerates the pinned file)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as N from "../tools/intel/lib/numref.js";
import * as F from "../tools/intel/lib/finmath.js";
import * as V from "../tools/intel/finance/finmath-vectors.mjs";
import * as prodDecimal from "../worker/lib/decimal.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? `${v}n` : v))).slice(0, 600)));
}
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const TOL = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/intel/finmath/tolerances.json"), "utf8"));
const EPS = Number.EPSILON;
const within = (f, r, t) => {
  if (t.exact) return f === r || (f === 0 && r === 0);
  return f === r || Math.abs(f - r) <= Math.max(t.abs ?? 0, (t.rel ?? 0) * Math.abs(r));
};
// Track the worst observed error per function, reported at the end.
const worst = {};
function cmp(fn, f, r, ctx, tol = TOL.functions[fn]) {
  const err = Math.abs(f - r), relErr = r === 0 ? err : err / Math.abs(r);
  if (!worst[fn] || relErr > worst[fn].rel) worst[fn] = { rel: relErr, abs: err, ctx };
  return within(f, r, tol) ? null : { fn, ctx, finmath: f, ref: r, abs: err, rel: relErr };
}
const toNum = N.ratToNumber;

check("tolerances file: contract version matches numref", TOL.contract === N.CONTRACT_VERSION);

/* ============ 1. Qualify the reference itself ============ */
{
  const c = N.constantsAt(50);
  const ok = ["pi", "e", "ln2", "sqrt2"].every((k) => N.ratToFixedString(c[k], 48, "toward_zero") === N.CONSTANTS[`${k}_50`].slice(0, 50));
  check("reference: pi, e, ln 2, sqrt 2 to 48 digits match the textbook constants", ok, Object.fromEntries(Object.entries(c).map(([k, v]) => [k, N.ratToFixedString(v, 48, "toward_zero")])));
  check("reference: ratOfNumber(0.1) is 3602879701896397 / 2^55", (() => { const r = N.ratOfNumber(0.1); return r.n === 3602879701896397n && r.d === 2n ** 55n; })());
  check("reference: ratOfNumber of the smallest subnormal is 2^-1074", (() => { const r = N.ratOfNumber(5e-324); return r.n === 1n && r.d === 2n ** 1074n; })());
  check("reference: ratOfNumber(-0) is 0 and ratOfNumber(2^1023) exact", N.ratOfNumber(-0).n === 0n && N.ratOfNumber(2 ** 1023).n === 2n ** 1023n);
  check("reference: ratToNumber round-trips 10000 seeded doubles exactly", (() => { const r = rng(42); for (let i = 0; i < 10000; i++) { const x = (r() - 0.5) * 10 ** Math.floor(r() * 600 - 300); if (toNum(N.ratOfNumber(x)) !== x) return false; } return true; })());
  // Textbook values (16+ digit tables): the reference must reproduce them at exact rational arguments.
  const tb = [
    ["N(0)", N.normCdfRef(N.R0), "0.500000000000000000000"],
    ["N(-1)", N.normCdfRef(N.rint(-1)), "0.158655253931457051415"],
    ["N(1.96)", N.normCdfRef(N.rat(196n, 100n)), "0.975002104851779565863"],
    ["N^-1(0.975)", N.normInvRef(N.rat(975n, 1000n)), "1.959963984540054235525"],
    ["N^-1(0.99)", N.normInvRef(N.rat(99n, 100n)), "2.326347874040841100886"],
    ["N^-1(0.999)", N.normInvRef(N.rat(999n, 1000n)), "3.090232306167813541540"],
    ["phi(0)", N.normPdfRef(N.R0), "0.398942280401432677940"],
  ];
  const bad = tb.filter(([, v, want]) => N.ratToFixedString(v, 21, "half_even") !== want).map(([k, v, want]) => ({ k, got: N.ratToFixedString(v, 21, "half_even"), want }));
  check("reference: normal CDF, inverse and density reproduce 21-digit textbook values", bad.length === 0, bad);
  // 1 - (1-p)^t = p t (1 - (t-1) p / 2 + …): for these p the first term is exact far beyond a double.
  const near = (r, w) => Math.abs(toNum(r) / w - 1) < 1e-15;
  check("reference: default probabilities keep their digits when tiny", [1e-18, 1e-40, 1.2345678901234567e-50, 1e-100, 1e-300].every((p) => near(N.pdHorizonRef(p, 1), p) && near(N.hazardFromPdRef(p, 1), p) && near(N.pdFromHazardRef(p, 1), p)));
  check("reference: and when the horizon is tiny", near(N.pdHorizonRef(0.5, 1e-70), Math.LN2 * 1e-70) && near(N.pdFromHazardRef(1e-70, 1e-70), 1e-140));
  check("reference: N(x) + N(-x) = 1 to 40 digits", [N.rat(1n, 3n), N.rint(5), N.rat(373n, 10n)].every((x) => { const s = N.radd(N.normCdfRef(x, 40), N.normCdfRef(N.rneg(x), 40)); return N.ratToFixedString(s, 38, "half_even") === "1." + "0".repeat(38); }));
  check("reference: N^-1(N(x)) = x to 30 digits in the far tail", (() => { const x = N.rat(-35n, 1n); const back = N.normInvRef(N.normCdfRef(x, 60), 40); return N.ratToFixedString(back, 30, "half_even") === "-35." + "0".repeat(30); })());
  check("reference: Mills-ratio asymptotics in the far tail: N(-37) x 37 sqrt(2 pi) e^(37^2/2) ~ 1 - 1/37^2", (() => {
    const v = toNum(N.normCdfRef(-37, 30)); const approx = Math.exp(-684.5) / (37 * Math.sqrt(2 * Math.PI)) * (1 - 1 / 1369 + 3 / 1369 ** 2);
    return Math.abs(v / approx - 1) < 1e-6;
  })());
  check("reference: exp(ln 10) = 10 and ln(e^5) = 5 at 50 digits", (() => {
    const D = 50; const P = 10n ** 50n;
    const ten = N.fexp(N.fln(10n * P, D), D); const five = N.fln(N.fexp(5n * P, D), D);
    return (ten - 10n * P < 10n ** 3n && 10n * P - ten < 10n ** 3n) && (five - 5n * P < 10n ** 3n && 5n * P - five < 10n ** 3n);
  })());
  check("reference: exact sum of [1, 1e100, 1, -1e100] is 2", N.ratToNumber(N.sumRef([1, 1e100, 1, -1e100])) === 2);
  check("reference: exact variance of [1,2,3,4] (sample) is 5/3", (() => { const v = N.varianceRef([1, 2, 3, 4]); return v.n === 5n && v.d === 3n; })());
  check("reference: Acerbi-Tasche ES on 1..10 losses at 0.85 is exactly 29/3", (() => { const v = N.historicalEsRef([-1, -2, -3, -4, -5, -6, -7, -8, -9, -10], 0.85); return v.n === 29n && v.d === 3n; })());
  check("reference: ratRound modes agree with worker/lib/decimal.js round (half-even) on 1000 seeded decimals", (() => { const r = rng(5); for (let i = 0; i < 1000; i++) { const s = `${r() < 0.5 ? "-" : ""}${Math.floor(r() * 1e6)}.${String(Math.floor(r() * 1e8)).padStart(8, "0")}`; const k = Math.floor(r() * 7); const ours = N.ratToFixedString(N.ratOfDecimalText(s), k, "half_even"); if (prodDecimal.cmp(ours, prodDecimal.round(s, k)) !== 0) return false; } return true; })());
}

/* ============ 2. finmath vs reference ============ */

// #rounding
{
  const r = rng(21); const bad = [];
  for (let i = 0; i < 3000; i++) {
    const n = BigInt(Math.floor((r() - 0.5) * 2e15)), d = BigInt(1 + Math.floor(r() * 1e6));
    for (const m of F.ROUNDING_MODES) {
      const ours = F.divRound(n, d, m), ref = N.ratRound(N.rat(n, d), 0, m);
      if (ours !== ref) bad.push({ n, d, m, ours, ref });
    }
  }
  // exact ties, both signs, every mode
  for (const n of [-35n, -25n, -15n, -5n, 5n, 15n, 25n, 35n]) for (const m of F.ROUNDING_MODES) if (F.divRound(n, 10n, m) !== N.ratRound(N.rat(n, 10n), 0, m)) bad.push({ n, m, tie: true });
  check("decimal rounding: finmath divRound = numref ratRound, 7 modes x 3000 seeded + all signed ties (exact)", bad.length === 0, bad.slice(0, 3));
  const bad2 = [];
  for (let i = 0; i < 2000; i++) {
    const x = (r() - 0.5) * 10 ** Math.floor(r() * 40 - 20), digits = Math.floor(r() * 25), m = F.ROUNDING_MODES[i % 7];
    if (F.roundNumber(x, digits, m) !== N.ratToFixedString(N.ratOfNumber(x), digits, m)) bad2.push({ x, digits, m });
  }
  check("decimal rounding: finmath roundNumber = numref on the exact binary value (2000 seeded, exact)", bad2.length === 0, bad2.slice(0, 3));
  const bad3 = [];
  const specials = [5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, 0.1, 2.675, 1 / 3, -1e-300, 2 ** 53 + 2];
  for (let i = 0; i < 3000; i++) specials.push((r() - 0.5) * 10 ** Math.floor(r() * 616 - 308));
  for (const x of specials) { const a = F.exactDecimalOfNumber(x), b = N.ratOfNumber(x); if (a.units * b.d !== b.n * 10n ** BigInt(a.scale)) bad3.push(x); }
  check("exactDecimalOfNumber = numref ratOfNumber on subnormal, max, and 3000 seeded doubles (exact)", bad3.length === 0, bad3.slice(0, 3));
}

// #sum #variance
{
  const r = rng(31); const bad = [];
  const cases = [
    [1, 1e100, 1, -1e100], [1e308, -1e308, 1e-308], [0.1, 0.2, 0.3, -0.6], [5e-324, 5e-324, -5e-324],
    Array.from({ length: 1000 }, (_, i) => (i % 2 ? 1 : -1) * (1 + i * EPS)),
    Array.from({ length: 2000 }, () => (r() - 0.5) * 10 ** Math.floor(r() * 40 - 20)),
    Array.from({ length: 500 }, () => 1e16 + Math.floor(r() * 4)), // above 2^53: integers only, cancellation
  ];
  for (let i = 0; i < 200; i++) cases.push(Array.from({ length: 1 + Math.floor(r() * 300) }, () => (r() - 0.5) * 10 ** Math.floor(r() * 30 - 15)));
  for (const xs of cases) {
    const f = F.sum(xs), ref = toNum(N.sumRef(xs));
    const bound = 2 * EPS * Math.abs(ref) + xs.length * EPS * EPS * xs.reduce((a, b) => a + Math.abs(b), 0);
    if (!(Math.abs(f - ref) <= bound)) bad.push({ n: xs.length, f, ref, bound });
    cmp("sum", f, ref, xs.length, { rel: 1 }); // record worst only
  }
  check(`sum: within Neumaier's bound on ${cases.length} cases (cancellation, 1e308, subnormals, > 2^53)`, bad.length === 0, bad.slice(0, 3));
  const vb = [];
  for (let i = 0; i < 150; i++) {
    const n = 2 + Math.floor(r() * 200), off = [0, 1, 1e6, 1e9][i % 4];
    const xs = Array.from({ length: n }, () => off + Math.round((r() - 0.5) * 1e4) / 16);
    const e = cmp("variance", F.variance(xs), toNum(N.varianceRef(xs)), { n, off });
    if (e) vb.push(e);
  }
  check("variance: within 1e-13 relative on 150 seeded samples, offsets up to 1e9", vb.length === 0, vb.slice(0, 3));
  const mb = [];
  for (let i = 0; i < 100; i++) { const xs = Array.from({ length: 1 + Math.floor(r() * 100) }, () => (r() - 0.5) * 1e6); const e = cmp("mean", F.mean(xs), toNum(N.meanRef(xs)), i, { rel: 1e-15 }); if (e) mb.push(e); }
  check("mean: within 1e-15 relative on 100 seeded samples", mb.length === 0, mb.slice(0, 3));
}

// #norm_cdf
{
  const bad = [];
  for (let x = -38.6; x <= 8.4; x += 0.0517) {
    const ref = toNum(N.normCdfRef(x, 30)), f = F.normCdf(x);
    const t = ref < 2.2250738585072014e-308 ? { abs: TOL.functions.normCdf.subnormal_abs } : TOL.functions.normCdf;
    const e = cmp("normCdf", f, ref, x, t);
    if (e) bad.push(e);
  }
  for (const x of [-37.5, -35.17, -30.123, -12.3, -8, -5.0000001, -2.828427124746190, -1.4142135623730951, -1.414213562373095, -1e-300, 5e-324, 0, 1e-10, 1.4142135623730951, 2.828427124746190, 8.29]) {
    const ref = toNum(N.normCdfRef(x, 30));
    const e = cmp("normCdf", F.normCdf(x), ref, x);
    if (e) bad.push(e);
  }
  check("normCdf: within 1e-14 relative (2 subnormal steps when subnormal) on 910 grid points and the series/CF branch edges", bad.length === 0, bad.slice(0, 3));
  const pb = [];
  const pxs = [0, 0.5, 1, 2.5, 5, 10, 20, 37, 1e-300];
  for (let x = -37; x <= 37; x += 0.1373) pxs.push(x); // squares that round, where exp(-x*x/2) alone loses x^2 eps
  for (const x of pxs) { const e = cmp("normPdf", F.normPdf(x), toNum(N.normPdfRef(x, 40)), x); if (e) pb.push(e); }
  check(`normPdf: within 2e-15 relative on ${pxs.length} points, and 0 where no double is small enough`, pb.length === 0 && [40, -1e200, Number.MAX_VALUE].every((x) => F.normPdf(x) === 0), pb.slice(0, 3));
}

// #norm_inv
{
  const bad = [];
  const ps = [5e-324, 1e-320, 2.2250738585072014e-308, 1e-300, 1.1e-250, 1e-250, 9e-251, 1e-200, 1e-100, 1e-50, 1e-20, 1e-10, 1e-5, 0.001, 0.01, 0.0242, 0.0243, 0.025, 0.05, 0.1, 0.2, 0.3, 0.4, 0.4999999, 0.5000001, 0.6, 0.75, 0.9, 0.95, 0.975, 0.99, 0.999, 0.9999999, 1 - 1e-12, 0.9999999999999999];
  for (const p of ps) { const e = cmp("normInv", F.normInv(p), toNum(N.normInvRef(p, 30)), p); if (e) bad.push(e); }
  check(`normInv: within abs 2e-14 / rel 4e-15 on ${ps.length} points from 2^-1074 to 1 - 2^-53 incl. the 1e-250 switch`, bad.length === 0, bad.slice(0, 3));
}

// #quantile
{
  const r = rng(41); const bad = [];
  for (let i = 0; i < 300; i++) {
    const n = 1 + Math.floor(r() * 200);
    const xs = Array.from({ length: n }, () => (i % 3 === 0 ? Math.floor(r() * 5) : (r() - 0.5) * 10 ** Math.floor(r() * 10)));
    for (const p of [0, 0.01, 0.07, 0.25, 0.5, 0.9, 0.95, 0.975, 0.99, 1, r()]) {
      const t1 = cmp("quantile_type1", F.quantile(xs, p, "type1"), toNum(N.quantileType1Ref(xs, p)), { n, p });
      if (t1) bad.push(t1);
      const range = Math.max(...xs) - Math.min(...xs);
      const t7 = cmp("quantile_type7", F.quantile(xs, p, "type7"), toNum(N.quantileType7Ref(xs, p)), { n, p }, { abs: (n + 2) * EPS * range });
      if (t7) bad.push(t7);
    }
  }
  check("quantile: type1 exact and type7 within (n + 2) eps x range on 3300 seeded cases incl. ties", bad.length === 0, bad.slice(0, 3));
}

// #var_es
{
  const r = rng(51); const bad = [];
  for (let i = 0; i < 400; i++) {
    const n = 1 + Math.floor(r() * 400);
    const pnl = Array.from({ length: n }, () => (i % 4 === 0 ? Math.round((r() - 0.6) * 20) : (r() - 0.55) * 10 ** Math.floor(r() * 8)));
    for (const a of [0.5, 0.9, 0.95, 0.975, 0.99, 0.995, 0.999, 0.9999]) {
      const v = cmp("historicalVar", F.historicalVar(pnl, a), toNum(N.historicalVarRef(pnl, a)), { n, a }); if (v) bad.push(v);
      const e = cmp("historicalEs", F.historicalEs(pnl, a), toNum(N.historicalEsRef(pnl, a)), { n, a }); if (e) bad.push(e);
    }
  }
  check("historical VaR exact and ES within 1e-14 on 3200 seeded cases (n from 1, ties, alpha up to 0.9999)", bad.length === 0, bad.slice(0, 3));
  const nb = [];
  for (const mu of [-3, 0, 0.5]) for (const sigma of [0, 1e-8, 1, 250]) for (const alpha of [0.5, 0.9, 0.95, 0.975, 0.99, 0.999, 0.99999]) {
    const v = cmp("normalVar", F.normalVar({ mu, sigma, alpha }), toNum(N.normalVarRef({ mu, sigma, alpha })), { mu, sigma, alpha }, { abs: TOL.functions.normalVar.abs * Math.max(1, sigma), rel: TOL.functions.normalVar.rel });
    if (v) nb.push(v);
    const e = cmp("normalEs", F.normalEs({ mu, sigma, alpha }), toNum(N.normalEsRef({ mu, sigma, alpha })), { mu, sigma, alpha }, { abs: TOL.functions.normalEs.abs * Math.max(1, sigma), rel: TOL.functions.normalEs.rel });
    if (e) nb.push(e);
  }
  check("normal VaR/ES within 1e-14 (x sigma) on 84 parameter combinations", nb.length === 0, nb.slice(0, 3));
}

// #pd
{
  const bad = [];
  for (const p of [0, 1e-18, 1e-9, 1e-4, 0.01, 0.05, 0.2, 0.5, 0.9, 0.999999]) for (const t of [0, 0.25, 1, 2.5, 10, 30, 100]) {
    const e = cmp("pdHorizon", F.pdHorizon(p, t), toNum(N.pdHorizonRef(p, t)), { p, t }); if (e) bad.push(e);
    if (p < 1 && t > 0) { const h = cmp("hazardFromPd", F.hazardFromPd(p, t), toNum(N.hazardFromPdRef(p, t)), { p, t }); if (h) bad.push(h); }
  }
  for (const lam of [0, 1e-12, 0.001, 0.05, 0.7, 3]) for (const t of [0, 0.5, 1, 7, 40]) { const e = cmp("pdFromHazard", F.pdFromHazard(lam, t), toNum(N.pdFromHazardRef(lam, t)), { lam, t }); if (e) bad.push(e); }
  check("PD horizon, hazard and inverse within tolerance on 160 grid points (PD to 1e-18, t to 100 years)", bad.length === 0, bad.slice(0, 3));
}

// #vasicek
{
  const bad = [];
  for (const pd of [1e-6, 0.0003, 0.01, 0.05, 0.2, 0.6]) for (const rho of [0, 0.03, 0.12, 0.24, 0.5, 0.9]) for (const q of [0.001, 0.5, 0.99, 0.999, 0.99999]) {
    const e = cmp("vasicekConditionalPd", F.vasicekConditionalPd(pd, rho, q), toNum(N.vasicekRef(pd, rho, q)), { pd, rho, q }); if (e) bad.push(e);
  }
  check("Vasicek conditional PD within 1e-12 relative on 180 combinations (rho to 0.9, q to 0.99999)", bad.length === 0, bad.slice(0, 3));
}

// #ecl
{
  const r = rng(61); const bad = [];
  for (let i = 0; i < 120; i++) {
    const args = { pd12: [0, 1e-12, r() * 0.1, 1][i % 4], lgd: r(), ead: r() * 10 ** Math.floor(r() * 10), eir: [0, 0.03, 0.25, 1][i % 4], timing: [1, 0.5, 0, r()][Math.floor(i / 4) % 4] };
    const e = cmp("ecl12m", F.ecl12m(args), toNum(N.ecl12mRef(args)), args); if (e) bad.push(e);
  }
  for (let i = 0; i < 120; i++) {
    const T = 1 + Math.floor(r() * 100);
    let mass = 0; const m = Array.from({ length: T }, () => { const x = r() * (0.9 - mass) / T; mass += x; return x; });
    const args = { marginalPd: m, lgd: i % 2 ? r() : Array.from({ length: T }, () => r()), ead: Array.from({ length: T }, (_, t) => 1e6 * (1 - t / (T + 1))), eir: [0, 0.02, 0.15, 0.8][i % 4], periodYears: [1, 0.25, 1 / 12, 0.5][Math.floor(i / 4) % 4] };
    const e = cmp("eclLifetime", F.eclLifetime(args), toNum(N.eclLifetimeRef(args)), { T, eir: args.eir, periodYears: args.periodYears }); if (e) bad.push(e);
  }
  check("ECL 12-month (1e-14) and lifetime (1e-13, up to 100 periods, monthly to annual) on 240 seeded cases", bad.length === 0, bad.slice(0, 3));
}

// #ecl_receipt
{
  // Independent oracle: exact rationals (numref) and numref's own rounding,
  // compared as strings with finmath's decimal receipt. No tolerance.
  const ref = ({ pd12, lgd, ead, eir = "0", scale, rounding }) => N.ratToFixedString(
    N.rdiv(N.rmul(N.rmul(N.ratOfDecimalText(pd12), N.ratOfDecimalText(lgd)), N.ratOfDecimalText(ead)), N.radd(N.R1, N.ratOfDecimalText(eir))), scale, rounding);
  const r = rng(67); const bad = [];
  const dec = (digits, maxInt) => `${Math.floor(r() * (maxInt + 1))}.${String(Math.floor(r() * 10 ** digits)).padStart(digits, "0")}`;
  const modes = ["half_even", "half_up", "half_down", "floor", "ceil", "toward_zero", "away_from_zero"];
  for (let i = 0; i < 700; i++) {
    const args = { pd12: `0.${String(Math.floor(r() * 1e6)).padStart(6, "0")}`, lgd: i % 50 === 0 ? "1" : `0.${String(Math.floor(r() * 1e4)).padStart(4, "0")}`, ead: dec(Math.floor(r() * 4), 10 ** (1 + Math.floor(r() * 8))), eir: i % 3 ? dec(4, 0) : "0", scale: Math.floor(r() * 7), rounding: modes[i % 7], currency: "USD", provenance: "seeded synthetic case" };
    const got = F.ecl12mReceipt(args).expected, want = ref(args);
    if (got !== want) bad.push({ args, got, want });
  }
  // Ties built on purpose: x.5 at the last place, both signs of parity.
  for (const [pd12, scale] of [["0.0125", 3], ["0.0135", 3], ["0.25", 1], ["0.35", 1], ["0.000005", 5]]) for (const rounding of modes) {
    const args = { pd12, lgd: "1", ead: "1", scale, rounding, currency: "USD", provenance: "tie" };
    const got = F.ecl12mReceipt(args).expected, want = ref(args);
    if (got !== want) bad.push({ args, got, want });
  }
  check("ECL receipt: exact string agreement with the numref rational oracle on 700 seeded cases and 35 constructed ties, all 7 rounding modes", bad.length === 0, bad.slice(0, 3));
  check("ECL receipt: the architecture example agrees with the oracle at 900.00", ref({ pd12: "0.02", lgd: "0.45", ead: "100000", scale: 2, rounding: "half_even" }) === "900.00");
}

/* ============ 3. Pinned known answers ============ */
// Doubles computed by the reference, pinned so that a change in EITHER module
// shows up: numref must reproduce them bit for bit, finmath within tolerance.
{
  const file = path.join(root, "test/fixtures/intel/finmath/known-answers.json");
  const KA = [
    ["normCdf", [1.96]], ["normCdf", [-1.96]], ["normCdf", [-8]], ["normCdf", [-37]], ["normCdf", [-38.4]],
    ["normInv", [0.975]], ["normInv", [0.99]], ["normInv", [0.999]], ["normInv", [1e-300]], ["normInv", [5e-324]],
    ["vasicekConditionalPd", [0.01, 0.12, 0.999]], ["vasicekConditionalPd", [0.01, 0.12, 0.5]],
    ["pdHorizon", [0.02, 5]], ["hazardFromPd", [0.5, 1]], ["pdHorizon", [1e-18, 1]],
    ["normalVar", [{ mu: 0, sigma: 1, alpha: 0.99 }]], ["normalEs", [{ mu: 0, sigma: 1, alpha: 0.975 }]],
    ["ecl12m", [{ pd12: 0.02, lgd: 0.45, ead: 1e6, eir: 0.05 }]],
    ["eclLifetime", [{ marginalPd: [0.02, 0.03], lgd: 0.4, ead: [100, 80], eir: 0.05, periodYears: 0.25 }]],
    ["historicalEs", [[-1, -2, -3, -4, -5, -6, -7, -8, -9, -10], 0.85]],
  ];
  const REF = {
    normCdf: (x) => N.normCdfRef(x, 30), normInv: (p) => N.normInvRef(p, 30), vasicekConditionalPd: (a, b, c) => N.vasicekRef(a, b, c),
    pdHorizon: (a, b) => N.pdHorizonRef(a, b), hazardFromPd: (a, b) => N.hazardFromPdRef(a, b), normalVar: (o) => N.normalVarRef(o), normalEs: (o) => N.normalEsRef(o),
    ecl12m: (o) => N.ecl12mRef(o), eclLifetime: (o) => N.eclLifetimeRef(o), historicalEs: (p, a) => N.historicalEsRef(p, a),
  };
  const computed = KA.map(([fn, args]) => ({ fn, args, value: toNum(REF[fn](...args)), digits40: N.ratToFixedString(REF[fn](...args), 40, "half_even").replace(/0+$/, "") }));
  if (process.argv.includes("--write-known-answers")) {
    fs.writeFileSync(file, JSON.stringify({ $comment: "INT-044 (#1112): pinned reference answers. value = nearest double to the numref result; digits40 = the numref result to 40 places. Regenerate only after reviewing a change: node test/intel-numref.mjs --write-known-answers", contract: N.CONTRACT_VERSION, cases: computed }, null, 1) + "\n");
    console.log(`wrote ${path.relative(root, file)}`);
  }
  const pinned = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { cases: [] };
  check("known answers: numref reproduces every pinned double bit for bit", pinned.cases.length === KA.length && computed.every((c, i) => Object.is(c.value, pinned.cases[i].value)), computed.filter((c, i) => !Object.is(c.value, pinned.cases[i]?.value)).map((c) => c.fn));
  const bad = [];
  for (const c of pinned.cases) { const e = cmp(c.fn, F[c.fn](...c.args), c.value, c.args); if (e) bad.push(e); }
  check("known answers: finmath within the documented tolerance of every pinned answer", bad.length === 0, bad);
}

/* ============ 3b. Language-neutral vectors and rational inputs ============ */
{
  const text = fs.readFileSync(V.VECTORS_FILE, "utf8"), file = JSON.parse(text);
  check("vectors: the generator writes vectors.v1.json byte for byte", V.vectorsText() === text);
  check("vectors: the digest covers the cases as stored, and one changed character changes it", V.casesDigest(file.cases) === file.cases_sha256 && V.casesDigest([{ ...file.cases[0], expected: "9" }, ...file.cases.slice(1)]) !== file.cases_sha256);
  const texts = (x) => (Array.isArray(x) ? x.flatMap(texts) : typeof x === "object" ? Object.values(x).flatMap(texts) : [x]);
  check("vectors: ASCII, no JSON number anywhere, unique ids, and every method has cases, units, a formula and tolerances", /^[\x20-\x7e\n]*$/.test(text) && texts(file).every((x) => typeof x === "string")
    && new Set(file.cases.map((c) => c.id)).size === file.cases.length && Object.entries(file.methods).every(([k, m]) => file.cases.some((c) => c.method === k) && m.units.expected && m.formula && m.tolerance.exact_arithmetic && m.tolerance.binary64)
    && file.cases.every((c) => file.methods[c.method] && Object.keys(c.inputs).every((k) => file.methods[c.method].units[k])));
  check("vectors: the versions are the ones of the two modules", file.methodology === F.CONTRACT_VERSION && file.reference === N.CONTRACT_VERSION);
  const run = V.compareFinmath(F, file), wrong = run.results.filter((r) => !r.ok);
  check(`vectors: finmath is within tolerance on all ${file.cases.length} cases`, run.results.length === file.cases.length && wrong.length === 0, wrong);
  const off = { ...F, ecl12m: (i) => F.ecl12m({ ...i, timing: 0 }), normInv: (p) => F.normInv(p) + 1e-12, historicalVar: (x, a) => F.quantile(x.map((v) => -v), a, "type7"), rescale: (d, k) => F.rescale(d, k, "half_up") };
  const seen = new Set(V.compareFinmath(off, file).results.filter((r) => !r.ok).map((r) => r.id.replace(/-\d+$/, "")));
  check("vectors: a wrong discount, a normInv off by 1e-12, another quantile and an ignored rounding mode are each found", JSON.stringify([...seen].sort()) === JSON.stringify(["decimal_rounding", "ecl_12m", "historical_var", "norm_inv"]), [...seen]);
  // Hand values, so that the file is not only its own witness.
  const of = (id) => file.cases.find((c) => c.id === id).expected;
  check("vectors: hand values (9000/1.05 = 60000/7, no discount 9000, ES 29/3, VaR of ten losses at 0.9 = 9, 2.5 half even = 2)", of("ecl_12m-1") === "60000/7" && of("ecl_12m-2") === "9000" && of("historical_es-4") === "29/3" && of("historical_var-3") === "9"
    && file.cases.find((c) => c.inputs.value === "2.5" && c.inputs.mode === "half_even").expected === "2");
  const d = N.ratOfDecimalText, same = (a, b) => N.rcmp(a, b) === 0;
  check("rational inputs: 1/2 gives what the double 0.5 gives, for every reference", [
    [N.pdHorizonRef, 0.5, 2], [N.hazardFromPdRef, 0.5, 2], [N.pdFromHazardRef, 0.5, 2], [N.vasicekRef, 0.5, 0.25, 0.75], [N.vasicekRef, 0, 0.25, 0.75], [N.vasicekRef, 1, 0.25, 0.75], [N.pdHorizonRef, 1, 0], [N.normCdfRef, 0.5], [N.normPdfRef, 0.5], [N.normInvRef, 0.25],
  ].every(([f, ...a]) => same(f(...a), f(...a.map((x) => d(String(x)))))) && same(N.historicalEsRef([-1, 2, -3], 0.5), N.historicalEsRef(["-1", "2", "-3"].map(d), d("0.5"))) && same(N.quantileType7Ref([1, 2, 4], 0.25), N.quantileType7Ref(["1", "2", "4"].map(d), d("0.25"))));
  const refused = (f) => { try { f(); return false; } catch (e) { return e instanceof N.NumRefError; } };
  check("rational inputs: text, null, a plain object and a rational below the smallest double are refused", ["0.5", null, {}, { n: 1, d: 2 }].every((x) => refused(() => N.pdHorizonRef(x, 1)) && refused(() => N.normCdfRef(x)) && refused(() => N.normInvRef(x))) && refused(() => N.pdHorizonRef(N.rat(1n, 10n ** 400n), 1)));
}

/* ============ 4. Independence and contract ============ */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/numref.js"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("numref.js imports nothing (in particular not finmath.js)", !/\bimport\s|\brequire\s*\(|\bfetch\s*\(/.test(code));
  check("numref.js uses no randomness or clock", !/Math\.random|Date\.now|new Date|performance\.now/.test(code));
  const fsrc = fs.readFileSync(path.join(root, "tools/intel/lib/finmath.js"), "utf8");
  const shared = ["2.515517", "0.802853", "1.432788"].filter((c) => code.includes(c));
  check("numref does not reuse finmath's inverse-normal starting coefficients (A&S 26.2.23)", shared.length === 0 && fsrc.includes("2.515517"), shared);
  check("numref does not use finmath's continued fraction or compensated sum", !/Lentz|laplaceCf|neumaier/i.test(code));
  const fnsCovered = Object.keys(TOL.functions);
  check("every tolerance entry is exercised", fnsCovered.every((fn) => worst[fn] || ["decimal_rounding", "exactDecimalOfNumber"].includes(fn)), fnsCovered.filter((fn) => !worst[fn]));
  const evidence = Object.values(F.METHODS).filter((m) => m.status === "qualified").flatMap((m) => m.evidence).filter((e) => e.startsWith("test/intel-numref.mjs#")).map((e) => e.split("#")[1]);
  const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const missing = [...new Set(evidence)].filter((a) => !new RegExp(`// (#\\w+ )*#${a}\\b`).test(self));
  check("every finmath evidence anchor into this file names a section here", missing.length === 0, missing);
}

console.log("\nworst observed error per function (finmath vs reference):");
for (const [fn, w] of Object.entries(worst).sort()) console.log(`  ${fn.padEnd(22)} rel ${w.rel.toExponential(2)}  abs ${w.abs.toExponential(2)}  at ${String(JSON.stringify(w.ctx ?? null)).slice(0, 60)}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
