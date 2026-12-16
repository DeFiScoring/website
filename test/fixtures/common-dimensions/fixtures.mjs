/* Synthetic fixtures for test/common-dimensions.mjs (#177). Every value is invented.
 * Expected values were computed independently (by hand or in Python), not by the module under test.
 */
export const LADDER = [500, 2000, 5000, 10000];

/** Order book, mid 1.00. Selling 500 → 1% (100 bps); 2000 → 1.5%; 5000 → 3%; 10000 exceeds 8000 of depth. */
export const BOOK = { mid: 1, bids: [{ price: 0.99, size: 1000 }, { price: 0.98, size: 2000 }, { price: 0.95, size: 5000 }] };
export const BOOK_EXPECT = [
  { notional: 500, state: "assessed", cost_bps: 100 },
  { notional: 2000, state: "assessed", cost_bps: 150 },
  { notional: 5000, state: "assessed", cost_bps: 300 },
  { notional: 10000, state: "insufficient_depth", filled_fraction: 0.8 },
];

/** Constant-product pool 1,000,000 / 1,000,000. With no fee, cost = dx/(x+dx); at 10,000 that is 1/101. */
export const POOL = { reserve_base: 1_000_000, reserve_quote: 1_000_000, fee: 0 };
export const POOL_EXPECT_10000_BPS = 99.00990099009901;
export const POOL_FEE = { ...POOL, fee: 0.003 };
export const POOL_FEE_EXPECT_10000_BPS = 128.41965602938708;

/** Prices with log returns ln1.1, ln0.9, ln1.1, ln0.9; daily, annualized over 365 (Python statistics.stdev). */
export const VOL_PRICES = [100, 110, 99, 108.9, 98.01];
export const VOL_EXPECT = 2.2134502273073706;

/** Peak 130 at index 3, trough 65 at index 4: drawdown exactly 0.5 (the earlier 120→90 is 0.25). */
export const DD_PRICES = [100, 120, 90, 130, 65, 140];
export const DD_EXPECT = { max_drawdown: 0.5, peak_index: 3, trough_index: 4 };

export const PEG_PRICES = [1, 0.998, 1.003, 0.97];
export const PEG_EXPECT = 0.03;

/** Holders: one custodial address excluded. Remaining 500; top two 350 → 0.7. */
// Synthetic EVM-shaped addresses (eip155 policy: stored lower case; all-upper hex accepted).
const addr = (c) => "0x" + c.repeat(40);
export const HOLDER_CHAIN = "eip155";
export const HOLDERS = [
  { address: "0x" + "C".repeat(40), amount: 500 }, { address: addr("b"), amount: 200 }, { address: addr("1"), amount: 150 }, { address: addr("d"), amount: 100 }, { address: addr("e"), amount: 50 },
];
export const HOLDER_EXCLUSIONS = [{ address: addr("c"), reason: "custodial" }];
export const HOLDER_EXPECT = 0.7;

export const CONTROLS = [
  { facet: "upgrade", holder_type: "multisig", delay_seconds: 172800 },
  { facet: "pause", holder_type: "eoa", delay_seconds: 0 },
  { facet: "mint", holder_type: "governance", delay_seconds: 604800 },
];

export const DEPS = [
  { id: "bridge_a", type: "bridge", source: "synthetic_research", as_of: "2026-12-01" },
  { id: "oracle_a", type: "oracle", source: "synthetic_research", as_of: "2026-12-01" },
  { id: "oracle_b", type: "oracle", source: "synthetic_research", as_of: "2026-12-01" },
  { id: "issuer_a", type: "issuer", source: "synthetic_filing", as_of: "2026-12-01" },
];

export const AS_OF = "2026-12-10T00:00:00.000Z";
export const OBS_DISAGREE = [
  { source: "feed_a", value: 1.0, as_of: "2026-12-09T23:59:00.000Z" },
  { source: "feed_b", value: 1.05, as_of: "2026-12-09T23:58:00.000Z" },
];
export const OBS_PARAMS = { as_of: AS_OF, max_age_seconds: 600, max_spread: 0.02, min_sources: 2 };

// #177: liquidity-provider concentration reuses topNShare over LP positions.
// A router that holds positions for others is excluded with reason "contract".
export const LP_POSITIONS = [
  { address: addr("a"), amount: 600 }, { address: addr("2"), amount: 250 }, { address: addr("3"), amount: 100 }, { address: addr("4"), amount: 50 },
];
export const LP_EXCLUSIONS = [{ address: addr("a"), reason: "contract" }];
export const LP_EXPECT = 0.875;
