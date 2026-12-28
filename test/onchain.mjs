// /api/onchain/snapshot — the endpoint that replaced the browser's direct
// calls to public RPCs.
//
// The behaviour that matters: it is NOT an open RPC proxy, and it never
// reports an unreadable chain as an empty one.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";

const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const WALLET = "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984";
const realFetch = globalThis.fetch;

function makeEnv() {
  return {
    HEALTH_DB: new D1("./migrations"),
    DEFI_CACHE: new KV(),
    SESSION_HMAC_KEY: "k",
    ALLOWED_ORIGINS: ORIGIN,
    ETHERSCAN_API_KEY: "stub",
  };
}
const get = (env, path) => worker.fetch(
  new Request(ORIGIN + path, { headers: { origin: ORIGIN } }), env, { waitUntil() {} });

(async () => {
  // Every upstream answers plausibly: balances via Etherscan proxy, prices
  // via CoinGecko. Anything unexpected is a hard failure so a silent shape
  // change upstream shows up here rather than as zeros in the UI.
  const seen = { rpcHosts: new Set(), calls: 0 };
  globalThis.fetch = async (input) => {
    const u = String(input?.url || input);
    seen.calls++;
    try { seen.rpcHosts.add(new URL(u).host); } catch { /* ignore */ }
    if (new URL(u).hostname === "api.etherscan.io") {
      const p = new URL(u).searchParams;
      const action = p.get("action");
      // getNativeBalance's Etherscan tier uses module=account&action=balance
      // and expects a decimal-wei string; the proxy actions return hex.
      if (action === "balance") return jsonRes({ status: "1", result: "2000000000000000000" });
      if (action === "eth_getTransactionCount") return jsonRes({ result: "0x2a" });      // 42
      if (action === "eth_blockNumber") return jsonRes({ result: "0x112a880" });
      return jsonRes({ status: "1", result: [] });
    }
    if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) {
      return jsonRes({ ethereum: { usd: 3000 }, "matic-network": { usd: 0.5 } });
    }
    return jsonRes({});
  };
  function jsonRes(obj) {
    return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
  }

  // --- validation -----------------------------------------------------------
  let env = makeEnv();
  let r = await get(env, "/api/onchain/snapshot?wallet=nope");
  check("a malformed address is rejected", r.status === 400, r.status);
  check("...by name, so the client can tell why",
    (await r.json()).error === "invalid_wallet_address", null);

  r = await get(env, "/api/onchain/snapshot");
  check("a missing address is rejected", r.status === 400, r.status);

  r = await get(env, "/api/onchain/snapshot?wallet=" + WALLET + "&chains=solana,bitcoin");
  check("unsupported chains are refused rather than silently ignored",
    r.status === 400 && (await r.json()).error === "no_supported_chains_requested", r.status);

  // --- it is not an RPC proxy ----------------------------------------------
  // There must be no way to make the worker issue an arbitrary JSON-RPC method
  // on the caller's behalf against our provider keys.
  env = makeEnv();
  const before = seen.calls;
  r = await get(env, "/api/onchain/snapshot?wallet=" + WALLET +
    "&method=eth_sendRawTransaction&params=%5B%220xdeadbeef%22%5D");
  const body = await r.json();
  check("caller-supplied JSON-RPC method is ignored, not forwarded",
    r.status === 200 && !JSON.stringify(body).includes("sendRawTransaction"), body?.error);
  check("...and no arbitrary host was contacted",
    ![...seen.rpcHosts].some((h) => /llamarpc|polygon-rpc\.com/.test(h)), [...seen.rpcHosts]);

  // --- the happy path -------------------------------------------------------
  env = makeEnv();
  r = await get(env, "/api/onchain/snapshot?wallet=" + WALLET);
  const snap = await r.json();
  check("returns a snapshot", r.status === 200 && snap.success === true, snap);
  check("defaults to the three chains the dashboard shows",
    snap.chains_requested === 3, snap.chains_requested);
  check("reads the native balance", snap.snapshots.some((s) => s.nativeAmount === 2), snap.snapshots);
  check("reads the transaction count", snap.snapshots.some((s) => s.txCount === 42), snap.snapshots);
  check("prices the native positions", snap.positions.some((p) => p.value_usd === 6000), snap.positions);
  check("positions keep the shape the dashboard already consumes",
    snap.positions.every((p) => "chainId" in p && "symbol" in p && "value_usd" in p && p.source === "rpc"),
    snap.positions[0]);
  check("reports when it was fetched", typeof snap.fetched_at === "number", snap.fetched_at);
  check("a fully-read set is not marked partial", snap.partial === false, snap);

  // --- the chain reader flags change nothing without a routing set-up (#1722) ---
  env = Object.assign(makeEnv(), { CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "portfolio", CHAIN_READER_CHAINS: "ethereum,arbitrum,polygon", ENVIRONMENT: "production" });
  const flagged = await (await get(env, "/api/onchain/snapshot?wallet=" + WALLET)).json();
  check("chain reader flags on, nothing approved: the same snapshots, positions and fields",
    JSON.stringify([flagged.snapshots, flagged.positions, Object.keys(flagged)]) === JSON.stringify([snap.snapshots, snap.positions, Object.keys(snap)]), flagged);

  // --- unreadable is not empty ---------------------------------------------
  // The bug the old client path had: a rate-limited RPC produced a zero
  // balance indistinguishable from an empty wallet.
  globalThis.fetch = async () => { throw new Error("upstream down"); };
  env = makeEnv();
  r = await get(env, "/api/onchain/snapshot?wallet=" + WALLET);
  const dead = await r.json();
  check("an unreadable chain reports an error, never a zero balance",
    dead.snapshots.every((s) => s.error && s.nativeAmount !== 0), dead.snapshots);
  check("...and the response says it is partial",
    dead.partial === true && dead.chains_read === 0, dead);
  check("...and contributes no fabricated positions", dead.positions.length === 0, dead.positions);

  // --- prices failing must not fail the whole read --------------------------
  globalThis.fetch = async (input) => {
    const u = String(input?.url || input);
    if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) throw new Error("price feed down");
    const p = new URL(u).searchParams;
    const action = p.get("action");
    if (action === "balance") return jsonRes({ status: "1", result: "2000000000000000000" });
    if (action === "eth_getTransactionCount") return jsonRes({ result: "0x2a" });
    if (action === "eth_blockNumber") return jsonRes({ result: "0x112a880" });
    return jsonRes({ status: "1", result: [] });
  };
  env = makeEnv();
  r = await get(env, "/api/onchain/snapshot?wallet=" + WALLET);
  const unpriced = await r.json();
  check("a dead price feed still returns balances", unpriced.success === true &&
    unpriced.snapshots.some((s) => s.nativeAmount === 2), unpriced.snapshots);
  // #73: an unpriced holding is listed with null prices and status
  // "unpriced", never valued at 0.
  check("...with positions listed as unpriced (null, not 0) rather than dropped",
    unpriced.positions.length > 0 && unpriced.positions.every((p) =>
      p.price_status === "unpriced" && p.value_usd === null && p.price_usd === null && p.value === null),
    unpriced.positions);
  check("...and says prices were unavailable", unpriced.priced === false, unpriced.priced);

  // --- /onchain/:wallet: an unread fact is null or counted, never 0 -----------
  const DAY = 86400, now = Math.floor(Date.now() / 1000), token = (n) => "0x" + String(n).repeat(40);
  const word = (n) => "0x" + n.toString(16).padStart(64, "0");
  const history = async ({ txs, transfers = [], balances = {} }) => {
    globalThis.fetch = async (input) => {
      const u = new URL(String(input?.url || input)), p = u.searchParams;
      if (u.hostname !== "api.etherscan.io") return jsonRes({});
      if (p.get("action") === "txlist") return jsonRes({ status: "1", result: txs });
      if (p.get("action") === "tokentx") return jsonRes({ status: "1", result: transfers });
      return jsonRes(balances[p.get("to")] || {});
    };
    return (await (await get(makeEnv(), "/onchain/" + WALLET)).json()).data.chains.ethereum;
  };
  const tx = (days) => ({ to: token(1), timeStamp: String(now - days * DAY) });
  const transfer = (n, tokenDecimal) => ({ contractAddress: token(n), tokenSymbol: "T" + n, tokenName: "T", tokenDecimal });
  let c = await history({ txs: [tx(3), tx(40)] });
  check("history: a page that is not full ends with the first transaction", c.wallet_age_days === 40 && c.first_tx_at > 0, c);
  c = await history({ txs: Array.from({ length: 100 }, (_, i) => tx(i)) });
  check("history: behind a full page there may be older ones, so no age is given", c.wallet_age_days === null && c.first_tx_at === null && c.last_tx_at > 0, c);
  c = await history({ txs: [] });
  check("history: without a transaction the age is unknown, not 0", c.wallet_age_days === null, c);
  c = await history({ txs: "Max rate limit reached" });
  check("history: an answer that is no list is an error, not an empty history", !!c.error && !("wallet_age_days" in c), c);
  c = await history({ txs: [tx(1)], transfers: [transfer(2, "6"), transfer(3, ""), transfer(4, "6"), transfer(5, "6"), transfer(6, "0")],
    balances: { [token(2)]: { result: word(10000000000) }, [token(3)]: { result: word(10000000000) },
      [token(4)]: { error: { message: "header not found" } }, [token(5)]: { result: word(0) }, [token(6)]: { result: word(5) } } });
  check("history: a balance nobody read and one without decimals are counted, and neither is 0 or a guess",
    JSON.stringify(c.tokens.map((t) => [t.symbol, t.balance])) === '[["T2",10000],["T6",5]]' && c.tokens_unread === 2, c);

  globalThis.fetch = realFetch;

  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
