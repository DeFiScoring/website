// Canonical JSON and content hashing for offline validation artefacts.
//
// One spelling per value, so the same content always hashes the same way
// regardless of key order, delivery order or the machine that produced it:
//   - object keys sorted by UTF-16 code unit order, at every depth;
//   - no whitespace;
//   - numbers must be finite (NaN/Infinity are refused, not stringified);
//   - undefined object members are dropped, undefined array items refused.
//
// This is offline tooling (validation/ is never in the request path), so it
// uses node:crypto. A worker-side writer that needs the same hashes can use
// SubtleCrypto over the same canonical string.
import { createHash } from "node:crypto";

export function canonicalJson(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number in canonical JSON");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((v) => {
      if (v === undefined) throw new TypeError("undefined array item in canonical JSON");
      return canonicalJson(v);
    }).join(",") + "]";
  }
  if (t === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new TypeError("unsupported type in canonical JSON: " + t);
}

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** "sha256:<hex>" of the canonical JSON of `value`. */
export function contentHash(value) {
  return "sha256:" + sha256Hex(canonicalJson(value));
}

/** Deterministic pseudo-random generator (mulberry32) for synthetic fixtures. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Round to a fixed number of decimals so fixture values hash identically everywhere. */
export function round(x, dp = 8) {
  const f = 10 ** dp;
  return Math.round(x * f) / f;
}
