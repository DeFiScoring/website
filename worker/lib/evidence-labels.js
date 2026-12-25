// The evidence type of a served figure, beside its `source` string (#194).
// The strings stay as they are; this maps each one to the taxonomy in
// evidence.js, at the response, so an entry cached before the field existed
// gets it too. A source that is not listed gets null, never a guess.

const LABELS = Object.freeze({
  // Token rows: the amount. Alchemy and Moralis answer from their own index;
  // the Etherscan tier reads balanceOf with eth_call.
  token: { alchemy: "chain_index", moralis: "chain_index", etherscan: "chain_state", native: "chain_state", rpc: "chain_state" },
  // NFT rows: who holds how many. A floor price in the same row is a listed
  // ask (NFT_FLOOR_TYPE), whoever returned it.
  nft: { alchemy: "chain_index", moralis: "chain_index", reservoir: "chain_index" },
  // `identity` is US dollars to US dollars: no source was read.
  fx: { "coingecko:usd-coin": "market_feed" },
});

export const NFT_FLOOR_TYPE = "marketplace";
/** Both providers return the lowest ask, never an executed sale. */
export const NFT_FLOOR_SUB_KIND = "listed_ask";

export function evidenceTypeOf(kind, source) {
  const m = LABELS[kind];
  if (!m) throw new TypeError(`evidenceTypeOf: unknown kind ${kind}`);
  return typeof source === "string" && Object.hasOwn(m, source) ? m[source] : null;
}

export const LABELLED_SOURCES = Object.freeze(Object.fromEntries(Object.entries(LABELS).map(([k, m]) => [k, Object.freeze(Object.keys(m))])));
