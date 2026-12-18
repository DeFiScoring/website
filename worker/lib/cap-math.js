// worker/lib/cap-math.js
// ----------------------------------------------------------------------------
// Precision-safe capitalization arithmetic (issue #163). Contract:
// docs/data-contracts/capitalization.md, "Arithmetic".
//
// Every money or quantity input is an exact string. A JavaScript number is a
// programming error and throws a TypeError. Inside, values are BigInt
// fixed-point (an integer plus a power-of-ten scale), so supply × price × FX
// is computed EXACTLY and nothing is rounded until the end. A cap is then
// rounded once, half-even, to OUTPUT_SCALE decimal places for publication.
// The unrounded exact value is kept alongside it, and the sort key is built
// from that exact value, so two caps equal at the published precision still
// order deterministically.
//
// No floating point touches money or quantity in this module; test/cap-math.mjs
// scans the source for Number()/parseFloat/Math.* on values. There is no peg
// assumption and no 1:1 FX fallback.
// ----------------------------------------------------------------------------

export const CAP_MATH_VERSION = '1.0.0';

/** Decimal places of the published cap (USD micro-units). */
export const OUTPUT_SCALE = 6;
export const ROUNDING = 'half-even';
export const MAX_DECIMALS = 36;
/** Largest fractional precision accepted on a price or FX rate. */
export const MAX_INPUT_SCALE = 30;
// Exact products have scale ≤ decimals + price scale + FX scale.
const KEY_FRAC = MAX_DECIMALS + 2 * MAX_INPUT_SCALE;

export const CAP_STATUS = Object.freeze({
  computed: 'computed',
  observedZero: 'observed-zero',
  rejectedInput: 'rejected-input',
  unitMismatch: 'unit-mismatch',
  missingFx: 'missing-fx',
});

export const MEASURES = Object.freeze({
  circulatingMarketCap: 'circulating_market_cap',
  // The supply valued at its peg, NOT at its market price. It is published
  // only under this name, never as a market cap (#163: no peg assumption).
  parValue: 'par_value',
});

const CURRENCY_RE = /^[A-Z]{3}$/;
const INT_RE = /^(0|[1-9][0-9]*)$/;
const DEC_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const reject = (reason, extra = {}) => ({ status: CAP_STATUS.rejectedInput, reason, ...extra });

function noNumbers(name, v) {
  if (typeof v === 'number' || typeof v === 'bigint') {
    throw new TypeError(`${name} must be an exact decimal string, not a ${typeof v}`);
  }
}

// ---- fixed-point helpers ---------------------------------------------------

/** Parse an exact non-negative decimal string into { int, scale }. */
export function parseDecimal(s) {
  noNumbers('decimal', s);
  if (typeof s !== 'string') return null;
  const m = DEC_RE.exec(s);
  if (!m) return null;
  const frac = m[2] || '';
  return { int: BigInt(m[1] + frac), scale: frac.length };
}

function align(a, b) {
  if (a.scale === b.scale) return [a.int, b.int, a.scale];
  if (a.scale > b.scale) return [a.int, b.int * 10n ** BigInt(a.scale - b.scale), a.scale];
  return [a.int * 10n ** BigInt(b.scale - a.scale), b.int, b.scale];
}

/** Exact decimal string of { int, scale } (no trailing-zero trimming). */
export function formatFixed(int, scale) {
  const neg = int < 0n;
  let s = (neg ? -int : int).toString();
  if (scale === 0) return (neg ? '-' : '') + s;
  s = s.padStart(scale + 1, '0');
  return (neg ? '-' : '') + s.slice(0, -scale) + '.' + s.slice(-scale);
}

/** Round a non-negative fixed-point value to `toScale` places, half-even. */
export function roundHalfEven(int, fromScale, toScale) {
  if (fromScale <= toScale) return int * 10n ** BigInt(toScale - fromScale);
  const div = 10n ** BigInt(fromScale - toScale);
  const q = int / div, r = int % div;
  const twice = r * 2n;
  if (twice > div || (twice === div && q % 2n === 1n)) return q + 1n;
  return q;
}

// Trim trailing fractional zeros so the exact string is canonical.
function canonical(int, scale) {
  while (scale > 0 && int % 10n === 0n) { int /= 10n; scale--; }
  return { int, scale };
}

/**
 * Order-preserving sort key for a non-negative exact value: a 3-digit
 * length of the integer part, the integer digits, then the fraction padded
 * to KEY_FRAC places. Plain string comparison then matches numeric order.
 */
export function sortKey(int, scale) {
  const fixed = roundHalfEven(int, scale, KEY_FRAC); // exact: scale ≤ KEY_FRAC for valid inputs
  const s = formatFixed(fixed, KEY_FRAC);
  const [ip, fp] = s.split('.');
  return String(ip.length).padStart(3, '0') + ip + '.' + fp;
}

// ---- input validation ------------------------------------------------------

/** Supply: { base: integer string of base units, decimals: 0–36 }. */
function readSupply(supply) {
  if (!supply || typeof supply !== 'object') return reject('supply-missing');
  noNumbers('supply.base', supply.base);
  const { base, decimals } = supply;
  if (typeof base !== 'string' || !INT_RE.test(base)) return reject('supply-not-base-unit-integer');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) return reject('decimals-out-of-range');
  return { ok: true, int: BigInt(base), scale: decimals };
}

/** Price: { amount: decimal string, currency: 'USD' | ISO-4217 }. */
function readPrice(price) {
  if (!price || typeof price !== 'object') return reject('price-missing');
  noNumbers('price.amount', price.amount);
  if (!CURRENCY_RE.test(String(price.currency || ''))) return reject('price-currency-invalid');
  const d = parseDecimal(price.amount);
  if (!d) return reject('price-not-decimal');
  if (d.scale > MAX_INPUT_SCALE) return reject('price-scale-too-large');
  if (d.int === 0n) return reject('price-zero'); // a zero price is not a market observation
  return { ok: true, ...d, currency: price.currency };
}

/**
 * FX observation: { base, quote, rate, date, kind: 'fiat' }, where one unit
 * of `base` = `rate` units of `quote`. Fiat FX must come from a fiat FX
 * observation, never from a crypto asset's (e.g. a stablecoin's) price.
 */
function readFx(fx) {
  noNumbers('fx.rate', fx.rate);
  if (fx.kind !== 'fiat') return reject('fx-not-fiat-observation');
  if (!CURRENCY_RE.test(String(fx.base || '')) || !CURRENCY_RE.test(String(fx.quote || ''))) return reject('fx-currency-invalid');
  if (typeof fx.date !== 'string' || !DATE_RE.test(fx.date)) return reject('fx-date-missing');
  const d = parseDecimal(fx.rate);
  if (!d) return reject('fx-rate-not-decimal');
  if (d.scale > MAX_INPUT_SCALE) return reject('fx-scale-too-large');
  if (d.int === 0n) return reject('fx-rate-zero');
  return { ok: true, ...d, base: fx.base, quote: fx.quote, date: fx.date };
}

// ---- results ----------------------------------------------------------------

function result(measure, int, scale, extra) {
  const c = canonical(int, scale);
  const rounded = roundHalfEven(int, scale, OUTPUT_SCALE);
  return {
    status: int === 0n ? CAP_STATUS.observedZero : CAP_STATUS.computed,
    measure,
    value: formatFixed(rounded, OUTPUT_SCALE),
    exact: formatFixed(c.int, c.scale),
    currency: 'USD',
    scale: OUTPUT_SCALE,
    rounding: ROUNDING,
    sortKey: sortKey(int, scale),
    libVersion: CAP_MATH_VERSION,
    ...extra,
  };
}

/**
 * USD circulating market capitalization = supply × observed price (× FX).
 *   supply: { base: '1234…', decimals: 18 }
 *   price:  { amount: '0.8700', currency: 'USD' }  (observed market price,
 *           never an assumed peg)
 *   fx:     required when price.currency ≠ USD: a fiat FX observation with
 *           base = price.currency, quote = 'USD' and its date.
 * Returns a result object; inputs given as JavaScript numbers throw.
 */
export function circulatingCapUsd(supply, price, fx) {
  const s = readSupply(supply); if (!s.ok) return s;
  const p = readPrice(price); if (!p.ok) return p;
  let int = s.int * p.int, scale = s.scale + p.scale;
  let fxUsed = null;
  if (p.currency !== 'USD') {
    if (!fx) return { status: CAP_STATUS.missingFx, reason: `no ${p.currency}→USD FX observation` };
    const f = readFx(fx); if (!f.ok) return f;
    if (f.base !== p.currency || f.quote !== 'USD') {
      return { status: CAP_STATUS.unitMismatch, reason: `FX ${f.base}→${f.quote} cannot convert a ${p.currency} price to USD` };
    }
    int *= f.int; scale += f.scale;
    fxUsed = { base: f.base, quote: f.quote, rate: fx.rate, date: f.date };
  } else if (fx) {
    return { status: CAP_STATUS.unitMismatch, reason: 'FX supplied for a USD price' };
  }
  return result(MEASURES.circulatingMarketCap, int, scale, { fx: fxUsed });
}

/**
 * Par value: supply × peg (USD). It is a separately named measure, used only
 * where a cohort asks for it (#171), and never substituted for the market cap.
 */
export function parValueUsd(supply, peg) {
  const s = readSupply(supply); if (!s.ok) return s;
  if (!peg || peg.currency !== 'USD') return { status: CAP_STATUS.unitMismatch, reason: 'par value is defined for a USD peg only' };
  const p = readPrice({ amount: peg.amount, currency: 'USD' }); if (!p.ok) return p;
  return result(MEASURES.parValue, s.int * p.int, s.scale + p.scale, {});
}

/**
 * Exact, order-independent sum of results. Every term must be the same
 * measure in USD; anything else is a unit mismatch. Terms that are not
 * computed or observed-zero are refused rather than skipped, so a total
 * never silently omits a member (callers filter first and count what they
 * dropped).
 */
export function sumCaps(results) {
  if (!Array.isArray(results)) throw new TypeError('sumCaps takes an array of results');
  if (!results.length) return result(MEASURES.circulatingMarketCap, 0n, 0, { terms: 0 });
  const measure = results[0].measure;
  let acc = { int: 0n, scale: 0 };
  for (const r of results) {
    if (!r || (r.status !== CAP_STATUS.computed && r.status !== CAP_STATUS.observedZero)) {
      return reject('sum-term-not-computed');
    }
    if (r.currency !== 'USD' || r.measure !== measure) {
      return { status: CAP_STATUS.unitMismatch, reason: `cannot add ${r.measure}/${r.currency} to ${measure}/USD` };
    }
    // Only the exact value is ever added. A term that carries just the
    // published (rounded) `value` is refused, so a formatted figure can never
    // feed back into a total.
    const d = typeof r.exact === 'string' ? parseDecimal(r.exact) : null;
    if (!d) return reject('sum-term-not-exact');
    const [x, y, sc] = align(acc, d);
    acc = { int: x + y, scale: sc };
  }
  return result(measure, acc.int, acc.scale, { terms: results.length });
}

/** Compare two results by exact value (for ranking; tie policy is #165). */
export function compareCaps(a, b) {
  return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
}
