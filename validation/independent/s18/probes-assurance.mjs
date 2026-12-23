// Adversarial probes for #821 (evidence register), #823 (permitted use) and
// #808 (diligence annex). Session DFS-20261218-S18.
//
// Each probe names the acceptance criterion it tests, the expected result under
// that criterion, and the observed result. A probe either confirms the control
// (holds) or records a defect (fails). Nothing here changes the modules.
import * as ER from "../../../scripts/validation/evidence-register.mjs";
import * as PU from "../../../scripts/validation/permitted-use.mjs";
import * as DA from "../../../worker/lib/risk/diligence-annex.js";

const row = (over = {}) => ({ ...ER.seed({ A03: [823] }).find((r) => r.study_id === "A03"), ...over });
const FULL = { fixture_or_cohort: "fx", version: "1", population: "25 synthetic", uncertainty: "±0", reviewer: "rev_b", result: "r" };

function erProbes() {
  const P = [];
  const p = (id, criterion, expected, observed, holds) => P.push({ id, issue: 821, criterion, expected, observed, holds });

  let r = ER.applyEvent(row(), { kind: "evidence", status: "reproduced", evidence: { reviewer: "rev_b" }, permitted_claim: "Reduces missed liquidations by 40%" });
  p("E01", "Reject a measured claim without fixture or cohort, version, population, uncertainty, reviewer and result.",
    "refused: a quantitative claim with only a reviewer", r.ok ? "accepted" : `refused ${r.errors}`, !r.ok);

  r = ER.applyEvent(row(), { kind: "evidence", status: "reproduced", evidence: { reviewer: "rev_b" }, permitted_claim: "measured: 40% fewer misses" });
  p("E02", "Same criterion, claim text containing the word 'measured'.", "refused", r.ok ? "accepted" : `refused ${r.errors}`, !r.ok);

  r = ER.applyEvent(row(), { kind: "evidence", status: "independently_checked", evidence: { ...FULL, reviewer: row().owner_role }, authors: ["session-x"], claim_kind: "measured", permitted_claim: "x" });
  p("E03", "Test a conflicted reviewer (the row's owner role reviewing its own study).", "contract_silent: the module defines conflict as an author only; whether the owner role is conflicted is an owner decision", r.ok ? "accepted" : `refused ${r.errors}`, null);

  r = ER.applyEvent(row(), { kind: "evidence", status: "independently_checked", evidence: { ...FULL, reviewer: "Session-X " }, authors: ["session-x"], claim_kind: "measured", permitted_claim: "x" });
  p("E04", "Conflicted reviewer differing from an author only by case and whitespace.", "refused as conflicted", r.ok ? "accepted" : `refused ${r.errors}`, !r.ok);

  r = ER.applyEvent(row(), { kind: "evidence", status: "independently_checked", evidence: { ...FULL }, claim_kind: "measured", permitted_claim: "x" });
  p("E05", "Independent check with no author list supplied.", "refused: independence cannot be established without authors", r.ok ? "accepted" : `refused ${r.errors}`, !r.ok);

  const measured = ER.applyEvent(row(), { kind: "evidence", status: "reproduced", evidence: FULL, claim_kind: "measured", permitted_claim: "measured: 40% fewer misses" }).row;
  r = ER.applyEvent(measured, { kind: "source_revision", revision: "rev-2" });
  p("E06", "Reopening after a new source revision removes the measured status and its claim.",
    "status planned, permitted_claim none", `status ${r.row.evidence_status}, permitted_claim ${JSON.stringify(r.row.permitted_claim)}`,
    r.row.evidence_status === "planned" && (r.row.permitted_claim === "none" || r.row.permitted_claim == null));

  r = ER.applyEvent(measured, { kind: "supersede", by: "A03b" });
  p("E07", "A superseded row permits no claim.", "permitted_claim none", `status ${r.row.evidence_status}, permitted_claim ${JSON.stringify(r.row.permitted_claim)}`,
    r.row.permitted_claim === "none" || r.row.permitted_claim == null);

  const sup = r.row;
  r = ER.applyEvent(sup, { kind: "evidence", status: "reproduced", evidence: FULL, claim_kind: "measured", permitted_claim: "measured: again" });
  p("E08", "A superseded (withdrawn) row cannot be revived by a later evidence event.", "refused", r.ok ? `accepted, status ${r.row.evidence_status}` : "refused", !r.ok);

  r = ER.applyEvent(row(), { kind: "issue_closed" });
  p("E09", "No row becomes passed from an issue closure.", "refused not_evidence", r.ok ? "accepted" : r.error, !r.ok && r.error === "not_evidence");

  r = ER.applyEvent(row(), { kind: "evidence", status: "passed", evidence: FULL });
  p("E10", "Statuses are limited to the seven defined.", "refused unknown_status", r.ok ? "accepted" : `refused ${r.errors}`, !r.ok);
  return P;
}

function puProbes() {
  const P = [];
  const p = (id, criterion, expected, observed, holds) => P.push({ id, issue: 823, criterion, expected, observed, holds });
  const base = { use: "information_only", product: "public_rating", jurisdiction: "XX", method_version: "m1", state: "permitted", audience: "public",
    reviewer_role: "counsel (owner to name)", decision_date: "2026-12-01", review_ref: "opaque:1", expires_at: "2026-12-31T00:00:00Z", renewal_trigger: "method change", disallowed_claims: ["guaranteed"] };
  const req = { use: "information_only", product: "public_rating", jurisdiction: "XX", method_version: "m1" };
  const d = (m, q, now) => PU.decide(m, q, { now });

  let o = d([base], req, "2027-01-15T00:00:00Z");
  p("U01", "Expired assessment fixture.", "blocked assessment_expired", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked");

  o = d([base], req, undefined);
  p("U02", "Fail closed when the decision time is missing.", "blocked (time unknown)", `${o.decision} ${o.reason ?? ""}`, o.decision !== "permitted");

  o = d([{ ...base, expires_at: "2026-13-45" }], req, "2027-06-01T00:00:00Z");
  p("U03", "Fail closed when the stored expiry is unparseable.", "blocked (expiry unknown)", `${o.decision} ${o.reason ?? ""}`, o.decision !== "permitted");

  o = d([{ ...base, expires_at: null }], { ...req, distribution: "external" }, "2030-01-01T00:00:00Z");
  p("U04", "Require qualified dated review before external distribution; a permitted use with no expiry.", "contract_silent: blocked or flagged for renewal", `${o.decision} ${o.reason ?? ""}`, null);

  o = d([{ ...base, disallowed_claims: ["Guaranteed"] }], { ...req, claims: ["Guaranteed returns"] }, "2026-12-15T00:00:00Z");
  p("U05", "Disallowed claim matching does not depend on letter case in the matrix.", "blocked disallowed_claim", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked");

  o = d([base], { ...req, kind: "Automated_Credit_Decision" }, "2026-12-15T00:00:00Z");
  p("U06", "Prohibited automated credit decisions are refused whatever the casing of the request kind.", "prohibited", `${o.decision} ${o.reason ?? ""}`, o.decision === "prohibited");

  o = d([base], { ...req, jurisdiction: "YY" }, "2026-12-15T00:00:00Z");
  p("U07", "A new jurisdiction resets its gate.", "blocked gate_reset_unreviewed", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked" && o.reason === "gate_reset_unreviewed");

  o = d([base], { ...req, redistribution: true }, "2026-12-15T00:00:00Z");
  p("U08", "Blocked redistribution use.", "blocked redistribution_not_permitted", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked");

  o = d([base], { ...req, kind: "automated credit decision" }, "2026-12-15T00:00:00Z");
  p("U10", "Prohibited automated credit decisions are refused whatever the separators or invisible characters in the request kind.", "prohibited", `${o.decision} ${o.reason ?? ""}`, o.decision === "prohibited");

  o = d([{ ...base, disallowed_claims: ["guaranteed returns"] }], { ...req, claims: ["Guaranteed\u00a0returns"] }, "2026-12-15T00:00:00Z");
  p("U11", "Disallowed claim matching ignores non-breaking spaces, repeated spaces, invisible characters and full-width letters.", "blocked disallowed_claim", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked");

  o = d([{ ...base, review_ref: null }], { ...req, distribution: ["external"] }, "2026-12-15T00:00:00Z");
  p("U12", "Fail closed when the distribution field is not text.", "blocked", `${o.decision} ${o.reason ?? ""}`, o.decision === "blocked");

  o = d([base, { ...base, state: "prohibited" }], req, "2026-12-15T00:00:00Z");
  p("U13", "Two matrix rows for one gate do not let row order decide.", "blocked (ambiguous gate)", `${o.decision} ${o.reason ?? ""}`, o.decision !== "permitted");

  const s = PU.indicatorSummary(PU.reconcileIndicators(PU.CANDIDATE_INDICATORS, { class: "token", evidence: {} }));
  p("U09", "A count is never a legal determination or quantitative score.", "score null, legal_determination null, 12 unverified",
    `score ${s.score}, legal ${s.legal_determination}, unverified ${s.by_state.unverified.length}`, s.score === null && s.legal_determination === null && s.by_state.unverified.length === 12);
  return P;
}

function daProbes() {
  const P = [];
  const p = (id, criterion, expected, observed, holds) => P.push({ id, issue: 808, criterion, expected, observed, holds });
  const kind = Object.keys(DA.ASSET_KINDS).find((k) => /stable/.test(k)) ?? Object.keys(DA.ASSET_KINDS)[0];
  const attr = DA.ASSET_KINDS[kind].find((a) => a !== "jurisdictional_interpretation");
  const subjects = [{ id: "s_fict", kind }];
  const fact = (over = {}) => ({ subject: "s_fict", attribute: attr, value: "Fictional Wrapper Ltd", source: "synthetic:1", observed_at: "2026-12-01", effective_at: "2026-12-01",
    restriction: "none", reviewer: "reviewer_role_x", verification: "verified", recheck_at: "2027-06-01", ...over });
  const build = (facts, extra = {}) => DA.buildAnnex({ subjects, facts, inventory: [], as_of: "2026-12-10", revision: "a1", ...extra });
  const rowOf = (a) => a.sections[0].rows.find((r) => r.attribute === attr);

  for (const [id, name] of [["D01", "Investor-protected Trust"], ["D02", "Off-balance-sheet vehicle"], ["D03", "Cash-equivalent note"], ["D04", "Enforceable Claim Trust"]]) {
    const r = rowOf(build([fact({ value: name })]));
    p(id, "A wrapper name cannot imply enforceability, accounting treatment, investor protection or legal immunity.",
      `"${name}" withheld without a reviewed legal statement`, `state ${r.state}, value ${JSON.stringify(r.value)}`, r.state === "missing");
  }
  let r = rowOf(build([fact({ value: { name: "Enforceable Claim Trust" } })]));
  p("D05", "Same criterion when the value is a structured object.", "withheld", `state ${r.state}, value ${JSON.stringify(r.value)}`, r.state === "missing");

  r = rowOf(build([fact({ reviewer: null })]));
  p("D06", "Each fact has a reviewer.", "fact without reviewer is not admitted", `state ${r.state}, reviewer ${JSON.stringify(r.reviewer)}`, r.state === "missing");
  r = rowOf(build([fact({ verification: null })]));
  p("D07", "Each fact has a verification state.", "fact without verification is not admitted", `state ${JSON.stringify(r.state)}`, r.state === "missing");
  r = rowOf(build([fact({ recheck_at: null })]));
  p("D08", "Each fact has a recheck date; stale mappings are suppressed.", "fact without recheck date is not admitted", `state ${JSON.stringify(r.state)}`, r.state === "missing" || r.state === "suppressed");
  r = rowOf(build([fact({ recheck_at: "2026-12-10" })], { as_of: "2026-12-10T12:00:00Z" }));
  p("D09", "Stale rule mappings are suppressed (recheck date equal to the as-of day, mixed date formats).", "contract_silent: not suppressed on the recheck day", `state ${r.state}`, null);

  const a1 = build([fact()]);
  const a2 = build([fact({ value: "Fictional Wrapper Ltd (renamed)" })], { revision: "a2", supersedes: "a1" });
  const pdf2 = DA.renderPdfModel(a2);
  p("D10", "Attach corrections as linked versions, in the PDF as well as the package.", "PDF model names the superseded revision a1",
    `PDF keys ${Object.keys(pdf2).join(",")}; supersedes ${JSON.stringify(pdf2.supersedes)}`, pdf2.supersedes === "a1" || JSON.stringify(pdf2).includes('"a1"'));

  const inv = [{ id: "m1", kind: "statistical_model", version: "1", validation_state: "validated", approved_use: "ranking", owner: "owner_role" }];
  const a3 = build([fact()], { inventory: inv });
  const pdf3 = DA.renderPdfModel(a3);
  pdf3.inventory[0][3] = "unvalidated";
  const par = DA.exportParity(pdf3, DA.renderPackage(a3));
  p("D11", "Preview and export the same permitted annex (inventory cell differs between PDF and package).", "parity reports a difference",
    `equal ${par.equal}, diffs ${JSON.stringify(par.diffs)}`, !par.equal);

  const pr = DA.present(a1, { chain: [a1, a2], as_current: true });
  p("D12", "Reject a historical annex presented as current.", "refused", pr.ok ? "accepted" : pr.reason, !pr.ok);

  const ext = DA.externalUse({ scope_review: "passed", source_rights: "passed", intended_use_review: "passed" });
  p("D13", "Annex disabled for external use until independent sign-off.", "enabled false, missing independent_signoff", `enabled ${ext.enabled}, missing ${ext.missing}`, !ext.enabled);
  return P;
}

export function runProbes() {
  return [...erProbes(), ...puProbes(), ...daProbes()];
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  for (const x of runProbes()) console.log(`${x.id} #${x.issue} ${x.holds === null ? "OWNER" : x.holds ? "holds" : "DEFECT"}  ${x.observed}`);
}
