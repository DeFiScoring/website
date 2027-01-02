// worker/lib/chain/input-trace.js
// ----------------------------------------------------------------------------
// Score-input trace (#258, with #208 and #209). Contract:
// docs/data-contracts/input-trace.md
//
// A published score input is traced from its value to:
//   * the routing revision and content hash that selected the source (#258),
//   * the endpoint and registry version that served it, with the fallback
//     reason when it was not the first choice,
//   * the block it was read at, and the verified checkpoint (#208) it is at
//     or below,
//   * the value digest, so the input can be reconstructed from the same
//     endpoint at the same block and compared.
//
// Also answers two planning questions for the console (#244):
//   * which recorded inputs depend on an endpoint a planned revision changes;
//   * which (chain, capability) reads have no owner-node adapter yet — served
//     only by third-party providers.
//
// Records hold registry ids, hashes and digests only: no URLs, credentials or
// raw request bodies beyond the typed read request.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export class TraceError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

function canonical(v) {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
/** Over the fields every source gives in one form. `raw`, a source's own record, differs between sources that agree (#1874). */
export const valueDigest = (v) => "sha256:" + bytesToHex(sha256(utf8ToBytes(canonical(v && typeof v === "object" && !Array.isArray(v) ? { ...v, raw: undefined } : v))));

/**
 * Build a trace record from a policy-router result (#258 createPolicyRouter
 * .read) and the dataset's verified checkpoint (#208 status().checkpoint).
 * Published inputs must be read at or below the verified checkpoint.
 */
export function traceInput({ inputId, chainId, routed, checkpoint, readClass = "published", registry = null }) {
  if (!routed || !routed.ok) throw new TraceError("not_served", routed && routed.error ? routed.error.code : null);
  const t = routed.routing && routed.routing.trace;
  if (!t || !t.block || !t.block.hash) throw new TraceError("unpinned_read");
  if (readClass === "published") {
    if (!checkpoint) throw new TraceError("no_checkpoint");
    if (t.block.number > checkpoint.number) throw new TraceError("beyond_verified_checkpoint", { block: t.block.number, checkpoint: checkpoint.number });
    if (t.block.number === checkpoint.number && t.block.hash !== checkpoint.hash) throw new TraceError("checkpoint_hash_mismatch", { block: t.block.number });
  }
  // S08-N17: name the provider behind each endpoint from the registry the read
  // was routed over; without one the provider is null (unknown), never guessed.
  const providerOf = (id) => (registry && registry.endpoints && registry.endpoints.find((e) => e.id === id)?.provider_id) || null;
  const intended = (routed.routing.attempts && routed.routing.attempts[0] && routed.routing.attempts[0].endpointId) || t.endpointId;
  return Object.freeze({
    input_id: inputId, chain_id: chainId, read_class: readClass,
    provider_id: providerOf(t.endpointId), intended_provider_id: providerOf(intended),
    revision_id: t.revisionId, content_hash: t.contentHash,
    endpoint_id: t.endpointId, endpoint_version: t.endpointVersion, served_as: routed.routing.servedAs || null,
    // The endpoint the revision chose first for this key; differs from
    // endpoint_id exactly when the read fell back.
    intended_endpoint_id: intended,
    fallback_reason: routed.routing.fallbackReason || null,
    attempts: routed.routing.attempts.map((a) => ({ endpoint_id: a.endpointId, ok: a.ok, code: a.code })),
    op: t.op, request: t.request, block: { number: t.block.number, hash: t.block.hash },
    checkpoint: checkpoint ? { number: checkpoint.number, hash: checkpoint.hash } : null,
    attempt_id: routed.attemptId, observed_at: routed.observedAt ?? null,
    value_digest: valueDigest(routed.value),
  });
}

/**
 * Reconstruct a traced input from the actual endpoint at its block and
 * verified checkpoint. `adapters[endpointId]` is the #205 adapter.
 * → { reproduced, reasons[] }
 */
export async function reconstruct(record, adapters) {
  const reasons = [];
  const a = adapters[record.endpoint_id];
  if (!a) return { reproduced: false, reasons: ["no_adapter_for_endpoint"] };
  const req = { ...record.request };
  delete req.tag;
  req.block = record.block.number;
  const r = await a[record.op](req, {});
  if (!r.ok) return { reproduced: false, reasons: ["read_failed:" + r.error.code] };
  if (!r.block || r.block.hash !== record.block.hash) reasons.push("block_hash_differs");
  if (valueDigest(r.value) !== record.value_digest) reasons.push("value_differs");
  if (record.checkpoint) {
    const c = await a.getBlock({ block: record.checkpoint.number });
    if (!c.ok) reasons.push("checkpoint_unreadable:" + c.error.code);
    else if (c.value.hash !== record.checkpoint.hash) reasons.push("checkpoint_hash_differs");
  }
  return { reproduced: reasons.length === 0, reasons, endpoint_id: record.endpoint_id, block: record.block, checkpoint: record.checkpoint };
}

/**
 * Compare a traced input with other endpoints at the same block and verified
 * checkpoint (the console's "would another source have said the same?").
 * Never reads above the record's block. Per endpoint:
 *   agrees              same block hash and value digest
 *   value_differs       same block hash, different value
 *   block_hash_differs  a different history at that block
 *   behind              its finalized head is below the block: no comparison
 *   unavailable:<code>  the read failed
 *   no_adapter
 * → { block, checkpoint, results: [...], agree: [...], disagree: [...], unknown: [...] }
 */
export async function compareAtCheckpoint(record, adapters, endpointIds) {
  const results = [];
  for (const id of endpointIds) {
    const a = adapters[id];
    if (!a) { results.push({ endpoint_id: id, status: "no_adapter" }); continue; }
    // Finalized head where the source has one; otherwise (e.g. a UTXO source
    // with no finalized tag) its latest head: below the block means behind.
    let fin = await a.getHead({ tag: "finalized" });
    if (!fin.ok && fin.error && fin.error.code === "unsupported") fin = await a.getHead({ tag: "latest" });
    if (fin.ok && fin.value.number < record.block.number) { results.push({ endpoint_id: id, status: "behind", head: fin.value.number }); continue; }
    const req = { ...record.request };
    delete req.tag;
    req.block = record.block.number;
    const r = await a[record.op](req, {});
    if (!r.ok) { results.push({ endpoint_id: id, status: "unavailable:" + r.error.code }); continue; }
    let status = "agrees";
    if (!r.block || r.block.hash !== record.block.hash) status = "block_hash_differs";
    else if (valueDigest(r.value) !== record.value_digest) status = "value_differs";
    if (status === "agrees" && record.checkpoint && record.checkpoint.number !== record.block.number) {
      const c = await a.getBlock({ block: record.checkpoint.number });
      if (!c.ok) status = "unavailable:" + c.error.code;
      else if (c.value.hash !== record.checkpoint.hash) status = "block_hash_differs";
    }
    results.push({ endpoint_id: id, status });
  }
  const by = (f) => results.filter(f).map((x) => x.endpoint_id);
  return {
    block: record.block, checkpoint: record.checkpoint, results,
    agree: by((x) => x.status === "agrees"),
    disagree: by((x) => x.status === "value_differs" || x.status === "block_hash_differs"),
    unknown: by((x) => !["agrees", "value_differs", "block_hash_differs"].includes(x.status)),
  };
}

/**
 * Inputs that depend on a planned change: records served by an endpoint
 * that a revision diff (#258 diffContent) removes, or whose traffic or
 * version changes, within the same chain and capability scope.
 */
export function dependentsOf(records, diff, { chainId } = {}) {
  const touched = new Map();
  for (const d of diff || []) {
    if (!d.endpoint_id) continue;
    if (d.change === "removed" || (d.change === "changed" && (d.fields || []).some((f) => ["traffic_bps", "endpoint_version"].includes(f)))) {
      touched.set(d.endpoint_id, d.change === "removed" ? "removed" : "changed:" + d.fields.join("+"));
    }
  }
  return (records || [])
    .filter((r) => (!chainId || r.chain_id === chainId) && touched.has(r.endpoint_id))
    .map((r) => ({ input_id: r.input_id, endpoint_id: r.endpoint_id, change: touched.get(r.endpoint_id), block: r.block.number }));
}

/**
 * For each (chain, capability) in use, does any routable endpoint belong to a
 * designated-owner provider (an owner-node adapter)? `registry` is the #204
 * loadRegistry() shape; `inUse` = [{ chainId, capability }].
 */
export function ownerAdapterGaps(registry, inUse) {
  const owner = new Set(registry.providers.filter((p) => p.owner_class === "designated_owner").map((p) => p.id));
  const caps = registry.capabilities || [];
  const verified = (epId, cap) => caps.some((c) => c.endpoint_id === epId && c.capability === cap && c.state === "verified");
  return inUse.map(({ chainId, capability }) => {
    const eps = registry.endpoints.filter((e) => e.chain_id === chainId && !["retired", "quarantined"].includes(e.enrollment_state) && verified(e.id, capability));
    const ownerEps = eps.filter((e) => owner.has(e.provider_id)).map((e) => e.id);
    return { chain_id: chainId, capability, owner_node_endpoints: ownerEps, third_party_endpoints: eps.filter((e) => !owner.has(e.provider_id)).map((e) => e.id), gap: ownerEps.length === 0 };
  });
}
