// Bring-your-own-node acceptance suite on the fixture chain (#215).
//
// Seven outcomes, each reported as passed / failed / not-applicable-yet with
// the adapter kinds it actually exercised. Everything runs offline over the
// fixture chain (#206): a simulator adapter (in-process) and a fake read-only
// JSON-RPC adapter (HTTP to a loopback shim) stand in for primary and standby
// sources. Where code from other issues is present on this base, the suite
// calls it (#204 routability, #205 interface and kit, #146 freshness) and says
// so in the report; where it is absent, the dependent check is listed as not
// applicable yet and never counted as a pass.
//
// Ingestion runs twice. The reference checkpoint follower in test/sim/replay.mjs
// computes normalized features. The production #208 checkpointer
// (worker/lib/chain/checkpoint.js) follows #205 adapters of three kinds: the
// simulator, the #212 HTTPS adapter over a loopback shim, and the #213 outbound
// connector session with the reference connector. It decides the
// production-path checks of outcomes 1, 3 and 5 (test/sim/production-path.mjs).
// The #209 health recorder (outcomes 3, 4) and the #258 policy router
// (outcomes 3, 6) run on the same fixtures.
// Outcome 1 adds the score once a #112 model version exists.
//
// Seven mutation fixtures each break one property; the suite asserts that the
// matching outcome, and only that outcome, then fails.
//
// Readiness report: printed, and written as JSON to $NODE_READINESS_OUT when set.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonical } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulatorAdapter } from "./sim/adapter.mjs";
import { createRpcAdapter } from "./sim/rpc-adapter.mjs";
import { serve } from "./sim/rpc-shim.mjs";
import { createFollower } from "./sim/replay.mjs";
import { createVault, gate } from "./sim/credentials.mjs";
import { simulatorRegistry } from "./sim/registry-profile.mjs";
import * as scenarios from "./sim/scenarios/node-acceptance.mjs";
import { build205, fixturePolicy, attributedLogDataset, PRODUCTION_KINDS } from "./sim/production-path.mjs";
import { exportDataset, datasetTransport } from "./sim/export-dataset.mjs";
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { createCheckpointer, canonicalRows, lineage as cpLineage } from "../worker/lib/chain/checkpoint.js";
import crypto from "node:crypto";
import { createHealthRecorder, probeEndpoint, adminHealthView, freshness as healthFreshness } from "../worker/lib/chain/health.js";
import { createPolicyRouter } from "../worker/lib/chain/routing-policy.js";
import { addCredential, verifyCredential, activateCredential, revokeCredential, withCredential, CredentialError } from "../worker/lib/chain/credentials.js";
import { D1 } from "./d1.mjs";
import { buildV1World, T as WORLD_T } from "./lib/v1-world.mjs";
import { publishChainSupply } from "./lib/chain-supply-world.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const optional = async (rel) => (fs.existsSync(path.join(root, rel)) ? import(pathToFileURL(path.join(root, rel)).href) : null);
const registryLib = await optional("worker/lib/provider-registry.js");   // #204, PR #270
const iface = await optional("worker/lib/chain/interface.js");          // #205, PR #307
const freshnessLib = await optional("worker/lib/freshness.js");         // #146, PR #283
const { A, B, C } = scenarios.HOLDERS;

// ---- evidence provenance --------------------------------------------------------
// Each outcome records the fixture scenarios it ran on and the endpoints it read,
// so its result in the readiness report says where its evidence came from.
let current = null;
const scenario = (name, fn) => (...args) => {
  if (current) current.scenarios.add(name + (typeof args[0] === "string" ? ":" + args[0] : ""));
  return fn(...args);
};
const steady = scenario("steady", scenarios.steady);
const reorgAboveFinalized = scenario("reorgAboveFinalized", scenarios.reorgAboveFinalized);
const globalLag = scenario("globalLag", scenarios.globalLag);
const twoChains = scenario("twoChains", scenarios.twoChains);

// ---- outbound guard -----------------------------------------------------------
// Only loopback shims started by this suite may be contacted. Every other
// attempt is refused before any DNS lookup and recorded for outcome 7.
const realFetch = globalThis.fetch;
const netLog = { refused: [], loopback: 0 };
const liveShims = new Set();
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  if (u.hostname === "127.0.0.1" && liveShims.has(u.port)) { netLog.loopback++; return realFetch(input, init); }
  netLog.refused.push(u.protocol + "//" + u.hostname); // recorded, never reported in the readiness file
  throw new TypeError("network disabled in node-acceptance");
};

// ---- adapter factory ----------------------------------------------------------
// ctx.mutation selects one deliberate defect (see MUTATIONS below).
async function makeAdapter(ctx, kind, ep, expected) {
  // M2: the adapter trusts whatever identity the node reports (no verification)
  const exp = ctx.mutation === "M2" ? { ...ep.identity().value } : expected;
  ctx.kinds.add(kind);
  ctx.endpoints.push({ id: ep.id, kind, backing: "fixture-chain" });
  if (current) current.sources.set(kind + ":" + ep.id, { endpoint_id: ep.id, adapter_kind: kind, backing: "fixture-chain" });
  if (kind === "simulator") return createSimulatorAdapter(ep, { expected: exp });
  if (kind === "fake_rpc") {
    const srv = await serve(ep);
    liveShims.add(new URL(srv.url).port);
    ctx.servers.push(srv);
    // M3: the standby mislabels its answers as coming from another endpoint
    const endpointId = ctx.mutation === "M3" && ep.id === "standby" ? "primary" : ep.id;
    return createRpcAdapter({ url: srv.url, endpointId, expected: exp, clock: ep.chain.clock });
  }
  throw new Error("unknown adapter kind " + kind);
}
const expectedOf = (chain) => ({ networkId: chain.networkId, genesisHash: chain.genesisHash });

// Production path: a #205 adapter of one kind (test/sim/production-path.mjs).
// The same mutations apply: M2 trusts the node's own identity, and M3 makes the
// standby put another endpoint's id on its result envelopes.
async function make205(ctx, kind, ep, expected, { readClass } = {}) {
  const exp = ctx.mutation === "M2" ? { ...ep.identity().value } : expected;
  const endpointId = ctx.mutation === "M3" && ep.id === "standby" ? "primary" : ep.id;
  ctx.kinds.add(kind);
  ctx.endpoints.push({ id: ep.id, kind, backing: "fixture-chain" });
  if (current) { current.sources.set(kind + ":" + ep.id, { endpoint_id: ep.id, adapter_kind: kind, backing: "fixture-chain" }); current.kinds.add(kind); }
  const built = await build205({ kind, endpoint: ep, expected: exp, endpointId, readClass, register: (srv) => liveShims.add(new URL(srv.url).port) });
  ctx.closers.push(built.close);
  return built.adapter;
}
const checkpointer = (chain, sources, opts = {}) => {
  const ds = attributedLogDataset({ address: chain.token.address });
  const cp = createCheckpointer({ chainId: chain.seed, policy: fixturePolicy(chain.seed), sources, expected: expectedOf(chain), dataset: ds.dataset, ...opts });
  cp.reported = ds.reported;
  return cp;
};
const rounds = async (cp, n) => { let s; for (let i = 0; i < n; i++) s = await cp.round(); return s; };
// A routing revision held in memory, in the shape #258 stores (fixture ids; nothing is written).
const fixtureRevision = (id, chainId, allocations) => ({
  id, env: "test", chain_id: chainId, capability: "state_at_block", workload: "node-acceptance",
  content: { allocations: allocations.map(([endpoint_id, traffic_bps, standby_rank = null]) => ({ endpoint_id, endpoint_version: 1, traffic_bps, standby_rank })), budgets: {} },
  content_hash: "fixture:" + id,
});
const mergeRegistries = (...rs) => ({ chains: rs.flatMap((r) => r.chains), providers: rs[0].providers, endpoints: rs.flatMap((r) => r.endpoints), capabilities: rs.flatMap((r) => r.capabilities) });
const rowsDigest = (store) => crypto.createHash("sha256").update(canonicalRows(store).join("\n")).digest("hex");
const follow = (sources, chain, opts = {}) => createFollower({ sources, target: "finalized", tokenAddress: chain.token.address, ...opts });
// The public-facing answer for one asset on one chain: features, as-of block
// and status. Envelope attempt ids are excluded; they differ by design.
const respond = (f) => canonical({ status: f.state.status, features: f.features(), lineage: f.lineage().map(({ endpoint_id, from, to }) => ({ endpoint_id, from, to })) });

function firstDiff(a, b, p = "") {
  if (canonical(a) === canonical(b)) return null;
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const d = firstDiff(a[k], b[k], p ? p + "." + k : k);
      if (d) return d;
    }
  }
  return { field: p || "(root)", a: a === undefined ? "(absent)" : a, b: b === undefined ? "(absent)" : b };
}

// ---- outcomes -------------------------------------------------------------------
function outcome(id, title) {
  const o = { id, title, checks: [], na: [], kinds: new Set(), notes: [], scenarios: new Set(), sources: new Map() };
  o.check = (name, ok, detail) => o.checks.push({ name, ok: !!ok, detail });
  o.notApplicable = (name, why) => o.na.push({ name, why });
  return o;
}

const OUTCOMES = [
  ["1", "Identical features across adapters at the same finalized block", async (ctx, o) => {
    const { chain, finalized } = steady("parity");
    const pEp = createEndpoint(chain, { id: "primary" });
    // M1: the standby serves divergent state from block 3
    const sEp = createEndpoint(chain, { id: "standby", ...(ctx.mutation === "M1" ? { divergeFrom: 3 } : {}) });
    const p = await makeAdapter(ctx, "simulator", pEp, expectedOf(chain));
    const s = await makeAdapter(ctx, "fake_rpc", sEp, expectedOf(chain));
    o.kinds.add("simulator").add("fake_rpc");
    const fp = follow([p], chain), fs_ = follow([s], chain);
    await fp.step(); await fs_.step();
    const a = fp.features(), b = fs_.features();
    const d = firstDiff(a, b);
    o.check("two adapter kinds are registered (fewer fails the outcome)", o.kinds.size >= 2, [...o.kinds]);
    o.check(`normalized features are byte-identical at finalized block ${finalized}`, d === null && canonical(a) === canonical(b), d);
    o.check("both features name the same as-of block number and hash", a.as_of.number === finalized && canonical(a.as_of) === canonical(b.as_of), { a: a.as_of, b: b.as_of });
    // raw state reads at the same checkpoint, compared as strings
    const reads = [
      { kind: "call", to: chain.token.address, fn: "balanceOf", args: [C], at: { number: finalized } },
      { kind: "call", to: chain.token.address, fn: "totalSupply", args: [], at: { number: finalized } },
      { kind: "native_balance", address: C, at: { number: finalized } },
      { kind: "nonce", address: A, at: { number: finalized } },
    ];
    for (const r of reads) {
      const x = await p.stateRead(r), y = await s.stateRead(r);
      o.check(`state read ${r.fn || r.kind} agrees byte-for-byte (value, block hash, finality)`,
        x.ok && y.ok && x.value === y.value && x.block.hash === y.block.hash && x.finality === y.finality, firstDiff({ v: x.value, h: x.block?.hash }, { v: y.value, h: y.block?.hash }));
    }
    if (iface) {
      const { createSimulator205Adapter } = await import("./sim/adapter-205.mjs");
      const t = createSimulator205Adapter(iface, createEndpoint(chain, { id: "third" }), { expected: expectedOf(chain) });
      const bal = await t.getBalanceAt({ address: C, block: finalized });
      const x = await p.stateRead(reads[2]);
      o.kinds.add("simulator_205");
      o.check("a third kind (#205 interface) agrees on native balance and block hash", bal.ok && bal.value === x.value && bal.block.hash === x.block.hash, { bal, x });
    } else o.notApplicable("third adapter kind on the #205 interface", "worker/lib/chain/interface.js (PR #307) not on this base");
    // Production path: the #208 checkpointer follows each #205 adapter kind to the
    // finalized block; stored rows must be byte-identical across kinds.
    const prod = {};
    for (const kind of PRODUCTION_KINDS) {
      // M1 applies to the HTTPS standby here too
      const ep = createEndpoint(chain, { id: kind === "https_rpc" ? "standby" : kind, ...(ctx.mutation === "M1" && kind === "https_rpc" ? { divergeFrom: 3 } : {}) });
      const ad = await make205(ctx, kind, ep, expectedOf(chain));
      const cp = checkpointer(chain, [{ id: ep.id, adapter: ad }]);
      const st = await rounds(cp, 3);
      const bal = await ad.getBalanceAt({ address: C, block: finalized });
      const nonce = await ad.getNonceAt({ address: A, block: finalized });
      prod[kind] = { st, rows: canonicalRows(cp.store), bal, nonce };
    }
    const ref = prod.simulator_205;
    o.check(`checkpointer (#208): every kind reaches finalized block ${finalized} with the same hash`,
      PRODUCTION_KINDS.every((k) => prod[k].st.checkpoint?.number === finalized && prod[k].st.checkpoint.hash === ref.st.checkpoint.hash && prod[k].st.status === "waiting_for_finality"),
      Object.fromEntries(PRODUCTION_KINDS.map((k) => [k, prod[k].st])));
    for (const k of ["https_rpc", "connector"]) {
      const i = prod[k].rows.findIndex((r, j) => r !== ref.rows[j]);
      o.check(`checkpointer (#208): stored rows from ${k} are byte-identical to the simulator's`, ref.rows.length > 0 && prod[k].rows.length === ref.rows.length && i === -1,
        i === -1 ? { rows: [ref.rows.length, prod[k].rows.length] } : firstDiff(JSON.parse(ref.rows[i] || "null"), JSON.parse(prod[k].rows[i] || "null")));
      o.check(`checkpointer (#208) ${k}: balance and nonce at the finalized block agree with the simulator (value and block hash)`,
        prod[k].bal.ok && prod[k].nonce.ok && prod[k].bal.value === ref.bal.value && prod[k].bal.block.hash === ref.bal.block.hash && prod[k].nonce.value === ref.nonce.value,
        { ref: { b: ref.bal.value, n: ref.nonce.value }, got: { b: prod[k].bal.value ?? prod[k].bal.error, n: prod[k].nonce.value ?? prod[k].nonce.error } });
    }
    // The managed gateway: the production HTTPS adapter over JSON-RPC answered from this chain's exported data.
    {
      const data = JSON.parse(JSON.stringify(exportDataset(chain, { addresses: [A, B, C] })));
      const follow = async (dataset) => {
        const { adapter } = createHttpsRpcAdapter({ endpointId: "managed_gateway", expected: expectedOf(chain), transport: datasetTransport(dataset), clock: () => chain.clock.now() * 1000 });
        const cp = checkpointer(chain, [{ id: "managed_gateway", adapter }]);
        const st = await rounds(cp, 3);
        return { st, rows: canonicalRows(cp.store), bal: await adapter.getBalanceAt({ address: C, block: finalized }), nonce: await adapter.getNonceAt({ address: A, block: finalized }) };
      };
      const m = await follow(data);
      o.kinds.add("managed_gateway");
      o.check("managed gateway on exported data: same finalized block, byte-identical stored rows, balance and nonce",
        m.st.checkpoint?.number === finalized && m.st.checkpoint.hash === ref.st.checkpoint.hash && ref.rows.length > 0 && JSON.stringify(m.rows) === JSON.stringify(ref.rows)
        && m.bal.ok && m.bal.value === ref.bal.value && m.bal.block.hash === ref.bal.block.hash && m.nonce.ok && m.nonce.value === ref.nonce.value,
        { st: m.st, rows: [ref.rows.length, m.rows.length] });
      data.logs[0].amount = String(BigInt(data.logs[0].amount) + 1n);
      const altered = await follow(data);
      o.check("managed gateway on exported data: one changed log amount changes the stored rows", JSON.stringify(altered.rows) !== JSON.stringify(ref.rows), altered.rows.length);
    }
    o.notApplicable("score, model version and as-of comparison", "no registered model version yet (#112)");
  }],

  ["2", "Wrong chain or genesis refused at verification, handshake and first use", async (ctx, o) => {
    const { chain } = steady("genesis");
    const exp = expectedOf(chain);
    const wrongSim = createEndpoint(chain, { id: "wrong-sim", wrongNetwork: true });
    const wrongRpc = createEndpoint(chain, { id: "wrong-rpc", wrongNetwork: true });
    const good = createEndpoint(chain, { id: "good" });
    // verification: the registry row built from what each endpoint reports
    const reg = simulatorRegistry({ chain, endpoints: [good, wrongSim] });
    const row = (id) => ({ chain: reg.chains[0], provider: reg.providers[0], endpoint: reg.endpoints.find((e) => e.id === id), capabilities: reg.capabilities.filter((c) => c.endpoint_id === id) });
    if (registryLib) {
      const r = registryLib.routability(row("wrong-sim"), ["latest_block"], {}, { profile: "test" });
      const g = registryLib.routability(row("good"), ["latest_block"], {}, { profile: "test" });
      o.check("verification (#204 routability): wrong genesis is refused, the good endpoint is not", !r.ok && r.reasons.includes("wrong_genesis") && g.ok, { r, g });
      o.notes.push("verification ran #204 routability()");
    } else {
      const w = reg.endpoints.find((e) => e.id === "wrong-sim");
      o.check("verification (fixture rule): observed genesis differs from the chain's expectation", w.observed_genesis_hash !== reg.chains[0].expected_genesis_hash, w);
      o.notApplicable("verification through #204 routability()", "worker/lib/provider-registry.js (PR #270) not on this base");
    }
    const sim = await makeAdapter(ctx, "simulator", wrongSim, exp);
    const rpc = await makeAdapter(ctx, "fake_rpc", wrongRpc, exp);
    o.kinds.add("simulator").add("fake_rpc");
    for (const [kind, ad] of [["simulator", sim], ["fake_rpc", rpc]]) {
      const h = await ad.identifyNetwork();
      o.check(`${kind}: handshake refuses the wrong network`, !h.ok && h.error === "wrong_network", h);
      const u = await ad.stateRead({ kind: "native_balance", address: C, at: { tag: "finalized" } });
      o.check(`${kind}: first use refuses the wrong network, with no value`, !u.ok && u.error === "wrong_network" && !("value" in u), u);
    }
    const okAd = await makeAdapter(ctx, "simulator", good, exp);
    const f = follow([sim, rpc, okAd], chain);
    await f.step();
    const fromWrong = [...f.state.observations.values()].filter((x) => x.endpoint_id !== "good").length;
    o.check("zero observations are stored from either wrong-network endpoint", fromWrong === 0 && f.state.observations.size > 0, { fromWrong, refused: [...f.state.refused] });
    o.check("both wrong-network endpoints are recorded as refused (wrong_network)", f.state.refused.get("wrong-sim") === "wrong_network" && f.state.refused.get("wrong-rpc") === "wrong_network", [...f.state.refused]);
  }],

  ["3", "Source lineage preserved through a disconnect, failover and failback", async (ctx, o) => {
    const clean = steady("lineage"), run = steady("lineage");
    for (const s of [clean, run]) { s.chain.advance(6); s.chain.finalize(16); }
    const mk = async (s) => {
      const p = createEndpoint(s.chain, { id: "primary" }), sb = createEndpoint(s.chain, { id: "standby" });
      return { p, sb, ap: await makeAdapter(ctx, "simulator", p, expectedOf(s.chain)), as: await makeAdapter(ctx, "fake_rpc", sb, expectedOf(s.chain)) };
    };
    const c = await mk(clean), r = await mk(run);
    o.kinds.add("simulator").add("fake_rpc");
    const fc = follow([c.ap, c.as], clean.chain), fr = follow([r.ap, r.as], run.chain);
    await fc.step();
    await fr.step({ maxBlocks: 5 });     // primary serves 1..5
    r.p.disconnect();                    // disconnect at D = 6
    await fr.step({ maxBlocks: 6 });     // standby serves 6..11
    r.p.reconnect();
    await fr.step();                     // primary re-verified at the checkpoint, serves 12..16
    const lin = fr.lineage();
    const gapless = lin.length > 0 && lin[0].from === 1 && lin.every((x, i) => i === 0 || x.from === lin[i - 1].to + 1) && lin[lin.length - 1].to === 16;
    o.check("block ranges: no gap and no overlap from 1 to the finalized block", gapless, lin);
    o.check("the standby range is attributed to the standby, the rest to the primary", lin.map((x) => `${x.endpoint_id}:${x.from}-${x.to}`).join() === "primary:1-5,standby:6-11,primary:12-16", lin);
    const obs = [...fr.state.observations.values()];
    o.check("every stored observation names its endpoint; standby observations also name the transport session",
      obs.length > 0 && obs.every((x) => x.endpoint_id && x.attempt_id) && obs.filter((x) => x.endpoint_id === "standby").every((x) => x.session_id?.startsWith("standby/s")), obs.find((x) => !x.endpoint_id));
    o.check("failover and failback are both recorded", fr.state.events.some((e) => e.type === "failover" && e.to === "standby") && fr.state.events.some((e) => e.type === "failback" && e.to === "primary"), fr.state.events.map((e) => e.type));
    const d = firstDiff(fr.features(), fc.features());
    o.check("final features equal an uninterrupted run, byte for byte", d === null, d);

    // Production path: the #208 checkpointer over a simulator primary and the
    // #212 HTTPS standby, with the same disconnect, failover and failback.
    // The #209 health recorder probes both sources every round and feeds the
    // checkpointer and the #258 policy router.
    const pp = createEndpoint(run.chain, { id: "primary" }), ps = createEndpoint(run.chain, { id: "standby" });
    const exp3 = expectedOf(run.chain);
    const adP = await make205(ctx, "simulator_205", pp, exp3);
    const adS = await make205(ctx, "https_rpc", ps, exp3, { readClass: "interactive" });
    const nowMs3 = () => run.chain.clock.now() * 1000;
    const rec = createHealthRecorder({ clock: nowMs3, probeIntervalMs: 60_000 });
    const state3 = (id) => rec.evaluate(id, {}, nowMs3()).state;
    const cp = checkpointer(run.chain, [{ id: "primary", adapter: adP }, { id: "standby", adapter: adS }],
      { batch: 5, healthyRounds: 2, health: () => ({ primary: state3("primary"), standby: state3("standby") }) });
    const probe = async () => { for (const a of [adP, adS]) await probeEndpoint(rec, a, { chainId: run.chain.seed, expected: exp3, at: nowMs3() }); };
    const step3 = async (n) => { for (let i = 0; i < n; i++) { await probe(); await cp.round(); } };
    const reg3 = simulatorRegistry({ chainId: run.chain.seed, chain: run.chain, endpoints: [pp, ps] });
    const router3 = createPolicyRouter({ registry: reg3, adapters: { primary: adP, standby: adS }, profile: "test",
      revision: fixtureRevision("rev-lineage", run.chain.seed, [["primary", 10000], ["standby", 0, 1]]),
      revocation: { asOf: nowMs3() }, now: nowMs3, isHealthy: (id) => state3(id) !== "unhealthy" });
    const read3 = () => router3.read("getBalanceAt", { address: C, block: 5 }, { routingKey: "acceptance" });
    await step3(1);                      // primary serves 1..5
    const before3 = await read3();
    pp.disconnect();
    await step3(1);                      // the probe marks the primary unhealthy; the checkpointer fails over on health and the standby serves 6..10
    rec.fromCheckpoint(run.chain.seed, cp.status(), cp.store.events, nowMs3());
    const during3 = await read3();
    const view3 = Object.fromEntries(adminHealthView(rec, [{ id: "primary" }, { id: "standby" }], () => ({}), nowMs3()).map((v) => [v.endpoint_id, v]));
    pp.reconnect();
    await step3(4);                      // standby serves 11..15 while the primary passes two healthy rounds; failback; primary serves 16
    const after3 = await read3();
    o.check("health (#209): while disconnected the primary is unhealthy (failed probe) and marked failed_over_from; the standby is failed_over_to",
      view3.primary.health === "unhealthy" && view3.primary.reasons.some((r) => r.startsWith("probe_failed")) && view3.primary.metrics.fallback.state === "failed_over_from" &&
      view3.standby.metrics.fallback.state === "failed_over_to", { primary: [view3.primary.health, view3.primary.reasons, view3.primary.metrics?.fallback], standby: view3.standby.metrics?.fallback });
    const fo = cp.store.events.find((e) => e.type === "failover");
    o.check("checkpointer (#208): the failover was decided by the #209 health signal (reason unhealthy)", fo && fo.reason === "unhealthy" && fo.to === "standby", fo);
    o.check("health (#209): after reconnect the primary is healthy again", state3("primary") === "healthy", state3("primary"));
    o.check("routing (#258): the policy router serves the primary, skips it while health says unhealthy, and returns to it",
      before3.ok && before3.routing.servedEndpointId === "primary" &&
      during3.ok && during3.routing.servedEndpointId === "standby" && during3.routing.servedAs === "standby" && !during3.routing.attempts.some((a) => a.endpointId === "primary") &&
      after3.ok && after3.routing.servedEndpointId === "primary",
      { before: before3.routing, during: during3.routing, after: after3.routing });
    o.check("routing (#258): the endpoint the router names is the endpoint on the result envelope, and the value is unchanged across sources",
      [before3, during3, after3].every((r) => r.ok && r.endpointId === r.routing.servedEndpointId) && before3.value === during3.value && during3.value === after3.value && before3.block.hash === during3.block.hash,
      [before3, during3, after3].map((r) => ({ envelope: r.endpointId, routed: r.routing?.servedEndpointId, v: r.value })));
    const cl = cpLineage(cp.store);
    o.check("checkpointer (#208): lineage has no gap, no overlap and no unattributed observation up to the finalized block",
      cl.gaps.length === 0 && cl.overlaps.length === 0 && cl.unattributed === 0 && cp.store.checkpoint.number === 16, cl);
    o.check("checkpointer (#208): the ranges name the primary, then the standby, then the primary",
      cl.ranges.map((x) => x.endpoint_id).join() === "primary,standby,primary", cl.ranges);
    const ev = cp.store.events.map((e) => e.type + ":" + (e.to || ""));
    o.check("checkpointer (#208): one failover to the standby and one failback to the primary are recorded",
      ev.filter((e) => e === "failover:standby").length === 1 && ev.filter((e) => e === "failback:primary").length === 1, ev);
    const misattributed = [...cp.store.blocks.values()].filter((b) => b.number > 0 && cp.reported.get(b.number + ":" + b.hash) !== b.endpoint_id).map((b) => b.number);
    o.check("checkpointer (#208): every stored block names the endpoint whose result envelope supplied it", misattributed.length === 0, { misattributed });
    const cc = checkpointer(clean.chain, [{ id: "primary", adapter: await make205(ctx, "simulator_205", createEndpoint(clean.chain, { id: "clean" }), expectedOf(clean.chain)) }]);
    await rounds(cc, 3);
    o.check("checkpointer (#208): stored rows equal an uninterrupted run, byte for byte", rowsDigest(cp.store) === rowsDigest(cc.store) && cc.store.checkpoint.number === 16,
      { run: canonicalRows(cp.store).length, clean: canonicalRows(cc.store).length });
  }],

  ["4", "Users informed when stale; no value fabricated or zeroed", async (ctx, o) => {
    const { chain } = globalLag("stale");
    const head = chain.head.number;
    chain.finalize(head); // everything up to the stall point is final; the lag starts after it
    const eps = ["p", "s"].map((id) => createEndpoint(chain, { id, stalledAt: head }));
    const sources = [await makeAdapter(ctx, "simulator", eps[0], expectedOf(chain)), await makeAdapter(ctx, "fake_rpc", eps[1], expectedOf(chain))];
    o.kinds.add("simulator").add("fake_rpc");
    const f = follow(sources, chain);
    await f.step();
    const before = f.features();
    const blockMs = (n) => chain.blockByNumber(n).timestamp * 1000;
    const nowMs = () => chain.clock.now() * 1000;
    // the platform evaluator when present (#146), otherwise none: no local imitation
    const evaluate = (asOfMs) => {
      // M4: the evaluator is given the observation time instead of the block time
      const asOf = ctx.mutation === "M4" ? nowMs() : asOfMs;
      return freshnessLib.freshness("supply_observation", asOf, nowMs());
    };
    if (!freshnessLib) {
      o.notApplicable("freshness evaluation of chain-derived data", "worker/lib/freshness.js (PR #283) not on this base; no chain dataset budget registered yet (#209)");
    }
    // all endpoints lag: the chain advances 72 hourly blocks, the sources stay put
    chain.advance(72); chain.finalize(head + 60);
    await f.step();
    const lagged = f.features();
    o.check("while every source lags, the follower holds its last verified checkpoint (no fabricated progress)", lagged.as_of.number === before.as_of.number && f.state.checkpoint.number === head, lagged.as_of);
    o.check("the held value is unchanged, not zeroed or emptied", canonical(lagged) === canonical(before) && Object.keys(lagged.balances).length > 0 && lagged.supply !== "0", lagged);
    // #209 freshness envelope over the follower's as-of block. Fixture budget: the
    // #146 supply_observation stale-after of two days (not an approved chain budget).
    const BUDGET_S = 2 * 86_400;
    const envelope = (asOfNumber) => {
      const blockTime = ctx.mutation === "M4" ? chain.clock.now() : chain.blockByNumber(asOfNumber).timestamp; // M4: observation time
      return healthFreshness({ block: { number: asOfNumber }, blockTime, now: nowMs(), budgetSeconds: BUDGET_S, servedBy: "s", preferred: "p" });
    };
    const envLag = envelope(lagged.as_of.number);
    o.check("health (#209): the freshness envelope says stale, with the as-of block number and its block time",
      envLag.status === "stale" && envLag.block_number === lagged.as_of.number && envLag.block_time === new Date(blockMs(lagged.as_of.number)).toISOString(), envLag);
    o.check("health (#209): a fallback note is shown when a backup source served, and no budget means unavailable, never current",
      /backup data source/.test(envLag.fallback_note || "") && healthFreshness({ block: { number: 1 }, blockTime: 1, now: nowMs(), budgetSeconds: null }).status === "unavailable", envLag);
    if (freshnessLib) {
      const st = evaluate(blockMs(lagged.as_of.number));
      o.check("freshness (#146) reports stale, with the block time as as-of", st.status === "stale" && st.as_of === new Date(blockMs(lagged.as_of.number)).toISOString() && st.usable === true, st);
      o.notes.push("staleness evaluated with #146 freshness() on dataset supply_observation (provisional budget)");
    }
    // lag clears
    for (const e of eps) e.stallAt(null);
    await f.step();
    const cleared = f.features();
    o.check("when lag clears, the follower catches up to the new finalized block", cleared.as_of.number === head + 60, cleared.as_of);
    const envClear = envelope(cleared.as_of.number);
    o.check("health (#209): once caught up the envelope says current", envClear.status === "current" && envClear.block_number === head + 60, envClear);
    if (freshnessLib) {
      const st = evaluate(blockMs(cleared.as_of.number));
      o.check("freshness (#146) clears the stale marker once caught up", st.status === null && st.freshness === "fresh", st);
    }

    // The same lag in the public answer: what the follower held is stored as the
    // asset's supply, published in a ranking, and read back through /api/v1. The
    // fixture chain's clock is moved by a fixed amount onto the registry's dates,
    // and its few base units are read with 2 decimals, so that the value is not 0.
    const w = await buildV1World(), shift = WORLD_T + 10 * 86_400_000 - blockMs(head);
    const publish = (view) => publishChainSupply(w.db, { id: w.ranked, supply: view.supply, decimals: 2, chain: "eip155:1",
      block: { number: view.as_of.number, hash: view.as_of.hash, time: shift + (ctx.mutation === "M4" ? nowMs() : blockMs(view.as_of.number)) } });  // M4: observation time
    const answer = async (path, at) => (await handleV1(new Request("https://defiscoring.test" + path), { HEALTH_DB: w.db }, { now: () => at })).json();
    const url = `/api/v1/assets/${w.ranked}/capitalization`, rowOf = (r) => r.data.find((x) => x.subject.subject_id === w.ranked);
    const supplyOf = (r) => r.data.divergent_definitions?.entries.find((e) => e.attribution === "chain_derived")?.amount_base;
    // The page's own data source, run as the browser runs it.
    const page = async (at) => {
      const fetch = async (u) => handleV1(new Request(new URL(String(u), "https://defiscoring.test")), { HEALTH_DB: w.db }, { now: () => at });
      const sb = { window: { DEFI_RESEARCH_LIVE: true, fetch }, fetch, document: {}, URLSearchParams, URL, setTimeout, clearTimeout, AbortController, Headers };
      sb.globalThis = sb.window;
      vm.createContext(sb);
      for (const file of ["api-client.js", "research-live.js", "research-source.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", file), "utf8"), sb);
      return (await sb.window.DefiResearchSource.asset(w.ranked)).snapshot;
    };
    await publish(lagged);
    const fresh = await answer(url, shift + blockMs(head) + 3_600_001), at = shift + blockMs(head) + 72 * 3_600_000, late = await answer(url, at), list = await answer("/api/v1/rankings/fungible", at);
    const mark = late.data.supply_freshness;
    o.check("public API (#209): while every source lags, the asset's answer says stale with the block and its time", late.status === "stale" && mark?.status === "stale" && mark.block.startsWith(`${head}/`) && mark.block_time === new Date(shift + blockMs(head)).toISOString(), { status: late.status, mark });
    o.check("public API: the ranking row says the same", JSON.stringify(rowOf(list)?.supply_freshness) === JSON.stringify(mark), rowOf(list));
    const { value } = late.data.circulating_market_cap;
    o.check("public API: the value and the supply behind it are the ones published, not zeroed, dropped or made up",
      value !== null && Number(value) > 0 && value === fresh.data.circulating_market_cap.value && supplyOf(late) === lagged.supply && supplyOf(fresh) === lagged.supply, { value, was: fresh.data.circulating_market_cap, supply: supplyOf(late) });
    const shown = await page(at);
    o.check("page data: the asset page is given the stale state, the block and its time, and keeps the value", shown.cap_status === "stale" && shown.cap_stale?.block === String(head) && shown.cap_stale.block_time === mark?.block_time && Number(shown.cap_usd) === Number(value), shown);
    await publish(cleared);
    const now2 = shift + blockMs(head + 60) + 2 * 3_600_000, caught = await answer(url, now2), again = await page(now2);
    o.check("public API and page data: once the sources catch up, the marker is gone", caught.status === "populated" && caught.data.supply_freshness?.status === "current" && again.cap_status === "observed" && !again.cap_stale, { f: caught.data.supply_freshness, again: again.cap_status });
    o.notes.push("the rendered page, at 1280 px and 390 px, is checked by test/research-live-a11y.cjs in the browser job, not here");
  }],

  ["5", "Reorganization replayed exactly once; published snapshot unchanged", async (ctx, o) => {
    for (const kind of ["simulator", "fake_rpc"]) {
      const { chain, finalized } = steady("reorg-" + kind);
      const ad = await makeAdapter(ctx, kind, createEndpoint(chain, { id: kind + "-src" }), expectedOf(chain));
      const pub = await makeAdapter(ctx, kind, createEndpoint(chain, { id: kind + "-pub" }), expectedOf(chain));
      o.kinds.add(kind);
      const mutation = ctx.mutation === "M5" ? "reapply" : null;
      const live = createFollower({ sources: [ad], target: "latest", tokenAddress: chain.token.address, mutation });
      const published = follow([pub], chain, { mutation });
      await live.step(); await published.step();
      const snap = published.snapshotHash();
      const replacedFrom = chain.head.number - 2; // reorgAboveFinalized replaces the last three blocks
      const keysAbove = [...live.state.observations.values()].filter((x) => x.number >= replacedFrom).map((x) => x.key);
      reorgAboveFinalized(chain);
      await live.step(); await published.step();
      o.check(`${kind}: observations on the replaced blocks (above finalized) are marked orphaned`, keysAbove.length > 0 && keysAbove.every((k) => live.state.observations.get(k).status === "orphaned"), keysAbove);
      const rep1 = [...live.state.applyCount.values()];
      o.check(`${kind}: apply counter is exactly one per key after the reorg`, rep1.length > 0 && rep1.every((n) => n === 1), rep1);
      const rep = await live.replayFrom(finalized);
      o.check(`${kind}: a second replay is a no-op (apply counter still one per key)`, !rep.changed && [...live.state.applyCount.values()].every((n) => n === 1), rep);
      o.check(`${kind}: the published (finalized) snapshot hash is unchanged`, published.snapshotHash() === snap, { before: snap, after: published.snapshotHash() });
      o.check(`${kind}: live features equal the reorganized chain's own state`, live.features().balances[A] === chain.tokenCall("balanceOf", [A], chain.head.number), live.features().balances[A]);
    }

    // Production path: the #208 checkpointer, interactive (follows the head) and
    // published (finalized only), for each #205 adapter kind.
    for (const kind of PRODUCTION_KINDS) {
      const { chain } = steady("reorg-" + kind);
      const L = checkpointer(chain, [{ id: kind + "-src", adapter: await make205(ctx, kind, createEndpoint(chain, { id: kind + "-src" }), expectedOf(chain), { readClass: "interactive" }) }], { readClass: "interactive" });
      const P = checkpointer(chain, [{ id: kind + "-pub", adapter: await make205(ctx, kind, createEndpoint(chain, { id: kind + "-pub" }), expectedOf(chain)) }]);
      await rounds(L, 3); await rounds(P, 3);
      const snap = rowsDigest(P.store);
      const replacedFrom = chain.head.number - 2;
      const before = [...L.store.observations.values()].filter((x) => x.number >= replacedFrom).map((x) => x.number + ":" + x.blockHash);
      reorgAboveFinalized(chain);
      await rounds(L, 3); await rounds(P, 3);
      const orphaned = new Set(L.store.orphaned.map((x) => x.number + ":" + x.blockHash));
      const reorgs = L.store.events.filter((e) => e.type === "reorg");
      o.check(`checkpointer (#208) ${kind}: one rewind of depth 3, every replaced observation orphaned, checkpoint on the new head`,
        reorgs.length === 1 && reorgs[0].depth === 3 && before.length > 0 && before.every((k) => orphaned.has(k)) && L.store.checkpoint.hash === chain.head.hash && L.status().status !== "halted",
        { reorgs, before, orphaned: [...orphaned], status: L.status() });
      o.check(`checkpointer (#208) ${kind}: every live observation sits on the reorganized chain`,
        [...L.store.observations.values()].every((x) => x.blockHash === chain.blockByNumber(x.number).hash), null);
      // M5: the replay cannot see the live rows, which are what makes it exactly once
      if (ctx.mutation === "M5") L.store.observations.clear();
      const applyBefore = L.store.applyCount;
      const re = await L.reapply(1);
      o.check(`checkpointer (#208) ${kind}: replaying from block 1 applies nothing (apply counter unchanged)`, re === 0 && L.store.applyCount === applyBefore, { reapplied: re, applyBefore, after: L.store.applyCount });
      o.check(`checkpointer (#208) ${kind}: the published rows' hash is unchanged by the reorg`, rowsDigest(P.store) === snap && P.status().status !== "halted", { before: snap, after: rowsDigest(P.store) });
    }
  }],

  ["6", "Revoking one connector credential leaves unrelated chains unaffected", async (ctx, o) => {
    const { x, y } = twoChains();
    const refs = ["cred:X_PRIMARY", "cred:X_STANDBY", "cred:X_ONLY", "cred:Y_PRIMARY"];
    const vault = createVault(refs);
    const g = async (id, chain, ref) => gate(await makeAdapter(ctx, "simulator", createEndpoint(chain, { id }), expectedOf(chain)), ref, vault);
    o.kinds.add("simulator");
    const xp = await g("x-primary", x.chain, "cred:X_PRIMARY"), xs = await g("x-standby", x.chain, "cred:X_STANDBY");
    const xo = await g("x-only", x.chain, "cred:X_ONLY");
    const yp = await g("y-primary", y.chain, "cred:Y_PRIMARY");
    const fx = follow([xp.adapter, xs.adapter], x.chain);          // configured with a fallback
    const fxo = follow([xo.adapter], x.chain);                     // configured without one
    const fy = follow([yp.adapter], y.chain);
    await fx.step({ maxBlocks: 4 }); await fxo.step({ maxBlocks: 4 }); await fy.step();
    const yBefore = respond(fy);
    const contactedBefore = xp.contacted.count;
    // revoke exactly one reference (M6: a scoping bug revokes every reference)
    if (ctx.mutation === "M6") for (const r of refs) vault.revoke(r, { at: 1 });
    else { vault.revoke("cred:X_PRIMARY", { at: 1 }); vault.revoke("cred:X_ONLY", { at: 1 }); }
    await fx.step(); await fxo.step(); await fy.step();
    o.check("the revoked endpoint is not contacted again (stops immediately)", xp.contacted.count === contactedBefore, { before: contactedBefore, after: xp.contacted.count });
    o.check("chain X configured with a fallback continues on the standby", fx.state.serving === "x-standby" && fx.state.checkpoint.number === x.finalized, { serving: fx.state.serving, cp: fx.state.checkpoint });
    o.check("chain X configured without a fallback becomes unavailable and keeps its last checkpoint", fxo.state.status === "no_eligible_source" && fxo.state.checkpoint.number === 4, { status: fxo.state.status, cp: fxo.state.checkpoint });
    o.check("chain Y's response is byte-identical before and after the revocation", respond(fy) === yBefore, firstDiff(JSON.parse(yBefore), JSON.parse(respond(fy))));
    o.check("chain Y's credential is still active", vault.status("cred:Y_PRIMARY") === "active", vault.status("cred:Y_PRIMARY"));

    // Production path (#258 routing, #204 registry): until #210's credentials.js is
    // on main, a revoked credential is represented by the quarantine that the #214
    // guard applies to its endpoint. Fresh fixture chains, #205 simulator adapters.
    const { x: x6, y: y6 } = twoChains();
    const eX = ["x-primary", "x-standby", "x-only"].map((id) => createEndpoint(x6.chain, { id }));
    const eY = [createEndpoint(y6.chain, { id: "y-primary" })];
    const ad6 = {};
    for (const e of [...eX, ...eY]) ad6[e.id] = await make205(ctx, "simulator_205", e, expectedOf(e.chain));
    const calls6 = new Map();
    const counted = Object.fromEntries(Object.entries(ad6).map(([id, a]) => [id, Object.fromEntries(Object.entries(a).map(([k, v]) =>
      [k, typeof v === "function" ? (...args) => { calls6.set(id, (calls6.get(id) || 0) + 1); return v(...args); } : v]))]));
    let registry6 = mergeRegistries(simulatorRegistry({ chainId: "chain-x", chain: x6.chain, endpoints: eX }), simulatorRegistry({ chainId: "chain-y", chain: y6.chain, endpoints: eY }));
    const revs = {
      x: fixtureRevision("rev-x", "chain-x", [["x-primary", 10000], ["x-standby", 0, 1]]),
      xo: fixtureRevision("rev-x-only", "chain-x", [["x-only", 10000]]),
      y: fixtureRevision("rev-y", "chain-y", [["y-primary", 10000]]),
    };
    let asOf = x6.chain.clock.now() * 1000;
    const read6 = (rev, block, extra = {}) => createPolicyRouter({ registry: registry6, adapters: counted, revision: revs[rev], profile: "test",
      revocation: { asOf }, now: () => x6.chain.clock.now() * 1000, ...extra }).read("getBalanceAt", { address: C, block }, { routingKey: "acceptance" });
    const view = (r) => canonical({ ok: r.ok, value: r.value ?? null, block: r.block ?? null, finality: r.finality ?? null, served: r.routing.servedEndpointId, status: r.routing.effectiveStatus });
    const yBefore6 = view(await read6("y", y6.finalized));
    const xBefore6 = await read6("x", x6.finalized);
    // revoke: quarantine exactly the revoked endpoints (M6: every endpoint)
    const revoked = ctx.mutation === "M6" ? registry6.endpoints.map((e) => e.id) : ["x-primary", "x-only"];
    registry6 = { ...registry6, endpoints: registry6.endpoints.map((e) => (revoked.includes(e.id) ? { ...e, enrollment_state: "quarantined", version: e.version + 1 } : e)) };
    asOf = x6.chain.clock.now() * 1000;
    const callsBefore = calls6.get("x-primary") || 0;
    const xAfter6 = await read6("x", x6.finalized);
    const xoAfter6 = await read6("xo", x6.finalized);
    const yAfter6 = view(await read6("y", y6.finalized));
    o.check("routing (#258): chain X with a fallback is served by its standby, and the revoked endpoint is excluded and not contacted",
      xBefore6.ok && xBefore6.routing.servedEndpointId === "x-primary" && xAfter6.ok && xAfter6.routing.servedEndpointId === "x-standby" &&
      xAfter6.routing.excluded.some((e) => e.endpoint_id === "x-primary" && e.reasons.includes("state_quarantined")) && (calls6.get("x-primary") || 0) === callsBefore && xAfter6.value === xBefore6.value,
      { before: xBefore6.routing, after: xAfter6.routing });
    o.check("routing (#258): chain X without a fallback is unavailable (no eligible endpoint), with no value", !xoAfter6.ok && xoAfter6.routing.effectiveStatus === "no_eligible_endpoint" && !("value" in xoAfter6) && (calls6.get("x-only") || 0) === 0,
      xoAfter6.routing);
    o.check("routing (#258): chain Y's routed answer is byte-identical before and after the revocation", yAfter6 === yBefore6, firstDiff(JSON.parse(yBefore6), JSON.parse(yAfter6)));
    const staleView = await read6("y", y6.finalized, { now: () => asOf + 10 * 60_000 });
    o.check("routing (#258): a revocation view older than five minutes fails closed and contacts no endpoint",
      !staleView.ok && staleView.routing.effectiveStatus === "fail_closed", staleView.routing);

    // Production credential store (#210, worker/lib/chain/credentials.js): the
    // same revocation done through the store, not modelled as quarantine. The
    // registry is left as it was; each adapter runs inside withCredential, so a
    // revoked reference refuses the call before the endpoint is contacted, and a
    // reference revoked while a call is out discards its result.
    {
      const { x: x7, y: y7 } = twoChains();
      const eps7 = [...["x-primary", "x-standby", "x-only"].map((id) => createEndpoint(x7.chain, { id })), createEndpoint(y7.chain, { id: "y-primary" })];
      const db7 = new D1("./migrations");
      const t7 = () => x7.chain.clock.now() * 1000;
      const env7 = { HEALTH_DB: db7, AUDIT_ENV: "test" };
      const owner = { principal: { id: "fixture-owner", assignments: [{ role_id: "owner", status: "active", scope_json: null, expires_at: null }] }, user: { id: "fixture-owner" }, mode: "roles" };
      const why = { reason: "node acceptance outcome 6 fixture" };
      for (const [cid, ch] of [["chain-x", x7.chain], ["chain-y", y7.chain]]) {
        await db7.prepare("INSERT INTO chains (id, family, expected_network_id, native_unit, status, created_at, updated_at) VALUES (?, 'evm', ?, 'ETH', 'active', 0, 0)").bind(cid, ch.networkId).run();
      }
      const raw7 = {}, calls7 = new Map();
      for (const e of eps7) {
        const cid = e.chain === x7.chain ? "chain-x" : "chain-y";
        await db7.prepare("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES (?, ?, 'simulator', 'third_party', 'active', 0, 0)").bind("sim-" + e.id, "fixture " + e.id).run();
        await db7.prepare("INSERT INTO provider_endpoints (id, provider_id, chain_id, created_at, updated_at) VALUES (?, ?, ?, 0, 0)").bind(e.id, "sim-" + e.id, cid).run();
        const secret = "FIXTURE_" + e.id.toUpperCase().replace(/-/g, "_"), ref = "cred:" + secret;
        env7[secret] = "fixture-" + crypto.randomBytes(12).toString("hex");   // built at run time, never a literal
        await addCredential(env7, owner, { endpointId: e.id, ref, secretName: secret, envClass: "fixture" }, { ...why, now: t7() });
        await verifyCredential(env7, owner, ref, { ...why, now: t7(), probe: async () => ({ ok: true, networkId: e.chain.networkId }) });
        await activateCredential(env7, owner, ref, { ...why, now: t7() });
        raw7[e.id] = await make205(ctx, "simulator_205", e, expectedOf(e.chain));
      }
      let hold = null;   // when set, the next call on that endpoint waits for it (an in-flight request)
      const guarded = Object.fromEntries(Object.entries(raw7).map(([id, a]) => [id, Object.fromEntries(Object.entries(a).map(([k, v]) =>
        [k, typeof v !== "function" ? v : async (...args) => {
          try {
            return await withCredential(env7, id, async () => {
              calls7.set(id, (calls7.get(id) || 0) + 1);
              const out = await v(...args);
              if (hold && hold.id === id) { const h = hold; hold = null; h.reached(); await h.release; }
              return out;
            }, { now: t7(), clock: t7 });
          } catch (err) {
            if (!(err instanceof CredentialError)) throw err;
            return { ok: false, error: { code: "unavailable", detail: "credential_" + (err.detail?.reason || err.code) }, endpointId: id, observedAt: t7() };
          }
        }]))]));
      const reg7 = mergeRegistries(simulatorRegistry({ chainId: "chain-x", chain: x7.chain, endpoints: eps7.slice(0, 3) }), simulatorRegistry({ chainId: "chain-y", chain: y7.chain, endpoints: eps7.slice(3) }));
      const read7 = (rev, block) => createPolicyRouter({ registry: reg7, adapters: guarded, revision: revs[rev], profile: "test",
        revocation: { asOf: t7() }, now: t7 }).read("getBalanceAt", { address: C, block }, { routingKey: "acceptance" });
      const yBefore7 = view(await read7("y", y7.finalized));
      const xBefore7 = await read7("x", x7.finalized);
      // revoke exactly the references of x-primary and x-only (M6: every reference)
      const revoke7 = ctx.mutation === "M6" ? eps7.map((e) => e.id) : ["x-primary", "x-only"];
      for (const id of revoke7) await revokeCredential(env7, owner, "cred:FIXTURE_" + id.toUpperCase().replace(/-/g, "_"), { ...why, now: t7() });
      const before7 = calls7.get("x-primary") || 0;
      const xAfter7 = await read7("x", x7.finalized);
      const xoAfter7 = await read7("xo", x7.finalized);
      const yAfter7 = view(await read7("y", y7.finalized));
      const states7 = (await db7.prepare("SELECT endpoint_id, state FROM chain_credentials ORDER BY endpoint_id").all()).results;
      o.check("credentials (#210): after revokeCredential, chain X is served by its standby; the revoked endpoint's attempt fails closed (unavailable) without being contacted",
        xBefore7.ok && xBefore7.routing.servedEndpointId === "x-primary" && xAfter7.ok && xAfter7.routing.servedEndpointId === "x-standby" &&
        xAfter7.routing.attempts[0]?.endpointId === "x-primary" && xAfter7.routing.attempts[0]?.code === "unavailable" && (calls7.get("x-primary") || 0) === before7 && xAfter7.value === xBefore7.value,
        { before: xBefore7.routing, after: xAfter7.routing });
      o.check("credentials (#210): chain X without a fallback returns an error and no value, and x-only is never contacted",
        !xoAfter7.ok && !("value" in xoAfter7) && (calls7.get("x-only") || 0) === 0, { r: xoAfter7.routing, calls: calls7.get("x-only") });
      o.check("credentials (#210): chain Y's routed answer is byte-identical and its reference is still active",
        yAfter7 === yBefore7 && states7.find((s) => s.endpoint_id === "y-primary")?.state === "active", { states: states7, diff: firstDiff(JSON.parse(yBefore7), JSON.parse(yAfter7)) });
      // in flight: x-standby's reference is revoked while its read is out
      let reached; const atUpstream = new Promise((r) => { reached = r; });
      let release; hold = { id: "x-standby", reached, release: new Promise((r) => { release = r; }) };
      const inflight = read7("x", x7.finalized);
      // If the read never reaches x-standby (it was already refused), there is nothing in flight to revoke.
      const reachedUpstream = await Promise.race([atUpstream.then(() => true), inflight.then(() => false)]);
      if (reachedUpstream) await revokeCredential(env7, owner, "cred:FIXTURE_X_STANDBY", { ...why, now: t7() });
      hold = null;
      release();
      const r7 = await inflight;
      o.check("credentials (#210): a reference revoked while its request is in flight has the result discarded (unavailable, no value)",
        reachedUpstream && !r7.ok && !("value" in r7) && r7.routing.attempts.some((a) => a.endpointId === "x-standby" && a.code === "unavailable"), { reachedUpstream, routing: r7.routing });
      const blob7 = JSON.stringify([xAfter7, xoAfter7, r7, states7]);
      o.check("credentials (#210): no fixture secret value appears in any routed result or stored state",
        !eps7.some((e) => blob7.includes(env7["FIXTURE_" + e.id.toUpperCase().replace(/-/g, "_")])), null);
    }
  }],

  ["7", "No new real infrastructure: offline, simulator-backed endpoints only", async (ctx, o) => {
    // probe every endpoint the registry for this run lists
    const { chain } = steady("offline");
    const registry = [{ id: "probe-sim", kind: "simulator" }, { id: "probe-rpc", kind: "fake_rpc" }];
    // M7: a real-looking endpoint slips into the registry
    if (ctx.mutation === "M7") registry.push({ id: "rogue", kind: "https_rpc", url: "https://rpc.node.invalid/" });
    for (const r of registry) {
      if (r.kind === "https_rpc") {
        ctx.endpoints.push({ id: r.id, kind: r.kind, backing: "external" });
        const ad = createRpcAdapter({ url: r.url, endpointId: r.id, expected: expectedOf(chain), clock: chain.clock });
        await ad.head();
      } else {
        const ad = await makeAdapter(ctx, r.kind, createEndpoint(chain, { id: r.id }), expectedOf(chain));
        await ad.head();
      }
    }
    o.kinds.add("simulator").add("fake_rpc");
    o.check("no non-loopback network request was attempted during the run", netLog.refused.length === ctx.refusedAtStart, { refused: netLog.refused.length - ctx.refusedAtStart });
    o.check("every endpoint contacted is backed by the fixture chain", ctx.endpoints.every((e) => e.backing === "fixture-chain"), ctx.endpoints.filter((e) => e.backing !== "fixture-chain").map((e) => e.kind));
    o.check("every loopback request went to a shim this suite started", netLog.loopback > 0, netLog.loopback);
  }],
];

// A mutation that breaks a property only executable with another issue's code
// is itself not applicable until that code is present.
// Mutations that a production module must catch as well, and the check prefix of that module.
const PRODUCTION_PATH_MUTATIONS = { M1: ["checkpointer (#208)"], M3: ["checkpointer (#208)", "routing (#258)"], M4: ["health (#209)"], M5: ["checkpointer (#208)"], M6: ["routing (#258)", "credentials (#210)"] };
const MUTATION_REQUIRES = { M4: () => (freshnessLib ? null : "needs #146 freshness() (PR #283) to evaluate staleness") };

export const MUTATIONS = Object.freeze({
  M1: "standby serves divergent state (breaks outcome 1)",
  M2: "adapters skip identity verification (breaks outcome 2)",
  M3: "standby mislabels its source (breaks outcome 3)",
  M4: "staleness uses observation time instead of block time (breaks outcome 4)",
  M5: "replay ignores the exactly-once key (breaks outcome 5)",
  M6: "revocation is not scoped to one credential (breaks outcome 6)",
  M7: "a non-simulator endpoint is registered and contacted (breaks outcome 7)",
});

async function runAll(mutation = null) {
  const ctx = { mutation, kinds: new Set(), endpoints: [], servers: [], closers: [], refusedAtStart: netLog.refused.length };
  const out = [];
  try {
    for (const [id, title, fn] of OUTCOMES) {
      const o = outcome(id, title);
      current = o;
      try { await fn(ctx, o); } catch (e) { o.check("outcome ran without throwing", false, String(e && e.stack || e)); }
      finally { current = null; }
      const failed = o.checks.some((c) => !c.ok);
      // An outcome with no executed check cannot pass.
      o.status = failed || o.checks.length === 0 ? "failed" : o.na.length ? "not-applicable-yet" : "passed";
      // Outcomes 1, 2, 3, 5, 6 and 7 are fully executable offline at this stage;
      // their N/A items are extensions (more adapter kinds, score), not gaps in the property.
      if (!failed && o.checks.length && ["1", "2", "3", "5", "6", "7"].includes(id)) o.status = "passed";
      out.push(o);
    }
  } finally {
    for (const s of ctx.servers) { liveShims.delete(new URL(s.url).port); await s.close(); }
    for (const c of ctx.closers) await c();
  }
  return out;
}

// For the designated owner: the same facts as the JSON, in plain words.
function renderReadinessMarkdown(r) {
  const word = { passed: "Passed", failed: "Failed", "not-applicable-yet": "Not applicable yet" };
  const mod = (m) => m.kind === "production" ? `\`${m.module}\` (${m.issue})` : `\`${m.module}\` (test double for ${m.stands_for})`;
  const lines = [
    `# Bring-your-own-node readiness (#215)`,
    ``,
    `Commit \`${r.commit}\` · stage: ${r.stage}`,
    ``,
    `**Suite: ${r.ready}.** M1 node-track gate (outcomes 1, 2, 7): **${r.m1_node_track_gate}**. ` +
      (r.decided_by_production === "all" ? "Every outcome was decided by production code." :
        `Outcomes ${r.outcomes_decided_by_a_double.join(", ")} were decided at least partly by test doubles, so a pass there shows the contract holds on fixtures, not that production code meets it.`),
    ``,
    `| # | Outcome | Result | Adapter kinds | Checks | Decided by | Not applicable yet |`,
    `|---|---|---|---|---|---|---|`,
    ...r.outcomes.map((o) => `| ${o.id} | ${o.title} | ${word[o.status] || o.status} | ${o.adapter_kinds.join(", ")} | ${o.checks_executed - o.checks_failed}/${o.checks_executed} | ${o.decided_by.map(mod).join("; ")} | ${o.not_applicable_yet.join("; ") || "None"} |`),
    ``,
    `## Evidence provenance`,
    ``,
    `Every result below comes from fixtures at commit \`${r.commit}\`. No live node, service or credential contributed.`,
    ``,
    `| # | Evidence | Fixture scenarios | Endpoints read | Guarded by mutation |`,
    `|---|---|---|---|---|`,
    ...r.outcomes.map((o) => `| ${o.id} | ${o.evidence.kind}${o.evidence.live_infrastructure ? " (live)" : ""} | ${o.evidence.scenarios.join(", ") || "None"} | ${o.evidence.sources.map((x) => `${x.endpoint_id} (${x.adapter_kind}, ${x.backing})`).join(", ") || "None"} | ${o.evidence.mutation_fixture || "None"} |`),
    ``,
    `## Production modules on this commit that this suite does not drive yet`,
    ``,
    ...(r.production_modules_not_yet_driven.length
      ? r.production_modules_not_yet_driven.map((m) => `- \`${m.module}\` (${m.issue}): would decide outcomes ${m.outcomes.join(", ")}. Exercised today by ${m.see_also}.`)
      : ["None."]),
    ...(r.production_modules_absent.length ? [``, `Not on this commit yet: ${r.production_modules_absent.map((m) => `\`${m.module}\` (${m.issue})`).join(", ")}.`] : []),
    ``,
    `Mutation fixtures: ${r.mutation_fixtures}, each required to fail its own outcome only. Offline: no real node, credential or network was used.`,
    ``,
  ];
  return lines.join("\n");
}

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch { return "unknown"; }
}

// ---- main -----------------------------------------------------------------------
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok }); console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail))); };

const baseline = await runAll();
for (const o of baseline) {
  console.log(`\n\x1b[1mOutcome ${o.id}\x1b[0m  ${o.title}  [${o.status}; kinds: ${[...o.kinds].join(", ")}]`);
  for (const c of o.checks) record(`(${o.id}) ${c.name}`, c.ok, c.detail);
  for (const n of o.na) console.log(`N/A   (${o.id}) ${n.name}  (not applicable yet: ${n.why})`);
  for (const n of o.notes) console.log(`NOTE  (${o.id}) ${n}`);
}

console.log("\n\x1b[1mMutation fixtures\x1b[0m  each must fail its own outcome and only that one");
const baseStatus = Object.fromEntries(baseline.map((o) => [o.id, o.status]));
for (const [m, desc] of Object.entries(MUTATIONS)) {
  const target = m.slice(1);
  const missing = MUTATION_REQUIRES[m]?.();
  if (missing) { console.log(`N/A   ${m} ${desc}  (not applicable yet: ${missing})`); continue; }
  const res = await runAll(m);
  const failedIds = res.filter((o) => o.status === "failed").map((o) => o.id);
  const othersSame = res.every((o) => o.id === target || o.status === baseStatus[o.id]);
  record(`${m} ${desc}: fails outcome ${target} only`, failedIds.length === 1 && failedIds[0] === target && othersSame, { failed: failedIds });
  // Where the production checkpointer decides the outcome, the mutation must be
  // caught on that path as well, not only by the reference follower.
  for (const prefix of PRODUCTION_PATH_MUTATIONS[m] || []) {
    const caught = res.find((o) => o.id === target).checks.filter((c) => !c.ok && c.name.startsWith(prefix)).map((c) => c.name);
    record(`${m}: the production ${prefix} path catches it too`, caught.length > 0, { caught });
  }
}

// ---- what decided each outcome --------------------------------------------------
// A pass is only as strong as the code that produced it. Each outcome names the
// modules whose answer decided it, as "production" (worker code that would run
// in the Worker) or "reference_double" (test code standing in until the
// production module is driven here). Production modules that already exist on
// this base but are not yet driven by this suite are listed separately, so the
// report never reads as production readiness while a double decides.
const exists = (rel) => fs.existsSync(path.join(root, rel));
const P = (module, issue) => ({ module, issue, kind: "production" });
const D = (module, stands_for) => ({ module, stands_for, kind: "reference_double" });
const FOLLOWER = D("test/sim/replay.mjs", "#208 checkpoint follower");
const CHECKPOINT = P("worker/lib/chain/checkpoint.js", "#208");
const HTTPS = P("worker/lib/chain/adapters/https-rpc.js", "#212");
const HEALTH = P("worker/lib/chain/health.js", "#209");
const ROUTING = P("worker/lib/chain/routing-policy.js", "#258");
const CREDENTIALS = P("worker/lib/chain/credentials.js", "#210");
const CONNECTOR = P("worker/lib/chain/adapters/connector.js + connector/protocol.js", "#213");
const DECIDED_BY = {
  "1": [FOLLOWER, ...(iface ? [P("worker/lib/chain/interface.js", "#205")] : []), CHECKPOINT, HTTPS, CONNECTOR],
  "2": [...(registryLib ? [P("worker/lib/provider-registry.js", "#204")] : []), FOLLOWER],
  "3": [FOLLOWER, CHECKPOINT, HTTPS, HEALTH, ROUTING],
  "4": [...(freshnessLib ? [P("worker/lib/freshness.js", "#146")] : []), HEALTH, FOLLOWER],
  "5": [FOLLOWER, CHECKPOINT, HTTPS, CONNECTOR],
  "6": [D("test/sim/credentials.mjs", "#210 credential store"), FOLLOWER, ROUTING, CREDENTIALS, ...(registryLib ? [P("worker/lib/provider-registry.js", "#204")] : [])],
  "7": [D("test/node-acceptance.mjs outbound guard", "CI with outbound network disabled (#81)")],
};
const NOT_YET_DRIVEN = [
].map((m) => ({ ...m, present: exists(m.module) }));
const doubleDecided = Object.entries(DECIDED_BY).filter(([, ms]) => ms.some((m) => m.kind === "reference_double")).map(([id]) => id);

const commitSha = commit();
const report = {
  suite: "node-acceptance", issue: "#215", commit: commitSha, stage: "fixture-chain (pre-M3)",
  ready: baseline.every((o) => o.status === "passed") ? "ready" : "not ready",
  m1_node_track_gate: ["1", "2", "7"].every((id) => baseStatus[id] === "passed") ? "pass" : "fail",
  outcomes: baseline.map((o) => ({
    id: o.id, title: o.title, status: o.status, adapter_kinds: [...o.kinds].sort(),
    checks_executed: o.checks.length, checks_failed: o.checks.filter((c) => !c.ok).length,
    not_applicable_yet: o.na.map((n) => n.name), notes: o.notes,
    decided_by: DECIDED_BY[o.id] || [],
    // Where this outcome's evidence came from. Fixture evidence only: no live
    // node, service or credential contributed to it.
    evidence: {
      kind: "fixture",
      live_infrastructure: false,
      commit: commitSha,
      scenarios: [...o.scenarios].sort(),
      sources: [...o.sources.values()].sort((a, b) => (a.adapter_kind + a.endpoint_id).localeCompare(b.adapter_kind + b.endpoint_id)),
      mutation_fixture: Object.keys(MUTATIONS).find((m) => m.slice(1) === o.id) || null,
      collected_by: "test/node-acceptance.mjs",
    },
  })),
  // "production" only when no outcome is decided by a reference double.
  decided_by_production: doubleDecided.length ? "partial" : "all",
  outcomes_decided_by_a_double: doubleDecided,
  production_modules_not_yet_driven: NOT_YET_DRIVEN.filter((m) => m.present),
  production_modules_absent: NOT_YET_DRIVEN.filter((m) => !m.present).map(({ module, issue }) => ({ module, issue })),
  mutation_fixtures: Object.keys(MUTATIONS).length,
  integrations_present: { provider_registry_204: !!registryLib, chain_interface_205: !!iface, freshness_146: !!freshnessLib },
};
const reportJson = JSON.stringify(report, null, 2);
const reportMd = renderReadinessMarkdown(report);
const LEAK = /https?:|127\.0\.0\.1|localhost|\.invalid|cred:|bind:|:\d{2,5}\b/;
record("readiness report contains no hostname, URL, port or credential reference", !LEAK.test(reportJson), null);
record("readiness report (Markdown) contains no hostname, URL, port or credential reference", !LEAK.test(reportMd), null);
record("readiness report names what decided every outcome, and says 'partial' while a reference double decides any", report.outcomes.every((o) => o.decided_by.length > 0) &&
  report.decided_by_production === (report.outcomes.some((o) => o.decided_by.some((m) => m.kind === "reference_double")) ? "partial" : "all"), report.outcomes_decided_by_a_double);
record("readiness report gives every outcome's evidence provenance: fixture kind, commit, scenarios and endpoints, none live",
  report.outcomes.every((o) => o.evidence && o.evidence.kind === "fixture" && o.evidence.live_infrastructure === false && o.evidence.commit === report.commit &&
    o.evidence.scenarios.length > 0 && o.evidence.sources.length > 0 && o.evidence.sources.every((x) => x.backing === "fixture-chain") && /^M[1-7]$/.test(o.evidence.mutation_fixture || "")),
  report.outcomes.map((o) => ({ id: o.id, evidence: o.evidence })));
record("an endpoint appears in an outcome's provenance only if that outcome read from it",
  report.outcomes.every((o) => o.evidence.sources.every((x) => o.adapter_kinds.includes(x.adapter_kind))), report.outcomes.map((o) => ({ id: o.id, kinds: o.adapter_kinds, sources: o.evidence.sources })));
record("the Markdown report has an evidence provenance row for every outcome",
  report.outcomes.every((o) => reportMd.includes(`| ${o.id} | fixture |`)), null);
if (process.env.NODE_READINESS_OUT) fs.writeFileSync(process.env.NODE_READINESS_OUT, reportJson + "\n");
if (process.env.NODE_READINESS_MD) fs.writeFileSync(process.env.NODE_READINESS_MD, reportMd);

console.log("\n\x1b[1mReadiness\x1b[0m");
for (const o of report.outcomes) console.log(`  ${o.id}  ${o.status.padEnd(19)} ${o.adapter_kinds.join(", ")}${o.not_applicable_yet.length ? "   n/a: " + o.not_applicable_yet.length : ""}`);
console.log(`  suite: ${report.ready}; M1 node-track gate (outcomes 1, 2, 7): ${report.m1_node_track_gate}`);

const failed = results.filter((r) => !r.ok).length;
const gateFail = report.m1_node_track_gate !== "pass" || baseline.some((o) => o.status === "failed");
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || gateFail ? 1 : 0);
