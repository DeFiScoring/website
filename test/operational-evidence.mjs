/* The operational evidence check (#146, #148, #196, #1564) over synthetic
 * exports: a missing export is never "met", a short, gappy or edited one is
 * rejected, and an open decision keeps a topic open whatever was filed.
 * Offline. None of these figures was measured.
 */
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { readFileSync } from "node:fs";
import { weekBaseline, recordQueueSample } from "../worker/lib/health-baseline.js";
import { JOB_CATALOG } from "../worker/lib/job-lag.js";
import { judgeBaseline, judgeCoverage, loadRecords, assess, render } from "../scripts/verification/operational-evidence.mjs";

let passed = 0, failed = 0;
function check(name, ok, detail) { ok ? passed++ : failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 600)}`}`); }

const DAY = 86400e3, TODAY = Date.UTC(2026, 11, 13), NOW = TODAY + 9 * 3600e3, FROM = TODAY - 7 * DAY;
const copy = (x) => structuredClone(x);

// A real export: the production function over the real migrations, with synthetic runs.
const env = { HEALTH_DB: new D1(fileURLToPath(new URL("../migrations/", import.meta.url))), INGEST_ENABLED: "1" };
const put = env.HEALTH_DB.prepare("INSERT INTO job_runs (job, started_at, lease_expires_at, finished_at, outcome, items_attempted, items_failed) VALUES (?, ?, ?, ?, 'ok', 1, 0)");
for (const [job, { interval_ms: step }] of Object.entries(JOB_CATALOG)) {
  for (let t = FROM; t < TODAY; t += step) await put.bind(job, t, t + 3600e3, t + 60e3).run();
  for (let d = FROM; d < TODAY; d += DAY) await recordQueueSample(env, job, { depth: 1, oldest_due_age_ms: 1000 }, { now: d + 3600e3 });
}
const week = JSON.parse(JSON.stringify(await weekBaseline(env, { now: NOW })));
check("the synthetic week is complete by the exporter's own rule", week.complete === true, week.absent);

const judge = (edit) => { const b = copy(week); edit(b); return judgeBaseline(b, { now: NOW }); };
const job = Object.keys(week.jobs)[0], first = (b) => b.jobs[job];
check("a full week is accepted", judge(() => {}).ok, judge(() => {}).problems);
const bad = {
  "nothing": [(b) => { for (const k of Object.keys(b)) delete b[k]; }, "not_a_baseline_export"],
  "an unavailable export": [(b) => { b.available = false; b.reason = "job_runs_unreadable"; }, "unavailable:job_runs_unreadable"],
  "three days": [(b) => { b.window.days = 3; b.window.from = b.window.to - 3 * DAY; }, "window_is_not_seven_whole_days"],
  "a window that does not start at midnight": [(b) => { b.window.from += 1; b.window.to += 1; }, "window_is_not_seven_whole_days"],
  "a week that is not over": [(b) => { b.window.from += 7 * DAY; b.window.to += 7 * DAY; }, "window_not_over"],
  "no enabled job": [(b) => { for (const j of Object.values(b.jobs)) j.enabled = false; }, "no_enabled_job"],
  "a day left out": [(b) => { first(b).days.pop(); }, `${job}:days_missing`],
  "a day from outside the window": [(b) => { first(b).days.push({ ...copy(first(b).days[6]), day: "2026-12-13" }); }, `${job}:days_missing`],
  "one day listed twice": [(b) => { first(b).days[6] = copy(first(b).days[5]); }, `${job}:days_missing`],
  "an absent day, with complete still true": [(b) => { first(b).days[2].coverage = "absent"; }, `${job}:2026-12-08:absent`],
  "fewer runs than expected, called full": [(b) => { first(b).days[2].runs_recorded = 0; }, `${job}:2026-12-08:fewer_runs_than_expected`],
  "a day without a queue sample": [(b) => { first(b).days[2].queue = null; }, `${job}:2026-12-08:no_queue_sample`],
  "runs of an unknown job": [(b) => { b.uncatalogued_jobs = ["mystery"]; }, "uncatalogued:mystery"],
};
for (const [name, [edit, code]] of Object.entries(bad)) { const r = judge(edit); check(`rejected: ${name}`, !r.ok && r.problems.includes(code), r); }
const slow = judge((b) => { first(b).observed.max_gap_ms = first(b).thresholds_in_use.not_firing_after_ms; });
check("reaching a threshold is reported, and is not a missing measurement", slow.ok && slow.over.length === 1 && slow.over[0].job === job, slow);

const cov = (p, s) => ({ state: "complete", tables: { price_observations: { rows: p[0], without_manifest: p[1] }, supply_observations: { rows: s[0], without_manifest: s[1] } } });
check("coverage: every row has a manifest row", judgeCoverage(cov([5, 0], [2, 0])).ok);
check("coverage: a gap is rejected even when the result says complete", judgeCoverage(cov([5, 1], [2, 0])).problems.join() === "price_observations:1_without_manifest");
check("coverage: a table without rows is not covered", judgeCoverage(cov([5, 0], [0, 0])).problems.join() === "supply_observations:no_rows");
const one = cov([5, 0], [2, 0]); delete one.tables.supply_observations;
check("coverage: a table that was not counted is named", judgeCoverage(one).problems.join() === "supply_observations:not_counted");
check("coverage: anything else is not a result", [null, {}, [], cov([1, 2], [1, 0]), cov(["5", 0], [1, 0])].every((x) => judgeCoverage(x).problems.join() === "not_a_coverage_result"));

const rec = loadRecords(), by = (topics, id) => topics.find((t) => t.id === id);
const none = assess(rec, { now: NOW });
check("with nothing filed, no topic is met", none.length === 10 && none.every((t) => t.state !== "met"), none.map((t) => [t.id, t.state]));
const full = { baseline: week, coverage: cov([5, 0], [2, 0]), now: NOW };
check("a full week meets scheduled jobs and leaves the budgets with the owner", by(assess(rec, full), "scheduled jobs").state === "met" && by(assess(rec, full), "freshness budgets").state === (Object.values(rec.datasets).every((d) => d.approved) ? "met" : "needs_owner"));
check("a rejected week is shown as rejected", by(assess(rec, { ...full, baseline: { ...week, available: false } }), "scheduled jobs").state === "evidence_rejected");

// Every decision taken, still nothing measured: evidence is asked for, never assumed.
const decided = { ...rec, datasets: { x: { approved: true } }, licences: [{ state: "active", decision_ref: "d" }], recovery: [{ rpo: "1h", rto: "4h" }], bound: ["EVIDENCE_BUCKET", "RECOVERY_CONTROL"],
  plane: { status: "accepted", open_decisions: [{ id: "a", status: "decided" }], cost_model: { verdict: "within" } } };
const after = assess(decided, { now: NOW });
check("deciding everything does not make anything met", after.every((t) => t.state !== "met") && after.filter((t) => !t.owner.length).every((t) => t.state === "needs_evidence"), after.map((t) => [t.id, t.state, t.owner]));
check("a decided and measured topic is met", by(assess(decided, full), "evidence storage").state === "met" && by(assess(decided, full), "freshness budgets").state === "met");
check("an active licence needs a recorded decision", by(assess({ ...decided, licences: [{ state: "active", decision_ref: null }] }, full), "licensed sources").owner.join() === "E4");
check("one missing target keeps recovery with the owner", by(assess({ ...decided, recovery: [{ rpo: "1h", rto: "pending_owner" }] }, full), "recovery objectives").owner.join() === "E8");
const commented = loadRecords((f) => (f === "wrangler.jsonc" ? '{\n  // "binding": "EVIDENCE_BUCKET"\n  // "INGEST_ENABLED": "1"\n}' : readFileSync(new URL(`../${f}`, import.meta.url), "utf8")));
check("a commented-out binding or flag does not count", commented.bound.length === 0 && commented.ingest === false);

const doc = readFileSync(new URL("../docs/decisions/data-infrastructure-owner-decisions.md", import.meta.url), "utf8");
const heads = [...doc.matchAll(/^## (E\d+)\. /gm)].map((m) => m[1]);
check("every decision the report names is in the owner document, once", [...new Set(none.flatMap((t) => t.owner))].every((d) => heads.filter((h) => h === d).length === 1), heads);
check("the report says when nothing was filed", render(none).split("deployed evidence: none filed").length - 1 === 10);

console.log(`suite-result ${JSON.stringify({ suite: "operational-evidence", passed, failed, total: passed + failed })}`);
process.exitCode = failed ? 1 : 0;
