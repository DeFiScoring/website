/* Provider scenario matrix (#147, second half).
 *
 * The tier matrix (test/provider-matrix.mjs) covers total failures. This suite
 * covers the four kinds that are not total failures, listed in SCENARIO_KINDS
 * in test/lib/provider-faults.mjs:
 *
 *   timeout-then-success  the first call times out and every later call answers.
 *                         A multi-tier read must answer from a later tier. A
 *                         single-tier read returns its documented total-failure
 *                         result: there is no in-request retry, and the next
 *                         scheduled tick is the retry (#144).
 *   partial-page          a list answers with a continuation marker, or a
 *                         JSON-RPC batch drops a slot. The result must not
 *                         look complete.
 *   stale-payload         a price answer carries an observation time years old.
 *                         The result must expose that time, or refuse the price.
 *   conflicting-tier      two price tiers answer the same key differently. The
 *                         first tier must win, later tiers must be asked only
 *                         for keys still missing, and the result should say
 *                         which tier priced each key.
 *
 * Today's gaps are listed in FINDINGS as strict expected failures. A finding
 * that starts passing fails the suite until it is removed, so the list stays
 * accurate. Fail-closed harness, no network, synthetic data only. Nothing
 * here describes a customer wallet or a verified production incident.
 */
import { CHAINS } from "../worker/lib/chains.js";
import * as providers from "../worker/lib/providers.js";
import * as prices from "../worker/lib/prices.js";
import * as nft from "../worker/lib/nft.js";
import { loadInventory, tiersFor } from "../scripts/coverage-inventory.mjs";
import {
  installProviderHarness, SCENARIO_KINDS, FAULT_KINDS, SYNTH, OVERRIDE_HOST, forgetfulKv,
} from "./lib/provider-faults.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 1200)));
}

const inv = loadInventory();
const outbound = inv.operations.filter((o) => o.outbound);
const A = SYNTH.wallet, T = SYNTH.token;
const T2 = "0x00000000000000000000000000000000000000d4";
const OLD_SEC = 1_600_000_000; // 2020-09-13, years before any test run

const INVOKE = {
  ethCall: (c, env) => providers.ethCall(c, env, T, "0x70a08231" + "0".repeat(64)),
  alchemyRpcBatch: (c, env) => providers.alchemyRpcBatch(c, env, [{ method: "eth_blockNumber", params: [] }, { method: "eth_gasPrice", params: [] }]),
  etherscanCall: (c, env) => providers.etherscanCall(c, env, { module: "account", action: "balance", address: A, tag: "latest" }),
  getNativeBalance: (c, env) => providers.getNativeBalance(c, env, A),
  getErc20Balances: (c, env) => providers.getErc20Balances(c, env, A),
  getFirstTxTimestamp: (c, env) => providers.getFirstTxTimestamp(c, env, A),
  getLatestBlockNumber: (c, env) => providers.getLatestBlockNumber(c, env),
  getTransactionCount: (c, env) => providers.getTransactionCount(c, env, A),
  priceTokens: (c, env) => prices.priceTokens(c, env, [T], "USD"),
  priceNative: (c, env) => prices.priceNative(c, env, "USD"),
  priceTokensWithFallback: (c, env) => prices.priceTokensWithFallback(c, env, [{ contract: T, symbol: "SYN" }], "USD"),
  priceMultipleNatives: (c, env) => prices.priceMultipleNatives(env, "USD", [c.nativeCoingeckoId]),
  // Since #123/#281 an unreadable chain is { status: "unavailable", collections: null } (as in provider-matrix).
  getNftCollections: (c, env) => nft.getNftCollections(c, env, A).then((r) => (r && r.status === "unavailable" ? r : r && "collections" in r ? r.collections : r)),
  getAllNftCollections: (c, env) => nft.getAllNftCollections(env, A, [c]).then((r) => r[0].collections),
};

function classify(threw, v) {
  if (threw) return "throws";
  if (v === null) return "null";
  if (v === 0) return "zero";
  if (Array.isArray(v)) return v.length === 0 ? "empty-array" : "value";
  if (v && typeof v === "object") {
    if (v.ok === false) return "ok-false";
    if (v.status === "unavailable" && "collections" in v) return "status-unavailable";
    if (Object.keys(v).length === 0) return "empty-object";
  }
  return "value";
}

const ALL_KEYS = ["ALCHEMY_KEY", "MORALIS_KEY", "ETHERSCAN_API_KEY", "COINGECKO_KEY"];
const envFor = (chain) => ({
  CACHE: forgetfulKv,
  ALCHEMY_KEY: "test-key", MORALIS_KEY: "test-key", ETHERSCAN_API_KEY: "test-key", COINGECKO_KEY: "test-key",
  [`RPC_URL_${chain.chainId}`]: `https://${OVERRIDE_HOST}/`,
});
const envNames = (chain) => [...ALL_KEYS, `RPC_URL_${chain.chainId}`];

const h = installProviderHarness();
async function run(fn, chain, { fault = () => null, transform = null } = {}) {
  h.reset();
  h.fault = fault;
  h.transform = transform;
  h.mode = "healthy";
  let v, threw = false;
  try { v = await (typeof fn === "function" ? fn(chain, envFor(chain)) : INVOKE[fn](chain, envFor(chain))); } catch { threw = true; }
  const seq = h.calls.map((c) => c.provider).filter((p, i, a) => i === 0 || a[i - 1] !== p);
  return { kind: classify(threw, v), v, seq, calls: h.calls.length };
}

check("the four scenario kinds are declared and none is also a total-failure kind",
  SCENARIO_KINDS.length === 4 && SCENARIO_KINDS.every((k) => !FAULT_KINDS.includes(k)), SCENARIO_KINDS);
check("every outbound inventory row has a scenario invoker",
  outbound.every((o) => INVOKE[o.fn]) && Object.keys(INVOKE).length === outbound.length,
  outbound.filter((o) => !INVOKE[o.fn]).map((o) => o.fn));

/* ---------- timeout-then-success, every read × every chain ---------- */
const tts = { multi: [], single: [], budget: [] };
let ttsCases = 0;
for (const op of outbound) {
  const chains = op.per_chain ? CHAINS : [CHAINS[0]];
  for (const chain of chains) {
    const tiers = tiersFor(inv, op, chain, envNames(chain));
    if (!tiers.length) continue;
    ttsCases++;
    const got = await run(op.fn, chain, { fault: (r) => (r.call === 0 ? "timeout" : null) });
    if (got.seq[0] !== tiers[0]) tts.multi.push({ fn: op.fn, chain: chain.id, why: "first call not on first tier", seq: got.seq });
    if (tiers.length > 1) {
      if (got.kind !== "value") tts.multi.push({ fn: op.fn, chain: chain.id, got: got.kind, seq: got.seq });
    } else if (got.kind !== op.on_total_failure) {
      tts.single.push({ fn: op.fn, chain: chain.id, got: got.kind, want: op.on_total_failure });
    }
    if (got.calls > tiers.length * 2 + 1) tts.budget.push({ fn: op.fn, chain: chain.id, calls: got.calls, tiers: tiers.length });
  }
}
check(`timeout-then-success: every multi-tier read answers from a later tier (${ttsCases} read × chain cases)`,
  tts.multi.length === 0, tts.multi.slice(0, 5));
check("timeout-then-success: a single-tier read returns its documented total-failure result (no in-request retry; the next tick retries)",
  tts.single.length === 0, tts.single.slice(0, 5));
check("timeout-then-success: no read spends more than two calls per tier plus the one that timed out",
  tts.budget.length === 0, tts.budget.slice(0, 5));

/* ---------- explicit scenario cases ---------- */
const C = CHAINS[0];
const down = (...ps) => (r) => (ps.includes(r.provider) ? "http5xx" : null);
const marked = (v) => {
  // Anything that tells a caller the answer is incomplete or dated.
  const s = JSON.stringify(v ?? null);
  return /"(partial|complete|truncated|pageKey|cursor|continuation|next)"\s*:/.test(s);
};
const dated = (v) => /"(observed_at|observedAt|as_of|asOf|last_updated_at|timestamp|stale)"\s*:/.test(JSON.stringify(v ?? null));
const hasSource = (m) => m && typeof m === "object" && Object.values(m).every((e) => e && typeof e === "object" && "source" in e);

const llamaPrice = (price, ts) => (r, b) => {
  if (r.provider === "defillama") for (const k in b.coins) { b.coins[k].price = price; if (ts) b.coins[k].timestamp = ts; }
  return b;
};

const CASES = [
  // partial-page
  { id: "batch-slot-dropped", kind: "partial-page", read: "alchemyRpcBatch",
    opts: { transform: (r, b) => (Array.isArray(b) && Array.isArray(r.rpc) ? b.slice(0, -1) : b) },
    ok: (g) => g.kind === "throws" || marked(g.v) },
  { id: "erc20-alchemy-pagekey", kind: "partial-page", read: "getErc20Balances",
    opts: { transform: (r, b) => (b?.result?.tokenBalances ? { ...b, result: { ...b.result, pageKey: "next-page" } } : b) },
    ok: (g) => g.kind === "throws" || marked(g.v) },
  { id: "erc20-metadata-slot-dropped-keeps-amount", kind: "partial-page", read: "getErc20Balances",
    opts: { transform: (r, b) => (Array.isArray(b) && Array.isArray(r.rpc) && r.rpc[0]?.method === "alchemy_getTokenMetadata" ? b.slice(0, -1) : b) },
    ok: (g) => g.kind === "value" && g.v[0]?.amount === 1000 && g.v[0]?.contract === T },
  { id: "nft-alchemy-pagekey", kind: "partial-page", read: "getNftCollections",
    opts: { transform: (r, b) => (b?.contracts ? { ...b, pageKey: "next-page" } : b) },
    ok: (g) => g.kind === "throws" || marked(g.v) },
  { id: "nft-moralis-cursor", kind: "partial-page", read: "getNftCollections",
    opts: { fault: down("alchemy"), transform: (r, b) => (r.provider === "moralis" && b?.result ? { ...b, cursor: "next-page" } : b) },
    ok: (g) => g.kind === "throws" || marked(g.v) },
  { id: "nft-reservoir-continuation", kind: "partial-page", read: "getNftCollections",
    opts: { fault: down("alchemy", "moralis"), transform: (r, b) => (b?.collections ? { ...b, continuation: "next-page" } : b) },
    ok: (g) => g.kind === "throws" || marked(g.v) },
  // stale-payload
  { id: "native-price-coingecko-time-dropped", kind: "stale-payload", read: "priceNative",
    opts: { transform: (r, b) => { if (r.provider === "coingecko") for (const k in b) b[k].last_updated_at = OLD_SEC; return b; } },
    ok: (g) => g.kind !== "value" || dated(g.v) },
  { id: "token-price-defillama-time-dropped", kind: "stale-payload", read: "priceTokensWithFallback",
    opts: { fault: down("coingecko"), transform: llamaPrice(1.25, OLD_SEC) },
    ok: (g) => g.kind !== "value" || dated(g.v) },
  { id: "native-prices-defillama-time-dropped", kind: "stale-payload", read: "priceMultipleNatives",
    opts: { fault: down("coingecko"), transform: llamaPrice(1.25, OLD_SEC) },
    ok: (g) => g.kind !== "value" || dated(g.v) },
  // conflicting-tier
  { id: "tokens-first-tier-wins", kind: "conflicting-tier",
    read: (c, env) => prices.priceTokensWithFallback(c, env, [{ contract: T, symbol: "SYN" }, { contract: T2, symbol: "ZZZ" }], "USD"),
    opts: { transform: (r, b) => {
      if (r.provider === "coingecko" && r.url.pathname.includes("/token_price/")) return { [T]: { usd: 1.25 } };
      if (r.provider === "coingecko" && r.url.pathname.endsWith("/search")) return { coins: [] };
      return llamaPrice(2.5)(r, b);
    } },
    ok: (g) => g.v?.[T]?.usd === 1.25 && g.v?.[T2]?.usd === 2.5
      && h.calls.filter((c) => c.provider === "defillama").every((c) => !String(c.method).includes(T.slice(2))) },
  { id: "natives-first-tier-wins", kind: "conflicting-tier",
    read: (c, env) => prices.priceMultipleNatives(env, "USD", ["ethereum", "matic-network"]),
    opts: { transform: (r, b) => (r.provider === "coingecko" ? { ethereum: { usd: 1.25 } } : llamaPrice(2.5)(r, b)) },
    ok: (g) => g.v?.ethereum?.usd === 1.25 && g.v?.["matic-network"]?.usd === 2.5
      && h.calls.filter((c) => c.provider === "defillama").every((c) => !String(c.method).includes("ethereum")) },
  { id: "tokens-merged-map-names-tier", kind: "conflicting-tier",
    read: (c, env) => prices.priceTokensWithFallback(c, env, [{ contract: T, symbol: "SYN" }, { contract: T2, symbol: "ZZZ" }], "USD"),
    opts: { transform: (r, b) => {
      if (r.provider === "coingecko" && r.url.pathname.includes("/token_price/")) return { [T]: { usd: 1.25 } };
      if (r.provider === "coingecko" && r.url.pathname.endsWith("/search")) return { coins: [] };
      return llamaPrice(2.5)(r, b);
    } },
    ok: (g) => hasSource(g.v) },
  { id: "natives-merged-map-names-tier", kind: "conflicting-tier",
    read: (c, env) => prices.priceMultipleNatives(env, "USD", ["ethereum", "matic-network"]),
    opts: { transform: (r, b) => (r.provider === "coingecko" ? { ethereum: { usd: 1.25 } } : llamaPrice(2.5)(r, b)) },
    ok: (g) => hasSource(g.v) },
];

// Today's gaps. Each is a strict expected failure: the suite fails if the
// case starts passing, so remove the entry when the fix lands. The owning
// issue for read-path correctness is #119; #147 found them.
const FINDINGS = {
  "batch-slot-dropped": { issue: "#119", note: "a batch answer missing a slot resolves with a null slot instead of throwing" },
  "erc20-alchemy-pagekey": { issue: "#119", note: "only the first page of token balances is read and returned as the full list" },
  "nft-alchemy-pagekey": { issue: "#119", note: "only the first page of NFT contracts is read and returned as complete" },
  "nft-moralis-cursor": { issue: "#119", note: "the Moralis NFT cursor is ignored; the first page reads as complete" },
  "nft-reservoir-continuation": { issue: "#119", note: "the Reservoir continuation is ignored; the first page reads as complete" },
  "native-price-coingecko-time-dropped": { issue: "#119", note: "the native price is returned as a bare number; the provider's observation time is dropped (and never requested)" },
  "token-price-defillama-time-dropped": { issue: "#119", note: "DefiLlama's per-coin timestamp is dropped, so a years-old price looks current" },
  "native-prices-defillama-time-dropped": { issue: "#119", note: "as above, for native prices" },
  "tokens-merged-map-names-tier": { issue: "#119", note: "the merged token price map has no per-entry source, so which tier priced a token is invisible" },
  "natives-merged-map-names-tier": { issue: "#119", note: "the merged native price map has no per-entry source" },
};

const kindsCovered = new Set(["timeout-then-success"]);
let pass = 0, xfail = 0;
const unexpectedPass = [], fail = [];
for (const cs of CASES) {
  kindsCovered.add(cs.kind);
  const g = await run(cs.read, C, cs.opts);
  const ok = !!cs.ok(g);
  const f = FINDINGS[cs.id];
  if (f && ok) unexpectedPass.push(cs.id);
  else if (f) xfail++;
  else if (ok) pass++;
  else fail.push({ id: cs.id, got: g.kind, v: JSON.stringify(g.v)?.slice(0, 200), seq: g.seq });
}
console.log(`scenarios: ${pass} pass, ${xfail} expected failures (linked), ${unexpectedPass.length} unexpected passes, ${fail.length} failures`);
check("every scenario case without a finding passes", fail.length === 0, fail);
check("no finding has started passing (remove it from FINDINGS when fixed)", unexpectedPass.length === 0, unexpectedPass);
check("every finding names a case that exists and an owning issue",
  Object.entries(FINDINGS).every(([id, f]) => CASES.some((c) => c.id === id) && /^#\d+$/.test(f.issue) && f.note),
  Object.keys(FINDINGS).filter((id) => !CASES.some((c) => c.id === id)));
check("every scenario kind has at least one case", SCENARIO_KINDS.every((k) => kindsCovered.has(k)),
  SCENARIO_KINDS.filter((k) => !kindsCovered.has(k)));
check("no scenario reached an unknown host", h.unmatched.length === 0, h.unmatched);
h.restore();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} provider-scenario checks passed`);
process.exit(failed.length ? 1 : 0);
