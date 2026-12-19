// Synthetic CI intelligence artifacts for the INT-007/008/009 tests. No real
// run, repository data or credential: fixed ids, a fixed commit and fixed times.
import { record, testKey, assertionKey } from "../../../tools/intel/ci/schema.mjs";

export const COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const REPO = "example/ci-fixture";

/** A valid artifact: one run, one attempt, one job, a passing and a failing test. */
export function validRecords({ repository = REPO, commit = COMMIT, run_id = "1001", event = "pull_request", trust = "untrusted-pull-request" } = {}) {
  const prv = record("provenance", {
    repository, commit, ref: "refs/pull/1/merge", event, source_trust: trust, run_id, run_attempt: 1, job: "test",
    workflow: "Tests", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T00:00:10Z",
  });
  const P = { provenance: prv.id };
  const run = record("run", { ...P, repository, run_id, workflow: "Tests", commit, event });
  const att = record("attempt", { ...P, run: run.id, attempt: 1, started_at: "2026-12-19T00:00:00Z", finished_at: "2026-12-19T00:00:09Z", conclusion: "failure" });
  const job = record("job", { ...P, attempt: att.id, name: "test", started_at: "2026-12-19T00:00:00Z", finished_at: "2026-12-19T00:00:09Z", conclusion: "failure", exit_code: 1 });
  const tkA = testKey({ repository, source_path: "test/alpha.mjs", suite: "alpha" });
  const tA = record("test", { ...P, job: job.id, key: tkA, suite: "alpha", source_path: "test/alpha.mjs", status: "passed", checks_passed: 2, checks_total: 2, duration_ms: 12.5, exit_code: 0, signal: null, reason: null });
  const a1 = record("assertion", { ...P, test: tA.id, key: assertionKey({ test_key: tkA, name: "adds", occurrence: 1 }), name: "adds", occurrence: 1, ordinal: 1, outcome: "passed", source_path: "test/alpha.mjs", source_line: 4, source_line_status: "found" });
  const a2 = record("assertion", { ...P, test: tA.id, key: assertionKey({ test_key: tkA, name: "adds", occurrence: 2 }), name: "adds", occurrence: 2, ordinal: 2, outcome: "passed", source_path: "test/alpha.mjs", source_line: null, source_line_status: "ambiguous" });
  const tkB = testKey({ repository, source_path: "test/beta.mjs", suite: "beta" });
  const tB = record("test", { ...P, job: job.id, key: tkB, suite: "beta", source_path: "test/beta.mjs", status: "failed", checks_passed: 0, checks_total: 1, duration_ms: 3, exit_code: 1, signal: null, reason: "exit code 1" });
  const b1 = record("assertion", { ...P, test: tB.id, key: assertionKey({ test_key: tkB, name: "rejects", occurrence: 1 }), name: "rejects", occurrence: 1, ordinal: 1, outcome: "failed", source_path: "test/beta.mjs", source_line: null, source_line_status: "not_resolved" });
  const f1 = record("failure", { ...P, test: tB.id, assertion: b1.id, ordinal: 1, kind: "assertion", message: "rejects", fingerprint: null });
  const cf = record("coverage", { ...P, job: job.id, scope: "file", path: "worker/lib/a.js", status: "measured", lines: { covered: 8, total: 10 }, branches: { covered: 1, total: 2 }, functions: { covered: 2, total: 2 } });
  const cn = record("coverage", { ...P, job: job.id, scope: "file", path: "worker/lib/b.js", status: "not_loaded", lines: null, branches: null, functions: null });
  const cr = record("coverage", { ...P, job: job.id, scope: "run", path: null, status: "measured", lines: { covered: 8, total: 10 }, branches: { covered: 1, total: 2 }, functions: { covered: 2, total: 2 } });
  const ex = record("execution", { ...P, job: job.id, node_version: "22.23.5", v8_version: "12.4.254.21-node.33", platform: "linux", arch: "x64", os_release: "6.8.0", runner_os: "Linux", runner_image: "ubuntu24/20261201.1", cpu_count: 4, tools: { npm: "10.9.4", wrangler: "4.173.1", esbuild: "0.28.2", playwright: "1.65.2" }, lockfile_sha256: "a".repeat(64), coverage: "enabled", coverage_method: "v8-precise", coverage_scope: "worker/" });
  return [prv, run, att, job, tA, a1, a2, tB, b1, f1, cf, cn, cr, ex];
}
export const jsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
