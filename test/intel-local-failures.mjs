#!/usr/bin/env node
/* The failure capture command, tools/intel/local/failures.mjs (INT-010 #1078).
 * A fake GitHub API over injected fetch; files in a temporary directory. No network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "../tools/intel/local/failures.mjs";
import { parseJsonl } from "../tools/intel/lib/failures.mjs";
import { NOW, REPO, TOKEN, github } from "./lib/intel-github.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), CLI = path.join(ROOT, "tools/intel/local/failures.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-failures-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let pass = 0, fail = 0, n = 0;
const check = (name, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)?.slice(0, 900)}`); };
const dir = (name) => path.join(TMP, `${++n}-${name}`);
const job = (id, conclusion, over = {}) => ({ id, name: `job ${id}`, status: "completed", conclusion, ...over });

const run = async (runOver, { faults, out = dir("o"), env = {}, edit = null, artifact = "ci-intel-{attempt}", argv = ["--out", out] } = {}) => {
  const gh = github([{ id: 7001, ...runOver }], { faults });
  const fetchImpl = edit ? async (u, i) => new Response(JSON.stringify(edit(u, await (await gh.fetchImpl(u, i)).json()))) : gh.fetchImpl;
  const r = await main(["--repo", REPO, "--run", "7001", "--artifact", artifact, ...argv], { fetchImpl, clock: () => NOW, sleep: async () => {}, env: { GH_TOKEN: TOKEN, ...env } });
  const file = path.join(out, "failures.jsonl"), text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const of = (kind) => (text === null ? [] : parseJsonl(text).records.filter((x) => x.kind === kind));
  return { ...r, gh, out, file, text, of, printed: JSON.stringify(r.report) };
};
const nothing = (r) => r.code === 1 && r.report.state === "failed" && !fs.existsSync(r.out);

console.log("what a run says");
{
  const branchless = "worker for someone's-feature", r = await run({ conclusion: "failure", jobs: { 1: [job(1, "success"), job(2, "failure", { name: branchless, steps: [{ name: "Run npm test", conclusion: "failure" }] }), job(3, "skipped"), job(4, "cancelled"), job(5, "timed_out")] } });
  const f = r.of("ci.failure");
  check("a failed run is captured: one failure per failed or timed-out job, none for a skipped or cancelled one", r.code === 0 && r.report.state === "done" && r.report.outcome === "failed" && f.map((x) => `${x.job_id}:${x.conclusion}`).join() === "2:failed,5:timed_out" && r.of("ci.job").length === 5, r.report);
  check("the skipped and the cancelled job are recorded as what they are", r.of("ci.job").map((x) => x.conclusion).join() === "passed,failed,skipped,cancelled,timed_out" && r.report.jobs.skipped === 1 && r.report.jobs.cancelled === 1, r.report);
  check("no cause and no message is made up", f.every((x) => x.root_cause === null && x.message === null && x.fingerprint === null && x.failure_kind === "conclusion-only"), f);
  check("the file is valid, private and all there is", parseJsonl(r.text).problems.length === 0 && fs.readdirSync(r.out).join() === "failures.jsonl" && (fs.statSync(r.file).mode & 0o077) === 0 && (fs.statSync(r.out).mode & 0o077) === 0);
  check("the report holds counts and no job or step name, the file no token", !r.printed.includes(branchless) && !/npm test|job 1/.test(r.printed) && r.text.includes(branchless) && !(r.text + r.printed).includes(TOKEN), r.report);
  check("the token goes to the API only, and no artifact or log is downloaded", r.gh.calls.every((c) => c.host === "api.github.com" && !/zip|logs/.test(c.url)));

  const c = await run({ conclusion: "cancelled", jobs: { 1: [job(1, "cancelled")] } });
  check("a cancelled run is cancelled, not failed", c.code === 0 && c.report.outcome === "cancelled" && c.of("ci.failure").length === 0, c.report);

  const t = await run({ attempts: 2, conclusions: { 1: "failure" }, jobs: { 1: [job(1, "failure")], 2: [job(2, "success")] } });
  check("a retried run keeps the failure of its first attempt", t.code === 0 && t.report.outcome === "passed_after_retry" && t.report.attempt_conclusions.join() === "failed,passed" && t.of("ci.failure").map((x) => x.attempt).join() === "1" && t.of("ci.attempt")[1].retry_of === 1, t.report);

  const many = await run({ conclusion: "failure", jobs: { 1: Array.from({ length: 130 }, (_, i) => job(i + 1, i === 120 ? "failure" : "success")) } });
  check("jobs beyond the first page are read", many.of("ci.job").length === 130 && many.of("ci.failure").length === 1, many.report);
}

console.log("what is missing");
{
  const r = await run({ attempts: 3, artifacts: [{ name: "ci-intel-1", attempt: 1 }, { name: "ci-intel-2", attempt: 2, expired: true }] });
  check("an artifact is expected from every attempt; an absent and an expired one are named", r.of("ci.run-outcome")[0].missing_artifacts.map((m) => `${m.name}:${m.state}`).join() === "ci-intel-2:expired,ci-intel-3:absent" && r.report.missing_artifacts.absent === 1 && r.report.missing_artifacts.expired === 1, r.report);
  const other = await run({ artifacts: [] }, { artifact: "other.yml=x" });
  check("a name for another workflow is not missing here", other.code === 0 && other.of("ci.run-outcome")[0].missing_artifacts.length === 0, other.report);

  const gone = await run({ attempts: 2, conclusions: { 1: "failure" } }, { faults: [{ match: /attempts\/1(\/jobs|$)/, times: 2, status: 404 }] });
  check("an attempt GitHub no longer has is unknown, never the run's own success", gone.code === 1 && gone.report.state === "incomplete" && gone.report.attempt_conclusions.join() === "unknown,passed" && gone.report.problems === 1, gone.report);
  const nojobs = await run({ conclusion: "failure" }, { faults: [{ match: /\/jobs/, times: 1, status: 410 }] });
  check("jobs GitHub no longer has are unknown, not none", nojobs.code === 1 && nojobs.of("ci.attempt")[0].jobs_total === null && nojobs.report.problems === 1, nojobs.report);
  const short = await run({ jobs: { 1: [job(1, "success")] } }, { edit: (url, body) => (/\/jobs/.test(url) ? { ...body, total_count: 5 } : body) });
  check("a job list that ends early is refused", nothing(short) && short.report.reason === "jobs-incomplete", short.report);
  const odd = await run({ jobs: { 1: [job(1, "a new conclusion")] } });
  check("a conclusion nobody knows is unknown, and its text is not printed", odd.code === 1 && odd.report.jobs.unknown === 1 && !odd.printed.includes("a new conclusion"), odd.report);
}

console.log("what is refused");
{
  for (const [label, over] of [["a fork", { head_repository: { full_name: "forker/example-repo" } }], ["a pull request", { event: "pull_request", head_branch: "someones-branch" }], ["a main run attached to a pull request", { pull_requests: [{ number: 9 }] }], ["another branch", { head_branch: "someones-branch" }]]) {
    const r = await run({ conclusion: "failure", ...over });
    check(`untrusted: ${label}; its jobs are not read and its branch is not printed`, nothing(r) && r.report.reason === "untrusted" && !r.gh.calls.some((c) => /jobs/.test(c.url)) && !r.printed.includes("someones-branch"), r.report);
  }
  const wf = await run({ path: ".github/workflows/evil.yml" });
  check("a workflow that is not listed", nothing(wf) && wf.report.reason === "untrusted-workflow", wf.report);
  const repo = await run({ repository: { full_name: "example-org/other" } });
  check("a run of another repository", nothing(repo) && repo.report.reason === "repo-mismatch", repo.report);
  const live = await run({ status: "in_progress", conclusion: null });
  check("a run that has not completed", nothing(live) && live.report.reason === "run-not-completed", live.report);
  const again = await run({ attempts: 2, status: "in_progress", conclusion: null, conclusions: { 1: "failure" } });
  check("a run whose new attempt has not completed", nothing(again) && again.report.reason === "run-not-completed", again.report);
  const bad = await run({ jobs: { 1: [job(1, "failure", { name: null })] } });
  check("a record that is not valid: nothing is written", nothing(bad) && bad.report.reason === "invalid-records", bad.report);
  const none = await run({}, { env: { GH_TOKEN: "" } });
  check("no token: no request", nothing(none) && none.report.reason === "no-token" && none.gh.calls.length === 0, none.report);
  const ctx = await run({}, { env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" } });
  check("in GitHub Actions, only in the collector's context", nothing(ctx) && ctx.report.reason === "wrong-context" && ctx.gh.calls.length === 0, ctx.report);
  const git = dir("repo"); fs.mkdirSync(path.join(git, ".git"), { recursive: true });
  check("a directory inside a git checkout", (await run({}, { out: path.join(git, "x") })).report.reason === "inside-git");
  for (const [label, argv] of [["--workspace", ["--workspace", TMP]], ["--attempt", ["--out", dir("o"), "--attempt", "1"]], ["no --out", []]]) {
    const r = await run({}, { argv });
    check(`wrong usage: ${label}`, r.code === 2 && r.gh.calls.length === 0, r.report);
  }
}

console.log("interrupted and repeated");
{
  const over = { attempts: 2, conclusions: { 1: "failure" }, jobs: { 1: [job(1, "failure")], 2: [job(2, "success")] } };
  const whole = await run(over), reads = whole.gh.calls.length, wrong = [];
  for (let k = 0; k < reads; k++) {
    let seen = 0;
    const cut = await run(over, { faults: [{ match: { test: () => seen++ >= k }, times: 99, status: 500 }] }), clean = nothing(cut);
    const next = await run(over, { out: cut.out });
    if (!clean || cut.report.reason !== "fetch-failed" || next.code !== 0 || next.text !== whole.text) wrong.push([k, cut.report, next.report]);
  }
  check(`GitHub failing from any of the ${reads} reads on leaves nothing, and the same command then writes the same file`, reads === 6 && wrong.length === 0, [reads, ...wrong.slice(0, 2)]);
  const quota = await run(over, { faults: [{ match: /jobs/, times: 9, status: 429, headers: { "retry-after": "3000" } }] });
  check("GitHub's rate limit: nothing is written, and the report says when to come back", nothing(quota) && quota.report.reason === "rate-limited" && quota.report.resume_after === "2026-12-19T12:50:00Z", quota.report);

  const write = fs.writeFileSync, out = dir("o");
  fs.writeFileSync = (f, text, o) => { write(f, text.slice(0, 40), o); throw Object.assign(new Error(`cannot write ${text}`), { code: "ENOSPC" }); };
  let full;
  try { full = await run(over, { out }); } finally { fs.writeFileSync = write; }
  check("a write that breaks off never leaves a failures.jsonl, and the error's text is not printed", full.code === 1 && full.text === null && full.report.reason === "internal" && full.report.detail === "ENOSPC", full.report);

  const second = await run(over, { out: whole.out });
  check("a directory that already holds a capture is refused before any request, and stays as it is", second.code === 1 && second.report.reason === "not-empty" && second.gh.calls.length === 0 && second.text === whole.text, second.report);
}

console.log("the command line");
{
  const cli = spawnSync(process.execPath, ["--no-warnings", CLI, "--repo", REPO, "--run", "7001", "--artifact", "a", "--out", dir("o")], { encoding: "utf8", env: { PATH: process.env.PATH } });
  check("prints one JSON report and exits 1 without a token", cli.status === 1 && JSON.parse(cli.stdout).reason === "no-token" && cli.stderr === "", [cli.status, cli.stdout, cli.stderr]);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
