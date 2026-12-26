// Provider failure-injection harness (#147).
//
// A fail-closed replacement for globalThis.fetch that answers as each
// third-party provider the worker reads from (Alchemy, Moralis, Etherscan v2,
// an operator JSON-RPC override, CoinGecko, DefiLlama, Reservoir) and lets a
// test script, per request, which ones fail and how.
//
//   const h = installProviderHarness({ fault: (req) => req.provider === "alchemy" ? "http5xx" : null });
//   ... run worker code ...
//   h.calls        // [{ provider, host, method, chainId, subject }]
//   h.restore();
//
// Every request is classified to a provider; an unknown host throws with the
// request identity (method + host + path, no query string, so no key can
// leak into a failure message). `fault(req)` returns null for a healthy
// synthetic answer, or one of FAULT_KINDS. `mode: "empty"` makes healthy
// answers well-formed but empty (the "verified empty" case).
//
// All data is synthetic. It does not describe a customer wallet or a verified
// production incident.

export const FAULT_KINDS = [
  "timeout",            // the connection never answers (fetch rejects)
  "http429",            // rate limited, no retry hint
  "http429-retry-after",// rate limited with Retry-After
  "http5xx",            // upstream error
  "malformed",          // 200 with a body that is not JSON
  "error-envelope",     // 200 with the provider's own well-formed error shape
];

// Scenario kinds (#147, second half). These are not total failures, so the
// tier matrix does not iterate them; test/provider-scenarios.mjs does. Each is
// built from `fault` (by call index) or `transform` (rewrites a healthy JSON
// body before it is returned).
export const SCENARIO_KINDS = [
  "timeout-then-success", // the first call times out, every later call answers
  "partial-page",         // a list answers with a continuation marker; a batch drops a slot
  "stale-payload",        // a price answer carries an observation time hours old
  "conflicting-tier",     // two tiers answer the same key with different values
];

export const OVERRIDE_HOST = "override-rpc.invalid";
export const LEGACY_ETH_HOST = "legacy-eth-rpc.invalid";

export const SYNTH = Object.freeze({
  wallet: "0x00000000000000000000000000000000000000a1",
  token: "0x00000000000000000000000000000000000000b2",
  collection: "0x00000000000000000000000000000000000000c3",
  wei: "0x1bc16d674ec80000",          // 2.0 native units
  tokenRaw: "0x3635c9adc5dea00000",    // 1000 * 1e18
  txCount: "0x2a",                      // 42
  block: "0x1312d00",                   // 20,000,000
  firstTxSec: 1_600_000_000,
  price: 1.25,
});

export function classifyHost(host) {
  if (host.endsWith(".g.alchemy.com")) return "alchemy";
  if (host === "deep-index.moralis.io") return "moralis";
  if (host === "api.etherscan.io") return "etherscan";
  if (host === OVERRIDE_HOST || host === LEGACY_ETH_HOST || host === "ethereum-rpc.publicnode.com") return "override";
  if (host === "api.coingecko.com" || host === "pro-api.coingecko.com") return "coingecko";
  if (host === "coins.llama.fi") return "defillama";
  if (host.endsWith(".reservoir.tools")) return "reservoir";
  return null;
}

const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...headers } });

// Provider-native error envelopes: a 200 whose body says "error".
function errorEnvelope(provider, req) {
  switch (provider) {
    case "alchemy":
    case "override":
      return Array.isArray(req.rpc)
        ? json(req.rpc.map((c) => ({ jsonrpc: "2.0", id: c.id, error: { code: -32005, message: "rate limited" } })))
        : json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limited" } });
    // One envelope for every module: a refused contract read (module=proxy) comes back like this too,
    // not as a JSON-RPC error.
    case "etherscan": return json({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    case "moralis":   return json({ message: "Rate limit exceeded" });
    case "coingecko": return json({ status: { error_code: 429, error_message: "rate limited" } });
    case "defillama": return json({ error: "rate limited" });
    case "reservoir": return json({ statusCode: 429, error: "Too Many Requests", message: "rate limited" });
  }
  throw new Error("no envelope for " + provider);
}

function rpcResult(method, params, empty) {
  switch (method) {
    case "eth_call": {
      const word = empty ? "0".repeat(64) : SYNTH.tokenRaw.slice(2).padStart(64, "0");
      // A lending pool's getUserAccountData answers six words; one word is a cut-short read (#124).
      return "0x" + word + (params?.[0]?.data?.startsWith("0xbf92857c") ? "0".repeat(64 * 5) : "");
    }
    case "eth_getBalance": return empty ? "0x0" : SYNTH.wei;
    case "eth_getTransactionCount": return empty ? "0x0" : SYNTH.txCount;
    case "eth_blockNumber": return SYNTH.block;
    case "eth_gasPrice": return "0x3b9aca00";
    case "alchemy_getTokenBalances":
      return { address: params[0], tokenBalances: empty ? [] : [{ contractAddress: SYNTH.token, tokenBalance: SYNTH.tokenRaw }] };
    case "alchemy_getTokenMetadata": return { symbol: "SYN", name: "Synthetic Token", decimals: 18, logo: null };
    case "alchemy_getAssetTransfers":
      return { transfers: empty ? [] : [{ metadata: { blockTimestamp: new Date(SYNTH.firstTxSec * 1000).toISOString() } }] };
    default: throw new Error("synthetic RPC has no answer for " + method);
  }
}

function healthy(provider, req, empty) {
  const { url } = req;
  switch (provider) {
    case "alchemy":
      if (url.pathname.includes("/nft/v3/")) {
        return json({ contracts: empty ? [] : [{ address: SYNTH.collection, name: "Synthetic Collection", tokenType: "ERC721", totalBalance: "1", openSeaMetadata: { floorPrice: 0.5 } }] });
      }
      // fall through to JSON-RPC
    case "override": {
      if (Array.isArray(req.rpc)) return json(req.rpc.map((c) => ({ jsonrpc: "2.0", id: c.id, result: rpcResult(c.method, c.params, empty) })));
      return json({ jsonrpc: "2.0", id: req.rpc.id, result: rpcResult(req.rpc.method, req.rpc.params, empty) });
    }
    case "etherscan": {
      const p = req.params;
      if (p.module === "proxy") return json({ jsonrpc: "2.0", id: 1, result: rpcResult(p.action, p.action === "eth_call" ? [{ to: p.to, data: p.data }] : [p.address], empty) });
      if (p.action === "getLogs") return json({ status: "0", message: "No records found", result: [] });
      if (p.action === "balance") return json({ status: "1", message: "OK", result: empty ? "0" : BigInt(SYNTH.wei).toString() });
      if (p.action === "tokentx") {
        return empty
          ? json({ status: "0", message: "No token transfers found", result: [] })
          : json({ status: "1", message: "OK", result: [{ contractAddress: SYNTH.token, tokenSymbol: "SYN", tokenName: "Synthetic Token", tokenDecimal: "18" }] });
      }
      if (p.action === "txlist") {
        return empty
          ? json({ status: "0", message: "No transactions found", result: [] })
          : json({ status: "1", message: "OK", result: [{ timeStamp: String(SYNTH.firstTxSec) }] });
      }
      throw new Error("synthetic etherscan has no answer for " + p.module + "/" + p.action);
    }
    case "moralis": {
      if (url.pathname.endsWith("/balance")) return json({ balance: empty ? "0" : BigInt(SYNTH.wei).toString() });
      if (url.pathname.endsWith("/erc20")) {
        return json(empty ? [] : [{ token_address: SYNTH.token, symbol: "SYN", name: "Synthetic Token", decimals: 18, balance: BigInt(SYNTH.tokenRaw).toString() }]);
      }
      if (url.pathname.endsWith("/nft/collections")) {
        return json({ result: empty ? [] : [{ token_address: SYNTH.collection, name: "Synthetic Collection", contract_type: "ERC721", count: 1 }] });
      }
      throw new Error("synthetic moralis has no answer for " + url.pathname);
    }
    case "coingecko": {
      const vs = url.searchParams.get("vs_currencies") || "usd";
      if (url.pathname.includes("/simple/token_price/")) {
        if (empty) return json({});
        const out = {};
        for (const c of (url.searchParams.get("contract_addresses") || "").split(",")) if (c) out[c] = { [vs]: SYNTH.price };
        return json(out);
      }
      if (url.pathname.endsWith("/simple/price")) {
        if (empty) return json({});
        const out = {};
        for (const id of (url.searchParams.get("ids") || "").split(",")) if (id) out[id] = { [vs]: SYNTH.price };
        return json(out);
      }
      if (url.pathname.endsWith("/search")) {
        const q = url.searchParams.get("query") || "";
        return json({ coins: empty ? [] : [{ id: "synthetic-" + q.toLowerCase(), symbol: q }] });
      }
      throw new Error("synthetic coingecko has no answer for " + url.pathname);
    }
    case "defillama": {
      const keys = decodeURIComponent(url.pathname.split("/current/")[1] || "").split(",").filter(Boolean);
      const coins = {};
      if (!empty) for (const k of keys) coins[k] = { price: SYNTH.price, symbol: "SYN", confidence: 0.99 };
      return json({ coins });
    }
    case "reservoir":
      return json({ collections: empty ? [] : [{ collection: { id: SYNTH.collection, name: "Synthetic Collection", floorAskPrice: { amount: { decimal: 0.5 } } }, ownership: { tokenCount: "1" } }] });
  }
  throw new Error("no healthy answer for " + provider);
}

function inject(kind, provider, req) {
  switch (kind) {
    case "timeout": {
      const e = new Error("synthetic timeout: " + req.identity);
      e.name = "TimeoutError";
      throw e;
    }
    case "http429": return new Response("Too Many Requests", { status: 429 });
    case "http429-retry-after": return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } });
    case "http5xx": return new Response("Service Unavailable", { status: 503 });
    case "malformed": return new Response("<html>upstream proxy error", { status: 200, headers: { "content-type": "application/json" } });
    case "error-envelope": return errorEnvelope(provider, req);
  }
  throw new Error("unknown fault kind " + kind);
}

async function parseRequest(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init && init.method) || (typeof input === "object" && input.method) || "GET";
  let rpc = null;
  if (method === "POST" && init && typeof init.body === "string") {
    try { rpc = JSON.parse(init.body); } catch { /* not JSON-RPC */ }
  }
  const params = Object.fromEntries(url.searchParams);
  const chainId = params.chainid ? Number(params.chainid) : null;
  // The identity never includes the query string or path keys, so a failure
  // message cannot carry a credential.
  const safePath = url.pathname.replace(/\/v2\/[^/]+$/, "/v2/<key>").replace(/\/nft\/v3\/[^/]+/, "/nft/v3/<key>");
  const identity = `${method} ${url.host}${safePath}`;
  return { url, method, rpc, params, chainId, identity };
}

export function installProviderHarness({ fault = () => null, mode = "healthy", transform = null } = {}) {
  const realFetch = globalThis.fetch;
  const h = {
    calls: [],
    unmatched: [],
    restore() { globalThis.fetch = realFetch; },
    reset() { h.calls.length = 0; h.unmatched.length = 0; },
    set fault(fn) { fault = fn; },
    set mode(m) { mode = m; },
    set transform(fn) { transform = fn; },
  };
  globalThis.fetch = async (input, init) => {
    const req = await parseRequest(input, init);
    const provider = classifyHost(req.url.hostname);
    if (!provider) {
      h.unmatched.push(req.identity);
      throw new Error("provider harness: unmatched outbound request " + req.identity);
    }
    req.provider = provider;
    const rpcMethod = Array.isArray(req.rpc) ? "batch:" + req.rpc.map((c) => c.method)[0] : req.rpc?.method;
    h.calls.push({ provider, host: req.url.hostname, method: rpcMethod || req.params.action || req.url.pathname, chainId: req.chainId });
    const kind = fault({ provider, ...req, call: h.calls.length - 1 });
    if (kind) return inject(kind, provider, req);
    const res = healthy(provider, req, mode === "empty");
    if (!transform) return res;
    const out = transform({ provider, ...req }, await res.json());
    return json(out, res.status);
  };
  return h;
}

// A KV that never remembers, so a cached answer in one case cannot hide the
// provider calls of the next.
export const forgetfulKv = { get: async () => null, put: async () => {}, delete: async () => {} };
