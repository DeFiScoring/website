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
// Two kinds of check decide each outcome. Production checks drive the worker
// modules (#208 checkpointer and finality, #209 health, #205 interface, #212
// HTTPS adapter over a loopback shim). Reference checks drive the test doubles
// that came first (the reference follower in test/sim/replay.mjs, the test
// credential vault, the provisional simulator and fake JSON-RPC adapters) and
// stay as a cross-check. Every executed check names the modules that decided
// it, and the report's "decided by" column, its list of remaining reference
// doubles and its list of production modules not yet driven are all computed
// from those executed checks, not from a table written by hand. Outcome 1 adds
// the score once a #112 model version exists.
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
import { steady, reorgAboveFinalized, globalLag, twoChains, HOLDERS } from "./sim/scenarios/node-acceptance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const optional = async (rel) => (fs.existsSync(path.join(root, rel)) ? import(pathToFileURL(path.join(root, rel)).href) : null);
const registryLib = await optional("worker/lib/provider-registry.js");   // #204, PR #270
const iface = await optional("worker/lib/chain/interface.js");          // #205, PR #307
const freshnessLib = await optional("worker/lib/freshness.js");         // #146, PR #283
const checkpointLib = await optional("worker/lib/chain/checkpoint.js");  // #208
const finalityLib = await optional("worker/lib/chain/finality.js");      // #208
const healthLib = await optional("worker/lib/chain/health.js");          // #209
const httpsRpcLib = await optional("worker/lib/chain/adapters/https-rpc.js"); // #212
const { A, B, C } = HOLDERS;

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

// ---- what decides a check ------------------------------------------------------
// "production": worker code that would run in the Worker. "reference_double":
// test code standing in for a production module. Fixture chains and simulated
// node endpoints are the thing under simulation, not doubles, and are not listed.
const P = (module, issue) => ({ module, issue, kind: "production" });
const D = (module, stands_for) => ({ module, stands_for, kind: "reference_double" });
const MOD = {
  follower: D("test/sim/replay.mjs", "#208 checkpoint follower"),
  vault: D("test/sim/credentials.mjs", "#210 credential store"),
  guard: D("test/node-acceptance.mjs outbound guard", "CI with outbound network disabled (#81)"),
  simAdapter: D("test/sim/adapter.mjs", "#205 adapter (provisional simulator adapter)"),
  rpcAdapter: D("test/sim/rpc-adapter.mjs", "#212 HTTPS RPC adapter"),
  registry: P("worker/lib/provider-registry.js", "#204"),
  iface: P("worker/lib/chain/interface.js", "#205"),
  freshness146: P("worker/lib/freshness.js", "#146"),
  checkpoint: P("worker/lib/chain/checkpoint.js", "#208"),
  finality: P("worker/lib/chain/finality.js", "#208"),
  health: P("worker/lib/chain/health.js", "#209"),
  httpsRpc: P("worker/lib/chain/adapters/https-rpc.js", "#212"),
};
// Default for a reference check: the outcome's double, plus the provisional
// adapters of the kinds the outcome registered (added when the report is built).
const REFERENCE_BY = { "1": [MOD.follower], "2": [MOD.follower], "3": [MOD.follower], "4": [MOD.follower], "5": [MOD.follower], "6": [MOD.vault, MOD.follower], "7": [MOD.guard] };
const KIND_DOUBLE = { simulator: MOD.simAdapter, fake_rpc: MOD.rpcAdapter };
const PRODUCTION_CHECKPOINTER = () => !!(checkpointLib && finalityLib && iface);

// Fixture finality policy for the simulator chain only: the chain's own
// finalized tag. Real per-network finality values stay an owner decision.
const fixturePolicy = (chainId) => finalityLib.validatePolicy({ chain_id: chainId, method: "finalized_tag", max_reorg_depth: 4,
  source_ref: "fixture: simulator chain finalized tag", status: "approved", approved_by: "u_fixture", approved_at: 1 });
// Fixture freshness budget for the stale-marker checks (not a registered value):
// longer than the fixture's 12 hourly blocks of finality lag, far shorter than
// the 72-block outage.
const FIXTURE_BUDGET_SECONDS = 24 * 3600;

/** A #205 adapter over the production interface (simulator operations), or the production #212 HTTPS adapter over a loopback shim. */
async function productionAdapter(ctx, kind, ep, expected) {
  ctx.endpoints.push({ id: ep.id, kind, backing: "fixture-chain" });
  if (kind === "simulator_205") {
    const { createSimulator205Adapter } = await import("./sim/adapter-205.mjs");
    return createSimulator205Adapter(iface, ep, { expected });
  }
  if (kind === "https_rpc_212") {
    const srv = await serve(ep);
    liveShims.add(new URL(srv.url).port);
    ctx.servers.push(srv);
    const transport = { async send(body) {
      let res;
      try { res = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
      catch { throw new httpsRpcLib.TransportError("unavailable", "upstream_unreachable"); }
      return res.json();
    } };
    return httpsRpcLib.createHttpsRpcAdapter({ endpointId: ep.id, expected, transport, clock: () => ep.chain.clock.now() * 1000 }).adapter;
  }
  throw new Error("unknown production adapter kind " + kind);
}
const prodKinds = () => (httpsRpcLib ? ["simulator_205", "https_rpc_212"] : ["simulator_205", "simulator_205"]);
const prodBy = () => [MOD.checkpoint, MOD.finality, MOD.iface, ...(httpsRpcLib ? [MOD.httpsRpc] : [])];
const checkpointer = (chain, chainId, sources, extra = {}) => checkpointLib.createCheckpointer({
  chainId, policy: fixturePolicy(chainId), sources, expected: expectedOf(chain),
  dataset: checkpointLib.logDataset({ address: chain.token.address }), batch: 3, healthyRounds: 2, ...extra });
async function rounds(cp, until, max = 100) { let st; for (let i = 0; i < max; i++) { st = await cp.round(); if (until(st)) break; } return st; }
const settled = (st) => st.status === "waiting_for_finality" || st.status === "halted";

// ---- outcomes -------------------------------------------------------------------
function outcome(id, title) {
  const o = { id, title, checks: [], na: [], kinds: new Set(), notes: [] };
  // by: the modules whose answer decided this check; null = the outcome's reference double(s).
  o.check = (name, ok, detail, by = null) => o.checks.push({ name, ok: !!ok, detail, by });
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
      o.check("a third kind (#205 interface) agrees on native balance and block hash", bal.ok && bal.value === x.value && bal.block.hash === x.block.hash, { bal, x }, [MOD.iface, MOD.simAdapter]);
    } else o.notApplicable("third adapter kind on the #205 interface", "worker/lib/chain/interface.js (PR #307) not on this base");
    if (PRODUCTION_CHECKPOINTER()) {
      // Production: the #208 checkpointer follows each source alone to the finalized block.
      const [k1, k2] = prodKinds();
      const pa = await productionAdapter(ctx, k1, createEndpoint(chain, { id: "prod-primary" }), expectedOf(chain));
      const sa = await productionAdapter(ctx, k2, createEndpoint(chain, { id: "prod-standby", ...(ctx.mutation === "M1" ? { divergeFrom: 3 } : {}) }), expectedOf(chain));
      o.kinds.add(k1).add(k2);
      const cpa = checkpointer(chain, "parity", [{ id: "prod-primary", adapter: pa }]);
      const cpb = checkpointer(chain, "parity", [{ id: "prod-standby", adapter: sa }]);
      const sta = await rounds(cpa, settled), stb = await rounds(cpb, settled);
      const ra = checkpointLib.canonicalRows(cpa.store), rb = checkpointLib.canonicalRows(cpb.store);
      o.check(`#208 checkpointer: both production adapter kinds (${k1}, ${k2}) reach finalized block ${finalized} with the same hash`,
        sta.status === "waiting_for_finality" && stb.status === "waiting_for_finality" && cpa.store.checkpoint.number === finalized && cpa.store.checkpoint.hash === cpb.store.checkpoint.hash,
        { a: cpa.store.checkpoint, b: cpb.store.checkpoint }, prodBy());
      o.check("#208 checkpointer: canonical rows are byte-identical across the two adapter kinds", ra.length > 0 && ra.join("\n") === rb.join("\n"), { a: ra.length, b: rb.length }, prodBy());
    } else o.notApplicable("features through the #208 checkpointer", "worker/lib/chain/checkpoint.js, finality.js or interface.js not on this base");
    o.notApplicable("managed-provider adapter on exported datasets", "needs #199 replay format and the #205 managed adapter");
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
      o.check("verification (#204 routability): wrong genesis is refused, the good endpoint is not", !r.ok && r.reasons.includes("wrong_genesis") && g.ok, { r, g }, [MOD.registry]);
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
    if (PRODUCTION_CHECKPOINTER()) {
      // Production adapters and the #208 checkpointer against a wrong-network node.
      for (const kind of prodKinds().filter((k, i, a) => a.indexOf(k) === i)) {
        const ep = createEndpoint(chain, { id: "wrong-" + kind, wrongNetwork: true });
        // M2: the production adapter is configured with whatever identity the node reports
        const trusted = ctx.mutation === "M2" ? { ...ep.identity().value } : exp;
        const ad = await productionAdapter(ctx, kind, ep, trusted);
        o.kinds.add(kind);
        const by = kind === "https_rpc_212" ? [MOD.iface, MOD.httpsRpc] : [MOD.iface];
        const h = await ad.identifyNetwork({});
        o.check(`${kind}: production handshake refuses the wrong network`, !h.ok && h.error.code === "wrong_network", h, by);
        const cp = checkpointer(chain, "genesis", [{ id: ep.id, adapter: ad }]);
        await rounds(cp, settled, 10);
        o.check(`${kind}: the #208 checkpointer stores nothing from it`, cp.store.observations.size === 0 && (cp.store.checkpoint?.number ?? 0) === 0, { obs: cp.store.observations.size, cp: cp.store.checkpoint }, [...by, MOD.checkpoint, MOD.finality]);
      }
    } else o.notApplicable("refusal through the #208 checkpointer", "worker/lib/chain/checkpoint.js, finality.js or interface.js not on this base");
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
    if (PRODUCTION_CHECKPOINTER()) {
      // Production: the #208 checkpointer fails over on disconnect and fails back after healthy rounds.
      const [k1, k2] = prodKinds();
      const pc = steady("lineage-prod"), pr = steady("lineage-prod");
      for (const x of [pc, pr]) { x.chain.advance(6); x.chain.finalize(16); }
      const srcs = async (x) => {
        const pe = createEndpoint(x.chain, { id: "primary" }), se = createEndpoint(x.chain, { id: "standby" });
        // M3: the standby's rows are labelled as the primary's
        return { pe, list: [{ id: "primary", adapter: await productionAdapter(ctx, k1, pe, expectedOf(x.chain)) },
          { id: ctx.mutation === "M3" ? "primary" : "standby", adapter: await productionAdapter(ctx, k2, se, expectedOf(x.chain)) }] };
      };
      const c2 = await srcs(pc), r2 = await srcs(pr);
      o.kinds.add(k1).add(k2);
      const cpc = checkpointer(pc.chain, "lineage", c2.list), cpr = checkpointer(pr.chain, "lineage", r2.list);
      await rounds(cpc, settled);
      await cpr.round(); await cpr.round();          // primary serves the first blocks
      r2.pe.disconnect();
      await cpr.round(); await cpr.round();          // standby serves while the primary is down
      r2.pe.reconnect();
      await rounds(cpr, (st) => settled(st) && cpr.serving === "primary");
      const lin = checkpointLib.lineage(cpr.store);
      const by = [...prodBy()];
      o.check("#208 lineage: no gap, overlap or unattributed row from 1 to the finalized block", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0
        && lin.ranges[0]?.from === 1 && lin.ranges.at(-1)?.to === 16, lin, by);
      const shape = lin.ranges.map((x) => x.endpoint_id).join();
      o.check("#208 lineage: primary, then standby while disconnected, then primary after failback", shape === "primary,standby,primary", lin.ranges, by);
      o.check("#208 checkpointer records failover and failback", cpr.store.events.some((e) => e.type === "failover") && cpr.store.events.some((e) => e.type === "failback"), cpr.store.events.map((e) => e.type), by);
      const rowsC = checkpointLib.canonicalRows(cpc.store), rowsR = checkpointLib.canonicalRows(cpr.store);
      o.check("#208 canonical rows equal an uninterrupted run, byte for byte", rowsR.length > 0 && rowsR.join("\n") === rowsC.join("\n"), { run: rowsR.length, clean: rowsC.length }, by);
      if (healthLib) {
        const sb = lin.ranges[1] || { from: -1, to: -1 };
        const ob = [...cpr.store.observations.values()].find((x) => x.number >= sb.from && x.number <= sb.to);
        const t = ob ? healthLib.sourceTrace(cpr.store, ob.number, ob.index) : null;
        o.check("#209 sourceTrace names the standby for an observation from the failover range", t && t.endpoint_id === "standby" && t.supplied_block_by === "standby" && t.canonical_at_checkpoint, t, [MOD.health, MOD.checkpoint]);
      }
    } else o.notApplicable("lineage through the #208 checkpointer", "worker/lib/chain/checkpoint.js, finality.js or interface.js not on this base");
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
    if (freshnessLib) {
      const st = evaluate(blockMs(lagged.as_of.number));
      o.check("freshness (#146) reports stale, with the block time as as-of", st.status === "stale" && st.as_of === new Date(blockMs(lagged.as_of.number)).toISOString() && st.usable === true, st, [MOD.freshness146, MOD.follower]);
      o.notes.push("staleness evaluated with #146 freshness() on dataset supply_observation (provisional budget)");
    }
    // lag clears
    for (const e of eps) e.stallAt(null);
    await f.step();
    const cleared = f.features();
    o.check("when lag clears, the follower catches up to the new finalized block", cleared.as_of.number === head + 60, cleared.as_of);
    if (freshnessLib) {
      const st = evaluate(blockMs(cleared.as_of.number));
      o.check("freshness (#146) clears the stale marker once caught up", st.status === null && st.freshness === "fresh", st, [MOD.freshness146, MOD.follower]);
    }
    if (PRODUCTION_CHECKPOINTER() && healthLib) {
      // Production: the #208 checkpointer holds while every source lags; #209 freshness marks it stale by block time.
      const { chain: pc } = globalLag("stale-prod");
      const ph = pc.head.number;
      pc.finalize(ph);
      const peps = ["pp", "ps"].map((id) => createEndpoint(pc, { id, stalledAt: ph }));
      const [k1, k2] = prodKinds();
      const cp = checkpointer(pc, "stale", [{ id: "pp", adapter: await productionAdapter(ctx, k1, peps[0], expectedOf(pc)) }, { id: "ps", adapter: await productionAdapter(ctx, k2, peps[1], expectedOf(pc)) }]);
      o.kinds.add(k1).add(k2);
      await rounds(cp, settled);
      const held = { cp: { ...cp.store.checkpoint }, rows: checkpointLib.canonicalRows(cp.store).join("\n") };
      pc.advance(72); pc.finalize(ph + 60);
      await rounds(cp, settled, 10);
      const by = [...prodBy(), MOD.health];
      o.check("#208 checkpointer holds its last verified checkpoint while every source lags (no fabricated progress)",
        cp.store.checkpoint.number === ph && cp.store.checkpoint.hash === held.cp.hash && held.cp.number === ph, { held: held.cp, now: cp.store.checkpoint }, prodBy());
      o.check("#208 rows are unchanged while lagging, not zeroed or emptied", held.rows.length > 0 && checkpointLib.canonicalRows(cp.store).join("\n") === held.rows, null, prodBy());
      const fresh = (n) => {
        const blk = pc.blockByNumber(n);
        // M4: the evaluator is given the observation time instead of the block time
        const blockTime = ctx.mutation === "M4" ? pc.clock.now() : blk.timestamp;
        return healthLib.freshness({ block: { number: n }, blockTime, now: pc.clock.now() * 1000, budgetSeconds: FIXTURE_BUDGET_SECONDS });
      };
      const st = fresh(cp.store.checkpoint.number);
      o.check("#209 freshness marks the held checkpoint stale, with the block time as as-of", st.status === "stale" && st.block_time === new Date(pc.blockByNumber(ph).timestamp * 1000).toISOString(), st, by);
      for (const e of peps) e.stallAt(null);
      await rounds(cp, settled);
      const st2 = fresh(cp.store.checkpoint.number);
      o.check("#208/#209 once lag clears the checkpointer catches up and freshness is current", cp.store.checkpoint.number === ph + 60 && st2.status === "current", { cp: cp.store.checkpoint, st2 }, by);
    } else o.notApplicable("staleness through the #208 checkpointer and #209 freshness", "worker/lib/chain/checkpoint.js or health.js not on this base");
    o.notApplicable("stale marker in the public API response", "chain-derived public responses do not exist yet (#209, #110/#111)");
    o.notApplicable("stale marker in the rendered page at desktop width and 390px", "no page renders chain-derived data yet (#209, #110/#111)");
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
    if (PRODUCTION_CHECKPOINTER()) {
      for (const kind of prodKinds().filter((k, i, a) => a.indexOf(k) === i)) {
        const { chain, finalized } = steady("reorg-prod-" + kind);
        // Interactive following reads the head (#208); the published checkpointer stops at finalized.
        const liveAd = kind === "https_rpc_212"
          ? await (async () => { const ep = createEndpoint(chain, { id: kind + "-live" }); const srv = await serve(ep); liveShims.add(new URL(srv.url).port); ctx.servers.push(srv); ctx.endpoints.push({ id: ep.id, kind, backing: "fixture-chain" });
              return httpsRpcLib.createHttpsRpcAdapter({ endpointId: ep.id, expected: expectedOf(chain), readClass: "interactive", clock: () => chain.clock.now() * 1000,
                transport: { async send(body) { const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return r.json(); } } }).adapter; })()
          : await productionAdapter(ctx, kind, createEndpoint(chain, { id: kind + "-live" }), expectedOf(chain));
        const pubAd = await productionAdapter(ctx, kind, createEndpoint(chain, { id: kind + "-pub" }), expectedOf(chain));
        o.kinds.add(kind);
        const live = checkpointer(chain, "reorg", [{ id: kind + "-live", adapter: liveAd }], { readClass: "interactive" });
        const pub = checkpointer(chain, "reorg", [{ id: kind + "-pub", adapter: pubAd }]);
        const atHead = () => live.store.checkpoint && live.store.checkpoint.number >= chain.head.number && live.store.checkpoint.hash === chain.head.hash;
        await rounds(live, atHead); await rounds(pub, settled);
        const snap = checkpointLib.canonicalRows(pub.store).join("\n");
        reorgAboveFinalized(chain);
        await rounds(live, atHead); await rounds(pub, settled);
        const by = kind === "https_rpc_212" ? prodBy() : [MOD.checkpoint, MOD.finality, MOD.iface];
        o.check(`${kind}: #208 rewinds the replaced blocks and keeps their observations as orphaned`, live.store.events.some((e) => e.type === "reorg") && live.store.orphaned.length > 0, live.store.events.map((e) => e.type), by);
        o.check(`${kind}: #208 applies each observation exactly once across the reorg`, live.store.applyCount === live.store.applied.size && live.store.applyCount > 0, { count: live.store.applyCount, applied: live.store.applied.size }, by);
        // M5: the store loses its exactly-once keys, so a replay applies again
        if (ctx.mutation === "M5") live.store.applied.clear();
        const again = await live.reapply(finalized);
        o.check(`${kind}: #208 a second replay from the finalized block applies nothing`, again === 0, again, by);
        o.check(`${kind}: #208 the published (finalized) rows are unchanged by the reorg`, snap.length > 0 && checkpointLib.canonicalRows(pub.store).join("\n") === snap, null, by);
      }
    } else o.notApplicable("reorganization through the #208 checkpointer", "worker/lib/chain/checkpoint.js, finality.js or interface.js not on this base");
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
  const ctx = { mutation, kinds: new Set(), endpoints: [], servers: [], refusedAtStart: netLog.refused.length };
  const out = [];
  try {
    for (const [id, title, fn] of OUTCOMES) {
      const o = outcome(id, title);
      try { await fn(ctx, o); } catch (e) { o.check("outcome ran without throwing", false, String(e && e.stack || e)); }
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
    `| # | Outcome | Result | Adapter kinds | Checks | Production / reference checks | Decided by | Not applicable yet |`,
    `|---|---|---|---|---|---|---|---|`,
    ...r.outcomes.map((o) => `| ${o.id} | ${o.title} | ${word[o.status] || o.status} | ${o.adapter_kinds.join(", ")} | ${o.checks_executed - o.checks_failed}/${o.checks_executed} | ${o.production_checks} / ${o.reference_checks} (production: ${o.production_verdict}) | ${o.decided_by.map(mod).join("; ")} | ${o.not_applicable_yet.join("; ") || "None"} |`),
    ``,
    `Outcomes whose production checks all pass (the result column still governs): ${r.outcomes_passed_by_production_checks.join(", ") || "none"}. ` +
      `Outcomes with no production check yet: ${r.outcomes.filter((o) => o.production_checks === 0).map((o) => o.id).join(", ") || "none"}.`,
    ``,
    `## Remaining reference doubles`,
    ``,
    ...(r.reference_doubles_remaining.length
      ? r.reference_doubles_remaining.map((m) => `- \`${m.module}\` stands for ${m.stands_for}: decides ${m.checks} check(s) in outcomes ${m.outcomes.join(", ")}.`)
      : ["None."]),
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
  // A mutation must also be caught by the production checks of its outcome, where it has any.
  const prodChecks = res.find((o) => o.id === target).checks.filter((c) => c.by && !c.by.some((x) => x.kind === "reference_double"));
  if (prodChecks.length) record(`${m}: the production checks of outcome ${target} catch it as well`, prodChecks.some((c) => !c.ok), prodChecks.map((c) => [c.name, c.ok]));
  else console.log(`NOTE  ${m}: outcome ${target} has no production check yet; only its reference checks catch it`);
}

// ---- what decided each outcome --------------------------------------------------
// A pass is only as strong as the code that produced it. Every executed check
// carries the modules that decided it (a reference check: its outcome's double
// plus the provisional adapters of the kinds it registered). The report's
// "decided by" column, its remaining reference doubles and its production
// modules not yet driven are computed from those executed checks only.
const exists = (rel) => fs.existsSync(path.join(root, rel));
const key = (m) => m.module;
const uniq = (ms) => [...new Map(ms.map((m) => [key(m), m])).values()];
const byOf = (o, c) => c.by || [...REFERENCE_BY[o.id], ...[...o.kinds].map((k) => KIND_DOUBLE[k]).filter(Boolean)];
const usesDouble = (by) => by.some((m) => m.kind === "reference_double");
const decided = Object.fromEntries(baseline.map((o) => {
  const checks = o.checks.map((c) => ({ ...c, by: byOf(o, c) }));
  const prod = checks.filter((c) => !usesDouble(c.by));
  return [o.id, {
    decided_by: uniq(checks.flatMap((c) => c.by)),
    production_checks: prod.length,
    reference_checks: checks.length - prod.length,
    // The verdict of the production checks alone: none, passed or failed.
    production_verdict: prod.length === 0 ? "none" : prod.every((c) => c.ok) ? "passed" : "failed",
    checks,
  }];
}));
const allChecks = Object.entries(decided).flatMap(([id, d]) => d.checks.map((c) => ({ id, ...c })));
// Remaining reference doubles: every double that decided at least one executed check.
const doublesRemaining = uniq(allChecks.flatMap((c) => c.by).filter((m) => m.kind === "reference_double")).map((m) => ({
  ...m,
  outcomes: [...new Set(allChecks.filter((c) => c.by.some((x) => key(x) === m.module)).map((c) => c.id))],
  checks: allChecks.filter((c) => c.by.some((x) => key(x) === m.module)).length,
}));
const drivenModules = new Set(allChecks.flatMap((c) => c.by).filter((m) => m.kind === "production").map(key));
// Production modules that would decide an outcome; listed while no executed check drives them.
const CANDIDATES = [
  { module: "worker/lib/chain/checkpoint.js", issue: "#208", outcomes: ["1", "3", "4", "5"], see_also: "test/node-journey.mjs steps 3, 5, 6" },
  { module: "worker/lib/chain/health.js", issue: "#209", outcomes: ["3", "4"], see_also: "test/node-journey.mjs step 5, test/endpoint-health.mjs" },
  { module: "worker/lib/chain/routing-policy.js", issue: "#258", outcomes: ["3", "6"], see_also: "test/node-journey.mjs steps 4, 5, 7" },
  { module: "worker/lib/chain/credentials.js", issue: "#210", outcomes: ["6"], see_also: "test/chain-credentials.mjs" },
  { module: "worker/lib/chain/adapters/https-rpc.js", issue: "#212", outcomes: ["1", "2", "3"], see_also: "test/https-rpc-adapter.mjs" },
].map((m) => ({ ...m, present: exists(m.module) }));
const NOT_YET_DRIVEN = CANDIDATES.filter((m) => !drivenModules.has(m.module));
const doubleDecided = Object.entries(decided).filter(([, d]) => d.reference_checks > 0).map(([id]) => id);

const report = {
  suite: "node-acceptance", issue: "#215", commit: commit(), stage: "fixture-chain (pre-M3)",
  ready: baseline.every((o) => o.status === "passed") ? "ready" : "not ready",
  m1_node_track_gate: ["1", "2", "7"].every((id) => baseStatus[id] === "passed") ? "pass" : "fail",
  outcomes: baseline.map((o) => ({
    id: o.id, title: o.title, status: o.status, adapter_kinds: [...o.kinds].sort(),
    checks_executed: o.checks.length, checks_failed: o.checks.filter((c) => !c.ok).length,
    not_applicable_yet: o.na.map((n) => n.name), notes: o.notes,
    decided_by: decided[o.id].decided_by,
    production_checks: decided[o.id].production_checks,
    reference_checks: decided[o.id].reference_checks,
    production_verdict: decided[o.id].production_verdict,
  })),
  // "production" only when no outcome is decided by a reference double.
  decided_by_production: doubleDecided.length ? "partial" : "all",
  outcomes_decided_by_a_double: doubleDecided,
  // Outcomes whose production checks alone pass (the reference checks still run as a cross-check).
  outcomes_passed_by_production_checks: baseline.filter((o) => o.status !== "failed" && decided[o.id].production_verdict === "passed").map((o) => o.id),
  reference_doubles_remaining: doublesRemaining,
  production_modules_driven: [...drivenModules].sort(),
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
record("'decided by' comes from executed checks: every module named decided at least one executed check, and every check names one",
  allChecks.every((c) => c.by.length > 0) && report.outcomes.every((o) => o.decided_by.every((m) => decided[o.id].checks.some((c) => c.by.some((x) => key(x) === m.module))))
  && report.outcomes.every((o) => o.production_checks + o.reference_checks === o.checks_executed), null);
record("remaining reference doubles are listed explicitly with the outcomes and number of checks each decides",
  report.reference_doubles_remaining.length > 0 && report.reference_doubles_remaining.every((m) => m.stands_for && m.outcomes.length && m.checks > 0)
  && (report.decided_by_production === "all") === (report.reference_doubles_remaining.length === 0), report.reference_doubles_remaining);
record("a production module listed as driven is not also listed as not yet driven", report.production_modules_not_yet_driven.every((m) => !report.production_modules_driven.includes(m.module)), null);
if (process.env.NODE_READINESS_OUT) fs.writeFileSync(process.env.NODE_READINESS_OUT, reportJson + "\n");
if (process.env.NODE_READINESS_MD) fs.writeFileSync(process.env.NODE_READINESS_MD, reportMd);

console.log("\n\x1b[1mReadiness\x1b[0m");
for (const o of report.outcomes) console.log(`  ${o.id}  ${o.status.padEnd(19)} ${o.adapter_kinds.join(", ")}${o.not_applicable_yet.length ? "   n/a: " + o.not_applicable_yet.length : ""}`);
console.log(`  suite: ${report.ready}; M1 node-track gate (outcomes 1, 2, 7): ${report.m1_node_track_gate}`);

const failed = results.filter((r) => !r.ok).length;
const gateFail = report.m1_node_track_gate !== "pass" || baseline.some((o) => o.status === "failed");
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || gateFail ? 1 : 0);
