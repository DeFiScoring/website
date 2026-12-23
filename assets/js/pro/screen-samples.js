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

/** #813: a lending protocol whose implementation changed after its assessment. */
export const RESEARCH_AT = "2026-12-10";
export const DOSSIER_INPUT = {
  protocol: "syn-lend", kind: "lending",
  deployments: [{ implementation: "0ximplA", effective_from: "2026-01-01" }, { implementation: "0ximplB", effective_from: "2026-11-01" }],
  assessments: [{ id: "as1", implementation: "0ximplA", date: "2026-06-01" }],
  parameters: [{ name: "Liquidation threshold", value: "0.80", effective_at: "2026-01-01" }, { name: "Liquidation threshold", value: "0.75", proposed_at: "2026-12-05" }],
  liquidity: { tvl: "100000000", available_withdrawals: "12000000", credit_limits: "5000000", debt_outstanding: "60000000", sources: [{ tvl: "100000000" }, { tvl: "98000000" }] },
  audits: [{ ref: "AUD-1", date: "2025-12-01", implementation: "0ximplA" }],
};
/** Books for "open the affected book": the viewer is a member of one only. */
export const DOSSIER_BOOKS = [
  { id: "bk_sample", members: ["you"], positions: [{ id: "p1", market: "syn-lend:weth" }] },
  { id: "bk_other", members: ["someone-else"], positions: [{ id: "p9", market: "syn-lend:weth" }] },
];
export const DOSSIER_EVENT = { market: "syn-lend:weth", at: "2026-12-05T00:00:00Z", kind: "parameter_proposed" };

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
