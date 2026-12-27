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
 * Today's gaps are registered in test/known-failures.json (#568) with the
 * result each case returns. A finding that starts passing, or fails some other
 * way, fails the suite until its entry is retired or reviewed. Fail-closed harness, no network, synthetic data only. Nothing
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
import { createRegister } from "./lib/known-failures.mjs";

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
  getFirstTxTimestamps: (c, env) => providers.getFirstTxTimestamps([c], env, A).then((r) => r[0]),
  getLatestBlockNumber: (c, env) => providers.getLatestBlockNumber(c, env),
  getTransactionCount: (c, env) => providers.getTransactionCount(c, env, A),
  moralisTokens: (c, env) => providers.moralisTokens(c, env, A),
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
  // A truncated list is unavailable (#119, owner ruling 2026-12-18): the truncated tier's rows are
  // never returned; a later tier that answers in full may, and with none the read fails.
  { id: "erc20-alchemy-pagekey", kind: "partial-page", read: "getErc20Balances",
    opts: { transform: (r, b) => (b?.result?.tokenBalances ? { ...b, result: { ...b.result, pageKey: "next-page" } } : b) },
    ok: (g) => g.kind === "throws" || (Array.isArray(g.v) && g.v.every((t) => t.source !== "alchemy") && g.seq.length > 1) },
  { id: "erc20-metadata-slot-dropped-keeps-amount", kind: "partial-page", read: "getErc20Balances",
    opts: { transform: (r, b) => (Array.isArray(b) && Array.isArray(r.rpc) && r.rpc[0]?.method === "alchemy_getTokenMetadata" ? b.slice(0, -1) : b) },
    ok: (g) => g.kind === "value" && g.v[0]?.amount === 1000 && g.v[0]?.contract === T },
  { id: "nft-alchemy-pagekey", kind: "partial-page", read: (c, env) => nft.getNftCollections(c, env, A),
    opts: { transform: (r, b) => (b?.contracts ? { ...b, pageKey: "next-page" } : b) },
    ok: (g) => g.v?.source !== "alchemy" && (g.v?.status === "unavailable" ? g.v.tiers.some((t) => t.source === "alchemy" && t.reason === "truncated") : g.v?.status === "observed") },
  { id: "nft-moralis-cursor", kind: "partial-page", read: (c, env) => nft.getNftCollections(c, env, A),
    opts: { fault: down("alchemy"), transform: (r, b) => (r.provider === "moralis" && b?.result ? { ...b, cursor: "next-page" } : b) },
    ok: (g) => g.v?.source !== "moralis" && (g.v?.status === "unavailable" ? g.v.tiers.some((t) => t.source === "moralis" && t.reason === "truncated") : g.v?.status === "observed") },
  { id: "nft-reservoir-continuation", kind: "partial-page", read: (c, env) => nft.getNftCollections(c, env, A),
    opts: { fault: down("alchemy", "moralis"), transform: (r, b) => (b?.collections ? { ...b, continuation: "next-page" } : b) },
    // The last tier: nothing answers in full, so the chain is unavailable, with collections null.
    ok: (g) => g.v?.status === "unavailable" && g.v.collections === null && g.v.tiers.some((t) => t.source === "reservoir" && t.reason === "truncated") },
  // stale-payload
  { id: "native-price-coingecko-time-dropped", kind: "stale-payload", read: "priceNative",
    opts: { transform: (r, b) => { if (r.provider === "coingecko") for (const k in b) b[k].last_updated_at = OLD_SEC; return b; } },
    ok: (g) => g.kind === "zero" },
  { id: "token-price-defillama-time-dropped", kind: "stale-payload", read: "priceTokensWithFallback",
    opts: { fault: down("coingecko"), transform: llamaPrice(1.25, OLD_SEC) },
    ok: (g) => g.kind === "empty-object" },
  { id: "native-prices-defillama-time-dropped", kind: "stale-payload", read: "priceMultipleNatives",
    opts: { fault: down("coingecko"), transform: llamaPrice(1.25, OLD_SEC) },
    ok: (g) => g.kind === "empty-object" },
  // Supplied timestamps are tested at the inclusive shared freshness boundary
  // with a frozen clock. No live provider is reachable.
  { id: "native-price-invalid-time", kind: "stale-payload", read: "priceNative",
    opts: { transform: (r, b) => { if (r.provider === "coingecko") for (const k in b) b[k].last_updated_at = "invalid"; return b; } },
    ok: (g) => g.kind === "zero" },
  { id: "token-price-defillama-future-time", kind: "stale-payload", read: "priceTokensWithFallback",
    opts: { fault: down("coingecko"), transform: (r, b) => llamaPrice(1.25, Math.floor(Date.now() / 1000) + 3600)(r, b) },
    ok: (g) => g.kind === "empty-object" },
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
    ok: (g) => hasSource(g.v) && g.v[T].source === "coingecko" && g.v[T2].source === "defillama" },
  { id: "natives-merged-map-names-tier", kind: "conflicting-tier",
    read: (c, env) => prices.priceMultipleNatives(env, "USD", ["ethereum", "matic-network"]),
    opts: { transform: (r, b) => (r.provider === "coingecko" ? { ethereum: { usd: 1.25 } } : llamaPrice(2.5)(r, b)) },
    ok: (g) => hasSource(g.v) && g.v.ethereum.source === "coingecko" && g.v["matic-network"].source === "defillama" },
  // A provider cannot name its own tier: the source is ours.
  { id: "provider-supplied-source-is-overwritten", kind: "conflicting-tier",
    read: (c, env) => prices.priceMultipleNatives(env, "USD", ["ethereum", "matic-network"]),
    opts: { transform: (r, b) => (r.provider === "coingecko" ? { ethereum: { usd: 1.25, source: "forged" } }
      : (llamaPrice(2.5)(r, b), Object.values(b.coins || {}).forEach((x) => { x.source = "forged"; }), b)) },
    ok: (g) => g.v?.ethereum?.source === "coingecko" && g.v?.["matic-network"]?.source === "defillama" },
  // Only for test/known-failures.mjs, which checks how this suite treats a
  // registered, changed, expired or retired allowance. It needs a case that
  // always fails; no real one is left. Off in every normal run.
  ...(process.env.KNOWN_FAILURES_SELFTEST === "1" ? [{ id: "selftest-always-fails", kind: "conflicting-tier", read: "priceNative", opts: {}, ok: () => false }] : []),
];

// Today's gaps are registered in test/known-failures.json (#568) with the
// result kind each case returns today. A case that fails is expected only when
// that kind matches and the entry has not expired; a case that starts passing
// fails this suite until its entry is retired. KNOWN_FAILURES_DUMP=1 prints
// the observed kind of every failing case.
const KF = createRegister("provider-scenarios");

const kindsCovered = new Set(["timeout-then-success"]);
let pass = 0, xfail = 0;
const unexpectedPass = [], fail = [];
for (const cs of CASES) {
  kindsCovered.add(cs.kind);
  const g = await run(cs.read, C, cs.opts);
  const ok = !!cs.ok(g);
  // The result kind plus the markers the cases test for: a page/completeness
  // marker, an observation date, a per-entry source tier.
  const flag = (fn) => { try { return !!fn(g.v); } catch { return false; } };
  const observed = { kind: g.kind, marked: flag(marked), dated: flag(dated), sourced: flag(hasSource) };
  if (!ok && process.env.KNOWN_FAILURES_DUMP) console.log(`known-failure-observed ${JSON.stringify({ suite: "provider-scenarios", case: cs.id, observed })}`);
  if (KF.has(cs.id) && ok) unexpectedPass.push(cs.id);
  else if (ok) pass++;
  else {
    const al = KF.allowance(cs.id, observed);
    if (al.status === "allowed") { xfail++; console.log(`XFAIL ${cs.id}  [${al.entry.issue}, ${al.entry.cause}]`); }
    else fail.push({ id: cs.id, allowance: al.status, ...(al.message ? { why: al.message } : {}), got: g.kind, v: JSON.stringify(g.v)?.slice(0, 200), seq: g.seq });
  }
}
console.log(`scenarios: ${pass} pass, ${xfail} expected failures (linked), ${unexpectedPass.length} unexpected passes, ${fail.length} failures`);
console.log(KF.line());
check("every failing scenario case is registered, unexpired and fails exactly as registered", fail.length === 0, fail);
check("no registered case has started passing (retire its entry with a check of the fixed behaviour)", unexpectedPass.length === 0, unexpectedPass);
check("every provider-scenarios entry in test/known-failures.json names a case that exists and was reached",
  KF.unused().every((id) => CASES.some((c) => c.id === id) && unexpectedPass.includes(id)), KF.unused().filter((id) => !unexpectedPass.includes(id)));
check("every scenario kind has at least one case", SCENARIO_KINDS.every((k) => kindsCovered.has(k)),
  SCENARIO_KINDS.filter((k) => !kindsCovered.has(k)));
check("no scenario reached an unknown host", h.unmatched.length === 0, h.unmatched);
h.restore();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} provider-scenario checks passed`);
process.exit(failed.length ? 1 : 0);
