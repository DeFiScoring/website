// Leaving out the browser jobs for internal documents (#1729).
// node test/browser-scope.mjs   (offline; git and jq on throwaway input)
//
// The rule is only safe if it fails closed, so this runs the real step of
// "Tests result" on every combination of job results, the real decision on
// real merge commits, and looks for browser scripts that read a file the rule
// calls internal.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decide, isInternal, changedFiles } from "../scripts/browser-scope.mjs";
import { propose, percentile } from "../scripts/suite-budgets.mjs";
import { loadWorkflow, stepRuns } from "./lib/workflow-step.mjs";
import { slowest, SLOWEST, report, summaryRecord } from "./lib/run-summary.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); } else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail).slice(0, 6000))); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browser-scope-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

// ── The decision ─────────────────────────────────────────────────────────────
const pr = (...files) => decide({ event: "pull_request", files }).browser;
check("only internal documents: skip", pr("docs/STATUS.md", "docs/process/shared-files.md", "_changelog/1729-x.md") === "skip");
{
  const run = ["_docs/methodology.md", "dashboard/score.html", "worker/index.js", "scripts/browser-scope.mjs", ".github/workflows/tests.yml", "package.json", "test/run.mjs", "README.md",
    "docs", "docs/contract-index.json", "docs/a.mdx", "docs/models/cards/x.md", "docsx/a.md", "assets/docs/a.md", "docs/design/tokens.json", "docs/intel/financial-invariants.md", "_changelog/1115-stress-benchmarks.md"];
  const wrong = run.filter((f) => pr("docs/STATUS.md", f) !== "run");
  check("one other file, or a document that a browser step reads, runs them all", wrong.length === 0, wrong);
}
check("another event, an unreadable list, an empty list or a broken entry runs them",
  [{ event: "push", files: ["docs/a.md"] }, { event: "merge_group", files: ["docs/a.md"] }, { event: undefined, files: ["docs/a.md"] }, { event: "pull_request", files: null }, { event: "pull_request", files: [] }, { event: "pull_request", files: ["docs/a.md", null] }]
    .every((x) => decide(x).browser === "run"));

// ── On real merge commits ────────────────────────────────────────────────────
{
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: tmp, encoding: "utf8" }).trim();
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), t); };
  const body = "the same words in both places\n".repeat(20);
  git("init", "-q", "-b", "main"); put("docs/a.md", "a\n"); put("assets/x.js", body); git("add", "."); git("commit", "-qm", "base");
  const branch = (name, fn) => { git("checkout", "-q", "-b", name, "main~0"); fn(); git("add", "-A"); git("commit", "-qm", name); git("checkout", "-q", "main"); };
  const cli = () => {
    const out = path.join(tmp, "..", path.basename(tmp) + "-out"); fs.writeFileSync(out, "");
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/browser-scope.mjs")], { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_OUTPUT: out } });
    const o = fs.readFileSync(out, "utf8"); fs.rmSync(out); return { code: r.status, out: o.trim(), text: r.stdout };
  };
  const merged = (name) => { git("checkout", "-q", "--detach", "main"); git("merge", "-q", "--no-ff", "--no-edit", name); const r = { files: changedFiles(tmp), ...cli() }; git("checkout", "-q", "main"); return r; };
  branch("doc", () => put("docs/é b.md", "b\n"));
  branch("moved", () => { fs.renameSync(path.join(tmp, "assets/x.js"), path.join(tmp, "docs/x.js")); });
  // main moves on after the branches: its own changes are not the pull request's.
  put("worker/y.js", "y\n"); git("add", "-A"); git("commit", "-qm", "main moves");
  const doc = merged("doc"), moved = merged("moved"), plain = { files: changedFiles(tmp), ...cli() };
  check("a merge commit that adds a document: skip, whatever its name and whatever main changed", doc.code === 0 && doc.out === "browser=skip" && doc.files.join() === "docs/é b.md", doc);
  check("a page file moved into docs/ counts as a change of the page file", moved.out === "browser=run" && moved.files.includes("assets/x.js"), moved);
  check("a checkout that is not a merge commit runs them", plain.files === null && plain.code === 0 && plain.out === "browser=run", plain);
}

// ── No browser script reads a file the rule calls internal ───────────────────
{
  const wf = loadWorkflow(".github/workflows/tests.yml", ROOT);
  const scripts = new Set();
  for (const j of Object.keys(wf.jobs).filter((k) => /^(site-build|browser-)/.test(k))) for (const s of wf.jobs[j].steps) for (const m of String(s.run || "").matchAll(/\b(?:test|scripts|tools)\/[\w./-]+\.[cm]?js\b/g)) scripts.add(m[0]);
  const readers = [], seen = new Set();
  const visit = (f, from) => {
    if (seen.has(f) || !fs.existsSync(path.join(ROOT, f))) return; seen.add(f);
    const code = fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    for (const m of code.matchAll(/["'`/](?:\.\.\/)*((?:docs|_changelog)\/[\w./-]*\w)/g)) {
      // A folder counts when a document directly under it would be internal.
      const abs = path.join(ROOT, m[1]), dir = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
      if (fs.existsSync(abs) && isInternal(dir ? m[1].replace(/\/?$/, "/x.md") : m[1])) readers.push(`${from}: ${m[1]}`);
    }
    for (const m of code.matchAll(/(?:from\s*|import\s*\(?\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) visit(path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])), from);
  };
  for (const f of scripts) visit(f, f);
  const left = [...new Set(readers)];
  check(`no script of the ${scripts.size} that the browser jobs run names an internal document`, scripts.size > 60 && left.length === 0, left);
}

// ── The job conditions ───────────────────────────────────────────────────────
const wf = loadWorkflow(".github/workflows/tests.yml", ROOT);
{
  const at = (event, result, browser, scope = "all") => {
    const v = { "github.event_name": event, "inputs.scope": scope, "needs.scope.result": result, "needs.scope.outputs.browser": browser };
    // GitHub counts a failed or skipped job in `needs` as "not success()".
    return { lookup: (k) => v[k], failed: result !== "success" && result !== "" };
  };
  const runs = (c) => String(stepRuns(wf.jobs["site-build"].if, c));
  check("the browser jobs are left out only when the decision succeeded and said skip", runs(at("pull_request", "success", "skip")) === "false" &&
    [["success", "run"], ["success", ""], ["failure", "skip"], ["cancelled", "skip"], ["skipped", ""], ["failure", ""]].every(([r, b]) => runs(at("pull_request", r, b)) === "true"));
  check("a deploy builds the site here, without the decision", runs(at("push", "skipped", "", "site")) === "true" && stepRuns(wf.jobs.scope.if, at("push", "", "", "site")) === false);
  // The browser jobs follow the build: left out with it, and only with it.
  check("each browser job runs exactly when the site build succeeded", ["browser-1", "browser-2", "browser-3"].every((j) => ["success", "failure", "cancelled", "skipped"].every((r) => stepRuns(wf.jobs[j].if, { lookup: (k) => (k === "needs.site-build.result" ? r : ""), failed: true }) === (r === "success"))));
  check("the decision runs on every pull request, reads the merge commit and cannot fail quietly", stepRuns(wf.jobs.scope.if, at("pull_request", "", "")) === true && !wf.jobs.scope["continue-on-error"] &&
    wf.jobs.scope.steps.every((s) => !s["continue-on-error"] && !s.if) && wf.jobs.scope.steps.some((s) => s.with?.["fetch-depth"] === 2) && wf.jobs.scope.outputs.browser === "${{ steps.decide.outputs.browser }}");
  check("the suites do not wait for the decision and are never left out by it", !wf.jobs["worker-tests"].needs && !/scope\.outputs/.test(String(wf.jobs["worker-tests"].if)));
}

// ── "Tests result", its own step on every combination ────────────────────────
{
  const step = wf.jobs.required.steps[0], R = ["success", "failure", "cancelled", "skipped"];
  const cases = [], BR = ["browser-1", "browser-2", "browser-3", "browser-evidence"];
  // Every result for the build, one browser job and the rest of them; which one it is goes round.
  let turn = 0;
  for (const event of ["pull_request", "merge_group", "push"]) for (const scope of R) for (const browser of ["skip", "run", ""]) for (const w of R) for (const site of R) for (const one of R) for (const rest of R) {
    const left = event === "pull_request" && scope === "success" && browser === "skip";
    const fine = (r) => r === "success" || (left && r === "skipped");
    const ok = w === "success" && fine(site) && fine(one) && fine(rest) && (scope === "success" || (scope === "skipped" && event !== "pull_request"));
    const outputs = browser ? { browser } : {}, odd = BR[turn++ % BR.length];
    cases.push({ event, ok, needs: { scope: { result: scope, outputs }, "worker-tests": { result: w, outputs: {} }, "site-build": { result: site, outputs: {} }, ...Object.fromEntries(BR.map((k) => [k, { result: k === odd ? one : rest, outputs: {} }])) } });
  }
  const shell = (c) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { encoding: "utf8", env: { PATH: process.env.PATH, EVENT: c.event, NEEDS: c.raw ?? JSON.stringify(c.needs), GITHUB_STEP_SUMMARY: path.join(tmp, "summary.md") } });
  // Every case that must pass, and every failing case that is one result away from passing.
  const good = cases.filter((c) => c.ok);
  const near = cases.filter((c) => !c.ok && good.some((g) => g.event === c.event && JSON.stringify(g.needs.scope.outputs) === JSON.stringify(c.needs.scope.outputs) && Object.keys(c.needs).filter((k) => c.needs[k].result !== g.needs[k].result).length === 1));
  const wrong = [...good, ...near].filter((c) => (shell(c).status === 0) !== c.ok);
  check(`Tests result: ${good.length} accepted and ${near.length} refused combinations of results come out right`, good.length === 22 && near.length > 200 && wrong.length === 0, wrong.slice(0, 3));
  const base = good.find((c) => c.event === "pull_request").needs, without = (k) => { const { [k]: gone, ...rest } = base; return JSON.stringify(rest); };
  check("Tests result: any missing job, an empty list or text that is not JSON fails", [...Object.keys(base).map(without), "{}", "", " ", "null", "[]", "not json"].every((raw) => shell({ event: "pull_request", raw }).status !== 0));
  const said = shell({ event: "pull_request", needs: { ...base, "worker-tests": { result: "failure", outputs: {} } } });
  check("Tests result: a failure names the job", said.status === 1 && /::error::worker-tests ended failure/.test(said.stdout), said);
}

// ── Times: the slowest suites and the budget proposal ────────────────────────
{
  const rows = Array.from({ length: 30 }, (_, i) => ({ name: `s${i}`, code: 0, passed: 1, total: 1, refused: 0, ms: (i + 1) * 1000 }));
  const s = slowest([...rows, { name: "untimed" }]);
  check("slowest: the longest first, twenty of them, with the time of all timed suites", s.rows.length === SLOWEST && s.rows[0].name === "s29" && s.ms === 465000 && s.timed === 30, s);
  check("slowest: nothing timed is null, not zero", slowest([{ name: "a" }]).ms === null);
  const md = path.join(tmp, "md.md");
  report(rows, { env: { GITHUB_STEP_SUMMARY: md }, log: () => {} });
  check("the job summary shows them above the full table", /#### Slowest 20 of 30 timed suites; all together 465\.0 s of work[\s\S]*\| `s29` \| 30\.0 \|[\s\S]*First failing check or reason/.test(fs.readFileSync(md, "utf8")));
  check("the run summary keeps each time, null when not measured", summaryRecord([rows[0], { name: "x", code: 0, passed: 1, total: 1 }]).rows.map((r) => r.ms).join() === "1000,");

  check("percentile: always a measured time", percentile([5, 1, 9, 3], 95) === 9 && percentile([5, 1, 9, 3], 50) === 3 && percentile([], 95) === null);
  const run = (...x) => ({ schema: "run-summary/1", rows: x.map(([name, ms, status = "passed"]) => ({ name, ms, status })) });
  const five = Array.from({ length: 5 }, (_, i) => run(["slow", 20000 + i * 1000], ["fast", 200], ["rare", i ? null : 900], ["gone", 100], ["red", 9000, i ? "passed" : "failed"]));
  const got = Object.fromEntries(propose(five, [{ id: "slow", budget_s: 30, timeout_s: 40 }, { id: "fast", budget_s: 30, timeout_s: 120 }, { id: "rare", budget_s: 30, timeout_s: 120 }, { id: "red", budget_s: 30, timeout_s: 120 }]).map((r) => [r.id, r]));
  check("budgets: twice the 95th percentile, never under 10 s, and a timeout that is too low is named", got.slow.proposed_s === 48 && /timeout of 40 s/.test(got.slow.note) && got.fast.proposed_s === 10 && got.fast.note === null, got);
  check("budgets: too few green runs give no proposal, and an unknown suite is named", got.rare.proposed_s === null && got.red.proposed_s === null && got.red.runs === 4 && got.gone.note === "not in test/manifest.json", got);
  let threw = false; try { propose([{ schema: "other" }], []); } catch { threw = true; }
  check("budgets: a file that is no run summary is refused", threw);
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
