// Fixture chain, simulated endpoints and simulator adapter (#206).
//
// Runs with outbound network disabled: global fetch is replaced by a guard
// that refuses every non-loopback host and the suite fails if it was called.
// Reports a check as NOT APPLICABLE YET (never as a pass) when the module it
// needs from another issue has not landed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChain, createClock, SimRefused } from "./sim/chain.mjs";
import { createEndpoint, createEndpointSet, ENDPOINT_STATES } from "./sim/endpoints.mjs";
import { createSimulatorAdapter, defineAdapter, OPERATIONS, ERRORS } from "./sim/adapter.mjs";
import { createFollower, headers } from "./sim/replay.mjs";
import { simulatorRegistry } from "./sim/registry-profile.mjs";
import { handleRpc, serve } from "./sim/rpc-shim.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? v.toString() : v))));
}
const notYet = [];
function notApplicable(name, why) { notYet.push(name); console.log("N/A   " + name + "  (not applicable yet: " + why + ")"); }

// ---- outbound network guard -------------------------------------------------
const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "127.0.0.1") { outbound.push(url.host); throw new Error("outbound network disabled in sim-chain: " + url.host); }
  return realFetch(input, init);
};

// ---- a standard script --------------------------------------------------------
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";

function evmScript(seed = "s1", networkId) {
  const chain = createChain({ profile: "evm", seed, networkId, clock: createClock(1_700_000_000) });
  chain.fund(A, 1000n).mint(A, 500n).advance(1);           // 1
  chain.transfer(A, B, 120n).pay(A, B, 10n).advance(1);    // 2
  chain.advance(3);                                         // 3..5
  chain.transfer(B, C, 20n).advance(1);                     // 6
  chain.mint(C, 5n).advance(4);                             // 7..10
  chain.finalize(6);
  return chain;
}
const expectedOf = (chain) => ({ networkId: chain.networkId, genesisHash: chain.genesisHash });
const adapterFor = (chain, opts = {}) => {
  const ep = createEndpoint(chain, { id: opts.id || "sim-a", ...opts });
  return { ep, ad: createSimulatorAdapter(ep, { expected: expectedOf(chain), timeoutMs: opts.timeoutMs ?? 5000 }) };
};
async function readAll(ad, chain) {
  return [
    await ad.identifyNetwork(), await ad.head(), await ad.block({ tag: "finalized" }), await ad.block({ number: 3 }),
    await ad.stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } }),
    await ad.stateRead({ kind: "nonce", address: A, at: { number: 2 } }),
    await ad.stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [C], at: { tag: "finalized" } }),
    await ad.stateRead({ kind: "call", to: chain.token.address, fn: "totalSupply", args: [], at: { tag: "latest" } }),
    await ad.logs({ fromBlock: 1, toBlock: 10, address: chain.token.address }),
  ];
}

(async () => {
  // ---------------------------------------------------------------- determinism
  {
    const c1 = evmScript("s1"), c2 = evmScript("s1"), c3 = evmScript("s2");
    check("same seed and script give identical block hashes", JSON.stringify(c1.hashes()) === JSON.stringify(c2.hashes()) && c1.hashes().length === 11, { a: c1.hashes().slice(-1), b: c2.hashes().slice(-1) });
    const r1 = await readAll(adapterFor(c1).ad, c1), r2 = await readAll(adapterFor(c2).ad, c2);
    check("same seed and script give identical adapter results", JSON.stringify(r1) === JSON.stringify(r2), null);
    check("a different seed gives a different genesis and chain", c1.genesisHash !== c3.genesisHash && c1.head.hash !== c3.head.hash, null);
    check("block linkage: each parentHash is the previous block's hash", c1.hashes().every((h, i) => i === 0 || c1.blockByNumber(i).parentHash === c1.hashes()[i - 1]), null);
    check("timestamps come from the virtual clock (genesis + n × blockTime)", c1.blockByNumber(10).timestamp === 1_700_000_000 + 10 * 12, c1.blockByNumber(10).timestamp);
    const walkSim = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walkSim(path.join(d, e.name)) : [path.join(d, e.name)]);
    const src = walkSim(path.join(here, "sim")).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    check("no wall-clock or randomness source in test/sim (Date.now, new Date, Math.random, setTimeout)", !/Date\.now|new Date|Math\.random|setTimeout|performance\.now/.test(src), null);
  }

  // ------------------------------------------------------------------- reorgs
  {
    const chain = evmScript();
    const before = chain.hashes();
    const old8 = chain.blockByNumber(8).hash;
    const r = chain.reorg(3, [[{ type: "transfer", from: B, to: A, amount: 7n }]]);
    const after = chain.hashes();
    check("3-block reorg below head, above finalized: blocks 0..7 unchanged", after.slice(0, 8).join() === before.slice(0, 8).join(), r);
    check("3-block reorg: blocks 8..10 replaced with new hashes", [8, 9, 10].every((n) => after[n] !== before[n]) && r.fromNumber === 8, r);
    check("reorged branch has different contents (B→A transfer at 8)", chain.blockByNumber(8).logs.length === 1 && chain.tokenCall("balanceOf", [A], 10) === String(380n + 7n), chain.tokenCall("balanceOf", [A], 10));
    check("orphaned block still readable by hash, flagged orphaned", chain.blockByHash(old8)?.orphaned === true && !chain.isCanonical(old8), null);
    let refused = null;
    try { chain.reorg(5); } catch (e) { refused = e; }
    check("reorganizing a finalized block is refused by the model", refused instanceof SimRefused && refused.code === "reorg_below_finalized" && chain.hashes().join() === after.join(), refused?.code);
    let back = null;
    try { chain.finalize(5); } catch (e) { back = e; }
    check("finalized pointer never moves backwards", back?.code === "finality_regression", back?.code);
  }

  // ------------------------------------------------------- endpoint behaviours
  {
    const chain = evmScript();
    const set = createEndpointSet(chain, [
      { id: "in-sync" },
      { id: "lagging", lag: 3 },
      { id: "stalled", stalledAt: 7 },
      { id: "disconnected", connected: false },
      { id: "wrong-network", wrongNetwork: true },
      { id: "pruned", earliestBlock: 5 },
      { id: "divergent", divergeFrom: 4 },
      { id: "erroring", errorRate: 0.5, errorKind: "rate_limited" },
      { id: "slow", latencyMs: 9000 },
      { id: "no-archive", capabilities: { archive: false, recent_window: 2 } },
      { id: "no-logs", capabilities: { logs: false } },
      { id: "small-logs", capabilities: { max_log_range: 4 } },
      { id: "no-finalized", capabilities: { finalized_block: false } },
      { id: "malformed", errorRate: 1, errorKind: "malformed" },
    ]);
    const ad = (id, t) => createSimulatorAdapter(set.get(id), { expected: expectedOf(chain), timeoutMs: t ?? 5000 });
    const states = Object.fromEntries([...set].map(([k, e]) => [k, e.state()]));
    check("every #206 endpoint state is selectable by configuration",
      ENDPOINT_STATES.every((s) => Object.values(states).includes(s)), states);

    const ins = await ad("in-sync").head();
    const lag = await ad("lagging").head();
    check("lagging: head is N blocks behind, with its own hash", lag.ok && lag.value.latest.number === ins.value.latest.number - 3 && lag.value.latest.hash === chain.blockByNumber(7).hash, lag.value?.latest);
    chain.advance(2);
    const st = await ad("stalled").head(), ins2 = await ad("in-sync").head();
    check("stalled: head stays put while the chain advances", st.value.latest.number === 7 && ins2.value.latest.number === 12, { st: st.value.latest.number, ins: ins2.value.latest.number });
    const beyond = await ad("lagging").block({ number: 12 });
    check("lagging: a block above its head is unavailable, not null", !beyond.ok && beyond.error === "unavailable" && beyond.detail.reason === "beyond_head" && !("value" in beyond), beyond);

    const dc = set.get("disconnected");
    const d1 = await ad("disconnected").stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } });
    dc.reconnect();
    const d2 = await ad("disconnected").stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } });
    check("disconnected → unavailable; after reconnect the same read succeeds", !d1.ok && d1.error === "unavailable" && d1.detail.reason === "disconnected" && d2.ok && d2.value === "10", { d1, d2 });

    const w1 = await ad("wrong-network").identifyNetwork();
    const w2 = await ad("wrong-network").stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } });
    check("wrong genesis refused at identification and at first use", !w1.ok && w1.error === "wrong_network" && !w2.ok && w2.error === "wrong_network" && w2.detail.reason === "wrong_genesis", { w1, w2 });
    const wid = await createSimulatorAdapter(createEndpoint(chain, { id: "wrong-id", wrongNetwork: { networkId: "eip155:1" } }), { expected: expectedOf(chain) }).head();
    check("wrong network id refused at first use", !wid.ok && wid.error === "wrong_network" && wid.detail.reason === "wrong_network_id", wid);

    const p1 = await ad("pruned").stateRead({ kind: "native_balance", address: B, at: { number: 3 } });
    const p2 = await ad("pruned").stateRead({ kind: "native_balance", address: B, at: { number: 5 } });
    check("pruned: read below earliest block is unavailable (pruned); at earliest it succeeds", !p1.ok && p1.error === "unavailable" && p1.detail.reason === "pruned" && p2.ok, { p1, p2 });
    chain.prune(2);
    const p3 = await ad("in-sync").stateRead({ kind: "native_balance", address: B, at: { number: 1 } });
    check("chain-level prune applies to every view", !p3.ok && p3.detail.reason === "pruned", p3);

    const ref = await ad("in-sync").stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [B], at: { number: 6 } });
    const div = await ad("divergent").stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [B], at: { number: 6 } });
    const pre = await ad("divergent").stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [B], at: { number: 3 } });
    check("divergent: different hash and value from block 4, identical before", ref.ok && div.ok && div.value !== ref.value && div.block.hash !== ref.block.hash && pre.block.hash === chain.blockByNumber(3).hash, { ref, div });

    const runErr = async () => { const e = createEndpoint(chain, { id: "erroring", errorRate: 0.5, errorKind: "rate_limited" });
      const a = createSimulatorAdapter(e, { expected: expectedOf(chain) }); const out = [];
      for (let i = 0; i < 40; i++) out.push((await a.head()).error || "ok"); return out; };
    const e1 = await runErr(), e2 = await runErr();
    check("erroring: seeded error draws repeat exactly; errors are rate_limited", e1.join() === e2.join() && e1.includes("rate_limited") && e1.includes("ok") && e1.every((x) => x === "ok" || x === "rate_limited"), e1);

    const slow = await ad("slow").head();
    const fast = await ad("slow", 10_000).head();
    check("slow: virtual latency above the budget is a timeout; within budget it succeeds", !slow.ok && slow.error === "timeout" && fast.ok, { slow, fast });

    const na = await ad("no-archive").stateRead({ kind: "native_balance", address: B, at: { number: 3 } });
    const nr = await ad("no-archive").stateRead({ kind: "native_balance", address: B, at: { tag: "latest" } });
    check("no archive: old state is unavailable (no_archive); recent state succeeds", !na.ok && na.detail.reason === "no_archive" && nr.ok, { na, nr });
    const nl = await ad("no-logs").logs({ fromBlock: 1, toBlock: 3 });
    check("no logs capability → unsupported", !nl.ok && nl.error === "unsupported" && nl.detail.reason === "logs", nl);
    const sl = await ad("small-logs").logs({ fromBlock: 1, toBlock: 10 });
    check("log range above max_log_range → range_too_large", !sl.ok && sl.error === "range_too_large" && sl.detail.max_log_range === 4, sl);
    const nf = await ad("no-finalized").block({ tag: "finalized" });
    check("no finalized capability → finalized reads unsupported", !nf.ok && nf.error === "unsupported", nf);
    const mf = await ad("malformed").head();
    check("malformed answers → malformed", !mf.ok && mf.error === "malformed", mf);

    const fa = await ad("in-sync").stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } });
    const fb = await ad("lagging").stateRead({ kind: "native_balance", address: B, at: { tag: "finalized" } });
    check("two endpoints at the same finalized block: same value, number and hash", fa.ok && fb.ok && fa.value === fb.value && fa.block.number === fb.block.number && fa.block.hash === fb.block.hash && fa.finality === "finalized", { fa, fb });
    const lat = await ad("in-sync").stateRead({ kind: "native_balance", address: B, at: { tag: "latest" } });
    check("a read above the finalized pointer is tagged latest, not finalized", lat.ok && lat.finality === "latest", lat);
  }

  // ----------------------------------------- provisional conformance (#205 text)
  {
    const chain = evmScript();
    const eps = [createEndpoint(chain, { id: "c-ok" }), createEndpoint(chain, { id: "c-dc", connected: false }),
      createEndpoint(chain, { id: "c-wrong", wrongNetwork: true }), createEndpoint(chain, { id: "c-err", errorRate: 0.7, errorKind: "rate_limited" }),
      createEndpoint(chain, { id: "c-nolog", capabilities: { logs: false, archive: false, recent_window: 1 } })];
    const all = [];
    for (const ep of eps) {
      const a = createSimulatorAdapter(ep, { expected: expectedOf(chain) });
      check(`conformance(${ep.id}): exposes exactly the typed operation set`, OPERATIONS.every((o) => typeof a[o] === "function") && !["send", "sendTransaction", "sign", "request", "debug", "admin", "subscribe"].some((k) => k in a), Object.keys(a));
      all.push(...await readAll(a, chain), await a.indexTokenHoldings({ address: A }), await a.indexTransferHistory({ address: A }), await a.indexFirstTx({ address: A }));
    }
    const oks = all.filter((r) => r.ok), errs = all.filter((r) => !r.ok);
    check("conformance: every ok result carries block number and hash, finality, endpoint, attempt and observed-at",
      oks.length >= 9 && oks.every((r) => Number.isInteger(r.block?.number) && typeof r.block?.hash === "string" && r.block.hash.length > 10 &&
        ["finalized", "latest"].includes(r.finality) && r.endpoint_id && r.attempt_id && Number.isFinite(r.observed_at)), { count: oks.length });
    check("conformance: every error is from the closed set", errs.length > 10 && errs.every((r) => ERRORS.includes(r.error)), [...new Set(errs.map((r) => r.error))]);
    check("conformance: a failure never carries a value (no 0, [] or null standing in for unknown)", errs.every((r) => !("value" in r)), errs.find((r) => "value" in r));
    check("conformance: attempt ids are unique per adapter call", new Set(all.filter((r) => r.attempt_id).map((r) => r.attempt_id)).size === all.filter((r) => r.attempt_id).length, null);
    check("conformance: indexer operations are explicitly unsupported on the simulator", all.filter((r) => r.detail === "operation_not_implemented").every((r) => r.error === "unsupported") && all.some((r) => r.detail === "operation_not_implemented"), null);
    let threw = null;
    try { defineAdapter({ endpointId: "stub" }, { head: async () => ({}), sendRawTransaction: async () => ({}) }); } catch (e) { threw = e; }
    check("registering a write operation fails at load time", threw?.code === "adapter_operation_not_allowed" && threw.operations.includes("sendRawTransaction"), threw?.message);
  }

  // ------------------------------- #205 conformance kit, unchanged (PR #307)
  {
    const ifacePath = path.join(root, "worker/lib/chain/interface.js");
    const kitPath = path.join(here, "chain-conformance.mjs");
    if (fs.existsSync(ifacePath) && fs.existsSync(kitPath)) {
      const iface = await import(pathToFileURL(ifacePath).href);
      const { runConformance } = await import(pathToFileURL(kitPath).href);
      const { createSimulator205Adapter } = await import("./sim/adapter-205.mjs");
      const record = (rs) => { for (const r of rs) check("#205 kit — " + r.name, r.ok, r.detail); };

      const chain = evmScript("kit");
      const ep = createEndpoint(chain, { id: "sim-kit" });
      const dead = createEndpoint(chain, { id: "sim-kit", connected: false });
      const b5 = chain.blockByNumber(5);
      record(await runConformance({
        name: "simulator (evm)",
        adapter: createSimulator205Adapter(iface, ep, { expected: expectedOf(chain) }),
        failing: createSimulator205Adapter(iface, dead, { expected: expectedOf(chain) }),
        fixture: {
          network: expectedOf(chain),
          head: { number: chain.head.number, hash: chain.head.hash },
          finalized: { number: 6, hash: chain.blockByNumber(6).hash },
          block: { number: 5, hash: b5.hash, parentHash: b5.parentHash },
          account: { address: B, balanceAtBlock: "10", nonceAtBlock: 0, atBlock: 5 },
          logs: { fromBlock: 1, toBlock: 10, count: 4 },
          transaction: { hash: chain.transactions(2)[0].hash, block: 2, index: 0, logs: 1 },
        },
      }));

      const u = createChain({ profile: "utxo", seed: "kit-u", confirmations: 2 });
      u.fund("addr-a", 900n).advance(1); u.pay("addr-a", "addr-b", 300n).advance(4);
      const ub = u.blockByNumber(3);
      record(await runConformance({
        name: "simulator (utxo)",
        adapter: createSimulator205Adapter(iface, createEndpoint(u, { id: "sim-kit-u" }), { expected: expectedOf(u) }),
        failing: createSimulator205Adapter(iface, createEndpoint(u, { id: "sim-kit-u", connected: false }), { expected: expectedOf(u) }),
        fixture: {
          network: expectedOf(u),
          head: { number: u.head.number, hash: u.head.hash },
          finalized: { number: u.finalizedNumber, hash: u.blockByNumber(u.finalizedNumber).hash },
          block: { number: 3, hash: ub.hash, parentHash: ub.parentHash },
        },
      }));

      // #206: same seed + script + controlled clock + seeded attempt ids → byte-identical
      // results through the production interface (not only through the test double).
      const replayRun = async () => {
        const c = evmScript("determinism");
        let n = 0;
        const a = createSimulator205Adapter(iface, createEndpoint(c, { id: "sim-det" }), {
          expected: expectedOf(c), attemptId: () => "att_det_" + (++n),
        });
        const out = [];
        out.push(await a.getHead({ tag: "latest" }));
        out.push(await a.getHead({ tag: "finalized" }));
        for (const b of [3, 5, 7]) out.push(await a.getBalanceAt({ address: B, block: b }));
        out.push(await a.getLogs({ fromBlock: 1, toBlock: 10 }));
        return JSON.stringify(out);
      };
      const r1 = await replayRun(), r2 = await replayRun();
      check("#206 determinism: two runs through worker/lib/chain/interface.js with one seed, script, clock and id source are byte-identical",
        r1 === r2 && r1.includes('"ok":true'), { r1: r1.slice(0, 300), r2: r2.slice(0, 300) });
      check("#206 determinism: without an injected id source, attempt ids still default to the interface's own generator",
        /"attemptId":"att_[0-9a-z]+_[0-9a-z]+"/.test(JSON.stringify(await createSimulator205Adapter(iface, createEndpoint(chain, { id: "sim-def" }), { expected: expectedOf(chain) }).getHead({ tag: "latest" }))));

      // Endpoint behaviours through the real interface: closed-set codes, no value
      const via = (opts) => createSimulator205Adapter(iface, createEndpoint(chain, { id: "sim-b", ...opts }), { expected: expectedOf(chain), timeoutMs: 5000 });
      const cases = [
        ["wrong genesis", via({ wrongNetwork: true }), "getHead", { tag: "latest" }, "wrong_network"],
        ["disconnected", via({ connected: false }), "getBalanceAt", { address: B, block: 5 }, "unavailable"],
        ["rate limited", via({ errorRate: 1, errorKind: "rate_limited" }), "getHead", { tag: "latest" }, "rate_limited"],
        ["slow", via({ latencyMs: 9000 }), "getHead", { tag: "latest" }, "timeout"],
        ["pruned", via({ earliestBlock: 6 }), "getBalanceAt", { address: B, block: 3 }, "unavailable"],
        ["lagging, above its head", via({ lag: 4 }), "getBlock", { block: 9 }, "unavailable"],
        ["log range too large", via({ capabilities: { max_log_range: 2 } }), "getLogs", { fromBlock: 1, toBlock: 9 }, "range_too_large"],
        ["no finalized capability", via({ capabilities: { finalized_block: false } }), "getHead", { tag: "finalized" }, "unsupported"],
      ];
      for (const [label, a, op, req, code] of cases) {
        const r = await a[op](req);
        check(`#205 interface: ${label} → ${code}, no value`, !r.ok && r.error.code === code && !("value" in r), r);
      }
      const p = await via({})["getBalanceAt"]({ address: B, block: 6 }), q = await via({ id: "sim-c", lag: 2 })["getBalanceAt"]({ address: B, block: 6 });
      check("#205 interface: two endpoints agree at the same finalized block (value and hash)", p.ok && q.ok && p.value === q.value && p.block.hash === q.block.hash, { p, q });

      // #206: an exported dataset served through the interface answers like the simulator.
      // The same dataset, served as JSON-RPC, also drives the production gateway reader below.
      {
        const { exportDataset, createDatasetAdapter, datasetTransport, parity, DATASET_FORMAT } = await import("./sim/export-dataset.mjs");
        const ec = evmScript("export");
        const ds = exportDataset(ec, { addresses: [A, B, C] });
        const bytes = JSON.stringify(ds);
        check("#206 export: dataset is plain JSON in a named format, finalized range only",
          ds.format === DATASET_FORMAT && ds.finalized.number === ec.finalizedNumber && ds.blocks.length === ec.finalizedNumber + 1 &&
          ds.blocks.at(-1).hash === ec.blockByNumber(ec.finalizedNumber).hash && JSON.parse(bytes).blocks.length === ds.blocks.length, ds.finalized);
        check("#206 export: same seed and script give byte-identical datasets", JSON.stringify(exportDataset(evmScript("export"), { addresses: [A, B, C] })) === bytes, null);
        let beyond = null;
        try { exportDataset(ec, { toBlock: ec.head.number }); } catch (e) { beyond = e.message; }
        check("#206 export: refuses blocks above the finalized pointer", beyond === "export_beyond_finalized", beyond);
        const sim = createSimulator205Adapter(iface, createEndpoint(ec, { id: "sim-exp", capabilities: { archive: true } }), { expected: expectedOf(ec) });
        const rep = createDatasetAdapter(iface, JSON.parse(bytes));
        const data = (fn, arg) => fn === "balanceOf" ? "0x70a08231" + "0".repeat(24) + arg.slice(2) : fn === "totalSupply" ? "0x18160ddd" : "0x313ce567";
        const qs = [["identifyNetwork", {}], ["getHead", { tag: "finalized" }]];
        for (let n = 0; n <= ds.finalized.number; n++) {
          qs.push(["getBlock", { block: n }], ["getBlock", { blockHash: ds.blocks[n].hash }]);
          for (const who of [A, B, C]) qs.push(["getBalanceAt", { address: who, block: n }], ["getNonceAt", { address: who, block: n }],
            ["callAt", { to: ec.token.address, data: data("balanceOf", who), block: n }]);
          qs.push(["callAt", { to: ec.token.address, data: data("totalSupply"), block: n }], ["callAt", { to: ec.token.address, data: data("decimals"), block: n }]);
        }
        qs.push(["getLogs", { fromBlock: 0, toBlock: ds.finalized.number }], ["getLogs", { fromBlock: 2, toBlock: 4, address: ec.token.address }]);
        const par = await parity(sim, rep, qs);
        check(`#206 export: the replay adapter returns the simulator's values and block identity on ${par.compared} finalized reads`, par.equal && par.compared >= 90 && par.answered === par.compared, { answered: par.answered, diffs: par.diffs.slice(0, 3) });
        const miss = await rep.getBalanceAt({ address: "0x00000000000000000000000000000000000000d4", block: 3 });
        const above = await rep.getBlock({ block: ds.finalized.number + 1 });
        check("#206 export: a read the dataset cannot answer is unavailable, never a zero or empty value",
          !miss.ok && miss.error.code === "unavailable" && !("value" in miss) && !above.ok && above.error.code === "unavailable", [miss, above]);
        const bad = await parity(sim, createSimulator205Adapter(iface, createEndpoint(ec, { id: "sim-div", divergeFrom: 4, capabilities: { archive: true } }), { expected: expectedOf(ec) }), qs);
        check("#206 export: parity() reports a divergent source (it is not vacuous)", !bad.equal && bad.diffs.length > 0, bad.compared);
        // The managed gateway: strict reader (#787) over the HTTPS RPC adapter (#212), both production code.
        {
          const { createHttpsRpcAdapter } = await import("../worker/lib/chain/adapters/https-rpc.js");
          const { createStrictReader } = await import("../worker/lib/chain/strict-gateway.js");
          const sc = evmScript("export", "eip155:11155111");
          const sds = JSON.parse(JSON.stringify(exportDataset(sc, { addresses: [A, B, C] })));
          const managed = (dataset, expected = expectedOf(sc)) => {
            const transport = datasetTransport(dataset);
            const { adapter } = createHttpsRpcAdapter({ endpointId: "cf-gateway:sepolia", expected, transport });
            const reader = createStrictReader({ adapter, network: "sepolia", sleep: async () => {} });
            return { transport, reader, view: Object.fromEntries(Object.keys(iface.OPERATIONS).map((op) => [op, (req) => reader.read(op, req)])) };
          };
          const simS = createSimulator205Adapter(iface, createEndpoint(sc, { id: "sim-gw", capabilities: { archive: true } }), { expected: expectedOf(sc) });
          const shimEp = createEndpoint(sc, { id: "https-shim", capabilities: { archive: true } });
          const httpsFake = createHttpsRpcAdapter({ endpointId: "https-shim", expected: expectedOf(sc),
            transport: { send: async (b) => (Array.isArray(b) ? b.map((r) => handleRpc(shimEp, r)) : handleRpc(shimEp, b)) } }).adapter;
          const sq = qs.map(([op, r]) => [op, r.blockHash ? { blockHash: sds.blocks[ds.blocks.findIndex((b) => b.hash === r.blockHash)].hash } : r]);
          const gw = managed(sds);
          const mp = await parity(simS, gw.view, sq);
          check(`#206 managed gateway: ${mp.compared} finalized reads through the production adapter equal the simulator's`,
            mp.equal && mp.answered === mp.compared && mp.compared === qs.length, { answered: mp.answered, diffs: mp.diffs.slice(0, 3) });
          const hp = await parity(httpsFake, gw.view, sq);
          check(`#212 the scoped HTTPS adapter on the shim agrees with the managed gateway on the same ${hp.compared} reads`, hp.equal && hp.answered === hp.compared, { answered: hp.answered, diffs: hp.diffs.slice(0, 3) });
          check("#206 managed gateway: the reads really went over JSON-RPC, by read method", ["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getBalance", "eth_getTransactionCount", "eth_call", "eth_getLogs"].every((m) => gw.transport.seen.includes(m)), [...new Set(gw.transport.seen)]);
          // One changed value, block hash or missing log must show up, each at the reads it touches.
          for (const [name, edit, op] of [
            ["a token balance", (d) => { d.accounts[B].token_balance[4] = String(BigInt(d.accounts[B].token_balance[4]) + 1n); }, "callAt"],
            ["a nonce", (d) => { d.accounts[A].nonce[5] = 9; }, "getNonceAt"],
            ["a block hash", (d) => { d.blocks[3].hash = "0x" + "ab".repeat(32); }, "getBlock"],
            ["a missing log", (d) => { d.logs.pop(); }, "getLogs"],
          ]) {
            const d = JSON.parse(JSON.stringify(sds)); edit(d);
            const r = await parity(simS, managed(d).view, sq);
            check(`#206 managed gateway: ${name} that differs is reported`, !r.equal && r.diffs.some((x) => x.op === op), r.diffs.length);
          }
          const other = await managed(sds, { networkId: "eip155:11155111", genesisHash: "0x" + "cd".repeat(32) }).view.getBalanceAt({ address: A, block: 2 });
          check("#206 managed gateway: a dataset from another genesis serves no data", !other.ok && other.error.code === "wrong_network", other);
          const lost = await gw.view.getBalanceAt({ address: "0xd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4", block: 3 });
          const past = await gw.view.getBlock({ block: sds.finalized.number + 1 });
          check("#206 managed gateway: what the dataset lacks is an error, never a zero", !lost.ok && !("value" in lost) && !past.ok && !("value" in past), [lost, past]);
        }
        const u = createChain({ profile: "utxo", seed: "export-u", confirmations: 2 });
        u.fund("addr-a", 900n).advance(1); u.pay("addr-a", "addr-b", 300n).advance(4);
        const uds = exportDataset(u, { addresses: ["addr-a", "addr-b"] });
        const uRep = createDatasetAdapter(iface, uds);
        const uq = [["identifyNetwork", {}], ...[0, 1, 2, 3].flatMap((n) => [["getBlock", { block: n }], ["getBalanceAt", { address: "addr-a", block: n }], ["getBalanceAt", { address: "addr-b", block: n }]])];
        const uPar = await parity(createSimulator205Adapter(iface, createEndpoint(u, { id: "sim-exp-u", capabilities: { archive: true } }), { expected: expectedOf(u) }), uRep, uq);
        check("#206 export: the UTXO profile exports and replays too; calls, nonces and logs stay unsupported",
          uPar.equal && uPar.answered === uq.length && uds.token === null && uds.logs === null && !uRep.supports("callAt") && !uRep.supports("getLogs") && !uRep.supports("getNonceAt"), uPar.diffs.slice(0, 2));
      }
    } else {
      notApplicable("#205 conformance kit on the simulator adapter", "worker/lib/chain/interface.js and test/chain-conformance.mjs are on PR #307, not on this base");
    }
  }

  // ----------------------------------------------------------- non-EVM profile
  {
    const mk = () => {
      const c = createChain({ profile: "utxo", seed: "u1", confirmations: 3, clock: createClock(1_600_000_000) });
      c.fund("addr-a", 5000n).advance(1); c.pay("addr-a", "addr-b", 1200n).advance(1); c.advance(6);
      return c;
    };
    const u = mk(), u2 = mk();
    check("utxo: deterministic, bare-hex hashes (no 0x) and CAIP bip122 network id", u.hashes().join() === u2.hashes().join() && !u.head.hash.startsWith("0x") && /^[0-9a-f]{64}$/.test(u.head.hash) && u.networkId.startsWith("bip122:"), u.head.hash);
    check("utxo: finality is a confirmation depth (finalized = head − 3)", u.finalizedNumber === u.head.number - 3, { head: u.head.number, fin: u.finalizedNumber });
    const ep = createEndpoint(u, { id: "u-a" });
    const a = createSimulatorAdapter(ep, { expected: expectedOf(u) });
    const bal = await a.stateRead({ kind: "native_balance", address: "addr-a", at: { tag: "finalized" } });
    const balB = await a.stateRead({ kind: "native_balance", address: "addr-b", at: { number: 1 } });
    check("utxo: balance is the sum of unspent outputs at the block", bal.ok && bal.value === "3800" && balB.ok && balB.value === "0", { bal, balB });
    const call = await a.stateRead({ kind: "call", to: "x", fn: "totalSupply", at: { tag: "latest" } });
    const nonce = await a.stateRead({ kind: "nonce", address: "addr-a", at: { tag: "latest" } });
    const logs = await a.logs({ fromBlock: 1, toBlock: 2 });
    check("utxo: contract call, account nonce and logs are unsupported (not empty)", [call, nonce, logs].every((r) => !r.ok && r.error === "unsupported" && !("value" in r)), [call.detail, nonce.detail, logs.detail]);
    let refused = null;
    try { u.reorg(4); } catch (e) { refused = e; }
    const r = u.reorg(2);
    check("utxo: reorg within the confirmation depth succeeds; deeper is refused", refused?.code === "reorg_below_finalized" && r.fromNumber === u.head.number - 1, { refused: refused?.code, r });
    const f = createFollower({ sources: [a], dataset: headers, target: "finalized" });
    await f.step();
    check("utxo: the checkpoint follower runs on the non-EVM profile (headers dataset)", f.state.checkpoint.number === u.finalizedNumber && f.state.status === "advancing", f.state.checkpoint);
  }

  // -------------------------------------------------- checkpoint replay (follower)
  {
    // exactly-once reorg replay on an unfinalized follower
    const chain = evmScript();
    const { ad } = adapterFor(chain);
    const f = createFollower({ sources: [ad], target: "latest", tokenAddress: chain.token.address });
    await f.step();
    const fin = createFollower({ sources: [createSimulatorAdapter(createEndpoint(chain, { id: "sim-fin" }), { expected: expectedOf(chain) })], target: "finalized", tokenAddress: chain.token.address });
    await fin.step();
    const finHash = fin.snapshotHash();
    // block 11 carries a transfer that the reorg will orphan
    chain.transfer(C, B, 4n).advance(1);
    await f.step();
    const orphanKeys = [...f.state.observations.values()].filter((o) => o.number >= 9).map((o) => o.key);
    chain.reorg(3, [[{ type: "transfer", from: B, to: A, amount: 7n }], [{ type: "mint", to: B, amount: 3n }]]);
    await f.step();
    const obs = [...f.state.observations.values()];
    check("reorg: observations on replaced blocks are marked orphaned", orphanKeys.length === 1 && orphanKeys.every((k) => f.state.observations.get(k).status === "orphaned"), orphanKeys);
    check("reorg: each replacement observation applied exactly once", [...f.state.applyCount.values()].every((n) => n === 1) && obs.filter((o) => o.number >= 9 && o.status === "canonical").length === 2, Object.fromEntries(f.state.applyCount));
    check("reorg: the follower records depth and the common ancestor", f.state.reorgDepthMax === 3 && f.state.events.some((e) => e.type === "reorg" && e.ancestor === 8), f.state.events);
    const rep = await f.replayFrom(5);
    check("a second replay over the same range is a no-op", rep.changed === false && rep.applied === 0, rep);
    await fin.step();
    check("a finalized-target snapshot is unchanged by a reorg above finalized", fin.snapshotHash() === finHash && fin.state.checkpoint.number === 6, fin.features());
    const ftr = f.features();
    check("features after reorg match the chain's own token state", ftr.balances[A] === chain.tokenCall("balanceOf", [A], chain.head.number) && ftr.supply === chain.tokenCall("totalSupply", [], chain.head.number), ftr);

    // reorg deeper than policy halts
    const c2 = evmScript("deep");
    const f2 = createFollower({ sources: [adapterFor(c2).ad], target: "latest", maxReorgDepth: 2, tokenAddress: c2.token.address });
    await f2.step();
    c2.reorg(4);
    const s2 = await f2.step();
    check("a reorg deeper than the configured depth halts and reports", s2.status === "halted" && f2.state.events.some((e) => e.type === "halt" && e.reason === "reorg_too_deep"), f2.state.events);

    // disconnect with failover and failback: lineage, no gap or overlap, same features
    const mkPair = (seed) => {
      const c = evmScript(seed);
      const p = createEndpoint(c, { id: "primary" }), s = createEndpoint(c, { id: "standby" });
      return { c, p, s, ap: createSimulatorAdapter(p, { expected: expectedOf(c) }), as: createSimulatorAdapter(s, { expected: expectedOf(c) }) };
    };
    const clean = mkPair("lin");
    const fc = createFollower({ sources: [clean.ap, clean.as], target: "finalized", tokenAddress: clean.c.token.address });
    const run = mkPair("lin");
    const fr = createFollower({ sources: [run.ap, run.as], target: "finalized", tokenAddress: run.c.token.address });
    for (const x of [clean, run]) { x.c.advance(4); x.c.finalize(10); }
    await fc.step(); await fr.step({ maxBlocks: 4 });
    run.p.disconnect();
    await fr.step({ maxBlocks: 3 });
    run.p.reconnect();
    await fr.step();
    const lin = fr.lineage();
    const contiguous = lin.every((r, i) => i === 0 ? r.from === 1 : r.from === lin[i - 1].to + 1) && lin[lin.length - 1].to === 10;
    check("disconnect: failover to standby then failback to primary, recorded", ["start", "failover", "failback"].every((t) => fr.state.events.some((e) => e.type === t)), fr.state.events.map((e) => e.type));
    check("disconnect: canonical block ranges have no gap and no overlap", contiguous && lin.map((r) => r.endpoint_id).join() === "primary,standby,primary", lin);
    check("disconnect: every stored observation names the endpoint and attempt that supplied it", [...fr.state.observations.values()].every((o) => ["primary", "standby"].includes(o.endpoint_id) && o.attempt_id?.startsWith(o.endpoint_id + "#")), null);
    check("disconnect: final features equal an uninterrupted run", fr.snapshotHash() === fc.snapshotHash(), { run: fr.features(), clean: fc.features() });

    // a fallback that disagrees at the finalized checkpoint is refused
    const c3 = evmScript("div");
    const good = createEndpoint(c3, { id: "good" }), bad = createEndpoint(c3, { id: "bad", divergeFrom: 3 });
    const f3 = createFollower({ sources: [createSimulatorAdapter(good, { expected: expectedOf(c3) }), createSimulatorAdapter(bad, { expected: expectedOf(c3) })], target: "finalized", tokenAddress: c3.token.address });
    await f3.step({ maxBlocks: 4 });
    good.disconnect();
    const s3 = await f3.step();
    check("a fallback with a different hash at a finalized checkpoint is refused", f3.state.refused.get("bad") === "checkpoint_hash_mismatch_finalized" && s3.status === "no_eligible_source" && f3.state.checkpoint.number === 4, { refused: [...f3.state.refused], s3 });

    // a wrong-network source contributes zero observations
    const c4 = evmScript("wn");
    const f4 = createFollower({ sources: [createSimulatorAdapter(createEndpoint(c4, { id: "wn", wrongNetwork: true }), { expected: expectedOf(c4) }), createSimulatorAdapter(createEndpoint(c4, { id: "ok" }), { expected: expectedOf(c4) })], target: "finalized", tokenAddress: c4.token.address });
    await f4.step();
    check("a wrong-network source is refused and stores zero observations", f4.state.refused.get("wn") === "wrong_network" && [...f4.state.observations.values()].every((o) => o.endpoint_id === "ok") && f4.state.observations.size > 0, [...f4.state.refused]);
  }

  // ---------------------------------------------------------- registry profile
  {
    const chain = evmScript();
    const set = createEndpointSet(chain, [{ id: "sim-ok" }, { id: "sim-wrong", wrongNetwork: true }]);
    const reg = simulatorRegistry({ chain, endpoints: set });
    check("simulator registry rows: kind simulator, no credential, bind: locators only",
      reg.providers.every((p) => p.kind === "simulator" && p.credential_ref === null) &&
      reg.endpoints.every((e) => /^bind:SIM_[A-Za-z0-9_.:-]+$/.test(e.locator_ref)), reg.endpoints.map((e) => e.locator_ref));
    check("simulator registry: no value looks like a URL or a key", !/https?:|wss?:|apikey|api_key|secret|bearer/i.test(JSON.stringify(reg)), null);
    const libPath = path.join(root, "worker/lib/provider-registry.js");
    if (fs.existsSync(libPath)) {
      const lib = await import(pathToFileURL(libPath).href);
      const row = (id) => ({ chain: reg.chains[0], provider: reg.providers[0], endpoint: reg.endpoints.find((e) => e.id === id), capabilities: reg.capabilities.filter((c) => c.endpoint_id === id) });
      const prod = lib.routability(row("sim-ok"), ["latest_block", "logs"], {}, { profile: "production" });
      const test = lib.routability(row("sim-ok"), ["latest_block", "logs"], {}, { profile: "test" });
      const wrong = lib.routability(row("sim-wrong"), ["latest_block"], {}, { profile: "test" });
      check("#204 routability: a simulator endpoint is never routable in production", !prod.ok && prod.reasons.includes("simulator_in_production"), prod);
      check("#204 routability: the in-sync simulator is routable under a test profile", test.ok, test);
      check("#204 routability: the wrong-network simulator is refused (wrong_genesis)", !wrong.ok && wrong.reasons.includes("wrong_genesis"), wrong);
    } else {
      notApplicable("#204 routability of simulator rows", "worker/lib/provider-registry.js is on PR #270, not on this base");
    }
  }

  // ------------------------------------------- production-configuration guard
  {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    const workerFiles = walk(path.join(root, "worker")).filter((f) => /\.(m?js|ts)$/.test(f));
    const offenders = workerFiles.filter((f) => /from\s+["'][^"']*test\/sim|import\(["'][^"']*test\/sim|sim\/(chain|endpoints|adapter|rpc-shim)/.test(fs.readFileSync(f, "utf8")));
    check("no worker module imports the simulator (it cannot reach a public route)", offenders.length === 0, offenders.map((f) => path.relative(root, f)));
    const wr = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
    const main = (wr.match(/"main"\s*:\s*"([^"]+)"/) || [])[1];
    check("the Worker entry point is outside test/", main && !main.startsWith("test/") && !/test\/sim/.test(wr), main);
  }

  // ------------------------------------------------------------- JSON-RPC shim
  {
    const chain = evmScript();
    const ep = createEndpoint(chain, { id: "rpc" });
    const call = (method, params) => handleRpc(ep, { jsonrpc: "2.0", id: 1, method, params });
    check("rpc: eth_chainId from the CAIP network id", call("eth_chainId").result === "0x7a69", call("eth_chainId"));
    check("rpc: eth_getBalance at the finalized tag", call("eth_getBalance", [B, "finalized"]).result === "0xa", call("eth_getBalance", [B, "finalized"]));
    const bal = call("eth_call", [{ to: chain.token.address, data: "0x70a08231" + "0".repeat(24) + C.slice(2) }, "latest"]);
    check("rpc: eth_call balanceOf decodes to the token model", BigInt(bal.result) === 25n, bal);
    const logs = call("eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x6", address: chain.token.address }]);
    check("rpc: eth_getLogs returns Transfer logs with block hashes", logs.result.length === 3 && logs.result.every((l) => l.blockHash.startsWith("0x") && l.topics.length === 3), logs);
    const writes = ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "personal_sign", "eth_subscribe", "debug_traceTransaction", "admin_addPeer", "miner_start"];
    check("rpc: every write, sign, subscribe, debug and admin method is refused", writes.every((m) => call(m, []).error?.code === -32601), writes.map((m) => call(m, []).error?.code));
    const srv = await serve(ep);
    try {
      const res = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_blockNumber" }) });
      const j = await res.json();
      check("rpc shim over loopback HTTP answers eth_blockNumber", j.result === "0xa" && new URL(srv.url).hostname === "127.0.0.1", j);
      ep.disconnect();
      let dropped = false;
      try { await fetch(srv.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "eth_blockNumber" }) }); } catch { dropped = true; }
      check("rpc shim: a disconnected endpoint drops the connection", dropped, null);
    } finally { await srv.close(); }
  }

  // ------------------------------------ #206: a scenario is documented in one page
  {
    const doc = fs.readFileSync(path.join(root, "docs/dev/fixture-chain.md"), "utf8");
    const lines = doc.split("\n");
    const start = lines.findIndex((l) => l.startsWith("## Writing a scenario"));
    const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
    const section = lines.slice(start, end);
    const PAGE_LINES = 60;
    check(`#206 docs: "Writing a scenario" fits on one page (${section.length} ≤ ${PAGE_LINES} lines)`, start >= 0 && end > start && section.length <= PAGE_LINES, section.length);
    const code = (section.join("\n").match(/```js\n([\s\S]*?)```/) || [])[1];
    let ran = null;
    if (code) {
      const os = await import("node:os");
      const abs = (rel) => pathToFileURL(path.join(here, rel)).href;
      const src = code.replace(/from "(\.\.?\/[^"]+)"/g, (_m, rel) => `from "${abs(rel)}"`) + "\nexport { r, fin, chain, primary, standby };\n";
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-chain-doc-"));
      const file = path.join(dir, "scenario.mjs");
      fs.writeFileSync(file, src);
      try { ran = await import(pathToFileURL(file).href); } catch (e) { ran = { error: String(e && e.message) }; }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    check("#206 docs: the scenario's code block runs as written and gives the values its comments state",
      ran && !ran.error && ran.r.ok && ran.r.value === "120" && ran.r.block.number === 4 && ran.r.endpointId === "primary" &&
      ran.fin.finality === "finalized" && ran.chain.reorgCount === 1 && ran.primary.state() === "in-sync" && ran.standby.state() === "lagging", ran && (ran.error || ran.r));
  }

  check("no outbound (non-loopback) network request was attempted", outbound.length === 0, outbound);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed` + (notYet.length ? `, ${notYet.length} not applicable yet: ${notYet.join("; ")}` : ""));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
