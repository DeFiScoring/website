// Synthetic INT-007 artifacts for the INT-037 fingerprint tests (#1105).
// Invented repositories, commits, run ids and times; no real run or credential.
import { record, testKey, assertionKey } from "../../../tools/intel/ci/schema.mjs";

export const REPO = "example/fingerprint-fixture";
export const OTHER_REPO = "example/other-fixture";
export const C1 = "1111111111111111111111111111111111111111";
export const C2 = "2222222222222222222222222222222222222222";
export const C3 = "3333333333333333333333333333333333333333";

/**
 * One artifact (one run attempt, one job). `tests` is a list of
 *   { suite, path, assertions: [{ name, outcome }], failures: [{ assertion: <index>|null, kind, message }] }
 * Assertion occurrences are numbered per name, as INT-007 requires.
 */
export function artifact({ repository = REPO, run_id, attempt = 1, commit = C1, event = "pull_request",
  trust = "untrusted-pull-request", tests, minute = 0 }) {
  const t0 = `2026-12-19T0${attempt}:${String(minute).padStart(2, "0")}:00Z`;
  const t1 = `2026-12-19T0${attempt}:${String(minute).padStart(2, "0")}:30Z`;
  const prv = record("provenance", {
    repository, commit, ref: event === "push" ? "refs/heads/main" : "refs/pull/7/merge", event, source_trust: trust,
    run_id, run_attempt: attempt, job: "test", workflow: "Tests",
    producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: t1,
  });
  const P = { provenance: prv.id };
  const anyFail = tests.some((t) => t.failures.length);
  const out = [prv];
  const run = record("run", { ...P, repository, run_id, workflow: "Tests", commit, event });
  const att = record("attempt", { ...P, run: run.id, attempt, started_at: t0, finished_at: t1, conclusion: anyFail ? "failure" : "success" });
  const job = record("job", { ...P, attempt: att.id, name: "test", started_at: t0, finished_at: t1, conclusion: anyFail ? "failure" : "success", exit_code: anyFail ? 1 : 0 });
  out.push(run, att, job);
  for (const t of tests) {
    const key = testKey({ repository, source_path: t.path, suite: t.suite });
    const failedChecks = t.assertions.filter((a) => a.outcome === "failed").length;
    const failed = t.failures.length > 0;
    const tr = record("test", { ...P, job: job.id, key, suite: t.suite, source_path: t.path, status: failed ? "failed" : "passed",
      checks_passed: t.assertions.length - failedChecks, checks_total: t.assertions.length, duration_ms: 5, exit_code: failed ? 1 : 0, signal: null, reason: failed ? "exit code 1" : null });
    out.push(tr);
    const occ = new Map();
    const asr = t.assertions.map((a, i) => {
      const n = (occ.get(a.name) || 0) + 1; occ.set(a.name, n);
      const r = record("assertion", { ...P, test: tr.id, key: assertionKey({ test_key: key, name: a.name, occurrence: n }), name: a.name,
        occurrence: n, ordinal: i + 1, outcome: a.outcome, source_path: t.path, source_line: a.line ?? null, source_line_status: a.line ? "found" : "not_resolved" });
      out.push(r);
      return r;
    });
    t.failures.forEach((f, i) => {
      out.push(record("failure", { ...P, test: tr.id, assertion: f.assertion == null ? null : asr[f.assertion].id, ordinal: i + 1, kind: f.kind, message: f.message, fingerprint: null }));
    });
  }
  return out;
}

export const jsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

// The beta suite: one failing assertion whose message carries run noise.
export const beta = (message = "rejects: expected 3 got 4 after 12ms at 2026-12-19T00:00:01Z (run /actions/runs/900/job/1)") => ({
  suite: "beta", path: "test/beta.mjs",
  assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects", outcome: "failed", line: 9 }],
  failures: [{ assertion: 1, kind: "assertion", message }],
});
export const alphaPass = () => ({ suite: "alpha", path: "test/alpha.mjs", assertions: [{ name: "adds", outcome: "passed" }], failures: [] });
