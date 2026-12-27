/* Provider failure matrix (#147, tier part).
 *
 * For every outbound read in docs/coverage-inventory.json (#141), on every
 * chain, injects each failure kind in test/lib/provider-faults.mjs into every
 * provider and asserts:
 *   - the read returns its documented total-failure result, after trying
 *     every available tier in the documented order;
 *   - a failure on the first tier only falls back to the next tier, which
 *     answers, and the answer names that tier as its `source` where the read
 *     records one;
 *   - a failure is distinguishable from a verified-empty answer, or the read
 *     is one the inventory already classes as silent (#119);
 *   - a failing read makes no more outbound calls than its tier count allows,
 *     and one that asks a busy provider again (`busy_retry` in the inventory)
 *     makes exactly the documented number.
 *
 * Reads that currently turn an injected outage into something that looks
 * like data are registered in test/known-failures.json (#568) with the issue
 * that owns the fix. The suite pins today's behaviour: when the code is fixed
 * the entry stops matching and the suite asks for it to be retired.
 *
 * Fail-closed: the harness throws on any request to a host it does not know,
 * and the suite fails if any such request happened. No network, no secrets.
 * All data is synthetic and does not describe a customer wallet or a verified
 * production incident.
 */
import { readFileSync } from "node:fs";
import { CHAINS } from "../worker/lib/chains.js";
import * as providers from "../worker/lib/providers.js";
import * as prices from "../worker/lib/prices.js";
import * as nft from "../worker/lib/nft.js";
import { loadInventory, tiersFor } from "../scripts/coverage-inventory.mjs";
import {
  installProviderHarness, FAULT_KINDS, SYNTH, OVERRIDE_HOST, forgetfulKv,
} from "./lib/provider-faults.mjs";
import { report as providerConfig, varNames, NODES } from "../scripts/provider-config-check.mjs";
import { createRegister, load } from "./lib/known-failures.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 1200)));
}

const inv = loadInventory();
const outbound = inv.operations.filter((o) => o.outbound);
const SILENT = new Set(["zero", "empty-object", "empty-array"]);
// The fault kinds with which the explorer says "too many calls this second". No other is asked again.
const BUSY = new Set(["http429", "http429-retry-after", "error-envelope"]);
let pauses = [];
providers.EXPLORER_RETRY.wait = async (ms) => { pauses.push(ms); };

const A = SYNTH.wallet, T = SYNTH.token;
const INVOKE = {
  ethCall: (c, env) => providers.ethCall(c, env, T, "0x70a08231" + "0".repeat(64)),
  alchemyRpcBatch: (c, env) => providers.alchemyRpcBatch(c, env, [{ method: "eth_blockNumber", params: [] }]),
  etherscanCall: (c, env) => providers.etherscanCall(c, env, { module: "account", action: "balance", address: A, tag: "latest" }),
  getNativeBalance: (c, env) => providers.getNativeBalance(c, env, A),
  getErc20Balances: (c, env) => providers.getErc20Balances(c, env, A),
  getFirstTxTimestamp: (c, env) => providers.getFirstTxTimestamp(c, env, A),
  getFirstTxTimestamps: (c, env) => providers.getFirstTxTimestamps([c], env, A).then((r) => r[0]),
  getLatestBlockNumber: (c, env) => providers.getLatestBlockNumber(c, env),
  getTransactionCount: (c, env) => providers.getTransactionCount(c, env, A),
  moralisTokens: (c, env) => providers.moralisTokens(c, env, A),
  priceTokens: (c, env) => prices.priceTokens(c, env, [T], "USD"),
  priceNative: (c, env) => prices.priceNative(c, env, "USD"),
  priceTokensWithFallback: (c, env) => prices.priceTokensWithFallback(c, env, [{ contract: T, symbol: "SYN" }], "USD"),
  priceMultipleNatives: (c, env) => prices.priceMultipleNatives(env, "USD", [c.nativeCoingeckoId]),
  // #123: the reader returns a #119 value object. An observed answer is
  // compared by its collections; an outage stays the object, which
  // classify() reads as "status-unavailable" (the inventory's documented result).
  getNftCollections: (c, env) => nft.getNftCollections(c, env, A).then((r) => (r && r.status === "unavailable" ? r : r.collections)),
  getAllNftCollections: (c, env) => nft.getAllNftCollections(env, A, [c]).then((r) => r[0].collections),
};

// Today's behaviour that the matrix flags is registered in
// test/known-failures.json (#568) as "<read>:<fault kind>" with its signature:
// `result`, the observed result class, and `tiers`, whether the read stopped at
// the first tier or tried them all ("all", "first" or "stops-at-<provider>").
// The defect must still match on every chain; a different result, a different
// tier shape, or an expired entry fails the suite. Retire an entry when its
// fix lands. getNftCollections / getAllNftCollections:error-envelope were fixed
// by #123 (#281): a 200 error body is unavailable and the next tier is tried.
const KF = createRegister("provider-matrix");

function classify(threw, v) {
  if (threw) return "throws";
  if (v === null) return "null";
  if (v === 0) return "zero";
  if (Array.isArray(v)) {
    if (v.length === 0) return "empty-array";
    if (v.every((x) => x === undefined || x === null)) return "all-slots-empty";
    return "value";
  }
  if (v && typeof v === "object") {
    if (v.ok === false) return "ok-false";
    // A #119 value object that says it has no value (the #123 NFT reader).
    if (v.status === "unavailable" && "collections" in v) return "status-unavailable";
    if (Object.keys(v).length === 0) return "empty-object";
    if ("status" in v || "error" in v) return "error-as-data";
  }
  return "value";
}

const ALL_KEYS = ["ALCHEMY_KEY", "MORALIS_KEY", "ETHERSCAN_API_KEY", "COINGECKO_KEY"];
function envFor(chain) {
  return {
    CACHE: forgetfulKv,
    ALCHEMY_KEY: "test-key", MORALIS_KEY: "test-key", ETHERSCAN_API_KEY: "test-key", COINGECKO_KEY: "test-key",
    [`RPC_URL_${chain.chainId}`]: `https://${OVERRIDE_HOST}/`,
  };
}
const envNames = (chain) => [...ALL_KEYS, `RPC_URL_${chain.chainId}`];

const h = installProviderHarness();
async function run(fn, chain, { fault = () => null, mode = "healthy" } = {}) {
  h.reset();
  h.fault = fault;
  h.mode = mode;
  let v, threw = false;
  try { v = await INVOKE[fn](chain, envFor(chain)); } catch { threw = true; }
  const seq = h.calls.map((c) => c.provider).filter((p, i, a) => i === 0 || a[i - 1] !== p);
  return { kind: classify(threw, v), v, seq, calls: h.calls.length };
}

check("every outbound inventory row has a matrix invoker",
  outbound.every((o) => INVOKE[o.fn]) && Object.keys(INVOKE).length === outbound.length,
  { missing: outbound.filter((o) => !INVOKE[o.fn]).map((o) => o.fn) });

const problems = { healthy: [], fault: [], fallback: [], distinguish: [], budget: [] };
const defectSeen = new Map();

for (const op of outbound) {
  const chains = op.per_chain ? CHAINS : [CHAINS[0]];
  for (const chain of chains) {
    const tiers = tiersFor(inv, op, chain, envNames(chain));
    if (!tiers.length) continue;

    // Healthy: the first available tier answers and nothing else is called.
    const ok = await run(op.fn, chain);
    if (ok.kind !== "value" || JSON.stringify(ok.seq) !== JSON.stringify([tiers[0]])) {
      problems.healthy.push({ fn: op.fn, chain: chain.id, got: ok.kind, seq: ok.seq, want: tiers[0] });
    }

    // Verified empty answer from every provider.
    const empty = await run(op.fn, chain, { mode: "empty" });

    for (const kind of FAULT_KINDS) {
      const again = op.busy_retry && BUSY.has(kind) ? op.busy_retry : null;
      const wantSeq = again && tiers.at(-1) !== again.provider ? [...tiers, again.provider] : tiers;
      const got = await run(op.fn, chain, { fault: () => kind });
      const key = `${op.fn}:${kind}`;
      const entry = KF.has(key) ? KF.entry(key) : null;
      const defect = entry ? entry.signature : null;
      if (defect) {
        // `tiers` in a defect: "all" (every available tier tried), "first"
        // (stopped after the first), or "stops-at-<provider>".
        const isPrefix = JSON.stringify(tiers.slice(0, got.seq.length)) === JSON.stringify(got.seq);
        const shapeOk = !isPrefix ? false
          : defect.tiers === "all" ? got.seq.length === tiers.length
          : defect.tiers === "first" ? got.seq.length === 1
          : got.seq.at(-1) === defect.tiers.replace("stops-at-", "");
        const tierShape = got.seq.join(">");
        // Observed in the register's terms: the registered tier shape when the
        // calls fit it, otherwise the actual sequence.
        const al = KF.allowance(key, { result: got.kind, tiers: shapeOk ? defect.tiers : tierShape });
        const matches = al.status === "allowed";
        if (!defectSeen.has(key)) defectSeen.set(key, { matched: 0, unmatched: [] });
        const s = defectSeen.get(key);
        if (matches) s.matched++; else s.unmatched.push({ chain: chain.id, got: got.kind, tierShape, allowance: al.status });
      } else if (got.kind !== op.on_total_failure || JSON.stringify(got.seq) !== JSON.stringify(wantSeq)) {
        problems.fault.push({ fn: op.fn, chain: chain.id, kind, want: { result: op.on_total_failure, tiers: wantSeq }, got: { result: got.kind, seq: got.seq } });
      }
      // A failing read may try each tier; the price fallback also runs a
      // symbol search on its first tier. Anything beyond that is a storm.
      if (op.busy_retry ? got.calls !== tiers.length + (again ? again.times : 0) : got.calls > tiers.length * 2) {
        problems.budget.push({ fn: op.fn, chain: chain.id, kind, calls: got.calls, tiers: tiers.length });
      }

      if (kind === "http5xx" && !defect) {
        const sameAsEmpty = got.kind === empty.kind && JSON.stringify(got.v) === JSON.stringify(empty.v);
        if (sameAsEmpty !== SILENT.has(op.on_total_failure)) {
          problems.distinguish.push({ fn: op.fn, chain: chain.id, failure: got.kind, empty: empty.kind, silentInInventory: SILENT.has(op.on_total_failure) });
        }
      }
    }

    // First tier down, next tier up: the read falls back and says so.
    if (tiers.length > 1) {
      const first = tiers[0];
      const fb = await run(op.fn, chain, { fault: (r) => (r.provider === first ? "http5xx" : null) });
      const sources = Array.isArray(fb.v) ? [...new Set(fb.v.map((x) => x && x.source).filter(Boolean))] : [];
      const sourceOk = sources.length === 0 || (sources.length === 1 && sources[0] === tiers[1]);
      if (fb.kind !== "value" || fb.seq[0] !== first || fb.seq[1] !== tiers[1] || !sourceOk) {
        problems.fallback.push({ fn: op.fn, chain: chain.id, got: fb.kind, seq: fb.seq, sources, want: tiers.slice(0, 2) });
      }
    }
  }
}

check("healthy providers: every read answers from its first available tier only",
  problems.healthy.length === 0, problems.healthy.slice(0, 5));
check(`every read × chain × {${FAULT_KINDS.join(", ")}} returns the documented total-failure result after every tier`,
  problems.fault.length === 0, problems.fault.slice(0, 5));
check("first tier down: every multi-tier read falls back to the next tier and records it as the source",
  problems.fallback.length === 0, problems.fallback.slice(0, 5));
check("a failure is distinguishable from a verified-empty answer unless the inventory already classes the read as silent (#119)",
  problems.distinguish.length === 0, problems.distinguish.slice(0, 5));
check("no failing read makes more than two calls per available tier, and one that asks a busy provider again makes exactly the documented number",
  problems.budget.length === 0, problems.budget.slice(0, 5));

for (const e of load().entries.filter((x) => x.suite === "provider-matrix")) {
  const s = defectSeen.get(e.case);
  check(`known defect still present (${e.issue}, ${e.cause}) — ${e.case}: ${e.note}`,
    s && s.matched > 0 && s.unmatched.length === 0,
    s ? { unmatched: s.unmatched.slice(0, 3), hint: "fixed? retire it in test/known-failures.json with a check of the fixed behaviour" } : "never exercised");
}
console.log(KF.line());

// Every fault kind reaches every provider the inventory names.
const exercised = new Set();
h.reset();
for (const op of outbound) for (const p of op.tiers) exercised.add(p);
check("the matrix exercises every provider in the inventory",
  Object.keys(inv.providers).every((p) => exercised.has(p)),
  Object.keys(inv.providers).filter((p) => !exercised.has(p)));

// Fail closed: a request to an unknown host throws with its identity and no
// credential.
let msg = "";
try { await fetch("https://unknown-upstream.invalid/v1/thing?apikey=SECRET-123"); } catch (e) { msg = e.message; }
check("an unstubbed request fails with its identity and without its query string",
  msg.includes("GET unknown-upstream.invalid/v1/thing") && !msg.includes("SECRET-123"), msg);
check("no matrix case reached an unknown host", h.unmatched.length === 1, h.unmatched);
// #119: the CoinGecko 200 error body is no longer returned or cached as a
// price map. A recording KV sees every write the read attempts.
{
  const puts = [];
  const rec = { get: async () => null, put: async (k, v) => { puts.push(k); }, delete: async () => {} };
  h.reset(); h.mode = "healthy"; h.fault = (r) => (r.provider === "coingecko" ? "error-envelope" : null);
  const env = { ...envFor(CHAINS[0]), CACHE: rec };
  const v = await prices.priceTokens(CHAINS[0], env, [T], "USD").catch(() => "threw");
  check("priceTokens: a CoinGecko error body is an empty price map and is not cached (#119)",
    v && typeof v === "object" && Object.keys(v).length === 0 && !puts.some((k) => k.startsWith("px:tok:")), { v, puts });
}
// The explorer's refusal text is not the contract's answer. Handed on, it decodes to zeros and the
// operator's node is never asked.
{
  h.reset(); h.mode = "healthy"; h.fault = (r) => (r.provider === "etherscan" ? "error-envelope" : null);
  const { ALCHEMY_KEY, ...env } = envFor(CHAINS[0]);
  const node = await INVOKE.ethCall(CHAINS[0], env), asked = h.calls.map((c) => c.provider).join(">");
  check("ethCall: while the explorer refuses, the operator's node gives the answer",
    node === "0x" + SYNTH.tokenRaw.slice(2).padStart(64, "0") && asked === "override", { node, asked });
  h.fault = (r) => (r.provider === "override" ? "http5xx" : null); h.calls.length = 0;
  check("ethCall: while the node is down, the explorer gives it",
    await INVOKE.ethCall(CHAINS[0], env) === node && h.calls.map((c) => c.provider).join(">") === "override>etherscan", h.calls);
  h.fault = (r) => (r.provider === "etherscan" ? "error-envelope" : null);
  delete env[`RPC_URL_${CHAINS[0].chainId}`];
  const none = await INVOKE.ethCall(CHAINS[0], env);
  check("ethCall: without a node a refused read is null, never the refusal text", none === null, none);
}
// The explorer's token list. It leaves with the other reads of a scan, so it can be the one too many in
// that second, and a balance on it that nobody read is not a token the wallet does not hold.
{
  const C1 = CHAINS[0], NODE = `RPC_URL_${C1.chainId}`, env = { CACHE: forgetfulKv, ETHERSCAN_API_KEY: "test-key" };
  const tokens = async (fault, over = {}) => {
    h.reset(); h.mode = "healthy"; pauses = [];
    let lists = 0;
    h.fault = (r) => fault(r, r.params.action === "tokentx" ? ++lists : 0);
    const v = await providers.getErc20Balances(C1, { ...env, ...over }, A).catch(() => "threw");
    return { v: Array.isArray(v) ? v.map((t) => t.amount) : v, asked: h.calls.map((c) => `${c.provider}:${c.method}`), pauses };
  };
  const list = "etherscan:tokentx", read = "etherscan:eth_call", node = { [NODE]: `https://${OVERRIDE_HOST}/` };
  const same = (got, want) => JSON.stringify(got) === JSON.stringify(want);
  let r = await tokens((q, n) => (n === 1 ? "error-envelope" : null));
  check("token list: a busy explorer is asked once more, 1.4 seconds later", same(r, { v: [1000], asked: [list, list, read], pauses: [1400] }), r);
  r = await tokens((q, n) => (n ? "http429" : null));
  check("token list: busy twice is a failed read, and it ends there", same(r, { v: "threw", asked: [list, list], pauses: [1400] }), r);
  r = await tokens((q, n) => (n ? "http5xx" : null));
  check("token list: an outage is not asked again", same(r, { v: "threw", asked: [list], pauses: [] }), r);
  const refused = (q) => (q.provider === "etherscan" && q.params.action === "eth_call" ? "error-envelope" : null);
  r = await tokens(refused, node);
  check("token balance: the operator's node reads it while the explorer refuses", same([r.v, r.asked], [[1000], [list, "override:eth_call"]]), r);
  r = await tokens(refused);
  check("token balance: read by nobody, the list is a failed read and not one without that token", r.v === "threw" && r.asked.length === 2, r);
  // A token whose contract refuses the question has no balance to show, on any day.
  const viaHarness = globalThis.fetch;
  globalThis.fetch = async (input, init) => (new URL(String(input)).searchParams.get("action") === "eth_call"
    ? Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }) : viaHarness(input, init));
  r = await tokens(() => null);
  globalThis.fetch = viaHarness;
  // Alchemy lists the token and does not say how many decimals it has.
  const details = (q) => (Array.isArray(q.rpc) && q.rpc[0]?.method === "alchemy_getTokenMetadata" ? "http429" : null);
  let d = await tokens(details, { ALCHEMY_KEY: "test-key" });
  check("token details: when they do not arrive, the next source is asked and no decimals are guessed", same(d.v, [1000]) && d.asked.includes(list), d);
  d = await tokens((q, n) => details(q) || (n ? "http5xx" : null), { ALCHEMY_KEY: "test-key" });
  check("token details: when no source has them, the balances are a failed read", d.v === "threw", d);
  check("token balance: a contract that reverts is left out, and the rest of the list stands", same(r.v, []), r);
}
// An answer without the quantity asked for is a failed read. It used to be a balance of 0, an empty wallet,
// or an amount at 18 decimals that nobody had given.
{
  const viaHarness = globalThis.fetch, C1 = CHAINS[0], word = (n) => "0x" + n.toString(16).padStart(64, "0");
  const RAW = 10000n * 10n ** 6n, X = (n) => "0x" + String(n).repeat(40);
  const reverts = { error: { code: 3, message: "execution reverted" } }, busy = { error: { code: 429, message: "rate limited" } };
  // `says`: what a source answers, by method, action or path end. A function gets the parameters.
  const ask = async (fn, key, says) => {
    let calls = 0;
    const of = (k, p) => { const a = says[k]; return typeof a === "function" ? a(p) : a; };
    globalThis.fetch = async (input, init = {}) => {
      calls++;
      const u = new URL(String(input)), q = u.searchParams;
      if (u.hostname.endsWith(".g.alchemy.com")) {
        const one = (c) => ({ jsonrpc: "2.0", id: c.id, ...(of(c.method === "eth_call" ? c.params[0].data.slice(0, 10) : c.method, c.params) || busy) });
        const b = JSON.parse(init.body);
        return Response.json(Array.isArray(b) ? b.map(one) : one(b));
      }
      const act = u.hostname === "api.etherscan.io" ? (q.get("action") === "eth_call" ? q.get("data").slice(0, 10) : q.get("action")) : u.pathname.split("/").at(-1);
      return Response.json(of(act, [{ to: q.get("to") }]) ?? { status: "0", message: "NOTOK", result: "Invalid API Key" });
    };
    const v = await providers[fn](C1, { CACHE: forgetfulKv, [key]: "test-key" }, A).catch(() => "threw");
    globalThis.fetch = viaHarness;
    return { v: Array.isArray(v) ? v.map((t) => [t.symbol, t.amount, t.decimals]) : v, calls };
  };
  const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
  const [AL, MO, EX] = ["ALCHEMY_KEY", "MORALIS_KEY", "ETHERSCAN_API_KEY"], DEC = "0x313ce567", BAL = "0x70a08231";
  const native = (key, says) => ask("getNativeBalance", key, says).then((r) => r.v);
  eq("native balance: no number in the answer is a failed read at every source, and a real 0 is 0", [
    await native(AL, { eth_getBalance: { result: null } }), await native(AL, { eth_getBalance: {} }), await native(AL, { eth_getBalance: { result: "0x" } }),
    await native(EX, { balance: { status: "1", result: "" } }), await native(EX, { balance: { status: "1", result: "Max rate limit reached" } }),
    await native(AL, { eth_getBalance: { result: "0x0" } }), await native(EX, { balance: { status: "1", result: "0" } }),
  ], ["threw", "threw", "threw", "threw", "threw", 0, 0]);

  const list = (...rows) => ({ result: { tokenBalances: rows.map(([n, tokenBalance]) => ({ contractAddress: X(n), tokenBalance })) } });
  const meta = (decimals) => (p) => ({ result: { symbol: "T" + p[0][2], name: "T", decimals } });
  const alchemy = async (says) => (await ask("getErc20Balances", AL, { alchemy_getTokenMetadata: meta(6), ...says })).v;
  eq("Alchemy: no token list is a failed read, an empty one is not",
    [await alchemy({ alchemy_getTokenBalances: { result: {} } }), await alchemy({ alchemy_getTokenBalances: list() })], ["threw", []]);
  const gap = { alchemy_getTokenBalances: list([1, word(RAW)], [2, null]) };
  eq("Alchemy: for a row without a balance the contract is asked", await alchemy({ ...gap, [BAL]: { result: word(RAW) } }), [["T1", 10000, 6], ["T2", 10000, 6]]);
  eq("Alchemy: a contract that reverts has no balance, and one that nobody could ask fails the read",
    [await alchemy({ ...gap, [BAL]: reverts }), await alchemy({ ...gap, [BAL]: busy })], [[["T1", 10000, 6]], "threw"]);
  const nodec = { alchemy_getTokenBalances: list([1, word(RAW)], [2, word(RAW)]), alchemy_getTokenMetadata: (p) => meta(p[0] === X(1) ? 6 : null)(p) };
  eq("Alchemy: decimals that are not given are read from the contract, not taken for 18", await alchemy({ ...nodec, [DEC]: { result: word(6) } }), [["T1", 10000, 6], ["T2", 10000, 6]]);
  eq("Alchemy: decimals that nobody could read fail the read", await alchemy({ ...nodec, [DEC]: busy }), "threw");
  // Anybody can send a wallet a token, so what a token itself says must not end the scan.
  eq("a token that has no decimals, or impossible ones, is left out and ends no scan",
    [await alchemy({ ...nodec, [DEC]: reverts }), await alchemy({ ...nodec, [DEC]: { result: "0x" } }), await alchemy({ ...nodec, [DEC]: { result: "0x" + "f".repeat(64) } }), await alchemy({ ...nodec, [DEC]: { result: "0x06" } })],
    Array(4).fill([["T1", 10000, 6]]));

  const moralis = (row, says = {}) => ask("getErc20Balances", MO, { erc20: [{ token_address: X(1), symbol: "T1", name: "T", balance: String(RAW), decimals: "6", ...row }], ...says }).then((r) => r.v);
  eq("Moralis: a balance or decimals that are not given are not guessed",
    [await moralis({}), await moralis({ balance: null }), await moralis({ decimals: null })], [[["T1", 10000, 6]], "threw", "threw"]);

  const transfers = (tokenDecimal, n = 1) => ({ status: "1", result: Array.from({ length: n }, (_, i) => ({ contractAddress: X(i + 1), tokenSymbol: "T" + (i + 1), tokenName: "T", tokenDecimal })) });
  const explorer = (says) => ask("getErc20Balances", EX, { [BAL]: { jsonrpc: "2.0", id: 1, result: word(RAW) }, ...says });
  let e = await explorer({ tokentx: transfers(""), [DEC]: { jsonrpc: "2.0", id: 1, result: word(6) } });
  eq("explorer: decimals that are not given are read from the contract", [e.v, e.calls], [[["T1", 10000, 6]], 3]);
  e = await explorer({ tokentx: transfers("") });
  eq("explorer: decimals that nobody could read fail the read", e.v, "threw");
  eq("explorer: an answer that is no list, and a balance that is no number, are failed reads",
    [(await explorer({ tokentx: { status: "1", result: "text" } })).v, (await explorer({ tokentx: transfers("6"), [BAL]: { jsonrpc: "2.0", id: 1, result: "refused" } })).v], ["threw", "threw"]);
  eq("explorer: a token of 0 decimals is not shown at 18", (await explorer({ tokentx: transfers("0") })).v, []);
}
// Which keys a whole scan needs (SECRETS.md), read from names alone.
{
  const vars = varNames(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const code = (...names) => providerConfig(names.map((name) => ({ name, type: "secret_text" })), vars).code;
  const E = "ETHERSCAN_API_KEY", AL = "ALCHEMY_KEY", MO = "MORALIS_KEY";
  check("provider set-up: the names under vars are found, and Ethereum's node is one of them", vars.includes("ETH_RPC_URL") && vars.length > 5 && !vars.some((v) => /:|\//.test(v)), vars);
  const got = [code(E, AL), code(E, MO, ...NODES), code(E, MO), code(E, ...NODES), code(E, MO, ...NODES.slice(1)), code(E), code(AL), code()];
  check("provider set-up: only the two complete ones pass, as in the table of SECRETS.md", JSON.stringify(got) === "[0,0,1,1,1,1,1,1]", got);
  const diag = (keys_present) => providerConfig({ keys_present }, vars).code;
  const viaDiag = [diag({ [E]: true, [AL]: true, [MO]: false }), diag({ [E]: true, [AL]: false, [MO]: false }), diag({ [E]: true, [AL]: false, [MO]: true })];
  check("provider set-up: from the diagnostic route, what it does not list stays unknown and is not a no", JSON.stringify(viaDiag) === "[0,1,2]", viaDiag);
  const LEAK = "synthetic-value-that-must-not-show";
  const texts = [LEAK, { [AL]: LEAK }, [LEAK], [{ name: LEAK, value: LEAK }, { name: AL, value: LEAK }], { keys_present: { [AL]: LEAK, [LEAK]: true } }, null].map((i) => providerConfig(i, vars));
  check("provider set-up: whatever comes in, no value and no unknown name comes out", texts.every((t) => !t.text.includes(LEAK)) && [0, 1, 2, 5].every((i) => texts[i].code === 2), texts);
}
h.restore();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} provider-matrix checks passed`);
process.exit(failed.length ? 1 : 0);
