// Live HA controller (#259 runtime slice) driven through session 13's HA
// timelines (test/sim/scenarios/ha/*.json, PR #374) with the same global
// invariants as test/node-ha.mjs, plus a step-by-step comparison against the
// executable specification (test/sim/ha-oracle.mjs) and controller-specific
// checks the oracle does not model. Offline; the fixture chain's virtual clock.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as iface from "../worker/lib/chain/interface.js";
import { createHaController, createMemoryStore } from "../worker/lib/chain/ha-controller.js";
import { createOracle } from "./sim/ha-oracle.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { steady, HOLDERS } from "./sim/scenarios/node-acceptance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "sim/scenarios/ha");
// #423: scenarios may name their own topology file (topology-*.json); the default is topology.json.
const topologies = Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith("topology") && f.endsWith(".json"))
  .map((f) => [f, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))]));
const topology = topologies["topology.json"];
const scenarios = fs.readdirSync(dir).filter((f) => !f.startsWith("topology") && f.endsWith(".json")).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));

let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

import { HASHED, tinyAdapter, tinyHa } from "./lib/tiny-chain.mjs";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const subset = (want, got) => Object.entries(want).every(([k, v]) => (got ?? {})[k] === v);
const word = (a) => "0x70a08231" + a.slice(2).toLowerCase().padStart(64, "0");

/** Build the live controller over fixture nodes: #205 adapters, a credential store, the canonical checkpoint. */
function makeLive({ chain, nodes, instances, minVersion, leaseSeconds, credentials, store, drainRequires }) {
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const fixtureNodes = new Map(nodes.map((n) => {
    const ep = createEndpoint(chain, { id: n.id, ...(n.endpoint || {}) });
    return [n.id, { ...n, ep, adapter: createSimulator205Adapter(iface, ep, { expected }) }];
  }));
  const co = createHaController({
    nodes: [...fixtureNodes.values()].map((n) => ({ id: n.id, site: n.site, adapter: n.adapter })),
    instances, expected, minVersion, leaseSeconds, store, drainRequires,
    checkpoint: () => ({ number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }),
    credentialState: (ref) => credentials.get(ref) || "active",
    readValue: async (adapter, key, block) => {
      const r = await adapter.callAt({ to: chain.token.address, data: word(key), block });
      return r.ok ? { ...r, value: BigInt(r.value).toString() } : r;
    },
    clock: () => chain.clock.now(),
  });
  return { co, fixtureNodes };
}

/** Run one timeline against a controller kind ("live" or "oracle"); returns the controller and its accepted reads. */
async function runScenario(sc, kind) {
  const { chain } = steady("ha-" + sc.name);
  const topology = topologies[sc.topology || "topology.json"];
  if (!topology) { check(`[${kind}] ${sc.name}: topology ${sc.topology} exists`, false, Object.keys(topologies)); return null; }
  const nodes = topology.nodes.map((n) => ({ ...n }));
  const lostNodes = new Set(), lostSites = new Set();
  const credentials = new Map();
  let co, fixtureNodes;
  if (kind === "oracle") { co = createOracle({ chain, sites: topology.sites, nodes, instances: topology.instances, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, drainRequires: topology.drainRequires }); fixtureNodes = co.fixtureNodes; }
  else ({ co, fixtureNodes } = makeLive({ chain, nodes, instances: topology.instances, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, credentials, store: createMemoryStore(), drainRequires: topology.drainRequires }));
  const refs = {};
  const revokedAt = new Map();
  const accepted = [];
  const outcomes = [];   // every read/deliver result, accepted or refused
  const trace = [];
  let ok = true;
  const fail = (i, step, detail) => { ok = false; check(`[${kind}] ${sc.name} step ${i + 1} (${step.do || Object.keys(step)[0]})`, false, detail); };
  for (const [i, step] of sc.steps.entries()) {
    let r;
    switch (step.do) {
      case "connect": r = await co.connect(step.instance, step.version != null ? { version: step.version } : {}); break;
      case "heartbeat": for (const x of [].concat(step.instance)) co.heartbeat(x); break;
      case "tick": if (kind === "oracle") await co.tick(step.seconds); else { chain.clock.advance(step.seconds); await co.tick(); } break;
      case "disconnect": await co.disconnect(step.instance); break;
      case "site_loss":
        if (kind === "live") for (const n of fixtureNodes.values()) if (n.site === step.site) n.ep.disconnect();
        await co.siteLoss(step.site); lostSites.add(step.site); break;
      case "site_restored":
        if (kind === "live") for (const n of fixtureNodes.values()) if (n.site === step.site) n.ep.reconnect();
        co.siteRestored(step.site); lostSites.delete(step.site); break;
      case "host_loss":
        if (kind === "live") fixtureNodes.get(step.node).ep.disconnect();
        await co.hostLoss(step.node); lostNodes.add(step.node); break;
      case "host_restored":
        if (kind === "live") fixtureNodes.get(step.node).ep.reconnect();
        co.hostRestored(step.node); lostNodes.delete(step.node); break;
      case "chain_advance": chain.advance(step.blocks); if (step.finalize) chain.finalize(chain.finalizedNumber + step.finalize); break;
      case "node": {
        const n = fixtureNodes.get(step.node);
        if ("stall_at_head" in step) n.ep.stallAt(step.stall_at_head ? chain.head.number : null);
        if ("diverge_from" in step) n.ep.configure({ divergeFrom: step.diverge_from });
        if ("wrong_network" in step) n.ep.configure({ wrongNetwork: step.wrong_network });
        break;
      }
      case "dispatch": r = co.dispatch(HOLDERS[step.key]); if (step.as) refs[step.as] = r.id; break;
      case "deliver": r = await co.deliver(refs[step.ref]); break;
      case "read": r = await co.read(HOLDERS[step.key]); break;
      case "drain": r = await co.startDrain(step.instance, { reason: step.reason, force: !!step.force }); break;
      case "cancel_drain": r = co.cancelDrain(step.instance); break;
      case "complete_drain": r = co.completeDrain(step.instance); break;
      case "failback": r = await co.failback(step.instance); break;
      case "revoke": credentials.set(step.ref, "revoked"); await co.revoke(step.ref); revokedAt.set(step.ref, accepted.length); break;
      case "snapshot": refs[step.as] = co.snapshot(); break;
      case "restore": await co.restore(refs[step.ref]); break;
      case "enable_routing": await co.enableRouting(); break;
      case undefined: break;
      default: fail(i, step, "unknown verb " + step.do);
    }
    if (r && r.ok && (step.do === "read" || step.do === "deliver")) accepted.push(r);
    if (step.do === "read" || step.do === "deliver") outcomes.push({ step: i, verb: step.do, r });
    trace.push({ step: i, ok: r ? !!r.ok : null, reason: r && !r.ok ? r.reason : undefined, serving: co.route.serving });
    if (step.expect && !subset(step.expect, r)) fail(i, step, { expect: step.expect, got: r });
    if (step.expect_route && co.route.serving !== step.expect_route.serving) fail(i, step, { expect: step.expect_route, serving: co.route.serving });
    if (step.expect_spares) {
      const got = Object.fromEntries(((r && r.preview && r.preview.spares) || []).map((x) => [x.id, x.independence]));
      if (JSON.stringify(got) !== JSON.stringify(step.expect_spares)) fail(i, step, { expect_spares: step.expect_spares, got });
    }
    if (co.route.serving) {
      const inst = topology.instances.find((x) => x.id === co.route.serving);
      const node = topology.nodes.find((n) => n.id === inst.node);
      if (lostNodes.has(node.id) || lostSites.has(node.site)) fail(i, step, { serving_on_lost: co.route.serving });
    }
    if (step.expect_event && !co.events.some((e) => subset(step.expect_event, e))) fail(i, step, { expect: step.expect_event, events: co.events.map((e) => e.type) });
    if (step.expect_usable) {
      const bad = step.expect_usable.filter((id) => co.instances.get(id).state !== "online" || co.revoked.has(co.instances.get(id).cred));
      if (bad.length) fail(i, step, { not_usable: bad });
    }
  }
  check(`[${kind}] ${sc.name}: ${sc.title}`, ok, null);
  if (kind === "live") {
    const counts = [...co.acceptCount.values()];
    check(`[live] ${sc.name}: each observation accepted exactly once per (key, checkpoint)`, counts.every((n) => n === 1), counts);
    const obs = [...co.observations.values()];
    check(`[live] ${sc.name}: observations record node, instance, session, epoch and the canonical checkpoint hash`,
      obs.every((o) => o.node && o.instance && o.session?.startsWith(o.instance + "/s") && Number.isInteger(o.epoch) && o.checkpoint_hash === chain.blockByNumber(o.checkpoint).hash), obs);
    const promos = co.events.filter((e) => e.type === "promoted" && e.from);
    check(`[live] ${sc.name}: every promotion away from an instance records its independence level`, promos.every((e) => ["process", "machine", "site"].includes(e.independence)), promos);
    const instByCred = new Map(topology.instances.map((x) => [x.cred, x.id]));
    const late = [...revokedAt].flatMap(([ref, idx]) => accepted.slice(idx).filter((a) => a.instance === instByCred.get(ref)));
    check(`[live] ${sc.name}: nothing accepted from an instance after its credential was revoked`, late.length === 0, late);
    const fb = co.events.filter((e) => e.type === "failback");
    check(`[live] ${sc.name}: every failback carries same-checkpoint evidence`, fb.every((e) => e.evidence && e.evidence.hash === chain.blockByNumber(e.evidence.checkpoint).hash), fb);
    // #259 no gap in replay: nothing is lost silently, nothing accepted goes unrecorded,
    // and a key never moves back to an older checkpoint across failover or failback.
    const silent = outcomes.filter((o) => !o.r || (!o.r.ok && !(typeof o.r.reason === "string" && o.r.reason)));
    check(`[live] ${sc.name}: every read and delivery ends accepted or with a typed refusal, never silently`, silent.length === 0, silent);
    const unrecorded = accepted.filter((a) => { const o = co.observations.get(`${a.key}@${a.checkpoint}`); return !o || o.value !== a.value || o.instance !== a.instance; });
    check(`[live] ${sc.name}: every accepted result is in the observation record with the same value and instance`, unrecorded.length === 0, unrecorded);
    const lastCp = new Map(), backwards = [];
    for (const a of accepted) { if (lastCp.has(a.key) && a.checkpoint < lastCp.get(a.key)) backwards.push(a); lastCp.set(a.key, a.checkpoint); }
    check(`[live] ${sc.name}: per key, accepted checkpoints never move backwards`, backwards.length === 0, backwards);
    const epochs = co.events.filter((e) => ["promoted", "failback", "no_eligible_instance"].includes(e.type)).map((e) => e.epoch);
    check(`[live] ${sc.name}: each route change raises the fencing epoch`, epochs.every((x, k) => k === 0 || x > epochs[k - 1]), epochs);
  }
  return { co, accepted, trace, chain, fixtureNodes, credentials };
}

// ---- every timeline: live controller, then agreement with the specification ----------
for (const sc of scenarios) {
  const live = await runScenario(sc, "live");
  const spec = await runScenario(sc, "oracle");
  const routeEv = (co) => co.events.filter((e) => ["promoted", "failback", "no_eligible_instance", "drain_started", "drain_blocked", "returned", "return_refused", "reply_rejected", "connect_refused"].includes(e.type))
    .map((e) => [e.type, e.instance ?? null, e.reason ?? null].join(":"));
  check(`agreement ${sc.name}: same route decisions, drains and rejections as the specification`, JSON.stringify(routeEv(live.co)) === JSON.stringify(routeEv(spec.co)), { live: routeEv(live.co), spec: routeEv(spec.co) });
  const acc = (a) => a.map((r) => [r.key, r.checkpoint, r.instance, r.value].join("@"));
  check(`agreement ${sc.name}: same accepted observations (key, checkpoint, instance, value)`, JSON.stringify(acc(live.accepted)) === JSON.stringify(acc(spec.accepted)), { live: acc(live.accepted), spec: acc(spec.accepted) });
  check(`agreement ${sc.name}: same step outcomes and serving instance after every step`, JSON.stringify(live.trace) === JSON.stringify(spec.trace), { live: live.trace, spec: spec.trace });
}

// ---- controller-specific behaviour the specification does not model -------------------
const baseLive = (seed) => {
  const { chain } = steady("ha-live-" + seed);
  const credentials = new Map();
  const store = createMemoryStore();
  const nodes = topology.nodes.map((n) => ({ ...n }));
  const m = makeLive({ chain, nodes, instances: topology.instances, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, credentials, store });
  return { chain, credentials, store, nodes, ...m };
};
{
  // Revocation recorded only in the credential store (made elsewhere) is enforced without revoke().
  const { co, credentials } = baseLive("store-revoke");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  const d = co.dispatch(HOLDERS.C);
  credentials.set("cred:CONN_A1", "revoked");
  const r = await co.deliver(d.id);
  check("store-only revocation: a reply from the revoked instance is rejected (credential_revoked)", !r.ok && r.reason === "credential_revoked", r);
  const fb = await co.failback("a1");
  check("store-only revocation: failback to it is refused", !fb.ok && fb.reason === "credential_revoked", fb);
  const again = await co.connect("a1");
  check("store-only revocation: reconnect refused", !again.ok && again.reason === "credential_revoked", again);
}
{
  // Identity is compared with the registry, not merely answered.
  const { chain } = steady("ha-live-wrongnet");
  const nodes = topology.nodes.map((n) => (n.id === "node-b" ? { ...n, endpoint: { wrongNetwork: true } } : { ...n }));
  const { co } = makeLive({ chain, nodes, instances: topology.instances, minVersion: 2, leaseSeconds: 30, credentials: new Map(), store: createMemoryStore() });
  const r = await co.connect("b1");
  check("a node on the wrong network is refused at connect (wrong_network) and never routed", !r.ok && r.reason === "wrong_network" && co.route.serving === null, r);
}
{
  // A reply pinned to a non-canonical block at the checkpoint is rejected.
  const { co, fixtureNodes, chain } = baseLive("divergent-serving");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  fixtureNodes.get("node-a").ep.configure({ divergeFrom: chain.finalizedNumber - 1 });
  const r = await co.read(HOLDERS.C);
  check("a serving node that diverges at the checkpoint has its reply rejected (checkpoint_hash_mismatch), never accepted",
    !r.ok && co.events.some((e) => e.reason === "checkpoint_hash_mismatch") && co.observations.size === 0, { r, ev: co.events.slice(-3) });
}
{
  // Late replies: a reply dispatched under an earlier fencing epoch is rejected,
  // even when the instance that sent it is still online in the same session.
  const { co } = baseLive("late-replies");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  const first = co.route.serving;
  const e0 = co.route.epoch;
  const d1 = co.dispatch(HOLDERS.C);
  await co.disconnect(first);                         // failover: a new serving instance, epoch raised
  await co.connect(first);                            // the old instance comes back in a new session
  const second = co.route.serving;
  const r1 = await co.deliver(d1.id);
  check("a late reply from the instance that lost the route is rejected (fenced_epoch), nothing stored",
    second !== first && co.route.epoch > e0 && !r1.ok && r1.reason === "fenced_epoch" && co.observations.size === 0, { r1, first, second, epoch: co.route.epoch });

  const d2 = co.dispatch(HOLDERS.C);                  // dispatched to the new serving instance
  const fb = await co.failback(first);                // verified failback raises the epoch again
  const stillOpen = co.instances.get(second).state === "online" && co.instances.get(second).session.id === d2.session;
  const r2 = await co.deliver(d2.id);
  check("a late reply from an instance still online in its own session is rejected once the epoch moved (fenced_epoch)",
    fb.ok && stillOpen && !r2.ok && r2.reason === "fenced_epoch" && co.observations.size === 0, { fb, r2 });
  check("every rejected late reply is logged with the stale and the current epoch",
    co.events.filter((e) => e.type === "reply_rejected" && e.reason === "fenced_epoch").every((e) => e.epoch < e.current) &&
    co.events.filter((e) => e.type === "reply_rejected" && e.reason === "fenced_epoch").length === 2, co.events.filter((e) => e.type === "reply_rejected"));

  const replay = await co.deliver(d2.id);
  check("delivering the same reply again is refused (unknown_request), never accepted on a second try", !replay.ok && replay.reason === "unknown_request", replay);

  const d3 = co.dispatch(HOLDERS.C);
  const r3 = await co.deliver(d3.id);
  check("a reply under the current epoch is accepted and carries that epoch", r3.ok && r3.epoch === co.route.epoch && r3.instance === co.route.serving, r3);

  // A draining instance may finish reads in its own session; once that session is gone, the same late reply is refused.
  const { co: dco } = baseLive("late-after-drain");
  for (const id of ["a1", "a2", "b1"]) await dco.connect(id);
  const dServing = dco.route.serving;
  const inflight = dco.dispatch(HOLDERS.C);
  const dr = await dco.startDrain(dServing, { reason: "upgrade", force: true });
  await dco.disconnect(dServing);
  const r4 = await dco.deliver(inflight.id);
  check("a reply from a drained instance whose session closed is refused, not accepted under the drain exception",
    dr.ok && dco.route.serving !== dServing && !r4.ok && ["fenced_epoch", "session_closed"].includes(r4.reason) && dco.observations.size === 0, { dr: dr.ok, r4 });
}
{
  const { chain, credentials, store, nodes, co } = baseLive("restart-serving");
  const old = await co.connect("a1");
  await co.connect("b1");
  await co.startDrain("a1", { reason: "upgrade" });
  const inFlight = co.dispatch(HOLDERS.C);
  const before = co.route.epoch;
  const { co: restarted } = makeLive({ chain, nodes, instances: topology.instances, credentials, store });
  check("cold restart fences the previously serving session and refuses reads until reconnect",
    restarted.route.epoch > before && restarted.dispatch(HOLDERS.C).reason === "no_eligible_instance"
      && (await restarted.deliver(inFlight.id)).reason === "unknown_request");
  const drained = await restarted.connect("a1");
  check("cold restart preserves the drain and advances the session sequence",
    drained.ok && drained.session !== old.session && restarted.route.serving === null);
  await restarted.connect("b1");
  check("verified standby reconnect restores reads at the exact checkpoint",
    restarted.route.serving === "b1" && (await restarted.read(HOLDERS.C)).ok);
}

{
  // Persistence: a restarted controller over the same store keeps the epoch, drains and disabled routing.
  const { chain, credentials, store, nodes, co } = baseLive("restart");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  await co.startDrain("a1", { reason: "upgrade" });
  const snap = co.snapshot();
  await co.restore(snap);
  const epoch = co.route.epoch;
  const again = makeLive({ chain, nodes, instances: topology.instances, minVersion: 2, leaseSeconds: 30, credentials, store });
  check("restart over the same store keeps the fencing epoch (never reused)", again.co.route.epoch === epoch && epoch > 0, { epoch, after: again.co.route.epoch });
  check("restart over the same store keeps routing disabled after a restore", again.co.route.routing === "disabled" && again.co.route.serving === null, again.co.route);
  await again.co.connect("a2");
  check("with routing disabled, a connect does not start serving until routing is enabled", again.co.route.serving === null, again.co.route);
  const en = await again.co.enableRouting();
  const s = store.dump();
  check("enabling routing promotes and raises the epoch; the persisted drain of a1 is still in force", en === "a2" && again.co.route.epoch > epoch && s.drains.a1.state === "draining", { en, route: again.co.route, drains: s.drains });
}

{
  // An adapter that answers identifyNetwork successfully with another network is still refused.
  const { chain } = steady("ha-live-liar");
  const truthful = createSimulator205Adapter(iface, createEndpoint(chain, { id: "node-a" }), { expected: { networkId: chain.networkId, genesisHash: chain.genesisHash } });
  const liar = { ...truthful, identifyNetwork: async () => ({ ok: true, value: { networkId: "eip155:1", genesisHash: chain.genesisHash } }) };
  const co = createHaController({
    nodes: [{ id: "node-a", site: "site-1", adapter: liar }], instances: [topology.instances[0]],
    expected: { networkId: chain.networkId, genesisHash: chain.genesisHash },
    checkpoint: () => ({ number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }),
    credentialState: () => "active", readValue: async () => ({ ok: false, error: { code: "unavailable" } }), clock: () => chain.clock.now(),
  });
  const r = await co.connect("a1");
  check("identity is compared with the registry: an adapter reporting another network id is refused", !r.ok && r.reason === "wrong_network", r);
}
{
  // Promotion skips a stale standby and records it, rather than routing to it.
  const { co, fixtureNodes, chain } = baseLive("stale-promote");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  fixtureNodes.get("node-b").ep.stallAt(chain.head.number);
  for (let k = 0; k < 4; k++) { chain.advance(2); chain.finalize(chain.finalizedNumber + 2); for (const id of ["a1", "a2", "b1"]) co.heartbeat(id); }
  await co.disconnect("a2"); await co.disconnect("a1");
  check("a stale standby is never promoted: serving none, standby_stale and no_eligible_instance recorded",
    co.route.serving === null && co.events.some((e) => e.type === "standby_stale" && e.instance === "b1") && co.events.at(-1).type === "no_eligible_instance", co.events.slice(-3));
}
{
  // The evidence is read from the node, so everything can change meanwhile (#259, failback decision).
  const drained = async (seed) => {
    const w = baseLive(seed);
    for (const id of ["a1", "b1"]) await w.co.connect(id);
    await w.co.startDrain("a1", { reason: "disk" }); w.co.completeDrain("a1");
    const adapter = w.fixtureNodes.get("node-a").adapter;
    return { ...w, during: (fn) => w.fixtureNodes.get("node-a").ep.configure({ latencyMs: (op) => { const f = fn; fn = null; f?.(op); return 0; } }), adapter };
  };
  const states = [];
  for (const [name, act] of [["drained again", (co) => { co.startDrain("a1", { reason: "again" }); }], ["disconnected", (co) => { co.disconnect("a1"); }]]) {
    const w = await drained("return-" + name);
    w.during(() => act(w.co));
    await w.co.tick();
    states.push([name, w.store.dump().drains.a1.state, w.co.events.some((e) => e.type === "returned")]);
  }
  check("an instance drained again, or gone, while its evidence is read does not come back on that evidence", states.every(([, s, r]) => s !== "returned" && !r) && states[0][1] === "draining" && states[1][1] === "complete", states);

  const w = await drained("return-spare"), before = await w.co.startDrain("b1", { reason: "x" });
  await w.co.tick();
  const after = await w.co.startDrain("b1", { reason: "x" });
  check("a drained replica counts as a spare only after its evidence", !before.ok && before.reason === "no_independent_spare" && after.ok && w.co.route.serving === "a1", { before, after });

  const q = await drained("return-quiet");
  q.fixtureNodes.get("node-a").ep.configure({ divergeFrom: 1 });
  for (let k = 0; k < 4; k++) await q.co.tick();
  check("the same refusal is recorded once, not at every tick", q.co.events.filter((e) => e.type === "return_refused").length === 1 && q.store.dump().drains.a1.refused === "parity_mismatch", q.co.events);

  const p = await drained("return-restart"), again = makeLive({ chain: p.chain, nodes: p.nodes.map((n) => ({ ...n, endpoint: n.id === "node-a" ? { divergeFrom: 1 } : {} })), instances: topology.instances, minVersion: 2, leaseSeconds: 30, credentials: p.credentials, store: p.store });
  await again.co.connect("a1");
  check("a restart does not make a drained replica eligible: it reconnects, fails the check and nothing serves", again.co.route.serving === null && again.co.events.some((e) => e.type === "return_refused"), again.co.events);

  // The canonical block is replaced, or the checkpoint moves on, while a node answers.
  const moved = [];
  for (const [name, next, diverge] of [["replaced", (cp) => ({ number: cp.number, hash: "0xother" }), null], ["advanced", (cp) => ({ number: cp.number + 1, hash: "0xnext" }), 1]]) {
    const { chain } = steady("ha-return-cp-" + name);
    let cp = { number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }, armed = false;
    const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
    const nodes = topology.nodes.map((n) => { const ep = createEndpoint(chain, { id: n.id, ...(n.id === "node-a" ? { divergeFrom: diverge } : {}) }); const ad = createSimulator205Adapter(iface, ep, { expected });
      return { id: n.id, site: n.site, adapter: { ...ad, getBlock: async (q) => { const r = await ad.getBlock(q); if (armed) { armed = false; cp = next(cp); } return r; } } }; });
    const co = createHaController({ nodes, instances: topology.instances, expected, checkpoint: () => cp, credentialState: () => "active", readValue: async () => ({ ok: false, error: { code: "unavailable" } }), clock: () => chain.clock.now() });
    for (const id of ["a1", "b1"]) await co.connect(id);
    await co.startDrain("a1", { reason: "disk" }); co.completeDrain("a1");
    armed = true; await co.tick();
    moved.push([name, co.store.dump().drains.a1.refused]);
  }
  check("a checkpoint that is replaced or moves on during the check never lets another block pass", moved.every(([, r]) => r === "parity_mismatch"), moved);

  const f = await drained("return-by-operator"), fb = await f.co.failback("a1");
  check("an operator's failback is evidence too: the replica is marked as returned", fb.ok && f.store.dump().drains.a1.state === "returned" && f.store.dump().drains.a1.hash === fb.evidence.hash, f.store.dump().drains);

  // It returned, serves, and is asked for as a spare after its node diverged.
  const v = await drained("return-serving"); await v.co.tick(); await v.co.failback("a1");
  v.fixtureNodes.get("node-a").ep.configure({ divergeFrom: 1 });
  const sp = await v.co.startDrain("b1", { reason: "x" });
  await v.co.tick();
  check("a serving replica that fails a later check is no spare, and the next tick moves the route off it", !sp.ok && v.co.route.serving === "b1", { sp, route: v.co.route });

  const two = await drained("return-parallel");
  await Promise.all([two.co.tick(), two.co.tick(), two.co.disconnect("b1")]);
  check("checks in parallel give one route and one return", two.co.route.serving === "a1" && two.co.events.filter((e) => e.type === "returned").length === 1, two.co.events);
}
{
  // A draining instance is never promoted again while the drain is in force.
  const { co } = baseLive("drain-exclude");
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  await co.startDrain("a1", { reason: "upgrade" });
  const after = co.route.serving;
  await co.disconnect(after);
  const third = co.route.serving;
  await co.disconnect(third);
  check("a draining instance is not promoted when the others go away", after !== "a1" && third !== "a1" && co.route.serving === null, { after, third, now: co.route.serving });
}
const src = fs.readFileSync(path.join(here, "../worker/lib/chain/ha-controller.js"), "utf8");
check("the controller uses no wall clock, randomness, network or test fixtures", !/Date\.now|new Date|Math\.random|setTimeout|fetch\(|from\s+["'][^"']*test\//.test(src), null);
{
  let msg = null;
  try { createHaController({ nodes: [], instances: [], expected: {}, checkpoint: () => ({ number: 0 }), credentialState: () => "active", readValue: async () => null, clock: () => 0, drainRequires: "rack" }); } catch (e) { msg = e.message; }
  check("an unknown drainRequires level is refused at construction (topology data is validated, not guessed)", /drainRequires/.test(msg || ""), msg);
}
check("no network request was attempted", fetched === 0, fetched);

// ---- state that changes while a node answers, leases and refused changes ----
{
  const up = async (o) => { const w = tinyHa(createHaController, o); await w.co.connect("i1"); await w.co.connect("i2"); return w; };
  const gated = () => { let open; const g = new Promise((r) => { open = r; }); return { open, read: async (_a, _k, b) => { await g; return { ok: true, value: 1, block: { number: b, hash: "a" + b } }; } }; };
  {
    const { co } = await up(), a = co.dispatch("k"), b = co.dispatch("k");
    const rs = await Promise.all([co.deliver(a.id), co.deliver(b.id)]);
    check("two concurrent deliveries of one read: one accepted, one duplicate", co.acceptCount.get("k@5") === 1 && rs.filter((r) => r.ok).length === 1 && rs.some((r) => r.reason === "duplicate"), rs);
  }
  for (const [name, act, reason] of [
    ["route moved", async (w) => { await w.co.disconnect("i1"); }, "fenced_epoch"],
    ["credential revoked elsewhere", async (w) => { w.revoked.add("c1"); }, "credential_revoked"],
    ["lease ended", async (w) => { w.set(31); }, "lease_expired"],
  ]) {
    const g = gated(), w = await up({ read: g.read }), d = w.co.dispatch("k"), p = w.co.deliver(d.id);
    await act(w); g.open();
    const r = await p;
    check(`${name} while the node answers: the reply is refused (${reason})`, !r.ok && r.reason === reason && w.co.observations.size === 0, r);
  }
  {
    const w = await up({ read: async (_a, _k, b) => ({ ok: true, value: 9, block: { number: b, hash: "zz" + b } }) }), d = w.co.dispatch("k");
    w.checkpoint.number = 6; w.checkpoint.hash = "a6";
    const r = await w.co.deliver(d.id);
    check("a reply from another fork is refused after the checkpoint has moved on", !r.ok && r.reason === "checkpoint_hash_mismatch", r);
  }
  {
    const { co } = await up(), e0 = co.route.epoch, old = co.dispatch("k");
    await co.connect("i1");
    const late = await co.deliver(old.id), r = await co.read("k");
    check("the serving instance reconnects: new epoch, the old session's reply is fenced, reads go on", co.route.serving === "i1" && co.route.epoch > e0 && !late.ok && r.ok, { late, r });
  }
  {
    const w = await up(); w.set(30);
    const at = await w.co.read("k"); w.set(31);
    const past = await w.co.read("k2");
    check("lease: reads are served up to its last second and not after, before any tick", at.ok && !past.ok, { at: at.ok, past });
    w.co.heartbeat("i1");
    check("lease: a heartbeat after it ended does not revive it", !(await w.co.read("k3")).ok);
    await w.co.tick(); await w.co.connect("i2");
    check("lease: a new session serves again", (await w.co.read("k4")).ok && w.co.route.serving === "i2", w.co.route);
  }
  {
    const w = await up(); w.set(20); w.co.heartbeat("i1"); w.set(40);
    await w.co.disconnect("i1");
    check("lease: an instance whose lease ended is not promoted", w.co.route.serving === null, w.co.route);
  }
  {
    // The candidate is revoked while its node is being asked how fresh it is.
    let w; const slow = { ...tinyAdapter({ c: HASHED(20), f: 19 }, "n2") }, head = slow.getHead;
    slow.getHead = async (q) => { if (w?.arm) w.revoked.add("c2"); return head(q); };
    w = await up({ adapters: { n2: slow } }); w.arm = true;
    await w.co.disconnect("i1");
    check("promotion: a candidate revoked during its freshness check is not promoted", w.co.route.serving === null && w.co.events.some((e) => e.type === "standby_lost"), w.co.route);
  }
  {
    // i1 is lost. The only standby, i2, is behind and slow to say so; meanwhile i1 comes back.
    let release, hold = false;
    const slow = tinyAdapter({ c: HASHED(20), f: 0 }, "n2"), head = slow.getHead;
    slow.getHead = async (q) => { if (hold) await new Promise((r) => { release = r; }); return head(q); };
    const w = await up({ adapters: { n2: slow } });
    hold = true;
    const losing = w.co.disconnect("i1");
    await Promise.resolve();
    const back = await w.co.connect("i1");
    const epoch = w.co.route.epoch;
    release(); await losing;
    check("promotion: a slow, stale standby does not remove the instance that took over meanwhile",
      back.ok && w.co.route.serving === "i1" && w.co.route.epoch === epoch && w.co.events.some((e) => e.type === "promotion_superseded") && (await w.co.read("k")).ok, w.co.route);
  }
  {
    const { co } = await up(); await co.restore(co.snapshot());
    const epoch = co.route.epoch, r = await co.failback("i1");
    check("failback is refused while routing is disabled, and the route is unchanged", !r.ok && r.reason === "routing_disabled" && co.route.serving === null && co.route.epoch === epoch, r);
  }
  {
    let w; const n1 = { ...tinyAdapter({ c: HASHED(20), f: 19 }, "n1") }, block = n1.getBlock;
    n1.getBlock = async (q) => { if (w?.arm) w.revoked.add("c1"); return block(q); };
    w = await up({ adapters: { n1 } }); await w.co.disconnect("i1"); await w.co.connect("i1"); w.arm = true;
    const r = await w.co.failback("i1");
    check("failback: an instance revoked during the evidence check does not get the route", !r.ok && r.reason === "changed_during_check" && w.co.route.serving === "i2", { r, route: w.co.route });
  }
  {
    const { co } = await up(), before = JSON.stringify(co.route);
    const e = await co.restore({ preferred: "i2", instances: [{ id: "gone", version: 3 }] }).then(() => null, (x) => String(x));
    check("restore naming an unknown instance is refused before anything changes", /unknown instances: gone/.test(e) && JSON.stringify(co.route) === before, { e, route: co.route });
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed (${scenarios.length} scenarios)`);
process.exit(failed ? 1 : 0);
