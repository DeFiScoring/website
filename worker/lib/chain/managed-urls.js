// worker/lib/chain/managed-urls.js — the request addresses of the managed providers (#1722, part 6).
// Addresses of a provider are built under worker/lib/chain/ (test/chain-interface.mjs checks it).
// worker/lib/providers.js sends the requests. An explorer address holds the key: never log one.

/** A Moralis request for `path`, on the chain's name there. The key goes in a header, not here. */
export const moralisUrl = (chain, path) =>
  `https://deep-index.moralis.io/api/v2.2${path}${path.includes("?") ? "&" : "?"}chain=${chain.moralis}`;

/** An Etherscan v2 request: one address for every chain, told apart by `chainid`. */
export function explorerUrl(chain, key, params) {
  const url = new URL("https://api.etherscan.io/v2/api");
  url.searchParams.set("chainid", String(chain.chainId));
  url.searchParams.set("apikey", key);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  return url.toString();
}
