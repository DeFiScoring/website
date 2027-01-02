// assets/js/pro/screen-samples.js
// Synthetic sample data for the Pro screens (#810-#812, #816-#819). Every
// value is invented and every screen that uses it says so. The admission list
// is the exception: it repeats the decisions in
// docs/decisions/cloudflare-network-admission.json (#785), where no network
// is admitted.

export const SAMPLE_NOTICE = "Sample data: a synthetic book, not your accounts. Nothing here is live.";
export const NOW = "2026-12-10T12:00:00Z";

export const ADMISSION = {
 "_comment": "The networks, order and decisions of docs/decisions/cloudflare-network-admission.json (#785), in this console's words: candidate-only reads pending, blocked reads denied. The two test modes are the console's own fixtures. test/pro-product.mjs fails when they differ.",
 "version": "admission 2026-12-16.1",
 "production_candidates": 25,
 "test_modes": 2,
 "networks": [
  {
   "network": "ethereum",
   "kind": "cloudflare_managed_rpc",
   "decision": "pending",
   "reason": "Cloudflare Ethereum Gateway candidate, not admitted (#785, #786)"
  },
  {
   "network": "arbitrum-one",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "base",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "bnb-smart-chain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "solana",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "polygon-pos",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "op-mainnet",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "avalanche-c-chain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "sui",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "aptos",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "bitcoin",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "cosmos-hub",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "ton",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "tron",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "hyperliquid",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "plasma",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "monad",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "x-layer",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "gnosis",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "mantle",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "unichain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "linea",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "scroll",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "stellar",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "xrp-ledger",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "simulator",
   "kind": "simulated_node",
   "decision": "test_only",
   "reason": "#115 simulation, isolated from production"
  },
  {
   "network": "local-testchain",
   "kind": "test_chain",
   "decision": "test_only",
   "reason": "Local test chain for fixtures"
  }
 ]
};

const legs = (c, d, lt = "0.8") => [
  { id: "c", kind: "collateral", value: c, liquidation_threshold: lt, status: "assessed" },
  { id: "d", kind: "debt", value: d, status: "assessed" },
];
/** #810: one assessed loan, one with no price, one unsupported, one debt-free. */
export const INBOX_OBSERVATIONS = [
  { id: "p1", label: "Lend-X ETH / USDC · Main wallet", status: "assessed", owner: "me", legs: legs("12500", "8000"), last_trusted_at: "2026-12-10T11:58:00Z" },
  { id: "p4", label: "Lend-X ETH · Savings (no debt)", status: "assessed", owner: "me", legs: legs("1000", "0"), last_trusted_at: "2026-12-10T11:58:00Z" },
  { id: "p2", label: "Unknown token · Main wallet", status: "missing", reason: "no_price", legs: [] },
  { id: "p3", label: "Unlisted market · Cold storage", status: "unsupported", reason: "market_not_covered", legs: [] },
];
export const INBOX_BOOK = { book_id: "bk_sample", cutoff: "2026-12-10T12:00:00Z" };

/** #811: events replayed into a case book, in order. */
export const CASE_EVENTS = [
  { rule_id: "hf_below", subject: "p1", kind: "fired", at: "2026-12-10T10:00:00Z", observed_at: "2026-12-10T10:00:00Z", evidence_id: "ev_10_00" },
  { rule_id: "hf_below", subject: "p1", kind: "fired", at: "2026-12-10T10:05:00Z", observed_at: "2026-12-10T10:05:00Z", evidence_id: "ev_10_05" },
  { rule_id: "hf_below", subject: "p1", kind: "recovered", at: "2026-12-10T11:00:00Z", observed_at: "2026-12-10T11:00:00Z", evidence_id: "ev_11_00" },
  { rule_id: "hf_below", subject: "p1", kind: "fired", at: "2026-12-10T11:05:00Z", observed_at: "2026-12-10T11:05:00Z", evidence_id: "ev_11_05" },
  { rule_id: "hf_below", subject: "p1", kind: "interrupted", at: "2026-12-10T11:30:00Z", observed_at: "2026-12-10T11:30:00Z", evidence_id: "ev_11_30", reason: "stale_source" },
  { rule_id: "hf_below", subject: "p1", kind: "resumed", at: "2026-12-10T12:30:00Z", observed_at: "2026-12-10T12:30:00Z", evidence_id: "ev_12_30" },
  { rule_id: "hf_below", subject: "p1", kind: "replaced", at: "2026-12-10T12:40:00Z", observed_at: "2026-12-10T12:40:00Z", evidence_id: "ev_12_40", replaces: "ev_10_00", reason: "reorg" },
  { rule_id: "ltv_above", subject: "p5", kind: "fired", at: "2026-12-10T09:00:00Z", observed_at: "2026-12-10T09:00:00Z", evidence_id: "ev_09_00" },
];
/** Deliveries attempted for the first case: quiet hours, a blocked destination, one accepted send. */
export const CASE_DELIVERIES = [
  { destination: { id: "email" }, at: "2026-12-10T03:00:00Z", quiet: { tz: "UTC", start: 22 * 60, end: 7 * 60 }, result: "accepted" },
  { destination: { id: "webhook", blocked: true }, at: "2026-12-10T10:01:00Z", result: "accepted" },
  { destination: { id: "email" }, at: "2026-12-10T10:02:00Z", result: "accepted" },
];

/** #812: coverage fixtures by address kind. */
export const LEDGER_FIXTURES = {
  "Aave only": [{ kind: "borrowing", market: "aave-v3:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed" }],
  "Compound only": [{ kind: "borrowing", market: "compound-v3:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed" }],
  "Spark only": [{ kind: "borrowing", market: "spark:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed" }],
  "Morpho only": [{ kind: "borrowing", market: "morpho-blue:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed" }],
  "Cold address": [],
  "Partial scan": [{ kind: "borrowing", market: "aave-v3:ethereum", from: "2026-01-01", to: "2026-06-01", result: "partial" }],
  "LP-heavy (1 active, 19 unchecked)": [
    { kind: "first_seen", market: null, from: "2025-03-01", to: "2025-03-01", result: "observed" },
    { kind: "allowance", market: "aave-v3:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed", spender: "0xspender" },
  ],
};
export const LEDGER_LP = { active: 1, unchecked: 19 };
export const LEDGER_CONTEXTS = [
  { context: "eoa", at: "2025-03-01" },
  { context: "delegated", at: "2026-05-01", version: "v1" },
  { context: "delegated", at: "2026-06-01", version: "v2" },
];

/** #816–#819 workspace samples. */
export const CONSENT_RECEIPTS = [
  { receipt_id: "rc_share_1", scope: "client_share", granted_at: "2026-12-01T09:00:00Z" },
  { receipt_id: "rc_ai_1", scope: "ai", granted_at: "2026-12-01T09:00:00Z" },
];
export const PLAN_FIXTURES = [
  { label: "Free", ctx: { account: { id: "u", plan: "free", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "free", status: "active", ai: null } },
  { label: "Solo Pro", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "active", renews_at: "2027-01-10", invoice_status: "paid", ai: null } },
  { label: "Plus", ctx: { account: { id: "u", plan: "plus", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "plus", status: "active", renews_at: "2027-01-03", invoice_status: "paid", ai: { included: 200, used: 57 } } },
  { label: "Enterprise, restricted source", ctx: { account: { id: "u", plan: "enterprise", plan_status: "active" }, flags: { pro_reports: true }, sources: [{ id: "s", permits: ["client"] }] }, billing: { plan: "enterprise", status: "active", renews_at: "2027-06-30", invoice_status: "open", seats: { total: 25, used: 18 }, ai: { included: 2000, used: 640 } } },
  { label: "Pro, downgraded", ctx: { account: { id: "u", plan: "pro", plan_status: "canceled" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "canceled", invoice_status: "paid", ai: null } },
  { label: "Pro, restored after a lapse", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "active", restored_at: "2026-12-11T09:00:00Z", renews_at: "2027-01-11", invoice_status: "paid", ai: null } },
  { label: "Pro, suspended", ctx: { account: { id: "u", plan: "pro", plan_status: "suspended" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "suspended", invoice_status: "uncollectible", ai: null } },
  { label: "Pro, trial ending", ctx: { account: { id: "u", plan: "pro", plan_status: "trialing" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "trialing", trial_ends_at: "2026-12-12T12:00:00Z", ai: null } },
  { label: "Pro, renewal cancelled", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "active", cancel_at_period_end: true, period_end: "2026-12-31", invoice_status: "paid", ai: null } },
  { label: "Pro, issued-copy allowance exhausted", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, flags: { pro_reports: true, report_issuance: true }, grants: { issuance: true }, quota: { "issued.reports": { remaining: 0 } } }, billing: { plan: "pro", status: "active", allowance: { remaining: 0 }, ai: null } },
  { label: "Pro, invoice status unknown", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "pro", status: "active", invoice_status: "unrecognised", ai: null } },
  { label: "Plus team, all seats in use, assistant over allowance", ctx: { account: { id: "u", plan: "plus", plan_status: "active" }, flags: { pro_reports: true } }, billing: { plan: "plus", status: "active", renews_at: "2027-01-03", invoice_status: "paid", seats: { total: 5, used: 5 }, ai: { included: 200, used: 230 } } },
  { label: "Plan record unreadable", ctx: { account: { id: "u", plan: "pro", plan_status: "incomplete" }, flags: { pro_reports: true } }, billing: null },
];
/** Roles for the source controls (#818). Staff roles for #819 are STAFF_ROLES in admin-roles.js. */
export const ADMIN_ROLES = ["operator", "reviewer", "ops_viewer", "member"];

/* ---------------- #813–#815 research samples (synthetic) ---------------- */

const pair = (p) => "0x" + p.repeat(20);   // repeated-byte addresses belong to nobody
const ctl = (contract, facet, value, day, over = {}) => ({ contract, facet, value_state: value === null ? "unknown" : "value", value, observed_at: `${day}T00:00:00Z`, recorded_at: `${day}T01:00:00Z`, source_class: "chain_state", source_ref: "sample:reader-1", ...over });
/** #813: a lending protocol whose implementation, price source and timelock changed after its assessment. */
export const RESEARCH_AT = "2026-12-10";
export const DOSSIER_INPUT = {
  protocol: "syn-lend", kind: "lending",
  deployments: [{ implementation: "0ximplA", effective_from: "2026-01-01" }, { implementation: "0ximplB", effective_from: "2026-11-01" }],
  assessments: [{ id: "as1", implementation: "0ximplA", date: "2026-06-01" }],
  parameters: [{ name: "Liquidation threshold", value: "0.80", effective_at: "2026-01-01", market: "syn-lend:weth", dimension: "liquidation_params" }, { name: "Liquidation threshold", value: "0.75", proposed_at: "2026-12-05", market: "syn-lend:weth", dimension: "liquidation_params" },
    { name: "Liquidation threshold", value: "0.90", effective_at: "2026-11-05", market: "syn-lend:usdc", dimension: "liquidation_params" }],
  liquidity: { at: "2026-12-09", tvl: "100000000", available_withdrawals: "12000000", credit_limits: "5000000", debt_outstanding: "60000000", sources: [{ tvl: "100000000" }, { tvl: "98000000" }] },
  audits: [{ ref: "AUD-1", date: "2025-12-01", implementation: "0ximplA" }],
  oracles: [{ market: "syn-lend:weth", source: "feed-A", effective_from: "2026-01-01" }, { market: "syn-lend:weth", source: "feed-B", effective_from: "2026-11-20" }, { market: "syn-lend:usdc", source: "feed-C", effective_from: "2026-01-01" },
    { market: "syn-lend:dai", source: "feed-D", effective_from: "2026-10-01" }, { market: "syn-lend:dai", source: "feed-E", effective_from: "2026-10-01" }],
  measures: [
    { dimension: "utilization", market: "syn-lend:weth", value: "83.3", unit: "%", at: "2026-12-09", source: "reader-1" },
    { dimension: "utilization", market: "syn-lend:usdc", value: "61.0", unit: "%", at: "2026-12-09", source: "reader-1" }, { dimension: "utilization", market: "syn-lend:usdc", value: "64.5", unit: "%", at: "2026-12-09", source: "reader-2" },
  ],
  applicability: { utilization: "applies", liquidity_available: "applies", debt_outstanding: "applies", oracle: "applies", liquidation_params: "applies" },
  contracts: [
    { id: "pool", role: "Lending pool", address: pair("a1"), observed_at: "2026-12-09", proxy_pattern: "transparent", implementation: "0ximplB" },
    { id: "feed", role: "Price adapter", address: pair("b2"), observed_at: "2026-12-09", market: "syn-lend:weth", proxy_pattern: "unknown" },
    { id: "token", role: "Deposit token", address: pair("c3"), observed_at: "2026-12-09", proxy_pattern: "not_a_proxy" },
    { id: "pool-2", role: "Second lending pool", address: pair("a7"), observed_at: "2026-12-31", proxy_pattern: "transparent", implementation: "0ximplC" },
  ],
  controls: [
    ctl("pool", "upgrade_authority", "sample council", "2026-01-05", { holder_type: "multisig" }),
    ctl("pool", "timelock_delay", 172800, "2026-01-05"), ctl("pool", "timelock_delay", 86400, "2026-12-02", { closes_prior: true }),
    ctl("pool", "multisig_threshold", 4, "2026-11-15"), ctl("pool", "multisig_threshold", 3, "2026-11-15", { source_ref: "sample:reader-2" }),
    ctl("pool", "pause_power", null, "2026-11-15", { value_state: "unknown" }),
    ctl("feed", "upgrade_authority", "sample operator", "2026-11-21", { holder_type: "eoa" }), ctl("feed", "timelock_delay", null, "2026-11-21", { value_state: "none" }),
  ],
};
/** One sample for each family. Each leaves something unknown, and one thing that looks settled but is not. */
export const DOSSIERS = {
  lending: DOSSIER_INPUT,
  dex: {
    protocol: "syn-swap", kind: "dex", deployments: [{ implementation: "0xpoolA", effective_from: "2026-02-01" }],
    assessments: [{ id: "as2", implementation: "0xpoolA", date: "2026-03-01" }],
    parameters: [{ name: "Fee", value: "0.30%", effective_at: "2026-02-01", market: "syn-swap:eth-usdc", dimension: "fee_tier" }],
    liquidity: { at: "2026-12-09", tvl: "42000000", not_applicable: ["credit_limits", "debt_outstanding"] },
    measures: [
      { dimension: "pool_depth", market: "syn-swap:eth-usdc", detail: "within 1% of the price", value: "1900000", unit: "USD", at: "2026-12-09", source: "reader-1" },
      { dimension: "pool_depth", market: "syn-swap:eth-usdc", detail: "within 5% of the price", value: "7400000", unit: "USD", at: "2026-12-09", source: "reader-1" },
      { dimension: "price_impact", market: "syn-swap:eth-usdc", detail: "sale of 1,000,000 USD", value: "0.62", unit: "%", at: "2026-12-09", source: "reader-1" },
    ],
    oracles: [{ market: "syn-swap:eth-usdc", source: "pool average price", effective_from: "2026-02-01" }],
    applicability: { pool_depth: "applies", fee_tier: "applies", price_impact: "applies", oracle: "not_applicable" },
    contracts: [{ id: "pool", role: "Trading pool", address: pair("d4"), observed_at: "2026-12-09", proxy_pattern: "not_a_proxy" }],
    controls: [ctl("pool", "upgrade_authority", null, "2026-02-02", { value_state: "none" })],
  },
  staking: {
    protocol: "syn-stake", kind: "staking", deployments: [{ implementation: "0xstakeA", effective_from: "2026-01-10" }, { implementation: "0xstakeB", effective_from: "2027-01-20" }],
    liquidity: { at: "2026-12-09", tvl: "310000000", not_applicable: ["credit_limits", "debt_outstanding"] },
    measures: [{ dimension: "withdrawal_queue", value: "9", unit: "days", at: "2026-12-08", source: "reader-1" }],
    applicability: { withdrawal_queue: "applies", slashing_conditions: "applies" },
    incidents: [{ title: "One operator was slashed", at: "2026-08-14" }],
    contracts: [{ id: "vault", role: "Staking contract", address: pair("e5"), observed_at: "2026-12-09", proxy_pattern: "uups", implementation: "0xstakeA" }],
    controls: [ctl("vault", "upgrade_authority", "sample governance", "2026-01-11", { holder_type: "governance" }), ctl("vault", "timelock_delay", 604800, "2026-01-11")],
  },
  vault: {
    protocol: "syn-vault", kind: "vault", deployments: [{ implementation: "0xvaultA", effective_from: "2026-04-01" }, { implementation: "0xvaultB", effective_from: "2026-12-01" }],
    parameters: [{ name: "Deposit cap", value: "25000000", effective_at: "2026-04-01", dimension: "caps" }, { name: "Deposit cap", value: "40000000", proposed_at: "2026-12-03", effective_at: "2026-12-17", dimension: "caps" }],
    liquidity: { at: "2026-12-09", tvl: "18000000", available_withdrawals: "3000000", not_applicable: ["credit_limits", "debt_outstanding"], sources: [{ available_withdrawals: "3000000" }, { available_withdrawals: "2600000" }] },
    measures: [
      { dimension: "strategy_exposure", detail: "syn-lend:weth", value: "70", unit: "%", at: "2026-11-20", source: "reader-1" },
      { dimension: "pending_exits", value: "2200000", unit: "USD", at: "2026-12-09", source: "reader-1" },
    ],
    applicability: { curator_authority: "applies", caps: "applies", strategy_exposure: "applies", pending_exits: "applies" },
    contracts: [{ id: "vault", role: "Vault", address: pair("f6"), observed_at: "2026-12-09", proxy_pattern: "eip1967", implementation: "0xvaultB" }],
    controls: [ctl("vault", "admin_role", "sample curator", "2026-04-02", { holder_type: "eoa" })],
  },
};
/** Books for "open the affected book": the viewer is a member of one only. */
export const DOSSIER_BOOKS = [
  { id: "bk_sample", members: ["you"], positions: [{ id: "p1", market: "syn-lend:weth" }, { id: "p2", market: "syn-lend:usdc" }, { id: "p3", market: "syn-swap:eth-usdc" }] },
  { id: "bk_other", members: ["someone-else"], positions: [{ id: "p9", market: "syn-lend:weth" }] },
];

const rev = (value, extra = {}) => ({ value, at: "2026-12-01", evidence_id: `ev_${String(value).replace(/[^A-Za-z0-9]/g, "")}`, ...extra });
/** #814: one subject per class, each with one field withheld for its class's typical reason. */
export const CLASS_SUBJECTS = {
  native: { id: "NAT", class: "native", method_version: "1", evidence: { issuance_schedule: rev("fixed"), holder_concentration: rev("0.4"), governance_power: rev("token-vote") } },
  stablecoin: { id: "STB", class: "stablecoin", method_version: "1", evidence: { reserve: rev("x", { state: "disputed" }), redemption_terms: rev("T+1", { kind: "issuer_claim" }), peg_deviation: rev("0.001"), attestation: rev("2026-11", { expires_at: "2026-11-30" }) } },
  collateral: { id: "COL", class: "collateral", method_version: "1", evidence: { oracle_source: rev("chainlink-syn"), oracle_freshness: rev("3600", { state: "stale" }), liquidity_depth: rev("2000000"), haircut: rev("0.1") } },
  rwa: { id: "RWA", class: "rwa", method_version: "1", evidence: { issuer: rev("Issuer One"), legal_review: rev("opinion-1", { kind: "legal_review" }), issuer_claim: rev("1:1", { kind: "issuer_claim" }), redemption_window: rev("x", { state: "locked" }), holder_eligibility: rev("accredited") } },
  nft: { id: "NFT", class: "nft", method_version: "1", evidence: { floor: rev("2", { state: "thin_market" }), sales_volume: rev("3"), unique_buyers: rev("2"), trait_rarity: rev("n/a") } },
};
export const CLASS_PEERS = [
  { id: "A", class: "stablecoin", method_version: "2", score: 80 }, { id: "B", class: "stablecoin", method_version: "2", score: 75 },
  { id: "C", class: "stablecoin", method_version: "2", score: 70 }, { id: "D", class: "stablecoin", method_version: "2", score: 60, delisted_at: "2026-10-01" },
  { id: "E", class: "rwa", method_version: "1", score: 90 }, { id: "F", class: "stablecoin", method_version: "1", score: 99 },
  { id: "G", class: "stablecoin", method_version: "2", score: 50, listed_from: "2027-01-01" },
];

/** #815: two strategies sharing a wrapper, a cycle, and a position with pending, receivable and restricted legs. */
export const LOOKTHROUGH = {
  shared: {
    holdings: [{ id: "h1", wrapper: "stratA", units: "10" }, { id: "h2", wrapper: "stratB", units: "20" }],
    wrappers: {
      stratA: { total_units: "100", legs: [{ to: "W", units: "50" }, { to: "USDC", units: "50" }] },
      stratB: { total_units: "200", legs: [{ to: "W", units: "100" }, { to: "loopX", units: "100" }] },
      W: { total_units: "1000", capacity: { exit_per_day: "10000", asset: "ETH" }, legs: [{ to: "ETH", units: "1000" }] },
      loopX: { total_units: "10", legs: [{ to: "loopY", units: "10" }] },
      loopY: { total_units: "10", legs: [{ to: "loopX", units: "10" }] },
    },
  },
  claims: {
    holdings: [{ id: "h", wrapper: "pos", units: "1" }],
    wrappers: { pos: { total_units: "1", legs: [
      { to: "ETH", units: "1" }, { to: "ETH", units: "2", kind: "pending_withdrawal" }, { to: "USDC", units: "30", kind: "fee_receivable" },
      { to: "USDC", units: "100", kind: "margin_restricted" }, { to: "SYN", units: "5", status: "inaccessible", reason: "leg_inaccessible" },
    ] } },
  },
  assets: { ETH: { price: "2000" }, USDC: { price: "1" } },
  tranches: [{ id: "senior", principal: "800" }, { id: "junior", principal: "200" }],
  loss: "250",
};

/* ---------------- #816 account center samples (synthetic, S04) ---------------- */
/** Bodies in the shape POST /api/account/delete returns (worker/index.js handleAccountDelete). */
export const DELETION_SCENARIOS = [
  { id: "complete", label: "Deletion finished", status: 200, holds: [],
    body: { success: true, deleted: { sessions: 2, alert_rules: 3, users: 1 }, wallets_erased: ["0xsample"], notes: ["Aggregated, non-identifying rollups (intel_daily_aggregates) are retained", "by design and contain no wallet address — see /privacy/."] } },
  { id: "restricted", label: "Deletion with records under retention", status: 200,
    holds: [{ category: "Issued report copies", until: "2027-06-30", reason: "Kept for the agreed retention period of reports you issued to clients." }],
    body: { success: true, deleted: { sessions: 2, alert_rules: 3, users: 1 }, wallets_erased: [], notes: [] } },
  { id: "partial", label: "Deletion did not finish", status: 207, holds: [],
    body: { success: false, deleted: { sessions: 2 }, errors: { alert_rules: "delete_query_failed" }, wallets_erased: [], notes: [] } },
  { id: "unavailable", label: "Deletion service unavailable", status: 503, holds: [], body: { success: false, error: "HEALTH_DB binding unavailable" } },
];
export const TEAM_SAMPLE = {
  viewer: "m2",
  members: [
    { id: "m1", role: "owner", email: "owner@example.test", joined_at: "2026-01-02" },
    { id: "m2", role: "analyst", email: "analyst@example.test", joined_at: "2026-03-04" },
    { id: "m3", role: "reviewer", email: "reviewer@example.test", joined_at: "2026-05-06", removed_at: "2026-12-09" },
    { id: "m4", role: "client_viewer", email: "client@example.test", invited: true },
  ],
  seats: { total: 5, used: 3 },
};
export const RETURN_RATES = { EUR: { rate: "0.95", as_of: "2026-12-10T08:00:00Z" }, GBP: { rate: "0.80", as_of: "2026-12-08T08:00:00Z" } };
export const SSO_SAMPLE = { domain_verified: true, roles_mapped: false, recovery_owners: 1 };
