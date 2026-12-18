/* One-week health export shape (S07-N46, #148).
 *
 * worker/lib/health-baseline.js over the real migrations with a fixed clock
 * and synthetic job_runs rows: every job-day gets exactly one coverage value,
 * absent coverage is listed and never reads as zero, days before recording
 * started are `no_instrument`, a switched-off job is `disabled`, and the
 * observed values sit next to the provisional thresholds without replacing
 * them. Offline, synthetic data only.
 */
import { D1 } from "./d1.mjs";
import { weekBaseline, BASELINE_SCHEMA, COVERAGE } from "../worker/lib/health-baseline.js";
import { JOB_CATALOG, DEFAULT_THRESHOLDS } from "../worker/lib/job-lag.js";
import { readFileSync } from "node:fs";
import { attainment, validateRegister } from "../validation/lib/objectives.js";
import { DATASETS } from "../worker/lib/freshness.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 13, 9, 30, 0);       // mid-morning: today is excluded
const TODAY = Date.UTC(2026, 11, 13);
const FROM = TODAY - 7 * DAY;                         // 2026-12-06 .. 2026-12-12

async function run(env, job, startedAt, outcome = "ok", { duration = MIN, attempted = 1, failed = 0 } = {}) {
  await env.HEALTH_DB.prepare(
    `INSERT INTO job_runs (job, started_at, lease_expires_at, finished_at, outcome, items_attempted, items_failed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(job, startedAt, startedAt + HOUR, outcome == null ? null : startedAt + duration, outcome, attempted, failed).run();
}

// Fill [from, to) with one run per job interval.
async function fill(env, job, from, to, outcome = "ok") {
  const step = JOB_CATALOG[job].interval_ms;
  for (let t = from; t < to; t += step) await run(env, job, t + (step >= DAY ? 3 * HOUR + 17 * MIN : 0), outcome);
}

/* ---------- no database / no rows ---------- */
{
  const none = await weekBaseline({}, { now: NOW });
  check("no database → available false, not complete, no invented jobs",
    none.available === false && none.reason === "no_database" && none.complete === false && Object.keys(none.jobs).length === 0, none);

  const env = { HEALTH_DB: new D1("./migrations"), INGEST_ENABLED: "1" };
  const empty = await weekBaseline(env, { now: NOW });
  const allDays = Object.values(empty.jobs).flatMap((j) => j.days);
  check("empty job_runs → every job-day is no_instrument, never 'absent' or a zero 'full'",
    empty.available && allDays.length === 7 * Object.keys(JOB_CATALOG).length && allDays.every((d) => d.coverage === "no_instrument"),
    allDays.map((d) => d.coverage));
  check("empty job_runs → complete false and all 42 job-days listed as absent coverage",
    empty.complete === false && empty.absent.length === 42 && empty.absent.every((a) => a.reason === "no_instrument"), empty.absent.length);
  check("empty job_runs → observations are null, not 0",
    Object.values(empty.jobs).every((j) => j.observed.max_gap_ms === null && j.observed.max_consecutive_failures === null && j.observed.runs === 0),
    Object.values(empty.jobs).map((j) => j.observed));
}

/* ---------- the shape ---------- */
{
  const env = { HEALTH_DB: new D1("./migrations"), INGEST_ENABLED: "1" };
  for (const job of Object.keys(JOB_CATALOG)) await fill(env, job, FROM, TODAY);
  const b = await weekBaseline(env, { now: NOW });
  check("schema tag, window = the 7 whole UTC days before today",
    b.schema === BASELINE_SCHEMA && b.window.from === FROM && b.window.to === TODAY && b.window.days === 7, b.window);
  check("one entry per catalog job, seven days each, in order",
    JSON.stringify(Object.keys(b.jobs)) === JSON.stringify(Object.keys(JOB_CATALOG)) &&
    Object.values(b.jobs).every((j) => j.days.length === 7 && j.days[0].day === "2026-12-06" && j.days[6].day === "2026-12-12"),
    Object.keys(b.jobs));
  check("every coverage value is one of the five declared values",
    Object.values(b.jobs).every((j) => j.days.every((d) => COVERAGE.includes(d.coverage))), COVERAGE);
  check("expected runs per day follow the cron: 288 alert-scan, 96 rescore, 48 ingest, 1 daily",
    b.jobs["alert-scan"].days[0].expected_runs === 288 && b.jobs.rescore.days[0].expected_runs === 96 &&
    b.jobs.ingest.days[0].expected_runs === 48 && b.jobs["retention-prune"].days[0].expected_runs === 1,
    Object.fromEntries(Object.entries(b.jobs).map(([k, j]) => [k, j.days[0].expected_runs])));
  check("a fully recorded week → every day full, complete true, nothing absent",
    b.complete === true && b.absent.length === 0 && Object.values(b.jobs).every((j) => j.days_full === 7), b.absent);
  check("observed max gap equals the schedule interval when nothing was missed",
    Object.entries(b.jobs).every(([k, j]) => j.observed.max_gap_ms === JOB_CATALOG[k].interval_ms),
    Object.fromEntries(Object.entries(b.jobs).map(([k, j]) => [k, j.observed.max_gap_ms])));
  check("today's runs are not in the window",
    (await (async () => { await run(env, "rescore", TODAY + HOUR); return (await weekBaseline(env, { now: NOW })).jobs.rescore.observed.runs; })()) === 7 * 96,
    null);
  check("thresholds are reported as in use and provisional, unchanged",
    b.jobs.ingest.thresholds_in_use.consecutive_failures === DEFAULT_THRESHOLDS.consecutive_failures &&
    b.jobs.ingest.thresholds_in_use.not_firing_after_ms === DEFAULT_THRESHOLDS.missed_intervals * 30 * MIN &&
    b.jobs.ingest.thresholds_in_use.provisional === true, b.jobs.ingest.thresholds_in_use);
  check("deterministic: same rows, same clock → byte-identical export",
    JSON.stringify(await weekBaseline(env, { now: NOW })) === JSON.stringify(await weekBaseline(env, { now: NOW })), null);
}

/* ---------- absent, partial, no_instrument and disabled are told apart ---------- */
{
  const env = { HEALTH_DB: new D1("./migrations") };   // INGEST_ENABLED unset → ingest disabled
  const started = FROM + 2 * DAY;                        // recording began on day 3
  await fill(env, "alert-scan", started, TODAY);
  await fill(env, "rescore", started, FROM + 4 * DAY);   // rescore then went silent for 3 days
  await fill(env, "retention-prune", started, TODAY);
  await fill(env, "sanctions-refresh", started, TODAY);
  await fill(env, "review-queue", started, TODAY);
  // One day of alert-scan has half its runs missing.
  await env.HEALTH_DB.prepare("DELETE FROM job_runs WHERE job = 'alert-scan' AND started_at >= ? AND started_at < ? AND (started_at / 300000) % 2 = 1")
    .bind(FROM + 5 * DAY, FROM + 6 * DAY).run();
  const b = await weekBaseline(env, { now: NOW });
  const cov = (job) => b.jobs[job].days.map((d) => d.coverage);

  check("days before the first recorded run are no_instrument for every job",
    Object.values(b.jobs).every((j) => j.days[0].coverage === "no_instrument" && j.days[1].coverage === "no_instrument"),
    cov("alert-scan"));
  check("rescore silent for 3 days while recording was on → absent ×3, not zero-run 'full'",
    JSON.stringify(cov("rescore")) === JSON.stringify(["no_instrument", "no_instrument", "full", "full", "absent", "absent", "absent"]) &&
    b.jobs.rescore.days_absent === 3 && b.jobs.rescore.days[4].runs_recorded === 0, cov("rescore"));
  check("half the alert-scan runs missing on one day → partial, with recorded vs expected",
    b.jobs["alert-scan"].days[5].coverage === "partial" && b.jobs["alert-scan"].days[5].runs_recorded === 144 && b.jobs["alert-scan"].days[5].expected_runs === 288,
    b.jobs["alert-scan"].days[5]);
  check("ingest switched off with no runs → disabled, not absent, and not counted against completeness",
    b.jobs.ingest.enabled === false && cov("ingest").slice(2).every((c) => c === "disabled") &&
    !b.absent.some((a) => a.job === "ingest" && a.reason === "absent"), cov("ingest"));
  check("the absent list names each gap: 3 rescore days plus no_instrument days",
    b.absent.filter((a) => a.reason === "absent").map((a) => `${a.job}@${a.day}`).join(",") === "rescore@2026-12-10,rescore@2026-12-11,rescore@2026-12-12" &&
    b.absent.filter((a) => a.reason === "no_instrument").length === 12, b.absent);
  check("a silence at the end of the window has no later run, so max gap stays at the interval and the absent days carry the signal",
    b.jobs.rescore.observed.max_gap_ms === 15 * MIN, b.jobs.rescore.observed);
  check("alert-scan max gap shows the missing runs: 10 min against a 15 min not-firing threshold",
    b.jobs["alert-scan"].observed.max_gap_ms === 10 * MIN && b.jobs["alert-scan"].thresholds_in_use.not_firing_after_ms === 15 * MIN,
    b.jobs["alert-scan"].observed);
  check("complete false", b.complete === false, null);
  check("first_record_at is the first run", b.first_record_at === started, b.first_record_at);
}

/* ---------- failures, running rows and uncatalogued jobs ---------- */
{
  const env = { HEALTH_DB: new D1("./migrations"), INGEST_ENABLED: "1" };
  const day = FROM + 6 * DAY;
  const outcomes = ["ok", "failed", "failed", "aborted", "failed", "ok", "failed", "ok"];
  for (let i = 0; i < outcomes.length; i++) await run(env, "ingest", day + i * 30 * MIN, outcomes[i], { duration: (i + 1) * MIN, attempted: 2, failed: outcomes[i] === "ok" ? 0 : 2 });
  await run(env, "ingest", day + 8 * 30 * MIN, null);       // still running
  await run(env, "legacy-job", day, "ok");
  const b = await weekBaseline(env, { now: NOW });
  const d = b.jobs.ingest.days[6];
  check("outcomes per day counted, a still-running row counted as running",
    d.outcomes.ok === 3 && d.outcomes.failed === 4 && d.outcomes.aborted === 1 && d.outcomes.running === 1 && d.runs_recorded === 9, d.outcomes);
  check("items attempted and failed summed per day, the running row included", d.items_attempted === 17 && d.items_failed === 10, d);
  check("max consecutive failures counts aborted with failed: 4 against a threshold of 2",
    b.jobs.ingest.observed.max_consecutive_failures === 4 && b.jobs.ingest.thresholds_in_use.consecutive_failures === 2, b.jobs.ingest.observed);
  check("max duration ignores the running row", b.jobs.ingest.observed.max_duration_ms === 8 * MIN, b.jobs.ingest.observed);
  check("an enabled job with runs on one day only → partial that day, absent the other six",
    d.coverage === "partial" && b.jobs.ingest.days_absent === 0 && b.jobs.ingest.days.slice(0, 6).every((x) => x.coverage === "no_instrument"),
    b.jobs.ingest.days.map((x) => x.coverage));
  check("rows for a job outside the catalog are named, not dropped silently",
    JSON.stringify(b.uncatalogued_jobs) === JSON.stringify(["legacy-job"]), b.uncatalogued_jobs);
}

/* ---------- job_runs missing ---------- */
{
  const env = { HEALTH_DB: { prepare() { throw new Error("no such table: job_runs"); } } };
  const b = await weekBaseline(env, { now: NOW });
  check("job_runs unreadable → available false with reason, not an empty healthy week",
    b.available === false && b.reason === "job_runs_unreadable" && b.complete === false, b);
}

/* ---------- objectives register (#254): attainment and validation ---------- */
{
  const N = 100;
  const series = {
    steady: Array.from({ length: N }, () => 1),
    slow_drift: Array.from({ length: N }, (_, i) => 1 - (0.1 * i) / (N - 1)),
    single_outage: Array.from({ length: N }, (_, i) => (i === 50 ? 0 : 1)),
    missing_intervals: Array.from({ length: N }, (_, i) => (i % 10 === 3 ? null : 1)),
    step_change: Array.from({ length: N }, (_, i) => (i < N / 2 ? 1 : 0.5)),
  };
  const set = { status: "set", value: 0.99, direction: "at_least", baseline_ref: "bl_synthetic", version: 2 };
  const r = Object.fromEntries(Object.entries(series).map(([k, s]) => [k, attainment(s, set)]));
  check("steady series → met", r.steady.state === "met" && r.steady.observed === 1 && r.steady.missing_intervals === 0, r.steady);
  check("slow drift → missed (mean 0.95 against 0.99)", r.slow_drift.state === "missed" && r.slow_drift.observed === 0.95, r.slow_drift);
  check("single outage in 100 intervals → met at exactly 0.99", r.single_outage.state === "met" && r.single_outage.observed === 0.99, r.single_outage);
  check("step change → missed", r.step_change.state === "missed" && r.step_change.observed === 0.75, r.step_change);
  check("missing intervals with no max_missing_share → unknown, even though every present value is good",
    r.missing_intervals.state === "unknown" && r.missing_intervals.missing_intervals === 10 && r.missing_intervals.observed === 1, r.missing_intervals);
  const tolerant = attainment(series.missing_intervals, { ...set, max_missing_share: 0.1 });
  const strict = attainment(series.missing_intervals, { ...set, max_missing_share: 0.05 });
  check("max_missing_share on the objective: 10% missing is within 0.1 (met) and above 0.05 (unknown)",
    tolerant.state === "met" && strict.state === "unknown", { tolerant, strict });
  check("an empty series → unknown, not met", attainment([], set).state === "unknown", attainment([], set));
  const nulls = [null, undefined, {}, { status: "not_yet_set", value: null }, { status: "set", value: null, direction: "at_least" },
    { status: "not_yet_set", value: 0.5, direction: "at_least" }];
  const nullStates = nulls.flatMap((o) => Object.values(series).map((s) => attainment(s, o).state));
  check("a null or not_yet_set objective never reads met: not_yet_set on all five series",
    nullStates.length === 30 && nullStates.every((st) => st === "not_yet_set"), nullStates);

  const reg = JSON.parse(readFileSync(new URL("../docs/data-contracts/objectives.json", import.meta.url), "utf8"));
  const v = validateRegister(reg);
  check("the committed register validates", v.ok, v.errors);
  check("the committed register has one entry per freshness dataset, all not_yet_set with value null and owner #254",
    Object.keys(DATASETS).every((d) => reg.objectives[`dataset.${d}`]) &&
      Object.values(reg.objectives).every((o) => o.status === "not_yet_set" && o.value === null && o.baseline_ref === null && o.owner_issue === "#254" && o.unit),
    Object.keys(reg.objectives));
  check("the committed register names the admin health and v1 rankings surfaces",
    reg.objectives["surface.admin_health"] && reg.objectives["surface.v1_rankings"], Object.keys(reg.objectives));

  const withValue = (o, extra = {}) => ({ ...reg, ...extra, objectives: { ...reg.objectives, "dataset.wallet_score": { ...reg.objectives["dataset.wallet_score"], ...o } } });
  const good = withValue({ status: "set", value: 0.99, direction: "at_least", baseline_ref: "bl_2027_01", version: 2 },
    { version: 2, changelog: [{ version: 2, date: "2027-01-10", objectives: ["dataset.wallet_score"], note: "synthetic" }] });
  check("a number with a bl_ baseline and a changelog entry for its version validates", validateRegister(good).ok, validateRegister(good).errors);
  const noBl = withValue({ status: "set", value: 0.99, direction: "at_least", baseline_ref: null, version: 2 }, { version: 2, changelog: good.changelog });
  const wrongBl = withValue({ status: "set", value: 0.99, direction: "at_least", baseline_ref: "guess", version: 2 }, { version: 2, changelog: good.changelog });
  check("a number lacking a bl_ baseline_ref fails validation",
    !validateRegister(noBl).ok && !validateRegister(wrongBl).ok && validateRegister(noBl).errors.some((e) => e.reason === "baseline_ref_missing"),
    [validateRegister(noBl).errors, validateRegister(wrongBl).errors]);
  const noLogForValue = withValue({ status: "set", value: 0.99, direction: "at_least", baseline_ref: "bl_2027_01", version: 2 }, { version: 2, changelog: [] });
  const noLogVersion = { ...reg, version: 2, changelog: [] };
  check("versions without a changelog entry fail: a bumped register and a number set in an unlogged version",
    !validateRegister(noLogVersion).ok && validateRegister(noLogVersion).errors.some((e) => e.reason === "changelog_missing_version_2") &&
      validateRegister(noLogForValue).errors.some((e) => e.reason === "changelog_missing_for_value"),
    [validateRegister(noLogVersion).errors, validateRegister(noLogForValue).errors]);
  const sneaky = withValue({ value: 0.99 });
  check("a number on a not_yet_set entry fails validation", !validateRegister(sneaky).ok, validateRegister(sneaky).errors);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} health-baseline checks passed`);
if (failed.length) process.exit(1);
