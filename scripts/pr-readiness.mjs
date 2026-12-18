#!/usr/bin/env node
// Merge readiness that knows which revision was tested (#596).
//
// For a base commit and a set of open pull requests it reports, per PR: the
// head, the base it was last tested on, the current base, how many
// first-parent commits that is behind, whether the head merges cleanly into
// the current base (and the conflicting files if not), pair conflicts among
// the heads that merge cleanly, and each counted workflow as success,
// failure, cancelled, skipped, pending or no_run. It separates a genuine
// merge conflict from a green result on an older base (stale), and a missing
// run from a failed one.
//
// A PR is `ready` only if it merges cleanly into the current base and the
// newest run of every counted workflow (docs/branch-policy.json
// readiness.counted_workflows) succeeded on that base. Other check runs
// (code scanning, third-party apps) are listed and never change the verdict.
//
// Offline. Git runs with GIT_OBJECT_DIRECTORY pointed at a temporary directory
// and the repository's objects as an alternate, so nothing is written to the
// repository. Pair merges wrap each clean tree in a throwaway commit with the
// base as parent (bare trees are refused as merge inputs by Git 2.43). A Git
// error (missing object, unsupported input) ends the command; it is never
// recorded as a conflict.
//
//   node scripts/pr-readiness.mjs --base <ref> --prs <prs.json> [--repo <dir>] [--policy <file>] [--json]
//
// prs.json is an array of
//   { number, head, tested_base, runs: [{ workflow, conclusion, status, run_number, head_sha }],
//     check_runs: [{ name, conclusion, status, app }] }
// built from read-only REST calls (heads fetched first with
// `git fetch origin 'refs/pull/*/head:refs/remotes/pr/*'`):
//   gh api 'repos/{o}/{r}/pulls?state=open&base=main&per_page=100' --paginate      number, head.sha, base.sha (tested_base)
//   gh api 'repos/{o}/{r}/actions/runs?event=pull_request&head_sha={sha}'          runs: name → workflow, conclusion, status, run_number
//   gh api 'repos/{o}/{r}/commits/{sha}/check-runs?per_page=100'                   check_runs: name, conclusion, status, app.slug
// `tested_base` is the base the newest pull_request run merged with. GitHub's
// PR `base.sha` is that base until the PR is updated; when it is unknown the
// evidence is reported as `unknown`, never as current.
//
// Exit: 0 when every PR is ready, 1 when any is not, 2 on a Git or input error.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class GitError extends Error {}

// A Git runner that writes objects only to a temporary directory.
export function isolatedGit(repo) {
  const objects = path.resolve(repo, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repo, encoding: "utf8" }).trim(), "objects");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pr-readiness-"));
  const env = {
    ...process.env, GIT_OBJECT_DIRECTORY: tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_AUTHOR_NAME: "pr-readiness", GIT_AUTHOR_EMAIL: "pr-readiness@invalid", GIT_COMMITTER_NAME: "pr-readiness", GIT_COMMITTER_EMAIL: "pr-readiness@invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
  };
  const ok = (args) => { const r = run(args); if (r.code !== 0) throw new GitError(`git ${args.join(" ")}: exit ${r.code}: ${r.err.trim()}`); return r.out.trim(); };
  return { run, ok, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }), tmp };
}

// merge-tree result: exit 0 clean, exit 1 with an empty stderr a conflict,
// anything else a Git error.
function mergeTree(g, args) {
  const r = g.run(["merge-tree", "--write-tree", "--name-only", "--no-messages", ...args]);
  if (r.code === 0 && !r.err.trim()) return { clean: true, tree: r.out.split("\n")[0].trim(), files: [] };
  if (r.code === 1 && !r.err.trim()) {
    const [tree, ...rest] = r.out.split("\n");
    return { clean: false, tree: tree.trim(), files: [...new Set(rest.map((s) => s.trim()).filter(Boolean))].sort() };
  }
  throw new GitError(`git merge-tree ${args.join(" ")}: exit ${r.code}: ${r.err.trim() || "no output"}`);
}

// heads: [{ number, head }]. Returns { base, results: { [number]: {clean, files} }, pairs: [{a, b, files}] }.
export function mergeMatrix({ repo, base, heads }) {
  const g = isolatedGit(repo);
  try {
    const baseSha = g.ok(["rev-parse", "--verify", `${base}^{commit}`]);
    const results = {};
    const wrapped = [];
    for (const h of heads) {
      const sha = g.ok(["rev-parse", "--verify", `${h.head}^{commit}`]);
      const m = mergeTree(g, [baseSha, sha]);
      results[h.number] = { clean: m.clean, files: m.files };
      if (m.clean) wrapped.push({ number: h.number, commit: g.ok(["commit-tree", m.tree, "-p", baseSha, "-m", `pr-readiness #${h.number}`]) });
    }
    const pairs = [];
    for (let i = 0; i < wrapped.length; i++) for (let j = i + 1; j < wrapped.length; j++) {
      const m = mergeTree(g, [`--merge-base=${baseSha}`, wrapped[i].commit, wrapped[j].commit]);
      if (!m.clean) pairs.push({ a: wrapped[i].number, b: wrapped[j].number, files: m.files });
    }
    return { base: baseSha, results, pairs };
  } finally { g.cleanup(); }
}

// First-parent commits from `from` to `to` (how far behind a tested base is).
export function firstParentBehind(repo, from, to) {
  const g = isolatedGit(repo);
  try { return Number(g.ok(["rev-list", "--first-parent", "--count", `${from}..${to}`])); } finally { g.cleanup(); }
}

const OUTCOME = { success: "success", failure: "failure", timed_out: "failure", startup_failure: "failure", action_required: "failure", cancelled: "cancelled", skipped: "skipped", neutral: "skipped", stale: "skipped" };

// Pure. base: current base SHA. counted: workflow names. prs: as in prs.json,
// plus merge results (integration, pair_conflicts) and `behind` per PR.
export function classify({ base, counted, prs }) {
  return prs.map((pr) => {
    const reasons = [];
    const workflows = {};
    for (const w of counted) {
      const runs = (pr.runs || []).filter((r) => r.workflow === w && (!r.head_sha || r.head_sha === pr.head));
      runs.sort((a, b) => (b.run_number ?? 0) - (a.run_number ?? 0));
      const newest = runs[0];
      workflows[w] = !newest ? "no_run" : newest.status && newest.status !== "completed" ? "pending" : OUTCOME[newest.conclusion] || "failure";
    }
    const evidence = !pr.tested_base ? "unknown" : pr.tested_base === base ? "current" : "stale";
    const other = (pr.check_runs || []).filter((c) => c.status === "completed" && !["success", "skipped", "neutral"].includes(c.conclusion))
      .map((c) => ({ name: c.name, conclusion: c.conclusion, app: c.app ?? null }));
    const integration = pr.integration || { clean: null, files: [] };
    const failing = Object.entries(workflows).filter(([, s]) => ["failure", "cancelled", "skipped"].includes(s));
    const missing = Object.entries(workflows).filter(([, s]) => ["no_run", "pending"].includes(s));
    let state;
    if (integration.clean === false) { state = "conflict"; reasons.push(`merge conflict with the current base in ${integration.files.join(", ") || "(files not listed)"}`); }
    if (failing.length) { state ??= "failing"; reasons.push(...failing.map(([w, s]) => `${w}: ${s}` + (evidence === "current" ? "" : " (on an older base)"))); }
    if (missing.length) { state ??= "missing-evidence"; reasons.push(...missing.map(([w, s]) => `${w}: ${s === "no_run" ? "no run (missing, not a failure)" : "still running"}`)); }
    if (evidence !== "current") {
      state ??= "stale";
      reasons.push(evidence === "stale" ? `last tested on ${pr.tested_base.slice(0, 12)}, ${pr.behind ?? "?"} first-parent commit(s) behind the current base` : "the base it was tested on is unknown");
    }
    if (integration.clean == null) { state ??= "unknown"; reasons.push("merge into the current base not computed"); }
    state ??= "ready";
    for (const pc of pr.pair_conflicts || []) reasons.push(`pairs: conflicts with #${pc.with} in ${pc.files.join(", ")} (informational)`);
    return { number: pr.number, head: pr.head, tested_base: pr.tested_base ?? null, base, behind: pr.behind ?? null, evidence,
      integration, pair_conflicts: pr.pair_conflicts || [], workflows, other_checks: other, state, ready: state === "ready", reasons };
  });
}

export function render(rows) {
  const lines = ["| PR | Head | Tested base | Behind | Merge | Pair conflicts | " + Object.keys(rows[0]?.workflows || {}).join(" | ") + " | Other checks not passing | State |",
    "|---|---|---|---|---|---|" + Object.keys(rows[0]?.workflows || {}).map(() => "---|").join("") + "---|---|"];
  for (const r of rows) {
    lines.push(`| #${r.number} | \`${String(r.head).slice(0, 12)}\` | ${r.tested_base ? "`" + r.tested_base.slice(0, 12) + "`" : "unknown"} | ${r.behind ?? "—"} | ` +
      `${r.integration.clean === true ? "clean" : r.integration.clean === false ? "conflict: " + r.integration.files.join(", ") : "—"} | ` +
      `${r.pair_conflicts.map((p) => "#" + p.with).join(", ") || "—"} | ${Object.values(r.workflows).join(" | ")} | ` +
      `${r.other_checks.map((c) => `${c.name} (${c.conclusion})`).join(", ") || "—"} | **${r.state}** |`);
  }
  return lines.join("\n") + "\n";
}

// Runs the matrix and classification for a prs.json input.
export function readiness({ repo, base, prs, counted }) {
  const m = mergeMatrix({ repo, base, heads: prs.map((p) => ({ number: p.number, head: p.head })) });
  const withMerge = prs.map((p) => {
    const pair_conflicts = m.pairs.filter((x) => x.a === p.number || x.b === p.number).map((x) => ({ with: x.a === p.number ? x.b : x.a, files: x.files }));
    let behind = null;
    if (p.tested_base && p.tested_base !== m.base) behind = firstParentBehind(repo, p.tested_base, m.base);
    return { ...p, integration: m.results[p.number], pair_conflicts, behind };
  });
  return classify({ base: m.base, counted, prs: withMerge });
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repo = path.resolve(arg("--repo") || root);
  const base = arg("--base"), prsFile = arg("--prs");
  if (!base || !prsFile) { console.error("usage: pr-readiness.mjs --base <ref> --prs <prs.json> [--repo <dir>] [--policy <file>] [--json]"); return 2; }
  const policy = JSON.parse(fs.readFileSync(arg("--policy") || path.join(root, "docs/branch-policy.json"), "utf8"));
  const counted = policy.readiness?.counted_workflows;
  if (!Array.isArray(counted) || !counted.length) { console.error("the policy names no readiness.counted_workflows"); return 2; }
  const prs = JSON.parse(fs.readFileSync(prsFile, "utf8"));
  let rows;
  try { rows = readiness({ repo, base, prs, counted }); } catch (e) {
    if (e instanceof GitError) { console.error("git error (not a conflict): " + e.message); return 2; }
    throw e;
  }
  if (argv.includes("--json")) console.log(JSON.stringify(rows, null, 2));
  else {
    process.stdout.write(render(rows));
    const n = (s) => rows.filter((r) => r.state === s).length;
    console.log(`\n${rows.length} PRs: ${n("ready")} ready, ${n("conflict")} conflict, ${n("failing")} failing, ${n("missing-evidence")} missing evidence, ${n("stale")} stale (green only on an older base)`);
  }
  return rows.every((r) => r.ready) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
}
