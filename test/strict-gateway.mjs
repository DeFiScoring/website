// Strict single-source reads, boundaries and the method matrix (#787, pilot #712).
//
//   node test/strict-gateway.mjs
//   UPDATE_QUALIFICATION=1 node test/strict-gateway.mjs   rewrite the fixture record
//
// Offline: the gateway is test/sim/gateway-fixture.mjs, in-process. The test
// and mainnet columns of the method matrix stay `unverified`; only an approved
// live run (owner action) may fill them.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createHttpsRpcAdapter, READ_METHODS } from "../worker/lib/chain/adapters/https-rpc.js";
import {
  ASSURANCE, FAILURE_CLASSES, backoffSchedule, classifyFailure, createStrictReader, planLogRanges,
  proofAssurance, refineLogRange,
} from "../worker/lib/chain/strict-gateway.js";
import { createGatewayFixture } from "./sim/gateway-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const admission = JSON.parse(fs.readFileSync(path.join(root, "docs/decisions/cloudflare-network-admission.json"), "utf8"));
const ETH_GENESIS = admission.production.find((r) => r.slug === "ethereum").genesis.value;
const SEPOLIA_GENESIS = "0x" + createHash("sha256").update("synthetic-sepolia-genesis").digest("hex");
const ADDR = "0x" + "ab".repeat(20);
const TOPIC = "0x" + "11".repeat(32);
const T0 = Date.parse("2026-12-16T00:00:00Z");

// Deployment at block 400; two incident windows; known logs.
const DEPLOY = 400;
const INCIDENTS = [[880, 884], [960, 963]];
const logsAt = { 400: [{ address: ADDR, topics: [TOPIC] }], 881: [{ address: ADDR, topics: [TOPIC] }, { address: ADDR, topics: [TOPIC] }], 962: [{ address: ADDR, topics: [TOPIC] }] };

function rig({ network = "ethereum", fixture = {}, adapterOpts = {}, readerOpts = {} } = {}) {
  const gw = createGatewayFixture({
    chainId: network === "ethereum" ? 1 : 11155111, genesisHash: network === "ethereum" ? ETH_GENESIS : SEPOLIA_GENESIS,
    seed: network, logsAt, ...fixture,
  });
  let t = T0;
  const { adapter, control } = createHttpsRpcAdapter({
    endpointId: `cf-gateway:${network}`, readClass: "interactive", clock: () => t,
    expected: network === "ethereum" ? { networkId: "eip155:1", genesisHash: ETH_GENESIS } : { networkId: "eip155:11155111", genesisHash: SEPOLIA_GENESIS },
    transport: gw.transport, ...adapterOpts,
  });
  const slept = [];
  const reader = createStrictReader({ adapter, network, sleep: async (ms) => { slept.push(ms); t += ms; }, ...readerOpts });
  return { gw, adapter, control, reader, slept, tick: (ms) => { t += ms; } };
}

// ---- construction: fixed source, no alternates, networks kept apart ----
{
  const { adapter } = rig();
  for (const k of ["url", "fallback", "alternates", "endpoint"]) {
    let threw = false; try { createStrictReader({ adapter, network: "ethereum", [k]: "https://example.invalid" }); } catch { threw = true; }
    check(`a strict reader refuses a client-supplied ${k}`, threw);
  }
  let threw = false; try { createStrictReader({ adapter, network: "base" }); } catch { threw = true; }
  check("a strict reader exists only for chain 1 and Sepolia", threw);
  const src = fs.readFileSync(path.join(root, "worker/lib/chain/strict-gateway.js"), "utf8");
  const types = fs.readFileSync(path.join(root, "worker/lib/chain/interface.js"), "utf8");
  const imports = [...src.matchAll(/\bimport\b[^;]*?["']([^"']+)["']/g)].map((m) => m[1]);
  check("strict-gateway.js imports only the typed interface, which itself imports nothing, and calls no fetch",
    JSON.stringify(imports) === '["./interface.js"]' && src.match(/\bimport\b/g).length === 1 && !/^\s*import\b|\bimport\s*\(/m.test(types) && !/\bfetch\s*\(/.test(src + types), imports);
}
{
  // A Sepolia gateway handed to a chain-1 reader is refused by identity.
  const gw = createGatewayFixture({ chainId: 11155111, genesisHash: SEPOLIA_GENESIS, seed: "sepolia" });
  const { adapter } = createHttpsRpcAdapter({ endpointId: "cf-gateway:ethereum", readClass: "interactive", expected: { networkId: "eip155:1", genesisHash: ETH_GENESIS }, transport: gw.transport });
  const r = await createStrictReader({ adapter, network: "ethereum", sleep: async () => {} }).read("getHead", { tag: "latest" });
  check("a Sepolia source behind a chain-1 reader → wrong_network, not retried", !r.ok && r.failure_class === "wrong_network" && r.attempts === 1, r);
  const s = rig({ network: "sepolia" });
  const h = await s.reader.read("getHead", { tag: "latest" });
  check("the Sepolia reader reads Sepolia under its own identity", h.ok && h.network === "sepolia" && s.reader.networkId === "eip155:11155111", h);
}

// ---- lookbacks: 1 / 127 / 128 / 129 against a 128-block history window ----
{
  const { gw, reader } = rig();
  const head = gw.head;
  const out = {};
  for (const n of [1, 127, 128, 129]) {
    const r = await reader.read("getBalanceAt", { address: ADDR, block: head - n });
    out[n] = r.ok ? "ok" : r.failure_class;
  }
  check("lookback 1, 127 and 128 blocks are served", out[1] === "ok" && out[127] === "ok" && out[128] === "ok", out);
  check("lookback 129 blocks → incomplete_history (HTTP 200 with a history error), not retried, not re-routed", out[129] === "incomplete_history", out);
  const dep = await reader.read("callAt", { to: ADDR, data: "0x", block: DEPLOY });
  check("a deployment-era state read beyond the window → incomplete_history", !dep.ok && dep.failure_class === "incomplete_history" && dep.attempts === 1 && dep.alternate_provider === false, dep);
  const arch = rig({ fixture: { archiveDepth: null } });
  const depArch = await arch.reader.read("callAt", { to: ADDR, data: "0x", block: DEPLOY });
  check("the same deployment-era read on an archive source is served", depArch.ok, depArch);
}
{
  // With archive probed false, the adapter refuses client-side, and the class is the same.
  const { control, reader, gw } = rig();
  await control.probeCapabilities({ archiveBlock: 1 });
  const before = gw.methodsSeen.length;
  const r = await reader.read("getBalanceAt", { address: ADDR, block: gw.head - 129 });
  check("after an archive probe the 129-block read is refused before sending, as incomplete_history",
    !r.ok && r.failure_class === "incomplete_history" && gw.methodsSeen.slice(before).every((m) => m !== "eth_getBalance"), r);
}

// ---- logs: incidents, empty and non-empty, 799/800/801 splits ----
{
  const { reader, control, gw } = rig();
  await control.probeCapabilities({ archiveBlock: 1 });
  const demonstrated = control.capabilities.max_log_range;
  check("the probe ladder demonstrates 500 against an 800-block gateway limit (never more than observed)", demonstrated === 500, demonstrated);
  const refined = await refineLogRange(async (span) => (await gw.transport.send({ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [{ fromBlock: "0x0", toBlock: "0x" + (span - 1).toString(16) }] })).error == null,
    { accepted: demonstrated, refused: 1000 });
  check("binary refinement between 500 (worked) and 1000 (refused) demonstrates exactly 800", refined.max_log_range === 800, refined);
  // The #212 adapter enforces its own probed ladder value (500), so a query
  // through it pages at 500; a reader on an adapter that has not narrowed
  // its range pages at the refined 800.
  for (const span of [799, 800, 801]) {
    const r = await reader.getLogsPaged({ fromBlock: 100, toBlock: 100 + span - 1 }, { maxRange: demonstrated });
    check(`${span}-block log query through the probed adapter → 2 pages at 500`, r.ok && r.pages === 2, r);
  }
  const fresh = rig();
  for (const [span, pages] of [[799, 1], [800, 1], [801, 2]]) {
    const r = await fresh.reader.getLogsPaged({ fromBlock: 100, toBlock: 100 + span - 1 }, { maxRange: refined.max_log_range });
    check(`${span}-block log query → ${pages} page(s) at the refined 800`, r.ok && r.pages === pages, r);
  }
  check("planLogRanges(0, 800, 800) → [0,799] and [800,800]", JSON.stringify(planLogRanges(0, 800, 800)) === "[[0,799],[800,800]]");
  let refused = false; try { planLogRanges(0, 10, null); } catch (e) { refused = e.message === "no_demonstrated_range"; }
  check("no demonstrated range → refused, never guessed", refused);
  const noRange = await reader.getLogsPaged({ fromBlock: 0, toBlock: 10 }, { maxRange: null });
  check("a paged read without a demonstrated range is refused as range_too_large", !noRange.ok && noRange.failure_class === "range_too_large", noRange);
  const tooMany = await reader.getLogsPaged({ fromBlock: 0, toBlock: 999 }, { maxRange: 10 });
  check("pagination is bounded (more than maxPages pages refused)", !tooMany.ok && tooMany.error.detail === "max_pages", tooMany);

  const [i1, i2] = await Promise.all(INCIDENTS.map(([a, b]) => reader.getLogsPaged({ fromBlock: a, toBlock: b, address: ADDR }, { maxRange: 800 })));
  check("incident window 1 returns its two known logs", i1.ok && i1.value.length === 2 && i1.value.every((l) => l.blockNumber === 881), i1);
  check("incident window 2 returns its one known log", i2.ok && i2.value.length === 1 && i2.value[0].blockNumber === 962, i2);
  const empty = await reader.getLogsPaged({ fromBlock: 500, toBlock: 600, address: ADDR }, { maxRange: 800 });
  check("a known-empty range returns [] as a value (ok), not an error", empty.ok && Array.isArray(empty.value) && empty.value.length === 0, empty);
  const wide = await reader.read("getLogs", { fromBlock: 0, toBlock: 899 });
  check("an unpaged query wider than the gateway limit → range_too_large, not retried", !wide.ok && ["range_too_large"].includes(wide.failure_class) && wide.attempts === 1, wide);
  const pruned = rig({ fixture: { logHistoryFrom: 300 } });
  const old = await pruned.reader.getLogsPaged({ fromBlock: 200, toBlock: 450, address: ADDR }, { maxRange: 800 });
  check("logs before the gateway's log history → incomplete_history, partial result not returned as complete", !old.ok && old.failure_class === "incomplete_history", old);
}

// ---- failure classes, bounded backoff, no alternate provider ----
{
  const cases = [
    [{ rpcError: -32000 }, "incomplete_history", false],
    [{ rpcError: -32603 }, "http_200_rpc_error", false],
    [{ http: 429 }, "http_429", true],
    [{ rpcError: -32029 }, "rpc_rate_limit", true],
    [{ rpcError: -32601 }, "unsupported_method", false],
    [{ malformed: true }, "malformed", false],
    [{ timeout: true }, "timeout", true],
  ];
  for (const [fault, cls, retry] of cases) {
    const { reader, gw, slept } = rig({ readerOpts: { maxRetries: 3, baseDelayMs: 250, maxDelayMs: 1000 } });
    await reader.read("getHead", { tag: "latest" }); // verify identity first
    gw.fault(fault, fault, fault, fault, fault);
    const r = await reader.read("getHead", { tag: "latest" });
    check(`${JSON.stringify(fault)} → ${cls}${retry ? ", retried 3 times on the same source with 250/500/1000 ms, then reported" : ", not retried"}`,
      !r.ok && r.failure_class === cls && r.alternate_provider === false
        && (retry ? r.attempts === 4 && JSON.stringify(slept) === "[250,500,1000]" && r.exhausted === true : r.attempts === 1 && slept.length === 0), { r, slept });
  }
  const { reader, gw, slept } = rig();
  await reader.read("getHead", { tag: "latest" });
  gw.fault({ http: 429 });
  const r = await reader.read("getHead", { tag: "latest" });
  check("one 429 then success → served on attempt 2 from the same source", r.ok && r.attempts === 2 && JSON.stringify(slept) === "[250]" && r.endpointId === "cf-gateway:ethereum", r);
  check("backoff is deterministic and capped", JSON.stringify(backoffSchedule(5, 250, 1000)) === "[250,500,1000,1000,1000]");
  check("every class the classifier returns is in the closed set",
    ["rate_limited", "timeout", "unsupported", "malformed", "range_too_large", "wrong_network", "unavailable", "other"].every((c) => FAILURE_CLASSES.includes(classifyFailure({ code: c, detail: "x" }))));
  const budget = rig({ adapterOpts: { budget: { dailyCeiling: 3 } } });
  await budget.reader.read("getHead", { tag: "latest" });
  const b2 = await budget.reader.read("getHead", { tag: "latest" });
  check("the daily ceiling → budget_exhausted, not retried (no sleep past the budget)", !b2.ok && b2.failure_class === "budget_exhausted" && b2.attempts === 1 && budget.slept.length === 0, b2);
}

// ---- hash pinning and disagreement ----
{
  const { reader, gw } = rig();
  const ok = await reader.pinnedRead("getBalanceAt", { address: ADDR, block: gw.head - 10 });
  check("a pinned read reads by hash and re-checks the hash after", ok.ok && ok.pinned.rechecked && ok.pinned.hash === gw.hashOf(gw.head - 10) && ok.block.hash === ok.pinned.hash, ok);
  // Reorg between the read and the re-check: wrap the adapter so the fork lands mid-read.
  const r2 = rig();
  const target = r2.gw.head - 5;
  const wrapped = { ...r2.adapter, getBalanceAt: async (req) => { const v = await r2.adapter.getBalanceAt(req); r2.gw.reorgFrom(target - 1); return v; } };
  const reader2 = createStrictReader({ adapter: wrapped, network: "ethereum", sleep: async () => {} });
  const dis = await reader2.pinnedRead("getBalanceAt", { address: ADDR, block: target });
  check("a before/after hash disagreement refuses the result (hash_disagreement), naming both hashes",
    !dis.ok && dis.failure_class === "hash_disagreement" && dis.pinned.before !== dis.pinned.after && dis.value === undefined, dis);
  const gone = await reader2.read("getBalanceAt", { address: ADDR, blockHash: dis.pinned.before });
  check("the orphaned hash is no longer served", !gone.ok, gone);
}

// ---- proof assurance ----
{
  const same = proofAssurance({ proofSource: "cf-gateway:ethereum", anchorSource: "cf-gateway:ethereum", proofDepth: 8, finalized: true });
  check("a proof anchored to a header from the same gateway → same_source_consistency, not independent consensus", same.level === "same_source_consistency", same);
  check("unknown proof depth → unverified", proofAssurance({ proofSource: "a", anchorSource: "b", anchorIndependent: true, finalized: true }).level === "unverified");
  check("missing finality → unverified", proofAssurance({ proofSource: "a", anchorSource: "b", anchorIndependent: true, proofDepth: 8 }).level === "unverified");
  check("a different source not marked independent is still same_source_consistency",
    proofAssurance({ proofSource: "a", anchorSource: "b", proofDepth: 8, finalized: true }).level === "same_source_consistency");
  check("only an independent, finalized anchor at a known depth is independent_consensus",
    proofAssurance({ proofSource: "a", anchorSource: "b", anchorIndependent: true, proofDepth: 8, finalized: true }).level === "independent_consensus" && ASSURANCE.length === 3);
}

// ---- method matrix: fixture column observed here; test and mainnet unverified ----
const matrixPath = path.join(root, "docs/decisions/gateway-method-matrix.json");
const matrix = JSON.parse(fs.readFileSync(matrixPath, "utf8"));
{
  const { reader, gw, adapter } = rig();
  await reader.read("getHead", { tag: "latest" });
  const observe = {
    eth_chainId: async () => (await reader.read("identifyNetwork", {})).ok,
    eth_blockNumber: async () => !(await gw.transport.send({ jsonrpc: "2.0", id: 9, method: "eth_blockNumber" })).error,
    eth_getBlockByNumber: async () => (await reader.read("getBlock", { block: 10 })).ok,
    eth_getBlockByHash: async () => (await reader.read("getBlock", { blockHash: gw.hashOf(10) })).ok,
    eth_getBalance: async () => (await reader.read("getBalanceAt", { address: ADDR, block: gw.head })).ok,
    eth_getTransactionCount: async () => (await reader.read("getNonceAt", { address: ADDR, block: gw.head })).ok,
    eth_call: async () => (await reader.read("callAt", { to: ADDR, data: "0x", block: gw.head })).ok,
    eth_getCode: async () => (await reader.read("getCodeAt", { address: ADDR, block: gw.head })).ok,
    eth_getStorageAt: async () => (await reader.read("getStorageAt", { address: ADDR, slot: "0x" + "0".repeat(64), block: gw.head })).ok,
    eth_getLogs: async () => (await reader.read("getLogs", { fromBlock: 0, toBlock: 10 })).ok,
  };
  const observed = {};
  for (const row of matrix.methods) {
    if (observe[row.method]) observed[row.method] = (await observe[row.method]()) ? "supported" : "failed";
    else observed[row.method] = READ_METHODS.includes(row.method) ? "untested" : "refused_by_allowlist";
  }
  check("the matrix lists every allowlisted read method", READ_METHODS.every((m) => matrix.methods.some((r) => r.method === m)), READ_METHODS);
  check("the matrix fixture column equals what this run observed", matrix.methods.every((r) => r.fixture === observed[r.method]),
    matrix.methods.filter((r) => r.fixture !== observed[r.method]).map((r) => [r.method, r.fixture, observed[r.method]]));
  check("methods outside the allowlist (proofs, traces) are refused before sending",
    matrix.methods.filter((r) => !READ_METHODS.includes(r.method)).every((r) => r.fixture === "refused_by_allowlist") && typeof adapter.sendRaw === "undefined");
  check("owner decision D08: receipts are allowlisted, eth_getProof is not", READ_METHODS.includes("eth_getTransactionReceipt") && !READ_METHODS.includes("eth_getProof"));
  check("every test and mainnet cell is unverified with no evidence (no live run has happened)",
    matrix.methods.every((r) => r.test === "unverified" && r.mainnet === "unverified" && r.test_evidence === null && r.mainnet_evidence === null));
}

// ---- versioned qualification result from the fixture run ----
async function qualificationRecord() {
  const { reader, control, gw } = rig();
  const errors = {};
  const ident = await reader.read("identifyNetwork", {});
  const latest = await reader.read("getHead", { tag: "latest" });
  const fin = await reader.read("getHead", { tag: "finalized" });
  const splits = {};
  for (const span of [799, 800, 801]) splits[span] = (await reader.getLogsPaged({ fromBlock: 100, toBlock: 100 + span - 1 }, { maxRange: 800 })).pages;
  await control.probeCapabilities({ archiveBlock: 1 });
  const lookbacks = {};
  for (const n of [1, 127, 128, 129]) {
    const r = await reader.read("getBalanceAt", { address: ADDR, block: gw.head - n });
    lookbacks[n] = r.ok ? "served" : r.failure_class;
  }
  for (const [fault, label] of [[{ http: 429 }, "http_429"], [{ rpcError: -32603 }, "http_200_rpc_error"], [{ malformed: true }, "malformed"]]) {
    gw.fault(fault, fault, fault, fault);
    const r = await reader.read("getHead", { tag: "latest" });
    gw.clearFaults();
    errors[label] = { failure_class: r.failure_class, attempts: r.attempts, backoff_ms: r.backoff_ms, alternate_provider: r.alternate_provider };
  }
  const size = (v) => Buffer.byteLength(JSON.stringify(v));
  return {
    schema: "gateway-qualification/1", issue: 787, kind: "fixture", revision: matrix.revision,
    note: "Produced offline from test/sim/gateway-fixture.mjs. Not a measurement of any live gateway.",
    network: { requested: "eip155:1", observed: ident.value?.networkId ?? null, genesis: ident.value?.genesisHash ?? null, genesis_known: ident.value?.genesisHash === ETH_GENESIS },
    head: { latest: latest.block, finalized: fin.block, latest_minus_finalized: latest.block.number - fin.block.number, head_age_s: 0 },
    capabilities: control.capabilities,
    lookbacks, log_splits_at_800: splits, errors,
    response_bytes: { latest_block: size(latest.value), finalized_block: size(fin.value) },
    observed_at: latest.observedAt, usage: control.usage,
  };
}
{
  const recPath = path.join(root, "docs/decisions/gateway-qualification-fixture.json");
  const rec = await qualificationRecord();
  const again = await qualificationRecord();
  check("the fixture qualification run is deterministic", JSON.stringify(rec) === JSON.stringify(again));
  if (process.env.UPDATE_QUALIFICATION) fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + "\n");
  const committed = fs.existsSync(recPath) ? fs.readFileSync(recPath, "utf8") : "";
  check("the committed fixture qualification record equals this run", committed === JSON.stringify(rec, null, 2) + "\n");
  check("the record captures identity, genesis, latest vs finalized, lookbacks, splits, errors, sizes and timestamps",
    rec.network.genesis_known && rec.head.latest_minus_finalized === 64 && rec.lookbacks[129] === "incomplete_history"
      && rec.log_splits_at_800[801] === 2 && rec.errors.http_429.attempts === 4 && rec.response_bytes.latest_block > 0 && rec.observed_at === rec.observed_at, rec);
  check("the record says it is a fixture, not a live measurement", rec.kind === "fixture" && /Not a measurement/.test(rec.note));
}

// ---- identity binding, header checks and paging (fail closed) ----
{
  const sep = rig({ network: "sepolia" });
  const mislabelled = await createStrictReader({ adapter: sep.adapter, network: "ethereum", sleep: async () => {} }).pinnedRead("getBalanceAt", { address: ADDR, block: 10 });
  check("an adapter configured for Sepolia never answers as chain 1", !mislabelled.ok && mislabelled.failure_class === "wrong_network" && mislabelled.attempts === 1 && mislabelled.value === undefined, mislabelled);
  const { identifyNetwork, ...anonymous } = rig().adapter;
  const anon = await createStrictReader({ adapter: anonymous, network: "ethereum", sleep: async () => {} }).read("getHead", { tag: "latest" });
  check("an adapter that cannot name its network is refused", !!identifyNetwork && !anon.ok && anon.failure_class === "wrong_network", anon);
  for (const network of ["constructor", "toString", "__proto__"]) {
    let threw = false; try { createStrictReader({ adapter: rig().adapter, network }); } catch { threw = true; }
    check(`the inherited name ${network} is not a network`, threw);
  }
  let opThrew = false; try { await rig().reader.read("constructor", {}); } catch (e) { opThrew = /unknown operation/.test(e.message); }
  check("an inherited name is not an operation", opThrew);
}
{
  const { adapter, gw } = rig();
  const withBlock = (f) => createStrictReader({ adapter: { ...adapter, getBlock: async (req) => { const r = await adapter.getBlock(req); return r.ok ? { ...r, value: f(r.value) } : r; } }, network: "ethereum", sleep: async () => {} });
  const at = { address: ADDR, block: gw.head - 10 };
  const noHash = await withBlock(({ hash, ...v }) => v).pinnedRead("getBalanceAt", at);
  check("a header without a hash cannot pin a read", !noHash.ok && noHash.failure_class === "malformed", noHash);
  for (const hash of ["", null, 7]) {
    const r = await withBlock((v) => ({ ...v, hash })).pinnedRead("getBalanceAt", at);
    check(`a header hash of ${JSON.stringify(hash)} cannot pin a read`, !r.ok && r.failure_class === "malformed" && r.value === undefined, r);
  }
  const other = await withBlock((v) => ({ ...v, number: v.number - 1 })).pinnedRead("getBalanceAt", at);
  check("a header for another height cannot pin a read", !other.ok && other.failure_class === "malformed", other);
  for (const hash of [undefined, ""]) {
    const r = await createStrictReader({ network: "ethereum", sleep: async () => {}, adapter: { ...adapter, getBlock: async ({ block }) => ({ ok: true, value: { number: block, hash } }), getLogs: async () => ({ ok: true, value: [] }) } })
      .getLogsPaged({ fromBlock: 0, toBlock: 9 }, { maxRange: 10 });
    check(`an empty log range under a header hash of ${JSON.stringify(hash)} is not a complete answer`, !r.ok && r.failure_class === "malformed", r);
  }
  const tag = await rig().reader.pinnedRead("getBalanceAt", { address: ADDR, block: "latest" });
  check("a pinned read needs a height, not a tag", !tag.ok && tag.failure_class === "malformed", tag);
  // An adapter that would answer anything: the height must be refused before it is asked.
  let asked = 0;
  const lax = createStrictReader({ network: "ethereum", sleep: async () => {}, adapter: { ...adapter, getBlock: async ({ block }) => { asked += 1; return { ok: true, value: { number: block, hash: "0x1" } }; } } });
  for (const block of [-1, 1.5, "10", undefined]) await lax.pinnedRead("getBalanceAt", { address: ADDR, block });
  check("a height that is not a whole number is refused before any request", asked === 0, asked);
}
{
  const H = (n, b = "a") => "0x" + (b + n.toString(16)).padStart(64, "0");
  const world = ({ failAt = Infinity, forkAfter = Infinity, log = (n) => ({ blockNumber: n, blockHash: H(n) }) } = {}) => {
    let pages = 0;
    const branch = () => (pages >= forkAfter ? "b" : "a");
    return createStrictReader({ network: "ethereum", sleep: async () => {}, adapter: {
      identifyNetwork: async () => ({ ok: true, value: { networkId: "eip155:1" } }),
      getBlock: async ({ block }) => ({ ok: true, value: { number: block, hash: H(block, branch()) } }),
      getLogs: async ({ fromBlock }) => (++pages >= failAt ? { ok: false, error: { code: "malformed" } } : { ok: true, value: [log(fromBlock), log(fromBlock)] }),
    } });
  };
  const q = [{ fromBlock: 0, toBlock: 29 }, { maxRange: 10 }];
  const ok = await world().getLogsPaged(...q);
  check("three pages of one history are returned", ok.ok && ok.pages === 3 && ok.value.length === 6, ok);
  const partial = await world({ failAt: 3 }).getLogsPaged(...q);
  check("a failed page reports the pages read, not the logs read", !partial.ok && partial.partial && partial.pages === 2, partial);
  const moved = await world({ forkAfter: 2 }).getLogsPaged(...q);
  check("a reorg between pages refuses the whole range and names both hashes", !moved.ok && moved.failure_class === "hash_disagreement" && moved.pinned.before !== moved.pinned.after && moved.value === undefined, moved);
  const outside = await world({ log: () => ({ blockNumber: 5, blockHash: H(5) }) }).getLogsPaged(...q);
  check("a log from outside the page is refused", !outside.ok && outside.failure_class === "malformed" && outside.pages === 1, outside);
  let k = 0;
  const split = await world({ log: (n) => ({ blockNumber: n, blockHash: H(n, "ab"[k++ % 2]) }) }).getLogsPaged(...q);
  check("two hashes for one block are refused", !split.ok && split.failure_class === "hash_disagreement", split);
}

// ---- the filter of a paged log read (#1886) ----
{
  const H = (n, b = "a") => "0x" + (b + n.toString(16)).padStart(64, "0"), T = (c) => "0x" + c.repeat(64);
  const OTHER = "0x" + "cd".repeat(20), MIXED = "0x" + "Ab".repeat(20);
  // Eight blocks, each with the same five events.
  const events = [[ADDR, [T("1")]], [ADDR, [T("2"), T("8")]], [ADDR, [T("3"), T("8"), T("9")]], [OTHER, [T("1"), T("8")]], [ADDR, []]];
  const all = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => events.map(([address, topics], i) => ({ blockNumber: n, blockHash: H(n), logIndex: i, address, topics, data: "0x" })));
  const accepts = (l, { address, topics }) => (address == null || l.address === address.toLowerCase())
    && (topics == null || (l.topics.length >= topics.length && topics.every((t, i) => t === null || [t].flat().map((x) => x.toLowerCase()).includes(l.topics[i]))));
  const node = ({ ignores = false, replaced = false } = {}) => {
    const filters = [];
    let calls = 0;
    const reader = createStrictReader({ network: "ethereum", sleep: async () => {}, adapter: {
      identifyNetwork: async () => { calls += 1; return { ok: true, value: { networkId: "eip155:1" } }; },
      getBlock: async ({ block }) => { calls += 1; return { ok: true, value: { number: block, hash: H(block, replaced && filters.length > 1 ? "b" : "a") } }; },
      getLogs: async (q) => { calls += 1; filters.push(q); return { ok: true, value: all.filter((l) => l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock && (ignores || accepts(l, q))) }; },
    } });
    return { reader, filters, calls: () => calls };
  };
  const shapes = {
    "no filter": {}, "one address": { address: ADDR }, "an address in mixed case": { address: MIXED }, "one topic": { topics: [T("1")] },
    "an OR group": { topics: [[T("1"), T("3")]] }, "a wildcard, then a topic": { topics: [null, T("8")] }, "an address, an OR group and a third position": { address: ADDR, topics: [[T("2"), T("3")], null, T("9")] },
    "a filter nothing matches": { topics: [T("7")] },
  };
  for (const [name, filter] of Object.entries(shapes)) {
    const reference = all.filter((l) => l.blockNumber <= 7 && accepts(l, filter)), got = {};
    for (const maxRange of [1, 2, 3, 7, 50]) {
      const n = node(), r = await n.reader.getLogsPaged({ fromBlock: 1, toBlock: 7, ...filter }, { maxRange });
      got[maxRange] = r.ok && JSON.stringify(r.value) === JSON.stringify(reference) && n.filters.length === Math.ceil(7 / maxRange)
        && n.filters.every((q) => { const { fromBlock, toBlock, ...rest } = q; return JSON.stringify(rest) === JSON.stringify(filter); });
    }
    check(`${name}: every page carries it, and the pages together are the unpaged answer (${reference.length} logs)`, Object.values(got).every(Boolean), got);
  }
  const range = { fromBlock: 1, toBlock: 4 };
  const refused = [{ topics: [] }, { topics: [[]] }, { topics: T("1") }, { topics: [T("1"), undefined] }, { topics: [1] }, { topics: [null, null, null, null, T("1")] }, { address: "" }, { address: [ADDR, OTHER] }, { address: 7 },
    { topic: [T("1")] }, { blockHash: H(1) }, { addresses: [ADDR] }, { topic0: T("1") }];
  for (const filter of refused) {
    const n = node(), r = await n.reader.getLogsPaged({ ...range, ...filter }, { maxRange: 2 });
    check(`the filter ${JSON.stringify(filter).slice(0, 40)} is refused before anything is sent`, !r.ok && r.failure_class === "malformed" && r.error.detail === "log_filter" && r.value === undefined && n.calls() === 0, { r, calls: n.calls() });
  }
  for (const filter of [{ topics: [T("1")] }, { address: ADDR }]) {
    const r = await node({ ignores: true }).reader.getLogsPaged({ ...range, ...filter }, { maxRange: 2 });
    check(`a source that ignores the ${Object.keys(filter)[0]} filter is refused, its events are not handed over`, !r.ok && r.failure_class === "malformed" && r.error.detail === "log_outside_request" && r.partial && r.value === undefined, r);
  }
  const plain = await node({ ignores: true }).reader.getLogsPaged(range, { maxRange: 2 });
  check("without a filter every event of the range is returned, as before", plain.ok && plain.value.length === 20, plain.value?.length);
  const moved = await node({ replaced: true }).reader.getLogsPaged({ ...range, topics: [T("1")] }, { maxRange: 2 });
  check("a replaced block refuses a filtered range too", !moved.ok && moved.failure_class === "hash_disagreement" && moved.value === undefined, moved);

  // The same through the real adapter: the node receives the topics in lower case, on every page.
  const real = rig(), sent = [], send = real.gw.transport.send.bind(real.gw.transport);
  real.gw.transport.send = (b) => { for (const q of [b].flat()) if (q.method === "eth_getLogs") sent.push(q.params[0]); return send(b); };
  const r = await real.reader.getLogsPaged({ fromBlock: 300, toBlock: 999, address: ADDR, topics: [TOPIC] }, { maxRange: 100 });
  check("through the HTTPS adapter: seven pages, each with the address and the topic", r.ok && r.value.length === 4 && sent.length === 7 && sent.every((q) => q.address === ADDR && JSON.stringify(q.topics) === JSON.stringify([TOPIC])), { r, sent });
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
