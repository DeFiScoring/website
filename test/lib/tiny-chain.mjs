// A tiny hand-written chain and controller fixture for runtime edge cases: every
// hash is readable ("a7" is block 7 on branch a), so a test can name the exact
// block it expects. Offline; nothing here reads a clock or a network.
export const HASHED = (n, branch = "a", fork = Infinity) => Array.from({ length: n }, (_, i) => {
  const b = (k) => (k >= fork ? branch : "a");
  return { number: i, hash: b(i) + i, parentHash: i ? b(i - 1) + (i - 1) : "0", timestamp: i };
});
/** An adapter over `ref` = { c: blocks, f: finalized number }, which a test may swap while it runs. */
export const tinyAdapter = (ref, id = "s") => ({
  id,
  identifyNetwork: async () => ({ ok: true, value: { networkId: "fx", genesisHash: "a0" } }),
  getHead: async ({ tag }) => ({ ok: true, value: tag === "latest" ? ref.c.at(-1) : ref.c[ref.f ?? 0] }),
  getBlock: async ({ block }) => (ref.c[block] ? { ok: true, value: ref.c[block], attemptId: "t" } : { ok: false, error: { code: "unavailable" } }),
});
export const tinyPolicy = { chain_id: "fx", method: "finalized_tag", max_reorg_depth: 4, status: "approved", source_ref: "doc" };
/** Two instances on two sites with a hand-set clock, checkpoint and credential state. */
export function tinyHa(createHaController, { read, adapters = {} } = {}) {
  let t = 0;
  const checkpoint = { number: 5, hash: "a5" }, revoked = new Set(), chain = HASHED(20);
  const node = (id, site) => ({ id, site, adapter: adapters[id] ?? tinyAdapter({ c: chain, f: 19 }, id) });
  const co = createHaController({
    nodes: [node("n1", "s1"), node("n2", "s2")],
    instances: [{ id: "i1", node: "n1", cred: "c1", version: 2 }, { id: "i2", node: "n2", cred: "c2", version: 2 }],
    expected: { networkId: "fx", genesisHash: "a0" }, checkpoint: () => ({ ...checkpoint }),
    credentialState: (c) => (revoked.has(c) ? "revoked" : "active"),
    readValue: read ?? (async (_a, _k, b) => ({ ok: true, value: 1, block: { number: b, hash: "a" + b } })),
    clock: () => t, minVersion: 2, leaseSeconds: 30,
  });
  return { co, checkpoint, revoked, set: (x) => { t = x; } };
}
