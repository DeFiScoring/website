// worker/lib/chain/contract-state.js
// ----------------------------------------------------------------------------
// What a contract is at one block (#1721, for #505 and #506): the hash of its
// code, and the implementation, admin and beacon an EIP-1967 proxy names.
// Contract: docs/data-contracts/contract-state.md
//
// Every fact is one of three, and they never merge:
//   value    the node answered, and the answer has the expected form
//   none     the node answered that there is nothing (no code, an empty slot)
//   unknown  no usable answer, with the reason. Never 0, "" or an address
//
// All reads are bound to one block, by number and by hash. An answer from
// another block is `block_replaced`, whatever it says. The caller gives the
// block with its finality, from the chain reader's pointer (#208).
//
// This module chooses no source and starts no read by itself. Nothing in the
// Worker calls it yet.
// ----------------------------------------------------------------------------
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/** EIP-1967: keccak-256 of the name, less one, so that no known input hashes to the slot. */
const slotOf = (name) => "0x" + (BigInt("0x" + bytesToHex(keccak_256(utf8ToBytes("eip1967.proxy." + name)))) - 1n).toString(16).padStart(64, "0");
export const EIP1967_SLOTS = Object.freeze({ implementation: slotOf("implementation"), admin: slotOf("admin"), beacon: slotOf("beacon") });
const BEACON_CALL = "0x" + bytesToHex(keccak_256(utf8ToBytes("implementation()"))).slice(0, 8);

const ADDRESS = /^0x[0-9a-f]{40}$/i, HASH = /^0x[0-9a-f]{64}$/i, CODE = /^0x([0-9a-f]{2})+$/i;
const lower = (s) => String(s).toLowerCase();

/** An address held in one 32-byte word. Anything in the upper 12 bytes means that it is not one. */
export function addressInWord(word) {
  if (typeof word !== "string" || !HASH.test(word)) return { state: "unknown", reason: "malformed" };
  const w = lower(word);
  if (/^0x0{64}$/.test(w)) return { state: "none" };
  return /^0x0{24}/.test(w) ? { state: "value", value: "0x" + w.slice(26) } : { state: "unknown", reason: "not_an_address" };
}

/** Hash of the code that getCodeAt returned, as 64 hex digits like the evidence records of #506. */
export function codeHash(value) {
  if (value && value.none === true) return { state: "none" };
  if (!value || typeof value.code !== "string" || !CODE.test(value.code)) return { state: "unknown", reason: "malformed" };
  return { state: "value", value: bytesToHex(keccak_256(hexToBytes(value.code.slice(2)))) };
}

/**
 * readContractState({ read, chainId, address, block, finality })
 *   read      (op, request) => the envelope of a typed read (interface.js)
 *   block     { number, hash } that all reads are bound to
 *   finality  how that block was chosen, recorded as given
 * → { chain_id, address, block, finality, read_status, facts }
 * `read_status` is `complete` when every fact has an answer, `failed` when none has, else `partial`.
 */
export async function readContractState({ read, chainId, address, block, finality }) {
  if (typeof read !== "function") throw new TypeError("read required");
  if (typeof chainId !== "string" || !chainId) throw new TypeError("chainId required");
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new TypeError("address required");
  if (!block || !Number.isSafeInteger(block.number) || block.number < 0 || typeof block.hash !== "string" || !HASH.test(block.hash)) throw new TypeError("block number and hash required");
  if (typeof finality !== "string" || !finality) throw new TypeError("finality required");

  async function fact(op, request, decode) {
    let r;
    try { r = await read(op, { ...request, block: block.number }); } catch { r = null; }
    const from = { source: r?.endpointId ?? null, observed_at: r?.observedAt ?? null };
    if (!r || r.ok !== true) return { state: "unknown", reason: r?.reason ?? r?.error?.code ?? "read_failed", ...from };
    if (r.block?.number !== block.number || lower(r.block?.hash) !== lower(block.hash)) return { state: "unknown", reason: "block_replaced", ...from };
    return { ...decode(r.value), ...from };
  }
  const slot = (name) => fact("getStorageAt", { address: lower(address), slot: EIP1967_SLOTS[name] }, addressInWord);
  const codeOf = (a) => fact("getCodeAt", { address: a }, codeHash);
  // A fact that rests on another one is unknown or absent with it.
  const after = (f, next) => (f.state === "value" ? next(f.value) : f.state === "none" ? { state: "none" } : { state: "unknown", reason: "depends_on_unknown" });

  const [code_hash, implementation, admin, beacon] = await Promise.all([codeOf(lower(address)), slot("implementation"), slot("admin"), slot("beacon")]);
  const beacon_implementation = await after(beacon, (b) => fact("callAt", { to: b, data: BEACON_CALL }, addressInWord));
  // The implementation slot wins, as in the standard: the beacon counts only when that slot is empty.
  const named = implementation.state === "none" ? beacon_implementation : implementation;
  const implementation_code_hash = await after(named, codeOf);

  const facts = { code_hash, implementation, admin, beacon, beacon_implementation, implementation_code_hash };
  const known = Object.values(facts).filter((f) => f.state !== "unknown").length;
  return { chain_id: chainId, address: lower(address), block: { number: block.number, hash: lower(block.hash) }, finality,
    read_status: known === Object.keys(facts).length ? "complete" : known ? "partial" : "failed", facts };
}

/**
 * The fields of a #506 deployment record that these facts can fill. Empty
 * slots do not show that a contract is no proxy, because other proxy forms keep
 * the address elsewhere: the pattern is then unknown.
 */
export function deploymentFields({ facts: f }) {
  const UNKNOWN = "unknown", empty = { proxy_pattern: UNKNOWN, implementation_address: UNKNOWN, implementation_code_hash: UNKNOWN };
  if (f.code_hash.state !== "value" || f.implementation.state === "unknown") return empty;
  const [proxy_pattern, named] = f.implementation.state === "value" ? ["eip1967", f.implementation] : f.beacon.state === "value" ? ["beacon", f.beacon_implementation] : [UNKNOWN, null];
  const of = (x) => (x?.state === "value" ? x.value : UNKNOWN);
  return named ? { proxy_pattern, implementation_address: of(named), implementation_code_hash: of(f.implementation_code_hash) } : empty;
}
