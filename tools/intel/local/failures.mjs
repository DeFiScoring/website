// tools/intel/local/failures.mjs: the failure records of one completed run (INT-010, #1078).
//
//   node --no-warnings tools/intel/local/failures.mjs --repo owner/name --run ID \
//     --artifact 'ci-intel-{attempt}' --out DIR
//
// Reads the run, every attempt, their jobs and the artifact list with the
// collector's own reads and refusals (collect.mjs), and writes the records of
// ../lib/failures.mjs to DIR/failures.jsonl. DIR must be new or empty; it is
// made once everything was read. --artifact is what the run's workflow should
// have uploaded, written as for collect.mjs.
//
// Job logs are not read, so a failure is recorded without a message.
// GH_TOKEN reads the GitHub API. Exit code: 0 captured, 1 refused, failed or
// captured with something unknown, 2 wrong usage. Docs: docs/intel/failures.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT as BACKFILL, PER_ATTEMPT, githubRead } from "../lib/backfill.mjs";
import { CONTRACT, trustOf } from "../lib/collector.mjs";
import { captureRun, parseJsonl, toJsonl } from "../lib/failures.mjs";
import { Stop, errorCode, mayRead, namesFor, newDirectory, options, readList, readRun, usage } from "./collect.mjs";
import { WorkspaceError } from "./workspace.mjs";

/** The refusals of collectArtifact() that are about the run, not about an artifact. */
function refuseRun(run, attempts, repo) {
  if (!CONTRACT.trusted_source.workflow_paths.includes(run.path)) throw new Stop("untrusted-workflow", "the run's workflow is not on the trusted list");
  if (run.repository?.full_name && run.repository.full_name !== repo) throw new Stop("repo-mismatch", "the run belongs to another repository");
  if (attempts.some((a) => a.status !== "completed")) throw new Stop("run-not-completed", "the run has not completed");
  if (attempts.some((a) => trustOf(a, repo).trust !== "trusted")) throw new Stop("untrusted", "the run is not a trusted one");
}

/** Values → how often each occurs. */
const count = (values) => values.reduce((o, v) => ({ ...o, [v]: (o[v] ?? 0) + 1 }), {});

/** deps: { fetchImpl, clock (ms), sleep (ms), env }. Returns { code, report }. */
export async function main(argv, deps = {}) {
  const { fetchImpl, clock, sleep, env } = { fetchImpl: fetch, clock: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), env: process.env, ...deps };
  const report = { command: "failures", state: "failed" };
  try {
    const o = options(argv);
    if (o.mode !== "out" || o.attempt !== null) usage("this command takes --repo, --run, --artifact and --out");
    Object.assign(report, { repo: o.repo, run_id: o.run_id });
    mayRead(env, o.repo);
    const dir = newDirectory(o.target);
    const get = (p) => githubRead({ fetchImpl, token: env.GH_TOKEN, clock, sleep }, p);
    const { run, attempts, gone, artifacts } = await readRun(o, get);
    refuseRun(run, attempts, o.repo);
    const jobsByAttempt = {};
    for (const a of attempts) {
      // null when they are gone: captureRun() then takes them as unknown, not as none.
      jobsByAttempt[a.run_attempt] = await readList(get, `/repos/${o.repo}/actions/runs/${o.run_id}/attempts/${a.run_attempt}/jobs`, "jobs", BACKFILL.limits.max_jobs_pages);
    }
    const { records, problems } = captureRun({
      run, attempts: attempts.filter((a) => !gone.includes(a.run_attempt)), jobsByAttempt, artifacts,
      expectedArtifacts: namesFor(o, run).flatMap((n) => (n.includes(PER_ATTEMPT) ? attempts.map((a) => n.replaceAll(PER_ATTEMPT, String(a.run_attempt))) : [n])),
      provenance: { source: "github-actions-api", repo: o.repo, fetched_at: new Date(clock()).toISOString() },
    });
    const text = toJsonl(records), invalid = parseJsonl(text).problems.length;
    if (invalid) throw new Stop("invalid-records", `${invalid} problems; nothing was written`);

    // Under its own name the file is always whole.
    const file = path.join(dir, "failures.jsonl");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.part`, text, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(`${file}.part`, file);

    // Only codes and counts: problems and records hold text from GitHub.
    const [outcome] = records;
    return { code: problems.length ? 1 : 0, report: {
      ...report, state: problems.length ? "incomplete" : "done", outcome: outcome.outcome, attempt_conclusions: outcome.attempt_conclusions,
      records: count(records.map((r) => r.kind)), jobs: count(records.filter((r) => r.kind === "ci.job").map((r) => r.conclusion)),
      missing_artifacts: count(outcome.missing_artifacts.map((m) => m.state)), problems: problems.length,
    } };
  } catch (e) {
    const known = e instanceof Stop ? e : e instanceof WorkspaceError ? new Stop(e.code, e.message) : new Stop("internal", errorCode(e));
    return { code: known.code, report: { ...report, state: "failed", reason: known.reason, detail: known.detail, ...known.more } };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const { code, report } = await main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exitCode = code;
}
