// #259 verification on fixtures: fencing of late replies, failure domains, drain coverage loss,
// fresh failback evidence, and replay contiguity across reconnect, restart and failover. Offline.
import fs from "node:fs";
import * as iface from "../worker/lib/chain/interface.js";
import { createHaController, createMemoryStore as haStore } from "../worker/lib/chain/ha-controller.js";
import { createCheckpointer, createMemoryStore, logDataset, lineage, canonicalRows } from "../worker/lib/chain/checkpoint.js";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { createChain } from "./sim/chain.mjs";
import { steady } from "./sim/scenarios/node-acceptance.mjs";

globalThis.fetch = async () => { throw new Error("network disabled"); };
const results = [];
const check = (name, cond, detail) => { results.push({ name, ok: !!cond }); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail))); };
const topo = (f) => JSON.parse(fs.readFileSync(new URL(`./sim/scenarios/ha/${f}`, import.meta.url), "utf8"));
const word = (a) => "0x70a08231" + a.slice(2).toLowerCase().padStart(64, "0");
const HOLDER = "0x" + "a1".repeat(20);

function live(file, { drainRequires, store = haStore(), seed = file } = {}) {
  const t = topo(file);
  const { chain } = steady("verify-" + seed);
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const eps = new Map(t.nodes.map((n) => { const ep = createEndpoint(chain, { id: n.id }); return [n.id, { ep, adapter: createSimulator205Adapter(iface, ep, { expected }) }]; }));
  const co = createHaController({
    nodes: t.nodes.map((n) => ({ id: n.id, site: n.site, adapter: eps.get(n.id).adapter })), instances: t.instances, expected, minVersion: t.minVersion, leaseSeconds: t.leaseSeconds,
    drainRequires: drainRequires ?? t.drainRequires ?? "site", store,
    checkpoint: () => ({ number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }),
    credentialState: () => "active",
    readValue: async (adapter, key, block) => { const r = await adapter.callAt({ to: chain.token.address, data: word(key), block }); return r.ok ? { ...r, value: BigInt(r.value).toString() } : r; },
    clock: () => chain.clock.now(),
  });
  return { co, chain, eps };
}
const ev = (co, type) => co.events.filter((e) => e.type === type);

// ---- 4. late responses from a replaced connector are fenced --------------------------------
{
  const { co, chain } = live("topology.json");
  for (const i of ["a1", "a2", "b1"]) await co.connect(i);
  const late = co.dispatch(HOLDER);
  await co.disconnect("a1");                          // replaced while its reply is in flight
  check("4: the route moved off the replaced connector and the epoch rose", co.route.serving !== "a1" && co.route.epoch > late.epoch, co.route);
  await co.connect("a1");                             // it even reconnects under a new session
  const r = await co.deliver(late.id);
  check("4: its late reply is rejected as fenced (even after it reconnected)", !r.ok && r.reason === "fenced_epoch", r);
  const fresh = await co.read(HOLDER);
  check("4: the read is then served once by the current instance", fresh.ok && co.acceptCount.get(`${HOLDER}@${chain.finalizedNumber}`) === 1, fresh);
  // Lease expiry: the serving instance goes silent, is replaced, then answers late.
  const l2 = live("topology.json", { seed: "lease" });
  for (const i of ["a1", "a2", "b1"]) await l2.co.connect(i);
  const slow = l2.co.dispatch(HOLDER);
  l2.chain.clock.advance(31); for (const i of ["a2", "b1"]) l2.co.heartbeat(i); await l2.co.tick();
  const lr = await l2.co.deliver(slow.id);
  check("4: a reply after lease-expiry replacement is fenced; nothing accepted from it", !lr.ok && ["fenced_epoch", "session_closed"].includes(lr.reason) && l2.co.observations.size === 0, lr);
}

// ---- 5. two connectors on one host are not independent failure domains ---------------------
{
  const { co } = live("topology.json", { drainRequires: "machine" });
  for (const i of ["a1", "a2", "b1"]) await co.connect(i);
  const pv = (await co.startDrain("a1", { force: false })).preview;
  const a2 = pv.spares.find((s) => s.id === "a2"), b1 = pv.spares.find((s) => s.id === "b1");
  check("5: a second connector on the same host is labelled process-level and does not count as a spare", a2.independence === "process" && a2.independent === false, a2);
  check("5: a connector on another site counts", b1.independence === "site" && b1.independent === true, b1);
  const h = live("topology.json", { seed: "host" });
  for (const i of ["a1", "a2", "b1"]) await h.co.connect(i);
  await h.co.hostLoss("node-a");
  const promoted = ev(h.co, "promoted").at(-1);
  check("5: losing the host takes both of its connectors at once; the route lands on another failure domain", h.co.route.serving === "b1" && h.co.instances.get("a2").state !== "online" && promoted.independence === "site" && promoted.same_failure_domain === false, promoted);
  const only = live("topology.json", { drainRequires: "machine", seed: "only" });
  for (const i of ["a1", "a2"]) await only.co.connect(i);
  const blocked = await only.co.startDrain("a1");
  check("5: with only a same-host sibling left, a machine-level drain is blocked (sibling is not a spare)", !blocked.ok && blocked.reason === "no_independent_spare" && blocked.preview.spares.some((s) => s.id === "a2" && !s.independent), blocked);
}

// ---- 6. planned drain reports coverage loss when no spare is available ---------------------
{
  const { co } = live("topology.json", { drainRequires: "machine", seed: "drain" });
  await co.connect("a1");
  const b = await co.startDrain("a1");
  check("6: without a spare the drain is refused and the preview says coverage_loss", !b.ok && b.preview.coverage_loss === true && b.preview.fresh_independent_spares.length === 0, b);
  const f = await co.startDrain("a1", { force: true });
  const started = ev(co, "drain_started").at(-1);
  check("6: a forced drain proceeds and records coverage_loss and forced in its event", f.ok && started.coverage_loss === true && started.forced === true, started);
  check("6: …and no instance serves afterwards (explicit no_eligible_instance, not silent)", co.route.serving === null && ev(co, "no_eligible_instance").length >= 1, co.route);
  const s = live("topology.json", { drainRequires: "machine", seed: "spare" });
  for (const i of ["a1", "b1"]) await s.co.connect(i);
  const ok = await s.co.startDrain("a1");
  check("6: with a fresh independent spare the drain reports no coverage loss", ok.ok && ok.preview.coverage_loss === false, ok.preview);
}

// ---- 7. failback requires fresh evidence from the recovered endpoint ------------------------
{
  const { co, chain, eps } = live("topology.json", { seed: "failback" });
  for (const i of ["a1", "a2", "b1"]) await co.connect(i);
  await co.hostLoss("node-a");                            // route → b1
  for (const i of ["a1", "a2"]) await co.connect(i);      // connectors come back
  eps.get("node-a").ep.disconnect();                      // …but the node behind them does not answer
  const down = await co.failback("a1");
  check("7: failback is refused while the recovered endpoint cannot prove its identity", !down.ok && /^identity_/.test(down.reason), down);
  eps.get("node-a").ep.reconnect().setLag(10);
  const lag = await co.failback("a1");
  check("7: refused while the recovered endpoint has not reached the checkpoint", !lag.ok && lag.reason === "not_caught_up", lag);
  eps.get("node-a").ep.setLag(0).configure({ divergeFrom: chain.finalizedNumber });
  const div = await co.failback("a1");
  check("7: refused when its block at the checkpoint differs", !div.ok && div.reason === "parity_mismatch", div);
  eps.get("node-a").ep.configure({ divergeFrom: null });
  const ok = await co.failback("a1");
  const cp = { number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash };
  check("7: accepted only with evidence read at the current checkpoint from that endpoint", ok.ok && ok.evidence.checkpoint === cp.number && ok.evidence.hash === cp.hash, ok);
  // Earlier success is not reusable: the checkpoint moves, the endpoint falls behind, evidence is re-read.
  await co.hostLoss("node-a"); for (const i of ["a1", "a2"]) await co.connect(i);
  chain.advance(2); chain.finalize(chain.finalizedNumber + 2);
  eps.get("node-a").ep.stallAt(chain.finalizedNumber - 1);
  const again = await co.failback("a1");
  check("7: a later failback re-reads evidence; a stalled endpoint is refused despite its earlier success", !again.ok && again.reason === "not_caught_up", again);
}

// ---- 8. replay contiguity across reconnect, restart and failover ----------------------------
{
  const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);
  const policy = validatePolicy({ chain_id: "fx", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture", status: "approved", approved_by: "u_fixture", approved_at: 1 });
  const world = (seed) => {
    const chain = createChain({ profile: "evm", seed });
    chain.fund(A, 1000n).mint(A, 10_000n).mint(B, 10_000n).advance(1);
    for (let i = 0; i < 60; i++) chain.transfer(i % 2 ? B : A, i % 2 ? C : B, BigInt(1 + (i % 7))).advance(1);
    chain.finalize(55);
    const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
    const ep = (id) => { const e = createEndpoint(chain, { id }); return { id, e, adapter: createSimulator205Adapter(iface, e, { expected }) }; };
    return { chain, expected, ep, dataset: logDataset({ address: chain.token.address }) };
  };
  const mk = (w, sources, store) => createCheckpointer({ chainId: "fx", policy, sources, expected: w.expected, dataset: w.dataset, store, batch: 10, healthyRounds: 3 });
  const runTo = async (cp, n, max = 300) => { let s; for (let i = 0; i < max; i++) { s = await cp.round(); if (s.checkpoint?.number >= n) break; } return s; };
  // Reference: one uninterrupted follower.
  const wr = world("contig"); const ref = mk(wr, [wr.ep("primary")], createMemoryStore()); await runTo(ref, 55);
  // Subject: failover, process restart on the standby, reconnect, failback.
  const w = world("contig"); const P = w.ep("primary"), S = w.ep("standby");
  const store = createMemoryStore();
  let cp = mk(w, [P, S], store);
  await cp.round(); await cp.round();
  P.e.disconnect();
  await cp.round(); await cp.round();                    // on the standby
  const atRestart = store.checkpoint.number;
  cp = mk(w, [P, S], store);                             // restart: a new instance on the persisted store
  await cp.round();
  P.e.reconnect();                                       // the primary comes back mid-range
  await runTo(cp, 55);
  for (const x of [w.chain, wr.chain]) { for (let i = 0; i < 10; i++) x.transfer(A, B, 3n).advance(1); x.finalize(65); }
  await runTo(cp, 65); await runTo(ref, 65);
  const lin = lineage(store);
  check("8: the follower failed over, restarted on the standby (re-failing over from the preferred source) and failed back", store.events.some((e) => e.type === "failover") && store.events.some((e) => e.type === "failback") && atRestart > 0, store.events.filter((e) => ["failover", "failback"].includes(e.type)).map((e) => e.type));
  check("8: lineage has no gap, no overlap and no unattributed row across all three boundaries", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0 && lin.ranges.length >= 2, lin);
  check("8: canonical rows equal the uninterrupted reference", canonicalRows(store, { to: 65 }).join("\n") === canonicalRows(ref.store, { to: 65 }).join("\n"), null);
  check("8: every observation applied exactly once (apply count equals the reference)", store.applyCount === ref.store.applyCount && store.applied.size === ref.store.applied.size, { got: store.applyCount, ref: ref.store.applyCount });
  // HA sessions across a controller restart: sequence continues, no session id reused.
  const hs = haStore();
  const one = live("topology.json", { store: hs, seed: "sess" });
  await one.co.connect("a1"); await one.co.connect("b1");
  const before = [...one.co.instances.values()].map((i) => i.session?.id).filter(Boolean);
  const two = live("topology.json", { store: hs, seed: "sess" });
  await two.co.connect("a1");
  const after = two.co.instances.get("a1").session.id;
  check("8: after a controller restart the session sequence continues (no reused session id)", !before.includes(after) && Number(after.split("/s")[1]) > Math.max(...before.map((s) => Number(s.split("/s")[1]))), { before, after });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
