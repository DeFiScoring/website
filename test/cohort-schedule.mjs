/* First-cohort collection and feature-computation schedule (#182).
 * Standalone: `node test/cohort-schedule.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COHORT_SCHEDULE, planRun, scheduleProblems, budgetFitsCadence } from "../worker/lib/cohort-schedule.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const M = JSON.parse(read("docs/models/evidence-manifest.json"));
const DOC = read("docs/models/first-cohort-schedule.md");
const TICK = "2026-12-16T03:17:00Z";

// ── 1. the schedule covers the manifest ─────────────────────────────────────
check("schedule is consistent with the manifest", scheduleProblems(M).length === 0, scheduleProblems(M));
{
  const plan = planRun(M, TICK);
  const scheduled = plan.stages.find((s) => s.key === "collect").entries;
  const curated = plan.stages.find((s) => s.key === "curated_review").entries;
  check("every manifest entry is in exactly one input stage",
    scheduled.length + curated.length === M.entries.length && new Set([...scheduled, ...curated]).size === M.entries.length, { scheduled: scheduled.length, curated: curated.length, entries: M.entries.length });
  check("scheduled collectors go to collect; curated records go to curated_review",
    scheduled.every((id) => M.entries.find((e) => e.id === id).collector.kind === "scheduled") && curated.every((id) => M.entries.find((e) => e.id === id).collector.kind === "curated_record"));
  check("every stage evaluates at the tick (one as_of for the run)", plan.stages.every((s) => s.as_of === "2026-12-16T03:17:00.000Z") && plan.snapshot_date === "2026-12-16");
  check("compute lists every feature the manifest's collection blocks name",
    JSON.stringify(plan.stages.find((s) => s.key === "compute").features) === JSON.stringify([...new Set(M.entries.flatMap((e) => e.collection?.features || []))].sort()));
  check("publish covers every class in the manifest", JSON.stringify(plan.stages.find((s) => s.key === "publish").class_labels) === JSON.stringify([...new Set(M.entries.map((e) => e.class_label))].sort()));
  check("order: collect and curated_review, then compute, then publish", plan.stages.map((s) => s.key).join(">") === "collect>curated_review>compute>publish");
  check("plan is deterministic", JSON.stringify(planRun(M, TICK)) === JSON.stringify(plan));
  check("unset freshness budgets are listed, not treated as fresh", plan.budget_unset.length === M.entries.filter((e) => e.freshness_budget_ref == null).length && plan.budget_unset.length > 0);
  const pt = planRun(M, TICK, { classes: ["protocol_token"] });
  check("a class filter plans only that class", pt.stages.find((s) => s.key === "publish").class_labels.join() === "protocol_token"
    && [...pt.stages[0].entries, ...pt.stages[1].entries].every((id) => id.startsWith("pt.")));
  check("an unreadable tick is refused", planRun(M, "not-a-time").reason === "tick_not_a_time" && planRun(M, null).ok === false);
}

// ── 2. the checks bite ─────────────────────────────────────────────────────
{
  const odd = { ...M, entries: [...M.entries, { ...M.entries[0], id: "x.unknown_kind", collector: { kind: "manual" } }] };
  check("an entry with no stage is reported", scheduleProblems(odd).includes("entry_not_scheduled_once:x.unknown_kind"));
  const swapped = { ...COHORT_SCHEDULE, stages: [COHORT_SCHEDULE.stages[2], COHORT_SCHEDULE.stages[0], COHORT_SCHEDULE.stages[1], COHORT_SCHEDULE.stages[3]] };
  check("compute before its inputs is reported", scheduleProblems(M, swapped).some((x) => x.startsWith("stage_order:compute")));
  const noWait = { ...COHORT_SCHEDULE, stages: COHORT_SCHEDULE.stages.map((s) => (s.key === "publish" ? { ...s, after: [] } : s)) };
  check("publish not waiting for compute is reported", scheduleProblems(M, noWait).includes("publish_before_compute"));
  const partial = { ...COHORT_SCHEDULE, stages: COHORT_SCHEDULE.stages.map((s) => (s.key === "compute" ? { ...s, after: ["collect"] } : s)) };
  check("compute not waiting for curated records is reported", scheduleProblems(M, partial).includes("compute_before_inputs"));
  check("a non-daily cadence is reported (#170: seven daily snapshots)", scheduleProblems(M, { ...COHORT_SCHEDULE, cadence: "hourly", cadence_seconds: 3600 }).includes("cadence_not_daily"));
}

// ── 3. budgets against cadence ──────────────────────────────────────────────
check("unset budget → budget_unset", budgetFitsCadence(null).reason === "budget_unset");
check("budget shorter than a day can never read fresh at the next run", budgetFitsCadence(3600).reason === "budget_shorter_than_cadence");
check("budget of at least one day fits", budgetFitsCadence(86400).ok && budgetFitsCadence(172800).ok);
check("zero or negative budget is refused", budgetFitsCadence(0).reason === "budget_not_positive" && budgetFitsCadence(-1).reason === "budget_not_positive");
check("schedule records budgets and the trigger as not set and not wired", COHORT_SCHEDULE.budgets.subrequests === null && COHORT_SCHEDULE.budgets.cpu_ms === null && COHORT_SCHEDULE.trigger.wired === false);

// ── 4. the doc matches the code ─────────────────────────────────────────────
check("doc names every stage in order", ["`collect`", "`curated_review`", "`compute`", "`publish`"].map((k) => DOC.indexOf(k)).every((i, j, a) => i >= 0 && (j === 0 || i > a[j - 1])));
check("doc states the cron, the cadence and that nothing is wired", DOC.includes(COHORT_SCHEDULE.trigger.cron) && /Daily/.test(DOC) && /not wired/i.test(DOC));
check("doc says no value is carried forward as fresh", /never carried forward/.test(DOC));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
