// Revision-aware merge readiness (#596): the merge matrix on a throwaway Git
// repository, the classification of stale, conflicting, failing and missing
// evidence, and the CLI. Offline.
// Standalone: node test/pr-readiness.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mergeMatrix, classify, readiness, render, GitError } from "../scripts/pr-readiness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/pr-readiness.mjs");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600))); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pr-readiness-test-"));
try {
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid" } }).trim();
  const write = (f, s) => fs.writeFileSync(path.join(repo, f), s);
  const commit = (msg) => { git("add", "-A"); git("commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  write("CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n- base entry\n");
  write("x.txt", "one\ntwo\nthree\n");
  const old = commit("base");
  // Branches off the old base.
  git("checkout", "-qb", "clean"); write("a.txt", "a\n"); const clean = commit("clean");
  git("checkout", "-q", "main"); git("checkout", "-qb", "changelog"); write("CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n- entry from the PR\n- base entry\n"); const changelog = commit("changelog");
  git("checkout", "-q", "main"); git("checkout", "-qb", "left"); write("x.txt", "one\nLEFT\nthree\n"); const left = commit("left");
  git("checkout", "-q", "main"); git("checkout", "-qb", "right"); write("x.txt", "one\nRIGHT\nthree\n"); const right = commit("right");
  // main moves on: another changelog entry lands (the CI51 shape) and one more commit.
  git("checkout", "-q", "main");
  write("CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n- entry already merged\n- base entry\n"); commit("landed");
  write("b.txt", "b\n"); const base = commit("more");
  const objectsBefore = git("count-objects", "-v");

  const heads = [{ number: 1, head: clean }, { number: 2, head: changelog }, { number: 3, head: left }, { number: 4, head: right }];
  const m = mergeMatrix({ repo, base: "main", heads });
  check("matrix: a clean branch merges", m.results[1].clean === true && m.base === base, m.results[1]);
  check("matrix: a branch that conflicts with the base names the file", m.results[2].clean === false && same(m.results[2].files, ["CHANGELOG.md"]), m.results[2]);
  check("matrix: two branches clean alone", m.results[3].clean === true && m.results[4].clean === true);
  check("matrix: the pair check finds exactly the two that conflict with each other (trees wrapped in commits, works on Git 2.43)",
    same(m.pairs, [{ a: 3, b: 4, files: ["x.txt"] }]), m.pairs);
  check("matrix: nothing was written to the repository's object store", git("count-objects", "-v") === objectsBefore, git("count-objects", "-v"));
  let err = null;
  try { mergeMatrix({ repo, base: "main", heads: [{ number: 9, head: "0".repeat(40) }] }); } catch (e) { err = e; }
  check("matrix: a missing object is a Git error, never a conflict", err instanceof GitError, String(err));
  err = null;
  try { mergeMatrix({ repo, base: "no-such-ref", heads }); } catch (e) { err = e; }
  check("matrix: an unknown base is a Git error", err instanceof GitError, String(err));

  // ── Classification (pure) ─────────────────────────────────────────────────
  const COUNTED = ["CI", "Pages"];
  const ok = (wf, n = 5, sha) => ({ workflow: wf, conclusion: "success", status: "completed", run_number: n, head_sha: sha });
  const pr = (o) => ({ number: 1, head: "h", tested_base: base, runs: [ok("CI", 5, "h"), ok("Pages", 5, "h")], check_runs: [], integration: { clean: true, files: [] }, pair_conflicts: [], behind: 0, ...o });
  const one = (o) => classify({ base, counted: COUNTED, prs: [pr(o)] })[0];
  let r = one({});
  check("classify: clean, green on the current base → ready", r.ready && r.state === "ready" && r.evidence === "current", r);
  r = one({ tested_base: old, behind: 2 });
  check("classify: green on an older base is stale, with commits behind (the #300 shape)", !r.ready && r.state === "stale" && r.evidence === "stale" && r.reasons.some((x) => /2 first-parent commit/.test(x)), r);
  r = one({ tested_base: old, behind: 2, integration: { clean: false, files: ["CHANGELOG.md"] } });
  check("classify: a genuine conflict is reported as conflict, not as stale; staleness is still listed", r.state === "conflict" && r.reasons[0].includes("CHANGELOG.md") && r.reasons.some((x) => /behind/.test(x)), r);
  r = one({ runs: [ok("CI", 5, "h")] });
  check("classify: no Pages run is no_run — neither a failure nor a success (the #307 shape)", r.workflows.Pages === "no_run" && r.state === "missing-evidence" && !r.ready && !r.reasons.some((x) => /: failure/.test(x)) && !Object.values(r.workflows).includes("failure"), r);
  r = one({ check_runs: [{ name: "CodeQL", conclusion: "failure", status: "completed", app: "github-advanced-security" }] });
  check("classify: a failing check outside the counted list is shown but does not change the verdict (the #307 CodeQL shape)", r.ready && r.other_checks.length === 1 && r.other_checks[0].name === "CodeQL", r);
  r = one({ runs: [ok("CI", 4, "h"), { workflow: "CI", conclusion: "failure", status: "completed", run_number: 6, head_sha: "h" }, ok("Pages", 5, "h")] });
  check("classify: the newest run of a counted workflow decides; a failing one is failing", r.workflows.CI === "failure" && r.state === "failing", r);
  r = one({ runs: [{ workflow: "CI", conclusion: "cancelled", status: "completed", run_number: 7, head_sha: "h" }, ok("Pages", 5, "h")] });
  check("classify: cancelled is its own outcome and not ready", r.workflows.CI === "cancelled" && !r.ready, r);
  r = one({ runs: [ok("CI", 5, "older-head"), ok("Pages", 5, "h")] });
  check("classify: a run for another head is not evidence for this one", r.workflows.CI === "no_run", r);
  r = one({ runs: [{ workflow: "CI", conclusion: null, status: "in_progress", run_number: 8, head_sha: "h" }, ok("Pages", 5, "h")] });
  check("classify: a running workflow is pending, not failure", r.workflows.CI === "pending" && r.state === "missing-evidence", r);
  r = one({ tested_base: null });
  check("classify: an unknown tested base is never current", r.evidence === "unknown" && !r.ready, r);
  r = one({ pair_conflicts: [{ with: 4, files: ["x.txt"] }] });
  check("classify: a pair conflict is listed with the other PR and file, and is informational", r.ready && r.reasons.some((x) => /#4 in x\.txt/.test(x)), r);
  check("render: one row per PR with the state", /\| #1 \|[^\n]*\*\*ready\*\* \|/.test(render([one({})])));

  // ── End to end on the throwaway repository ────────────────────────────────
  const runs = (h) => [ok("CI", 3, h), ok("Pages", 3, h)];
  const input = [
    { number: 1, head: clean, tested_base: base, runs: runs(clean), check_runs: [] },
    { number: 2, head: changelog, tested_base: old, runs: runs(changelog), check_runs: [] },
    { number: 3, head: left, tested_base: old, runs: runs(left), check_runs: [] },
    { number: 4, head: right, tested_base: base, runs: [ok("CI", 3, right)], check_runs: [] },
  ];
  const rows = readiness({ repo, base: "main", prs: input, counted: COUNTED });
  check("readiness: ready / conflict / stale (2 behind) / missing evidence, with the pair named",
    same(rows.map((x) => x.state), ["ready", "conflict", "stale", "missing-evidence"]) && rows[2].behind === 2 && rows[2].pair_conflicts[0]?.with === 4, rows.map((x) => [x.state, x.behind, x.pair_conflicts]));
  const prsFile = path.join(tmp, "prs.json");
  fs.writeFileSync(prsFile, JSON.stringify(input));
  let c = spawnSync(process.execPath, [SCRIPT, "--repo", repo, "--base", "main", "--prs", prsFile], { encoding: "utf8" });
  check("CLI: prints the table and a count; exit 1 when not every PR is ready", c.status === 1 && /4 PRs: 1 ready, 1 conflict, 0 failing, 1 missing evidence, 1 stale/.test(c.stdout), c.stdout + c.stderr);
  fs.writeFileSync(prsFile, JSON.stringify([input[0]]));
  c = spawnSync(process.execPath, [SCRIPT, "--repo", repo, "--base", "main", "--prs", prsFile, "--json"], { encoding: "utf8" });
  check("CLI: exit 0 when every PR is ready; --json", c.status === 0 && JSON.parse(c.stdout)[0].ready === true, c.stdout + c.stderr);
  fs.writeFileSync(prsFile, JSON.stringify([{ ...input[0], head: "f".repeat(40) }]));
  c = spawnSync(process.execPath, [SCRIPT, "--repo", repo, "--base", "main", "--prs", prsFile], { encoding: "utf8" });
  check("CLI: a Git error exits 2 and says it is not a conflict", c.status === 2 && /git error \(not a conflict\)/.test(c.stderr), c.stdout + c.stderr);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

// ── Tests jobs name the revision they tested ─────────────────────────────────
{
  const yml = fs.readFileSync(path.join(ROOT, ".github/workflows/tests.yml"), "utf8");
  const jobs = yml.split(/^  (?=[a-z-]+:\n)/m);
  for (const id of ["worker-tests", "jekyll-build"]) {
    const j = jobs.find((x) => x.startsWith(id + ":")) || "";
    const step = /- name: Revision under test\n[\s\S]*?(?=\n      - |\n$)/.exec(j)?.[0] || "";
    check(`tests.yml ${id}: its job summary names the tested revision, the base and the head (#596)`,
      /git rev-parse HEAD/.test(step) && /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}/.test(step) &&
      /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha/.test(step) && /GITHUB_STEP_SUMMARY/.test(step) &&
      j.indexOf("Revision under test") < j.indexOf("npm ci"), step);
  }
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
