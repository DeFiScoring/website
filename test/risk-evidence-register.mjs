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
  const g = gaps(reg.rows);
  check("gap list is grouped by evidence owner and release gate", Object.keys(g).some((k) => k.includes("|")) && Object.keys(g).some((k) => k.endsWith("pro_pilot")));
  const total = Object.values(g).reduce((a, x) => a + x.length, 0);
  check("every open row appears once in the gap list", total === 138);
  check("unmapped studies say what is needed", Object.values(g).flat().filter((x) => x.mapping === "deferred_no_mapping").every((x) => x.next === "supply mapping or deferral"));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
