/* Independent numerical reference implementations (INT-044, DeFiScoring/website#1112).
 *
 * Internal engineering-intelligence system only. Pure ESM, no imports at all:
 * in particular nothing from tools/intel/lib/finmath.js (INT-043), whose
 * results this module exists to check. The algorithms are chosen to be
 * DIFFERENT from finmath's, so a shared mistake is unlikely:
 *
 *   finmath (binary64)                       numref (this file)
 *   Neumaier compensated sum                 exact rational sum
 *   two-pass variance                        exact rational variance
 *   erf series z<2 / Laplace CF z>=2         one alternating-free series at any x, with
 *                                            working precision raised by x^2/2 digits
 *   A&S 26.2.23 start + Halley               A&S 26.2.22 start + Newton at 60+ digits
 *   expm1/log1p                              BigInt exp/ln (argument halving, Halley on exp)
 *   ceil(n p) from p's printed decimal       exact rational order statistics
 *
 * Two kinds of arithmetic:
 *   - Rationals {n, d} (BigInt, d > 0, reduced): exact. Every finite double is
 *     converted by its exact binary value (ratOfNumber) or, where the contract
 *     says so, by its printed decimal (ratOfPrinted).
 *   - Fixed-point BigInt at D decimal digits (value = v / 10^D) for
 *     transcendental functions, with guard digits; results are returned as
 *     rationals and converted to the nearest double only at the very end.
 *
 * Accuracy claim: every function returning a double returns the binary64
 * nearest to the true value except for double rounding through a 30-digit
 * decimal (at most 1 ulp, and only for values within 1e-30 relative of a
 * rounding boundary). The test harness checks this module against textbook
 * constants before using it as a reference.
 */

export const CONTRACT_VERSION = "intel-numref/1";

export class NumRefError extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.name = "NumRefError"; this.code = code; this.detail = detail; }
}
const fail = (code, detail) => { throw new NumRefError(code, detail); };

/* ------------------------------------------------------------------ rationals */

const babs = (x) => (x < 0n ? -x : x);
function gcd(a, b) { a = babs(a); b = babs(b); while (b) [a, b] = [b, a % b]; return a; }
export function rat(n, d = 1n) {
  if (typeof n !== "bigint" || typeof d !== "bigint") fail("invalid", "rat takes BigInts");
  if (d === 0n) fail("division_by_zero", "zero denominator");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}
export const R0 = rat(0n), R1 = rat(1n);
export const radd = (a, b) => rat(a.n * b.d + b.n * a.d, a.d * b.d);
export const rsub = (a, b) => rat(a.n * b.d - b.n * a.d, a.d * b.d);
export const rmul = (a, b) => rat(a.n * b.n, a.d * b.d);
export const rdiv = (a, b) => { if (b.n === 0n) fail("division_by_zero", "divide by zero"); return rat(a.n * b.d, a.d * b.n); };
export const rneg = (a) => rat(-a.n, a.d);
export const rcmp = (a, b) => { const x = a.n * b.d, y = b.n * a.d; return x < y ? -1 : x > y ? 1 : 0; };
export const rint = (k) => rat(BigInt(k));

// Exact rational value of a finite double, from its bits. Written separately
// from finmath.exactDecimalOfNumber: this one uses Float64Array/BigUint64Array.
export function ratOfNumber(x) {
  if (typeof x !== "number" || !Number.isFinite(x)) fail("non_finite", `not a finite number: ${x}`);
  const bits = new BigUint64Array(new Float64Array([x]).buffer)[0];
  const neg = bits >> 63n === 1n;
  const e = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const m = e === 0 ? frac : frac | (1n << 52n);
  const p = (e === 0 ? 1 : e) - 1075; // value = m * 2^p
  const r = p >= 0 ? rat(m << BigInt(p)) : rat(m, 1n << BigInt(-p));
  return neg ? rneg(r) : r;
}

// The rational a number PRINTS as (String(x), shortest round-trip form).
export function ratOfPrinted(x) {
  if (typeof x !== "number" || !Number.isFinite(x)) fail("non_finite", `not a finite number: ${x}`);
  return ratOfDecimalText(String(x));
}

export function ratOfDecimalText(s) {
  const m = /^(-)?(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s);
  if (!m) fail("invalid", `not a decimal: ${s}`);
  const frac = m[3] || "";
  const e = Number(m[4] || 0) - frac.length;
  const n = BigInt(m[2] + frac) * (m[1] ? -1n : 1n);
  return e >= 0 ? rat(n * 10n ** BigInt(e)) : rat(n, 10n ** BigInt(-e));
}

// floor(a/b) for BigInts, b > 0.
const floorDiv = (a, b) => { const q = a / b; return a % b !== 0n && a < 0n ? q - 1n : q; };

// Round a rational to `digits` decimal places. Written independently of
// finmath.divRound: works on floor and the exact fractional remainder.
export function ratRound(r, digits, mode) {
  const scale = 10n ** BigInt(digits);
  const num = r.n * scale, den = r.d;
  const fl = floorDiv(num, den);
  const rem = num - fl * den; // 0 <= rem < den, exact fraction rem/den above floor
  if (rem === 0n) return fl;
  const ce = fl + 1n;
  const half = 2n * rem; // compare rem/den with 1/2
  const towardZero = r.n >= 0n ? fl : ce;
  const awayZero = r.n >= 0n ? ce : fl;
  switch (mode) {
    case "floor": return fl;
    case "ceil": return ce;
    case "toward_zero": return towardZero;
    case "away_from_zero": return awayZero;
    case "half_up": return half > den ? ce : half < den ? fl : awayZero;
    case "half_down": return half > den ? ce : half < den ? fl : towardZero;
    case "half_even": return half > den ? ce : half < den ? fl : (fl % 2n === 0n ? fl : ce);
    default: fail("invalid", `rounding mode ${mode}`);
  }
}

export function ratToFixedString(r, digits, mode) {
  const v = ratRound(r, digits, mode);
  const neg = v < 0n;
  const s = babs(v).toString().padStart(digits + 1, "0");
  return (neg ? "-" : "") + (digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s);
}

// Nearest double, via a 30-significant-digit decimal (JS parses decimal
// strings with correct rounding).
export function ratToNumber(r) {
  if (r.n === 0n) return 0;
  const neg = r.n < 0n;
  let n = babs(r.n), d = r.d;
  // exponent e with 10^e <= n/d < 10^(e+1)
  let e = n.toString().length - d.toString().length;
  if (e >= 0 ? n < d * 10n ** BigInt(e) : n * 10n ** BigInt(-e) < d) e--;
  const sig = 30;
  const shift = sig - 1 - e; // digits = round(n/d * 10^shift)
  const digitsInt = shift >= 0 ? (n * 10n ** BigInt(shift) + d / 2n) / d : (n + (d * 10n ** BigInt(-shift)) / 2n) / (d * 10n ** BigInt(-shift));
  return Number(`${neg ? "-" : ""}${digitsInt}e${-shift}`);
}

/* ----------------------------------------------------- fixed-point transcendentals */
// A fixed value at D digits is a BigInt v meaning v / 10^D.

const P = (D) => 10n ** BigInt(D);
const toFixed = (r, D) => floorDiv(r.n * P(D), r.d);
const fromFixed = (v, D) => rat(v, P(D));
const fmul = (a, b, D) => floorDiv(a * b, P(D));
const fdiv = (a, b, D) => floorDiv(a * P(D), b);

function isqrt(n) {
  if (n < 0n) fail("invalid", "sqrt of negative");
  if (n < 2n) return n;
  // Newton from above: start at 2^ceil(bits/2) >= sqrt(n); the iterates decrease to floor(sqrt(n)).
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) break; x = y; }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
}
export function fsqrt(v, D) { return isqrt(v * P(D)); }

// exp at D digits: halve the argument k times until |x| < 1/1000, Taylor,
// then square k times. Guard digits cover the error growth of the squarings.
function fexpRaw(x, D) {
  if (x < 0n) return fdiv(P(D), fexpRaw(-x, D), D);
  const G = D + 30;
  let v = x * P(30);
  let k = 0;
  const lim = P(G) / 1000n;
  while (v > lim) { v /= 2n; k++; } // truncation error is tiny relative to G digits
  let term = P(G), s = P(G);
  for (let i = 1n; term !== 0n; i++) { term = floorDiv(term * v, P(G) * i); s += term; }
  for (let i = 0; i < k; i++) s = floorDiv(s * s, P(G));
  return s / P(30);
}
export function fexp(x, D) { return fexpRaw(x, D); }

// ln at D digits, y > 0: Halley iteration on exp from a double estimate.
export function fln(y, D) {
  if (y <= 0n) fail("invalid", "ln of non-positive");
  const G = D + 10;
  const Y = y * P(10);
  const s = Y.toString();
  const est = Math.log(Number(`0.${s.slice(0, 17)}`)) + (s.length - G) * Math.LN10;
  let x = BigInt(Math.round(est * 1e15)) * P(G) / 10n ** 15n;
  for (let i = 0; i < 60; i++) {
    const e = fexpRaw(x, G);
    const step = fdiv(2n * (Y - e), Y + e, G);
    x += step;
    if (babs(step) <= 10n) break;
  }
  return x / P(10);
}

function fatanInv(m, D) { // atan(1/m) at D digits
  const G = D + 10;
  let term = P(G) / BigInt(m), s = term, k = 1n;
  const m2 = BigInt(m) * BigInt(m);
  let sign = -1n;
  while (term !== 0n) { term /= m2; s += sign * (term / (2n * k + 1n)); sign = -sign; k++; }
  return s / P(10);
}
// pi by Machin's formula: pi = 16 atan(1/5) - 4 atan(1/239).
export function fpi(D) { return 16n * fatanInv(5, D) - 4n * fatanInv(239, D); }

/* --------------------------------------------------------- standard normal (reference) */

// Phi(x) for a rational x, returned as a rational accurate to `sig`
// significant digits. Uses
//   Phi(x) = 1/2 + phi(x) * sum_{n>=0} x^{2n+1} / (2n+1)!!
// for every x (the sum is odd in x, so the lower tail is 1/2 minus a number
// very close to 1/2). Working precision is raised by x^2/(2 ln 10) digits so
// that the cancellation still leaves `sig` correct digits; Phi(-37) ~ 5.7e-300
// is computed at about 330 digits.
export function normCdfRef(x, sig = 40) {
  const xr = asRat(x);
  const xf = ratToNumber(xr);
  if (!Number.isFinite(xf) || Math.abs(xf) > 1e4) fail("out_of_range", "|x| must be <= 1e4");
  // phi(x) ~ 10^-extra must itself carry sig+extra correct digits, and the
  // series sum (~10^extra) cancels against 1/2 in the lower tail: 2*extra.
  const extra = Math.ceil((xf * xf) / 2 / Math.LN10) + Math.ceil(Math.log10(Math.abs(xf) + 2));
  const D = sig + 2 * extra + 20;
  const neg = xr.n < 0n;
  const X = toFixed(neg ? rneg(xr) : xr, D); // |x|; the series is odd in x
  const X2 = fmul(X, X, D);
  let term = X, s = X;
  for (let n = 1n; term !== 0n; n++) { term = (term * X2) / (P(D) * (2n * n + 1n)); s += term; }
  const pi = fpi(D);
  const phi = fdiv(fexpRaw(-(X2 / 2n), D), fsqrt(2n * pi, D), D);
  const ps = fmul(phi, s, D);
  return fromFixed(neg ? P(D) / 2n - ps : P(D) / 2n + ps, D);
}

// phi(x) with `sig` correct significant digits: the working precision is
// raised by the x^2/(2 ln 10) leading zeros of e^{-x^2/2}.
export function normPdfRef(x, sig = 60) {
  const xr = asRat(x);
  const xf = ratToNumber(xr);
  const D = sig + Math.ceil((xf * xf) / 2 / Math.LN10) + 10;
  const X = toFixed(xr, D);
  return fromFixed(fdiv(fexpRaw(-(fmul(X, X, D) / 2n), D), fsqrt(2n * fpi(D), D), D), D);
}

// Inverse normal: Newton on normCdfRef from the A&S 26.2.22 estimate. p is a
// rational (or a double, taken at its exact binary value), 0 < p < 1.
export function normInvRef(p, sig = 40) {
  const pr = asRat(p);
  if (rcmp(pr, R0) <= 0 || rcmp(pr, R1) >= 0) fail("out_of_range", "p must be in (0, 1)");
  const half = rat(1n, 2n);
  const c = rcmp(pr, half);
  if (c === 0) return R0;
  const lower = c < 0;
  const q = lower ? pr : rsub(R1, pr);
  // log q from the rational, in double (q can be below the double range).
  const lq = Math.log(Number(q.n.toString().slice(0, 17)) / 10 ** Math.min(17, q.n.toString().length - 1)) + (q.n.toString().length - 1) * Math.LN10 - (Math.log(Number(q.d.toString().slice(0, 17)) / 10 ** Math.min(17, q.d.toString().length - 1)) + (q.d.toString().length - 1) * Math.LN10);
  const t = Math.sqrt(-2 * lq);
  let x = rat(BigInt(Math.round(-(t - (2.30753 + 0.27061 * t) / (1 + 0.99229 * t + 0.04481 * t * t)) * 1e12)), 10n ** 12n);
  const D = sig + 20;
  for (let i = 0; i < 100; i++) {
    const F = normCdfRef(x, sig + 15);
    const f = normPdfRef(x, D);
    const step = rdiv(rsub(F, q), f);
    // round the iterate to D digits to keep the rationals small
    x = rat(ratRound(rsub(x, step), D, "half_even"), P(D));
    if (rcmp(step.n < 0n ? rneg(step) : step, rat(1n, P(sig + 2))) < 0) break;
  }
  return lower ? x : rneg(x);
}

/* -------------------------------------------------------------- exact statistics */

// Every reference below takes a number, read as its exact binary value, or a
// rational, so that "0.02" can also mean 1/50 (ratOfDecimalText).
const isRat = (x) => x !== null && typeof x === "object" && typeof x.n === "bigint" && typeof x.d === "bigint";
const asRat = (x) => (isRat(x) ? rat(x.n, x.d) : ratOfNumber(x));
const isZero = (x) => asRat(x).n === 0n;
const printed = (p) => (isRat(p) ? asRat(p) : ratOfPrinted(p)); // a number read as its printed decimal
const asRats = (xs) => xs.map(asRat);

export function sumRef(xs) { return asRats(xs).reduce(radd, R0); }
export function meanRef(xs) { return rdiv(sumRef(xs), rint(xs.length)); }
export function varianceRef(xs, ddof = 1) {
  const m = meanRef(xs);
  const ss = asRats(xs).map((x) => { const d = rsub(x, m); return rmul(d, d); }).reduce(radd, R0);
  return rdiv(ss, rint(xs.length - ddof));
}

const sortRats = (rs) => rs.slice().sort(rcmp);

// type1 with p read as its printed decimal: k = ceil(n p), clamped to [1, n].
export function quantileType1Ref(xs, p) {
  const v = sortRats(asRats(xs));
  const np = rmul(rint(v.length), printed(p));
  let k = Number(-floorDiv(-np.n, np.d)); // ceil
  k = Math.min(v.length, Math.max(1, k));
  return v[k - 1];
}

// type7 with p at its exact binary value: h = (n-1) p, exact interpolation.
export function quantileType7Ref(xs, p) {
  const v = sortRats(asRats(xs));
  const h = rmul(rint(v.length - 1), asRat(p));
  const lo = Number(floorDiv(h.n, h.d));
  if (lo >= v.length - 1) return v[v.length - 1];
  const g = rsub(h, rint(lo));
  return radd(v[lo], rmul(g, rsub(v[lo + 1], v[lo])));
}

export function historicalVarRef(pnl, alpha) {
  return quantileType1Ref(pnl.map((x) => rneg(asRat(x))), alpha);
}

// Acerbi-Tasche ES: (1/(1-alpha)) * integral_alpha^1 of the empirical loss
// quantile function, computed as an exact integral over the n steps of the
// type1 quantile (each order statistic x_(k) covers u in ((k-1)/n, k/n]).
export function historicalEsRef(pnl, alpha) {
  const L = sortRats(pnl.map((x) => rneg(asRat(x))));
  const a = printed(alpha);
  const n = L.length;
  let integral = R0;
  for (let k = 1; k <= n; k++) {
    const lo = rat(BigInt(k - 1), BigInt(n)), hi = rat(BigInt(k), BigInt(n));
    const from = rcmp(lo, a) > 0 ? lo : a;
    if (rcmp(hi, from) <= 0) continue;
    integral = radd(integral, rmul(L[k - 1], rsub(hi, from)));
  }
  return rdiv(integral, rsub(R1, a));
}

/* -------------------------------------------------------------- PD, ECL, VaR (reference) */

const D_DEFAULT = 60;
const fixedOf = (x, D) => toFixed(asRat(x), D);

// (1 + r)^(-y) for rationals r > -1, y: exact for a whole y from 0 to 400,
// otherwise a rational at D digits.
function powNeg(r, y, D) {
  if (y.d === 1n && y.n >= 0n && y.n <= 400n) { const b = radd(R1, r); return rdiv(R1, rat(b.n ** y.n, b.d ** y.n)); }
  const base = fixedOf(radd(R1, r), D);
  return fromFixed(fexpRaw(-fmul(fixedOf(y, D), fln(base, D), D), D), D);
}

// Fixed point keeps D places after the point. Small inputs need more of them
// for the same number of significant digits.
const places = (D, ...xs) => xs.reduce((n, x) => { const v = Math.abs(isRat(x) ? ratToNumber(x) : x); if (v === 0 && !isZero(x)) fail("out_of_range", "nonzero but below the smallest double"); return v > 0 && v < 1 ? n + Math.ceil(-Math.log10(v)) : n; }, D);

export function pdHorizonRef(pd1, t, D0 = D_DEFAULT) {
  const D = places(D0, pd1, t);
  const one = P(D);
  const q = one - fixedOf(pd1, D);
  if (q === 0n) return isZero(t) ? R0 : R1;
  return fromFixed(one - fexpRaw(fmul(fixedOf(t, D), fln(q, D), D), D), D);
}
export function hazardFromPdRef(pd, t, D0 = D_DEFAULT) {
  const D = places(D0, pd);
  return rdiv(fromFixed(-fln(P(D) - fixedOf(pd, D), D), D), asRat(t));
}
export function pdFromHazardRef(lambda, t, D0 = D_DEFAULT) {
  const D = places(D0, lambda, t);
  return fromFixed(P(D) - fexpRaw(-fmul(fixedOf(lambda, D), fixedOf(t, D), D), D), D);
}

export function vasicekRef(pd, rho, q, sig = 40) {
  if (isZero(pd) || rcmp(asRat(pd), R1) === 0) return asRat(pd);
  const D = sig + 20;
  const a = normInvRef(pd, sig + 5), b = normInvRef(q, sig + 5);
  const sr = fromFixed(fsqrt(fixedOf(rho, D), D), D);
  const s1 = fromFixed(fsqrt(fixedOf(rsub(R1, asRat(rho)), D), D), D);
  const z = rdiv(radd(a, rmul(sr, b)), s1);
  return normCdfRef(rat(ratRound(z, D, "half_even"), P(D)), sig);
}

export function ecl12mRef({ pd12, lgd, ead, eir = 0, timing = 1 }, D = D_DEFAULT) {
  const base = rmul(rmul(asRat(pd12), asRat(lgd)), asRat(ead));
  if (isZero(eir) || isZero(timing)) return base;
  return rmul(base, powNeg(asRat(eir), asRat(timing), D));
}

export function eclLifetimeRef({ marginalPd, lgd, ead, eir = 0, periodYears = 1 }, D = D_DEFAULT) {
  let s = R0;
  marginalPd.forEach((m, i) => {
    const L = Array.isArray(lgd) ? lgd[i] : lgd;
    let term = rmul(rmul(asRat(m), asRat(L)), asRat(ead[i]));
    if (!isZero(eir)) term = rmul(term, powNeg(asRat(eir), rmul(rint(i + 1), asRat(periodYears)), D));
    s = radd(s, term);
  });
  return s;
}

export function normalVarRef({ mu, sigma, alpha }, sig = 40) {
  return radd(rneg(asRat(mu)), rmul(asRat(sigma), normInvRef(alpha, sig)));
}
export function normalEsRef({ mu, sigma, alpha }, sig = 40) {
  const z = normInvRef(alpha, sig);
  const phi = normPdfRef(z, sig + 20);
  return radd(rneg(asRat(mu)), rdiv(rmul(asRat(sigma), phi), rsub(R1, asRat(alpha))));
}

// Self-check constants used by the harness to qualify this module first.
export const CONSTANTS = Object.freeze({
  pi_50: "3.14159265358979323846264338327950288419716939937510",
  e_50: "2.71828182845904523536028747135266249775724709369995",
  ln2_50: "0.69314718055994530941723212145817656807550013436025",
  sqrt2_50: "1.41421356237309504880168872420969807856967187537694",
});
export function constantsAt(D = 50) {
  return {
    pi: fromFixed(fpi(D), D),
    e: fromFixed(fexpRaw(P(D), D), D),
    ln2: fromFixed(fln(2n * P(D), D), D),
    sqrt2: fromFixed(fsqrt(2n * P(D), D), D),
  };
}
