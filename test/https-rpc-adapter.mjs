// Scoped HTTPS RPC adapter (#212): offline tests against the fixture-chain
// JSON-RPC shim (#206, test/sim/rpc-shim.mjs) on 127.0.0.1. No real endpoint
// is contacted; outbound fetch to any non-loopback host fails the run.
import * as iface from "../worker/lib/chain/interface.js";
import { createRouter } from "../worker/lib/chain/router.js";
import {
  createHttpsRpcAdapter, egressTransport, rpcErrorCode, TransportError, READ_METHODS,
  compatProfile, compatSignInBinding, createCompatAdapter, compatEthCall, COMPAT_PROVIDERS,
} from "../worker/lib/chain/adapters/https-rpc.js";
import { rpcCall } from "../worker/lib/chain/egress.js";
import { ethCall as legacyEthCall } from "../worker/lib/providers.js";
import { CHAINS_BY_CHAINID } from "../worker/lib/chains.js";
import { D1 } from "./d1.mjs";
import { readFileSync } from "node:fs";
import { runConformance } from "./chain-conformance.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { simulatorRegistry } from "./sim/registry-profile.mjs";
import { serve } from "./sim/rpc-shim.mjs";
import { randomBytes } from "node:crypto";

const results = [];
const outputs = [];   // every detail (adapter envelopes, states) is scanned for leaks at the end
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  try { outputs.push(JSON.stringify(detail) ?? ""); } catch { outputs.push(String(detail)); }
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ---- outbound network disabled -------------------------------------------------
const realFetch = globalThis.fetch;
const outbound = [];
globalThis.fetch = (url, init) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") { outbound.push(u.hostname); return Promise.reject(new Error("outbound network disabled in this suite")); }
  return realFetch(url, init);
};

// A fake credential built at runtime (never a literal), sent in a header by the
// transport only. The adapter must never see or emit it.
const FAKE_CREDENTIAL = "fixture-" + randomBytes(12).toString("hex");
const logLines = [];

/** Loopback transport to a shim URL, the test stand-in for egress.rpcCall. */
function loopback(url, { mutate } = {}) {
  return {
    async send(body) {
      let res;
      try {
        res = await fetch(url, { method: "POST", redirect: "manual",
          headers: { "content-type": "application/json", authorization: "Bearer " + FAKE_CREDENTIAL }, body: JSON.stringify(body) });
      } catch (e) {
        logLines.push("transport failure for " + url + " with " + FAKE_CREDENTIAL);  // a careless log line the adapter must not echo
        throw new TransportError("unavailable", "upstream_unreachable");
      }
      if (res.status >= 300 && res.status < 400) throw new TransportError("unavailable", "redirect_refused");
      const j = await res.json();
      return mutate ? mutate(j) : j;
    },
  };
}

// ---- fixture chain ---------------------------------------------------------------
const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20), C = "0x" + "cc".repeat(20);
const chain = createChain({ profile: "evm", seed: "https-rpc-212", confirmations: 4 });
chain.fund(A, 1_000n); chain.advance(1);
chain.mint(A, 500n); chain.mint(B, 300n); chain.advance(1);
chain.pay(A, C, 100n); chain.advance(1);
chain.transfer(A, C, 50n); chain.advance(1);
chain.transfer(B, C, 40n); chain.advance(1);
chain.advance(10);
chain.finalize(chain.head.number - 4);
const token = chain.token.address;
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const finalized = chain.finalizedNumber;

const servers = [];
async function shimFor(opts) {
  const ep = createEndpoint(chain, opts);
  const srv = await serve(ep);
  servers.push(srv);
  return { ep, srv };
}
const make = (srv, opts = {}) => createHttpsRpcAdapter({
  endpointId: opts.endpointId || "https-a", expected, transport: opts.transport || loopback(srv.url, opts),
  clock: () => chain.clock.now() * 1000, ...opts,
});

try {
  // ------------------------------------------------------------- conformance kit (#205)
  {
    const { srv } = await shimFor({ id: "kit" });
    const dead = await shimFor({ id: "kit-dead", connected: false });
    const b5 = chain.blockByNumber(5);
    const { adapter } = make(srv, { readClass: "interactive" });
    const { adapter: failing } = make(dead.srv, { readClass: "interactive" });
    // Account and log values come from the simulator adapter over the same chain
    // (an independent decoding path), so the kit compares https-rpc against it.
    const simTruth = createSimulator205Adapter(iface, createEndpoint(chain, { id: "truth" }), { expected });
    const tb = await simTruth.getBalanceAt({ address: A, block: 5 });
    const tn = await simTruth.getNonceAt({ address: A, block: 5 });
    const tl = await simTruth.getLogs({ fromBlock: 1, toBlock: finalized });
    if (!tl.ok) console.log("truth logs", JSON.stringify(tl));
    const kit = await runConformance({
      name: "https-rpc (interactive)", adapter, failing,
      fixture: {
        network: expected,
        head: { number: chain.head.number, hash: chain.head.hash },
        finalized: { number: finalized, hash: chain.blockByNumber(finalized).hash },
        block: { number: 5, hash: b5.hash, parentHash: b5.parentHash },
        account: { address: A, balanceAtBlock: tb.value, nonceAtBlock: tn.value, atBlock: 5 },
        transaction: { hash: chain.transactions(2)[0].hash, block: 2, index: 0, logs: 1 },
        logs: { fromBlock: 1, toBlock: finalized, count: tl.ok ? tl.value.length : -1 },
      },
    });
    for (const r of kit) check("#205 kit — " + r.name, r.ok, r.detail);
    check("kit ground truth is non-trivial (A has a balance, a nonce and transfer logs)", tb.ok && tb.value !== "0" && tn.ok && tn.value > 0 && tl.ok && tl.value.length >= 2, { tb, tn, tl });
  }

  // ------------------------------------------------------------- method allowlist
  {
    check("the allowlist holds read methods only", READ_METHODS.every((m) => /^eth_(chainId$|blockNumber$|get|call$|gasPrice$|maxPriorityFeePerGas$)/.test(m)) && !READ_METHODS.some((m) => /send|sign|debug|admin|personal|subscribe/.test(m)), READ_METHODS);
    const seen = [];
    const { srv } = await shimFor({ id: "allow" });
    const inner = loopback(srv.url);
    const spy = { send: (b) => { for (const r of [].concat(b)) seen.push(r.method); return inner.send(b); } };
    const { adapter, control } = make(srv, { transport: spy, readClass: "interactive" });
    await control.probeCapabilities();
    for (const op of Object.keys(iface.OPERATIONS)) {
      const req = op === "getHead" ? { tag: "latest" } : op === "getLogs" ? { fromBlock: 1, toBlock: 3 } : op === "getBlock" || op === "getBlockTransactions" ? { block: 3 }
        : op === "getTransaction" || op === "getReceipt" ? { hash: chain.transactions(3)[0].hash }
        : op === "callAt" ? { to: token || A, data: "0x18160ddd", block: 3 } : { address: A, block: 3 };
      await adapter[op](req);
    }
    check("every method sent by every operation and probe is on the allowlist", seen.length > 10 && seen.every((m) => READ_METHODS.includes(m)), [...new Set(seen)]);
    const src = (await import("node:fs")).readFileSync(new URL("../worker/lib/chain/adapters/https-rpc.js", import.meta.url), "utf8");
    const literal = [...src.matchAll(/(?:call\(|method: )"([a-z]+_[A-Za-z]+)"/g)].map((m) => m[1]);
    check("static: every method literal the module sends is on the allowlist (the runtime guard is defence in depth)", literal.length >= 8 && literal.every((m) => READ_METHODS.includes(m)), literal);
    check("the adapter object exposes only the typed operations (no raw call/send)", !("send" in adapter) && !("call" in adapter) && !("rpc" in adapter), Object.keys(adapter));
    check("index operations are not implemented over plain RPC → unsupported", !(await adapter.indexTransfers({ address: A }, {})).ok, null);
  }

  // ------------------------------------------------------------- identity gate
  {
    const wrong = await shimFor({ id: "wrong", wrongNetwork: true });
    const { adapter, control } = make(wrong.srv);
    const before = wrong.ep.stats.byOp;
    const bal = await adapter.getBalanceAt({ address: A, block: 3 });
    const after = wrong.ep.stats.byOp;
    check("different genesis: refused as wrong_network (wrong_genesis) before any data read", !bal.ok && bal.error.code === "wrong_network" && bal.error.detail === "wrong_genesis", bal);
    check("different genesis: the node was never asked for a balance", !after.nativeBalance && !before.nativeBalance, after);
    check("different genesis: endpoint state is wrong-network", control.state === "wrong-network", control.state);
    const again = await adapter.getHead({ tag: "latest" });
    const n = wrong.ep.stats.requests;
    const third = await adapter.getBlock({ block: 1 });
    check("wrong-network stays quarantined: later reads refused without a request", !again.ok && again.error.code === "wrong_network" && !third.ok && wrong.ep.stats.requests === n, { again, n, now: wrong.ep.stats.requests });

    const otherId = await shimFor({ id: "wrong-id", wrongNetwork: { networkId: "eip155:999" } });
    const r = await make(otherId.srv).adapter.getHead({ tag: "latest" });
    check("different chain id: refused as wrong_network (wrong_network_id)", !r.ok && r.error.code === "wrong_network" && r.error.detail === "wrong_network_id", r);

    // periodic re-verification and re-verify after a transport failure
    const ok = await shimFor({ id: "reverify" });
    let t = 0;
    const { adapter: a2, control: c2 } = make(ok.srv, { clock: () => t, reverifyMs: 1000, readClass: "interactive" });
    await a2.getHead({ tag: "latest" }); const n1 = c2.usage.byMethod.eth_chainId;
    await a2.getHead({ tag: "latest" }); const n2 = c2.usage.byMethod.eth_chainId;
    t = 1500; await a2.getHead({ tag: "latest" }); const n3 = c2.usage.byMethod.eth_chainId;
    check("identity verified on first use, not on every read, and again after the interval", n1 === 1 && n2 === 1 && n3 === 2, { n1, n2, n3 });
    ok.ep.disconnect();
    const down = await a2.getHead({ tag: "latest" });
    ok.ep.reconnect();
    const up = await a2.getHead({ tag: "latest" });
    check("transport failure → unavailable, then identity re-verified before the next read", !down.ok && down.error.code === "unavailable" && up.ok && c2.usage.byMethod.eth_chainId === 3, { down, n: c2.usage.byMethod.eth_chainId });
  }

  // ------------------------------------------------------------- capability probes
  {
    const full = await shimFor({ id: "caps-full", capabilities: { max_log_range: 1000 } });
    const { control } = make(full.srv);
    const p = await control.probeCapabilities();
    check("probes on a full node: finalized, state, archive, logs and batch all verified",
      p.capabilities.finalized_block && p.capabilities.state_at_block && p.capabilities.archive && p.capabilities.logs && p.capabilities.batch && control.state === "verified", p);
    const rows = control.capabilityRows();
    check("probe results become #204 capability rows marked verified with verified_at", rows.every((r) => r.state === "verified" && r.verified_at != null) && rows.length === 5, rows);

    const noFin = await shimFor({ id: "caps-nofin", capabilities: { finalized_block: false } });
    const nf = make(noFin.srv);
    const pn = await nf.control.probeCapabilities({ required: ["finalized_block"] });
    check("no finalized tag: finalized_block not verified, endpoint capability-missing", pn.capabilities.finalized_block === false && pn.missing.includes("finalized_block") && nf.control.state === "capability-missing", pn);
    check("no finalized tag: its capability row is not_offered (never routable for finalized reads)", nf.control.capabilityRows().find((r) => r.capability === "finalized_block").state === "not_offered", null);
    const pub = await nf.adapter.getBalanceAt({ address: A, block: 3 });
    check("no finalized tag: a published read cannot be pinned → refused (beyond_finalized)", !pub.ok && pub.error.detail === "beyond_finalized", pub);

    const pruned = await shimFor({ id: "caps-pruned", capabilities: { archive: false, recent_window: 4 } });
    const pr = make(pruned.srv, { readClass: "interactive", recentWindow: 4 });
    const pp = await pr.control.probeCapabilities();
    check("pruned node: archive probe fails → archive not verified", pp.capabilities.archive === false && pp.capabilities.state_at_block === true, pp);
    const nb = pruned.ep.stats.byOp.nativeBalance || 0;
    const old = await pr.adapter.getBalanceAt({ address: A, block: 2 });
    check("pruned node cannot serve an archival read (refused no_archive, no balance request sent)", !old.ok && old.error.detail === "no_archive" && (pruned.ep.stats.byOp.nativeBalance || 0) === nb, { old, byOp: pruned.ep.stats.byOp });
    const recent = await pr.adapter.getBalanceAt({ address: A, block: chain.head.number - 1 });
    check("pruned node still serves a recent state read", recent.ok, recent);

    const small = await shimFor({ id: "caps-small", capabilities: { max_log_range: 5 } });
    const sm = make(small.srv, { readClass: "interactive" });
    const ps = await sm.control.probeCapabilities();
    check("small log range: the probe records the widest accepted span (≤ 5)", ps.capabilities.logs && ps.capabilities.max_log_range <= 5 && ps.capabilities.max_log_range >= 1, ps.capabilities);
    const nl = small.ep.stats.byOp.logs || 0;
    const wide = await sm.adapter.getLogs({ fromBlock: 0, toBlock: 12 });
    check("a log query wider than the verified range is refused range_too_large before sending", !wide.ok && wide.error.code === "range_too_large" && (small.ep.stats.byOp.logs || 0) === nl, wide);
    const unprobed = make(small.srv, { readClass: "interactive" }).adapter;
    const wide2 = await unprobed.getLogs({ fromBlock: 0, toBlock: 12 });
    check("unprobed adapter: the node's range error maps to range_too_large (not a value)", !wide2.ok && wide2.error.code === "range_too_large", wide2);

    const nobatch = make(full.srv, { budget: { batchMax: 1 } });
    const pb = await nobatch.control.probeCapabilities();
    check("batch disabled by the registry (batchMax 1): batch not verified, identity still verified one call at a time", pb.capabilities.batch === false && nobatch.control.state === "verified", pb.capabilities);
  }

  // ------------------------------------------------------------- budgets and fallback
  {
    const { ep, srv } = await shimFor({ id: "budget" });
    const ceiling = 9;
    const { adapter, control } = make(srv, { readClass: "interactive", budget: { dailyCeiling: ceiling } });
    const out = [];
    for (let i = 0; i < 12; i++) out.push(await adapter.getBalanceAt({ address: A, block: 3 }));
    const limited = out.filter((r) => !r.ok);
    check("daily ceiling: once exhausted reads return rate_limited", limited.length > 0 && limited.every((r) => r.error.code === "rate_limited" && r.error.detail === "daily_ceiling"), limited.map((r) => r.error));
    check("daily ceiling: the request count never exceeds the ceiling (adapter count and node count)", control.usage.count <= ceiling && ep.stats.requests <= ceiling, { usage: control.usage, node: ep.stats.requests });
    check("daily ceiling: refused requests are counted for cost tracking", control.usage.refused > 0 && control.state === "rate-limited", control.usage);
    // Router fallback: the https endpoint is first by priority, the simulator second.
    const fallback = createEndpoint(chain, { id: "sim-fallback" });
    // registry rows are built from separate views so building them sends nothing to the https node
    const reg = simulatorRegistry({ chainId: "sim", chain, endpoints: [createEndpoint(chain, { id: "budget" }), createEndpoint(chain, { id: "sim-fallback" })], enrollment: { budget: { priority: 1 }, "sim-fallback": { priority: 20 } } });
    reg.providers.push({ id: "prov_https_fixture", name: "HTTPS fixture", kind: "https_rpc", owner_class: "third_party", licence_id: null, credential_ref: "cred_fixture", status: "active", version: 1, created_at: 0, updated_at: 0 });
    reg.endpoints.find((e) => e.id === "budget").provider_id = "prov_https_fixture";
    const router = createRouter({ registry: reg, profile: "fixture", adapters: {
      budget: adapter, "sim-fallback": createSimulator205Adapter(iface, fallback, { expected }),
    } });
    const r = await router.read("sim", "getBalanceAt", { address: A, block: 3 });
    check("budget exhausted → rate_limited is retryable → router serves from the fallback", r.ok && r.endpointId === "sim-fallback" && r.routing.outcome === "served_by_fallback" && r.routing.attempts[0].code === "rate_limited", r.routing);
    check("after fallback the https node count is still within the ceiling", ep.stats.requests <= ceiling, ep.stats.requests);
    let day = 0;
    const daily = createHttpsRpcAdapter({ endpointId: "budget-day", expected, transport: loopback(srv.url), readClass: "interactive",
      budget: { dailyCeiling: 3 }, clock: () => day });
    const d1 = [await daily.adapter.getHead({ tag: "latest" }), await daily.adapter.getHead({ tag: "latest" })];
    day = 86_400_000;
    const d2 = await daily.adapter.getHead({ tag: "latest" });
    check("the ceiling is per UTC day: exhausted on day 0, served again on day 1", d1[0].ok && !d1[1].ok && d1[1].error.code === "rate_limited" && d2.ok, { d1, d2 });

    const rl = await shimFor({ id: "rl", errorRate: 1, errorKind: "rate_limited" });
    const rr = await make(rl.srv, { readClass: "interactive" }).adapter.getHead({ tag: "latest" });
    check("a node answering 429 → rate_limited (retryable), not unavailable", !rr.ok && rr.error.code === "rate_limited", rr);

    // Capability probes spend the same budget as reads and stop at its ceiling (#212).
    // Calls are counted on the wire (the shim's own counter also counts its
    // internal tag lookups).
    const counting = (url) => { const t = loopback(url); const c = { sent: 0, send(b) { c.sent += Array.isArray(b) ? b.length : 1; return t.send(b); } }; return c; };
    const full = await shimFor({ id: "probe-cost" });
    const fullT = counting(full.srv.url);
    const fullRun = make(full.srv, { transport: fullT, readClass: "interactive" });
    await fullRun.control.probeCapabilities();
    const probeCost = fullRun.control.usage.count;
    check("a capability probe is counted against the request budget, call for call", probeCost > 0 && probeCost === fullT.sent, { probeCost, sent: fullT.sent });
    const capped = await shimFor({ id: "probe-capped" });
    const cappedT = counting(capped.srv.url);
    const probeCeiling = probeCost - 2;
    const cappedRun = make(capped.srv, { transport: cappedT, readClass: "interactive", budget: { dailyCeiling: probeCeiling } });
    let probeErr = null;
    try { await cappedRun.control.probeCapabilities(); } catch (e) { probeErr = e; }
    check("a probe that would pass the daily ceiling stops with rate_limited", probeErr && probeErr.code === "rate_limited" && probeErr.detail === "daily_ceiling", probeErr);
    check("the probe never sends more than the ceiling to the node", cappedT.sent <= probeCeiling && cappedRun.control.usage.count <= probeCeiling && cappedRun.control.usage.refused > 0, { sent: cappedT.sent, usage: cappedRun.control.usage });
    check("a probe cut short records no verification time", cappedRun.control.capabilities.verified_at == null, cappedRun.control.capabilities);

    // ... and the same per-request timeout.
    const slowProbeT = { send: (b) => new Promise((res) => setTimeout(() => res(loopback(full.srv.url).send(b)), 300)) };
    const slowProbe = make(full.srv, { transport: slowProbeT, timeoutMs: 30, readClass: "interactive" });
    const t0 = Date.now();
    let slowErr = null;
    try { await slowProbe.control.probeCapabilities(); } catch (e) { slowErr = e; }
    const took = Date.now() - t0;
    check("a probe against a slow node fails with timeout instead of waiting", slowErr && slowErr.code === "timeout" && took < 300, { slowErr, took });
    check("a timed-out probe records no capability as verified", slowProbe.control.capabilities.verified_at == null, slowProbe.control.capabilities);
  }

  // ------------------------------------------------------------- read class pinning (#208)
  {
    const { srv } = await shimFor({ id: "pin" });
    const pub = make(srv, { readClass: "published" }).adapter;
    const inter = make(srv, { readClass: "interactive" }).adapter;
    const above = finalized + 2;
    const p1 = await pub.getBalanceAt({ address: A, block: above });
    const i1 = await inter.getBalanceAt({ address: A, block: above });
    check("published read above the finalized block is refused (beyond_finalized)", !p1.ok && p1.error.detail === "beyond_finalized", p1);
    check("interactive read above the finalized block is served, pinned to its block", i1.ok && i1.block.number === above, i1);
    const p2 = await pub.getBalanceAt({ address: A, block: finalized });
    check("published read at the finalized block is served", p2.ok && p2.block.number === finalized, p2);
    const byHash = await pub.getBalanceAt({ address: A, blockHash: chain.blockByNumber(3).hash });
    check("a read by block hash returns that block's identity", byHash.ok && byHash.block.number === 3 && byHash.block.hash === chain.blockByNumber(3).hash, byHash);
    const unknown = await pub.getBalanceAt({ address: A, blockHash: "0x" + "ee".repeat(32) });
    check("an unknown block hash → unavailable, never a zero balance", !unknown.ok && unknown.error.code === "unavailable" && !("value" in unknown), unknown);
  }

  // ------------------------------------------------------------- the block an answer names is the block it was read at
  {
    const h = (c) => "0x" + c.repeat(64), blk = (n, hash) => ({ number: "0x" + n.toString(16), hash, parentHash: h("0"), timestamp: "0x1" });
    const canon = blk(5, h("b")), orphan = blk(5, h("c")), to = "0x" + "11".repeat(20);
    const filters = [];
    // A node that still knows the replaced block by hash, as nodes do. `reorg` swaps block 5 during the state read.
    const node = ({ reorg = false, logs = [] } = {}) => {
      let at5 = canon;
      return { async send(r) {
        if (Array.isArray(r)) return Promise.all(r.map((x) => this.send(x)));
        const p = r.params, ok = (result) => ({ jsonrpc: "2.0", id: r.id, result });
        if (r.method === "eth_chainId") return ok("0x1");
        if (r.method === "eth_getBlockByNumber") return ok(p[0] === "0x0" ? blk(0, h("a")) : p[0] === "0x5" ? at5 : blk(9, h("d")));
        if (r.method === "eth_getBlockByHash") return ok([canon, orphan].find((b) => b.hash === p[0]) ?? null);
        if (r.method === "eth_getLogs") { filters.push(p[0]); return ok(logs); }
        if (reorg) at5 = orphan;
        return ok("0x64");
      } };
    };
    const on = (readClass, o) => createHttpsRpcAdapter({ endpointId: "fx", expected: { networkId: "eip155:1", genesisHash: h("a") }, transport: node(o), readClass }).adapter;
    const reads = [["getBalanceAt", { address: to }], ["getNonceAt", { address: to }], ["callAt", { to, data: "0x" }]];
    for (const readClass of ["published", "interactive"]) for (const [op, req] of reads) {
      const good = await on(readClass)[op]({ ...req, blockHash: canon.hash }), bad = await on(readClass)[op]({ ...req, blockHash: orphan.hash });
      check(`${readClass} ${op} at a replaced block's hash is refused, never the state of the block that took its place`, good.ok && good.block.hash === canon.hash && !bad.ok && bad.error.code === "unavailable" && bad.error.detail === "not_canonical", { good, bad });
    }
    const moved = await on("interactive", { reorg: true }).getBalanceAt({ address: to, block: 5 });
    check("an interactive read whose block is replaced while it runs is refused", !moved.ok && moved.error.detail === "reorged_during_read", moved);
    const fees = (gasPrice, tip, readClass = "interactive") => { const n = node(), asked = [], answer = { eth_gasPrice: gasPrice, eth_maxPriorityFeePerGas: tip }, send = n.send.bind(n);
      n.send = async (r) => { if (!Array.isArray(r)) asked.push(r.method); return answer[r.method] ? { jsonrpc: "2.0", id: r.id, ...answer[r.method] } : send(r); };
      return createHttpsRpcAdapter({ endpointId: "fx", expected: { networkId: "eip155:1", genesisHash: h("a") }, transport: n, readClass }).adapter.getFeeData({}).then((r) => ({ ...r, asked })); };
    const fee = await fees({ result: "0x59682f00" }, { result: "0x0" }), noTip = await fees({ result: "0x59682f00" }, { error: { code: -32601 } });
    check("a fee: decimal strings at the head read before it; a node without a priority fee gives null for it, and 0 stays 0",
      fee.ok && fee.value.gasPrice === "1500000000" && fee.value.maxPriorityFeePerGas === "0" && fee.block.number === 9 && fee.finality === "latest" && noTip.ok && noTip.value.maxPriorityFeePerGas === null, { fee, noTip });
    const odd = await Promise.all([{ result: "0x" }, { result: null }, { result: 5 }, { result: "1500000000" }, { result: "0xzz" }].flatMap((x) => [fees(x, { result: "0x1" }), fees({ result: "0x1" }, x)]));
    const down = await fees({ error: { code: -32000 } }, { result: "0x1" }), without = await fees({ error: { code: -32601 } }, { result: "0x1" }), published = await fees({ result: "0x1" }, { result: "0x1" }, "published");
    check("a fee that is empty, null, a number, decimal or no number is malformed, never 0; a failed one keeps its code",
      odd.every((r) => !r.ok && r.error.code === "malformed" && !("value" in r)) && down.error.code === "unavailable" && without.error.code === "unsupported", { odd, down, without });
    check("a published adapter gives no fee, and asks nothing: no final block holds one", !published.ok && published.error.code === "unsupported" && published.asked.length === 0, published);
    const hit = { blockNumber: "0x5", blockHash: h("b"), logIndex: "0x0", address: to, topics: [h("1")], data: "0x", transactionHash: h("f") };
    const [named, unnamed] = await Promise.all([hit, { ...hit, transactionHash: "0x1" }].map((l) => on("interactive", { logs: [l] }).getLogs({ fromBlock: 5, toBlock: 5 })));
    check("a log names its transaction when the node gives a whole hash", named.ok && named.value[0].transactionHash === h("f") && unnamed.ok && !("transactionHash" in unnamed.value[0]), { named, unnamed });
    const log = (o) => ({ blockNumber: "0x5", blockHash: h("b"), logIndex: "0x0", address: to, topics: [], data: "0x", ...o });
    const logs = (l) => on("published", { logs: [l] }).getLogs({ fromBlock: 4, toBlock: 5, address: to });
    const outside = await Promise.all([logs(log({ blockNumber: "0x3" })), logs(log({ blockNumber: "0x6" })), logs(log({ address: "0x" + "22".repeat(20) }))]);
    check("a log outside the asked range or address is malformed", (await logs(log())).ok && outside.every((r) => !r.ok && r.error.detail === "log_outside_request"), outside);
    const topics = [h("1"), null, h("2")], ask = (t) => on("published", { logs: [log({ topics: t })] }).getLogs({ fromBlock: 4, toBlock: 5, address: to, topics });
    const match = await ask([h("1"), h("9"), h("2")]), stray = await ask([h("1"), h("9"), h("3")]);
    check("the topic filter reaches the node as it was asked, and an event that does not match it is refused", match.ok && JSON.stringify(filters.at(-1).topics) === JSON.stringify(topics) && !("topics" in filters[0]) && !stray.ok && stray.error.detail === "log_outside_request", [filters.at(-1), stray]);
    const sent = filters.length, short = await on("published").getLogs({ fromBlock: 4, toBlock: 5, address: to, topics: ["0x1"] });
    check("a topic that is no 32-byte value is not sent to the node", !short.ok && short.error.detail === "topics" && filters.length === sent, short);
    const list = [[h("1").toUpperCase().replace("0X", "0x"), h("2")]], any = await on("published", { logs: [log({ topics: [h("2")] })] }).getLogs({ fromBlock: 4, toBlock: 5, address: to, topics: list });
    const asked = filters.length, wrong = await on("published").getLogs({ fromBlock: 4, toBlock: 5, address: to, topics: [[h("1"), "0x1"]] });
    check("a list of topics reaches the node as a list; one with a value that is no 32 bytes is not sent", any.ok && JSON.stringify(filters[asked - 1].topics) === JSON.stringify([[h("1"), h("2")]]) && !wrong.ok && filters.length === asked, [filters.at(-1), wrong]);
    const other = await logs(log({ blockHash: h("c") }));
    check("a log from another block than the one the answer names is refused", !other.ok && other.error.detail === "reorged_during_read", other);
  }

  // ------------------------------------------------------------- -32005 and the identity gate (#212)
  {
    // Node `a` answers one method with an error; the router may ask node `b`.
    const at = async (method, code, op, req) => {
      const nodes = {}, asked = [];
      for (const id of ["a", "b"]) {
        const { srv } = await shimFor({ id: "limit-" + id }), inner = loopback(srv.url);
        nodes[id] = make(srv, { endpointId: id, readClass: "interactive", transport: { async send(b) {
          if (id === "a" && !Array.isArray(b) && b.method === method) { asked.push(b.method); return { jsonrpc: "2.0", id: b.id, error: { code } }; }
          return inner.send(b);
        } } }).adapter;
      }
      const registry = simulatorRegistry({ chainId: "sim", chain, endpoints: ["a", "b"].map((id) => createEndpoint(chain, { id })) });
      return { asked, r: await createRouter({ registry, adapters: nodes, profile: "fixture" }).read("sim", op, req) };
    };
    const call = { to: token, data: "0x18160ddd", block: 5 };
    for (const [method, op, req] of [["eth_call", "callAt", call], ["eth_getBalance", "getBalanceAt", { address: A, block: 5 }], ["eth_getStorageAt", "getStorageAt", { address: A, slot: "0x" + "0".repeat(64), block: 5 }]]) {
      const { r, asked } = await at(method, -32005, op, req);
      check(`-32005 to ${method} is a request limit: the second node is asked and answers`, r.ok && asked.length === 1 && r.routing.outcome === "served_by_fallback" && r.routing.attempts[0].code === "rate_limited", r);
    }
    const logs = await at("eth_getLogs", -32005, "getLogs", { fromBlock: 1, toBlock: 5 });
    check("-32005 to eth_getLogs stays range_too_large, so the caller asks for a shorter range", !logs.r.ok && logs.r.error.code === "range_too_large" && logs.r.routing.attempts.length === 1, logs.r);
    check("rpcErrorCode without a method does not call it a range", rpcErrorCode({ code: -32005 }).code === "rate_limited" && rpcErrorCode({ code: -32005 }, "eth_getLogs").code === "range_too_large");

    const open = [];
    for (const op of Object.keys(iface.OPERATIONS)) {
      const { srv, ep } = await shimFor({ id: "gate-" + op, wrongNetwork: true }), { adapter } = make(srv, { readClass: "interactive" });
      if (!adapter.supports(op)) continue;
      const r = await adapter[op](op === "getLogs" ? { fromBlock: 1, toBlock: 3 } : { tag: "latest", address: A, to: token, data: "0x18160ddd", slot: "0x" + "0".repeat(64), hash: chain.transactions(3)[0].hash, block: 3 });
      if (r.ok || r.error.code !== "wrong_network" || Object.keys(ep.stats.byOp).some((k) => !["identity", "block"].includes(k)) || ep.stats.requests !== 2) open.push([op, r, ep.stats]);
    }
    check("every operation checks the network first: on a wrong one only the two identity calls are sent", open.length === 0, open);
  }

  // ------------------------------------------------------------- a revoked endpoint stays revoked (#212)
  {
    // Hold one answer, revoke while it is under way, then let it through or fail it.
    const late = async (held, run, { fail = false, before = null } = {}) => {
      const { srv } = await shimFor({ id: "late" }), inner = loopback(srv.url);
      let open, seen, hold = false, sent = 0;
      const gate = new Promise((r) => { open = r; }), reached = new Promise((r) => { seen = r; });
      const { adapter, control } = make(srv, { readClass: "interactive", transport: { async send(b) {
        sent++;
        if (hold && [].concat(b).some((q) => q.method === held)) { hold = false; seen(); await gate; if (fail) throw new TransportError("timeout", "timeout"); }
        return inner.send(b);
      } } });
      if (before) await before(adapter, control);
      hold = true;
      const going = run(adapter, control).then((r) => r, (e) => ({ ok: false, error: { code: e.code, detail: e.detail } }));
      await reached; control.revoke(); open();
      const r = await going, n = sent, next = await adapter.getHead({ tag: "latest" }), again = await control.verify().catch((e) => e);
      return { r, next, again, state: control.state, more: sent - n };
    };
    const bal = (a) => a.getBalanceAt({ address: A, block: 5 }), first = (a) => a.getHead({ tag: "latest" });
    for (const [name, held, run, opts] of [
      ["the identity check", "eth_chainId", bal], ["the identity check, which then fails", "eth_chainId", bal, { fail: true }], ["the read itself", "eth_getBalance", bal, { before: first }],
      ["the last block check", "eth_getBlockByNumber", bal, { before: first }], ["a read that then fails", "eth_getBalance", bal, { before: first, fail: true }],
      ["a capability check", "eth_getLogs", (_a, c) => c.probeCapabilities({ required: ["logs"] })], ["a repeated identity check", "eth_chainId", (_a, c) => c.verify(), { before: first }],
    ]) {
      const o = await late(held, run, opts);
      check(`a revoked endpoint stays revoked: revoked during ${name}`, o.r.ok === false && o.r.error.detail === "revoked" && !("value" in o.r) && o.state === "revoked" && o.next.error?.detail === "revoked" && o.again.detail === "revoked" && o.more === 0, o);
    }
  }

  // ------------------------------------------------------------- amounts and capability answers that cannot be read (#1885)
  {
    const h = (c) => "0x" + c.repeat(64), x = (n) => "0x" + n.toString(16), who = "0x" + "11".repeat(20);
    const blk = (n) => ({ number: x(n), hash: n ? "0x" + x(n).slice(2).padStart(64, "1") : h("a"), parentHash: h("0"), timestamp: "0x1" });
    // Head 12. `recent` answers a balance at the head, `old` any earlier one; both can change between probes.
    const node = (o) => {
      const now = { recent: "0x1", old: "0x1", logs: [], number: "0xc", down: false, ...o };
      const transport = { async send(r) {
        if (Array.isArray(r)) return Promise.all(r.map((q) => this.send(q)));
        const p = r.params, ok = (result) => ({ jsonrpc: "2.0", id: r.id, result });
        if (now.down && r.method === "eth_getLogs") throw new TransportError("unavailable", "upstream_unreachable");
        if (now.limited && r.method === "eth_getLogs") return { jsonrpc: "2.0", id: r.id, error: { code: 429 } };
        if (r.method === "eth_chainId") return ok("0x1");
        if (r.method === "eth_blockNumber") return ok(now.number);
        if (r.method === "eth_getLogs") return ok(now.logs);
        if (r.method === "eth_getBlockByNumber") return ok(blk(p[0] === "latest" || p[0] === "finalized" ? 12 : Number(p[0])));
        if (r.method === "eth_getBalance") return ok(p[1] === "0xc" ? now.recent : now.old);
        return ok("0x");
      } };
      return { now, ...createHttpsRpcAdapter({ endpointId: "fx", expected: { networkId: "eip155:1", genesisHash: h("a") }, transport }) };
    };
    const probe = (n) => n.control.probeCapabilities({ archiveBlock: 1, required: ["archive"] });
    const row = (n, c) => n.control.capabilityRows().find((r) => r.capability === c);
    const read = (n, block) => n.adapter.getBalanceAt({ address: who, block });
    const MAX = (1n << 256n) - 1n;
    for (const [given, amount] of [["0x0", "0"], ["0x1", "1"], ["0xAb", "171"], [x(MAX), String(MAX)]]) {
      const n = node({ recent: given, old: given }), p = await probe(n), r = await read(n, 5);
      check(`balance ${given.slice(0, 12)}: archive verified, and the amount is exact`, p.capabilities.archive && p.capabilities.archive_probe_block === 1 && !p.missing.length && n.control.state === "verified" && r.ok && r.value === amount, { p, r });
    }
    for (const given of [null, "0x", "", "0", 0, 5, true, {}, [], "0xzz", "1", "0x01", "0x00", "-0x1", "0x1 ", "0x1" + "0".repeat(64)]) {
      const label = JSON.stringify(given).slice(0, 14);
      const both = node({ recent: given, old: given }), old = node({ old: given }), recent = node({ recent: given });
      const [pb, po, pr] = [await probe(both), await probe(old), await probe(recent)];
      const r = await read(both, 5);
      check(`balance ${label}: malformed, never an amount`, !r.ok && r.error.code === "malformed" && !("value" in r), r);
      check(`balance ${label}: no state and no archive is verified`, [pb, pr].every((p) => p.capabilities.state_at_block === false) && [pb, po, pr].every((p) => p.capabilities.archive === false && p.capabilities.archive_probe_block === null && p.missing.join() === "archive")
        && [both, old, recent].every((n) => n.control.state === "capability-missing" && row(n, "archive").state !== "verified" && row(n, "archive").verified_at === null), [pb, po, pr]);
      check(`balance ${label} at an old block only: recent state stays verified, and the row says the archive check failed`, po.capabilities.state_at_block === true && row(old, "state_at_block").state === "verified" && row(old, "archive").state === "failed_verification" && (await read(old, 12)).ok, old.control.capabilityRows());
    }
    // A probe after a good one.
    const worse = node();
    await probe(worse);
    worse.now.old = "0x";
    const again = await probe(worse);
    check("a second probe with a malformed answer takes back what the first one verified", again.missing.join() === "archive" && row(worse, "archive").state === "failed_verification" && worse.control.state === "capability-missing", again);
    worse.now.old = "0x7";
    const healed = await probe(worse);
    check("once the answers can be read again, the next probe verifies them", !healed.missing.length && row(worse, "archive").state === "verified" && worse.control.state === "verified", healed);
    worse.now.down = true;
    const cut = await probe(worse).catch((e) => e);
    check("a probe that cannot finish leaves nothing verified from an earlier one", cut.code === "unavailable" && worse.control.capabilityRows().every((r) => r.state === "declared" && r.verified_at === null && r.max_log_range === null && r.earliest_block === null) && worse.control.capabilities.batch === null, worse.control.capabilityRows());
    worse.now.down = false;
    const after = await read(worse, 12);
    check("a read after that works, and does not make the required capability count as met", after.ok && worse.control.state === "capability-missing", { after, state: worse.control.state });
    const limited = node({ limited: true }), hit = await probe(limited).catch((e) => e), next = await read(limited, 12);
    check("the same after a probe that ran into a rate limit", hit.code === "rate_limited" && next.ok && limited.control.state === "capability-missing" && row(limited, "archive").state === "declared", { hit, state: limited.control.state });
    const logs = node({ logs: null }), pl = await logs.control.probeCapabilities({ required: ["logs"] });
    check("an eth_getLogs answer that is no list verifies no log range", pl.missing.join() === "logs" && pl.capabilities.max_log_range === null && row(logs, "logs").state === "failed_verification", pl);
    check("a batch whose answers are no numbers is not a verified batch", (await node({ number: null }).control.probeCapabilities()).capabilities.batch === false && (await node().control.probeCapabilities()).capabilities.batch === true, null);
    // Byte data keeps its own rule: empty is a valid answer there.
    const call = await node().adapter.callAt({ to: who, data: "0x", block: 5 }), code = await node().adapter.getCodeAt({ address: who, block: 5 });
    check("an empty eth_call result and an account without code stay valid answers", call.ok && call.value === "0x" && code.ok && code.value.none === true, { call, code });
    // A Transfer's amount is a word of data, not a quantity.
    const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", word = (n) => "0x" + n.toString(16).padStart(64, "0");
    const transfer = (data) => ({ blockNumber: "0x5", blockHash: blk(5).hash, logIndex: "0x0", address: who, topics: [TRANSFER, h("1"), h("2")], data });
    const ask = async (data, extra) => node({ logs: [transfer(data)] }).adapter.getLogs({ fromBlock: 5, toBlock: 5, ...extra });
    const [zero, some, empty, none] = [await ask(word(0)), await ask(word(300)), await ask("0x"), await ask(undefined)];
    check("a Transfer of 0 and of 300 give those amounts", zero.ok && zero.value[0].amount === "0" && some.ok && some.value[0].amount === "300" && !("topics" in some.value[0]), { zero, some });
    check("a Transfer without an amount is handed over as it came, not as 0; one without data is malformed", empty.ok && !("amount" in empty.value[0]) && empty.value[0].data === "0x" && empty.value[0].topics[0] === TRANSFER && !none.ok && none.error.code === "malformed", { empty, none });
    const filtered = await ask(word(300), { topics: [TRANSFER] }), stray = await ask(word(300), { topics: [TRANSFER, h("3")] });
    check("Transfers can be asked for by topic, and one that does not match is refused", filtered.ok && filtered.value[0].amount === "300" && !stray.ok && stray.error.detail === "log_outside_request", { filtered, stray });
  }

  // ------------------------------------------------------------- hostile transports
  {
    const { srv } = await shimFor({ id: "hostile" });
    const swapped = make(srv, { readClass: "interactive", mutate: (j) => (Array.isArray(j) ? j.map((r) => ({ ...r, id: r.id + 1000 })) : { ...j, id: j.id + 1000 }) });
    const s = await swapped.adapter.getHead({ tag: "latest" });
    check("a response to a different request id → malformed, never a value", !s.ok && s.error.code === "malformed" && s.error.detail === "response_id_mismatch", s);

    const slowT = { send: (b) => new Promise((res) => setTimeout(() => res(loopback(srv.url).send(b)), 200)) };
    const slow = make(srv, { transport: slowT, timeoutMs: 30, readClass: "interactive" });
    const sl = await slow.adapter.getHead({ tag: "latest" });
    check("a slow response past the timeout → timeout (retryable)", !sl.ok && sl.error.code === "timeout", sl);

    const garbage = make(srv, { transport: { send: (b) => ({ jsonrpc: "2.0", id: b.id ?? b[0].id, result: { number: "zz", hash: "x" } }) }, readClass: "interactive" });
    const g = await garbage.adapter.getHead({ tag: "latest" });
    check("a garbled result → malformed", !g.ok && g.error.code === "malformed", g);

    const chatty = make(srv, { transport: { send: (b) => ({ jsonrpc: "2.0", id: b.id ?? b[0].id, error: { code: -32000, message: "node https://node.invalid/v2/" + FAKE_CREDENTIAL + " failed" } }) }, readClass: "interactive" });
    const ch = await chatty.adapter.getHead({ tag: "latest" });
    check("an upstream error message (with URL and key) is dropped: detail is the numeric code only", !ch.ok && ch.error.code === "unavailable" && ch.error.detail === "rpc_-32000", ch);

    const throwsSync = make(srv, { transport: { send() { throw new Error("boom " + FAKE_CREDENTIAL); } } });
    const ts = await throwsSync.adapter.getHead({ tag: "latest" });
    check("a transport that throws synchronously → unavailable with code-only detail", !ts.ok && ts.error.code === "unavailable" && ts.error.detail === "transport", ts);
  }

  // ------------------------------------------------------------- egress transport mapping (#210)
  {
    const mk = (code, detail) => Object.assign(new Error("upstream said https://node.invalid/key/" + FAKE_CREDENTIAL), { code, detail });
    const cases = [
      [mk("redirect_refused", { endpoint_id: "e" }), "unavailable"],
      [mk("upstream_unreachable", { endpoint_id: "e" }), "unavailable"],
      [mk("upstream_malformed", { endpoint_id: "e" }), "malformed"],
      [mk("rate_exhausted", { endpoint_id: "e" }), "rate_limited"],
      [mk("concurrency_exhausted", { endpoint_id: "e" }), "rate_limited"],
      [mk("upstream_error", { endpoint_id: "e", status: 429 }), "rate_limited"],
      [mk("rpc_error", { endpoint_id: "e", rpc_code: -32005 }), "rate_limited"],
      [mk("rpc_error", { endpoint_id: "e", rpc_code: -32601 }), "unsupported"],
      [mk("unavailable", { endpoint_id: "e", reason: "credential_revoked" }), "unavailable"],
    ];
    for (const [e, want] of cases) {
      const t = egressTransport(async () => { throw e; }, {}, "e");
      const { adapter } = createHttpsRpcAdapter({ endpointId: "e", expected, transport: t, readClass: "interactive" });
      const r = await adapter.getHead({ tag: "latest" });
      check(`egress ${e.code}${e.detail.rpc_code ? "/" + e.detail.rpc_code : ""}${e.detail.status ? "/" + e.detail.status : ""} → ${want}`, !r.ok && r.error.code === want, r);
      logLines.push(JSON.stringify(r));
    }
    const calls = [];
    const ok = egressTransport(async (env, req) => { calls.push(req); return { ok: true, endpointId: req.endpointId, result: req.method === "eth_chainId" ? "0x" + Number(expected.networkId.slice(7)).toString(16) : { number: "0x0", hash: expected.genesisHash, parentHash: "0x" + "00".repeat(32), timestamp: "0x0" } }; }, {}, "e");
    const { control } = createHttpsRpcAdapter({ endpointId: "e", expected, transport: ok });
    check("egress transport: identity verifies through single calls carrying only endpointId, method and params",
      (await control.verify()) === "verified" && calls.every((c) => Object.keys(c).sort().join() === "endpointId,method,params" && c.endpointId === "e"), calls);
    check("rpc error codes map into the closed set", rpcErrorCode({ code: -32000 }).code === "unavailable" && rpcErrorCode({ code: 429 }).code === "rate_limited" && rpcErrorCode({}).code === "unavailable", null);
  }

  // ------------------------------------------------------------- revocation
  {
    const { ep, srv } = await shimFor({ id: "revoke" });
    const { adapter, control } = make(srv, { readClass: "interactive" });
    check("before revocation reads are served", (await adapter.getHead({ tag: "latest" })).ok, null);
    control.revoke();
    const n = ep.stats.requests;
    const r = await adapter.getHead({ tag: "latest" });
    check("after revocation: refused (revoked) with no request sent", !r.ok && r.error.detail === "revoked" && ep.stats.requests === n && control.state === "revoked", { r, n, now: ep.stats.requests });
    const v = await control.verify().then(() => "ok", (e) => e.code);
    check("a revoked endpoint cannot be re-verified back into service by the adapter", v === "unavailable" && control.state === "revoked", v);
  }

  // ------------------------------------------------------------- #215 parity at the same finalized block
  {
    const { srv } = await shimFor({ id: "parity-h" });
    const https = make(srv, { endpointId: "parity-h" }).adapter;
    const sim = createSimulator205Adapter(iface, createEndpoint(chain, { id: "parity-s" }), { expected });
    const tokenAddr = token;
    const balData = "0x70a08231" + B.slice(2).padStart(64, "0");
    const reqs = [
      ["getHead", { tag: "finalized" }],
      ["getBlock", { block: finalized }],
      ["getBalanceAt", { address: A, block: finalized }],
      ["getBalanceAt", { address: C, block: finalized }],
      ["getNonceAt", { address: A, block: finalized }],
      ...(tokenAddr ? [["callAt", { to: tokenAddr, data: balData, block: finalized }], ["callAt", { to: tokenAddr, data: "0x18160ddd", block: finalized }]] : []),
      ["getLogs", { fromBlock: 0, toBlock: finalized }],
    ];
    let same = 0;
    for (const [op, req] of reqs) {
      const [h, s] = [await https[op](req), await sim[op](req)];
      const eq = h.ok && s.ok && JSON.stringify(h.value) === JSON.stringify(s.value) && h.block.hash === s.block.hash && h.block.number === s.block.number;
      if (eq) same++;
      check(`parity at finalized block ${finalized}: ${op}(${JSON.stringify(req).slice(0, 60)}) equal value and block`, eq, { h, s });
    }
    check("parity covers a token read and transfer logs (not only empty values)", !!tokenAddr && same === reqs.length, { tokenAddr, same });
  }

  // ------------------------------------------------------------- ETH_RPC_URL compatibility profile (#212 item 7)
  // The overrides become registry rows (proposed seed, test/fixtures/https-rpc/) read
  // through egress (#210) and this adapter. The stand-in RPC answers exactly as
  // test/flow2.mjs's EIP-1271 fixture does (magic value for the Safe, revert
  // otherwise), plus the identity calls any real node answers. It is a fetch stub
  // for *.test.invalid; nothing leaves the process.
  {
    const db = new D1("./migrations");
    db.db.exec(readFileSync("test/fixtures/https-rpc/proposed-compat-profile.sql", "utf8"));
    const chainRows = (await db.prepare("SELECT id, expected_network_id FROM chains WHERE family = 'evm' ORDER BY id").all()).results;
    const seeded = (await db.prepare("SELECT * FROM provider_endpoints WHERE provider_id IN (?, ?) ORDER BY id").bind(COMPAT_PROVIDERS.perChain, COMPAT_PROVIDERS.legacy).all()).results;
    check("compat seed: one per-chain endpoint for every EVM chain plus the ETH/ARB/POLY legacy endpoints, all registered at 0 bps, located by binding name only",
      seeded.length === chainRows.length + 3 && seeded.every((e) => e.enrollment_state === "registered" && e.traffic_bps === 0 && /^bind:[A-Z0-9_]+$/.test(e.locator_ref))
      && seeded.find((e) => e.id === "env-rpc:ethereum").locator_ref === "bind:RPC_URL_1" && seeded.find((e) => e.id === "env-rpc-legacy:ethereum").locator_ref === "bind:ETH_RPC_URL",
      seeded.map((e) => [e.id, e.locator_ref, e.enrollment_state]));
    check("compat seed: the seed rows match compatProfile's descriptors (id, provider, locator, priority)",
      compatProfile(Object.fromEntries(seeded.map((e) => [e.locator_ref.slice(5), "set"])), chainRows).every((d) => {
        const row = seeded.find((e) => e.id === d.endpoint_id);
        return row && row.provider_id === d.provider_id && row.locator_ref === d.locator_ref && row.priority === d.priority && row.chain_id === d.chain_id;
      }));

    const SAFE = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd", BAD = "0x1111111111111111111111111111111111111111";
    const G1 = "0x" + "e1".repeat(32);           // fixture genesis; recording the real one is an operator step
    let genesisServed = G1;
    const hits = [];
    const answer = (b) => {
      if (b.method === "eth_chainId") return { result: "0x1" };
      if (b.method === "eth_getBlockByNumber") {
        const n = b.params[0] === "latest" ? 100 : Number(BigInt(b.params[0]));
        return { result: { number: "0x" + n.toString(16), hash: n === 0 ? genesisServed : "0x" + n.toString(16).padStart(64, "0"), parentHash: "0x" + "00".repeat(32), timestamp: "0x1" } };
      }
      if (b.method === "eth_call") {
        const { to, data } = b.params[0];
        if (to.toLowerCase() === SAFE && data.startsWith("0x1626ba7e")) return { result: "0x1626ba7e" + "0".repeat(56) };
        return { error: { code: 3, message: "execution reverted" } };
      }
      return { error: { code: -32601, message: "method not found" } };
    };
    const stubFetch = async (input, init) => {
      const u = new URL(String((input && input.url) || input));
      if (!u.hostname.endsWith(".test.invalid")) { outbound.push(u.hostname); throw new Error("outbound network disabled in this suite"); }
      const b = JSON.parse(init.body);
      hits.push({ host: u.hostname, method: b.method });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, ...answer(b) }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const suiteFetch = globalThis.fetch;
    globalThis.fetch = stubFetch;   // the legacy path (lib/providers.js) uses the global fetch
    try {
      // Parity of binding choice with the legacy sign-in fallback, observed by which host it called.
      const combos = [
        { ETH_RPC_URL: "https://eth.test.invalid" },
        { ETH_RPC_URL: "https://eth.test.invalid", RPC_URL_1: "https://rpc1.test.invalid" },
        { RPC_URL_42161: "https://rpc42161.test.invalid", ARB_RPC_URL: "https://arb.test.invalid" },
        { ARB_RPC_URL: "https://arb.test.invalid" },
        {},
      ];
      const hostToBinding = { "eth.test.invalid": "ETH_RPC_URL", "rpc1.test.invalid": "RPC_URL_1", "rpc42161.test.invalid": "RPC_URL_42161", "arb.test.invalid": "ARB_RPC_URL" };
      let agree = 0, total = 0;
      for (const env of combos) {
        for (const chainId of [1, 42161]) {
          hits.length = 0;
          await legacyEthCall(CHAINS_BY_CHAINID[chainId], env, SAFE, "0x1626ba7e");
          const legacyBinding = hits.length ? hostToBinding[hits[0].host] : null;
          const row = chainRows.find((c) => c.expected_network_id === "eip155:" + chainId);
          total++; if (compatSignInBinding(env, row) === legacyBinding) agree++;
        }
      }
      check("compat profile picks the same binding the legacy sign-in fallback calls (RPC_URL_<id> before ETH_RPC_URL; ARB_RPC_URL is not a sign-in binding)", agree === total, { agree, total });
      const descr = compatProfile({ ETH_RPC_URL: "https://eth.test.invalid", RPC_URL_1: "https://rpc1.test.invalid" }, chainRows);
      check("compat profile descriptors name bindings only, never a value",
        descr.length === 2 && descr[0].binding === "RPC_URL_1" && descr[1].binding === "ETH_RPC_URL" && !JSON.stringify(descr).includes("test.invalid"), descr.map((d) => d.binding));

      // The flow2 EIP-1271 fixture calls through registry row → egress → adapter.
      const FLOW2_URL = ["https:", "", "rpc.test.invalid"].join("/");    // flow2's ETH_RPC_URL
      await db.prepare("UPDATE chains SET expected_genesis_hash = ? WHERE id = 'ethereum'").bind(G1).run();
      const env = { HEALTH_DB: db, ETH_RPC_URL: FLOW2_URL };
      const [d] = compatProfile(env, chainRows.filter((c) => c.id === "ethereum"));
      const expected1 = { networkId: "eip155:1", genesisHash: G1 };
      const mk = (e = env) => compatEthCall(createCompatAdapter(e, d, { rpcCall, expected: expected1, fetch: stubFetch }).adapter);
      const modern = "0x1626ba7e" + "11".repeat(32) + "40".padStart(64, "0") + "41".padStart(64, "0") + "22".repeat(65) + "00".repeat(31);

      let r = await mk()(SAFE, modern);
      check("compat: an endpoint that is only registered is refused by egress (the caller keeps its existing fallback)", !r.ok && r.error.code === "unavailable", r);
      await db.prepare("UPDATE provider_endpoints SET enrollment_state = 'verifying' WHERE id = ?").bind(d.endpoint_id).run();
      hits.length = 0;
      r = await mk()(SAFE, modern);
      const legacySafe = await legacyEthCall(CHAINS_BY_CHAINID[1], { ETH_RPC_URL: FLOW2_URL }, SAFE, modern);
      check("compat: the Safe's isValidSignature answers the ERC-1271 magic value, the same as the legacy ETH_RPC_URL path",
        r.ok && r.value.slice(2, 10) === "1626ba7e" && r.value === legacySafe, { r, legacy: legacySafe && legacySafe.slice(0, 10) });
      const order = hits.map((h) => h.method);
      check("compat: the network identity (chain id, genesis) is checked before the call", order.indexOf("eth_chainId") > -1 && order.indexOf("eth_chainId") < order.indexOf("eth_call") && hits.every((h) => h.host === "rpc.test.invalid"), order);
      r = await mk()(BAD, modern);
      const legacyBad = await legacyEthCall(CHAINS_BY_CHAINID[1], { ETH_RPC_URL: FLOW2_URL }, BAD, modern);
      check("compat: a contract that does not return the magic value is refused, as on the legacy path (null)", !r.ok && legacyBad === null, { r, legacyBad });
      genesisServed = "0x" + "99".repeat(32);
      r = await mk()(SAFE, modern);
      const legacyWrong = await legacyEthCall(CHAINS_BY_CHAINID[1], { ETH_RPC_URL: FLOW2_URL }, SAFE, modern);
      check("compat adds the identity gate: an override pointing at another network is refused (wrong_network), where the legacy path would accept it",
        !r.ok && r.error.code === "wrong_network" && typeof legacyWrong === "string", { code: r.error && r.error.code });
      genesisServed = G1;
      r = await mk({ HEALTH_DB: db })(SAFE, modern);
      check("compat: with the binding unset the read fails closed (no host to call)", !r.ok && r.error.code === "unavailable", r);
    } finally {
      globalThis.fetch = suiteFetch;
    }
  }

  // ------------------------------------------------------------- no credential or URL in any output
  {
    const blob = outputs.join("\n") + logLines.filter((l) => l.startsWith("{")).join("\n");
    const servedUrls = servers.map((s) => s.url);
    check("no envelope, error or recorded result contains the credential", !blob.includes(FAKE_CREDENTIAL), null);
    check("no envelope or error contains a URL or host:port", !servedUrls.some((u) => blob.includes(u) || blob.includes(new URL(u).host)) && !/https?:\/\//.test(blob), null);
  }

  check("outbound network: no request left loopback", outbound.length === 0, outbound);
} finally {
  for (const s of servers) await s.close();
  globalThis.fetch = realFetch;
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
