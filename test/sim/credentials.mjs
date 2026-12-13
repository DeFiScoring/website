// Fake credential vault and revocation gate (#215 outcome 6, #210/#259 rehearsals).
//
// Credentials are references only (`cred:NAME`, as in the #204 contract); the
// vault holds no secret values. `gate(adapter, ref, vault)` wraps an adapter
// so that once its reference is revoked, every operation answers
// `unavailable` (reason `credential_revoked`) from the next call on, without
// contacting the endpoint. Revocation is per reference: other references are
// untouched. A revocation is permanent in the vault; restoring an older
// configuration cannot clear it.
import { defineAdapter, OPERATIONS } from "./adapter.mjs";

export function createVault(refs = []) {
  const state = new Map(refs.map((r) => [r, { status: "active" }]));
  const log = [];
  return {
    has: (ref) => state.has(ref),
    status: (ref) => state.get(ref)?.status ?? "unknown",
    isUsable: (ref) => state.get(ref)?.status === "active",
    /** Revoke exactly one reference. */
    revoke(ref, { at, actor = "fixture-operator", reason = "rehearsal" } = {}) {
      if (!state.has(ref)) throw new Error("unknown_credential_ref");
      state.set(ref, { status: "revoked", at });
      log.push({ type: "revoke", ref, at, actor, reason });
    },
    /** Restoring a snapshot keeps every revocation made since (revocations are sticky). */
    restore(snapshot) {
      for (const [ref, v] of snapshot) {
        const now = state.get(ref);
        if (now?.status === "revoked") continue;
        state.set(ref, { ...v });
      }
      log.push({ type: "restore" });
    },
    snapshot: () => new Map([...state].map(([k, v]) => [k, { ...v }])),
    log: () => log.slice(),
  };
}

/** Wrap an adapter so a revoked credential stops it immediately. */
export function gate(adapter, ref, vault) {
  const contacted = { count: 0 };
  const ops = {};
  for (const op of OPERATIONS) {
    ops[op] = async (...args) => {
      if (!vault.isUsable(ref)) {
        return { ok: false, error: "unavailable", detail: { reason: "credential_revoked" },
          endpoint_id: adapter.endpointId, attempt_id: null, observed_at: null };
      }
      contacted.count++;
      return adapter[op](...args);
    };
  }
  const wrapped = defineAdapter({ kind: adapter.kind, endpointId: adapter.endpointId, family: adapter.family, credentialRef: ref }, ops);
  return { adapter: wrapped, contacted };
}
