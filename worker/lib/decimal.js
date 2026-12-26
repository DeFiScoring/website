// worker/lib/decimal.js
// ----------------------------------------------------------------------------
// Exact decimal arithmetic on strings. Values cross every boundary as
// plain decimal strings ("1234.5", "-0.05"). Inside, a value is a BigInt
// mantissa plus a power-of-ten scale, so addition and multiplication are
// exact. Only division rounds, half-even, to an explicit scale.
//
// A JavaScript number is refused (TypeError): money and quantities must not
// pass through binary floating point. Exponent notation is refused too.
// ----------------------------------------------------------------------------

const DEC_RE = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/** True when `s` is a canonical-enough decimal string. */
export function isDecimal(s) {
  return typeof s === "string" && DEC_RE.test(s);
}

function parse(s) {
  if (typeof s !== "string") throw new TypeError(`decimal must be a string, got ${typeof s}`);
  const m = DEC_RE.exec(s);
  if (!m) throw new TypeError(`not a decimal string: ${JSON.stringify(s)}`);
  const frac = m[3] || "";
  let n = BigInt(m[2] + frac);
  if (m[1]) n = -n;
  return { n, s: frac.length };
}

function align(a, b) {
  const s = Math.max(a.s, b.s);
  return [a.n * 10n ** BigInt(s - a.s), b.n * 10n ** BigInt(s - b.s), s];
}

function format({ n, s }) {
  const neg = n < 0n;
  let digits = (neg ? -n : n).toString().padStart(s + 1, "0");
  let out = s ? digits.slice(0, -s) + "." + digits.slice(-s) : digits;
  if (s) out = out.replace(/0+$/, "").replace(/\.$/, "");
  if (out === "0") return "0";
  return (neg ? "-" : "") + out;
}

export function add(a, b) { const [x, y, s] = align(parse(a), parse(b)); return format({ n: x + y, s }); }
export function sub(a, b) { const [x, y, s] = align(parse(a), parse(b)); return format({ n: x - y, s }); }
export function mul(a, b) { const x = parse(a), y = parse(b); return format({ n: x.n * y.n, s: x.s + y.s }); }
export function neg(a) { const x = parse(a); return format({ n: -x.n, s: x.s }); }
export function cmp(a, b) { const [x, y] = align(parse(a), parse(b)); return x < y ? -1 : x > y ? 1 : 0; }
export function isZero(a) { return parse(a).n === 0n; }
export function min(a, b) { return cmp(a, b) <= 0 ? a : b; }
export function max(a, b) { return cmp(a, b) >= 0 ? a : b; }
export function sum(list) { return list.reduce((acc, v) => add(acc, v), "0"); }

/** Canonical spelling: no trailing zeros, no "-0". */
export function normalize(a) { return format(parse(a)); }

/** a / b rounded half-even to `scale` places. Throws on division by zero. */
export function div(a, b, scale = 12) {
  const x = parse(a), y = parse(b);
  if (y.n === 0n) throw new RangeError("division by zero");
  // a/b = (x.n / 10^x.s) / (y.n / 10^y.s); want q = round(a/b * 10^scale)
  let num = x.n * 10n ** BigInt(scale + y.s);
  let den = y.n * 10n ** BigInt(x.s);
  if (den < 0n) { num = -num; den = -den; }
  return format({ n: roundHalfEven(num, den), s: scale });
}

/**
 * a ÷ b for people, half-even to `scale` places. A ratio below 1 never comes
 * out as 1: a loan that can be liquidated must not read as exactly covered.
 */
export function divBelowOne(a, b, scale) {
  const q = div(a, b, scale);
  return cmp(a, b) < 0 && cmp(q, "1") >= 0 ? sub("1", format({ n: 1n, s: scale })) : q;
}

/** Round to `scale` places, half-even. */
export function round(a, scale) {
  const x = parse(a);
  if (x.s <= scale) return format(x);
  return format({ n: roundHalfEven(x.n, 10n ** BigInt(x.s - scale)), s: scale });
}

function roundHalfEven(num, den) {
  let q = num / den;                 // truncates toward zero
  let r = num % den;
  if (r === 0n) return q;
  const neg = r < 0n;
  if (neg) r = -r;
  const twice = 2n * r;
  if (twice > den || (twice === den && (q % 2n !== 0n))) q += neg ? -1n : 1n;
  return q;
}
