// One CI verdict (#572): the rule table, the verdict for every prerequisite
// outcome, merge-queue evidence for each constituent pull request, and the
// shape of the verdict workflow. Offline; the CLI runs against a loopback
// stand-in for the GitHub API.
// Standalone: node test/ci-verdict.mjs
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import {
  RULES_FILE, validateRules, verdict, attributeCommits, pickCheckRun,
  collectConstituents, checkWorkflowShape, readWorkflows, readRules, renderSummary,
} from "../scripts/ci-verdict.mjs";
import { HOLD_FILE, holdProblems, readHold } from "../scripts/migration-hold.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/ci-verdict.mjs");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail))); }
}
const codes = (out) => (out.problems || out).map((p) => p.code).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (o) => JSON.parse(JSON.stringify(o));

// ── The rule table ───────────────────────────────────────────────────────────
const RULES = readRules(ROOT);
check("rule table: " + RULES_FILE + " is valid", validateRules(RULES).length === 0, validateRules(RULES));
check("rule table: every prerequisite is required on pull_request and merge_group",
  RULES.prerequisites.every((r) => same([...r.required_on].sort(), ["merge_group", "pull_request"])), RULES.prerequisites.map((r) => [r.id, r.required_on]));
check("rule table: the verdict check is named \"CI verdict\"", RULES.verdict_name === "CI verdict");
const EVIDENCE = "Dependency review and source quality";   // the job's name in security-quality.yml (test/security-quality.mjs)
check("rule table: merge_group needs the dependency review job's evidence per pull request",
  same(RULES.constituent_evidence?.on, ["merge_group"]) && RULES.constituent_evidence?.check_name === EVIDENCE);

const bad = (mut) => { const r = clone(RULES); mut(r); return codes(validateRules(r)); };
check("rule table rejects: a skip with no reason", bad((r) => { r.prerequisites[0].skip_allowed_on = { pull_request: "" }; }).includes("skip-without-reason"));
check("rule table rejects: a skip on an event the verdict does not run on", bad((r) => { r.prerequisites[0].skip_allowed_on = { push: "pushes are covered elsewhere" }; }).includes("unknown-event"));
check("rule table rejects: a duplicate prerequisite id", bad((r) => { r.prerequisites.push(clone(r.prerequisites[0])); }).includes("duplicate-id"));
check("rule table rejects: the verdict job listed as its own prerequisite", bad((r) => { r.prerequisites[0].id = r.verdict_job; }).includes("verdict-is-prerequisite"));
check("rule table rejects: a prerequisite required on no event", bad((r) => { r.prerequisites[0].required_on = []; }).includes("no-required-on"));
check("rule table rejects: a workflow given as a path instead of a file name", bad((r) => { r.prerequisites[0].workflow = "workflows/tests.yml"; }).includes("bad-workflow"));
check("rule table rejects: an uncovered workflow without an issue", bad((r) => { delete r.uncovered[0].issue; }).includes("uncovered-without-issue"));
check("rule table rejects: an uncovered workflow without a reason", bad((r) => { r.uncovered[0].reason = "n/a"; }).includes("uncovered-without-reason"));

// ── Verdict fixtures ─────────────────────────────────────────────────────────
// Fixture rules: three prerequisites, one of which may be skipped on
// pull_request (with a reason), one required on pull_request only.
const R = {
  version: 1, workflow: "ci.yml", verdict_job: "verdict", verdict_name: "CI verdict",
  events: ["pull_request", "merge_group"],
  prerequisites: [
    { id: "tests", workflow: "tests.yml", required_on: ["pull_request", "merge_group"] },
    { id: "site", workflow: "site.yml", required_on: ["pull_request", "merge_group"], skip_allowed_on: { pull_request: "no site file changed in this pull request" } },
    { id: "review", workflow: "review.yml", required_on: ["pull_request"] },
  ],
  constituent_evidence: { on: ["merge_group"], check_name: "Dependency review" },
};
const N = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { result: v, outputs: {} }]));
const allOk = N({ tests: "success", site: "success", review: "success" });
const pr = (needs) => verdict({ event: "pull_request", needs, rules: R });

check("fixture rules are valid", validateRules(R).length === 0, validateRules(R));
let out = pr(allOk);
check("all success: verdict passes", out.ok && out.rows.every((r) => r.status === "ok"), out);
out = pr({ ...allOk, ...N({ tests: "failure" }) });
check("one failure: verdict fails, naming the prerequisite", !out.ok && same(codes(out), ["failure"]) && out.problems[0].id === "tests", out.problems);
out = pr({ ...allOk, ...N({ tests: "cancelled" }) });
check("one cancelled: verdict fails (a cancelled run is not a pass)", !out.ok && same(codes(out), ["cancelled"]) && out.problems[0].id === "tests", out.problems);
out = pr({ ...allOk, ...N({ tests: "skipped" }) });
check("unexpected skip: verdict fails when no rule allows the skip", !out.ok && same(codes(out), ["unexpected-skip"]) && out.problems[0].id === "tests", out.problems);
out = pr({ ...allOk, ...N({ site: "skipped" }) });
check("allowed skip: verdict passes and records the reason", out.ok && /skip allowed: no site file changed/.test(out.rows.find((r) => r.id === "site").why), out.rows);
out = verdict({ event: "merge_group", needs: { ...allOk, ...N({ site: "skipped" }) }, rules: R, constituents: [{ pr: 1, head_sha: "a", conclusion: "success" }] });
check("allowed skip is per event: the same skip fails on merge_group", !out.ok && same(codes(out), ["unexpected-skip"]), out.problems);
const { tests: _t, ...noTests } = allOk;
out = pr(noTests);
check("missing prerequisite: verdict fails when a ruled job is absent from needs (renamed or deleted)", !out.ok && same(codes(out), ["missing"]) && out.problems[0].id === "tests", out.problems);
out = pr({ ...allOk, ...N({ extra: "success" }) });
check("unlisted prerequisite: a job in needs with no rule fails the verdict", !out.ok && same(codes(out), ["unlisted-prerequisite"]) && out.problems[0].id === "extra", out.problems);
out = pr({ ...allOk, tests: { result: "neutral" } });
check("unknown result: anything but success/failure/cancelled/skipped fails", !out.ok && same(codes(out), ["unknown-result"]), out.problems);
out = pr({ ...allOk, tests: {} });
check("no result at all: fails as unknown-result", !out.ok && same(codes(out), ["unknown-result"]), out.problems);
out = verdict({ event: "push", needs: allOk, rules: R });
check("an event the rules do not name fails the verdict", !out.ok && codes(out).includes("unknown-event"), out.problems);
out = verdict({ event: "merge_group", needs: { ...allOk, ...N({ review: "failure" }) }, rules: R, constituents: [{ pr: 1, head_sha: "a", conclusion: "success" }] });
check("a prerequisite not required on this event does not decide it", out.ok && out.rows.find((r) => r.id === "review").status === "not-required", out);
out = pr({ ...allOk, ...N({ tests: "failure", site: "cancelled" }) });
check("several problems are all reported", same(codes(out), ["cancelled", "failure"]), out.problems);
out = verdict({ event: "pull_request", needs: allOk, rules: { ...R, version: 2 } });
check("an invalid rule table fails the verdict", !out.ok && codes(out).includes("rules-bad-version"), out.problems);

// ── merge_group: constituent evidence ────────────────────────────────────────
const mg = (constituents, evidenceProblems) => verdict({ event: "merge_group", needs: allOk, rules: R, constituents, evidenceProblems });
out = mg([{ pr: 11, head_sha: "aaa", conclusion: "success" }, { pr: 12, head_sha: "bbb", conclusion: "success" }]);
check("merge_group, evidence present for every pull request: passes", out.ok, out.problems);
out = mg([{ pr: 11, head_sha: "aaa", conclusion: "success" }, { pr: 12, head_sha: "bbb", conclusion: null }]);
check("merge_group, one pull request has no Dependency review: fails naming it", !out.ok && same(codes(out), ["evidence-not-success"]) && out.problems[0].id === "#12" && /absent/.test(out.problems[0].detail), out.problems);
out = mg([{ pr: 11, head_sha: "aaa", conclusion: "failure" }]);
check("merge_group, a failed Dependency review: fails", !out.ok && same(codes(out), ["evidence-not-success"]), out.problems);
out = mg([{ pr: 11, head_sha: "aaa", conclusion: "skipped" }]);
check("merge_group, a skipped Dependency review is not evidence", !out.ok && same(codes(out), ["evidence-not-success"]), out.problems);
out = mg([]);
check("merge_group, no pull requests found: fails", !out.ok && same(codes(out), ["evidence-empty"]), out.problems);
out = mg(null);
check("merge_group, evidence not collected: fails closed", !out.ok && same(codes(out), ["evidence-missing"]), out.problems);
out = mg([{ pr: 11, head_sha: "aaa", conclusion: "success" }], [{ code: "unattributed-commit", detail: "ccc" }]);
check("merge_group, a commit attributed to no pull request: fails", !out.ok && same(codes(out), ["evidence-unattributed-commit"]), out.problems);
out = pr(allOk);
check("pull_request does not ask for constituent evidence", out.ok, out.problems);

check("attribution: merge-commit subject", same(attributeCommits([{ sha: "1", message: "Merge pull request #41 from o/b\n\nbody" }]).prs, [41]));
check("attribution: squash subject", same(attributeCommits([{ sha: "1", message: "Fix the thing (#42)" }]).prs, [42]));
check("attribution: commit-to-pull association", same(attributeCommits([{ sha: "1", message: "wip", pulls: [43] }]).prs, [43]));
check("attribution: the queue ref names the last pull request", same(attributeCommits([], "refs/heads/gh-readonly-queue/main/pr-44-" + "f".repeat(40)).prs, [44]));
const att = attributeCommits([{ sha: "1", message: "Fix (#45)" }, { sha: "2", message: "orphan" }]);
check("attribution: an unattributed commit is reported", same(att.prs, [45]) && same(att.unattributed, ["2"]), att);

const runs = [
  { id: 1, name: "Dependency review", conclusion: "failure", started_at: "2026-12-14T10:00:00Z" },
  { id: 2, name: "Security and quality / Dependency review", conclusion: "success", started_at: "2026-12-14T11:00:00Z" },
  { id: 3, name: "Not Dependency review", conclusion: "success", started_at: "2026-12-14T12:00:00Z" },
];
check("check run: the newest matching run wins, including a reusable-workflow prefix", pickCheckRun(runs, "Dependency review")?.id === 2);
check("check run: a name that only contains the check name does not match", pickCheckRun([runs[2]], "Dependency review") === null);

function fakeApi(table) {
  const calls = [];
  const api = async (p) => { calls.push(p); if (!(p in table)) throw new Error("unexpected GET " + p); return table[p]; };
  return { api, calls };
}
const REPO = "o/r";
const API = {
  "/repos/o/r/compare/base...head": { total_commits: 3, commits: [
    { sha: "c1", commit: { message: "Merge pull request #11 from o/a" } },
    { sha: "c2", commit: { message: "Tidy (#12)" } },
    { sha: "c3", commit: { message: "a commit of #11" } },
  ] },
  "/repos/o/r/commits/c3/pulls": [{ number: 11 }],
  "/repos/o/r/pulls/11": { head: { sha: "h11" } },
  "/repos/o/r/pulls/12": { head: { sha: "h12" } },
  "/repos/o/r/commits/h11/check-runs?per_page=100": { check_runs: [runs[1]] },
  "/repos/o/r/commits/h12/check-runs?per_page=100": { check_runs: [] },
};
{
  const { api, calls } = fakeApi(API);
  const got = await collectConstituents({ api, repo: REPO, baseSha: "base", headSha: "head", headRef: "refs/heads/gh-readonly-queue/main/pr-12-abcdef0", checkName: "Dependency review" });
  check("collect: maps the group's commits to pull requests and reads each head's check runs",
    same(got.constituents.map((c) => [c.pr, c.head_sha, c.conclusion]), [[11, "h11", "success"], [12, "h12", null]]) && got.problems.length === 0, got);
  check("collect: asks for commit-to-pull association only when the subject names no pull request", calls.filter((c) => c.endsWith("/pulls")).length === 1, calls);
  out = mg(got.constituents, got.problems);
  check("collect → verdict: pull request #12 without evidence fails the queue commit", !out.ok && out.problems.some((p) => p.id === "#12"), out.problems);
}
{
  const t = clone(API);
  t["/repos/o/r/compare/base...head"].total_commits = 400;
  t["/repos/o/r/commits/c3/pulls"] = [];
  const got = await collectConstituents({ api: fakeApi(t).api, repo: REPO, baseSha: "base", headSha: "head", headRef: "", checkName: "Dependency review" });
  check("collect: a truncated comparison and an orphan commit are both problems", same(codes(got.problems), ["too-many-commits", "unattributed-commit"]), got.problems);
}

// ── Workflow shape ───────────────────────────────────────────────────────────

const CI = `name: CI
on:
  pull_request:
    branches: [main]
  merge_group:
    types: [checks_requested]
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  tests:
    uses: ./.github/workflows/tests.yml
  security:
    uses: ./.github/workflows/security-quality.yml
  verdict:
    name: CI verdict
    needs: [tests, security]
    if: always()
    runs-on: ubuntu-latest
    permissions:
      contents: read
      checks: read
    steps:
      - run: node scripts/ci-verdict.mjs
`;
const CALLEE = (extra = "") => `name: X\non:\n  workflow_call:\n  push:\n    branches: [main]\n${extra}concurrency:\n  group: x-\${{ github.ref }}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n`;
const goodFiles = () => ({
  "ci.yml": CI,
  "tests.yml": CALLEE(),
  "security-quality.yml": CALLEE(),
  "pages.yml": "on:\n  pull_request:\n  push:\njobs: {}\n",
  "attest.yml": "on:\n  pull_request:\n    paths: [x]\njobs: {}\n",
  "deploy.yml": "on:\n  push:\njobs: {}\n",
  "intel-coverage.yml": "on:\n  push:\njobs: {}\n",
  "intel-infrastructure.yml": "on:\n  pull_request:\n    paths: [x]\n  workflow_dispatch:\njobs: {}\n",
});
const shape = (mut, rules = RULES) => { const f = goodFiles(); mut?.(f); return codes(checkWorkflowShape({ files: f, rules, load })); };
check("shape: a conforming ci.yml and callees pass", shape().length === 0, shape());
const edit = (from, to) => (f) => { f["ci.yml"] = f["ci.yml"].replace(from, to); };
check("shape: verdict without if: always() fails", shape(edit("    if: always()\n", "")).includes("verdict-not-always"));
check("shape: verdict on success() fails", shape(edit("if: always()", "if: success()")).includes("verdict-not-always"));
check("shape: ${{ always() }} is accepted", shape(edit("if: always()", "if: ${{ always() }}")).length === 0, shape(edit("if: always()", "if: ${{ always() }}")));
check("shape: needs differing from the rule table fails", shape(edit("needs: [tests, security]", "needs: [tests]")).includes("needs-mismatch"));
check("shape: ci.yml without merge_group fails", shape(edit("  merge_group:\n    types: [checks_requested]\n", "")).includes("verdict-trigger-missing"));
check("shape: a path-filtered verdict trigger fails", shape(edit("    branches: [main]\n", "    branches: [main]\n    paths: [src/**]\n")).includes("verdict-path-filtered"));
check("shape: a renamed verdict job fails", shape(edit("name: CI verdict", "name: Verdict")).includes("verdict-name"));
check("shape: write permission on the verdict fails", shape(edit("checks: read", "checks: write")).includes("write-permission"));
check("shape: a prerequisite that is not a reusable call fails", shape(edit("uses: ./.github/workflows/tests.yml", "uses: ./.github/workflows/other.yml")).includes("prerequisite-not-called"));
check("shape: a called workflow without workflow_call fails", shape((f) => { f["tests.yml"] = f["tests.yml"].replace("  workflow_call:\n", ""); }).includes("called-without-workflow_call"));
check("shape: a called workflow still on pull_request (it would run twice) fails", shape((f) => { f["tests.yml"] = CALLEE().replace("  workflow_call:\n", "  workflow_call:\n  pull_request:\n"); }).includes("called-also-on-pull_request"));
check("shape: a path-filtered called workflow fails", shape((f) => { f["tests.yml"] = CALLEE().replace("    branches: [main]\n", "    branches: [main]\n    paths: [x]\n"); }).includes("called-path-filtered"));
check("shape: a called workflow sharing ci.yml's concurrency group fails", shape((f) => { f["tests.yml"] = CALLEE().replace("x-${{ github.ref }}", "ci-${{ github.ref }}"); }).includes("concurrency-deadlock"));
check("shape: a new pull_request workflow outside the verdict and not listed as uncovered fails", shape((f) => { f["new.yml"] = "on: pull_request\njobs: {}\n"; }).includes("workflow-not-covered"));
check("shape: a merge_group workflow outside the verdict fails too", shape((f) => { f["new.yml"] = "on:\n  merge_group:\njobs: {}\n"; }).includes("workflow-not-covered"));
check("shape: an uncovered entry for a deleted workflow fails", shape((f) => { delete f["deploy.yml"]; }).includes("uncovered-stale"));
check("shape: a pull_request workflow left out of the rules fails, e.g. the Pages workflow (#572)", shape(null, { ...RULES, uncovered: RULES.uncovered.filter((u) => u.workflow !== "pages.yml") }).includes("workflow-not-covered"));
check("shape: a missing ci.yml is reported", shape((f) => { delete f["ci.yml"]; }).includes("verdict-workflow-missing"));
check("shape: invalid YAML is reported", shape((f) => { f["tests.yml"] = "on: [\n"; }).includes("yaml-error"));

check("shape: a called workflow handed secrets (secrets: inherit) fails (#131)", shape(edit("    uses: ./.github/workflows/tests.yml\n", "    uses: ./.github/workflows/tests.yml\n    secrets: inherit\n")).includes("secrets-passed"));
check("shape: a verdict workflow on pull_request_target fails (#131)", shape(edit("  merge_group:\n", "  pull_request_target:\n  merge_group:\n")).includes("verdict-on-pull_request_target"));

// The real tree: ci.yml exists (#572) and must conform exactly.
const realShape = checkWorkflowShape({ files: readWorkflows(ROOT), rules: RULES, load });
{
  // The coverage records repeat npm test. They run on main only (owner decision,
  // 2026-12-24); npm test itself stays on every pull request through ci.yml.
  const on = load(readWorkflows(ROOT)["intel-coverage.yml"]).on;
  check("real tree: the coverage workflow runs on push to main only (#1077)", JSON.stringify(on) === '{"push":{"branches":["main"]}}', on);
}
check("real tree: workflows match " + RULES_FILE, realShape.length === 0, realShape);

// ── The migration hold (#1726) ───────────────────────────────────────────────
{
  const M = { "0001_a.sql": "a", "0002_b.sql": "b" };
  const hold = (over = {}) => codes(holdProblems({ main: { held: true, migrations: M }, tree: { held: true, migrations: M }, files: [{ filename: "docs/x.md" }], evidence: null, ...over }));
  const tree = (migrations, held = true) => ({ held, migrations });
  check("hold: a change outside migrations/ passes", same(hold(), []));
  check("hold: an added migration fails", same(hold({ tree: tree({ ...M, "0003_c.sql": "c" }), files: [{ filename: "migrations/0003_c.sql" }] }), ["migration-hold"]));
  check("hold: a changed migration fails", same(hold({ tree: tree({ ...M, "0002_b.sql": "z" }), files: [{ filename: "migrations/0002_b.sql" }] }), ["migration-hold"]));
  check("hold: a removed migration fails", same(hold({ tree: tree({ "0001_a.sql": "a" }), files: [{ filename: "migrations/0002_b.sql" }] }), ["migration-hold"]));
  check("hold: a rename out of migrations/ fails", same(hold({ tree: tree({ "0001_a.sql": "a" }), files: [{ filename: "docs/b.sql", previous_filename: "migrations/0002_b.sql" }] }), ["migration-hold"]));
  check("hold: a stacked pull request fails for the migration of the one below it", same(hold({ tree: tree({ ...M, "0003_c.sql": "c" }), files: [] }), ["migration-hold"]));
  check("hold: a branch from before the last migration passes", same(hold({ tree: tree({ "0001_a.sql": "a" }) }), []));
  check("hold: without the marker on main nothing is refused", same(hold({ main: { held: false, migrations: M }, tree: tree({ ...M, "0003_c.sql": "c" }), files: [{ filename: "migrations/0003_c.sql" }] }), []));
  check("hold: a branch from before the marker does not count as removing it", same(hold({ tree: tree(M, false) }), []));
  check("hold: removing only the marker passes with evidence", same(hold({ tree: tree(M, false), files: [{ filename: HOLD_FILE }] }), []));
  check("hold: removing the marker with another file fails", same(hold({ tree: tree(M, false), files: [{ filename: HOLD_FILE }, { filename: "docs/x.md" }] }), ["hold-removed-with-other-changes"]));
  check("hold: moving the marker away fails", same(hold({ tree: tree(M, false), files: [{ filename: "docs/hold.json", previous_filename: HOLD_FILE }] }), ["hold-removed-with-other-changes"]));
  check("hold: removing the marker with a migration fails twice", same(hold({ tree: tree({ ...M, "0003_c.sql": "c" }, false), files: [{ filename: HOLD_FILE }, { filename: "migrations/0003_c.sql" }] }), ["hold-removed-with-other-changes", "migration-hold"]));
  check("hold: removing the marker without evidence fails", same(hold({ tree: tree(M, false), files: [{ filename: HOLD_FILE }], evidence: "missing" }), ["hold-removed-without-evidence"]));
  check("hold: the verdict carries it", !verdict({ event: "pull_request", needs: N({ tests: "success", security: "success" }), rules: RULES, holdProblems: [{ code: "migration-hold", detail: "x" }] }).ok);
  const answers = { github: [{ name: "ci-verdict.json" }, { name: "migration-hold.json" }], list: [{ name: "0001_a.sql", sha: "a" }], cmp: { files: [] } };
  const read = (over, head = "h") => readHold({ repo: "o/r", head, root: ROOT, api: async (p) => { const a = { ...answers, ...over }, v = p.includes("/compare/") ? a.cmp : p.includes("/migrations?") ? a.list : a.github; if (v === null) throw new Error("HTTP 500"); return v; } }).then(codes);
  for (const [name, over] of Object.entries({ "the marker cannot be read": { github: null }, "the list of .github/ is empty": { github: [] }, "the migrations cannot be read": { list: null }, "the list of migrations is cut off": { list: Array(1000).fill(answers.list[0]) }, "the changed files cannot be read": { cmp: null }, "the changed files are cut off": { cmp: { files: Array(300).fill({ filename: "x" }) } }, "the answer has no file list": { cmp: {} } }))
    check(`hold: fails closed when ${name}`, same(await read(over), ["hold-unreadable"]));
  check("hold: fails closed when the event names no head", same(await read({}, null), ["hold-unreadable"]));
}

// ── CLI ──────────────────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ci-verdict-"));
function cli(env, args = []) {
  const summary = path.join(tmp, "summary-" + Math.random().toString(36).slice(2) + ".md");
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" };
}
const realNeeds = (o) => JSON.stringify(N(o));
// merge_group end to end, against a loopback stand-in for the API.
const MG_API = {
  "/repos/o/r/contents/.github?ref=main": [{ name: "ci-verdict.json" }],
  "/repos/o/r/compare/b0...h0": { total_commits: 2, commits: [
    { sha: "m1", commit: { message: "Merge pull request #21 from o/x" } },
    { sha: "m2", commit: { message: "Merge pull request #22 from o/y" } },
  ] },
  "/repos/o/r/pulls/21": { head: { sha: "p21" } },
  "/repos/o/r/pulls/22": { head: { sha: "p22" } },
  "/repos/o/r/commits/p21/check-runs?per_page=100": { check_runs: [{ id: 5, name: "Security and quality / " + EVIDENCE, conclusion: "success", started_at: "2026-12-14T10:00:00Z" }] },
  "/repos/o/r/commits/p22/check-runs?per_page=100": { check_runs: [{ id: 6, name: "Security and quality / " + EVIDENCE, conclusion: "success", started_at: "2026-12-14T10:00:00Z" }] },
};
let seenAuth = null;
const server = http.createServer((req, res) => {
  seenAuth = req.headers.authorization;
  const body = MG_API[req.url];
  res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? { message: "Not Found" }));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
const eventFile = path.join(tmp, "event.json");
fs.writeFileSync(eventFile, JSON.stringify({ merge_group: { base_sha: "b0", head_sha: "h0", head_ref: "refs/heads/gh-readonly-queue/main/pr-22-" + "e".repeat(40) } }));
const mgEnv = { GITHUB_EVENT_NAME: "merge_group", GITHUB_EVENT_PATH: eventFile, GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: apiUrl, GITHUB_TOKEN: "fixture-token", NEEDS_JSON: realNeeds({ tests: "success", security: "success" }) };
const cliAsync = (env, args = []) => new Promise((ok) => {
  const summary = path.join(tmp, "mg-" + Math.random().toString(36).slice(2) + ".md");
  const c = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...env } });
  let o = ""; c.stdout.on("data", (d) => { o += d; }); c.stderr.on("data", (d) => { o += d; });
  c.on("close", (code) => ok({ code, out: o, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" }));
});
const prEvent = path.join(tmp, "pr-event.json");
fs.writeFileSync(prEvent, JSON.stringify({ pull_request: { head: { sha: "ph" } } }));
const prEnv = { ...mgEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: prEvent };
let r = await cliAsync(mgEnv);
check("CLI merge_group: both pull requests reviewed → exit 0", r.code === 0, r.out);
check("CLI merge_group: the API is called with the job token", seenAuth === "Bearer fixture-token", seenAuth);
MG_API["/repos/o/r/commits/p22/check-runs?per_page=100"] = { check_runs: [] };
r = await cliAsync(mgEnv);
check("CLI merge_group: pull request #22 without Dependency review → exit 1, naming it", r.code === 1 && /evidence-not-success::#22/.test(r.out), r.out);
delete MG_API["/repos/o/r/pulls/21"];
r = await cliAsync(mgEnv);
check("CLI merge_group: an API error fails closed", r.code === 1 && /evidence-collection-failed/.test(r.out), r.out);
r = await cliAsync({ ...prEnv, NEEDS_JSON: realNeeds({ tests: "success", security: "success" }) });
check("CLI: all success on a pull request exits 0 and writes a job summary", r.code === 0 && /✅ CI verdict \(pull_request\)/.test(r.summary) && /\| tests \| yes \| success \| ok \|/.test(r.summary), r);
r = await cliAsync({ ...prEnv, NEEDS_JSON: realNeeds({ tests: "cancelled", security: "success" }) });
check("CLI: a cancelled Tests run makes the verdict red, not skipped", r.code === 1 && /::error title=CI verdict cancelled::tests: cancelled/.test(r.out) && /❌/.test(r.summary), r.out);
r = await cliAsync({ ...prEnv, NEEDS_JSON: realNeeds({ tests: "success" }) });
check("CLI: a prerequisite missing from needs exits 1", r.code === 1 && /CI verdict missing::security/.test(r.out), r.out);
r = await cliAsync({ ...prEnv, NEEDS_JSON: "not json" });
check("CLI: unreadable needs exits 1", r.code === 1 && /NEEDS_JSON is not JSON/.test(r.out), r.out);

// The migration hold on a pull request, end to end: a small repository as the
// checkout, and the same loopback API as main.
{
  const repo = path.join(tmp, "repo"), git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, encoding: "utf8" });
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  put(RULES_FILE, JSON.stringify(RULES)); put("migrations/0001_a.sql", "SELECT 1;\n"); put(HOLD_FILE, "{}");
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "main");
  const blob = git("rev-parse", "HEAD:migrations/0001_a.sql").stdout.trim();
  const HELD = [{ name: "ci-verdict.json" }, { name: "migration-hold.json" }];
  const run = async (files, main = HELD) => {
    git("add", "-A"); git("commit", "-qm", "change", "--allow-empty");
    MG_API["/repos/o/r/contents/.github?ref=main"] = main;
    MG_API["/repos/o/r/contents/migrations?ref=main"] = [{ name: "0001_a.sql", sha: blob }];
    MG_API["/repos/o/r/compare/main...ph"] = { files: files.map((filename) => ({ filename })) };
    return cliAsync({ ...prEnv, NEEDS_JSON: realNeeds({ tests: "success", security: "success" }) }, ["--root", repo]);
  };
  r = await run(["docs/x.md"]);
  check("CLI hold: a pull request without a migration passes during the hold", r.code === 0, r.out);
  put("migrations/9999_x.sql", "SELECT 2;\n");
  r = await run(["migrations/9999_x.sql"]);
  check("CLI hold: a new migration fails, by name", r.code === 1 && /migration-hold::.*9999_x\.sql/.test(r.out) && /❌/.test(r.summary), r.out);
  r = await run(["migrations/9999_x.sql"], [{ name: "ci-verdict.json" }]);
  check("CLI hold: the same pull request passes once main has no marker", r.code === 0, r.out);
  MG_API["/repos/o/r/compare/b0...h0"].files = []; MG_API["/repos/o/r/compare/main...h0"] = { files: [{ filename: "migrations/9999_x.sql" }] };
  MG_API["/repos/o/r/contents/.github?ref=main"] = HELD;
  r = await cliAsync(mgEnv, ["--root", repo]);
  check("CLI hold: a queue commit with a migration fails too", r.code === 1 && /migration-hold::/.test(r.out), r.out);
  fs.rmSync(path.join(repo, "migrations/9999_x.sql")); fs.rmSync(path.join(repo, HOLD_FILE));
  r = await run([HOLD_FILE]);
  check("CLI hold: removing the marker without valid evidence fails", r.code === 1 && /hold-removed-without-evidence/.test(r.out), r.out);
  put("scripts/release-schema-gate.mjs", "process.exit(process.argv.includes('--require') && process.argv.includes('168') ? 0 : 1);\n");
  r = await run([HOLD_FILE]);
  check("CLI hold: removing only the marker passes when the release gate accepts the evidence", r.code === 0, r.out);
  delete MG_API["/repos/o/r/compare/main...ph"];
  r = await cliAsync({ ...prEnv, NEEDS_JSON: realNeeds({ tests: "success", security: "success" }) }, ["--root", repo]);
  check("CLI hold: an unreadable file list fails closed", r.code === 1 && /hold-unreadable/.test(r.out), r.out);
}
server.close();

r = cli({}, ["--shape"]);
const shapeExpected = realShape.length === 0 ? 0 : 1;
check("CLI --shape: exit code matches the real-tree shape result", r.code === shapeExpected, r.out);
check("summary: renders a row per prerequisite", (renderSummary("pull_request", pr(allOk)).match(/^\| (tests|site|review) \|/gm) || []).length === 3);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
