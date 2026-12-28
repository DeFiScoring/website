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
import { checkName } from "./check-name.mjs";
import { cutToFit, dropCutTail, safeNames, safeText } from "./safe-text.mjs";
import { resolveLines } from "./assertion-source.mjs";
import { collectExecution } from "./execution.mjs";
import UPLOAD from "../contracts/collector-upload.v1.json" with { type: "json" };
import { readCoverageDir, mergeV8, summarise, reconcile, normaliseScope, RECORD_PATH, DEFAULT_SCOPE } from "./coverage.mjs";

export const PRODUCER = Object.freeze({ name: "defi-test-runner", version: "1.1.0" });
const MSG = 500;
// Where test/lib/run-summary.mjs cuts a check name and a first failing line.
const NAME_CAP = 1000, REASON_CAP = 200;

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
  // Scanned before it is cut, so a credential is seen whole, and once more
  // after, so that ingestion sees nothing this did not.
  return safeText(safeText(t || "(no message)").slice(0, MSG));
};
/**
 * Check names on one line and without absolute paths. A name that lost a path
 * says which of the suite's such names it is, so that two checks never become
 * one, and a history is cut rather than joined (as in safeNames()).
 */
export function plainNames(names) {
  const line = names.map((s) => dropCutTail(s, NAME_CAP).replace(/[\u0000-\u001f\u007f]/g, " "));
  const out = line.map(redactPaths), total = out.filter((s, i) => s !== line[i]).length;
  let n = 0;
  return out.map((s, i) => {
    if (s === line[i]) return s;
    const suffix = ` (path withheld, ${++n} of ${total})`;
    return s.length + suffix.length > NAME_CAP ? cutToFit(s, NAME_CAP, suffix) : s + suffix;
  });
}
// A count is a whole number from 0; counts that contradict each other say nothing.
function countsOf(r) {
  const [p, t] = [r.passed, r.total].map((v) => (Number.isInteger(v) && v >= 0 ? v : null));
  return p !== null && t !== null && p > t ? { checks_passed: null, checks_total: null } : { checks_passed: p, checks_total: t };
}
// mkdir one level at a time: with recursive, Node may never return for a
// directory that a file system such as /proc refuses to create.
function makeDir(dir) {
  if (fs.existsSync(dir)) return;
  makeDir(path.dirname(dir));
  try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
}
// Assertion records, and the failure record of each failed one, stop well
// below the schema's record limit. Once one check is dropped, every later
// one is too, so no occurrence is skipped; the dropped are counted.
export const ASSERTION_BUDGET = LIMITS.records - 50_000;

/** What the collector accepts of one artifact, less a margin for text that grows when it is redacted. */
export const BYTE_BUDGET = UPLOAD.ingest.max_artifact_bytes - 512 * 1024;

/**
 * Leaves out the check records of passed suites, the largest suites first, until the rest fits.
 * Nothing that failed is left out, and a suite is left out whole. Its test record still has the
 * counts, so checks_total without assertion records says that they were left out.
 */
export function fitBytes(records, budget = BYTE_BUDGET) {
  const size = new Map(), count = new Map();
  let total = 0;
  for (const r of records) {
    const n = Buffer.byteLength(JSON.stringify(r)) + 1;
    total += n;
    if (r.schema === "ci-intel/assertion/1") { size.set(r.test, (size.get(r.test) ?? 0) + n); count.set(r.test, (count.get(r.test) ?? 0) + 1); }
  }
  const out = new Set();
  for (const t of total > budget ? records.filter((r) => r.schema === "ci-intel/test/1" && r.status === "passed" && size.has(r.id)).sort((a, b) => size.get(b.id) - size.get(a.id) || (a.id < b.id ? -1 : 1)) : []) {
    if (total <= budget) break;
    out.add(t.id); total -= size.get(t.id);
  }
  return { records: out.size ? records.filter((r) => r.schema !== "ci-intel/assertion/1" || !out.has(r.test)) : records, suites: out.size, checks: [...out].reduce((n, id) => n + count.get(id), 0), fits: total <= budget };
}

/**
 * Builds the records for one runner invocation.
 * results: test/run.mjs rows ({ name, code, signal, status, reason, passed,
 *   total, ms, startedAt, timedOut, firstFailure, assertions, assertionsDropped })
 */
export function buildRecords({ results, provenance, startedAt, finishedAt, exitCode, testDir = "test", assertionBudget = ASSERTION_BUDGET, root = null, execution = null, coverage = null }) {
  const out = [];
  let budget = assertionBudget;
  out.dropped = 0;
  out.withheld = 0;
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
      ...countsOf(r),
      duration_ms: Number.isFinite(r.ms) ? r.ms : 0,
      // A suite ended by a signal has no exit code (the runner reports 1 for it).
      exit_code: !r.signal && Number.isInteger(r.code) && r.code >= 0 && r.code <= 255 ? r.code : null,
      signal: r.signal || null,
      reason: status === "passed" ? null : clip(dropCutTail(r.reason || r.firstFailure || "", REASON_CAP)),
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
    // `named` has the printed names, only to find their source lines. Records
    // use `safe`: names that look sensitive are withheld (safe-text.mjs).
    const named = (r.assertions || []).map((a) => ({ ...a, name: a.name || "(unnamed check)" }));
    const safe = safeNames(plainNames(named.map((a) => a.name))).map((name, i) => {
      if (name.startsWith("(name withheld: ")) out.withheld++;
      const occurrence = (seen.get(name) || 0) + 1; seen.set(name, occurrence);
      return { name, occurrence };
    });
    // Source lines (INT-009): from the suite file at this checkout, whose
    // commit is the provenance commit. Without a root they stay not_resolved.
    let src = null;
    if (root) { try { src = fs.readFileSync(path.join(root, source_path), "utf8"); } catch { src = null; } }
    const lines = root && src !== null ? resolveLines(src, named) : named.map(() => ({ source_line: null, source_line_status: "not_resolved" }));
    for (const [i, a] of named.entries()) {
      const cost = a.outcome === "failed" ? 2 : 1;
      if (budget < cost) { budget = 0; out.dropped++; continue; }
      budget -= cost;
      const { name, occurrence } = safe[i];
      const asr = record("assertion", {
        ...P, test: t.id, key: assertionKey({ test_key: key, name, occurrence }), name, occurrence, ordinal: ++ordinal,
        outcome: a.outcome, source_path, ...lines[i],
      });
      out.push(asr);
      if (a.outcome === "failed") out.push(record("failure", { ...P, test: t.id, assertion: asr.id, ordinal: ++failOrdinal, kind: "assertion", message: clip(name, { detail: false }), fingerprint: null }));
    }
    // A suite that failed without a failing check of its own still gets one
    // failure record that says how it ended.
    if (status !== "passed" && failOrdinal === 0) {
      const kind = r.timedOut ? "timeout" : r.signal ? "signal" : status === "incomplete" ? "incomplete" : /^crashed: /.test(r.firstFailure || "") ? "crash" : "exit_code";
      out.push(record("failure", { ...P, test: t.id, assertion: null, ordinal: ++failOrdinal, kind, message: clip(dropCutTail(r.reason || r.firstFailure || "", REASON_CAP)), fingerprint: null }));
    }
  }
  if (coverage) {
    for (const f of coverage.files) out.push(record("coverage", { ...P, job: job.id, scope: "file", path: f.path, status: f.status, lines: f.lines, branches: f.branches, functions: f.functions }));
    const run = coverage.run;
    if (run.files_measured > 0) out.push(record("coverage", { ...P, job: job.id, scope: "run", path: null, status: "measured", lines: run.lines, branches: run.branches, functions: run.functions }));
    else out.push(record("coverage", { ...P, job: job.id, scope: "run", path: null, status: "not_loaded", lines: null, branches: null, functions: null }));
  }
  if (execution) out.push(record("execution", { ...P, job: job.id, ...execution }));
  return out;
}

/**
 * Coverage facts from a NODE_V8_COVERAGE directory. Returns
 * { coverage, status } where status is enabled or failed; a failure
 * (no directory, unreadable files, totals that do not reconcile) gives no
 * coverage records and says so in the execution record.
 */
export function coverageFrom(dir, { root, scope = DEFAULT_SCOPE }) {
  try {
    const { files, unreadable, missing } = readCoverageDir(dir);
    if (missing || unreadable) return { coverage: null, status: "failed", problems: [missing ? "coverage_dir_missing" : "coverage_file_unreadable"] };
    const merged = mergeV8(files, { root, scope });
    const summary = summarise(merged, { root, scope });
    const problems = reconcile(summary, merged);
    // A file whose name a record cannot hold fails coverage as a whole
    // rather than being left out of the totals.
    if (summary.files.some((f) => f.path.length > 300 || !RECORD_PATH.test(f.path))) problems.push("coverage_path_unsupported");
    return problems.length ? { coverage: null, status: "failed", problems } : { coverage: summary, status: "enabled", problems: [] };
  } catch {
    return { coverage: null, status: "failed", problems: ["coverage_build_failed"] };
  }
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
    makeDir(path.dirname(path.resolve(file)));
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return { written: true, records: records.length, errors: [] };
  } catch (e) {
    return { written: false, records: records.length, errors: [{ code: "write_failed", field: e.code || null }] };
  }
}

/** The hook test/run.mjs calls. Logs one line; returns the write result. */
export function emitFromRunner({ file, results, startedAt, finishedAt = Date.now(), exitCode, env = process.env, cwd = process.cwd(), coverageDir = null, coverageScope = DEFAULT_SCOPE, byteBudget = BYTE_BUDGET, log = (s) => process.stderr.write(s + "\n") }) {
  let res, cov = { coverage: null, status: "disabled", problems: [] };
  try {
    const provenance = provenanceFromEnv(env, { cwd, now: finishedAt });
    // A scope entry outside the checkout fails coverage as a whole rather
    // than measuring less than was asked for.
    const { scope, rejected } = normaliseScope(coverageScope);
    if (coverageDir !== null) cov = rejected.length || !scope.length ? { coverage: null, status: "failed", problems: ["coverage_scope_rejected"] } : coverageFrom(coverageDir, { root: cwd, scope });
    const execution = collectExecution({ root: cwd, env, coverage: cov.status, coverageScope: (scope.length ? scope : DEFAULT_SCOPE).join(",") });
    const recs = buildRecords({ results, provenance, startedAt, finishedAt, exitCode, root: cwd, execution, coverage: cov.coverage });
    const fit = fitBytes(recs, byteBudget);
    res = { ...writeArtifact(file, fit.records), left_out: { suites: fit.suites, checks: fit.checks, fits: fit.fits }, dropped: recs.dropped, withheld: recs.withheld };
  } catch (e) {
    res = { written: false, records: 0, errors: [{ code: "build_failed", field: null }] };
  }
  const dropped = (Array.isArray(results) ? results.reduce((n, r) => n + (r?.assertionsDropped || 0), 0) : 0) + (res?.dropped || 0);
  log(res.written
    ? `ci-intel: wrote ${res.records} records to ${file}${dropped ? ` (${dropped} check line(s) over the cap not recorded)` : ""}${res.withheld ? ` (${res.withheld} check name(s) withheld)` : ""}${res.left_out.suites ? ` (${res.left_out.checks} passed check(s) of the ${res.left_out.suites} largest suite(s) left out, to stay under the collector's size limit)` : ""}${res.left_out.fits ? "" : " (still over the collector's size limit)"}${cov.status === "failed" ? `; coverage failed (${cov.problems.join(", ")}), recorded as failed` : ""}`
    : `ci-intel: artifact not written (${res.errors.map((e) => e.code + (e.field ? `:${e.field}` : "")).join(", ")}); the test result is unaffected`);
  return res;
}
