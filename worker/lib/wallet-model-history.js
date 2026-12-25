// The wallet model's versions as methodology.md describes them (#252), newest
// first. The worker cannot read methodology.md, so the text is copied here and
// test/model-history.mjs fails when the two differ. No date was recorded for
// these versions, so none is given.
export const WALLET_FAMILY = 'wallet-credit';

const VERSIONS = [
  ['2026.11', 'Morpho Blue joined the loan-reliability pillar. Morpho has no account-level health factor because it has no account-level position: its markets are isolated, so one is derived per market from collateral, oracle price and LLTV on the same definition Aave publishes, and the riskiest sets the band. A wallet borrowing only on Morpho was previously unscorable on this pillar.'],
  ['2026.10', 'liquidity provision moved from counting live Uniswap V3 positions to valuing them in USD. A wallet holding twenty dust positions previously outscored one holding a single seven-figure position; that is now reversed.'],
  ['2026.09', 'account age became multichain (the oldest first-transaction across all Tier 1 chains, where it previously read Ethereum alone), and liquidity provision began counting only live Uniswap V3 positions rather than position NFTs held. Both changes can move a wallet\'s score without any on-chain action by the wallet, which is precisely what a version boundary exists to mark.'],
  ['2026.08', 'the first versioned model: five pillars as documented on this page.'],
];

/** In the shape of a model_history record, undated. The status is relative to `current`. */
export const walletDocumentedHistory = (current) => VERSIONS.map(([version, summary]) => ({
  subject_type: 'wallet', class: 'wallet', version, status: version === current ? 'active' : 'retired',
  effective_from: null, effective_to: null, effective_date_status: 'not_recorded', summary,
}));
