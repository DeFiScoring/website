// Integer fixed-point helpers shared by the lending pilot fixtures (#712).
//
// Every quantity is a BigInt in the protocol's own smallest unit. Nothing
// here uses floating point, reads a clock or calls a source.
import { sha256 } from "@noble/hashes/sha2.js";

export const WAD = 10n ** 18n;
export const RAY = 10n ** 27n;
export const BPS = 10_000n;

/** Aave WadRayMath.rayMul, half up. */
export const rayMul = (a, b) => (a * b + RAY / 2n) / RAY;
/** Aave WadRayMath.rayDiv, half up. */
export const rayDiv = (a, b) => (a * RAY + b / 2n) / b;
/** Aave WadRayMath.wadDiv, half up. */
export const wadDiv = (a, b) => (a * WAD + b / 2n) / b;
/** Aave PercentageMath.percentMul, half up. */
export const percentMul = (v, bps) => (v * bps + BPS / 2n) / BPS;
/** Morpho MathLib.mulDivDown / mulDivUp. */
export const mulDivDown = (x, y, d) => (x * y) / d;
export const mulDivUp = (x, y, d) => (x * y + (d - 1n)) / d;

export const abs = (x) => (x < 0n ? -x : x);
export const big = (v) => (typeof v === "bigint" ? v : BigInt(v));

/** Canonical JSON (sorted keys, BigInt as decimal string). */
export function canonicalJson(v) {
  if (v === null || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (typeof v === "object") {
    return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  }
  throw new TypeError(`${typeof v} is not canonical`);
}

export function digest(v) {
  const bytes = sha256(new TextEncoder().encode(canonicalJson(v)));
  return "sha256:" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deep-freeze a plain object so a stored manifest cannot be edited in place. */
export function freeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) freeze(o[k]);
  }
  return o;
}
