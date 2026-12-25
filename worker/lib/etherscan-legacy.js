// The three-chain Etherscan reader of the older routes (/onchain, /api/score,
// /api/exposure, /api/audit). The wallet scan reads through lib/providers.js.

export const CHAIN_IDS = { ethereum: 1, arbitrum: 42161, polygon: 137 };
const ETHERSCAN_V2 = "https://api.etherscan.io/v2/api";

/* --------------------------- Etherscan multichain -------------------------- */

export async function etherscanCall(env, chainId, params) {
  if (!env.ETHERSCAN_API_KEY) throw new Error("ETHERSCAN_API_KEY not configured");
  const url = new URL(ETHERSCAN_V2);
  url.searchParams.set("chainid", String(chainId));
  url.searchParams.set("apikey", env.ETHERSCAN_API_KEY);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, String(v)));
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error("Etherscan HTTP " + res.status);
  const data = await res.json();
  if (data.status === "0" && data.message !== "No transactions found") {
    throw new Error("Etherscan: " + (data.result || data.message));
  }
  return data.result;
}
