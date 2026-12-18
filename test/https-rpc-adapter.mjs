// Scoped HTTPS RPC adapter (#212): offline tests against the fixture-chain
// JSON-RPC shim (#206, test/sim/rpc-shim.mjs) on 127.0.0.1. No real endpoint
// is contacted; outbound fetch to any non-loopback host fails the run.
import * as iface from "../worker/lib/chain/interface.js";
import { createRouter } from "../worker/lib/chain/router.js";
import {
  createHttpsRpcAdapter, egressTransport, rpcErrorCode, TransportError, READ_METHODS,
} from "../worker/lib/chain/adapters/https-rpc.js";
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
        logs: { fromBlock: 1, toBlock: finalized, count: tl.ok ? tl.value.length : -1 },
      },
    });
    for (const r of kit) check("#205 kit — " + r.name, r.ok, r.detail);
    check("kit ground truth is non-trivial (A has a balance, a nonce and transfer logs)", tb.ok && tb.value !== "0" && tn.ok && tn.value > 0 && tl.ok && tl.value.length >= 2, { tb, tn, tl });
  }

  // ------------------------------------------------------------- method allowlist
  {
    check("the allowlist holds read methods only", READ_METHODS.every((m) => /^eth_(chainId|blockNumber|get|call)/.test(m)) && !READ_METHODS.some((m) => /send|sign|debug|admin|personal|subscribe/.test(m)), READ_METHODS);
    const seen = [];
    const { srv } = await shimFor({ id: "allow" });
    const inner = loopback(srv.url);
    const spy = { send: (b) => { for (const r of [].concat(b)) seen.push(r.method); return inner.send(b); } };
    const { adapter, control } = make(srv, { transport: spy, readClass: "interactive" });
    await control.probeCapabilities();
    for (const op of Object.keys(iface.OPERATIONS)) {
      const req = op === "getHead" ? { tag: "latest" } : op === "getLogs" ? { fromBlock: 1, toBlock: 3 } : op === "getBlock" ? { block: 3 }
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
      [mk("rpc_error", { endpoint_id: "e", rpc_code: -32005 }), "range_too_large"],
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

  // ------------------------------------------------------------- #212 item 7: ETH_RPC_URL compatibility profile
  {
    const CP = await import("../worker/lib/chain/compat-profile.js");
    const { routability } = await import("../worker/lib/provider-registry.js");
    const { verifyErc1271Signature } = await import("../worker/lib/auth.js");
    const { D1 } = await import("./d1.mjs");
    const URL_ETH = "https://rpc.test.invalid/" + FAKE_CREDENTIAL;   // a key-in-path URL the rows must never carry
    const env = { ETH_RPC_URL: URL_ETH, RPC_URL_1: "https://one.test.invalid", ARB_RPC_URL: "https://arb.test.invalid", RPC_URL_10: "  ", UNRELATED: "x" };
    const prof = CP.compatProfile(env, { now: 1 });
    const map = prof.mapping.map((m) => `${m.variable}>${m.chain_id}#${m.precedence}`);
    check("compat profile: RPC_URL_<id>, ETH_RPC_URL and legacy ARB_RPC_URL mapped to their chains, blank values ignored",
      JSON.stringify(map) === JSON.stringify(["RPC_URL_1>ethereum#1", "ETH_RPC_URL>ethereum#2", "ARB_RPC_URL>arbitrum#1"]), map);
    check("compat profile: precedence matches publicRpcFor (RPC_URL_1 before ETH_RPC_URL) and every mapping is marked deprecated",
      prof.endpoints.find((e) => e.id === "compat_rpc_url_1").priority < prof.endpoints.find((e) => e.id === "compat_eth_rpc_url").priority && prof.mapping.every((m) => m.deprecated), prof.endpoints.map((e) => [e.id, e.priority]));
    const rowsBlob = JSON.stringify(prof);
    check("compat profile: rows carry the variable name only (bind:NAME), never a URL, host or key", !rowsBlob.includes("test.invalid") && !rowsBlob.includes(FAKE_CREDENTIAL) && !/https?:/.test(rowsBlob) &&
      prof.endpoints.every((e) => e.locator_ref === "bind:" + e.id.slice(7).toUpperCase()), prof.endpoints.map((e) => e.locator_ref));
    const chainRow = { id: "ethereum", status: "active", expected_network_id: "eip155:1", expected_genesis_hash: null };
    const notRoutable = prof.endpoints.map((e) => routability({ chain: { ...chainRow, id: e.chain_id }, provider: prof.providers.find((p) => p.id === e.provider_id), endpoint: e, capabilities: prof.capabilities.filter((c) => c.endpoint_id === e.id) }, ["latest_block"]));
    check("compat profile: every row is registered with no traffic and is refused by routability until verified and enrolled",
      notRoutable.every((r) => !r.ok && r.reasons.includes("state_registered") && r.reasons.includes("no_traffic_allocation") && r.reasons.includes("verification_not_passed") && r.reasons.includes("capability_declared:latest_block")), notRoutable);
    check("compat profile: no variables configured → no rows", CP.compatProfile({}).endpoints.length === 0 && CP.compatProfile({}).providers.length === 0, null);
    {
      const db = new D1("./migrations");
      let inserted = 0, err = null;
      try {
        for (const [table, rows] of [["providers", prof.providers], ["provider_endpoints", prof.endpoints], ["provider_endpoint_capabilities", prof.capabilities]]) {
          for (const r of rows) {
            const k = Object.keys(r);
            await db.prepare(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).bind(...k.map((x) => r[x])).run();
            inserted++;
          }
        }
      } catch (e) { err = String(e.message || e); }
      check("compat profile: rows satisfy the 0017 schema (locator and kind CHECKs, one endpoint per provider and chain)", !err && inserted === prof.providers.length + prof.endpoints.length + prof.capabilities.length, { err, inserted });
    }

    // EIP-1271 parity: the legacy sign-in path and the #212 adapter over the same variable.
    const MAINNET_GENESIS = "0xd4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3";
    const SAFE = "0x" + "ab".repeat(20), BAD = "0x" + "11".repeat(20);
    const MAGIC = "0x1626ba7e" + "0".repeat(56);
    const blk = (n) => ({ number: "0x" + n.toString(16), hash: n === 0 ? MAINNET_GENESIS : "0x" + n.toString(16).padStart(64, "e"), parentHash: "0x" + "0".repeat(64), timestamp: "0x" + (1438269973 + n * 12).toString(16) });
    const answer = (q) => {
      const r = (result) => ({ jsonrpc: "2.0", id: q.id, result });
      if (q.method === "eth_chainId") return r("0x1");
      if (q.method === "eth_getBlockByNumber") { const t = q.params[0]; return r(blk(t === "0x0" ? 0 : t.startsWith("0x") ? parseInt(t, 16) : 100)); }
      if (q.method === "eth_call") {
        const { to, data } = q.params[0];
        if (to.toLowerCase() === SAFE && data.startsWith("0x1626ba7e")) return r(MAGIC);
        return { jsonrpc: "2.0", id: q.id, error: { code: 3, message: "execution reverted" } };
      }
      return { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "method not found" } };
    };
    const seen = [];
    let mode = "ok";
    const prevFetch = globalThis.fetch;
    const stub = async (input, init = {}) => {
      const u = String(input?.url || input);
      if (u !== URL_ETH) return Promise.reject(new Error("unexpected host in compat block"));
      seen.push({ redirect: init.redirect ?? null });
      if (mode === "down") return Promise.reject(new Error("connect failed to " + u));
      if (mode === "redirect") return new Response("", { status: 302, headers: { location: "https://elsewhere.test.invalid/" } });
      if (mode === "429") return new Response("slow down " + u, { status: 429 });
      const b = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(b) ? b.map(answer) : answer(b)), { headers: { "content-type": "application/json" } });
    };
    globalThis.fetch = stub;
    try {
      const legacyEnv = { ETH_RPC_URL: URL_ETH };
      const sig = "0x" + "11".repeat(65);
      const legacyOk = await verifyErc1271Signature(legacyEnv, { address: SAFE, message: "fixture sign-in", signature: sig, chainId: 1 });
      const legacyBad = await verifyErc1271Signature(legacyEnv, { address: BAD, message: "fixture sign-in", signature: sig, chainId: 1 });
      seen.length = 0;   // from here on, only envTransport requests
      const ep = prof.endpoints.find((e) => e.locator_ref === "bind:ETH_RPC_URL");
      const variable = ep.locator_ref.slice(5);
      const { adapter } = createHttpsRpcAdapter({ endpointId: ep.id, expected: { networkId: "eip155:1", genesisHash: MAINNET_GENESIS },
        transport: CP.envTransport(legacyEnv, variable, { fetchImpl: stub }), readClass: "interactive", clock: () => 0 });
      const data = "0x1626ba7e" + "22".repeat(32) + "0".repeat(62) + "40" + "0".repeat(62) + "41" + "11".repeat(65) + "0".repeat(62);
      const ok = await adapter.callAt({ to: SAFE, data, block: 100 });
      const bad = await adapter.callAt({ to: BAD, data, block: 100 });
      check("EIP-1271 parity: legacy ETH_RPC_URL path accepts the contract wallet and the adapter over bind:ETH_RPC_URL returns the same magic value",
        legacyOk === true && ok.ok && ok.value.slice(0, 10) === "0x1626ba7e" && ok.endpointId === "compat_eth_rpc_url" && ok.block.number === 100, { legacyOk, ok });
      check("EIP-1271 parity: a rejecting contract is denied by the legacy path and is an error (never a value) through the adapter",
        legacyBad === false && !bad.ok && iface.ERROR_CODES.includes(bad.error?.code), { legacyBad, bad });
      check("envTransport: requests refuse redirects (redirect: manual)", seen.length > 0 && seen.every((s) => s.redirect === "manual"), seen.slice(0, 3));
      const errs = [];
      for (const m of ["down", "redirect", "429"]) {
        mode = m;
        const { adapter: a2 } = createHttpsRpcAdapter({ endpointId: ep.id, expected: { networkId: "eip155:1", genesisHash: MAINNET_GENESIS },
          transport: CP.envTransport(legacyEnv, variable, { fetchImpl: stub }), readClass: "interactive", clock: () => 0 });
        errs.push(await a2.getHead({ tag: "latest" }));
      }
      mode = "ok";
      const { adapter: unset } = createHttpsRpcAdapter({ endpointId: "compat_rpc_url_10", expected: { networkId: "eip155:1", genesisHash: MAINNET_GENESIS },
        transport: CP.envTransport({}, "RPC_URL_10", { fetchImpl: stub }), readClass: "interactive", clock: () => 0 });
      errs.push(await unset.getHead({ tag: "latest" }));
      const errBlob = JSON.stringify(errs);
      check("envTransport: unreachable, redirect, 429 and unset variable are closed-set errors (unavailable, unavailable, rate_limited, unavailable)",
        JSON.stringify(errs.map((e) => [e.ok, e.error?.code])) === JSON.stringify([[false, "unavailable"], [false, "unavailable"], [false, "rate_limited"], [false, "unavailable"]]), errs);
      check("envTransport: no error carries the URL, host or the key in its path", !errBlob.includes("test.invalid") && !errBlob.includes(FAKE_CREDENTIAL) && !/https?:/.test(errBlob), errBlob);
    } finally { globalThis.fetch = prevFetch; }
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
