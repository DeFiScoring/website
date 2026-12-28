/* Known-answer vectors for the finmath methods (INT-044, DeFiScoring/website#1112).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * test/fixtures/intel/finmath/vectors.v1.json holds inputs and answers as exact
 * text, so an implementation in any language can be tested against numref.js
 * without copying code. Every answer comes from numref.js, never from finmath.js.
 * test/intel-numref.mjs builds the file again and compares it byte for byte.
 *   node tools/intel/finance/finmath-vectors.mjs --write   (only after reviewing a change)
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as N from "../lib/numref.js";

export const VECTORS_FILE = fileURLToPath(new URL("../../../test/fixtures/intel/finmath/vectors.v1.json", import.meta.url));
const TOLERANCES = JSON.parse(fs.readFileSync(new URL("../../../test/fixtures/intel/finmath/tolerances.json", import.meta.url), "utf8")).functions;
const DIGITS = 40;

const dec = N.ratOfDecimalText;
const all = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.map(dec) : dec(v)]));
/** A reduced fraction "n/d", or an integer. */
export const exactText = (r) => (r.d === 1n ? String(r.n) : `${r.n}/${r.d}`);
/** 40 significant digits, half to even, as a plain decimal. */
export function digitsText(r) {
  if (r.n === 0n) return "0";
  const abs = N.rat(r.n < 0n ? -r.n : r.n, r.d);
  let places = DIGITS;
  while (N.rcmp(N.rmul(abs, N.rat(10n ** BigInt(places))), N.rat(10n ** BigInt(DIGITS - 1))) < 0) places++;
  while (places > 0 && N.rcmp(N.rmul(abs, N.rat(10n ** BigInt(places))), N.rat(10n ** BigInt(DIGITS))) >= 0) places--;
  const t = N.ratToFixedString(r, places, "half_even");
  return t.includes(".") ? t.replace(/\.?0+$/, "") : t;
}

const EXACT = "exact", SIGNIFICANT = `${DIGITS} significant digits`;
const num = (names, unit) => Object.fromEntries(names.map((k) => [k, unit]));
/** binary64 names the entry of tolerances.json that applies to a double-precision implementation. */
const METHODS = {
  decimal_rounding: { binary64: "decimal_rounding", result: EXACT, units: { value: "any", digits: "places after the point", mode: "rounding mode", expected: "as value, with exactly `digits` places" },
    formula: "value rounded to `digits` places. floor and ceil go to -inf and +inf; toward_zero and away_from_zero by sign; half_* go to the nearest, and a tie goes away from zero (half_up), toward zero (half_down) or to the even digit (half_even).",
    run: ({ value, digits, mode }) => N.ratToFixedString(dec(value), Number(digits), mode) },
  ecl_12m: { binary64: "ecl12m", result: EXACT, units: { ...num(["pd12", "lgd"], "fraction"), ead: "currency", eir: "fraction per year", timing: "years, 0 to 1", expected: "currency" },
    formula: "pd12 * lgd * ead / (1 + eir)^timing", run: (i) => exactText(N.ecl12mRef(all(i))) },
  ecl_lifetime: { binary64: "eclLifetime", result: EXACT, units: { ...num(["marginalPd", "lgd"], "fraction"), ead: "currency per period", eir: "fraction per year", periodYears: "years", expected: "currency" },
    formula: "sum over k = 1..n of marginalPd[k] * lgd * ead[k] / (1 + eir)^(k * periodYears)", run: (i) => exactText(N.eclLifetimeRef(all(i))) },
  historical_var: { binary64: "historicalVar", result: EXACT, units: { pnl: "currency, gains positive", alpha: "confidence level", expected: "currency, loss positive" },
    formula: "losses = -pnl in ascending order; the loss of rank ceil(n * alpha), held to 1..n (type-1 quantile)", run: (i) => exactText(N.historicalVarRef(all(i).pnl, dec(i.alpha))) },
  historical_es: { binary64: "historicalEs", result: EXACT, units: { pnl: "currency, gains positive", alpha: "confidence level", expected: "currency, loss positive" },
    formula: "integral of the type-1 loss quantile over (alpha, 1), divided by 1 - alpha (Acerbi-Tasche)", run: (i) => exactText(N.historicalEsRef(all(i).pnl, dec(i.alpha))) },
  quantile_type7: { binary64: "quantile_type7", result: EXACT, units: { xs: "any", p: "probability", expected: "as xs" },
    formula: "h = (n - 1) * p in ascending xs, linear between the ranks floor(h) + 1 and floor(h) + 2", run: (i) => exactText(N.quantileType7Ref(all(i).xs, dec(i.p))) },
  norm_cdf: { binary64: "normCdf", result: SIGNIFICANT, units: { x: "standard deviations", expected: "probability" }, formula: "standard normal distribution function", run: (i) => digitsText(N.normCdfRef(dec(i.x), 60)) },
  norm_inv: { binary64: "normInv", result: SIGNIFICANT, units: { p: "probability", expected: "standard deviations" }, formula: "inverse of norm_cdf", run: (i) => digitsText(N.normInvRef(dec(i.p), 60)) },
  pd_horizon: { binary64: "pdHorizon", result: SIGNIFICANT, units: { pd1: "probability over one year", t: "years", expected: "probability" }, formula: "1 - (1 - pd1)^t", run: (i) => digitsText(N.pdHorizonRef(dec(i.pd1), dec(i.t))) },
  hazard_from_pd: { binary64: "hazardFromPd", result: SIGNIFICANT, units: { pd: "probability over t", t: "years", expected: "per year" }, formula: "-ln(1 - pd) / t", run: (i) => digitsText(N.hazardFromPdRef(dec(i.pd), dec(i.t))) },
  pd_from_hazard: { binary64: "pdFromHazard", result: SIGNIFICANT, units: { lambda: "per year", t: "years", expected: "probability over t" }, formula: "1 - exp(-lambda * t)", run: (i) => digitsText(N.pdFromHazardRef(dec(i.lambda), dec(i.t))) },
  vasicek_conditional_pd: { binary64: "vasicekConditionalPd", result: SIGNIFICANT, units: { pd: "probability", rho: "asset correlation", q: "confidence level", expected: "probability" },
    formula: "norm_cdf((norm_inv(pd) + sqrt(rho) * norm_inv(q)) / sqrt(1 - rho))", run: (i) => digitsText(N.vasicekRef(dec(i.pd), dec(i.rho), dec(i.q), 60)) },
  normal_var: { binary64: "normalVar", result: SIGNIFICANT, units: { ...num(["mu", "sigma"], "currency, P&L"), alpha: "confidence level", expected: "currency, loss positive" }, formula: "-mu + sigma * norm_inv(alpha)", run: (i) => digitsText(N.normalVarRef(all(i), 60)) },
  normal_es: { binary64: "normalEs", result: SIGNIFICANT, units: { ...num(["mu", "sigma"], "currency, P&L"), alpha: "confidence level", expected: "currency, loss positive" }, formula: "-mu + sigma * density(norm_inv(alpha)) / (1 - alpha)", run: (i) => digitsText(N.normalEsRef(all(i), 60)) },
};

const MODES = ["floor", "ceil", "toward_zero", "away_from_zero", "half_up", "half_down", "half_even"];
const PNL = ["-120", "35", "-7", "0", "-7", "64", "-310", "12", "-45", "9", "-88", "21"];
const TEN = Array.from({ length: 10 }, (_, k) => String(-(k + 1)));
const INPUTS = {
  decimal_rounding: MODES.flatMap((mode) => [["2.5", "0"], ["-2.5", "0"], ["3.5", "0"], ["-0.0051", "2"], ["1.005", "2"], ["123456789012345678901234567890.125", "2"]].map(([value, digits]) => ({ value, digits, mode }))),
  ecl_12m: [["0.02", "0.45", "1000000", "0.05", "1"], ["0.02", "0.45", "1000000", "0", "1"], ["0.0375", "0.6", "12345.67", "0.035", "1"], ["1", "1", "0.01", "0.25", "0"], ["0", "0.45", "1000000", "0.05", "1"]].map(([pd12, lgd, ead, eir, timing]) => ({ pd12, lgd, ead, eir, timing })),
  ecl_lifetime: [
    { marginalPd: ["0.02", "0.03", "0.025"], lgd: "0.4", ead: ["100", "80", "60"], eir: "0.05", periodYears: "1" },
    { marginalPd: ["0.02", "0.03"], lgd: ["0.4", "0.5"], ead: ["1000000", "750000.5"], eir: "0", periodYears: "0.25" },
    { marginalPd: ["0.1"], lgd: "1", ead: ["1"], eir: "0.25", periodYears: "2" }],
  historical_var: [[PNL, "0.95"], [PNL, "0.5"], [TEN, "0.9"], [TEN, "0.85"], [["-5"], "0.99"]].map(([pnl, alpha]) => ({ pnl, alpha })),
  historical_es: [[PNL, "0.95"], [PNL, "0.5"], [TEN, "0.9"], [TEN, "0.85"], [["-5"], "0.99"]].map(([pnl, alpha]) => ({ pnl, alpha })),
  quantile_type7: [[["1", "2", "3", "4"], "0.5"], [["4", "1", "3", "2"], "0.25"], [["10", "20", "40"], "0.9"], [["7"], "0.3"], [["-1", "5"], "1"]].map(([xs, p]) => ({ xs, p })),
  norm_cdf: ["0", "1.96", "-1.96", "0.5", "-8", "-37"].map((x) => ({ x })),
  norm_inv: ["0.975", "0.99", "0.999", "0.5", "0.01", "0.000000000001"].map((p) => ({ p })),
  pd_horizon: [["0.02", "5"], ["0.02", "0.25"], ["0.000000000000000001", "1"], ["0", "10"], ["1", "0.5"]].map(([pd1, t]) => ({ pd1, t })),
  hazard_from_pd: [["0.5", "1"], ["0.02", "1"], ["0.1", "2.5"]].map(([pd, t]) => ({ pd, t })),
  pd_from_hazard: [["0.02", "1"], ["1.5", "2"], ["0.000001", "0.5"]].map(([lambda, t]) => ({ lambda, t })),
  vasicek_conditional_pd: [["0.01", "0.12", "0.999"], ["0.01", "0.12", "0.5"], ["0.2", "0.04", "0.999"], ["0.0003", "0.24", "0.999"]].map(([pd, rho, q]) => ({ pd, rho, q })),
  normal_var: [["0", "1", "0.99"], ["0.5", "12.25", "0.95"], ["-3", "2", "0.5"]].map(([mu, sigma, alpha]) => ({ mu, sigma, alpha })),
  normal_es: [["0", "1", "0.975"], ["0.5", "12.25", "0.95"], ["-3", "2", "0.5"]].map(([mu, sigma, alpha]) => ({ mu, sigma, alpha })),
};

/** JSON with sorted keys and no spaces. The file is ASCII, so any language produces the same bytes. */
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v));
export const casesDigest = (cases) => "sha256:" + createHash("sha256").update(canonical(cases)).digest("hex");

const plain = (x) => { const [m, e] = String(x).split("e-"); return e ? `0.${"0".repeat(Number(e) - 1)}${m.replace(".", "")}` : m; };
function tolerance({ binary64, result }) {
  const t = TOLERANCES[binary64], out = { exact_arithmetic: result === EXACT ? { abs: "0", rel: "0" } : { abs: "0", rel: `0.${"0".repeat(DIGITS - 2)}1` } };
  if (binary64 === "quantile_type7") out.binary64 = { rule: "abs <= (n + 2) * 2^-52 * (max(xs) - min(xs))" };
  else out.binary64 = t.exact ? { abs: "0", rel: "0" } : { abs: plain(t.abs ?? 0), rel: plain(t.rel ?? 0) };
  return out;
}

export function buildVectors() {
  const cases = Object.entries(INPUTS).flatMap(([method, list]) => list.map((inputs, i) => ({ id: `${method}-${i + 1}`, method, inputs, expected: METHODS[method].run(inputs) })));
  return {
    schema: "intel.finmath-vectors/1", methodology: "intel-finmath/1", reference: N.CONTRACT_VERSION, status: "proposed",
    note: "Synthetic inputs. Inputs are exact decimals. An expected value is an exact decimal, an integer or a reduced fraction n/d, or a decimal of 40 significant digits rounded half to even. A result passes when |result - expected| <= max(abs, rel * |expected|). exact_arithmetic applies to rational or high-precision code, binary64 to code that first rounds every input to a double. decimal_rounding compares the text.",
    methods: Object.fromEntries(Object.entries(METHODS).map(([k, m]) => [k, { formula: m.formula, units: m.units, result: m.result, tolerance: tolerance(m) }])),
    cases_digest: "SHA-256 of `cases` as JSON with sorted keys and no spaces", cases_sha256: casesDigest(cases), cases,
  };
}
/** The file's bytes: one line for each method and each case. */
export function vectorsText(v = buildVectors()) {
  const lines = (list) => list.map((x) => `  ${x}`).join(",\n");
  const { methods, cases, ...head } = v;
  return `{\n${Object.entries(head).map(([k, x]) => ` ${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(",\n")},\n "methods": {\n${lines(Object.entries(methods).map(([k, m]) => `${JSON.stringify(k)}: ${JSON.stringify(m)}`))}\n },\n "cases": [\n${lines(cases.map((c) => JSON.stringify(c)))}\n ]\n}\n`;
}

/** How the inputs of a method reach finmath, as doubles. decimal_rounding works on text instead. */
const BINARY64 = {
  ecl_12m: (F, i) => F.ecl12m(i), ecl_lifetime: (F, i) => F.eclLifetime(i),
  historical_var: (F, i) => F.historicalVar(i.pnl, i.alpha), historical_es: (F, i) => F.historicalEs(i.pnl, i.alpha),
  quantile_type7: (F, i) => F.quantile(i.xs, i.p, "type7"), norm_cdf: (F, i) => F.normCdf(i.x), norm_inv: (F, i) => F.normInv(i.p),
  pd_horizon: (F, i) => F.pdHorizon(i.pd1, i.t), hazard_from_pd: (F, i) => F.hazardFromPd(i.pd, i.t), pd_from_hazard: (F, i) => F.pdFromHazard(i.lambda, i.t),
  vasicek_conditional_pd: (F, i) => F.vasicekConditionalPd(i.pd, i.rho, i.q), normal_var: (F, i) => F.normalVar(i), normal_es: (F, i) => F.normalEs(i),
};
const ratOfText = (s) => { const [n, d] = s.split("/"); return d ? N.rat(BigInt(n), BigInt(d)) : dec(n); };
const mag = (r) => N.rat(r.n < 0n ? -r.n : r.n, r.d);
const max = (a, b) => (N.rcmp(a, b) >= 0 ? a : b);
/** Compare finmath (or a stand-in with the same functions) with every case, exactly: { results: [{ id, ok }] }. */
export function compareFinmath(F, v = buildVectors()) {
  const one = (c) => {
    if (c.method === "decimal_rounding") {
      const { value, digits, mode } = c.inputs;
      return { id: c.id, ok: F.formatDecimal(F.rescale(F.parseDecimal(value), Number(digits), mode)) === c.expected };
    }
    const doubles = Object.fromEntries(Object.entries(c.inputs).map(([k, x]) => [k, Array.isArray(x) ? x.map(Number) : Number(x)]));
    const got = BINARY64[c.method](F, doubles), want = ratOfText(c.expected), t = v.methods[c.method].tolerance.binary64;
    if (typeof got !== "number" || !Number.isFinite(got)) return { id: c.id, ok: false };
    let limit;
    if (t.rule) { const xs = c.inputs.xs.map(dec).sort(N.rcmp); limit = N.rmul(N.rat(BigInt(xs.length + 2), 1n << 52n), N.rsub(xs.at(-1), xs[0])); }
    else limit = max(dec(t.abs), N.rmul(dec(t.rel), mag(want)));
    return { id: c.id, ok: N.rcmp(mag(N.rsub(N.ratOfNumber(got), want)), limit) <= 0 };
  };
  // A case that is refused has no answer to compare, so it counts as wrong.
  const results = v.cases.map((c) => { try { return one(c); } catch { return { id: c.id, ok: false }; } });
  return { schema: "intel.finmath-comparison/1", methodology: v.methodology, reference: v.reference, cases_sha256: v.cases_sha256, results };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
  fs.writeFileSync(VECTORS_FILE, vectorsText());
  console.log(`wrote ${VECTORS_FILE}`);
}
