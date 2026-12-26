// assets/js/pro/canon.js
// ----------------------------------------------------------------------------
// Shared core for Pro reports (#743): canonical JSON, a synchronous SHA-256 and
// exact decimal arithmetic on strings. Dependency-free ES module, loaded by
// the browser (<script type="module">), by the Worker (worker/lib/pro/*) and
// by the tests, so a preview, a local export and an issued copy compute one
// digest over one payload.
//
// Decimals cross every boundary as plain strings ("12500", "-0.15"). Inside, a
// value is a BigInt mantissa plus a power-of-ten scale: + − × are exact; only
// division rounds (half-even) to an explicit scale. A JS number is refused.
// ----------------------------------------------------------------------------

/* ---------------- canonical JSON ---------------- */

/** Sorted keys, no whitespace; NaN/Infinity/undefined-in-array refused. */
export function canonicalJson(v) {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean": return v ? "true" : "false";
    case "string": return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("non-finite number in canonical payload");
      return JSON.stringify(v);
    case "object":
      if (Array.isArray(v)) {
        return "[" + v.map((x) => {
          if (x === undefined) throw new TypeError("undefined in array in canonical payload");
          return canonicalJson(x);
        }).join(",") + "]";
      }
      return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
    default:
      throw new TypeError(`unsupported ${typeof v} in canonical payload`);
  }
}

/* ---------------- SHA-256 (FIPS 180-4) ---------------- */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function utf8(s) { return new TextEncoder().encode(s); }

/** SHA-256 of bytes (Uint8Array) or a string (UTF-8). Returns lowercase hex. */
export function sha256Hex(input) {
  const msg = typeof input === "string" ? utf8(input) : input;
  const l = msg.length;
  const withPad = ((l + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(withPad);
  buf.set(msg);
  buf[l] = 0x80;
  const bits = l * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 4, bits >>> 0);
  dv.setUint32(withPad - 8, Math.floor(bits / 0x100000000));
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15], b = W[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return Array.from(H, (x) => x.toString(16).padStart(8, "0")).join("");
}

/** "sha256:<hex>" over the canonical JSON of a value. */
export function digestOf(value) { return "sha256:" + sha256Hex(canonicalJson(value)); }

/* ---------------- exact decimals ---------------- */

const DEC_RE = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
export function isDecimal(s) { return typeof s === "string" && DEC_RE.test(s); }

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
  let digits = (neg ? -n : n).toString();
  if (s > 0) {
    digits = digits.padStart(s + 1, "0");
    let int = digits.slice(0, -s), frac = digits.slice(-s).replace(/0+$/, "");
    digits = frac ? `${int}.${frac}` : int;
  }
  return (neg && digits !== "0" ? "-" : "") + digits;
}
function roundDiv(num, den) { // half-even integer division
  const neg = (num < 0n) !== (den < 0n);
  let a = num < 0n ? -num : num; const b = den < 0n ? -den : den;
  let q = a / b; const r = a % b;
  if (r * 2n > b || (r * 2n === b && q % 2n === 1n)) q += 1n;
  return neg ? -q : q;
}
export const dec = Object.freeze({
  add: (a, b) => { const [x, y, s] = align(parse(a), parse(b)); return format({ n: x + y, s }); },
  sub: (a, b) => { const [x, y, s] = align(parse(a), parse(b)); return format({ n: x - y, s }); },
  mul: (a, b) => { const x = parse(a), y = parse(b); return format({ n: x.n * y.n, s: x.s + y.s }); },
  cmp: (a, b) => { const [x, y] = align(parse(a), parse(b)); return x < y ? -1 : x > y ? 1 : 0; },
  isZero: (a) => parse(a).n === 0n,
  neg: (a) => { const x = parse(a); return format({ n: -x.n, s: x.s }); },
  sum: (list) => list.reduce((acc, v) => dec.add(acc, v), "0"),
  norm: (a) => format(parse(a)),
  /** a ÷ b rounded half-even to `scale` places. Division by zero throws. */
  div(a, b, scale = 12) {
    const x = parse(a), y = parse(b);
    if (y.n === 0n) throw new RangeError("division by zero");
    const num = x.n * 10n ** BigInt(scale + y.s);
    const den = y.n * 10n ** BigInt(x.s);
    return format({ n: roundDiv(num, den), s: scale });
  },
  /** a ÷ b for people: as div(), but a ratio below 1 never comes out as 1. A loan that can be liquidated must not read as exactly covered. */
  divBelowOne(a, b, scale) {
    const q = dec.div(a, b, scale);
    return dec.cmp(a, b) < 0 && dec.cmp(q, "1") >= 0 ? dec.sub("1", format({ n: 1n, s: scale })) : q;
  },
  round(a, scale) {
    const x = parse(a);
    if (x.s <= scale) return format(x);
    return format({ n: roundDiv(x.n, 10n ** BigInt(x.s - scale)), s: scale });
  },
});

/** Fixed-point string for display: always `scale` places, never exponent form. */
export function fixed(a, scale) {
  const r = dec.round(a, scale);
  const [i, f = ""] = r.replace(/^-/, "").split(".");
  const body = scale > 0 ? `${i}.${f.padEnd(scale, "0")}` : i;
  return (r.startsWith("-") ? "-" : "") + body;
}

/** A health factor for people. A stored figure below 1 stays below 1 at fewer places. */
export const fixedHealth = (hf, scale) => fixed(dec.divBelowOne(hf, "1", scale), scale);

/** Stable deep clone that refuses non-JSON values (same rules as canonicalJson). */
export function freezeCopy(v) { return deepFreeze(JSON.parse(canonicalJson(v))); }
export function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) deepFreeze(o[k]);
  }
  return o;
}
