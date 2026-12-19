// Assurance X1 (#821): evidence register. Sanitized study map; synthetic evidence events.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRegister, seed, validateRow, applyEvent, gaps, STATUSES } from "../scripts/validation/evidence-register.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}
const map = JSON.parse(fs.readFileSync(path.join(root, "validation/evidence-register/study-map.json"), "utf8")).map;
const reg = buildRegister(map);
const onDisk = JSON.parse(fs.readFileSync(path.join(root, "validation/evidence-register/register.json"), "utf8"));
check("register.json matches the generator (run node scripts/validation/evidence-register.mjs)", onDisk.rows_hash === reg.rows_hash);
check("seeds R01–28, A00–17 and DS-01–92 (138 rows)", reg.rows.length === 138 && reg.rows[0].study_id === "R01" && reg.rows.at(-1).study_id === "DS-92");
check("every study maps to an implementation, a documented overlap or a reasoned deferral",
  reg.rows.every((r) => (r.mapping === "implementation" && r.implementation.length === 1) || (r.mapping === "documented_overlap" && r.implementation.length > 1) || (r.mapping === "deferred_no_mapping" && r.unresolved_decision)));
check("restricted material is referenced opaquely", reg.rows.every((r) => r.question_ref === `opaque:${r.study_id}`));
check("no seeded row is beyond simulated", reg.rows.every((r) => ["planned", "simulated"].includes(r.evidence_status)));
check("seeding ignores issue state: the map has no state field and seed takes none", !JSON.stringify(map).includes("closed") && seed({ "R01": [999] })[0].evidence_status === "planned");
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
  const g = gaps(reg.rows);
  check("gap list is grouped by evidence owner and release gate", Object.keys(g).some((k) => k.includes("|")) && Object.keys(g).some((k) => k.endsWith("pro_pilot")));
  const total = Object.values(g).reduce((a, x) => a + x.length, 0);
  check("every open row appears once in the gap list", total === 138);
  check("unmapped studies say what is needed", Object.values(g).flat().filter((x) => x.mapping === "deferred_no_mapping").every((x) => x.next === "supply mapping or deferral"));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
