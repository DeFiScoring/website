/**
 * worker/lib/portfolio-sources.js — read-only address and wallet-reference
 * sources for a portfolio (#229). Pure: no D1, fetch or clock. Chain reads go
 * through an injected adapter (a recorded fixture in tests, the providers in
 * the Worker); asset resolution goes through an injected contract-keyed
 * resolver.
 *
 * Rules (each pinned by test/portfolio-sources.mjs):
 *   - Nothing here signs, approves or connects a wallet. An address is read as
 *     a public address; a wallet reference resolves to an address only through
 *     the caller's own linked or watched wallets (another user's reference is
 *     `not_found`, the same as a missing one).
 *   - A chain whose read fails, times out or answers malformed data is
 *     `unavailable` with a reason. It yields one `read: "failed"` marker row
 *     for that chain and never a zero position, so no total can treat it as
 *     zero (worker/lib/lookthrough.js maps the marker to `unavailable`).
 *   - Quantities are exact: an integer raw balance and its decimals become a
 *     decimal string by string arithmetic. No float is ever used.
 *   - Assets resolve by chain + contract only. A contract the resolver does
 *     not know is kept as `unknown_asset` (asset_id null), never dropped and
 *     never matched by symbol.
 *   - A zero native balance that was read is an `observed_zero` position; a
 *     zero token balance is not listed. A source whose every chain read
 *     succeeded with nothing held is `observed_zero`, not empty-by-failure.
 *   - Output is in canonical order (chain, then raw reference), so the same
 *     reads in any order give the same result.
 */

import { sha256 } from "@noble/hashes/sha2.js";

export const SOURCES_CONTRACT_VERSION = "1.0.0";
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const CONTRACT_RE = /^0x[0-9a-f]{40}$/;
const RAW_RE = /^(0|[1-9][0-9]*)$/;
const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Exact decimal string for an integer raw balance with `decimals` places. */
export function scaleRaw(raw, decimals) {
  if (typeof raw !== "string" || !RAW_RE.test(raw)) throw new TypeError("raw balance must be a non-negative integer string");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) throw new TypeError("decimals must be an integer 0–77");
  if (decimals === 0) return raw;
  const padded = raw.padStart(decimals + 1, "0");
  const int = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

const positionId = (source_id, chain, raw_ref) =>
  "pos_" + hex(sha256(enc.encode(`${source_id}\u0000${chain}\u0000${raw_ref}`))).slice(0, 24);

/**
 * Resolve a wallet reference to an address through the caller's own wallets.
 * lookup(ref) → { address } | null, already scoped to the signed-in user.
 */
export async function resolveWalletRef(ref, lookup) {
  if (typeof ref !== "string" || !ref) return { ok: false, error: "invalid_request", http: 400, field: "ref" };
  const w = await lookup(ref);
  const address = typeof w?.address === "string" ? w.address.toLowerCase() : null;
  if (!address || !ADDRESS_RE.test(address)) return { ok: false, error: "not_found", http: 404 };
  return { ok: true, address };
}

/**
 * Read one public address on the given chains.
 *
 * adapter.readChain(chain, address) → { native: { raw, decimals }, tokens: [{ contract, raw, decimals }] }
 *   (may throw or return { ok: false, reason } on failure)
 * resolver({ chain, contract }) → asset_id | null, and resolver({ chain, native: true }) for the native asset.
 *
 * Returns { ok: true, source_status, positions[], chains[] } where
 * source_status is observed | observed_zero | partial | unavailable.
 */
export async function readAddressSource({ source_id, address, chains, adapter, resolver, as_of }) {
  if (typeof source_id !== "string" || !source_id) return { ok: false, error: "invalid_request", http: 400, field: "source_id" };
  const addr = typeof address === "string" ? address.toLowerCase() : "";
  if (!ADDRESS_RE.test(addr)) return { ok: false, error: "invalid_request", http: 400, field: "address" };
  if (!Array.isArray(chains) || !chains.length) return { ok: false, error: "unsupported_chain", http: 422 };

  const positions = [];
  const chainRows = [];
  for (const chain of [...new Set(chains)].sort(cmpStr)) {
    let read;
    try {
      read = await adapter.readChain(chain, addr);
    } catch (e) {
      read = { ok: false, reason: e?.name === "TimeoutError" ? "timeout" : "read_error" };
    }
    const problem = read?.ok === false ? read.reason || "read_error" : malformed(read);
    if (problem) {
      chainRows.push({ chain, status: "unavailable", reason: problem });
      positions.push({
        position_id: positionId(source_id, chain, `chain:${chain}`), source_id, holder_ref: addr, chain,
        asset_id: null, raw_ref: `chain:${chain}`, quantity: null, value: null, read: "failed", as_of: as_of ?? null,
        provenance: { source_id, chain, reason: problem },
      });
      continue;
    }
    const rows = [];
    const nq = scaleRaw(read.native.raw, read.native.decimals);
    rows.push({ raw_ref: `native:${chain}`, asset_id: (await resolver({ chain, native: true })) ?? null, quantity: nq });
    for (const t of read.tokens) {
      const q = scaleRaw(t.raw, t.decimals);
      if (q === "0") continue;
      const contract = t.contract.toLowerCase();
      rows.push({ raw_ref: contract, asset_id: (await resolver({ chain, contract })) ?? null, quantity: q });
    }
    for (const r of rows) {
      positions.push({
        position_id: positionId(source_id, chain, r.raw_ref), source_id, holder_ref: addr, chain,
        asset_id: r.asset_id, raw_ref: r.raw_ref, quantity: r.quantity, value: null, read: "ok", as_of: as_of ?? null,
        provenance: { source_id, chain, raw_ref: r.raw_ref },
      });
    }
    const held = rows.some((r) => r.quantity !== "0");
    chainRows.push({ chain, status: held ? "observed" : "observed_zero" });
  }
  positions.sort((a, b) => cmpStr(a.chain, b.chain) || cmpStr(a.raw_ref, b.raw_ref));
  const failed = chainRows.filter((c) => c.status === "unavailable").length;
  const source_status = failed === chainRows.length ? "unavailable"
    : failed ? "partial"
    : chainRows.every((c) => c.status === "observed_zero") ? "observed_zero" : "observed";
  return { ok: true, contract_version: SOURCES_CONTRACT_VERSION, source_status, positions, chains: chainRows };
}

// A read that answered but cannot be trusted is unavailable, not zero.
function malformed(read) {
  if (!read || typeof read !== "object") return "malformed";
  const n = read.native;
  if (!n || typeof n.raw !== "string" || !RAW_RE.test(n.raw) || !Number.isInteger(n.decimals) || n.decimals < 0 || n.decimals > 77) return "malformed";
  if (!Array.isArray(read.tokens)) return "malformed";
  for (const t of read.tokens) {
    if (!t || typeof t.contract !== "string" || !CONTRACT_RE.test(t.contract.toLowerCase())) return "malformed";
    if (typeof t.raw !== "string" || !RAW_RE.test(t.raw) || !Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 77) return "malformed";
  }
  return null;
}
