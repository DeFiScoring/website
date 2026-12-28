// Correction classification, sealed review and notices (#750, evidence G7). Offline, synthetic.
// Reference decisions (test/fixtures/corrections/reference.json) are stored apart from
// reviewer responses (test/fixtures/corrections/responses.json).
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/correction-cases.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as C from "../worker/lib/correction-cases.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/corrections", f), "utf8"));
const reference = read("reference.json"), responses = read("responses.json");
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const T = (hm) => `2026-12-01T${hm}:00Z`;

// ── the worked example ──
const COLL = "125000", LT = "0.8";
const statements = [
  { id: "stm_hf_1000", effective_at: T("10:00"), inputs: ["inp_debt", "inp_collateral"], value: C.healthFactor({ collateral: COLL, threshold: LT, debt: "80000" }) },
  { id: "stm_ltv_1000", effective_at: T("10:00"), inputs: ["inp_collateral"], value: { status: "observed", value: "125000" } },
  { id: "stm_hf_0900", effective_at: T("09:00"), inputs: ["inp_debt", "inp_collateral"], value: C.healthFactor({ collateral: COLL, threshold: LT, debt: "80000" }) },
];
const recompute = (c) => C.healthFactor({ collateral: COLL, threshold: LT, debt: c.value });

check("HF with debt 80,000: 125,000 × 0.8 / 80,000 = 1.2500", statements[0].value.value === "1.25" && C.healthFactor({ collateral: COLL, threshold: LT, debt: "80000" }).value === "1.25");
{
  const out = C.supersede(statements, { class: "evidence_correction", input: "inp_debt", effective_at: T("10:00"), value: "88000", discovered_at: T("11:00") }, recompute);
  check("corrected 10:00 debt of 88,000: HF 1.2500 → 1.1364", out.replaced.length === 1 && out.replaced[0].id === "stm_hf_1000" && out.replaced[0].after.value === "1.1364", out);
  check("the 11:00 correction supersedes only affected calculations (09:00 HF and the collateral statement unaffected)",
    JSON.stringify(out.unaffected) === '["stm_hf_0900","stm_ltv_1000"]');
  check("a correction never reports a new borrow (nothing added)", out.added.length === 0);
  const nb = C.supersede(statements, { class: "new_observation", input: "inp_debt", effective_at: T("10:30"), value: "88000", evidence: "synthetic:borrow-tx-receipt" }, recompute);
  check("a separately evidenced new borrow adds a statement and preserves the earlier publication",
    nb.replaced.length === 0 && nb.added.length === 1 && nb.added[0].value === "1.1364" && nb.unaffected.includes("stm_hf_1000"));
  let threw = false; try { C.supersede(statements, { class: "new_observation", input: "inp_debt", effective_at: T("10:30"), value: "88000" }, recompute); } catch { threw = true; }
  check("a new borrow without its own evidence is refused", threw);
}

// ── acceptance 2 ──
check("a missing debt value withholds HF (never 0 or infinity)", C.healthFactor({ collateral: COLL, threshold: LT, debt: null }).status === "withheld" && C.healthFactor({ collateral: COLL, threshold: LT, debt: null }).value === null);
{
  const r = C.supersede(statements, { class: "distribution_restriction", channels: ["api", "report_copy"] }, recompute);
  check("a distribution restriction limits channels without altering risk", r.replaced.length === 0 && r.unaffected.length === 3 && JSON.stringify(r.restricted.channels) === '["api","report_copy"]');
  const base = { id: "base_hf_v1" };
  check("a sponsor request cannot modify the common baseline", C.sponsorRequest(base, { target: "baseline", client_id: "cli_1" }).reason === "sponsor_cannot_modify_baseline");
  const v = C.sponsorRequest(base, { target: "variant", client_id: "cli_1", assumptions: { threshold: "0.75" }, approval: { by: "fixture-approver", at: T("12:00") } });
  check("a permitted client variant gets distinct assumptions, approval and identity",
    v.ok && v.variant.id !== base.id && v.variant.of === base.id && v.variant.assumptions.threshold === "0.75" && v.variant.common_baseline === false && v.baseline_unchanged);
  check("a variant without approval is refused", C.sponsorRequest(base, { target: "variant", client_id: "cli_1", assumptions: { a: 1 } }).reason === "variant_requires_approval");
  const cls = C.classify("evidence_correction", ["distribution_restriction", "editorial_revision"]);
  check("primary and secondary actions coexist", cls.primary === "evidence_correction" && cls.secondary.length === 2 && cls.changes_value);
  check("a restriction-only classification does not change risk", C.classify("distribution_restriction").changes_value === false);
  check("all eight classes are supported", C.CLASSES.length === 8);
}

// ── acceptance 3: sealed review ──
{
  const panel = () => new C.ReviewPanel({ case_id: "case_1", evidence_digest: "sha256:e1", artifact_digest: "sha256:a1", reviewers: ["rv_a", "rv_b", "rv_c"], conflicts: ["rv_c"] });
  const p = panel();
  check("a conflicted reviewer recuses", p.recused[0] === "rv_c" && p.submit("rv_c", { judgment: "evidence_correction" }).reason === "recused_conflict");
  p.submit("rv_a", { judgment: "evidence_correction", decision: "replace" });
  const v1 = p.visible();
  check("before both are in, only commitments are visible (sealed)", v1.revealed === null && v1.commitments.length === 1 && !JSON.stringify(v1).includes("replace"));
  check("a missing review remains pending", p.compare().state === "pending" && p.compare().missing.includes("rv_b"));
  p.submit("rv_b", { judgment: "evidence_correction", decision: "replace" });
  check("two agreeing sealed assessments are approved", p.compare().state === "approved");
  check("a sealed assessment cannot be changed", p.submit("rv_b", { judgment: "withdrawal" }).reason === "already_sealed");
  p.changeDigests({ evidence_digest: "sha256:e2" });
  check("changed evidence invalidates the prior approval", p.compare().state === "invalidated");
  const q = panel();
  q.submit("rv_a", { judgment: "evidence_correction", decision: "replace" });
  q.submit("rv_b", { judgment: "new_observation", decision: "add" });
  check("substantive disagreement withholds the result", q.compare().state === "withheld");
  check("a panel reviewer cannot adjudicate their own disagreement", q.adjudicate({ by: "rv_a", judgment: "evidence_correction" }).reason === "adjudicator_must_be_independent");
  q.adjudicate({ by: "adj_1", judgment: "evidence_correction", decision: "replace" });
  check("an independent adjudication resolves it", q.compare().state === "adjudicated" && q.compare().by === "adj_1");
  q.changeDigests({ artifact_digest: "sha256:a9" });
  check("a changed artifact digest invalidates the adjudication too", q.compare().state === "invalidated");

  const of = (reviewers, answers) => { const x = new C.ReviewPanel({ case_id: "case_1", evidence_digest: "sha256:e1", artifact_digest: "sha256:a1", reviewers }); for (const [r, judgment, decision] of answers) x.submit(r, { judgment, decision }); return x; };
  const three = ["rv_a", "rv_b", "rv_d"], two = [["rv_a", "evidence_correction"], ["rv_b", "evidence_correction"]];
  const early = of(three, two);
  check("with three reviewers, two answers are not enough and reveal nothing", early.compare().state === "pending" && early.compare().missing.join() === "rv_d" && early.visible().revealed === null && early.adjudicate({ by: "adj_1", judgment: "evidence_correction" }).reason === "judgments_not_sealed", early.compare());
  check("the third reviewer's dissent withholds, and all three are listed", ((x) => x.state === "withheld" && x.assessments.length === 3)(of(three, [...two, ["rv_d", "withdrawal"]]).compare()));
  check("three who agree approve", of(three, [...two, ["rv_d", "evidence_correction"]]).compare().state === "approved");
  check("one reviewer named twice is one reviewer", ((x) => x.state === "pending" && x.reason === "second_reviewer_needed")(of(["rv_a", "rv_a"], [["rv_a", "withdrawal"]]).compare()));
  for (const j of ["no_judgment", "insufficient_evidence"]) {
    const x = of(["rv_a", "rv_b"], [["rv_a", j], ["rv_b", j]]);
    const before = x.compare(), empty = x.adjudicate({ by: "adj_1", judgment: j }), ruled = x.adjudicate({ by: "adj_1", judgment: "unresolved_dispute" });
    check(`two times ${j} approves nothing, says which it was, and can be adjudicated to a class only`, before.state === "withheld" && before.reason === j && empty.reason === "unknown_judgment" && ruled.ok && x.compare().state === "adjudicated", before);
  }
  const s1 = of(["rv_a", "rv_b"], [["rv_a", "withdrawal", "withdraw"]]), s2 = of(["rv_a", "rv_b"], [["rv_a", "withdrawal", "withdraw"]]);
  const c1 = s1.visible().commitments[0].commitment;
  s1.submit("rv_b", { judgment: "withdrawal", decision: "withdraw" });
  const opened = s1.compare().assessments[0], again = of(["rv_a", "rv_b"], []);
  check("a commitment cannot be found by trying every judgment, and can be checked once revealed", c1 !== s2.visible().commitments[0].commitment && /^[0-9a-f]{32}$/.test(opened.nonce) && again.submit("rv_a", { judgment: "withdrawal", decision: "withdraw" }, { nonce: opened.nonce }).commitment === c1);
}

// ── acceptance 4: the six-case reviewer study ──
{
  check("the exercise has six cases: corrected debt, new borrow, method revision, missing debt, sponsor request, restricted distribution",
    Object.keys(reference.cases).length === 6 && JSON.stringify(Object.values(reference.cases).map((c) => c.topic).sort()) ===
    JSON.stringify(["corrected_debt", "method_revision", "missing_debt", "new_borrow", "restricted_distribution", "sponsor_request"]));
  check("reference decisions are stored apart from reviewer responses", !responses.responses.some((r) => "reference" in r) && !("responses" in reference));
  const ref = Object.fromEntries(Object.entries({ ...reference.cases, ...reference.held_out }).map(([k, v]) => [k, { judgment: v.judgment, material: v.material }]));
  const s = C.reviewerStudy(ref, responses.responses);
  // Hand count from responses.json: see the per-case notes there.
  check("confusion counts by class", s.confusion["evidence_correction→evidence_correction"] === 3 && s.confusion["new_observation→evidence_correction"] === 1, s.confusion);
  check("material disagreements: 2 (new borrow read as a correction; method revision read as a calculation defect)", s.material_disagreements === 2, s);
  check("reversals on repeated cases are reported (rv_b on case_missing_debt)", s.reversals.length === 1 && s.reversals[0].case_id === "case_missing_debt", s.reversals);
  check("no judgment is counted apart from insufficient evidence", s.no_judgment === 1 && s.insufficient_evidence === 2, s);
  check("review effort is the sum of completed minutes (70 + 58 + 7 + 17 = 152)", s.review_minutes === 152, s.review_minutes);
  check("incomplete research stays pending (1)", s.pending === 1);
  check("no shared error in the exercise (where both answered, they agree with the reference or with no one)", s.shared_errors.length === 0, s.shared_errors);
  const both = [{ reviewer: "x", case_id: "case_new_borrow", judgment: "evidence_correction", complete: true }, { reviewer: "y", case_id: "case_new_borrow", judgment: "evidence_correction", complete: true }];
  check("two reviewers agreeing against the evidence is a shared error, not an approval", C.reviewerStudy(ref, both).shared_errors[0]?.reference === "new_observation");
  check("held-out cases after the rubric revision are reported separately", s.by_set.held_out && s.by_set.held_out.n === 2 && s.by_set.calibration.n > 0, s.by_set);
}

// ── acceptance 5: case file and notices ──
{
  const cf = new C.CaseFile({ case_id: "case_1", statement_id: "stm_hf_1000", observed_at: T("10:00"), discovered_at: T("11:00"), source: "synthetic:lender-statement",
    method: "hf/1", artifact_digest: "sha256:a1", descendants: ["stm_alert_1000", "stm_report_1000"], interim_action: "flag", final_authority: "steward_board" });
  cf.append("classified", C.classify("evidence_correction"), T("11:05"));
  check("the case record links statement, times, source, method, digest, descendants, interim action and authority",
    cf.opened.descendants.length === 2 && cf.opened.interim_action === "flag" && cf.verify().ok);
  const tampered = new C.CaseFile({ ...cf.opened, discovered_at: T("11:00") });
  tampered.events[0] = { ...tampered.events[0], body: { ...tampered.events[0].body, source: "edited" } };
  check("the case record is append-only: editing an event breaks the chain", !tampered.verify().ok);
  let bad = false; try { new C.CaseFile({ ...cf.opened, discovered_at: T("09:00") }); } catch { bad = true; }
  check("discovery before observation is refused", bad);
  const outcome = C.supersede(statements, { class: "evidence_correction", input: "inp_debt", effective_at: T("10:00"), value: "88000" }, recompute);
  check("only the final authority can issue the status", C.buildNotice({ caseFile: cf, authority: "rv_a", version: "v2", effective_at: T("11:00"), outcome }).reason === "not_authorised");
  const n = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", effective_at: T("11:00"), outcome, deliveries: [
    { channel: "alert", recipient: "sub_1", state: "delivered" }, { channel: "alert", recipient: "sub_2", state: "failed" },
    { channel: "api", recipient: "key_1", state: "pending" }, { channel: "report_copy", recipient: "sub_1", state: "read_confirmed" },
    { channel: "tool", recipient: "sess_1", state: "delivered" },
  ] });
  check("the notice is version-specific and names changed and unaffected statements and the effective time",
    n.ok && n.notice.version === "v2" && n.notice.changed[0].id === "stm_hf_1000" && n.notice.changed[0].after.value === "1.1364" && n.notice.unaffected.length === 2 && n.notice.effective_at === T("11:00"));
  check("alerts, report copies, API and tool deliveries are reconciled per channel",
    n.deliveries.by_channel.alert.delivered === 1 && n.deliveries.by_channel.alert.failed === 1 && n.deliveries.by_channel.api.pending === 1 && n.deliveries.by_channel.tool.delivered === 1);
  check("delivered is not confirmed reading (2 delivered, 1 confirmed)", n.deliveries.tally.delivered === 2 && n.deliveries.confirmed_reading === 1);
  check("the notice never claims to retract offline downloads", /cannot be retracted/.test(n.notice.offline_copies) && !/retracted from/.test(JSON.stringify(n)));
  const w = C.supersede(statements, { class: "withdrawal", input: "inp_debt" }, recompute);
  check("a withdrawal withholds every statement that read the input", w.replaced.length === 2 && w.replaced.every((r) => r.after.status === "withdrawn"));
}

// ── the proposed table keeps the case file append-only ──
{
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(root, "test/fixtures/corrections/proposed-correction-cases.sql"), "utf8"));
  const cf = new C.CaseFile({ case_id: "case_sql", statement_id: "stm_hf_1000", observed_at: T("10:00"), discovered_at: T("11:00"), source: "s", method: "hf/1", artifact_digest: "sha256:a1", final_authority: "steward_board" });
  cf.append("classified", C.classify("evidence_correction"), T("11:05"));
  const ins = db.prepare("INSERT INTO correction_case_events VALUES (?,?,?,?,?,?,?)");
  for (const e of cf.events) ins.run("case_sql", e.seq, e.type, e.at, JSON.stringify(e.body), e.prev, e.hash);
  let upd = false, del = false, dup = false;
  try { db.exec("UPDATE correction_case_events SET body_json = '{}'"); } catch { upd = true; }
  try { db.exec("DELETE FROM correction_case_events"); } catch { del = true; }
  try { ins.run("case_sql", 1, "opened", T("11:00"), "{}", null, "x"); } catch { dup = true; }
  check("the proposed case table stores the chain and refuses update, delete and a reused sequence number", upd && del && dup &&
    db.prepare("SELECT COUNT(*) n FROM correction_case_events").get().n === 2);
}

console.log(`\n${pass}/${pass + fail} correction-cases checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "correction-cases", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
