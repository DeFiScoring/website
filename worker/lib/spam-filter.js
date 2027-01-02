// worker/lib/spam-filter.js
// ----------------------------------------------------------------------------
// Heuristic airdrop-spam filter. Most active wallets accumulate dozens of
// scam ERC-20 tokens whose `name`/`symbol` fields are themselves an attack:
// they embed a phishing URL, an emoji, or a "$ visit ... to claim" lure.
// Showing these in the dashboard is worse than hiding them — they waste
// the price-API budget AND give phishers a UI surface inside our product.
//
// Some real tokens are named like that too ("yearn.finance", "FARM Reward
// Token"). LEGIT_OVERRIDES names them by chain and contract. Never allow a name
// or a symbol: a scam token copies both.
//
// Returned tokens are unchanged in shape; callers just lose the spam ones.
// ----------------------------------------------------------------------------

// Real tokens that the rules below would drop, as `${chainId}:${contract}` in
// lower case, with the decimals of the contract. Before you add one, read its
// name, symbol and decimals from the contract, and find its address in a source
// of the project. Record both in docs/data-contracts/spam-filter-allowlist.md.
export const LEGIT_OVERRIDES = new Map([
  // Ethereum
  ['1:0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e', 18], // YFI — identity-hygiene: public-contract
  ['1:0xf939e0a03fb07f59a73314e73794be0e57ac1b4e', 18], // crvUSD — identity-hygiene: public-contract
  ['1:0x6c3f90f043a72fa612cbac8115ee7e52bde6e490', 18], // 3Crv — identity-hygiene: public-contract
  ['1:0x06325440d014e39736583c165c2963ba99faf14e', 18], // steCRV — identity-hygiene: public-contract
  ['1:0x3175df0976dfa876431c2e9ee6bc45b65d3473cc', 18], // crvFRAX — identity-hygiene: public-contract
  ['1:0xfe0c30065b384f05761f15d0cc899d4f9f9cc0eb', 18], // ETHFI — identity-hygiene: public-contract
  ['1:0x35fa164735182de50811e8e2e824cfb9b6118ac2', 18], // eETH — identity-hygiene: public-contract
  ['1:0x657e8c867d8b37dcc18fa4caead9c45eb088c642', 8], // eBTC — identity-hygiene: public-contract
  ['1:0xf0bb20865277abd641a307ece5ee04e79073416c', 18], // liquidETH — identity-hygiene: public-contract
  ['1:0xa0246c9032bc3a600820415ae600c6388619a14d', 18], // FARM — identity-hygiene: public-contract
  ['1:0xa95c5ebb86e0de73b4fb8c47a45b792cfea28c23', 18], // SDL — identity-hygiene: public-contract
  ['1:0xd31a59c85ae9d8edefec411d448f90841571b89c', 9], // SOL — identity-hygiene: public-contract
  // Optimism
  ['10:0x9046d36440290ffde54fe0dd84db8b1cfee9107b', 18], // YFI — identity-hygiene: public-contract
  ['10:0xc52d7f23a2e460248db6ee192cb23dd12bddcbf6', 18], // crvUSD — identity-hygiene: public-contract
  ['10:0xe0080d2f853ecddbd81a643dc10da075df26fd3f', 18], // ETHFI — identity-hygiene: public-contract
  ['10:0xba1cf949c382a32a09a17b2adf3587fc7fa664f1', 9], // SOL — identity-hygiene: public-contract
  // Arbitrum One
  ['42161:0x82e3a8f066a6989666b031d916c43672085b1582', 18], // YFI — identity-hygiene: public-contract
  ['42161:0x498bf2b1e120fed3ad3d42ea2165e9b73f99c1e5', 18], // crvUSD — identity-hygiene: public-contract
  ['42161:0x7189fb5b6504bbff6a852b13b7b82a3c118fdc27', 18], // ETHFI — identity-hygiene: public-contract
  ['42161:0x2bcc6d6cdbbdc0a4071e48bb3b969b06b3330c07', 9], // SOL — identity-hygiene: public-contract
  // Base
  ['8453:0x9eaf8c1e34f05a589eda6bafdf391cf6ad3cb239', 18], // YFI — identity-hygiene: public-contract
  ['8453:0x417ac0e078398c154edfadd9ef675d30be60af93', 18], // crvUSD — identity-hygiene: public-contract
  ['8453:0x6c240dda6b5c336df09a4d011139beaaa1ea2aa2', 18], // ETHFI — identity-hygiene: public-contract
  ['8453:0x657e8c867d8b37dcc18fa4caead9c45eb088c642', 8], // eBTC — identity-hygiene: public-contract
  ['8453:0xd08a2917653d4e460893203471f0000826fb4034', 18], // FARM — identity-hygiene: public-contract
  ['8453:0x311935cd80b76769bf2ecc9d8ab7635b2139cf82', 9], // SOL — identity-hygiene: public-contract
  ['8453:0x1c61629598e4a901136a81bc138e5828dc150d67', 9], // SOL — identity-hygiene: public-contract
  // Polygon
  ['137:0xda537104d6a5edd53c6fbba9a898708e465260b6', 18], // YFI — identity-hygiene: public-contract
  ['137:0xc4ce1d6f5d98d65ee25cf85e9f2e9dcfee6cb5d6', 18], // crvUSD — identity-hygiene: public-contract
  ['137:0xd93f7e271cb87c23aaa73edc008a79646d1f9912', 9], // SOL — identity-hygiene: public-contract
  // BNB Chain
  ['56:0x88f1a5ae2a3bf98aeaf342d26b30a79438c9142e', 18], // YFI — identity-hygiene: public-contract
  ['56:0xe2fb3f127f5450dee44afe054385d74c392bdef4', 18], // crvUSD — identity-hygiene: public-contract
  ['56:0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe', 18], // XRP — identity-hygiene: public-contract
  ['56:0x3ee2200efb3400fabb9aacf31297cbdd1d435d47', 18], // ADA — identity-hygiene: public-contract
  ['56:0x7083609fce4d1d8dc0c979aab8c869ea2c873402', 18], // DOT — identity-hygiene: public-contract
  ['56:0xba2ae424d960c26247dd6c32edc70b295c744c43', 8], // DOGE — identity-hygiene: public-contract
  ['56:0x0eb3a705fc54725037cc9e008bdede697f62f335', 18], // ATOM — identity-hygiene: public-contract
  ['56:0x1fa4a73a3f0133f0025378af00236f3abdee5d63', 18], // NEAR — identity-hygiene: public-contract
  ['56:0xbf7c81fff98bbe61b40ed186e4afd6ddd01337fe', 18], // EGLD — identity-hygiene: public-contract
  ['56:0x13616f44ba82d63c8c0dc3ff843d36a8ec1c05a9', 18], // AVA — identity-hygiene: public-contract
  ['56:0xca3f508b8e4dd382ee878a314789373d80a5190a', 18], // BIFI — identity-hygiene: public-contract
  ['56:0xfa54ff1a158b5189ebba6ae130ced6bbd3aea76e', 9], // SOL — identity-hygiene: public-contract
]);

// Tickers that scammers love to clone because users will see them and assume
// they're the real coin (XRP, SOL, BTC etc. don't have legitimate ERC-20
// deployments — they're native chains). An ERC-20 with one of these symbols is
// a clone airdropped to phish via "approve to claim" flows, unless it is one of
// the bridged or pegged contracts in LEGIT_OVERRIDES.
//
// We do NOT include WBTC/WETH/STETH (those ARE legitimate ERC-20s).
const NATIVE_CHAIN_CLONES = new Set([
  'XRP', 'BTC', 'SOL', 'ADA', 'XMR', 'TRX', 'XLM', 'DOGE',
  'DOT', 'ATOM', 'NEAR', 'ALGO', 'EGLD', 'TON', 'SUI', 'APT',
  'HBAR', 'KAS', 'XEC',
]);

// Cheap regexes that catch ~99% of spam metadata in practice.
const URL_RE      = /(https?:\/\/|t\.me\/|www\.|\.(com|io|xyz|net|org|app|finance|fi|click|link|gift|claim|live|fun|world|cash|cloud|store|site|online|info|ru|cn))\b/i;
const EMOJI_RE    = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2700}-\u{27BF}\u{1F000}-\u{1F02F}\u{1F0A0}-\u{1F0FF}\u{1F100}-\u{1F1FF}\u{1F200}-\u{1F2FF}\u{1F300}-\u{1F5FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2300}-\u{23FF}\u{25A0}-\u{27BF}]/u;
const LURE_RE     = /\b(visit|claim|reward|airdrop|bonus|free\s*\$|gift|giveaway|winner|congrat|access\s+code|voucher)\b/i;
const PROMO_CHARS = /[$#@!➡→✅✓✨🎁🎉]/;
const SUSPICIOUS  = /(\.com|\.io|\.xyz|t\.me|http|www\.)/i;

export function isLikelySpamToken(t, chainId) {
  if (!t) return true;
  const key = `${chainId}:${(t.contract || '').toLowerCase()}`;
  // An allowed token whose decimals are read as 0 by mistake is still dropped: its
  // amount would be 10^18 times too high.
  if (LEGIT_OVERRIDES.has(key)) return Number(t.decimals) === 0 && LEGIT_OVERRIDES.get(key) !== 0;

  const name = String(t.name || '');
  const symbol = String(t.symbol || '');
  const blob = `${name} ${symbol}`;

  // decimals=0 ERC-20s are almost always NFT-shaped airdrop spam. Real
  // ERC-20s use 6 (USDC), 8 (WBTC), or 18 (everything else).
  if (Number(t.decimals) === 0) return true;

  // URL / domain in metadata — never legit.
  if (URL_RE.test(blob) || SUSPICIOUS.test(blob)) return true;

  // Emoji in metadata.
  if (EMOJI_RE.test(blob)) return true;

  // Phishing lures.
  if (LURE_RE.test(blob)) return true;

  // Promo chars in symbol specifically (legit symbols are alphanumeric).
  if (PROMO_CHARS.test(symbol)) return true;

  // Symbols with whitespace are spam ("CLAIM AIRDROP", etc.). Real
  // symbols are 1–12 chars, no spaces.
  if (/\s/.test(symbol) || symbol.length > 12) return true;

  // Names longer than ~64 chars are essentially always sentences-as-names.
  if (name.length > 64) return true;

  // Clones of native-chain tickers (XRP, BTC, SOL…) on EVM that are not allowed above.
  if (NATIVE_CHAIN_CLONES.has(symbol.toUpperCase())) return true;

  return false;
}

// Convenience for use after a balance scan.
export function dropSpamTokens(tokens, chainId) {
  if (!Array.isArray(tokens)) return [];
  return tokens.filter((t) => !isLikelySpamToken(t, chainId));
}
