/* Research evidence register (#821): schema rules, seed coverage, gap list.
 * Standalone: `node test/research-evidence.mjs`.
 */
import fs from "node:fs";
import { validate, gapList, renderGaps, load, GAPS, STATUSES, MEASURE_FIELDS } from "../scripts/research-evidence.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const rules = (rows) => validate({ rows }).map((p) => `${p.id}:${p.rule}`);
const has = (rows, id, rule) => rules(rows).includes(`${id}:${rule}`);

const BASE = { question: "q", ticket: ["#821"], mapping: "implementation", mapping_note: null, class: "research", status: "planned",
  data_cutoff: "2026-12-01", owner_role: "research lead", permitted_claim: null, required_review: "independent review", release_gate: "release evidence",
  due: null, exclusion: null, unresolved_decision: null, superseded_by: null, source_revision: "src-1" };
const MEASURE = { fixture_or_cohort: "test/fixtures/x.json", version: "v1", population: "fixture cohort of 40 assets", uncertainty: "±2 points (bootstrap 95%)",
  reviewer: "independent reviewer", author_role: "research lead", result: "rank stable in 38/40", source_revision: "src-1" };
const row = (id, o = {}) => ({ id, ...BASE, ...o });
const measured = (id, o = {}, m = {}) => row(id, { status: "reproduced", ...o, measure: { ...MEASURE, ...m } });

// ── 1. the seeded register ─────────────────────────────────────────────────
const REG = load();
check("seeded register validates with no problems", validate(REG).length === 0, validate(REG).slice(0, 5));
const ids = new Set(REG.rows.map((r) => r.id));
const want = [...Array.from({ length: 28 }, (_, i) => "R" + String(i + 1).padStart(2, "0")),
  ...Array.from({ length: 18 }, (_, i) => "A" + String(i).padStart(2, "0")),
  ...Array.from({ length: 92 }, (_, i) => "DS-" + String(i + 1).padStart(2, "0"))];
check("seed holds R01–R28, A00–A17 and DS-01–DS-92", want.every((id) => ids.has(id)), want.filter((id) => !ids.has(id)));
check("seed holds the operational tests (OP-E1–E7) and product experiments (PX-S2, S5, S6, S7)",
  ["OP-E1", "OP-E7", "PX-S2", "PX-S5", "PX-S6", "PX-S7"].every((id) => ids.has(id)));
check("every row maps to an issue, a documented overlap or a reasoned deferral",
  REG.rows.every((r) => (r.mapping === "deferred" ? !!r.mapping_note : r.ticket.length > 0) && (r.mapping !== "overlap" || !!r.mapping_note)));
check("no seeded row is measured: nothing passed from an issue closure or a document date",
  REG.rows.every((r) => r.status === "planned" || r.status === "simulated"), REG.rows.filter((r) => !["planned", "simulated"].includes(r.status)).map((r) => r.id));
check("no seeded row carries a permitted claim", REG.rows.every((r) => r.permitted_claim == null));
check("catalogue studies carry an opaque restricted_ref, not study text",
  REG.rows.filter((r) => r.class === "research").every((r) => r.restricted_ref === "catalogue:" + r.id));
check("the register holds no address or personal title", !/@|\b(mr|ms|mrs|dr)\.\s/i.test(JSON.stringify(REG)));
check("docs/research-evidence/gaps.md is current (node scripts/research-evidence.mjs --write)", fs.readFileSync(GAPS, "utf8") === renderGaps(REG) + "\n");

// ── 2. statuses and measured claims ────────────────────────────────────────
check("the seven evidence statuses are distinct",
  JSON.stringify(STATUSES) === JSON.stringify(["planned", "simulated", "reproduced", "independently_checked", "blocked", "withdrawn", "externally_permitted"]));
check("an unknown status is rejected", has([row("X", { status: "passed" })], "X", "status-unknown"));
check("a complete measured row is accepted", rules([measured("M")]).length === 0, rules([measured("M")]));
for (const f of MEASURE_FIELDS) {
  const m = { ...MEASURE }; delete m[f];
  check(`a measured claim without ${f} is rejected`, has([row("M", { status: "reproduced", measure: m })], "M", "measure-incomplete"));
}
check("a measured status without any measure is rejected", has([row("M", { status: "externally_permitted" })], "M", "measure-missing"));
check("an issue closure is not evidence (fixture_or_cohort = #821)", has([measured("M", {}, { fixture_or_cohort: "#821" })], "M", "evidence-not-measured"));
check("a document date is not evidence (fixture_or_cohort = a date)", has([measured("M", {}, { fixture_or_cohort: "2026-12-15" })], "M", "evidence-not-measured"));
check("simulated needs a fixture", has([row("S", { status: "simulated" })], "S", "fixture-missing"));
check("a permitted claim on a planned row is rejected", has([row("C", { permitted_claim: "stable ranks" })], "C", "claim-unmeasured"));
check("a deferral without a reason is rejected", has([row("D", { mapping: "deferred", ticket: [] })], "D", "mapping-unreasoned"));
check("a deferral with a reason needs no ticket", rules([row("D", { mapping: "deferred", ticket: [], mapping_note: "needs licensed data" })]).length === 0);
check("an implementation row without a ticket is rejected", has([row("T", { ticket: [] })], "T", "ticket-missing"));
check("an owner given as an address is rejected (roles, not people)", has([row("P", { owner_role: "someone@example.org" })], "P", "role-not-person"));

// ── 3. superseded measure, conflicted reviewer, reopening ──────────────────
{
  const old = measured("OLD", { superseded_by: "NEW" });
  const neu = measured("NEW", { permitted_claim: "rank stable in 38/40 fixture assets" });
  check("superseded measure: the pair validates while the old row carries no claim", rules([old, neu]).length === 0, rules([old, neu]));
  check("superseded measure: a claim kept on the superseded row is rejected",
    has([{ ...old, permitted_claim: "old figure" }, neu], "OLD", "claim-on-superseded"));
  check("superseded measure: a claim resting on the superseded row is rejected",
    has([old, neu, measured("USE", { permitted_claim: "x", claim_rests_on: ["OLD"] })], "USE", "claim-on-superseded"));
  check("superseded measure: superseded_by must name a row", has([measured("OLD", { superseded_by: "GONE" })], "OLD", "superseded-by-unknown"));
  check("superseded measure: it leaves the gap list", !gapList({ rows: [{ ...old, status: "planned" }, neu] }).some((g) => g.rows.some((r) => r.id === "OLD")));
}
{
  const ic = (reviewer) => measured("IC", { status: "independently_checked" }, { reviewer });
  check("conflicted reviewer: the owner role reviewing its own row is rejected", has([ic("research lead")], "IC", "reviewer-conflicted"));
  check("conflicted reviewer: the measure's author role is rejected", has([measured("IC", { status: "independently_checked", owner_role: "data steward" }, { reviewer: "research lead" })], "IC", "reviewer-conflicted"));
  check("conflicted reviewer: an independent reviewer is accepted", rules([ic("independent reviewer")]).length === 0);
  check("conflicted reviewer: a reproduced (not independent) row may be reviewed by its author", rules([measured("R", {}, { reviewer: "research lead" })]).length === 0);
}
{
  const reopened = measured("RO", { source_revision: "src-2" });
  check("reopening: a new source revision invalidates a measured status", has([reopened], "RO", "reopened"));
  check("reopening: back to planned with the old measure kept validates", rules([{ ...reopened, status: "planned" }]).length === 0);
  check("reopening: a reopened row keeps no permitted claim", has([{ ...reopened, status: "planned", permitted_claim: "x" }], "RO", "reopened"));
  check("reopening: the gap list names it", gapList({ rows: [{ ...reopened, status: "planned" }] })[0].rows[0].gaps.includes("reopened by a new source revision"));
}

// ── 4. gap list ────────────────────────────────────────────────────────────
{
  const g = gapList({ rows: [row("A1", { owner_role: "data steward", release_gate: "g1" }), row("A2", { owner_role: "research lead", release_gate: "g2" }), measured("A3"), row("W", { status: "withdrawn" })] });
  check("gap list groups by owner role and release gate", JSON.stringify(g.map((x) => x.key)) === JSON.stringify(["data steward · g1", "research lead · g2"]), g);
  check("gap list leaves out measured and withdrawn rows", !g.some((x) => x.rows.some((r) => r.id === "A3" || r.id === "W")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
