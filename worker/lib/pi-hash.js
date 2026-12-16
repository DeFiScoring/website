// Canonical JSON and SHA-256 for the portfolio-intelligence modules (#843).
// Deterministic: object keys sorted, undefined dropped, non-finite numbers
// refused. Ids derived from it are stable across runs and runtimes.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('non-finite number in canonical JSON');
  return JSON.stringify(v);
}
export const hashOf = (v) => 'sha256:' + bytesToHex(sha256(utf8ToBytes(canonical(v))));
/** Short opaque reference (for logs): never the underlying value. */
export const opaqueRef = (prefix, v) => `${prefix}_${hashOf(v).slice(7, 23)}`;
