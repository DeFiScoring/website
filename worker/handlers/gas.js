/* ---------------------------------- Gas ------------------------------------- */
// GET /api/gas → live gwei prices for ethereum, arbitrum, polygon. KV-cached
// for 15 s so a steady ticker poll (every 20 s) stays effectively free.
//
// Each chain RPC URL is taken from env in this order:
//   ethereum: ETH_RPC_URL || public RPC
//   arbitrum: ARB_RPC_URL || public RPC
//   polygon : POLY_RPC_URL || public RPC
// The Cloudflare Web3 Gateway (if configured) is the recommended override.

const GAS_CHAINS = [
  { id: "ethereum", env: "ETH_RPC_URL",  fallback: "https://ethereum-rpc.publicnode.com" },
  { id: "arbitrum", env: "ARB_RPC_URL",  fallback: "https://arbitrum-one-rpc.publicnode.com" },
  { id: "polygon",  env: "POLY_RPC_URL", fallback: "https://polygon-bor-rpc.publicnode.com" },
];

async function fetchGasPriceGwei(rpcUrl) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();
  if (!data.result) throw new Error(data.error ? data.error.message : "no result");
  // hex wei → number gwei (rounded to 2 dp). Safe for any plausible price.
  const wei = BigInt(data.result);
  const gwei = Number(wei) / 1e9;
  return Math.round(gwei * 100) / 100;
}

export async function handleGas(env, json) {
  const CACHE_KEY = "gas:current";
  if (env.CACHE) {
    const cached = await env.CACHE.get(CACHE_KEY, "json");
    if (cached) return json({ ...cached, cached: true });
  }
  const results = await Promise.all(GAS_CHAINS.map(async (c) => {
    const url = (env[c.env] && String(env[c.env])) || c.fallback;
    try {
      return { chain: c.id, gwei: await fetchGasPriceGwei(url), real: true };
    } catch (e) {
      return { chain: c.id, gwei: null, real: false, error: e.message };
    }
  }));
  const payload = { success: true, chains: results, timestamp: new Date().toISOString() };
  if (env.CACHE) {
    try { await env.CACHE.put(CACHE_KEY, JSON.stringify(payload), { expirationTtl: 15 }); }
    catch (_) { /* non-fatal */ }
  }
  return json(payload);
}
