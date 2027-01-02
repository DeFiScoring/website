// Offline HA replay scenarios for external node connectors (#259, simulator slice).
//
// Drives every timeline in test/sim/scenarios/ha/*.json through a controller,
// by default the reference model in test/sim/ha-oracle.mjs, over the fixture
// chain (#206). A live coordinator (session 08) can be driven through the same
// timelines by exporting the verbs in DRIVER_VERBS; nothing here depends on
// the oracle's internals except `events`, `observations`, `acceptCount`,
// `route` and `revoked`, which any implementation must expose to be checked.
//
// After every scenario the global invariants are asserted:
//   * each accepted observation was accepted exactly once per (key, checkpoint);
//   * each names node, instance, session, epoch and the checkpoint hash, and
//     that hash is the canonical chain's hash at the checkpoint;
//   * no observation was accepted from an instance after its credential was revoked;
//   * every failback carries fresh same-checkpoint evidence;
//   * no wall clock and no network are used.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOracle } from "./sim/ha-oracle.mjs";
import { steady, HOLDERS } from "./sim/scenarios/node-acceptance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "sim/scenarios/ha");
const loadTopology = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
const topologies = Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith("topology")).map((f) => [f, loadTopology(f)]));
const scenarios = fs.readdirSync(dir).filter((f) => !f.startsWith("topology") && f.endsWith(".json")).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));

export const DRIVER_VERBS = Object.freeze([
  "connect", "heartbeat", "tick", "disconnect", "siteLoss", "siteRestored", "dispatch", "deliver", "read",
  "startDrain", "cancelDrain", "completeDrain", "failback", "revoke", "snapshot", "restore", "enableRouting",
  "hostLoss", "hostRestored",
]);

let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const subset = (want, got) => Object.entries(want).every(([k, v]) => (got ?? {})[k] === v);

// A live controller does not own the fixture nodes; tests pass them separately.
const nodeControl = new Map();

async function runScenario(sc, makeController = createOracle) {
  const { chain } = steady("ha-" + sc.name);
  const topology = topologies[sc.topology || "topology.json"];
  if (!topology) { check(`${sc.name}: topology ${sc.topology} exists`, false, Object.keys(topologies)); return null; }
  const nodes = topology.nodes.map((n) => ({ ...n }));
  const co = makeController({ chain, sites: topology.sites, nodes, instances: topology.instances, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, drainRequires: topology.drainRequires });
  const lostNodes = new Set(), lostSites = new Set();
  const refs = {};
  const revokedAt = new Map(); // ref -> index into accepted order
  const accepted = [];
  let ok = true;
  const fail = (i, step, detail) => { ok = false; check(`${sc.name} step ${i + 1} (${step.do || Object.keys(step)[0]})`, false, detail); };
  for (const [i, step] of sc.steps.entries()) {
    let r;
    switch (step.do) {
      case "connect": r = await co.connect(step.instance, step.version != null ? { version: step.version } : {}); break;
      case "heartbeat": for (const x of [].concat(step.instance)) co.heartbeat(x); break;
      case "tick": await co.tick(step.seconds); break;
      case "disconnect": await co.disconnect(step.instance); break;
      case "site_loss": await co.siteLoss(step.site); lostSites.add(step.site); break;
      case "site_restored": co.siteRestored(step.site); lostSites.delete(step.site); break;
      case "host_loss": await co.hostLoss(step.node); lostNodes.add(step.node); break;
      case "host_restored": co.hostRestored(step.node); lostNodes.delete(step.node); break;
      case "chain_advance": chain.advance(step.blocks); if (step.finalize) chain.finalize(chain.finalizedNumber + step.finalize); break;
      case "node": {
        // fixture control of the chain client, outside the controller under test
        const n = (co.fixtureNodes || nodeControl).get(step.node);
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
      case "revoke": await co.revoke(step.ref); revokedAt.set(step.ref, accepted.length); break;
      case "snapshot": refs[step.as] = co.snapshot(); break;
      case "restore": await co.restore(refs[step.ref]); break;
      case "enable_routing": await co.enableRouting(); break;
      case undefined: break;
      default: fail(i, step, "unknown verb " + step.do);
    }
    if (r && r.ok && (step.do === "read" || step.do === "deliver")) accepted.push(r);
    if (step.expect && !subset(step.expect, r)) fail(i, step, { expect: step.expect, got: r });
    if (step.expect_route && co.route.serving !== step.expect_route.serving) fail(i, step, { expect: step.expect_route, serving: co.route.serving });
    if (step.expect_spares) {
      const got = Object.fromEntries(((r && r.preview && r.preview.spares) || []).map((x) => [x.id, x.independence]));
      if (JSON.stringify(got) !== JSON.stringify(step.expect_spares)) fail(i, step, { expect_spares: step.expect_spares, got });
    }
    // Never serving from a machine or site that is currently lost.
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
  check(`${sc.name}: ${sc.title}`, ok, null);

  // ---- invariants
  const counts = [...co.acceptCount.values()];
  check(`${sc.name}: each observation accepted exactly once per (key, checkpoint)`, counts.every((n) => n === 1), counts);
  const obs = [...co.observations.values()];
  check(`${sc.name}: every observation records node, instance, session, epoch and the canonical checkpoint hash`,
    obs.every((o) => o.node && o.instance && o.session?.startsWith(o.instance + "/s") && Number.isInteger(o.epoch) && o.checkpoint_hash === chain.blockByNumber(o.checkpoint).hash), obs.find((o) => o.checkpoint_hash !== chain.blockByNumber(o.checkpoint).hash));
  const instByCred = new Map(topology.instances.map((x) => [x.cred, x.id]));
  const promos = co.events.filter((e) => e.type === "promoted" && e.from);
  check(`${sc.name}: every promotion away from an instance records its independence level`, promos.every((e) => ["process", "machine", "site"].includes(e.independence)), promos);
  const lateFromRevoked = [...revokedAt].flatMap(([ref, idx]) => accepted.slice(idx).filter((a) => a.instance === instByCred.get(ref)));
  check(`${sc.name}: nothing accepted from an instance after its credential was revoked`, lateFromRevoked.length === 0, lateFromRevoked);
  const fb = co.events.filter((e) => e.type === "failback");
  check(`${sc.name}: every failback carries same-checkpoint evidence`, fb.every((e) => e.evidence && e.evidence.hash === chain.blockByNumber(e.evidence.checkpoint).hash), fb);
  const epochs = co.events.filter((e) => ["promoted", "failback", "no_eligible_instance"].includes(e.type)).map((e) => e.epoch);
  check(`${sc.name}: each route change raises the fencing epoch`, epochs.every((x, k) => k === 0 || x > epochs[k - 1]), epochs);
  return co;
}

for (const sc of scenarios) await runScenario(sc);

// Determinism: the same scenario twice produces identical event logs.
{
  const a = await runScenario(scenarios[0]);
  const b = await runScenario(scenarios[0]);
  check("a scenario replayed twice gives an identical event log", JSON.stringify(a.events) === JSON.stringify(b.events), null);
}
const src = fs.readFileSync(path.join(here, "sim/ha-oracle.mjs"), "utf8");
check("the oracle uses no wall clock or randomness", !/Date\.now|new Date|Math\.random|setTimeout/.test(src), null);
check("scenario files carry no hostname, URL or credential value (references only)", scenarios.every((s) => !/https?:|\.com\b|\b\d{1,3}(\.\d{1,3}){3}\b|sk_live|secret/i.test(JSON.stringify(s))), null);
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed (${scenarios.length} scenarios)`);
process.exit(failed ? 1 : 0);
