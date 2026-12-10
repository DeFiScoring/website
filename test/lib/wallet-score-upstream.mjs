// Deterministic upstream fixture for suites that call /api/wallet-score only
// to exercise something else (API keys, metering, sanctions blocking).
//
// The scan behind /api/wallet-score reads Etherscan v2 (txlist, tokentx,
// balance, eth_call, getLogs), Snapshot, DefiLlama prices and CoinGecko. Those
// suites used to leave the reads unstubbed and ran with the net guard in warn
// mode (#199). This module answers every one of them offline, as a verified
// empty wallet: no history, zero balances, zero positions, no votes, fixed
// prices. Any other non-loopback request falls through to the guarded fetch
// and fails the suite, so a new upstream read is noticed, not silently served.
//
// Install it before the worker is first called. The suite's own later stubs
// may replace globalThis.fetch and restore it; restoring returns this fixture
// as long as the suite saved fetch after importing this module.

const J = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { "content-type": "application/json" },
});

// The fixed answer for every read, by upstream and action. Exported so a suite
// can state what the fixture claims.
export const EMPTY_WALLET = Object.freeze({
  txlist: { status: "0", message: "No transactions found", result: [] },
  tokentx: { status: "0", message: "No token transfers found", result: [] },
  balance: { status: "1", message: "OK", result: "0" },
  // Six zero words cover every eth_call the scan decodes (Aave account data
  // is the widest); a zero balance or borrow decodes from the first word.
  eth_call: { jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) },
  getLogs: { status: "0", message: "No records found", result: [] },
  snapshot: { data: { votes: [] } },
});
export const FIXED_PRICES = Object.freeze({ "coingecko:ethereum": 3000, "coingecko:polygon-ecosystem-token": 0.5 });

export const calls = { etherscan: {}, snapshot: 0, llama: 0, coingecko: 0, total: 0 };

export function resetCalls() {
  calls.etherscan = {}; calls.snapshot = 0; calls.llama = 0; calls.coingecko = 0; calls.total = 0;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

export function answer(url) {
  const host = hostOf(url);
  if (host === "api.etherscan.io") {
    const action = new URL(url).searchParams.get("action") || "";
    if (!Object.prototype.hasOwnProperty.call(EMPTY_WALLET, action)) return null;
    calls.etherscan[action] = (calls.etherscan[action] || 0) + 1;
    return J(EMPTY_WALLET[action]);
  }
  if (host === "hub.snapshot.org") { calls.snapshot++; return J(EMPTY_WALLET.snapshot); }
  if (host === "coins.llama.fi") {
    calls.llama++;
    const keys = decodeURIComponent(url.split("/current/")[1] || "").split("?")[0].split(",");
    const coins = {};
    for (const k of keys) if (k in FIXED_PRICES) coins[k] = { price: FIXED_PRICES[k], symbol: k.split(":")[1] };
    return J({ coins });
  }
  // CoinGecko answers empty, so prices come from the DefiLlama tier above.
  if (host === "api.coingecko.com") { calls.coingecko++; return J({}); }
  return null;
}

let installed = false;
export function installWalletScoreUpstream() {
  if (installed) return;
  installed = true;
  const next = globalThis.fetch; // the net guard's fetch when run under test/run.mjs
  globalThis.fetch = async function walletScoreUpstream(input, init) {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const r = answer(url);
    if (r) { calls.total++; return r; }
    return next(input, init);
  };
}

installWalletScoreUpstream();
