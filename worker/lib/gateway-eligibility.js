// Ethereum Gateway eligibility, permitted uses and operating costs (#786, pilot #712).
//
// The private diligence worksheet (grant currency, balance, contract terms,
// SLA text) never enters this repository. What is published, in
// docs/decisions/gateway-eligibility.json, is one status per gate:
// pass, unresolved or blocked, with a reviewer, a review date and an expiry.
// This module turns that record into per-use verdicts.
//
// Rules:
//   - Silence is never approval: a gate that is absent, has no reviewer or no
//     review date is `unresolved`. A missing quote is cost `unknown`, never 0.
//   - A gate whose expiry has passed is `blocked` (the restrictive outcome).
//   - Each use is decided from its own gates only. No use inherits another's
//     permission; a rejected use stays rejected whatever the others say.
//   - Test access is a separate decision from commercial release.
//   - Nothing here purchases, activates or calls anything.

export const GATE_STATUSES = Object.freeze(["pass", "unresolved", "blocked"]);
export const USES = Object.freeze(["private_review", "exported_report", "public_rating", "institutional_api", "connected_assistant"]);

// Gates every commercial use needs, plus the use's own rights gate.
export const COMMON_GATES = Object.freeze([
  "account_region_eligibility", "upstream_dependencies", "subscription_terms", "grant_terms",
  "archive_routing", "rate_response_limits", "support", "recovery", "availability_sla",
]);
export const RIGHTS_GATE = Object.freeze(Object.fromEntries(USES.map((u) => [u, `rights.${u}`])));
// Uses that put output in front of someone outside the team also need the
// availability commitment confirmed; private review does not.
export const USE_GATES = Object.freeze(Object.fromEntries(USES.map((u) => [u, Object.freeze([
  ...COMMON_GATES.filter((g) => u !== "private_review" || g !== "availability_sla"),
  RIGHTS_GATE[u],
])])));
export const TEST_ACCESS_GATES = Object.freeze(["test_access", "account_region_eligibility"]);

const day = (s) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN);

/** The effective status of one gate at `now` (ms), with the reason. */
export function gateStatus(gate, now) {
  if (!gate) return { status: "unresolved", reason: "no_record" };
  if (!GATE_STATUSES.includes(gate.status)) return { status: "unresolved", reason: "status_unknown" };
  if (gate.status === "blocked") return { status: "blocked", reason: "blocked" };
  if (gate.status === "unresolved") return { status: "unresolved", reason: "unresolved" };
  // pass: only with a reviewer, a review date and an expiry still ahead.
  if (!gate.reviewer) return { status: "unresolved", reason: "no_reviewer" };
  if (Number.isNaN(day(gate.reviewed_on))) return { status: "unresolved", reason: "no_review_date" };
  if (Number.isNaN(day(gate.expires_on))) return { status: "unresolved", reason: "no_expiry" };
  if (!Number.isFinite(now)) return { status: "unresolved", reason: "time_unknown" };
  if (day(gate.reviewed_on) > now) return { status: "unresolved", reason: "review_in_future" };
  if (day(gate.expires_on) <= now) return { status: "blocked", reason: "lapsed" };
  return { status: "pass", reason: "pass" };
}

/** One gate by id. Two records for one gate do not say which one stands. */
export function gateById(gates, id, now) {
  const found = (gates ?? []).filter((g) => g?.id === id);
  return found.length > 1 ? { status: "unresolved", reason: "duplicate_record" } : gateStatus(found[0], now);
}

function decide(record, gateIds, now) {
  const detail = gateIds.map((id) => ({ id, ...gateById(record?.gates, id, now) }));
  const verdict = detail.some((d) => d.status === "blocked") ? "blocked" : detail.every((d) => d.status === "pass") ? "pass" : "unresolved";
  return { verdict, permitted: verdict === "pass", gates: detail };
}

/** Verdict for one use. Unknown uses are refused, never mapped to a neighbour. */
export function useVerdict(record, use, now) {
  if (!USES.includes(use)) return { use, verdict: "blocked", permitted: false, gates: [], reason: "unknown_use" };
  return { use, ...decide(record, USE_GATES[use], now) };
}

/** All five uses, each decided independently. */
export function useVerdicts(record, now) {
  return Object.fromEntries(USES.map((u) => [u, useVerdict(record, u, now)]));
}

/** Test access: its own decision, which grants no commercial use. */
export function testAccessVerdict(record, now) {
  return { scope: "test_access", commercial_release: false, ...decide(record, TEST_ACCESS_GATES, now) };
}

/**
 * Monthly operating cost from a published quote. A quote with no amount, no
 * source or no date is `unknown`; zero is only ever an explicit, dated quote.
 */
export function quotedCost(quote) {
  if (!quote || quote.amount == null || quote.amount === "") return { status: "unknown", amount: null, reason: "no_quote" };
  if (typeof quote.amount !== "string" || !/^\d+(\.\d+)?$/.test(quote.amount)) return { status: "unknown", amount: null, reason: "amount_not_exact" };
  if (!quote.currency) return { status: "unknown", amount: null, reason: "no_currency" };
  if (!quote.quoted_by || Number.isNaN(day(quote.quoted_on))) return { status: "unknown", amount: null, reason: "unsourced" };
  return { status: "quoted", amount: quote.amount, currency: quote.currency, quoted_on: quote.quoted_on };
}

/** Problems in the public record. It may hold statuses only, never terms. */
export function validateEligibilityRecord(rec) {
  const p = [];
  if (rec?.schema !== "gateway-eligibility/1") p.push("schema");
  if (rec?.network !== "ethereum") p.push("network");
  if (rec?.activation !== "none") p.push("activation_not_none");
  const ids = new Set();
  for (const g of rec?.gates ?? []) {
    if (ids.has(g.id)) p.push(`duplicate:${g.id}`);
    ids.add(g.id);
    if (!GATE_STATUSES.includes(g.status)) p.push(`status:${g.id}`);
    const extra = Object.keys(g).filter((k) => !["id", "status", "reviewer", "reviewed_on", "expires_on", "condition"].includes(k));
    if (extra.length) p.push(`private_field:${g.id}:${extra.join(",")}`);
  }
  const needed = new Set([...COMMON_GATES, ...Object.values(RIGHTS_GATE), ...TEST_ACCESS_GATES]);
  for (const id of needed) if (!ids.has(id)) p.push(`missing:${id}`);
  if (rec?.quote && quotedCost(rec.quote).status === "quoted") p.push("quote_published");
  return p;
}
