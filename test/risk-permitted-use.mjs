// Assurance X3 (#823): control indicators and permitted-use policy fixtures.
import { CANDIDATE_INDICATORS, reconcileIndicators, indicatorSummary, decide, redactedMatrix, gateKey } from "../scripts/validation/permitted-use.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 300)));
}
const now = "2026-12-15T00:00:00Z";
{
  check("twelve candidate indicators, each sourced", CANDIDATE_INDICATORS.length === 12 && CANDIDATE_INDICATORS.every((i) => i.source && i.primary));
  const r = reconcileIndicators(CANDIDATE_INDICATORS, { class: "stablecoin", evidence: { upgrade: { primary_checked: "2026-12-10" }, pause: { primary_checked: "2026-12-10" } } });
  check("each indicator is reconciled individually as supported / inapplicable / unverified", r.length === 12 && r.every((x) => ["supported", "inapplicable", "unverified"].includes(x.state)));
  check("only primary-checked indicators are supported", r.filter((x) => x.state === "supported").map((x) => x.id).join() === "upgrade,pause");
  check("an off-chain indicator without a primary check stays unverified", r.find((x) => x.id === "custody").state === "unverified");
  const nft = reconcileIndicators(CANDIDATE_INDICATORS, { class: "nft" });
  check("an inapplicable indicator is marked as such for the class", nft.find((x) => x.id === "oracle_configuration").state === "inapplicable");
  const s = indicatorSummary(r);
  check("a count is never a score or a legal determination", s.score === null && s.legal_determination === null);
}
const matrix = [
  { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m1", state: "permitted", audience: "public", reviewer_role: "qualified reviewer", decision_date: "2026-12-01", review_ref: "rev_opaque_1", expires_at: "2027-06-01T00:00:00Z", renewal_trigger: "method change or 6 months", disallowed_claims: ["compliant", "approved", "certified", "credit score"], redistribution_permitted: false },
  { use: "institutional_reporting", product: "pro_reports", jurisdiction: "XA", method_version: "m1", state: "permitted", audience: "professional", reviewer_role: "qualified reviewer", decision_date: "2026-01-01", review_ref: "rev_opaque_2", expires_at: "2026-12-01T00:00:00Z", renewal_trigger: "annual", disallowed_claims: ["guarantee"] },
  { use: "third_party_distribution", product: "data_feed", jurisdiction: "XA", method_version: "m1", state: "blocked", disallowed_claims: [] },
];
{
  const ok = decide(matrix, { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m1" }, { now });
  check("information-only research is permitted with disclaimers", ok.decision === "permitted" && ok.disclaimers.includes("information only"));
  check("an automated credit decision is prohibited", decide(matrix, { kind: "automated_credit_decision" }, { now }).decision === "prohibited");
  const adv = decide(matrix, { kind: "personal_advice" }, { now });
  check("a personal advice request goes unanswered with a plain explanation", adv.decision === "unanswered" && /cannot give personal advice/.test(adv.response));
  check("an expired assessment blocks and names its renewal trigger", decide(matrix, { use: "institutional_reporting", product: "pro_reports", jurisdiction: "XA", method_version: "m1" }, { now }).reason === "assessment_expired");
  check("a blocked redistribution use is blocked", decide(matrix, { use: "third_party_distribution", product: "data_feed", jurisdiction: "XA", method_version: "m1" }, { now }).decision === "blocked");
  check("redistributing a permitted research output is blocked without redistribution rights", decide(matrix, { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m1", redistribution: true }, { now }).reason === "redistribution_not_permitted");
  check("a new jurisdiction resets the gate", decide(matrix, { use: "information_only_research", product: "public_ratings", jurisdiction: "XB", method_version: "m1" }, { now }).reason === "gate_reset_unreviewed");
  check("a new method version resets the gate", decide(matrix, { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m2" }, { now }).reason === "gate_reset_unreviewed");
  check("a new product use resets the gate", decide(matrix, { use: "advisory_use", product: "public_ratings", jurisdiction: "XA", method_version: "m1" }, { now }).decision === "blocked");
  const noReview = [{ ...matrix[0], review_ref: null }];
  check("external distribution requires a qualified dated review", decide(noReview, { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m1", distribution: "external" }, { now }).reason === "external_distribution_requires_qualified_dated_review");
  check("a disallowed claim is blocked", decide(matrix, { use: "information_only_research", product: "public_ratings", jurisdiction: "XA", method_version: "m1", claims: ["This protocol is compliant"] }, { now }).reason === "disallowed_claim");
  const red = redactedMatrix([{ use: "public_ratings", product: "site", jurisdiction: "undecided", state: "unresolved" }, matrix[0]]);
  check("redacted approval matrix: unresolved by default, review references opaque", red.rows[0].state === "unresolved" && red.rows[0].reviewer_role === "unresolved" && red.rows[1].review_ref === "opaque");
  check("gate keys include use, product, jurisdiction and method", gateKey(matrix[0]) === "information_only_research|public_ratings|XA|m1");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
