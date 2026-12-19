// CI baseline (#133 follow-up): failing-suite frequency, elapsed time,
// cancellation, deploy skips and verified releases. Offline fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { quantile, runRows, jobTiming, firstAttempt, sampleFailures, failureLogs, summarizeRuns, parseSuiteFailures, suiteFrequency, deploySkips, pagesOutcomes, releaseCounts, buildBaseline, summaryMarkdown }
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
  check("S08-44: skipped runs do not shorten elapsed time", JSON.stringify(K.elapsed_s) === JSON.stringify(S.elapsed_s), K.elapsed_s);
}
check("runs: success, failure and cancellation times stay separate, queue excluded", S.elapsed_s.success.median === 60 && S.elapsed_s.success.max === 60 && S.elapsed_s.success.p90 === 60 && S.elapsed_s.failure.median === 105 && S.elapsed_s.cancelled.median === 10 && S.cancelled_seconds === 10, S.elapsed_s);
check("runs: an in-progress run's partial time is not counted", S.elapsed_s.failure.max === 120 && S.elapsed_s.success.max === 60);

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

// Pages push runs (#582). Job and step lists as the jobs API returned them
// for runs 49263820463 (published), 49277557274 / 49266282015 / 49263247562
// (failed at the late head check: legacy superseded) and 49266305229
// (uploaded, verification failed); the post-patch shapes add the job
// "Still the current main" and skip the upload step when superseded.
const PROD_STEPS = ["Set up job", "Run actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "Run actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
  "Run npm ci --ignore-scripts", "Toolchain preflight (base lockfile Wrangler)", "Run actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
  "Pre-upload — the downloaded tree is the verified build", "Pre-upload — still the current main", "Pre-upload — credential present",
  "Upload to Pages (production branch)", "Report failed phase", "Post Run actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
  "Post Run actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "Complete job"];
// failAt: the failing step; skip: steps skipped by their own `if:`. After a
// failure the rest are skipped, except "Report failed phase" and the post steps.
function prodJob(conclusion, { failAt = null, skip = [] } = {}) {
  let failed = false;
  const steps = PROD_STEPS.map((name, i) => {
    let c;
    if (name === failAt) { failed = true; c = "failure"; }
    else if (name === "Report failed phase") c = failed ? "success" : "skipped";
    else if (failed && !/^(Post Run|Complete job)/.test(name)) c = "skipped";
    else c = skip.includes(name) ? "skipped" : "success";
    return { number: i + 1, name, status: "completed", conclusion: c };
  });
  return { name: "Production upload (credentialed)", status: "completed", conclusion, steps };
}
const pj = (name, conclusion) => ({ name, status: "completed", conclusion, steps: [] });
const pagesJobs = (o = {}) => {
  const base = { build: pj("Build site", "success"), intent: pj("Preview intent", "skipped"), parity: pj("Parity with Jekyll output", "success"),
    production: prodJob("success"), preview: pj("Preview upload (credentialed)", "skipped"), vprev: pj("Verify preview", "skipped"), verify: pj("Verify production", "success"), ...o };
  return Object.values(base).filter(Boolean);
};
const pRuns = [49263820463, 49277557274, 49266282015, 49263247562, 49266305229, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010]
  .map((id) => ({ id, head_sha: String(id), event: "push", status: "completed", conclusion: id === 49263820463 ? "success" : "failure" }));
pRuns.find((r) => r.id === 1005).conclusion = "cancelled";
pRuns.push({ id: 1011, head_sha: "x", event: "push", status: "in_progress", conclusion: null }, { id: 1012, head_sha: "y", event: "push", status: "completed", conclusion: "success" });
const legacy = () => pagesJobs({ production: prodJob("failure", { failAt: "Pre-upload — still the current main" }), verify: pj("Verify production", "skipped") });
const PG = pagesOutcomes(pRuns, {
  49263820463: pagesJobs(),
  49277557274: legacy(), 49266282015: legacy(), 49263247562: legacy(),
  49266305229: pagesJobs({ verify: { ...pj("Verify production", "failure"), steps: [{ name: "Verification — immutable release URL", conclusion: "failure" }] } }),
  // post-patch: early superseded
  1001: pagesJobs({ current: pj("Still the current main", "success"), production: pj("Production upload (credentialed)", "skipped"), verify: pj("Verify production", "skipped"), result: pj("Pages result", "success") }),
  // post-patch: late superseded (credential and upload skipped by their `if:`)
  1002: pagesJobs({ current: pj("Still the current main", "success"), production: prodJob("success", { skip: ["Pre-upload — credential present", "Upload to Pages (production branch)"] }), verify: pj("Verify production", "skipped") }),
  // the production environment holds no token
  1003: pagesJobs({ production: prodJob("failure", { failAt: "Pre-upload — credential present" }), verify: pj("Verify production", "skipped") }),
  // the upload itself failed
  1004: pagesJobs({ production: prodJob("failure", { failAt: "Upload to Pages (production branch)" }), verify: pj("Verify production", "skipped") }),
  // cancelled by its concurrency group before any job started
  1005: [],
  1006: pagesJobs({ build: pj("Build site", "failure"), parity: pj("Parity with Jekyll output", "skipped"), production: pj("Production upload (credentialed)", "skipped"), verify: pj("Verify production", "skipped") }),
  1007: pagesJobs({ current: pj("Still the current main", "failure"), production: pj("Production upload (credentialed)", "skipped"), verify: pj("Verify production", "skipped") }),
  1008: pagesJobs({ production: prodJob("failure", { failAt: "Pre-upload — the downloaded tree is the verified build" }), verify: pj("Verify production", "skipped") }),
  1009: pagesJobs({ production: prodJob("cancelled"), verify: pj("Verify production", "skipped") }),
  1010: pagesJobs({ current: pj("Still the current main", "success") }),
  1011: [pj("Build site", null)],
  // 1012: jobs unread
});
const prow = (id) => PG.rows.find((r) => r.run_id === id);
// Runs after the Jekyll retirement (#79) have no parity job.
{
  const PG2 = pagesOutcomes([{ id: 2001, head_sha: "z", event: "push", status: "completed", conclusion: "success" },
    { id: 2002, head_sha: "w", event: "push", status: "completed", conclusion: "failure" }], {
    2001: pagesJobs({ parity: null }),
    2002: pagesJobs({ parity: pj("Parity with Jekyll output", "failure"), production: pj("Production upload (credentialed)", "skipped"), verify: pj("Verify production", "skipped") }),
  });
  const r1 = PG2.rows.find((r) => r.run_id === 2001), r2 = PG2.rows.find((r) => r.run_id === 2002);
  check("pages: a run with no parity job (Jekyll retired) is judged on build alone and is published", r1.outcome === "published", r1);
  check("pages: a run whose parity job failed is still not-published", r2.outcome === "not-published" && /Parity/.test(r2.why), r2);
}
check("pages: run 49263820463 (upload and verify green) is published", prow(49263820463).outcome === "published", prow(49263820463));
check("pages: runs 49277557274, 49266282015, 49263247562 (failed at \"Pre-upload — still the current main\") are superseded, marked legacy, not failed",
  [49277557274, 49266282015, 49263247562].every((id) => prow(id).outcome === "superseded" && prow(id).legacy === true), [49277557274, 49266282015, 49263247562].map(prow));
check("pages: run 49266305229 (uploaded, verification failed) is failed", prow(49266305229).outcome === "failed" && /Verify production failure/.test(prow(49266305229).why), prow(49266305229));
check("pages: early superseded (current green, production skipped) is superseded", prow(1001).outcome === "superseded" && /early/.test(prow(1001).why), prow(1001));
check("pages: late superseded (production green, upload step skipped, verify skipped) is superseded, not published or failed", prow(1002).outcome === "superseded" && /late/.test(prow(1002).why), prow(1002));
check("pages: a missing production token is not-published (nothing was sent)", prow(1003).outcome === "not-published" && /credential present/.test(prow(1003).why), prow(1003));
check("pages: a failed upload step is failed", prow(1004).outcome === "failed", prow(1004));
check("pages: a run cancelled before any job is not-published", prow(1005).outcome === "not-published" && /cancelled/.test(prow(1005).why), prow(1005));
check("pages: a failed build is not-published; an unreadable head (early check failed) is not-published",
  prow(1006).outcome === "not-published" && prow(1007).outcome === "not-published" && /could not be read/.test(prow(1007).why), [prow(1006), prow(1007)]);
check("pages: an artifact mismatch before upload is not-published", prow(1008).outcome === "not-published", prow(1008));
check("pages: a cancelled production job is failed (the upload may have started), never not-published", prow(1009).outcome === "failed", prow(1009));
check("pages: post-patch published (current, production, verify green) is published", prow(1010).outcome === "published", prow(1010));
check("pages: an in-progress run is pending and a run whose jobs could not be read is unread; neither is counted as an outcome",
  prow(1011).outcome === "pending" && prow(1012).outcome === "jobs-unread" && PG.pending === 1 && PG.unread === 1, [prow(1011), prow(1012)]);
check("pages: counts", PG.runs === 17 && PG.published === 2 && PG.superseded === 5 && PG.not_published === 5 && PG.failed === 3, PG);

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
  /\| deploy\.yml \| 4\/5 \| 0\.5 \| 0\.25 \| 0 \| 60 \| 60 \| 10 \| 0.333 \|/.test(md) && /2 of 6 run\(s\) skipped publishing, 2 ran, 1 cancelled before any job, 1 unread/.test(md) && /`coverage-inventory`: 2 run/.test(md) && /Verified releases:\*\* 2/.test(md), md);

{
  const BP = buildBaseline({ repo: "o/n", branch: "main", workflows: {}, deploy: null, pages: PG, suites: null, records: R0, at: "2026-12-14T12:00:00Z" });
  const mdp = summaryMarkdown(BP);
  check("summary: one Pages line with published, superseded, not published and failed", BP.pages === PG &&
    /\*\*Pages \(push\):\*\* 2 published, 5 superseded, 5 not published, 3 failed of 17 run\(s\), 1 pending, 1 unread\./.test(mdp), mdp);
  check("summary: no Pages line and no pages key when Pages was not read", !("pages" in B) && !/Pages \(push\)/.test(md));
}

// #576: retries, overlapping jobs, workflow-local sampling and real CLI wiring.
{
  const rerun = { ...runs[0], run_attempt: 2, head_branch: "feature", event: "pull_request", head_sha: "abc" };
  const first = { 1: { ...runs[0], conclusion: "failure" } };
  check("first attempt: a success on attempt 2 retains its first failure", firstAttempt([rerun], first).success_rate === 0);
  check("first attempt: an unreadable attempt 1 is unknown", firstAttempt([rerun]).success_rate === null && firstAttempt([rerun]).unknown === 1);
  const jobs = [
    { conclusion: "success", started_at: t(5), completed_at: t(20) },
    { conclusion: "success", started_at: t(10), completed_at: t(30) },
    { conclusion: "success", started_at: t(40), completed_at: t(50) },
    { conclusion: "skipped", started_at: t(100), completed_at: t(-5885) },
    { conclusion: "failure", started_at: t(55), completed_at: t(54) },
  ];
  const timing = jobTiming(jobs, rerun);
  check("timing: union of parallel jobs, gaps separate, skipped negative duration ignored", timing.execution_s === 35 && timing.wait_s === 25, timing);
  check("timing: unreadable jobs give unknown time", jobTiming(null, rerun).execution_s === null);
  const rows = runRows("tests.yml", [rerun], { 1: jobs }, first);
  check("rows: workflow, branch, event, SHA, id, attempt and timing kept", rows[0].workflow === "tests.yml" && rows[0].head_sha === "abc" && rows[0].branch === "feature" && rows[0].event === "pull_request" && rows[0].run_id === 1 && rows[0].run_attempt === 2 && rows[0].first_attempt_conclusion === "failure" && rows[0].wait_s === 25, rows);
  const failures = (count, offset) => Array.from({ length: count }, (_, i) => ({ ...runs[1], id: offset + i, created_at: t(i) }));
  const runsBy = { "deploy.yml": failures(12, 100), "tests.yml": failures(4, 200) };
  const sampled = sampleFailures(runsBy, 10);
  check("sampling: 12 deploy failures never starve 4 test failures; newest first", sampled.selected.length === 14 && sampled.selected[0].run.id === 111 && sampled.selected[10].run.id === 203 && sampled.not_sampled.map((r) => r.run_id).join() === "101,100", sampled);
  const jobsBy = Object.fromEntries(Object.values(runsBy).flat().map((r) => [r.id, [{ id: r.id, conclusion: "failure" }]]));
  const requested = [];
  const report = await failureLogs(runsBy, 10, jobsBy, async (url) => {
    requested.push(url);
    if (url.includes("/203/")) throw new Error("HTTP 410: expired");
    return url.includes("/2") ? "── site-build  build\nFAIL  route manifest" : "unrelated failure";
  });
  check("logs: sampled test failure reaches failing-suite frequency", report.frequency[0]?.suite === "site-build" && report.frequency[0].runs === 3, report);
  check("logs: requested/read, unsampled and expired run ids explicit", report.requested === 14 && report.read === 13 && report.unreadable[0].run_id === 203 && /410/.test(report.unreadable[0].reason) && report.not_sampled.length === 2 && requested.length === 14, report);
  const markdown = summaryMarkdown(buildBaseline({ repo: "o/n", branch: "feature", event: "pull_request", workflows: { "tests.yml": summarizeRuns([rerun], first) }, runs: rows, suites: report }));
  check("markdown names coverage, run identity, successful duration and gaps", /branch feature, event pull_request, workflows tests.yml/.test(markdown) && /abc \| 1 \| 2/.test(markdown) && /Not sampled: deploy.yml run 101/.test(markdown) && /Unreadable: tests.yml run 203/.test(markdown) && /Success median/.test(markdown), markdown);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ci-baseline-"));
  try {
    const stub = path.join(tmp, "api.mjs"), output = path.join(tmp, "out.json");
    fs.writeFileSync(stub, `const run = ${JSON.stringify(rerun)}; const jobs = ${JSON.stringify(jobs)};
      globalThis.fetch = async (url) => {
        const u = new URL(url);
        let body;
        if (u.pathname.endsWith('/runs')) {
          if (u.searchParams.get('branch') !== 'feature' || u.searchParams.get('event') !== 'pull_request') throw new Error('selection lost');
          body = { workflow_runs: [run] };
        } else if (u.pathname.endsWith('/jobs')) body = { jobs };
        else if (u.pathname.endsWith('/attempts/1')) body = { ...run, status: 'completed', conclusion: 'failure' };
        else throw new Error('unexpected ' + url);
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      };`);
    const cli = spawnSync(process.execPath, ["--import", stub, "scripts/ci-baseline.mjs", "--repo", "o/n", "--branch", "feature", "--event", "pull_request", "--out", output], { encoding: "utf8" });
    const out = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output)) : {};
    check("CLI: schema 2 includes Pages/security by default, PR selection, retry and job timing", cli.status === 0 && out.schema === 2 && Object.keys(out.workflows).length === 4 && out.workflows["security-quality.yml"]?.first_attempt.success_rate === 0 && out.workflows["pages.yml"] && Object.keys(out.groups).includes("tests.yml (feature, pull_request)") && out.runs.every((r) => r.wait_s === 25), { stderr: cli.stderr, out });
    for (const args of [["--limit", "0"], ["--limit", "101"], ["--logs", "-1"], ["--logs", "abc"]]) {
      const bad = spawnSync(process.execPath, ["scripts/ci-baseline.mjs", "--repo", "o/n", ...args], { encoding: "utf8" });
      check(`CLI: rejects invalid sample budget ${args.join(" ")}`, bad.status === 2 && /usage:/.test(bad.stderr), bad.stderr);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
