// worker/lib/chain/finality.js
// ----------------------------------------------------------------------------
// Per-chain finality policy and the finalized pointer (#208).
// Contract: docs/data-contracts/finality-and-checkpoints.md
//
// A policy says how "finalized" is determined for one chain:
//   * finalized_tag       — the source's native `finalized` head, used only
//                           where the source has the `finalized_block`
//                           capability verified (#204);
//   * confirmation_depth  — head − depth, for chains or sources without a
//                           native tag (the depth is the chain's own rule).
// `max_reorg_depth` bounds an automatic rewind for `latest` (interactive)
// following; deeper reorganizations halt. Every policy cites the network's
// own documentation (`source_ref`) and must be approved before it can feed
// published data. No values are asserted here: policies are data, reviewed
// per chain, and fixtures use fixture values only.
//
// Read classes: published features read finalized blocks only; interactive
// views may read latest and are labelled as such.
// ----------------------------------------------------------------------------

export const POLICY_STATES = Object.freeze(["draft", "approved", "suspended"]);
export const POLICY_METHODS = Object.freeze(["finalized_tag", "confirmation_depth"]);
export const READ_CLASSES = Object.freeze({
  published:   { target: "finalized", label: null },
  interactive: { target: "latest",    label: "latest (not final; may change)" },
});

export class FinalityError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

const posInt = (n) => Number.isSafeInteger(n) && n >= 1;

/** Validate a policy row; returns a normalized frozen copy or throws FinalityError. */
export function validatePolicy(p) {
  if (!p || typeof p !== "object") throw new FinalityError("policy_invalid", "missing");
  const errs = [];
  if (typeof p.chain_id !== "string" || !p.chain_id) errs.push("chain_id");
  if (!POLICY_METHODS.includes(p.method)) errs.push("method");
  if (p.method === "confirmation_depth" && !posInt(p.depth)) errs.push("depth");
  if (p.method === "finalized_tag" && p.depth != null) errs.push("depth_not_used_with_tag");
  if (!posInt(p.max_reorg_depth)) errs.push("max_reorg_depth");
  if (typeof p.source_ref !== "string" || p.source_ref.trim().length < 3) errs.push("source_ref");
  if (!POLICY_STATES.includes(p.status || "draft")) errs.push("status");
  if (p.version != null && !posInt(p.version)) errs.push("version");
  if ((p.status === "approved") && !(p.approved_by && Number.isFinite(p.approved_at))) errs.push("approval");
  if (p.rollup_notion != null && !["l2_finalized", "l1_finalized", "sequencer_soft"].includes(p.rollup_notion)) errs.push("rollup_notion");
  if (errs.length) throw new FinalityError("policy_invalid", errs.join(","));
  return Object.freeze({
    chain_id: p.chain_id, method: p.method, depth: p.method === "confirmation_depth" ? p.depth : null,
    max_reorg_depth: p.max_reorg_depth, rollup_notion: p.rollup_notion ?? null, source_ref: p.source_ref,
    status: p.status || "draft", approved_by: p.approved_by ?? null, approved_at: p.approved_at ?? null, version: p.version ?? 1,
  });
}

/** May this chain feed published chain-derived data? */
export function publishable(policy) {
  if (!policy) return { ok: false, status: "unavailable", reason: "no_policy" };
  if (policy.status !== "approved") return { ok: false, status: "unavailable", reason: "policy_" + policy.status };
  return { ok: true };
}

/**
 * The block a read of this class may rely on, from one #205 adapter.
 * → { ok: true, number, hash, method } | { ok: false, error }
 */
export async function targetPointer(adapter, policy, readClass = "published") {
  const cls = READ_CLASSES[readClass];
  if (!cls) throw new FinalityError("unknown_read_class", readClass);
  if (cls.target === "latest") {
    const h = await adapter.getHead({ tag: "latest" });
    return h.ok ? { ok: true, number: h.value.number, hash: h.value.hash, method: "latest", label: cls.label } : { ok: false, error: h.error };
  }
  if (!policy) return { ok: false, error: { code: "unavailable", detail: "no_policy" } };
  if (policy.method === "finalized_tag") {
    const f = await adapter.getHead({ tag: "finalized" });
    return f.ok ? { ok: true, number: f.value.number, hash: f.value.hash, method: "finalized_tag" } : { ok: false, error: f.error };
  }
  const h = await adapter.getHead({ tag: "latest" });
  if (!h.ok) return { ok: false, error: h.error };
  const n = Math.max(0, h.value.number - policy.depth);
  const b = await adapter.getBlock({ block: n });
  return b.ok ? { ok: true, number: n, hash: b.value.hash, method: "confirmation_depth" } : { ok: false, error: b.error };
}

/** Policies for every active chain: chains without an approved policy are excluded with `unavailable`. */
export function coverage(chains, policies) {
  const byChain = new Map((policies || []).map((p) => [p.chain_id, p]));
  return (chains || []).filter((c) => (c.status || "active") === "active").map((c) => {
    const p = byChain.get(c.id) || null;
    const pub = publishable(p);
    return { chain_id: c.id, policy_status: p ? p.status : "missing", published: pub.ok ? "available" : "unavailable", reason: pub.ok ? null : pub.reason };
  });
}
