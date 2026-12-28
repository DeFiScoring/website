/* Qualified financial mathematics library (INT-043, DeFiScoring/website#1111).
 *
 * Internal engineering-intelligence system only; never customer-facing, never
 * imported by production worker/ code (INT-003 rule T15). Pure ESM: no network,
 * no bindings, no clock, no randomness. Every function validates its inputs and
 * throws FinMathError {code, detail}; nothing returns NaN or a silent default.
 *
 * Scope: numerical primitives (compensated summation, exact decimal fixed-point
 * with explicit rounding, the standard normal CDF and its inverse, quantile
 * conventions), probability of default (PD), expected credit loss (ECL), value
 * at risk (VaR) and expected shortfall (ES).
 *
 * Every method is listed in METHODS with its units, conventions, assumptions,
 * rounding, failure modes, references and evidence. A method whose status is
 * "pending" is not implemented here: calling it throws methodology_pending.
 * "qualified" means "implemented, with boundary fixtures and an independent
 * reference comparison (INT-044) in this repository" — it is NOT an admission
 * of the methodology as knowledge (that is INT-025's independent admission) and
 * it is NOT model validation (INT-048).
 *
 * Conventions used throughout (also in the contract):
 *   - Probabilities are plain numbers in [0, 1]. Rates are per year.
 *   - Time is in years unless a parameter name says otherwise.
 *   - Amounts are numbers in one currency unit; this library never converts
 *     currencies and never mixes units.
 *   - P&L is positive for a profit. A loss L is -P&L. VaR and ES are reported
 *     as losses (positive means a loss).
 *   - A confidence level alpha is read as the decimal it prints as (0.99 is
 *     99/100 exactly), so tail sizes are exact and do not depend on binary
 *     rounding of alpha.
 */

export const CONTRACT_VERSION = "intel-finmath/1";

export class FinMathError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = "FinMathError";
    this.code = code;
    this.detail = detail;
  }
}

/** Freezes a value and everything in it. A shallow freeze would let a caller turn a pending method into a qualified one. */
function deepFreeze(o) { for (const v of Object.values(o)) if (v !== null && typeof v === "object") deepFreeze(v); return Object.freeze(o); }

export const ERROR_CODES = Object.freeze([
  "invalid_number", "non_finite", "out_of_range", "empty_input", "length_mismatch",
  "not_monotone", "probability_mass_exceeded", "division_by_zero", "invalid_decimal",
  "invalid_rounding", "invalid_scale", "invalid_method", "methodology_pending", "unknown_method",
  "invalid_unit", "missing_provenance",
]);

const fail = (code, detail) => { throw new FinMathError(code, detail); };

/* ---------------------------------------------------------------- validation */

function num(x, name, { min = -Infinity, max = Infinity, minOpen = false, maxOpen = false } = {}) {
  if (typeof x !== "number") fail("invalid_number", `${name} must be a number, got ${typeof x}`);
  if (!Number.isFinite(x)) fail("non_finite", `${name} must be finite, got ${x}`);
  if (minOpen ? !(x > min) : !(x >= min)) fail("out_of_range", `${name}=${x} must be ${minOpen ? ">" : ">="} ${min}`);
  if (maxOpen ? !(x < max) : !(x <= max)) fail("out_of_range", `${name}=${x} must be ${maxOpen ? "<" : "<="} ${max}`);
  return x;
}

function nums(xs, name, opts) {
  if (!Array.isArray(xs)) fail("invalid_number", `${name} must be an array of numbers`);
  if (xs.length === 0) fail("empty_input", `${name} is empty`);
  return Array.from(xs, (x, i) => num(x, `${name}[${i}]`, opts)); // Array.from visits holes; map would skip them
}

// A result that overflowed is refused, like a non-finite input.
function finite(x, name) { if (!Number.isFinite(x)) fail("non_finite", `${name} overflowed`); return x; }

const prob = (x, name) => num(x, name, { min: 0, max: 1 });

/* ------------------------------------------------------- compensated summation */

// Neumaier's improved Kahan-Babuska summation: error bounded by about
// 2*eps*sum|x_i| independent of n, and exact for the classic cancellation case
// [1, 1e100, 1, -1e100] (= 2), where naive and plain Kahan summation give 0.
export function sum(xs) {
  const v = nums(xs, "xs");
  let s = 0, c = 0;
  for (const x of v) {
    const t = s + x;
    c += Math.abs(s) >= Math.abs(x) ? (s - t) + x : (x - t) + s;
    s = t;
  }
  const out = s + c;
  if (!Number.isFinite(out)) fail("non_finite", "sum overflowed");
  return out;
}

export function mean(xs) { return sum(xs) / nums(xs, "xs").length; }

// Two-pass variance (mean first, then compensated sum of squared deviations).
// ddof=1 gives the sample variance, ddof=0 the population variance.
export function variance(xs, { ddof = 1 } = {}) {
  const v = nums(xs, "xs");
  if (ddof !== 0 && ddof !== 1) fail("out_of_range", "ddof must be 0 or 1");
  if (v.length - ddof <= 0) fail("empty_input", `variance needs more than ${ddof} value(s)`);
  const m = mean(v);
  // The rounded mean is not the exact one; the second term takes its error out
  // (Chan, Golub and LeVeque 1983).
  const d = v.map((x) => x - m), e = sum(d);
  return Math.max(0, sum(d.map((x) => x * x)) - (e / v.length) * e) / (v.length - ddof);
}

// Squares of values below about 1e-154 underflow to zero, so tiny samples are
// scaled by a power of two first. That is exact and cancels in the root.
const TINY = 1e-100, UP = 2 ** 600;
export function stddev(xs, opts) {
  const v = nums(xs, "xs");
  return v.every((x) => Math.abs(x) < TINY) ? Math.sqrt(variance(v.map((x) => x * UP), opts)) / UP : Math.sqrt(variance(v, opts));
}

export function safeDivide(a, b) {
  num(a, "a"); num(b, "b");
  if (b === 0) fail("division_by_zero", "divisor is zero");
  const q = a / b;
  if (!Number.isFinite(q)) fail("non_finite", "quotient overflowed");
  return q;
}

/* ----------------------------------------------------- exact decimal fixed-point */
// A decimal is { units: BigInt, scale: integer >= 0 } and means units / 10^scale.
// All decimal arithmetic is exact; precision is lost only in rescale/divide, and
// only in the rounding mode the caller names. There is no default mode.

export const ROUNDING_MODES = Object.freeze(["half_even", "half_up", "half_down", "floor", "ceil", "toward_zero", "away_from_zero"]);
const MAX_SCALE = 1100; // every finite double is exact within 1074 places

function scaleOk(scale, name = "scale") {
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) fail("invalid_scale", `${name} must be an integer in [0, ${MAX_SCALE}]`);
  return scale;
}
function modeOk(mode) {
  if (!ROUNDING_MODES.includes(mode)) fail("invalid_rounding", `rounding mode must be one of ${ROUNDING_MODES.join(", ")}, got ${mode}`);
  return mode;
}
function decOk(d, name = "decimal") {
  if (!d || typeof d.units !== "bigint") fail("invalid_decimal", `${name} must be {units: BigInt, scale}`);
  scaleOk(d.scale, `${name}.scale`);
  return d;
}
const P10 = (n) => 10n ** BigInt(n);
const absB = (x) => (x < 0n ? -x : x);

// Integer division n/d rounded in the given mode (d != 0).
export function divRound(n, d, mode) {
  modeOk(mode);
  if (typeof n !== "bigint" || typeof d !== "bigint") fail("invalid_decimal", "divRound takes BigInts");
  if (d === 0n) fail("division_by_zero", "divisor is zero");
  if (d < 0n) { n = -n; d = -d; }
  let q = n / d; // truncates toward zero
  const r = n - q * d;
  if (r === 0n) return q;
  const neg = n < 0n;
  const twice = 2n * absB(r);
  const away = neg ? q - 1n : q + 1n;
  switch (mode) {
    case "toward_zero": return q;
    case "away_from_zero": return away;
    case "floor": return neg ? q - 1n : q;
    case "ceil": return neg ? q : q + 1n;
    case "half_up": return twice >= d ? away : q;
    case "half_down": return twice > d ? away : q;
    case "half_even": return twice > d || (twice === d && (q % 2n !== 0n)) ? away : q;
  }
  return q;
}

const DEC_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,4}))?$/;

export function parseDecimal(str) {
  if (typeof str !== "string") fail("invalid_decimal", "parseDecimal takes a string");
  const m = DEC_RE.exec(str.trim());
  if (!m) fail("invalid_decimal", `not a decimal: ${JSON.stringify(str).slice(0, 60)}`);
  const frac = m[3] || "";
  let units = BigInt(m[2] + frac);
  let scale = frac.length - Number(m[4] || 0);
  if (scale < 0) { units *= P10(-scale); scale = 0; }
  scaleOk(scale);
  if (m[1] === "-") units = -units;
  return { units, scale };
}

export function formatDecimal(d) {
  decOk(d);
  const neg = d.units < 0n;
  const s = absB(d.units).toString().padStart(d.scale + 1, "0");
  const body = d.scale === 0 ? s : `${s.slice(0, s.length - d.scale)}.${s.slice(s.length - d.scale)}`;
  return (neg ? "-" : "") + body;
}

export function rescale(d, scale, mode) {
  decOk(d); scaleOk(scale);
  if (scale >= d.scale) return { units: d.units * P10(scale - d.scale), scale };
  return { units: divRound(d.units, P10(d.scale - scale), mode), scale };
}

function align(a, b) {
  const s = Math.max(a.scale, b.scale);
  return [a.units * P10(s - a.scale), b.units * P10(s - b.scale), s];
}
export function decAdd(a, b) { decOk(a, "a"); decOk(b, "b"); const [x, y, s] = align(a, b); return { units: x + y, scale: s }; }
export function decSub(a, b) { decOk(a, "a"); decOk(b, "b"); const [x, y, s] = align(a, b); return { units: x - y, scale: s }; }
export function decMul(a, b, scale, mode) {
  decOk(a, "a"); decOk(b, "b");
  const exact = { units: a.units * b.units, scale: a.scale + b.scale };
  return scale === undefined ? exact : rescale(exact, scale, mode);
}
export function decDiv(a, b, scale, mode) {
  decOk(a, "a"); decOk(b, "b"); scaleOk(scale); modeOk(mode);
  if (b.units === 0n) fail("division_by_zero", "divisor is zero");
  // a/b = (a.units/10^as) / (b.units/10^bs); result units at `scale`.
  const shift = scale + b.scale - a.scale;
  const n = shift >= 0 ? a.units * P10(shift) : a.units;
  const dd = shift >= 0 ? b.units : b.units * P10(-shift);
  return { units: divRound(n, dd, mode), scale };
}
export function decCompare(a, b) { decOk(a, "a"); decOk(b, "b"); const [x, y] = align(a, b); return x < y ? -1 : x > y ? 1 : 0; }

// The exact decimal value of a binary64 number (every finite double is a
// finite decimal). 0.1 -> 0.1000000000000000055511151231257827021181583404541015625.
export function exactDecimalOfNumber(x) {
  num(x, "x");
  if (x === 0) return { units: 0n, scale: 0 };
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0), lo = buf.getUint32(4);
  const sign = hi >>> 31 ? -1n : 1n;
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e2;
  if (exp === 0) e2 = -1074; else { mant |= 1n << 52n; e2 = exp - 1075; }
  if (e2 >= 0) return { units: sign * (mant << BigInt(e2)), scale: 0 };
  // mant * 2^e2 = mant * 5^-e2 / 10^-e2
  return trimDec({ units: sign * mant * 5n ** BigInt(-e2), scale: -e2 });
}
function trimDec(d) {
  let { units, scale } = d;
  while (scale > 0 && units % 10n === 0n) { units /= 10n; scale--; }
  return { units, scale };
}

// The decimal a number prints as (shortest round-trip form), e.g. 0.99 -> 99/100.
export function decimalOfNumberText(x) { num(x, "x"); return parseDecimal(String(x)); }

// Round a number to `digits` decimal places from its EXACT binary value, in the
// named mode, and return the decimal string. 2.675 is really 2.67499999...,
// so roundNumber(2.675, 2, "half_up") is "2.67". Use parseDecimal on the
// source text when the intended value is the printed decimal.
export function roundNumber(x, digits, mode) {
  return formatDecimal(rescale(exactDecimalOfNumber(x), scaleOk(digits, "digits"), modeOk(mode)));
}

/* ------------------------------------------------------------ standard normal */

const SQRT2 = Math.SQRT2;
const SQRT2PI = Math.sqrt(2 * Math.PI);
const INV_SQRTPI = 1 / Math.sqrt(Math.PI);

// Relative error <= 2e-15 for normal-range results; 0 from |x| = 40, below the smallest double.
export function normPdf(x) { num(x, "x"); const a = Math.abs(x); return a >= 40 ? 0 : expNegHalfSq(a) / SQRT2PI; }

// erfc(z) for 0 <= z < 1 by the all-positive series
//   erf(z) = 2/sqrt(pi) e^{-z^2} sum_n 2^n z^{2n+1} / (2n+1)!!   (no cancellation),
// erfc = 1 - erf >= 0.157 here, so the subtraction costs < 1e-15 relative.
// For z >= 1 normCdf uses the Laplace continued fraction (laplaceCf).
function erfcPos(z) {
  const z2 = z * z;
  let term = z, s = z, n = 0;
  while (Math.abs(term) > 1e-17 * s) { n++; term *= (2 * z2) / (2 * n + 1); s += term; if (n > 200) break; }
  return 1 - 2 * INV_SQRTPI * Math.exp(-z2) * s;
}

// K(z) = z + (1/2)/(z + 1/(z + (3/2)/(z + ...))), a_k = k/2, by modified Lentz
// (converges for z > 0; slower near 0, so normCdf uses it only for z >= 1);
// erfc(z) = e^{-z^2} / (sqrt(pi) K(z)).
function laplaceCf(z) {
  const tiny = 1e-300;
  let f = z, C = z, D = 0;
  for (let k = 1; k < 500; k++) {
    const a = k / 2;
    D = z + a * D; if (D === 0) D = tiny; D = 1 / D;
    C = z + a / C; if (C === 0) C = tiny;
    const delta = C * D;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return f;
}

// log N(x) for x <= -2*sqrt(2), without underflow: N(x) = e^{-z^2}/(2 sqrt(pi) K(z)), z = -x/sqrt(2).
function logNormCdfLowerTail(x) {
  const z = -x / SQRT2;
  return -z * z - Math.log(2 * Math.sqrt(Math.PI) * laplaceCf(z));
}

// Standard normal CDF, relative error <= 1e-14 wherever the result is a normal
// (not subnormal) double, including the far lower tail (normCdf(-37) ~ 5.7e-300,
// not 0). Subnormal results carry only their few significant bits.
export function normCdf(x) {
  num(x, "x");
  const a = Math.abs(x);
  const z = a / SQRT2;
  let tail; // P(Z > |x|)
  if (a >= 40) tail = 0; // below the smallest double; the split below would give Infinity * 0
  else if (z < 1) tail = 0.5 * erfcPos(z);
  else tail = 0.5 * INV_SQRTPI * expNegHalfSq(a) / laplaceCf(z);
  return x < 0 ? tail : 1 - tail;
}

// e^{-a^2/2} without the error of rounding a^2: split a = h + l with h a
// multiple of 1/16 (so h^2 is exact), then a^2 = h^2 + l (a + h). The naive
// form loses ~a^2 * 1e-16 relative accuracy (1.5e-13 at a = 37).
function expNegHalfSq(a) {
  const h = Math.floor(a * 16) / 16;
  const l = a - h;
  return Math.exp(-0.5 * h * h) * Math.exp(-0.5 * l * (a + h));
}

// Upper tail P(Z > x) without cancellation for large x.
export function normSf(x) { num(x, "x"); return normCdf(-x); }

// Inverse standard normal CDF for p in (0, 1). Start: Abramowitz & Stegun
// 26.2.23 (|error| < 4.5e-4); then Halley iterations on normCdf, which converge
// cubically to the accuracy of normCdf. The lower half is solved directly and
// the upper half by symmetry on 1-p, which is exact for p >= 0.5.
export function normInv(p) {
  num(p, "p", { min: 0, max: 1, minOpen: true, maxOpen: true });
  if (p === 0.5) return 0;
  const lower = p < 0.5;
  const q = lower ? p : 1 - p; // exact for p in [0.5, 1)
  const t = Math.sqrt(-2 * Math.log(q));
  let x = -(t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t));
  if (q < 1e-250) {
    // Deep tail: normCdf and q are (near-)subnormal and e^{x^2/2} overflows, so
    // solve log N(x) = log q by Newton in log space: d/dx log N = phi(x)/N(x).
    const lq = Math.log(q);
    for (let i = 0; i < 50; i++) {
      const ln = logNormCdfLowerTail(x);
      const slope = Math.exp(-0.5 * x * x - Math.log(SQRT2PI) - ln);
      const step = (ln - lq) / slope;
      x -= step;
      if (Math.abs(step) <= 1e-15 * Math.abs(x)) break;
    }
    return lower ? x : -x;
  }
  for (let i = 0; i < 6; i++) {
    const e = normCdf(x) - q;
    const u = e * SQRT2PI * Math.exp(0.5 * x * x);
    const step = u / (1 + 0.5 * x * u);
    x -= step;
    if (Math.abs(step) <= 1e-15 * Math.max(1, Math.abs(x))) break;
  }
  return lower ? x : -x;
}

/* ---------------------------------------------------------------- quantiles */

export const QUANTILE_METHODS = Object.freeze(["type1", "type7"]);

// Sample quantile (Hyndman & Fan 1996).
//   type1: inverse of the empirical CDF, x_(k) with k = ceil(n p), k >= 1.
//          p is read as the decimal it prints as, so n p is exact.
//   type7: linear interpolation between x_(floor(h)) and x_(floor(h)+1),
//          h = (n-1) p + 1 (R's default; Excel PERCENTILE.INC).
export function quantile(xs, p, method) {
  const v = nums(xs, "xs").slice().sort((a, b) => a - b);
  prob(p, "p");
  if (!QUANTILE_METHODS.includes(method)) fail("invalid_method", `quantile method must be one of ${QUANTILE_METHODS.join(", ")}`);
  const n = v.length;
  if (method === "type1") return v[kCeil(n, p) - 1];
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  if (lo >= n - 1) return v[n - 1];
  const g = h - lo;
  const width = v[lo + 1] - v[lo];
  return Number.isFinite(width) ? v[lo] + g * width : (1 - g) * v[lo] + g * v[lo + 1]; // the gap itself can overflow
}

// ceil(n * p) with p read as its printed decimal, clamped to [1, n].
function kCeil(n, p) {
  const d = decimalOfNumberText(p);
  const k = Number(divRound(BigInt(n) * d.units, P10(d.scale), "ceil"));
  return Math.min(n, Math.max(1, k));
}

/* --------------------------------------------------------- probability of default */

// Cumulative PD over t years from a one-year PD, constant hazard:
//   PD(t) = 1 - (1 - PD_1)^t, computed as -expm1(t * log1p(-PD_1)).
export function pdHorizon(pd1, t) {
  prob(pd1, "pd1"); num(t, "t", { min: 0 });
  if (pd1 === 1) return t === 0 ? 0 : 1;
  return -Math.expm1(t * Math.log1p(-pd1));
}

// Constant hazard rate (per year) implied by a cumulative PD over t years.
export function hazardFromPd(pd, t) {
  num(pd, "pd", { min: 0, max: 1, maxOpen: true }); num(t, "t", { min: 0, minOpen: true });
  return finite(-Math.log1p(-pd) / t, "hazard rate");
}

export function pdFromHazard(lambda, t) {
  num(lambda, "lambda", { min: 0 }); num(t, "t", { min: 0 });
  return -Math.expm1(-lambda * t);
}

// Marginal (unconditional) default probabilities per period from a cumulative
// PD term structure: m_1 = C_1, m_k = C_k - C_{k-1}. C must be non-decreasing
// in [0, 1]; a decreasing curve is refused (not_monotone), not clipped.
export function marginalPds(cumulative) {
  const c = nums(cumulative, "cumulative", { min: 0, max: 1 });
  return c.map((x, i) => {
    if (i > 0 && x < c[i - 1]) fail("not_monotone", `cumulative[${i}]=${x} < cumulative[${i - 1}]=${c[i - 1]}`);
    return i === 0 ? x : x - c[i - 1];
  });
}

// Vasicek single-factor (ASRF, the Basel II IRB formula) PD conditional on
// the systematic factor at quantile q:
//   PD(q) = N( (N^-1(PD) + sqrt(rho) N^-1(q)) / sqrt(1 - rho) ).
// PD in (0,1), rho in [0,1), q in (0,1). PD = 0 or 1 return PD unchanged.
export function vasicekConditionalPd(pd, rho, q) {
  prob(pd, "pd"); num(rho, "rho", { min: 0, max: 1, maxOpen: true }); num(q, "q", { min: 0, max: 1, minOpen: true, maxOpen: true });
  if (pd === 0 || pd === 1) return pd;
  return normCdf((normInv(pd) + Math.sqrt(rho) * normInv(q)) / Math.sqrt(1 - rho));
}

/* -------------------------------------------------------- expected credit loss */

function lgdAt(lgd, i) { return Array.isArray(lgd) ? lgd[i] : lgd; }

// 12-month ECL = PD_12m * LGD * EAD * DF, DF = (1 + eir)^-(timing) with the
// default assumed at `timing` years (default 1, end of period). eir = 0 means
// no discounting. Units: PD and LGD probabilities/fractions, EAD an amount.
export function ecl12m({ pd12, lgd, ead, eir = 0, timing = 1 }) {
  prob(pd12, "pd12"); prob(lgd, "lgd"); num(ead, "ead", { min: 0 }); num(eir, "eir", { min: 0, minOpen: false }); num(timing, "timing", { min: 0, max: 1 });
  return pd12 * lgd * ead * Math.pow(1 + eir, -timing);
}

// Lifetime ECL = sum_t m_t * LGD_t * EAD_t * (1 + eir)^-(t * periodYears),
// t = 1..T, defaults assumed at the end of each period. m_t are marginal PDs
// (their sum must not exceed 1); lgd is a number or an array of length T.
export function eclLifetime({ marginalPd, lgd, ead, eir = 0, periodYears = 1 }) {
  const m = nums(marginalPd, "marginalPd", { min: 0, max: 1 });
  const e = nums(ead, "ead", { min: 0 });
  if (e.length !== m.length) fail("length_mismatch", `ead has ${e.length} periods, marginalPd ${m.length}`);
  if (Array.isArray(lgd)) { nums(lgd, "lgd", { min: 0, max: 1 }); if (lgd.length !== m.length) fail("length_mismatch", `lgd has ${lgd.length} periods, marginalPd ${m.length}`); } else prob(lgd, "lgd");
  num(eir, "eir", { min: 0 }); num(periodYears, "periodYears", { min: 0, minOpen: true });
  const mass = sum(m);
  if (mass > 1 + 1e-12) fail("probability_mass_exceeded", `marginal PDs sum to ${mass} > 1`);
  return sum(m.map((mt, i) => mt * lgdAt(lgd, i) * e[i] * Math.pow(1 + eir, -(i + 1) * periodYears)));
}

// Decimal 12-month ECL receipt: the architecture's "financial receipt" form.
// Inputs are decimal TEXT (never binary64), the formula is evaluated as an
// exact rational and rounded once, in a mode the caller names, at `scale`
// places. Default is assumed at the end of the year (timing 1), so the
// discount factor 1/(1+eir) stays rational. Returns a frozen receipt.
const CURRENCY_RE = /^[A-Z][A-Z0-9]{2,11}$/;
function decText(x, name, { max } = {}) {
  if (typeof x !== "string") fail("invalid_decimal", `${name} must be decimal text (pass the source string, not a number)`);
  const d = parseDecimal(x);
  if (d.units < 0n) fail("out_of_range", `${name}=${x} must be >= 0`);
  if (max !== undefined && decCompare(d, parseDecimal(max)) > 0) fail("out_of_range", `${name}=${x} must be <= ${max}`);
  return d;
}
export function ecl12mReceipt({ pd12, lgd, ead, eir = "0", currency, scale = 2, rounding, provenance }) {
  const p = decText(pd12, "pd12", { max: "1" }), l = decText(lgd, "lgd", { max: "1" }), e = decText(ead, "ead"), r = decText(eir, "eir");
  if (typeof currency !== "string" || !CURRENCY_RE.test(currency)) fail("invalid_unit", `currency must be an upper-case code such as USD, got ${JSON.stringify(currency)}`);
  if (!Number.isInteger(scale) || scale < 0 || scale > 18) fail("invalid_scale", "scale must be an integer in [0, 18]");
  modeOk(rounding);
  if (typeof provenance !== "string" || provenance.trim() === "") fail("missing_provenance", "provenance must name where the inputs came from");
  const numerator = decMul(decMul(p, l), e);
  const denominator = decAdd(parseDecimal("1"), r);
  const expected = decDiv(numerator, denominator, scale, rounding);
  const exactAtScale = decDiv(numerator, denominator, scale, "floor");
  const exactAtScaleCeil = decDiv(numerator, denominator, scale, "ceil");
  return Object.freeze({
    algorithm: "expected_credit_loss_12m",
    formula: "PD12 * LGD * EAD / (1 + eir), default at the end of the year",
    formula_version: `${CONTRACT_VERSION}#ecl12mReceipt/1`,
    inputs: Object.freeze({ pd12: formatDecimal(p), lgd: formatDecimal(l), ead: formatDecimal(e), eir: formatDecimal(r) }),
    units: Object.freeze({ pd12: "probability", lgd: "fraction of EAD", ead: currency, eir: "per year", expected: currency }),
    rounding: Object.freeze({ mode: rounding, scale, applied: "once, to the exact rational result" }),
    provenance,
    expected: formatDecimal(expected),
    rounded: exactAtScale.units !== exactAtScaleCeil.units,
  });
}

/* --------------------------------------------------------------- VaR and ES */

function alphaOk(alpha) { return num(alpha, "alpha", { min: 0, max: 1, minOpen: true, maxOpen: true }); }

// Historical VaR at confidence alpha from P&L observations (profit > 0):
// the alpha-quantile of the loss distribution L = -P&L by the inverse ECDF
// (type1): the k-th smallest loss, k = ceil(n alpha). Reported as a loss.
export function historicalVar(pnl, alpha) {
  const losses = nums(pnl, "pnl").map((x) => -x);
  alphaOk(alpha);
  return quantile(losses, alpha, "type1");
}

// a / b for integers of any size: a tiny alpha has a denominator beyond the range of a double.
const bigRatio = (a, b) => { const cut = BigInt(Math.max(0, b.toString(2).length - 1000)); return Number(a >> cut) / Number(b >> cut); };

// Historical ES (Acerbi & Tasche 2002): the average of the empirical loss
// quantile function over (alpha, 1),
//   ES = 1/((1-alpha) n) * ( sum of the floor(m) worst losses + (m - floor(m)) * next worst ),
// m = n (1 - alpha), computed exactly from alpha's printed decimal. With fewer
// than one tail observation ES is the worst loss. ES >= VaR always.
export function historicalEs(pnl, alpha) {
  const losses = nums(pnl, "pnl").map((x) => -x).sort((a, b) => b - a); // worst first
  alphaOk(alpha);
  const n = losses.length;
  const a = decimalOfNumberText(alpha);
  const den = P10(a.scale);
  const tailNum = BigInt(n) * (den - a.units); // m = tailNum / den
  const whole = Number(tailNum / den);
  const fracNum = tailNum % den; // fractional part of m, over den
  if (whole === 0) return losses[0]; // less than one tail observation: exactly the worst loss
  const parts = losses.slice(0, whole);
  if (whole < n && fracNum !== 0n) parts.push(losses[whole] * bigRatio(fracNum, den));
  const m = bigRatio(tailNum, den);
  // An average of losses at or beyond VaR lies between VaR and the worst loss;
  // the division can miss that by one rounding step.
  return Math.min(losses[0], Math.max(quantile(losses, alpha, "type1"), sum(parts) / m));
}

// Parametric normal VaR/ES for P&L ~ N(mu, sigma^2) over the same horizon as
// mu and sigma: VaR = -mu + sigma z_alpha, ES = -mu + sigma phi(z_alpha)/(1-alpha).
// sqrt-of-time scaling is not applied here: scale mu and sigma yourself and own
// the i.i.d. assumption that requires.
export function normalVar({ mu, sigma, alpha }) {
  num(mu, "mu"); num(sigma, "sigma", { min: 0 }); alphaOk(alpha);
  return finite(-mu + sigma * normInv(alpha), "normal VaR");
}
export function normalEs({ mu, sigma, alpha }) {
  num(mu, "mu"); num(sigma, "sigma", { min: 0 }); alphaOk(alpha);
  const z = normInv(alpha);
  return finite(-mu + sigma * normPdf(z) / (1 - alpha), "normal ES");
}

/* ------------------------------------------------------- methodology registry */

const pendingFn = (id) => () => fail("methodology_pending", `${id} is not qualified in this library (see METHODS["${id}"])`);

const COMMON = deepFreeze({
  determinism: "pure, deterministic, no clock or randomness",
  inputs: "finite numbers only; NaN, +-Infinity and non-numbers are refused (invalid_number / non_finite), and so is a result that overflows (non_finite)",
});

export const METHODS = deepFreeze({
  sum: { status: "qualified", kind: "primitive", units: "same unit as inputs", rounding: "binary64; Neumaier compensation, error <= ~2 eps sum|x|", assumptions: [], failure_modes: ["empty_input", "non_finite (overflow)"], references: ["Neumaier 1974, Rundungsfehleranalyse einiger Verfahren zur Summation endlicher Summen, ZAMM 54"], evidence: ["test/intel-finmath.mjs#sum", "test/intel-numref.mjs#sum"] },
  variance: { status: "qualified", kind: "primitive", units: "input unit squared", rounding: "binary64, two-pass with compensated sums", assumptions: ["ddof 1 = sample, 0 = population"], failure_modes: ["empty_input (n <= ddof)"], references: ["Chan, Golub & LeVeque 1983, Algorithms for computing the sample variance"], evidence: ["test/intel-finmath.mjs#variance", "test/intel-numref.mjs#variance"] },
  decimal: { status: "qualified", kind: "primitive", units: "units / 10^scale", rounding: "exact; rescale/divide round only in the named mode (no default)", assumptions: ["scale <= 1100 (enough for the exact value of any double: 1074 places)"], failure_modes: ["invalid_decimal", "invalid_rounding", "invalid_scale", "division_by_zero"], references: ["IEEE 754-2019 section 4.3 rounding-direction attributes (naming)"], evidence: ["test/intel-finmath.mjs#decimal", "test/intel-numref.mjs#rounding"] },
  norm_cdf: { status: "qualified", kind: "primitive", units: "probability", rounding: "binary64, relative error <= 1e-14 for normal-range results (measured worst 2.6e-15 against INT-044), subnormal results to 1 subnormal step", assumptions: [], failure_modes: ["non_finite"], references: ["Abramowitz & Stegun 1964, 7.1.6 (erf series) and 7.1.14 (erfc continued fraction)", "Cody 1969 (splitting x^2 to keep e^{-x^2/2} accurate)"], evidence: ["test/intel-finmath.mjs#normal", "test/intel-numref.mjs#norm_cdf"] },
  norm_inv: { status: "qualified", kind: "primitive", units: "standard deviations", rounding: "binary64, absolute error <= 1e-12 for p in [1e-300, 1 - 1e-16]", assumptions: ["p strictly inside (0, 1)"], failure_modes: ["out_of_range for p = 0 or 1"], references: ["Abramowitz & Stegun 1964, 26.2.23 (start)", "Halley refinement on norm_cdf"], evidence: ["test/intel-finmath.mjs#normal", "test/intel-numref.mjs#norm_inv"] },
  quantile_type1: { status: "qualified", kind: "primitive", units: "same unit as inputs", rounding: "exact selection; ceil(n p) from p's printed decimal", assumptions: [], failure_modes: ["empty_input", "out_of_range"], references: ["Hyndman & Fan 1996, Sample quantiles in statistical packages, definition 1"], evidence: ["test/intel-finmath.mjs#quantile", "test/intel-numref.mjs#quantile"] },
  quantile_type7: { status: "qualified", kind: "primitive", units: "same unit as inputs", rounding: "binary64 interpolation", assumptions: [], failure_modes: ["empty_input", "out_of_range"], references: ["Hyndman & Fan 1996, definition 7"], evidence: ["test/intel-finmath.mjs#quantile", "test/intel-numref.mjs#quantile"] },
  pd_horizon: { status: "qualified", kind: "pd", units: "probability over t years from a one-year probability", rounding: "binary64 via expm1/log1p", assumptions: ["constant hazard (time-homogeneous default intensity)"], failure_modes: ["out_of_range"], references: ["Hull, Options, Futures, and Other Derivatives, ch. Credit risk (hazard rates)"], evidence: ["test/intel-finmath.mjs#pd", "test/intel-numref.mjs#pd"] },
  hazard_rate: { status: "qualified", kind: "pd", units: "per year", rounding: "binary64 via log1p/expm1", assumptions: ["constant hazard"], failure_modes: ["out_of_range (pd = 1 or t = 0)", "non_finite (overflow for a vanishing t)"], references: ["Hull, ch. Credit risk"], evidence: ["test/intel-finmath.mjs#pd", "test/intel-numref.mjs#pd"] },
  marginal_pd: { status: "qualified", kind: "pd", units: "probability per period", rounding: "binary64 differences", assumptions: ["cumulative curve non-decreasing"], failure_modes: ["not_monotone", "out_of_range"], references: ["IFRS 9 B5.5.37 (lifetime vs 12-month default probabilities)"], evidence: ["test/intel-finmath.mjs#pd", "test/intel-numref.mjs#ecl"] },
  vasicek_conditional_pd: { status: "qualified", kind: "pd", units: "probability", rounding: "binary64", assumptions: ["single systematic factor, Gaussian copula, infinitely granular portfolio (ASRF)"], failure_modes: ["out_of_range (rho >= 1, q at 0 or 1)"], references: ["Vasicek 2002, The distribution of loan portfolio value, Risk", "BCBS 2005, An Explanatory Note on the Basel II IRB Risk Weight Functions"], evidence: ["test/intel-finmath.mjs#pd", "test/intel-numref.mjs#vasicek"] },
  ecl_12m: { status: "qualified", kind: "ecl", units: "currency of ead", rounding: "binary64; round at the presentation boundary with roundNumber", assumptions: ["default at `timing` years", "EAD and LGD fixed over the 12 months", "discount at the effective interest rate"], failure_modes: ["out_of_range"], references: ["IFRS 9 5.5.5 and 5.5.17"], evidence: ["test/intel-finmath.mjs#ecl", "test/intel-numref.mjs#ecl"] },
  ecl_12m_receipt: { status: "qualified", kind: "ecl", units: "currency named by the caller", rounding: "exact rational, rounded once in the caller's named mode at the caller's scale", assumptions: ["default at the end of the year (timing 1)", "inputs are decimal text with their provenance"], failure_modes: ["invalid_decimal", "out_of_range", "invalid_unit", "invalid_scale", "invalid_rounding", "missing_provenance"], references: ["IFRS 9 5.5.5 and 5.5.17", "architecture proposal, financial receipt example (PD 0.02, LGD 0.45, EAD 100000 USD -> 900.00 USD)"], evidence: ["test/intel-finmath.mjs#ecl_receipt", "test/intel-numref.mjs#ecl_receipt"] },
  ecl_lifetime: { status: "qualified", kind: "ecl", units: "currency of ead", rounding: "binary64 with compensated summation", assumptions: ["defaults at period ends", "marginal PDs are unconditional", "discount at the effective interest rate"], failure_modes: ["length_mismatch", "probability_mass_exceeded", "out_of_range"], references: ["IFRS 9 5.5.3 and 5.5.17"], evidence: ["test/intel-finmath.mjs#ecl", "test/intel-numref.mjs#ecl"] },
  ecl_staging: { status: "pending", kind: "ecl", reason: "significant-increase-in-credit-risk criteria are a methodology decision for INT-048 (#1116), not a numerical primitive" },
  var_historical: { status: "qualified", kind: "var", units: "loss in P&L currency (positive = loss)", rounding: "exact order-statistic selection", assumptions: ["the sample is representative of the horizon's P&L"], failure_modes: ["empty_input", "out_of_range (alpha at 0 or 1)"], references: ["Hyndman & Fan 1996, definition 1", "Jorion, Value at Risk, 3rd ed."], evidence: ["test/intel-finmath.mjs#var", "test/intel-numref.mjs#var_es"] },
  es_historical: { status: "qualified", kind: "es", units: "loss in P&L currency (positive = loss)", rounding: "exact tail weights from alpha's printed decimal; binary64 sums", assumptions: ["as var_historical"], failure_modes: ["empty_input", "out_of_range"], references: ["Acerbi & Tasche 2002, On the coherence of expected shortfall, J. Banking & Finance 26"], evidence: ["test/intel-finmath.mjs#var", "test/intel-numref.mjs#var_es"] },
  var_normal: { status: "qualified", kind: "var", units: "loss in P&L currency", rounding: "binary64", assumptions: ["P&L normally distributed over the horizon of mu and sigma"], failure_modes: ["out_of_range", "non_finite (overflow)"], references: ["Jorion, Value at Risk, ch. 5"], evidence: ["test/intel-finmath.mjs#var", "test/intel-numref.mjs#var_es"] },
  es_normal: { status: "qualified", kind: "es", units: "loss in P&L currency", rounding: "binary64", assumptions: ["P&L normally distributed"], failure_modes: ["out_of_range", "non_finite (overflow)"], references: ["McNeil, Frey & Embrechts, Quantitative Risk Management, example 2.14"], evidence: ["test/intel-finmath.mjs#var", "test/intel-numref.mjs#var_es"] },
  var_sqrt_time_scaling: { status: "pending", kind: "var", reason: "requires an i.i.d. returns assumption the library cannot check; left to the caller and to INT-048 validation" },
  var_monte_carlo: { status: "pending", kind: "var", reason: "needs a seeded RNG, convergence criteria and model validation (INT-048)" },
  var_cornish_fisher: { status: "pending", kind: "var", reason: "expansion breaks down for large skew/kurtosis; not qualified" },
  var_evt_pot: { status: "pending", kind: "var", reason: "threshold choice and GPD fitting need validation evidence" },
  var_filtered_historical: { status: "pending", kind: "var", reason: "depends on a volatility model (GARCH) that is not qualified" },
  pd_merton_structural: { status: "pending", kind: "pd", reason: "needs asset value/volatility estimation; out of scope" },
  pd_rating_migration: { status: "pending", kind: "pd", reason: "generator-matrix estimation not implemented" },
  copula_portfolio_loss: { status: "pending", kind: "pd", reason: "multi-factor or non-Gaussian dependence not implemented" },
});

export const pending = Object.freeze(Object.fromEntries(Object.entries(METHODS).filter(([, m]) => m.status === "pending").map(([id]) => [id, pendingFn(id)])));

export function requireQualified(id) {
  const m = Object.hasOwn(METHODS, id) ? METHODS[id] : undefined;
  if (!m) fail("unknown_method", `no method ${id}`);
  if (m.status !== "qualified") fail("methodology_pending", `${id} is ${m.status}: ${m.reason}`);
  return m;
}

// Machine-readable contract (tools/intel/contracts/finmath.v1.json is this,
// serialised; a test fails if the file drifts from the module).
export function contract() {
  return {
    contract: CONTRACT_VERSION,
    family: "intel.finmath",
    status: "provisional",
    issue: "#1111",
    depends_on: ["#1091 (INT-023 usage rights)", "#1093 (INT-025 knowledge admission)"],
    audited_at: "main 681edb54",
    common: COMMON,
    conventions: {
      probability: "number in [0, 1]",
      rate: "per year",
      time: "years unless the parameter says otherwise",
      amount: "number in one currency unit; no currency conversion",
      pnl_sign: "profit positive; VaR and ES reported as losses (positive = loss)",
      alpha: "read as the decimal it prints as (0.99 = 99/100)",
      decimal: "{units: BigInt, scale}; value = units / 10^scale; rounding only in a named mode",
    },
    rounding_modes: ROUNDING_MODES,
    quantile_methods: QUANTILE_METHODS,
    error_codes: ERROR_CODES,
    qualification: "qualified = implemented with boundary fixtures and an INT-044 independent-reference comparison in this repository. It is not knowledge admission (INT-025) and not model validation (INT-048).",
    methods: METHODS,
  };
}
