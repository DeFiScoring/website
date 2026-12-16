// assets/js/pro/screen-samples.js
// Synthetic sample data for the Pro screens (#810-#812, #816-#819). Every
// value is invented and every screen that uses it says so. The admission list
// mirrors test/fixtures/pro-admin/admission.json (a FIXTURE, not #785's
// decision record): no network here is admitted.

export const SAMPLE_NOTICE = "Sample data: a synthetic book, not your accounts. Nothing here is live.";
export const NOW = "2026-12-10T12:00:00Z";

export const ADMISSION = {
 "_comment": "FIXTURE admission file for #818 contract tests. Not the #785 decision record: every production candidate is pending or denied here, so no control can enable one. Replace with #785's file when it lands.",
 "version": "fixture-1",
 "production_candidates": 25,
 "test_modes": 2,
 "networks": [
  {
   "network": "ethereum",
   "kind": "cloudflare_managed_rpc",
   "decision": "pending",
   "reason": "Cloudflare Ethereum Gateway eligibility undecided (#786); fixture mode only"
  },
  {
   "network": "base",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "arbitrum-one",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "optimism",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "polygon-pos",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "bnb-smart-chain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "avalanche-c",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "gnosis",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "linea",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "scroll",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "zksync-era",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "mantle",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "blast",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "celo",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "fantom",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "metis",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "mode",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "zora",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "polygon-zkevm",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "taiko",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "sei-evm",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "berachain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "sonic",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "unichain",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
  },
  {
   "network": "ink",
   "kind": "blocked_candidate",
   "decision": "denied",
   "reason": "No admitted Cloudflare-native source (#785 strict policy)"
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
  { label: "Free", ctx: { account: { id: "u", plan: "free", plan_status: "active" } }, billing: { plan: "free", status: "active" } },
  { label: "Solo Pro", ctx: { account: { id: "u", plan: "pro", plan_status: "active" } }, billing: { plan: "pro", status: "active" } },
  { label: "Plus", ctx: { account: { id: "u", plan: "plus", plan_status: "active" } }, billing: { plan: "plus", status: "active" } },
  { label: "Enterprise, restricted source", ctx: { account: { id: "u", plan: "enterprise", plan_status: "active" }, sources: [{ id: "s", permits: ["client"] }] }, billing: { plan: "enterprise", status: "active" } },
  { label: "Pro, downgraded", ctx: { account: { id: "u", plan: "pro", plan_status: "canceled" } }, billing: { plan: "pro", status: "canceled" } },
  { label: "Pro, suspended", ctx: { account: { id: "u", plan: "pro", plan_status: "suspended" } }, billing: { plan: "pro", status: "suspended" } },
  { label: "Pro, allowance exhausted", ctx: { account: { id: "u", plan: "pro", plan_status: "active" }, quota: { remaining: 0 } }, billing: { plan: "pro", status: "active", allowance: { remaining: 0 } } },
  { label: "Pro, invoice status unknown", ctx: { account: { id: "u", plan: "pro", plan_status: "active" } }, billing: { plan: "pro", status: "active", invoice_status: "unrecognised" } },
];
export const ADMIN_ROLES = ["operator", "reviewer", "ops_viewer", "research_lead", "research", "finance", "admin", "support", "member"];
