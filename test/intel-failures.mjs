// INT-010 (#1078): failure records — conclusions, retries, cancellations,
// skipped jobs, missing artifacts, redaction and fingerprints.
//
// Offline; node built-ins only; synthetic fixtures in
// test/fixtures/intel-failures/runs.json (made-up ids, example-org repo, fake
// credentials). Positive cases check what is recorded; negative cases check
// what is refused or never produced.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTRACT, SCHEMA_VERSION, normalizeConclusion, runOutcome, redact, normalizeMessage, fingerprint,
  failuresFromLog, captureRun, validateRecord, parseJsonl, toJsonl,
} from "../tools/intel/lib/failures.mjs";
import { report } from "./lib/run-summary.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const { scenarios } = JSON.parse(read("test/fixtures/intel-failures/runs.json"));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 600)}` : ""}`);
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const cap = (name) => captureRun(clone(scenarios[name]));
const ofKind = (recs, k) => recs.filter((r) => r.kind === k);
const outcome = (recs) => ofKind(recs, "ci.run-outcome")[0];

// ── conclusions ─────────────────────────────────────────────────────────────
for (const [gh, ours] of Object.entries(CONTRACT.conclusions.map)) {
  check(`conclusion ${gh} → ${ours}`, normalizeConclusion("completed", gh) === ours);
}
check("an in-progress or queued run is incomplete, never passed", normalizeConclusion("in_progress", null) === "incomplete" && normalizeConclusion("queued", null) === "incomplete");
check("a completed run with no conclusion is unknown", normalizeConclusion("completed", null) === "unknown");
check("an unrecognised conclusion is unknown, never coerced", normalizeConclusion("completed", "exploded") === "unknown" && normalizeConclusion("completed", "Success") === "unknown");
check("outcome: one passing attempt", runOutcome(["passed"]) === "passed_first_attempt");
check("outcome: passed on a later attempt", runOutcome(["failed", "cancelled", "passed"]) === "passed_after_retry");
check("outcome: failed on every attempt", runOutcome(["failed", "failed"]) === "failed");
check("outcome: the last attempt decides cancelled and timed_out", runOutcome(["passed", "cancelled"]) === "cancelled" && runOutcome(["timed_out"]) === "timed_out");
check("outcome: no attempts is unknown", runOutcome([]) === "unknown");

// ── retry ───────────────────────────────────────────────────────────────────
{
  const { records, problems } = cap("retry");
  const o = outcome(records);
  check("retry: no problems", problems.length === 0, problems);
  check("retry: outcome passed_after_retry, retried, 2 attempts", o.outcome === "passed_after_retry" && o.retried === true && o.attempts === 2, o);
  check("retry: attempt conclusions are failed then passed", JSON.stringify(o.attempt_conclusions) === '["failed","passed"]', o.attempt_conclusions);
  const at = ofKind(records, "ci.attempt");
  check("retry: attempt 2 is a retry of attempt 1; attempt 1 is a retry of nothing", at.find((a) => a.attempt === 1).retry_of === null && at.find((a) => a.attempt === 2).retry_of === 1);
  check("retry: attempt times come from each attempt, not the run", at.find((a) => a.attempt === 1).started_at === "2026-12-18T10:00:00Z" && at.find((a) => a.attempt === 2).started_at === "2026-12-18T10:30:00Z");
  const f = ofKind(records, "ci.failure");
  check("retry: one failure, on attempt 1, for the failing suite", f.length === 1 && f[0].attempt === 1 && f[0].suite === "changelog" && f[0].failure_kind === "test-suite", f);
  check("retry: the message is the run-summary first failing check", f[0].message === "_changelog/ on this checkout validates (took 412ms)" && f[0].message_source === "suite-summary", f[0].message);
  check("retry: root_cause is null", f[0].root_cause === null);
  check("retry: the failed step is named", f[0].step_name === "Run npm test");
  check("retry: 4 job records across both attempts", ofKind(records, "ci.job").length === 4);
  check("retry: every id is unique", new Set(records.map((r) => r.id)).size === records.length);
}

// ── fingerprints ────────────────────────────────────────────────────────────
{
  const fp = (name) => ofKind(cap(name).records, "ci.failure")[0].fingerprint;
  const a = fp("retry"), b = fp("same_failure_other_run");
  check("fingerprint: the same failure in another run, at another time, with another duration and SHA, matches", a === b, [a, b]);
  check("fingerprint: the same message in another suite differs", a !== fp("other_suite_same_message"));
  check("fingerprint: another assertion in the same suite differs", a !== fp("same_suite_other_assertion"));
  check("fingerprint: assertion numbers are kept (expected 1 found 2 ≠ expected 1 found 3)", fp("same_suite_other_assertion") !== fp("same_suite_other_number"));
  const basis = { workflow_path: ".github/workflows/tests.yml", job_name: "Tests", step_name: "Run npm test", kind: "test-suite", suite: "x", message: "boom" };
  check("fingerprint: another job differs", fingerprint(basis).fingerprint !== fingerprint({ ...basis, job_name: "Build" }).fingerprint);
  check("fingerprint: another workflow differs", fingerprint(basis).fingerprint !== fingerprint({ ...basis, workflow_path: ".github/workflows/ci.yml" }).fingerprint);
  check("fingerprint: another step differs", fingerprint(basis).fingerprint !== fingerprint({ ...basis, step_name: "Build" }).fingerprint);
  check("fingerprint: is fp1:<sha256>", /^fp1:[0-9a-f]{64}$/.test(fingerprint(basis).fingerprint));
  check("normalise: times, durations, SHAs, UUIDs, run URLs, temp paths and local ports are removed",
    normalizeMessage("at 2026-12-18T10:00:00.123Z took 12ms (1.5 s) sha deadbeef1234 id 123e4567-e89b-12d3-a456-426614174000 https://github.com/o/r/actions/runs/123/job/456 /tmp/abc/def.json http://127.0.0.1:8787/x 10:11:12")
      === "at <time> took <duration> (<duration>) sha <sha> id <uuid> https://github.com/o/r/actions/runs/<id> <tmp> http://127.0.0.1:<port>/x <time>",
    normalizeMessage("at 2026-12-18T10:00:00.123Z took 12ms (1.5 s) sha deadbeef1234 id 123e4567-e89b-12d3-a456-426614174000 https://github.com/o/r/actions/runs/123/job/456 /tmp/abc/def.json http://127.0.0.1:8787/x 10:11:12"));
  check("normalise: plain numbers, words and decimal words stay", normalizeMessage("expected 3 got 4 at line 12; decade facade") === "expected 3 got 4 at line 12; decade facade");
}

// ── cancellations and skipped jobs ──────────────────────────────────────────
{
  const { records, problems } = cap("cancelled");
  const o = outcome(records);
  check("cancelled: outcome cancelled, no problems", o.outcome === "cancelled" && problems.length === 0, [o.outcome, problems]);
  check("cancelled: no failure record and no fingerprint for a cancellation", ofKind(records, "ci.failure").length === 0);
  const jobs = ofKind(records, "ci.job");
  check("cancelled: the cancelled and the skipped job are recorded as such", jobs.some((j) => j.conclusion === "cancelled") && jobs.some((j) => j.conclusion === "skipped"));
  check("cancelled: the expected artifact it never uploaded is absent", JSON.stringify(o.missing_artifacts) === '[{"name":"run-summary","state":"absent"}]', o.missing_artifacts);
  const at = ofKind(records, "ci.attempt")[0];
  check("cancelled: attempt counts jobs by conclusion", at.jobs_total === 2 && at.jobs_by_conclusion.cancelled === 1 && at.jobs_by_conclusion.skipped === 1, at.jobs_by_conclusion);
}
{
  const { records } = cap("skipped_jobs");
  check("skipped jobs: outcome passed_first_attempt", outcome(records).outcome === "passed_first_attempt");
  check("skipped jobs: two skipped job records, no failures", ofKind(records, "ci.job").filter((j) => j.conclusion === "skipped").length === 2 && ofKind(records, "ci.failure").length === 0);
  check("skipped jobs: nothing missing", outcome(records).missing_artifacts.length === 0);
}

// ── missing artifacts ───────────────────────────────────────────────────────
{
  const m = outcome(cap("missing_artifacts").records).missing_artifacts;
  check("artifacts: an expired one is expired, an unlisted one is absent, a present one is not listed",
    JSON.stringify(m) === '[{"name":"run-summary","state":"expired"},{"name":"release-record","state":"absent"}]', m);
  const u = outcome(cap("listing_unread").records).missing_artifacts;
  check("artifacts: an unread listing makes each expected artifact unknown with a reason, never present",
    u.length === 1 && u[0].state === "unknown" && /not read/.test(u[0].reason), u);
}

// ── no invented root causes ─────────────────────────────────────────────────
{
  const { records, problems } = cap("timed_out_no_log");
  const f = ofKind(records, "ci.failure");
  check("timed out, no log: outcome timed_out", outcome(records).outcome === "timed_out");
  check("timed out, no log: one conclusion-only failure with message null and source none",
    f.length === 1 && f[0].failure_kind === "conclusion-only" && f[0].message === null && f[0].message_source === "none" && f[0].suite === null, f);
  check("timed out, no log: root_cause null, the job and step kept, no fingerprint", f[0].root_cause === null && f[0].fingerprint === null && f[0].fingerprint_basis.step_name === "Run npm test" && problems.length === 0);
  const g = ofKind(cap("generic_error_only").records, "ci.failure");
  check("only the generic exit-code error: it is kept as an error annotation, not dressed up", g.length === 1 && g[0].message === "Process completed with exit code 2." && g[0].failure_kind === "error-annotation", g);
  check("log reader: a specific ##[error] beats the generic exit-code line",
    failuresFromLog("##[error]Process completed with exit code 1.\n##[error]Tests failed in x").map((x) => x.message).join() === "Tests failed in x");
  check("log reader: two FAILED suites give two failures",
    failuresFromLog("  FAILED  a  1/2\n          first failing check: one\n  FAILED  b  3/4\n          first failing check: two").map((x) => `${x.suite}:${x.message}`).join() === "a:one,b:two");
  const generic = captureRun({ ...clone(scenarios.generic_error_only) }).records.find((r) => r.kind === "ci.failure");
  check("only an exit code: no fingerprint, so unrelated failures are not grouped", generic.fingerprint === null);
  check("refused: a fingerprint on a message that says nothing, and none on one that does",
    validateRecord({ ...generic, fingerprint: `fp1:${"a".repeat(64)}` }).some((p) => /does not say why/.test(p)) && validateRecord({ ...ofKind(cap("retry").records, "ci.failure")[0], fingerprint: null }).some((p) => /does not say why/.test(p)));
  // Read back what the runner's own summary prints (test/lib/run-summary.mjs).
  const printed = [], log = (s) => printed.push(s);
  report([
    { name: "a", code: 1, status: "failed", passed: 1, total: 2, firstFailure: "one", refused: 3 },
    { name: "b", code: 1, signal: "SIGKILL", timedOut: true, status: "failed", passed: null, total: null, reason: null },
    { name: "c", code: 0, status: "incomplete", passed: 0, total: 0, reason: "exit 0 with a total of zero checks" },
    { name: "d", code: 7, status: "failed", passed: null, total: null, reason: "exit code 7" },
  ], { env: {}, log });
  const said = failuresFromLog(printed.join("\n")).map((x) => `${x.suite}:${x.message}`);
  check("log reader: reads every failed and incomplete suite the runner prints", said.join("|") === "a:one|b:b no count printed signal SIGKILL timed out|d:exit code 7|c:exit 0 with a total of zero checks", said);
  const s = clone(scenarios.retry);
  s.logsByJob["501"] = printed.join("\n");
  const keyed = ofKind(captureRun(s).records, "ci.failure").map((x) => x.fingerprint !== null);
  check("a suite that only gave counts or an exit code has no fingerprint", JSON.stringify(keyed) === "[true,false,false,true]", keyed);
  const unread = clone(scenarios.retry);
  delete unread.jobsByAttempt["1"];
  const ur = captureRun(unread);
  check("jobs that were not supplied are reported, never counted as none", ur.problems.some((p) => /jobs of attempt 1 not supplied/.test(p)) && ofKind(ur.records, "ci.attempt").find((x) => x.attempt === 1).jobs_total === null && ur.records.every((x) => validateRecord(x).length === 0), ur.problems);
  check("log reader: no log gives nothing", failuresFromLog(null).length === 0 && failuresFromLog("").length === 0);
  check("every failure record in every scenario has root_cause null",
    Object.keys(scenarios).flatMap((s) => ofKind(cap(s).records, "ci.failure")).every((f) => f.root_cause === null));
}

// ── infrastructure, in progress, unknown ────────────────────────────────────
{
  check("startup_failure: outcome infrastructure", outcome(cap("startup_failure").records).outcome === "infrastructure");
  const ip = cap("in_progress");
  check("in progress: outcome incomplete, job incomplete, no failures",
    outcome(ip.records).outcome === "incomplete" && ofKind(ip.records, "ci.job")[0].conclusion === "incomplete" && ofKind(ip.records, "ci.failure").length === 0);
  const uk = cap("unknown_conclusion");
  check("unknown conclusion: outcome unknown, never passed", outcome(uk.records).outcome === "unknown");
  check("unknown conclusion: reported for the attempt and the job", uk.problems.filter((p) => /exploded/.test(p)).length === 2, uk.problems);
  const ma = cap("missing_attempt");
  check("missing attempts: reported, recorded unknown, outcome still passed_after_retry",
    ma.problems.length === 2 && JSON.stringify(outcome(ma.records).attempt_conclusions) === '["unknown","unknown","passed"]' && outcome(ma.records).outcome === "passed_after_retry", [ma.problems, outcome(ma.records)]);
}

// ── redaction ───────────────────────────────────────────────────────────────
{
  const { records } = cap("secrets_in_log");
  const jsonl = toJsonl(records);
  const secrets = ["abcdefghijklmnopqrstuvwxyz0123456789", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123", "hunter2pass", "owner@example.test", "sk-live-1234567890", "AKIAABCDEFGHIJKLMNOP"];
  const leaked = secrets.filter((s) => jsonl.includes(s));
  check("redaction: no fixture secret appears anywhere in the output", leaked.length === 0, leaked);
  const f = ofKind(records, "ci.failure")[0];
  check("redaction: the count is recorded", f.redactions >= 6, f.redactions);
  check("redaction: the message keeps its non-secret text", /^Upload failed: Authorization: Bearer \[REDACTED:bearer\]/.test(f.message) && f.message.includes("deployer:[REDACTED") === false, f.message);
  const cases = {
    "github-token": "github_pat_11ABCDEFGHIJKLMNOPQRSTUV_xyz",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "private-key": "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
    "slack-token": "xoxb-1234567890-abcdefghij",
    assignment: "CLIENT_SECRET=abcd1234efgh",
  };
  for (const [label, s] of Object.entries(cases)) {
    const r = redact(`x ${s} y`);
    check(`redaction: ${label}`, !r.text.includes(s) && r.labels.includes(label), r);
  }
  // CI24-05, the Wave 14 fixture: underscores inside the token, no assignment around it.
  const fake = ["ghp", "FAKE_WAVE14_TOKEN_1234567890"].join("_");
  check("redaction: the CI24-05 fixture token does not survive", !redact(`log line ${fake} end`).text.includes("WAVE14"), redact(`log line ${fake} end`));
  for (const [label, s] of [["stripe-key", ["sk", "live", "0123456789abcdefABCD"].join("_")], ["google-key", "AI" + "za" + "A1b2C".repeat(7)], ["npm-token", ["npm", "a1B2c3".repeat(6)].join("_")]]) {
    const r = redact(`x ${s} y`);
    check(`redaction: ${label}`, !r.text.includes(s) && r.labels.includes(label), r);
  }
  const key = "A1b2C3d4".repeat(4), address = ["person", "example.com"].join("@");
  for (const [label, s, secret] of [
    ["a quoted value with spaces", 'password: "correct horse battery"', "horse"], ["an sk- key", `key sk-ant-${key}`, key],
    ["a key in a URL path", `POST https://rpc.example.com/v2/${key} failed`, key], ["a public address", "refused by 8.8.4.4", "8.8.4.4"],
  ]) check(`redaction: ${label}`, !redact(s).text.includes(secret) && redact(s).count > 0, redact(s));
  const url = `https://example.com/o/r/commit/${"0a".repeat(20)} and https://example.com/docs/how-to-read-the-2026-report-pages`;
  check("redaction: a commit or a page in a URL is untouched", redact(url).text === url, redact(url));
  const sc2 = clone(scenarios.retry);
  sc2.run.head_branch = `fix/${address}`;
  for (const js of Object.values(sc2.jobsByAttempt)) for (const j of js) { j.name = `${j.name} ${address}`; for (const st of j.steps ?? []) st.name = `${st.name} ${address}`; }
  check("redaction: branch, job and step names are redacted too", !toJsonl(captureRun(sc2).records).includes(address));
  const clean = "expected 3 got 4; commit deadbeef1234 at line 12";
  check("redaction: ordinary text, numbers and SHAs are untouched", redact(clean).text === clean && redact(clean).count === 0);
  check("redaction: null stays null", redact(null).text === null);
  const long = cap("retry");
  const rec = clone(scenarios.retry);
  rec.logsByJob["501"] = `  FAILED  changelog  1/2\n          first failing check: ${"x".repeat(2000)}`;
  const lf = ofKind(captureRun(rec).records, "ci.failure")[0];
  check(`redaction: messages are cut to ${CONTRACT.fingerprint.message_max_chars} characters`, lf.message.length === CONTRACT.fingerprint.message_max_chars && long.problems.length === 0);
}

// ── contract validation ─────────────────────────────────────────────────────
{
  const all = Object.keys(scenarios).flatMap((s) => cap(s).records);
  check(`every captured record validates (${all.length} records, ${Object.keys(scenarios).length} scenarios)`, all.every((r) => validateRecord(r).length === 0), all.map((r) => [r.id, validateRecord(r)]).filter(([, p]) => p.length));
  check("every kind in the contract is produced", Object.keys(CONTRACT.kinds).every((k) => all.some((r) => r.kind === k)));
  const f = clone(all.find((r) => r.kind === "ci.failure"));
  const bad = (mut) => { const r = clone(f); mut(r); return validateRecord(r); };
  check("refused: unknown schema version", bad((r) => { r.schema_version = "intel.failure-records/2.0.0"; }).some((p) => /schema_version/.test(p)));
  check("refused: unknown kind", validateRecord({ ...f, kind: "ci.guess" }).some((p) => /unknown kind/.test(p)));
  check("refused: missing provenance", bad((r) => { delete r.provenance; }).some((p) => /missing provenance/.test(p)));
  check("refused: provenance without repo", bad((r) => { delete r.provenance.repo; }).some((p) => /provenance.repo/.test(p)));
  check("refused: provenance from another source", bad((r) => { r.provenance.source = "artifact"; }).some((p) => /provenance.source/.test(p)));
  check("refused: provenance time not ISO UTC", bad((r) => { r.provenance.fetched_at = "yesterday"; }).some((p) => /fetched_at/.test(p)));
  check("refused: unknown field", bad((r) => { r.guess = 1; }).some((p) => /unknown field guess/.test(p)));
  check("refused: unknown provenance field", bad((r) => { r.provenance.token = "x"; }).some((p) => /provenance.token/.test(p)));
  check("refused: a root cause", bad((r) => { r.root_cause = "flaky network"; }).some((p) => /root_cause/.test(p)));
  check("refused: a malformed fingerprint", bad((r) => { r.fingerprint = "abc"; }).some((p) => /fingerprint/.test(p)));
  check("refused: an over-long message", bad((r) => { r.message = "x".repeat(501); }).some((p) => /longer/.test(p)));
  check("refused: a message with source none", bad((r) => { r.message_source = "none"; }).some((p) => /source none/.test(p)));
  check("refused: a missing required field", bad((r) => { delete r.job_id; }).some((p) => /missing job_id/.test(p)));
  check("refused: a wrong type", bad((r) => { r.attempt = "1"; }).some((p) => /attempt is not integer/.test(p)));
  const o = clone(all.find((r) => r.kind === "ci.run-outcome"));
  o.missing_artifacts = [{ name: "x", state: "present" }];
  check("refused: a present artifact listed as missing", validateRecord(o).some((p) => /missing_artifacts/.test(p)));
  check("refused: a non-object", validateRecord(null).length === 1 && validateRecord([]).length === 1);
  const text = toJsonl(all);
  const back = parseJsonl(text);
  check("JSONL: round trip keeps every record and finds no problem", back.problems.length === 0 && back.records.length === all.length && toJsonl(back.records) === text);
  const broken = parseJsonl(`${JSON.stringify(all[0])}\n{not json\n${JSON.stringify({ ...all[0], schema_version: "x/9" })}\n`);
  check("JSONL: a malformed line and an unknown version are refused with their line numbers",
    broken.records.length === 1 && broken.problems.some((p) => /^line 2: not JSON/.test(p)) && broken.problems.some((p) => /^line 3: .*schema_version/.test(p)), broken.problems);
  check("capture is deterministic", toJsonl(cap("retry").records) === toJsonl(cap("retry").records));
  check("records carry the contract version", all.every((r) => r.schema_version === SCHEMA_VERSION) && SCHEMA_VERSION === "intel.failure-records/1.2.0");
}

// ── joins to INT-007 records (#1075) ────────────────────────────────────────
{
  const { record } = await import("../tools/intel/ci/schema.mjs");
  const { ciRunId, ciAttemptId } = await import("../tools/intel/lib/ci-join.mjs");
  const { records } = cap("retry");
  const outcome = records.find((r) => r.kind === "ci.run-outcome");
  // What INT-007's emitter writes for the same run, built with its own record().
  const run7 = record("run", { repository: outcome.repo, run_id: String(outcome.run_id), workflow: "Tests", commit: outcome.head_sha, event: "push" });
  check("INT-007 join: ci_run is the id INT-007 gives the same run", outcome.ci_run === run7.id, [outcome.ci_run, run7.id]);
  const attempts = records.filter((r) => r.kind === "ci.attempt");
  const att7 = (n) => record("attempt", { run: run7.id, attempt: n, started_at: "2026-12-01T00:00:00Z", finished_at: null, conclusion: "failure" }).id;
  check("INT-007 join: every ci.attempt carries the id INT-007 gives that attempt", attempts.length >= 2 && attempts.every((a) => a.ci_attempt === att7(a.attempt)), attempts.map((a) => a.ci_attempt));
  check("INT-007 join: jobs and failures carry their attempt's INT-007 id", records.filter((r) => r.kind === "ci.job" || r.kind === "ci.failure").every((r) => r.ci_attempt === ciAttemptId(r.repo, r.run_id, r.attempt)));
  check("INT-007 join: attempts of one run differ, runs of two repositories differ",
    ciAttemptId("o/r", 1, 1) !== ciAttemptId("o/r", 1, 2) && ciRunId("o/r", 1) !== ciRunId("o/s", 1) && /^run_[0-9a-f]{24}$/.test(ciRunId("o/r", 1)) && /^att_[0-9a-f]{24}$/.test(ciAttemptId("o/r", 1, 1)));
  const noJoin = { ...outcome }; delete noJoin.ci_run;
  check("INT-007 join: a run outcome without ci_run is refused", validateRecord(noJoin).some((p) => /ci_run/.test(p)));
}

// ── boundaries ──────────────────────────────────────────────────────────────
{
  const src = read("tools/intel/lib/failures.mjs");
  check("the library makes no network call and runs nothing", !/\bfetch\(|node:https?|node:child_process|\beval\(|new Function|import\(/.test(src));
  const fixtures = read("test/fixtures/intel-failures/runs.json");
  check("fixtures name only the example repository", !/DeFiScoring/i.test(fixtures));
  check("the contract is provisional and owned by #1078", CONTRACT.status === "provisional" && CONTRACT.issue === 1078);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
