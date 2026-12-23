/* Seeded randomness and generators for financial property tests (INT-046, DeFiScoring/website#1114).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * Provenance: mulberry32, parseSeed and seeded() are vendored from
 * test/lib/seed.mjs at commit 263ceb53 (DeFiScoring/website#199), with the
 * same API shape. They are copied, not imported, because tools/intel may not
 * import anything outside tools/intel (tools/intel/isolation.mjs). If the
 * original changes, test/intel-financial-invariants.mjs compares the two
 * generators stream for stream and fails on drift.
 *
 * Generators are plain functions `rnd => value`, where rnd() returns a float
 * in [0, 1). Every generator deliberately over-samples boundary values
 * (0, 1, the maximum, the smallest step at a scale, values equal to a given
 * threshold): with probability EDGE_P a draw is taken from the boundary set
 * instead of the uniform range. Pure: no I/O, no clock, no global state.
 */

export const PRNG_VERSION = "1";
export const EDGE_P = 0.3;
export const PROVENANCE = Object.freeze({ source: "test/lib/seed.mjs", commit: "263ceb53", issue: "DeFiScoring/website#199" });

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Parse a seed override. Returns null for absent; throws for anything not a 32-bit integer. */
export function parseSeed(raw) {
  if (raw == null || raw === "") return null;
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(String(raw).trim())) throw new Error(`TEST_SEED must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`TEST_SEED out of range: ${raw}`);
  return n;
}

export function seeded(suite, defaultSeed, env = globalThis.process?.env ?? {}) {
  const override = parseSeed(env.TEST_SEED);
  const seed = override ?? defaultSeed;
  const rnd = mulberry32(seed);
  const reproduce = () => `TEST_SEED=${seed} node test/${suite}.mjs`;
  const withSeed = (detail) => ({ seed, reproduce: reproduce(), detail });
  return { rnd, seed, overridden: override != null, withSeed, reproduce };
}

/** Seed of case `index` under run seed `seed`: each case replays on its own. */
export function caseSeed(seed, index) {
  let h = (seed >>> 0) ^ Math.imul((index + 1) >>> 0, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// ---------------------------------------------------------------- generators

const uniformInt = (rnd, min, max) => min + Math.floor(rnd() * (max - min + 1));
const edgeOr = (rnd, edges, other) => (edges.length && rnd() < EDGE_P ? edges[Math.floor(rnd() * edges.length)] : other());

/** Integer in [min, max]; boundary set: min, max, min+1, max−1, 0 and 1 when in range, plus `edges`. */
export function int(min, max, { edges = [] } = {}) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) throw new RangeError("int: bad range");
  const set = [...new Set([min, max, min + 1, max - 1, 0, 1, ...edges])].filter((v) => v >= min && v <= max);
  return (rnd) => edgeOr(rnd, set, () => uniformInt(rnd, min, max));
}

/** BigInt in [min, max] (BigInt bounds); boundary set as int(). */
export function bigint(min, max, { edges = [] } = {}) {
  if (typeof min !== "bigint" || typeof max !== "bigint" || min > max) throw new RangeError("bigint: bad range");
  const span = max - min + 1n;
  const set = [...new Set([min, max, min + 1n, max - 1n, 0n, 1n, ...edges].map(String))].map(BigInt).filter((v) => v >= min && v <= max);
  return (rnd) => edgeOr(rnd, set, () => {
    // Uniform over the span from enough 32-bit words; modulo bias is irrelevant here.
    let acc = 0n;
    for (let bits = 0n; (1n << bits) < span * 4n; bits += 32n) acc = (acc << 32n) | BigInt(Math.floor(rnd() * 4294967296));
    return min + (acc % span);
  });
}

/** A BigInt mantissa and a scale, written as a canonical decimal string. */
export function formatScaled(n, scale) {
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(scale + 1, "0");
  const body = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return (neg ? "-" : "") + body;
}

/**
 * Non-negative decimal string with up to `maxInt` integer digits and a scale
 * drawn from [minScale, maxScale]. The value keeps every fractional digit it
 * was drawn with (trailing zeros included), so "1.50" and "1.5" both occur.
 * Boundary set: "0", "1", the largest value at maxScale, one step at each
 * scale edge, and `edges` (e.g. a threshold the caller compares against).
 * min: "positive" excludes zero.
 */
export function decimal({ maxInt = 12, minScale = 0, maxScale = 18, positive = false, edges = [] } = {}) {
  if (minScale < 0 || maxScale < minScale) throw new RangeError("decimal: bad scale");
  const step = (s) => (s ? `0.${"0".repeat(s - 1)}1` : "1");
  const top = `${"9".repeat(maxInt)}${maxScale ? "." + "9".repeat(maxScale) : ""}`;
  const set = [...new Set(["0", "1", top, step(minScale), step(maxScale), ...edges])].filter((v) => !(positive && /^0(\.0*)?$/.test(v)));
  const scaleGen = int(minScale, maxScale);
  const lenGen = int(1, maxInt);
  return (rnd) => edgeOr(rnd, set, () => {
    const scale = scaleGen(rnd);
    const len = lenGen(rnd);
    let digits = "";
    for (let i = 0; i < len + scale; i++) digits += Math.floor(rnd() * 10);
    let n = BigInt(digits);
    if (positive && n === 0n) n = 1n;
    return formatScaled(n, scale);
  });
}

/** One of `items`. */
export function pick(items) {
  if (!items.length) throw new RangeError("pick: empty");
  return (rnd) => items[Math.floor(rnd() * items.length)];
}
/** One of the generators in `gens`, each with weight w: [[w, gen], ...]. */
export function weighted(pairs) {
  const total = pairs.reduce((t, [w]) => t + w, 0);
  return (rnd) => {
    let x = rnd() * total;
    for (const [w, g] of pairs) { if ((x -= w) < 0) return g(rnd); }
    return pairs[pairs.length - 1][1](rnd);
  };
}
export const oneOf = (gens) => weighted(gens.map((g) => [1, g]));
export const constant = (v) => () => v;
export const map = (gen, f) => (rnd) => f(gen(rnd), rnd);
/** A generator chosen from the value of another (dependent generation). */
export const chain = (gen, f) => (rnd) => f(gen(rnd))(rnd);
/** Array of `gen` with a length in [min, max]; the boundary lengths min and max are over-sampled. */
export function array(gen, { min = 0, max = 8 } = {}) {
  const len = int(min, max);
  return (rnd) => Array.from({ length: len(rnd) }, () => gen(rnd));
}
/** Object with one generated value per key, drawn in key order. */
export function record(shape) {
  const keys = Object.keys(shape);
  return (rnd) => Object.fromEntries(keys.map((k) => [k, shape[k](rnd)]));
}
/** A random permutation of [0, n). */
export function permutation(n) {
  return (rnd) => {
    const p = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; }
    return p;
  };
}

export const G = Object.freeze({ int, bigint, decimal, pick, weighted, oneOf, constant, map, chain, array, record, permutation });
