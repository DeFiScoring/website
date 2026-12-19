// Test-runner adapter for CI intelligence records (INT-008, #1076).
//
// test/run.mjs calls emitFromRunner() after it has printed its summary, when
// CI_INTEL_JSONL names a file. The records follow the INT-007 schemas
// (tools/intel/ci/schema.mjs): one provenance, run, attempt and job record,
// then per suite a test record, its assertion records (from the PASS/FAIL
// lines, in order) and a failure record per failing check or suite-level
// failure.
//
// The runner's exit code never depends on this: the artifact is validated
// before it is written, a problem is reported on stderr as one
// `ci-intel: ...` line, and nothing else changes. An artifact that would not
// validate is not written at all, so no consumer receives half a file.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { record, testKey, assertionKey, validateArtifact, LIMITS } from "./schema.mjs";
import { checkName } from "../../../test/lib/run-summary.mjs";

export const PRODUCER = Object.freeze({ name: "defi-test-runner", version: "1.0.0" });
const MSG = 500;

/** Provenance facts from the GitHub Actions environment, or a local run. */
export function provenanceFromEnv(env = process.env, { cwd = process.cwd(), now = new Date() } = {}) {
  const inActions = env.GITHUB_ACTIONS === "true";
  let commit = env.GITHUB_SHA;
  if (!commit) { try { commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { commit = null; } }
  const event = inActions ? (env.GITHUB_EVENT_NAME || "push") : "local";
  const ref = env.GITHUB_REF || null;
  const defaultRef = env.CI_INTEL_DEFAULT_REF || "refs/heads/main";
  const source_trust = !inActions ? "local"
    : event === "push" && ref === defaultRef ? "trusted-default-branch"
    : /^pull_request/.test(event) ? "untrusted-pull-request" : "untrusted-other";
  return {
    repository: env.GITHUB_REPOSITORY || env.CI_INTEL_REPOSITORY || "local/unknown",
    commit,
    ref,
    event,
    source_trust,
    run_id: inActions && env.GITHUB_RUN_ID ? env.GITHUB_RUN_ID : (env.CI_INTEL_LOCAL_RUN_ID || `local-${randomBytes(8).toString("hex")}`),
    run_attempt: Number(env.GITHUB_RUN_ATTEMPT || 1),
    job: env.GITHUB_JOB || "local",
    workflow: env.GITHUB_WORKFLOW || null,
    producer: { ...PRODUCER },
    produced_at: iso(now),
  };
}

const iso = (t) => new Date(t).toISOString();
// Absolute paths (POSIX, home-relative, Windows, file: URLs) become <path>:
// they say where a runner keeps files, not what failed.
// Absolute paths become <path>: file: URLs, ~/..., Windows drive paths, and
// POSIX paths under a filesystem root (home, tmp, runner work directories
// and the like). A URL path such as /api/v1/users is not a filesystem path
// and is kept.
const FS_ROOTS = "home|Users|root|tmp|private|var|opt|mnt|srv|usr|etc|proc|dev|Volumes|runner|github|__w|workspace|workspaces|build|app";
export const redactPaths = (s) => s
  .replace(/file:\/\/\S+/g, "<path>")
  .replace(/(?:^|(?<=[\s(\["'=:,]))(?:~[\\/]|[A-Za-z]:[\\/])\S+/g, "<path>")
  .replace(new RegExp(`(?:^|(?<=[\\s(\\["'=:,]))\\/(?:${FS_ROOTS})\\/\\S*`, "g"), "<path>");
// A message: one line, no absolute path, at most 500 characters. A reason
// (the runner's first failing line) also has its check detail cut; a
// check name, already a name, does not.
export const clip = (s, { detail = true } = {}) => {
  const one = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  const t = redactPaths(detail ? checkName(one, { failed: true }) : one).trim();
  return (t || "(no message)").slice(0, MSG);
};
// Assertion records, and the failure record of each failed one, stop well
// below the schema's record limit. Once one check is dropped, every later
// one is too, so no occurrence is skipped; the dropped are counted.
export const ASSERTION_BUDGET = LIMITS.records - 50_000;

/**
 * Builds the records for one runner invocation.
 * results: test/run.mjs rows ({ name, code, signal, status, reason, passed,
 *   total, ms, startedAt, timedOut, firstFailure, assertions, assertionsDropped })
 */
export function buildRecords({ results, provenance, startedAt, finishedAt, exitCode, testDir = "test", assertionBudget = ASSERTION_BUDGET }) {
  const out = [];
  let budget = assertionBudget;
  out.dropped = 0;
  const prv = record("provenance", provenance);
  const P = { provenance: prv.id };
  out.push(prv);
  const run = record("run", { ...P, repository: provenance.repository, run_id: provenance.run_id, workflow: provenance.workflow, commit: provenance.commit, event: provenance.event });
  const conclusion = exitCode === 0 ? "success" : "failure";
  const att = record("attempt", { ...P, run: run.id, attempt: provenance.run_attempt, started_at: iso(startedAt), finished_at: iso(finishedAt), conclusion });
  const job = record("job", { ...P, attempt: att.id, name: provenance.job, started_at: iso(startedAt), finished_at: iso(finishedAt), conclusion, exit_code: exitCode });
  out.push(run, att, job);
  for (const r of results) {
    const source_path = `${testDir}/${r.name}.mjs`;
    const key = testKey({ repository: provenance.repository, source_path, suite: r.name });
    let status = r.status === "passed" ? "passed" : r.status === "incomplete" ? "incomplete" : "failed";
    const fields = {
      ...P, job: job.id, key, suite: r.name, source_path, status,
      checks_passed: Number.isInteger(r.passed) ? r.passed : null,
      checks_total: Number.isInteger(r.total) ? r.total : null,
      duration_ms: Number.isFinite(r.ms) ? r.ms : 0,
      // A suite ended by a signal has no exit code (the runner reports 1 for it).
      exit_code: !r.signal && Number.isInteger(r.code) && r.code >= 0 && r.code <= 255 ? r.code : null,
      signal: r.signal || null,
      reason: status === "passed" ? null : clip(r.reason || r.firstFailure),
    };
    // A passed record must reconcile; if the counts the runner saw do not,
    // the suite is reported incomplete rather than dressed up as passed.
    if (status === "passed" && !(fields.checks_total > 0 && fields.checks_passed === fields.checks_total)) {
      status = fields.status = "incomplete"; fields.reason = "counts do not reconcile";
    }
    const t = record("test", fields);
    out.push(t);
    const seen = new Map();
    let ordinal = 0, failOrdinal = 0;
    for (const a of r.assertions || []) {
      const cost = a.outcome === "failed" ? 2 : 1;
      if (budget < cost) { budget = 0; out.dropped++; continue; }
      budget -= cost;
      const name = a.name || "(unnamed check)";
      const occurrence = (seen.get(name) || 0) + 1; seen.set(name, occurrence);
      const asr = record("assertion", {
        ...P, test: t.id, key: assertionKey({ test_key: key, name, occurrence }), name, occurrence, ordinal: ++ordinal,
        outcome: a.outcome, source_path, source_line: null, source_line_status: "not_resolved",
      });
      out.push(asr);
      if (a.outcome === "failed") out.push(record("failure", { ...P, test: t.id, assertion: asr.id, ordinal: ++failOrdinal, kind: "assertion", message: clip(name, { detail: false }), fingerprint: null }));
    }
    // A suite that failed without a failing check of its own still gets one
    // failure record that says how it ended.
    if (status !== "passed" && failOrdinal === 0) {
      const kind = r.timedOut ? "timeout" : r.signal ? "signal" : status === "incomplete" ? "incomplete" : /^crashed: /.test(r.firstFailure || "") ? "crash" : "exit_code";
      out.push(record("failure", { ...P, test: t.id, assertion: null, ordinal: ++failOrdinal, kind, message: clip(r.reason || r.firstFailure), fingerprint: null }));
    }
  }
  return out;
}

export const toJsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

/**
 * Validates and writes the artifact. Returns { written, records, errors } and
 * never throws: a failure here must not change the runner's outcome.
 */
export function writeArtifact(file, records) {
  try {
    const text = toJsonl(records);
    const v = validateArtifact(text);
    if (!v.ok) return { written: false, records: records.length, errors: v.errors.slice(0, 5) };
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return { written: true, records: records.length, errors: [] };
  } catch (e) {
    return { written: false, records: records.length, errors: [{ code: "write_failed", field: e.code || null }] };
  }
}

/** The hook test/run.mjs calls. Logs one line; returns the write result. */
export function emitFromRunner({ file, results, startedAt, finishedAt = Date.now(), exitCode, env = process.env, cwd = process.cwd(), log = (s) => process.stderr.write(s + "\n") }) {
  let res;
  try {
    const provenance = provenanceFromEnv(env, { cwd, now: finishedAt });
    const recs = buildRecords({ results, provenance, startedAt, finishedAt, exitCode });
    res = { ...writeArtifact(file, recs), dropped: recs.dropped };
  } catch (e) {
    res = { written: false, records: 0, errors: [{ code: "build_failed", field: null }] };
  }
  const dropped = (Array.isArray(results) ? results.reduce((n, r) => n + (r?.assertionsDropped || 0), 0) : 0) + (res?.dropped || 0);
  log(res.written
    ? `ci-intel: wrote ${res.records} records to ${file}${dropped ? ` (${dropped} check line(s) over the per-suite cap not recorded)` : ""}`
    : `ci-intel: artifact not written (${res.errors.map((e) => e.code + (e.field ? `:${e.field}` : "")).join(", ")}); the test result is unaffected`);
  return res;
}
