/* Third-party HTTP stubs for test/api-legacy-shapes.mjs (#180), the same
 * responses test/api-contract.mjs uses, so the golden shapes come from the
 * same inputs as the documented examples. Synthetic; describes no real wallet.
 */
export const DAY = 86400;
export const PROTOCOL_CONTRACT = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";

const nowSec = () => Math.floor(Date.now() / 1000);
const llamaProtocol = {
  name: "Aave V3", category: "Lending", url: "https://aave.com",
  logo: "https://icons.llama.fi/aave-v3.png",
  address: "ethereum:" + PROTOCOL_CONTRACT,
  audits: "2", mcap: 4200000000,
  currentChainTvls: { Ethereum: 21000000000, Arbitrum: 1500000000, Base: 900000000 },
  tvl: Array.from({ length: 8 }, (_, i) => ({ date: nowSec() - (7 - i) * DAY, totalLiquidityUSD: 23000000000 + i * 50000000 })),
};

// The documented unscored example: no history, balance, positions or votes.
export const EMPTY_WALLET = "0x00000000000000000000000000000000000000e1";


export const unexpected = [];
export function installStubs() { globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL: falls through to unexpected */ }
  const isHost = (h) => host === h || host.endsWith("." + h);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://api.llama.fi/protocol/")) {
    if (u.endsWith("/upstream-down")) return J({ message: "synthetic outage" }, 503);
    if (u.endsWith("/name-only")) return J({ name: "Name Only" });
    return u.endsWith("/aave-v3") ? J(llamaProtocol) : J({ message: "Protocol not found" }, 404);
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const address = (q.get("address") || "").toLowerCase();
    if (address === EMPTY_WALLET || (q.get("data") || "").toLowerCase().includes(EMPTY_WALLET.slice(2))) {
      if (action === "txlist") return J({ status: "0", message: "No transactions found", result: [] });
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
    }
    if (action === "getsourcecode") {
      return J({ status: "1", message: "OK", result: [{
        SourceCode: "contract InitializableImmutableAdminUpgradeabilityProxy {}",
        Proxy: "1", Implementation: "0x5faab9e1adbddad0a08734be8a52185fd6558e14",
        ContractName: "InitializableImmutableAdminUpgradeabilityProxy" }] });
    }
    if (action === "txlist") {
      // The protocol contract and the wallet both have history on Ethereum only.
      if (q.get("chainid") !== "1") return J({ status: "0", message: "No transactions found", result: [] });
      const age = address === PROTOCOL_CONTRACT ? 1300 : 900;
      return J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - DAY * age) }] });
    }
    if (action === "balance") {
      return J({ status: "1", message: "OK", result: q.get("chainid") === "1" ? "1500000000000000000" : "0" });
    }
    if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "NOTOK", result: "unsupported in stub" });
  }
  if (isHost("coingecko.com")) return J({});
  if (isHost("llama.fi")) {
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) if (k === "coingecko:ethereum") coins[k] = { price: 3000, symbol: "ETH" };
    return J({ coins });
  }
  if (isHost("snapshot.org")) {
    const voter = String(JSON.parse(init?.body || "{}")?.variables?.voter || "").toLowerCase();
    if (voter === EMPTY_WALLET) return J({ data: { votes: [] } });
    return J({ data: { votes: [
      { id: "v1", created: nowSec() - 40 * DAY, space: { id: "aave.eth" } },
      { id: "v2", created: nowSec() - 90 * DAY, space: { id: "uniswap" } },
    ] } });
  }
  // The public RPC nodes the wallet read falls back to: an empty answer, as an unreachable node gives.
  if (["ethereum-rpc", "arbitrum-one-rpc", "polygon-bor-rpc"].some((h) => host === `${h}.publicnode.com`)) return J({}, 503);
  unexpected.push(u);
  return J({});
};

}
