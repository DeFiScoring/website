// CI baseline (#133 follow-up): failing-suite frequency, elapsed time,
// cancellation, deploy skips and verified releases. Offline fixtures.
import { quantile, summarizeRuns, parseSuiteFailures, suiteFrequency, deploySkips, releaseCounts, buildBaseline, summaryMarkdown }
  from "../scripts/ci-baseline.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

check("quantile: median and p90 of a list, nulls ignored", quantile([10, null, 20, 30, 40, 50], 0.5) === 30 && quantile([10, 20, 30, 40, 50], 0.9) === 46);
check("quantile: empty is null", quantile([], 0.5) === null);

const t = (m) => new Date(Date.parse("2026-12-10T00:00:00Z") + m * 1000).toISOString();
const runs = [
  { id: 1, status: "completed", conclusion: "success", created_at: t(0), run_started_at: t(0), updated_at: t(60) },
  { id: 2, status: "completed", conclusion: "failure", created_at: t(100), run_started_at: t(110), updated_at: t(200) },
  { id: 3, status: "completed", conclusion: "cancelled", created_at: t(300), run_started_at: t(300), updated_at: t(310) },
  { id: 4, status: "completed", conclusion: "failure", created_at: t(400), run_started_at: t(400), updated_at: t(520) },
  { id: 5, status: "in_progress", conclusion: null, created_at: t(600), run_started_at: t(600), updated_at: t(650) },
];
const S = summarizeRuns(runs);
check("runs: completed and in-progress counted apart", S.runs === 5 && S.completed === 4 && S.in_progress === 1, S);
check("runs: failure and cancellation rates over completed runs", S.failure_rate === 0.5 && S.cancellation_rate === 0.25, S);
// S08-44: failed, skipped and cancelled are kept apart.
{
  const withSkip = [...runs, { id: 6, status: "completed", conclusion: "skipped", created_at: t(700), run_started_at: t(700), updated_at: t(701) },
    { id: 7, status: "completed", conclusion: "skipped", created_at: t(800), run_started_at: t(800), updated_at: t(800) }];
  const K = summarizeRuns(withSkip);
  check("S08-44: failed, skipped and cancelled are separate counts", K.failed === 2 && K.skipped === 2 && K.cancelled === 1 && K.ran === 3, K);
  check("S08-44: skip rate is its own rate; failure rate over runs that ran excludes skipped and cancelled",
    K.skip_rate === 0.333 && K.failure_rate === 0.333 && K.failure_rate_of_ran === 0.667, K);
  check("S08-44: skipped runs do not shorten elapsed time", K.elapsed_s.median === S.elapsed_s.median && K.elapsed_s.max === S.elapsed_s.max, K.elapsed_s);
}
check("runs: elapsed from run_started_at (queue time excluded), median/p90/max", S.elapsed_s.median === 75 && S.elapsed_s.max === 120 && S.elapsed_s.p90 === 111, S.elapsed_s);
check("runs: an in-progress run's partial time is not counted", S.elapsed_s.max === 120);

// Lines as they appear in an Actions log of test/run.mjs.
const log = [
  "2026-12-10T02:48:20.3135525Z \x1b[1m── explain\x1b[0m  AI score explanations",
  "2026-12-10T02:48:20.3136161Z PASS  the failed-lookup rationale says the lookup failed",
  "2026-12-10T02:48:21.2302218Z \x1b[1m── coverage-inventory\x1b[0m  outbound inventory",
  "2026-12-10T02:48:21.8902768Z FAIL  every worker file that calls fetch() is in the inventory  →  {\"unlisted\":[\"worker/handlers/auth-google.js\"]}",
  "2026-12-10T02:48:21.9000000Z PASS  a failed log scan does not fire",
  "2026-12-10T02:48:22.0000000Z \x1b[1m── billing-webhook\x1b[0m  Stripe webhook: failed deliveries retried",
  "2026-12-10T02:48:22.7567704Z \x1b[31m1 suite(s) failed\x1b[0m",
].join("\n");
const F = parseSuiteFailures(log);
check("log: the FAIL line is attributed to the suite header above it, ANSI and timestamps stripped",
  F.length === 1 && F[0].suite === "coverage-inventory" && F[0].checks[0] === "every worker file that calls fetch() is in the inventory", F);
check("log: PASS lines containing 'failed' are not failures", !F.some((f) => f.suite === "explain" || f.suite === "billing-webhook"));
check("log: a FAIL before any header is kept, not dropped", parseSuiteFailures("FAIL  orphan check")[0]?.suite === "(before any suite header)");

const freq = suiteFrequency([
  { run_id: 1, failures: [{ suite: "coverage-inventory", checks: ["x"] }] },
  { run_id: 2, failures: [{ suite: "coverage-inventory", checks: ["x"] }, { suite: "smoke", checks: ["y"] }] },
  { run_id: 3, failures: [] },
]);
check("frequency: suites ranked by the number of runs they failed in, run ids kept, checks deduplicated",
  freq[0].suite === "coverage-inventory" && freq[0].runs === 2 && freq[0].run_ids.join() === "1,2" && freq[0].checks.length === 1 && freq[1].suite === "smoke", freq);

// deploy.yml on main today: jobs `test` and `deploy`; #468 adds build/upload/verify/release-record.
const dRuns = [{ id: 10, head_sha: "a", conclusion: "failure" }, { id: 11, head_sha: "b", conclusion: "success" },
               { id: 12, head_sha: "c", conclusion: "cancelled" }, { id: 13, head_sha: "d", conclusion: "failure" }, { id: 14, head_sha: "e" }, { id: 15, head_sha: "f", conclusion: "cancelled" }];
const D = deploySkips(dRuns, {
  10: [{ name: "test", conclusion: "failure" }, { name: "deploy", conclusion: "skipped" }],
  11: [{ name: "test", conclusion: "success" }, { name: "build", conclusion: "success" }, { name: "upload", conclusion: "success" }, { name: "verify", conclusion: "success" }],
  12: [{ name: "test", conclusion: "cancelled" }, { name: "deploy", conclusion: "skipped" }],
  13: [{ name: "test", conclusion: "success" }, { name: "upload", conclusion: "failure" }],
  15: [],
});
const row = (id) => D.rows.find((r) => r.run_id === id);
check("deploy: a publish job skipped after a failed gate names the gate", row(10).outcome === "skipped" && row(10).skipped_because === "gate failed: test", row(10));
check("deploy: a cancelled run's skip says cancelled", row(12).skipped_because === "run cancelled", row(12));
check("deploy: a publish job that ran is counted as ran, with its conclusion", row(11).outcome === "ran-success" && row(13).outcome === "ran-failure");
check("deploy: a run cancelled before any job started is no-jobs, not skipped or unread", row(15).outcome === "no-jobs" && D.no_jobs === 1, row(15));
check("deploy: a run whose jobs could not be read is unread, not skipped", row(14).outcome === "jobs-unread" && D.unread === 1 && D.skipped === 2 && D.ran === 2, D);

const R0 = releaseCounts([]);
check("releases: no records → verified is unknown, not zero", R0.verified === 0 && /unknown, not zero/.test(R0.basis));
// `generated_at` is when the record was written. Record "a" was written again
// after every other one, which does not make it the newest release (#553).
const relRec = (commit, end_state, id, published, generated = published) => ({ commit, end_state, generated_at: generated, run: { id: String(id), attempt: 1, verify_only: false }, upload: { finished_at: published } });
const R = releaseCounts([
  relRec("a", "published-verified", 1, "2026-12-01T10:00:00Z", "2026-12-09T10:00:00Z"),
  relRec("b", "published-unverified", 2, "2026-12-02T10:00:00Z"),
  relRec("c", "verify-rerun-passed", 3, "2026-12-03T10:00:00Z"),
  relRec("d", "outcome-uncertain", 4, "2026-12-04T10:00:00Z"),
  relRec("e", "superseded", 5, "2026-12-05T10:00:00Z"),
]);
check("releases: verified = published-verified + verify-rerun-passed; last verified is the newest by publication, not by record time",
  R.verified === 2 && R.last_verified.commit === "c" && R.last_verified.at === "2026-12-03T10:00:00Z" && R.end_states["outcome-uncertain"] === 1, R);
const Rvo = releaseCounts([relRec("a", "published-verified", 1, "2026-12-01T10:00:00Z"),
  { commit: "b", end_state: "verify-rerun-passed", generated_at: "2026-12-02T09:00:00Z", run: { id: "2", attempt: 1, verify_only: true }, upload: { outcome: "not-run (verify-only dispatch)" }, verify: { checked_at: "2026-12-02T08:59:00Z" } }]);
check("releases: a verify-only dispatch counts at the time of its check", Rvo.last_verified.commit === "b" && Rvo.last_verified.at === "2026-12-02T08:59:00Z", Rvo);

const B = buildBaseline({ repo: "o/n", branch: "main", workflows: { "deploy.yml": S }, deploy: D, suites: { logs_read: 2, frequency: freq }, records: R, at: "2026-12-10T12:00:00Z" });
const md = summaryMarkdown(B);
check("summary: workflow table, deploy skips, failing suites and verified releases",
  /\| deploy\.yml \| 4\/5 \| 0\.5 \| 0\.25 \| 0 \| 75 \| 111 \|/.test(md) && /2 of 6 run\(s\) skipped publishing, 2 ran, 1 cancelled before any job, 1 unread/.test(md) && /`coverage-inventory`: 2 run/.test(md) && /Verified releases:\*\* 2/.test(md), md);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
