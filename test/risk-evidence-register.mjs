// Assurance X1 (#821): evidence register. Sanitized study map; synthetic evidence events.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRegister, seed, resolveMap, expandStudies, confirmMapping, validateRow, applyEvent, gaps, STATUSES } from "../scripts/validation/evidence-register.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}
const map = JSON.parse(fs.readFileSync(path.join(root, "validation/evidence-register/study-map.json"), "utf8"));
const reg = buildRegister(map);
const onDisk = JSON.parse(fs.readFileSync(path.join(root, "validation/evidence-register/register.json"), "utf8"));
check("register.json matches the generator (run node scripts/validation/evidence-register.mjs)", onDisk.rows_hash === reg.rows_hash);
const count = (re) => reg.rows.filter((r) => re.test(r.study_id)).length;
check("seeds R01–28, A00–17, DS-01–92, the experiments (EXP, MET) and the cited operational tests",
  count(/^R/) === 28 && count(/^A\d/) === 18 && count(/^DS-/) === 92 && count(/^EXP/) === 24 && count(/^MET/) === 14 && count(/-EX-/) === 17 && reg.rows.length === 193, reg.rows.length);
check("every study id appears once", new Set(reg.rows.map((r) => r.study_id)).size === reg.rows.length);
check("every study maps to an implementation, a documented overlap or a reasoned deferral",
  reg.rows.every((r) => (r.mapping === "implementation" && r.implementation.length === 1) || (r.mapping === "documented_overlap" && r.implementation.length > 1) || (r.mapping === "plan_group" && r.implementation.length > 0) || (r.mapping === "deferred_no_mapping" && r.unresolved_decision)));
check("restricted material is referenced opaquely", reg.rows.every((r) => r.question_ref === `opaque:${r.study_id}`));
check("no seeded row is beyond simulated", reg.rows.every((r) => ["planned", "simulated"].includes(r.evidence_status)));
check("seeding ignores issue state: the map has no state field and seed takes none", !JSON.stringify(map).includes("closed") && seed({ "R01": { issues: [999], primary: 999, basis: "own_citation" } })[0].evidence_status === "planned");
check("all seven statuses are distinguished", STATUSES.join() === "planned,simulated,reproduced,independently_checked,blocked,withdrawn,externally_permitted");
const row = reg.rows.find((r) => r.study_id === "DS-39");
{
  check("an issue closure does not pass a row", applyEvent(row, { kind: "issue_closed", issue: 760 }).error === "not_evidence");
  check("a document date does not pass a row", applyEvent(row, { kind: "document_dated", date: "2026-12-01" }).error === "not_evidence");
  const bad = applyEvent(row, { kind: "evidence", status: "reproduced", claim_kind: "measured", permitted_claim: "measured threshold accuracy", evidence: { reviewer: "rev_test_1", result: "ok" } });
  check("a measured claim without fixture/cohort, version, population and uncertainty is rejected", !bad.ok && bad.errors.some((e) => e.startsWith("measured_claim_missing")), bad.errors);
  const good = applyEvent(row, { kind: "evidence", status: "reproduced", claim_kind: "measured", permitted_claim: "measured on synthetic cohort only",
    evidence: { fixture_or_cohort: "cohort_test_1", version: "v1", population: "synthetic wallets n=200", uncertainty: "±0.02 (event-group bootstrap)", reviewer: "rev_test_1", result: "threshold exact" }, authors: ["dev_test_1"] });
  check("a complete measured claim is accepted as reproduced", good.ok && good.row.evidence_status === "reproduced");
  const conflicted = applyEvent(good.row, { kind: "evidence", status: "independently_checked", evidence: { reviewer: "dev_test_1" }, authors: ["dev_test_1"] });
  check("a conflicted reviewer (an author) cannot independently check", !conflicted.ok && conflicted.errors.includes("conflicted_reviewer"));
  const indep = applyEvent(good.row, { kind: "evidence", status: "independently_checked", evidence: { reviewer: "rev_test_2", conflicted: false }, authors: ["dev_test_1"] });
  check("an unconflicted reviewer can", indep.ok);
  const reopened = applyEvent(indep.row, { kind: "source_revision", revision: "src_rev_2" });
  check("a new source revision reopens the row (back to planned, with the prior status kept)", reopened.row.evidence_status === "planned" && reopened.row.reopened.from === "independently_checked");
  check("the same revision again changes nothing", applyEvent(reopened.row, { kind: "source_revision", revision: "src_rev_2" }).row === reopened.row);
  const sup = applyEvent(good.row, { kind: "supersede", by: "DS-39b" });
  check("a superseded measure is withdrawn and points to its replacement", sup.row.evidence_status === "withdrawn" && sup.row.superseded_by === "DS-39b");
  check("externally permitted needs a permission reference", validateRow({ ...good.row, evidence_status: "externally_permitted" }).includes("permission_ref_required"));
}
{
  // S18-F06, F07, F08 regression checks (independent verification record 2026-12-18).
  const r = reg.rows.find((x) => x.study_id === "DS-39");
  const FULL = { fixture_or_cohort: "cohort_test_1", version: "v1", population: "synthetic n=200", uncertainty: "±0.02", reviewer: "rev_test_1", result: "ok" };
  const q = applyEvent(r, { kind: "evidence", status: "reproduced", evidence: { reviewer: "rev_test_1" }, permitted_claim: "Reduces missed liquidations by 40%" });
  check("S18-F06 a quantitative claim without the word 'measured' still needs the full evidence set", !q.ok && q.errors.some((e) => e.startsWith("measured_claim_missing")), q);
  const q2 = applyEvent(r, { kind: "evidence", status: "simulated", evidence: { reviewer: "rev_test_1" }, permitted_claim: "40% fewer misses; no measured claim" });
  check("S18-F06 a number in the claim makes it measured even beside 'no measured'", !q2.ok, q2);
  const good = applyEvent(r, { kind: "evidence", status: "reproduced", claim_kind: "measured", permitted_claim: "measured: 40% fewer misses", evidence: FULL, authors: ["dev_test_1"] }).row;
  const ci = applyEvent(good, { kind: "evidence", status: "independently_checked", evidence: { reviewer: "Dev_Test_1 " }, authors: ["dev_test_1"] });
  check("S18-F07 a reviewer who is an author up to case and spaces is conflicted", !ci.ok && ci.errors.includes("conflicted_reviewer"), ci);
  const na = applyEvent(good, { kind: "evidence", status: "independently_checked", evidence: { reviewer: "rev_test_2" } });
  check("S18-F07 an independent check without an author list is refused", !na.ok && na.errors.includes("authors_required_for_independent_check"), na);
  const ro = applyEvent(good, { kind: "source_revision", revision: "src_rev_9" }).row;
  check("S18-F08 reopening removes the claim and keeps it in the record", ro.evidence_status === "planned" && ro.permitted_claim === "none" && !("claim_kind" in ro) && ro.reopened?.claim === "measured: 40% fewer misses", ro);
  const sp = applyEvent(good, { kind: "supersede", by: "DS-39b" }).row;
  check("S18-F08 a superseded row permits no claim and keeps the withdrawn one", sp.permitted_claim === "none" && sp.withdrawn_claim === "measured: 40% fewer misses", sp);
  const rv = applyEvent(sp, { kind: "evidence", status: "reproduced", claim_kind: "measured", permitted_claim: "measured: again", evidence: FULL, authors: ["dev_test_1"] });
  check("S18-F08 a superseded row cannot be revived by new evidence", !rv.ok && rv.error === "row_superseded", rv);
}
{
  // The lead issue of each study, against a list written from #715's table and the citing issues, not from the generator.
  const LEAD = { R01: 748, R02: 749, R03: 746, R04: 747, R05: 744, R08: 772, R09: 773, R10: 803, R11: 822, R13: 763, R14: 769, R15: 765, R16: 764, R17: 828, R18: 804,
    R19: 770, R20: 812, R21: 823, R22: 824, R23: 825, R24: 794, R25: 796, R26: 771, R27: 808, R28: 772, A00: 821, A08: 801, "DS-18": 825, "DS-40": 760, "DS-57": 761, "DS-67": 765,
    "DS-70": 771, "DS-72": 766, "DS-82": 767, "DS-83": 768, "DS-90": 767, EXP01: 802, EXP03: 801, EXP12: 803, EXP13: 830, EXP16: 805, EXP20: 831, MET11: 802, MET12: 831, "OPS-EX-05": 753, "OPS-EX-07": 759, "CAP-EX-08": 758, "DATA-EX-04": 756 };
  const by = new Map(reg.rows.map((r) => [r.study_id, r]));
  const wrong = Object.entries(LEAD).filter(([id, n]) => by.get(id).primary_issue !== n || !by.get(id).implementation.includes(n));
  check("the lead issue of 48 studies matches the plan and the citing issues", wrong.length === 0 && Object.keys(LEAD).length === 48, wrong);
  const none = reg.rows.filter((r) => r.primary_issue === null);
  const expectNone = ["R06", "R07", "R12", ...expandStudies("DS-01-17"), "DS-19", "DS-20", ...expandStudies("DS-21-36"), ...expandStudies("DS-41-52"), "DS-89", "OPS-EX-06"];
  check("where the citations do not settle it, there is no lead and the row says who decides",
    none.map((r) => r.study_id).sort().join() === [...expectNone].sort().join() && none.every((r) => /person/.test(r.unresolved_decision)), none.map((r) => r.study_id));
  check("an issue title such as 'Risk R11' is not a study number: the seven mistaken links are gone",
    map.withdrawn.length === 7 && map.withdrawn.every((w) => !by.get(w.study).implementation.includes(w.issue)));
  check("no person has confirmed a mapping yet, and no row says otherwise", map.confirmations.length === 0 && reg.rows.every((r) => r.mapping_confirmation === null));

  const base = { version: "test", citations: [], plan: [], confirmations: [] };
  const lead = (citations, plan = []) => { const r = resolveMap({ ...base, citations, plan }).R01; return [r.primary, r.basis]; };
  const own = (...issues) => ({ studies: "R01", issues, kind: "own" }), shared = (...issues) => ({ studies: "R01", issues, kind: "shared" });
  check("two own citations leave no lead", lead([own(1, 2)])[0] === null);
  check("the plan decides between two own citations", lead([own(1, 2)], [{ studies: "R01-R04", issues: [2, 9] }]).join() === "2,own_citation_in_plan");
  check("an own citation outranks the plan's row", lead([own(1), shared(2)], [{ studies: "R01", issues: [2], topic: "t" }]).join() === "1,own_citation");
  check("a shared citation alone never makes a lead", lead([shared(1)])[0] === null);
  check("a plan group of several issues never makes a lead", lead([], [{ studies: "R01-R04", issues: [1, 2] }])[0] === null);
  check("issue order in the map changes nothing", JSON.stringify(resolveMap({ ...base, citations: [own(3, 1), shared(2)] })) === JSON.stringify(resolveMap({ ...base, citations: [shared(2), own(1, 3)] })));
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  check("a bad range, an unknown study and an unknown citation kind are refused",
    ["R05-R01", "R1", "X01", "R01-A03", "DS-01–12"].every((t) => throws(() => expandStudies(t))) && throws(() => lead([{ studies: "R29", issues: [1], kind: "own" }])) && throws(() => lead([{ studies: "R01", issues: [1], kind: "maybe" }])));

  // Confirmation by a person.
  const r06 = by.get("R06"), ok = { by: "person_test_1", at: "2026-12-26", primary_issue: 750, authors: ["map_author_test"] };
  const c = confirmMapping(r06, ok);
  check("a person can settle an open lead; evidence status and claim do not move",
    c.ok && c.row.primary_issue === 750 && c.row.primary_basis === "confirmed_by_person" && c.row.unresolved_decision === null && c.row.evidence_status === r06.evidence_status && c.row.permitted_claim === "none" && c.row.evidence === null, c);
  check("agreeing with a derived lead keeps how it was derived", confirmMapping(by.get("R01"), { ...ok, primary_issue: 748 }).row.primary_basis === "own_citation_in_plan");
  const bad = { confirmer_required: { by: " " }, authors_required: { authors: [] }, conflicted_confirmer: { by: " Map_Author_Test" }, date_required: { at: "2026-02-30" }, primary_issue_not_among_issues: { primary_issue: 1 } };
  const got = Object.entries(bad).filter(([e, x]) => confirmMapping(r06, { ...ok, ...x }).error !== e);
  check("a confirmation without a person, authors, a real date or a listed issue is refused, and so is an author's own", got.length === 0, got);
  check("the generator applies confirmations, and refuses a second one or an unknown study",
    buildRegister({ ...map, confirmations: [{ study_id: "R06", ...ok }] }).rows.find((r) => r.study_id === "R06").mapping_confirmation.by === "person_test_1"
    && throws(() => buildRegister({ ...map, confirmations: [{ study_id: "R06", ...ok }, { study_id: "R06", ...ok }] })) && throws(() => buildRegister({ ...map, confirmations: [{ study_id: "R99", ...ok }] })));
  check("a row without a lead and without a reason is invalid", validateRow({ ...r06, unresolved_decision: null }).includes("no_lead_without_reason"));
}
{
  const g = gaps(reg.rows);
  check("gap list is grouped by evidence owner and release gate", Object.keys(g).some((k) => k.includes("|")) && Object.keys(g).some((k) => k.endsWith("pro_pilot")));
  const total = Object.values(g).reduce((a, x) => a + x.length, 0);
  check("every open row appears once in the gap list", total === reg.rows.length);
  check("a study without a lead issue asks for a person", Object.values(g).flat().filter((x) => x.lead === null).length === 52 && Object.values(g).flat().filter((x) => x.lead === null).every((x) => x.next === "a person picks the lead issue"));
  check("unmapped studies say what is needed", Object.values(g).flat().filter((x) => x.mapping === "deferred_no_mapping").every((x) => x.next === "supply mapping or deferral"));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
