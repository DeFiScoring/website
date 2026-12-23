// Assurance X3 (#823): control indicators and permitted-use policy fixtures.
import { CANDIDATE_INDICATORS, reconcileIndicators, indicatorSummary, decide, redactedMatrix, gateKey } from "../scripts/validation/permitted-use.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail ?? null).slice(0, 300)));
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
// Regression cases for S18-F09/F10 (#986). The matrix and all reviewers are synthetic.
{
  const base = matrix[0];
  const req = { use: base.use, product: base.product, jurisdiction: base.jurisdiction, method_version: base.method_version };
  const run = (over = {}, request = {}, clock = { now }) => decide([{ ...base, ...over }], { ...req, ...request }, clock);
  check("missing decision clock fails closed", run({}, {}, {}).reason === "assessment_time_invalid");
  check("missing clock object fails closed", decide([base], req).reason === "assessment_time_invalid");
  check("invalid decision timestamp fails closed", run({}, {}, { now: "invalid" }).reason === "assessment_time_invalid");
  check("impossible calendar day fails closed", run({}, {}, { now: "2026-02-30T00:00:00Z" }).reason === "assessment_time_invalid");
  check("timezone-less clock fails closed", run({}, {}, { now: "2026-12-15T00:00:00" }).reason === "assessment_time_invalid");
  check("unparseable expiry fails closed", run({ expires_at: "2026-13-45" }).reason === "assessment_expiry_invalid");
  check("impossible expiry date fails closed", run({ expires_at: "2027-02-30" }).reason === "assessment_expiry_invalid");
  check("missing expiry fails closed", run({ expires_at: null }).reason === "assessment_expiry_invalid");
  check("expiry boundary is inclusive", run({ expires_at: now }).reason === "assessment_expired");
  check("one millisecond before expiry remains eligible", run({ expires_at: "2026-12-15T00:00:00.001Z" }).decision === "permitted");
  check("explicit offset represents the same expiry instant", run({ expires_at: "2026-12-15T03:00:00+03:00" }).reason === "assessment_expired");
  check("case and whitespace cannot bypass credit prohibition", run({}, { kind: " Automated_Credit_Decision " }).decision === "prohibited");
  check("case and whitespace cannot turn personal advice into permission", run({}, { kind: " PERSONAL_ADVICE " }).decision === "unanswered");
  check("claims match either letter case", run({ disallowed_claims: [" Guaranteed "] }, { claims: ["GUARANTEED returns"] }).reason === "disallowed_claim");
  check("malformed claims are blocked", run({}, { claims: [null] }).reason === "claim_policy_invalid");
  check("missing disallowed-claims policy is blocked", run({ disallowed_claims: null }).reason === "claim_policy_invalid");
  check("external distribution cannot use an invalid review date", run({ decision_date: "not a date" }, { distribution: "external" }).reason === "external_distribution_requires_qualified_dated_review");
  check("a future review date cannot authorize external distribution", run({ decision_date: "2026-12-16" }, { distribution: "external" }).reason === "external_distribution_requires_qualified_dated_review");
  check("external distribution spelling cannot bypass missing review", run({ review_ref: null }, { distribution: " External " }).reason === "external_distribution_requires_qualified_dated_review");
  check("dated synthetic review with an unexpired assessment remains eligible", run({}, { distribution: "external" }).decision === "permitted");
  check("redistribution requires explicit boolean permission", run({ redistribution_permitted: "false" }, { redistribution: true }).reason === "redistribution_not_permitted");
  // Residual spellings found when S18 re-verified the fix (#823).
  for (const kind of ["automated credit decision", "Automated-Credit-Decision", "automated\u200b_credit_decision", "ａｕｔｏｍａｔｅｄ_credit_decision"]) {
    check(`credit prohibition holds for kind ${JSON.stringify(kind)}`, run({}, { kind }).decision === "prohibited");
  }
  check("personal advice spelled with spaces stays unanswered", run({}, { kind: "Personal advice" }).decision === "unanswered");
  check("a non-string request kind is blocked", run({}, { kind: ["automated_credit_decision"] }).reason === "request_kind_invalid");
  for (const claim of ["Guaranteed\u00a0returns", "Guaranteed  returns", "Guaran\u200bteed returns", "ＧＵＡＲＡＮＴＥＥＤ returns"]) {
    check(`disallowed claim matches ${JSON.stringify(claim)}`, run({ disallowed_claims: ["guaranteed returns"] }, { claims: [claim] }).reason === "disallowed_claim");
  }
  check("a non-string distribution is blocked", run({ review_ref: null }, { distribution: ["external"] }).reason === "distribution_invalid");
  check("two matrix rows for one gate are blocked, whatever their order", decide([base, { ...base, state: "prohibited" }], req, { now }).reason === "gate_ambiguous" && decide([{ ...base, state: "prohibited" }, base], req, { now }).reason === "gate_ambiguous");
  check("an absent kind and distribution still permit a reviewed use", run({}, { kind: null, distribution: null }).decision === "permitted");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
