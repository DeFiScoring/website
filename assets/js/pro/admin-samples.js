// assets/js/pro/admin-samples.js
// Synthetic records for the role workspaces (#819), after the M25 frames
// (prototype/713/pass3/M25*.html). Every account, model, price and event is invented.

export const ADMIN_NOW = "2026-12-15T12:02:00Z";
const as_of = "2026-12-15T12:00:00Z";
const set = (coverage, rows) => ({ as_of, coverage, rows });

export const ADMIN_DATA = {
  U027: set("3 synthetic accounts", [
    { name: "Member 41", ref: "acct_00000000000000000000000000007c21", status: "Active", plan: "Pro", contact: "ct_0000000000000000000000000000019a", book_id: "bk_hidden" },
    { name: "Member 58", ref: "acct_0000000000000000000000000000a310", status: "Locked after 5 failed sign-ins", plan: "Pro", contact: "ct_0000000000000000000000000000058b", book_id: "bk_hidden" },
    { name: "Workspace owner", ref: "acct_000000000000000000000000000c0017", status: "Active", plan: "Plus", contact: null, book_id: "bk_hidden" },
  ]),
  U028: set("3 synthetic subscriptions, no real billing", [
    { name: "Workspace · Plus", status: "Active", price: "Test price", invoice: "inv_000000000000000000000000000000204", invoice_status: "Paid", ends: "2027-01-03", book_id: "bk_hidden", positions: [1] },
    { name: "Member 58 · Pro", status: "Past due", price: "Test price", invoice: "inv_000000000000000000000000000000231", invoice_status: "Unpaid", ends: "2026-12-20", book_id: "bk_hidden" },
    { name: "Partner sandbox · Enterprise", status: "Quote", price: null, invoice: null, invoice_status: "Unknown", ends: null, book_id: "bk_hidden" },
  ]),
  U029: set("3 cases, 2 open", [
    { name: "AC-311", status: "Open", detail: "Price missing since 11:58 UTC. The position is unavailable, not 0." },
    { name: "AC-312", status: "Open", detail: "No observation newer than 12:00 UTC. The live result is suppressed." },
    { name: "AC-309", status: "Closed", detail: "Evidence retracted and replaced." },
  ]),
  U030: set("2 records; conversations without consent are not stored", [
    { name: "L-77", status: "Consented", contact: "ct_00000000000000000000000000000044", detail: "One follow-up about plans" },
    { name: "L-79", status: "Withdrawn", contact: null, detail: "Contact reference deleted" },
  ]),
  U031: set("3 record types", [
    { name: "Sign-in sessions", rule: "30 days after the last use", status: "Finished 2026-12-15" },
    { name: "Chat transcripts", rule: "90 days", status: "Finished 2026-12-15" },
    { name: "Issued report copies", rule: "The agreed period", status: "Not run: needs approval" },
  ]),
  U032: set("3 of 4 checks reported", [
    { name: "Application", status: "Operational", checked: "2026-12-15T12:01:30Z" },
    { name: "Scheduled jobs", status: "Operational", checked: "2026-12-15T12:00:10Z" },
    { name: "Source freshness", status: "Stale", checked: "2026-12-15T12:00:00Z" },
    { name: "Email delivery", status: "Unknown", checked: null },
  ]),
  U033: set("Last 3 entries", [
    { time: "2026-12-15T11:59:00Z", actor: "support", action: "Read Users", status: "Succeeded" },
    { time: "2026-12-15T11:55:00Z", actor: "publisher", action: "Read Subscriptions", status: "Refused" },
    { time: "2026-12-15T11:50:00Z", actor: "publisher", action: "Propose hf-demo.2", status: "Succeeded" },
  ]),
  U186: set("4 synthetic versions", [
    { name: "hf-demo.1", status: "Active", build: "b-…a71", sources: "src-eth-a, OF-1", parameters: "PS-24,000,000, freshness 120 s", registered: "Analyst 2", replaces: "hf-demo.0" },
    { name: "hf-demo.2", status: "Proposed", build: "b-…b02", sources: "src-eth-a, OF-1, src-eth-ref", parameters: "PS-24,000,000, freshness 90 s", registered: "Analyst 2", replaces: "hf-demo.1" },
    { name: "hf-demo.2b", status: "Blocked by ME-1", build: "b-…b2b", sources: "src-eth-a, OF-1 with last-value fallback", parameters: "PS-24,000,000, freshness 120 s", registered: "Analyst 3", replaces: "hf-demo.1" },
    { name: "hf-demo.0", status: "Retired, kept for reconstruction", build: "b-…a09", sources: "src-eth-a, OF-1", parameters: "Freshness 300 s", registered: null, replaces: null },
  ]),
  U187: set("3 runs on cohort VC-1", [
    { name: "BT-7", model: "hf-demo.1", cohort: "VC-1", detail: "Matches the reference on 228 of 228 computed" },
    { name: "BT-8", model: "hf-demo.2", cohort: "VC-1", detail: "Same values; 14 of 228 marked stale earlier" },
    { name: "BT-9", model: "hf-demo.2b", cohort: "VC-1", detail: "12 values made from the last known price; fails ME-1" },
  ]),
  U188: set("Ethereum, one lending market", [
    { name: "VC-1", model: "hf-demo.2", computed: "228 of 240", abstained: "12 of 240", detail: "Missing price: no value given" },
    { name: "VC-2 stress windows", model: "hf-demo.2", computed: "57 of 60", abstained: "3 of 60", detail: "Missing price: no value given" },
    { name: "VC-1", model: "hf-demo.2b", computed: "240 of 240", abstained: "0 of 240", detail: "No abstentions: missing data is hidden" },
  ]),
  U189: set("2 records", [
    { name: "ME-1", model: "hf-demo.2b", detail: "Turns a missing price into a value", ends: null, status: "Open, blocks release" },
    { name: "OV-3", model: "hf-demo.2e", detail: "Accepts a late reference feed", ends: "2026-12-14T00:00:00Z", status: "Expired" },
  ]),
  U193: set("Counts only; names are not shown", [
    { name: "Support", detail: "Masked accounts, alerts and leads", status: "2" },
    { name: "Financial admin", detail: "Subscriptions and usage; no model release", status: "2" },
    { name: "Publisher", detail: "Release and roll back models; no billing", status: "2" },
    { name: "Auditor", detail: "Read only, changes nothing", status: "1" },
  ]),
  U194: set("Last 3 entries", [
    { time: "2026-12-15T11:20:00Z", actor: "support", action: "Contact value for SUP-199, grant TG-29", status: "Expired" },
    { time: "2026-12-15T10:40:00Z", actor: "finance", action: "Invoice detail, grant TG-27", status: "Refused" },
    { time: "2026-12-01T09:00:00Z", actor: "auditor", action: "Access review AR-6", status: "1 role removed" },
  ]),
};

export const PUBLISHERS = [{ id: "pub1", label: "Publisher 1" }, { id: "pub2", label: "Publisher 2" }];
const valid = { report: "BT-8", expires_at: "2027-03-01T00:00:00Z" };
export const RELEASE = {
  active: "hf-demo.1", previous: "hf-demo.0",
  candidates: [
    { id: "hf-demo.2", label: "Stricter freshness, registered by Analyst 2", registered_by: "analyst2", validation: valid },
    { id: "hf-demo.2c", label: "Prepared by Publisher 2", registered_by: "pub2", validation: valid },
    { id: "hf-demo.2d", label: "Validation expired", registered_by: "analyst2", validation: { report: "BT-4", expires_at: "2026-12-01T00:00:00Z" } },
    { id: "hf-demo.2e", label: "Override OV-3 expired", registered_by: "analyst2", validation: valid, override: { id: "OV-3", expires_at: "2026-12-14T00:00:00Z" } },
    { id: "hf-demo.2b", label: "Blocked by exception ME-1", registered_by: "analyst3", validation: valid, blocked_by: "ME-1" },
  ],
};
/** Active version against the candidate; `change` says what differs in words. */
export const COMPARISON = {
  as_of, coverage: "Cohort VC-1: 228 of 240 computed, 12 abstained",
  rows: [
    ["Freshness limit", "120 s", "90 s", "Changed"],
    ["Finality label", "None", "Provisional until finalized", "Changed"],
    ["Position P-01", "HF 1.25", "HF 1.25", "No change"],
    ["Position P-02", "Unavailable: price missing", "Unavailable: price missing", "No change"],
  ],
};

const lines = [
  { name: "Worker CPU", quantity: 41_200_000, unit: "ms", per: 1_000_000, price_nano: 200_000_000 },
  { name: "Storage", quantity: 18_500, unit: "MB-days", per: 1_000, price_nano: 20_000_000 },
  { name: "Queue operations", quantity: 2_500_000, unit: "operations", per: 1_000_000, price_nano: 400_000_000 },
];
const unquoted = { name: "Archive source S-ARCH-1", quantity: 860, unit: "calls", per: 1, price_nano: null };
const period = { as_of, period_start: "2026-12-01T00:00:00Z", period_end: "2027-01-01T00:00:00Z" };
export const USAGE_SCENARIOS = [
  { id: "uncertain", label: "One source without a quoted price", record: { ...period, budget_nano: 20_000_000_000, lines: [...lines, unquoted] } },
  { id: "available", label: "All prices known", record: { ...period, budget_nano: 12_000_000_000, lines } },
  { id: "exhausted", label: "Budget used up", record: { ...period, budget_nano: 9_000_000_000, lines: [...lines, unquoted] } },
  { id: "not_set", label: "No budget set", record: { ...period, budget_nano: null, lines } },
];
export const EXPIRING = [
  { ref: "acct_00000000000000000000000000007c21", plan: "Pro", ends_at: "2026-12-20T00:00:00Z" },
  { ref: "acct_000000000000000000000000000c0017", plan: "Plus", ends_at: "2027-06-30T00:00:00Z" },
  { ref: "acct_0000000000000000000000000000a310", plan: "Pro", ends_at: null },
];
export const SUPPORT_CASES = [
  { id: "SUP-208", assigned_to: "sup1", subject: "Export failed for 0x1234567890abcdef1234567890abcdef12345678, reply to member@example.test", scope: ["0x1234567890abcdef1234567890abcdef12345678"], access_until: "2026-12-15T13:00:00Z" },
  { id: "SUP-199", assigned_to: "sup1", subject: "Sign-in help", scope: ["acct_00000000000000000000000000007c21"], access_until: "2026-12-15T11:20:00Z" },
];
