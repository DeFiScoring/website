// The test manifest (#556): every executable script under test/ is classified
// once in test/manifest.json, and the classification agrees with test/run.mjs
// and with the run: steps of every workflow. Each failure the validator must
// catch has a fixture here.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/test-manifest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkManifest, readFacts, listFiles, runnerSuites, workflowRuns, runsNpmTest, runnerRegistrations } from "../scripts/test-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const codes = (problems) => problems.map((p) => p.code);

// --- the real tree --------------------------------------------------------------------------
const manifest = JSON.parse(readFileSync(path.join(root, "test", "manifest.json"), "utf8"));
const facts = readFacts(root);
const real = checkManifest(manifest, facts);
check("the manifest agrees with this checkout: every test/ script classified once, runner and workflows matched", real.length === 0, real.slice(0, 10));
check("the runner list was read from test/run.mjs", Array.isArray(facts.suites) && facts.suites.length > 100, facts.suites?.length);
check("tests.yml run: steps were read", (facts.workflows[".github/workflows/tests.yml"] || []).length > 10, facts.workflows[".github/workflows/tests.yml"]);
check("every deferred entry names its reason and a tracking issue",
  manifest.entries.filter((e) => e.lane === "deferred").every((e) => e.deferred?.reason && /^#\d+$/.test(e.deferred.issue)));
check("every entry has an owner: an issue (#n) or a named role, never \"unassigned\"",
  manifest.entries.every((e) => /^#\d+$/.test(e.owner) || (manifest.owner_roles || []).includes(e.owner)));
check("every entry that runs has a time budget and a timeout at least as long",
  manifest.entries.filter((e) => e.lane !== "helper").every((e) => e.budget_s > 0 && e.timeout_s >= e.budget_s));
check("runner timeouts stay inside the 15-minute worker-tests job, so a hung suite is named before the job is cancelled",
  manifest.entries.filter((e) => e.lane === "runner").every((e) => e.timeout_s <= 300));
check("test/run.mjs reads its timeouts and budgets from this manifest",
  /readFileSync\(path\.join\(here, "manifest\.json"\)/.test(readFileSync(path.join(root, "test", "run.mjs"), "utf8")) && /timeoutMs:/.test(readFileSync(path.join(root, "test", "run.mjs"), "utf8")));
check("the validator itself and the known-failures register are runner suites (npm test fails on a problem)",
  facts.suites.includes("test-manifest") && facts.suites.includes("known-failures"));
check("docs/contract-index.json runner-line registrations were read", facts.registrations && Object.keys(facts.registrations).length > 100);
check("test/acceptance/ entry points are classified too",
  manifest.entries.some((e) => e.file === "test/acceptance/account-pages.mjs") && manifest.entries.some((e) => e.file === "test/acceptance/browser-matrix.cjs"));

// --- fixtures: a minimal tree per failure ---------------------------------------------------
const tmp = mkdtempSync(path.join(tmpdir(), "test-manifest-"));
function tree(name, { files = [], run = [], workflows = {}, index = null } = {}) {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, "test", "acceptance"), { recursive: true });
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  for (const f of files) writeFileSync(path.join(dir, f), "// fixture\n");
  writeFileSync(path.join(dir, "test", "run.mjs"), `const SUITES = [\n${run.map((s) => `  ["${s}", "fixture"],`).join("\n")}\n];\n`);
  for (const [wf, body] of Object.entries(workflows)) writeFileSync(path.join(dir, ".github", "workflows", wf), body);
  if (index) { mkdirSync(path.join(dir, "docs"), { recursive: true }); writeFileSync(path.join(dir, "docs", "contract-index.json"), JSON.stringify(index)); }
  return dir;
}
const entry = (id, lane, extra = {}) => ({
  id, file: extra.file ?? (id.startsWith("acceptance/") ? `test/${id}.mjs` : `test/${id}.mjs`), lane, prerequisites: [], owner: "#556",
  ...(lane === "helper" ? {} : { exit: { code: 0, total: "count" }, budget_s: 60, timeout_s: 120 }), ...extra,
});
const WF = "name: t\non: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: node test/step.mjs\n";
const base = () => ({
  files: ["test/run.mjs", "test/alpha.mjs", "test/step.mjs", "test/acceptance/accept.mjs"],
  run: ["alpha"],
  workflows: { "w.yml": WF },
});
const goodManifest = () => ({ entries: [
  entry("run", "helper", { file: "test/run.mjs" }),
  entry("alpha", "runner"),
  entry("step", "workflow-step", { workflows: [".github/workflows/w.yml"] }),
  entry("acceptance/accept", "deferred", { file: "test/acceptance/accept.mjs", deferred: { reason: "fixture", issue: "#1" } }),
] });
const run = (name, mutate = {}, man = goodManifest()) => {
  const t = { ...base(), ...mutate };
  return checkManifest(man, readFacts(tree(name, t)));
};

check("fixture: the baseline tree and manifest agree", run("clean").length === 0, run("clean"));

// Contract-index registrations (#200) against the manifest (#556): one source for runner lines.
const reg = (registrations) => checkManifest(goodManifest(), { ...readFacts(tree("reg-" + registrations.map((r) => r.entry + r.status).join("-"), base())), registrations });
check("registrations: a main runner line that is a runner entry agrees", reg([{ entry: "alpha", test: "test/alpha.mjs", status: "main" }]).length === 0);
const regMissing = reg([{ entry: "beta", test: "test/beta.mjs", status: "main" }]);
check("fixture: a runner line recorded as main in the contract index but absent from the manifest fails", codes(regMissing).join() === "registration-not-in-runner", regMissing);
const regLane = reg([{ entry: "step", test: "test/step.mjs", status: "main" }]);
check("fixture: a runner line recorded as main whose manifest lane is not runner fails", codes(regLane).join() === "registration-not-in-runner" && /lane workflow-step/.test(regLane[0].message), regLane);
const regStale = reg([{ entry: "alpha", test: "test/alpha.mjs", status: "requested" }]);
check("fixture: a runner line still recorded as requested that already runs fails (stale registration)", codes(regStale).join() === "registration-stale", regStale);
const regWrongFile = reg([{ entry: "alpha", test: "test/other.mjs", status: "main" }]);
check("fixture: a main registration naming a different script fails", codes(regWrongFile).join() === "registration-file-mismatch" && /test\/other\.mjs/.test(regWrongFile[0].message) && /test\/alpha\.mjs/.test(regWrongFile[0].message), regWrongFile);
const regNoFile = reg([{ entry: "alpha", status: "main" }]);
check("fixture: a main registration missing its script fails", codes(regNoFile).join() === "registration-file-mismatch", regNoFile);
check("registrations: a requested line with no runner entry yet is not a problem", reg([{ entry: "gamma", test: "test/gamma.mjs", status: "requested" }]).length === 0);
check("the contract index's runner registrations were read", Array.isArray(facts.registrations) && facts.registrations.length > 100, facts.registrations?.length);

const unclassified = run("unclassified", { files: [...base().files, "test/zz-unregistered-probe.mjs"] });
check("fixture: a new test/ script that is not in the manifest fails, naming the file",
  codes(unclassified).join() === "unclassified" && /test\/zz-unregistered-probe\.mjs is not in test\/manifest\.json/.test(unclassified[0].message), unclassified);
const nested = run("nested", { files: [...base().files, "test/acceptance/new.cjs"] });
check("fixture: an unclassified script under test/acceptance/ fails too", codes(nested).join() === "unclassified" && nested[0].file === "test/acceptance/new.cjs", nested);

const gone = goodManifest(); gone.entries.push(entry("ghost", "deferred", { deferred: { reason: "x", issue: "#2" } }));
const missing = run("missing", {}, gone);
check("fixture: a manifest entry whose file does not exist fails, naming the file",
  codes(missing).join() === "missing-file" && /test\/ghost\.mjs is in test\/manifest\.json but does not exist/.test(missing[0].message), missing);

const dupId = goodManifest(); dupId.entries.push(entry("alpha", "deferred", { file: "test/step.mjs", deferred: { reason: "x", issue: "#2" } }));
check("fixture: a duplicate id fails", codes(run("dup-id", {}, dupId)).includes("duplicate-id"), run("dup-id", {}, dupId));
const dupFile = goodManifest(); dupFile.entries.push(entry("alpha2", "deferred", { file: "test/alpha.mjs", deferred: { reason: "x", issue: "#2" } }));
check("fixture: a file listed twice fails", codes(run("dup-file", {}, dupFile)).includes("duplicate-file"), run("dup-file", {}, dupFile));
const dupSuite = run("dup-suite", { run: ["alpha", "alpha"] });
check("fixture: a suite listed twice in test/run.mjs fails", codes(dupSuite).join() === "duplicate-suite", dupSuite);

const extraStep = run("extra-step", { workflows: { "w.yml": WF + "      - run: node test/alpha.mjs --again\n" } });
check("fixture: a workflow step that runs a test/ script the manifest does not place there fails",
  codes(extraStep).join() === "workflow-unlisted" && /w\.yml runs test\/alpha\.mjs/.test(extraStep[0].message), extraStep);
const noStep = run("no-step", { workflows: { "w.yml": "name: t\non: push\njobs: {}\n" } });
check("fixture: a manifest entry naming a workflow step that is not there fails",
  codes(noStep).includes("workflow-stale"), noStep);
const unknownWf = goodManifest(); unknownWf.entries[2].workflows.push(".github/workflows/nope.yml");
check("fixture: a manifest entry naming a workflow file that does not exist fails", codes(run("unknown-wf", {}, unknownWf)).join() === "workflow-unknown");

const malformedRunner = tree("malformed-runner", base());
writeFileSync(path.join(malformedRunner, "test", "run.mjs"), "const SUITE_LIST = [];\n");
const malformedProblems = checkManifest(goodManifest(), readFacts(malformedRunner));
check("fixture: an unreadable SUITES declaration fails rather than skipping registration checks",
  codes(malformedProblems).join() === "runner-unreadable" && malformedProblems[0].file === "test/run.mjs", malformedProblems);
const missingRunner = tree("missing-runner", base());
rmSync(path.join(missingRunner, "test", "run.mjs"));
const missingRunnerProblems = checkManifest(goodManifest(), readFacts(missingRunner));
check("fixture: a missing runner file fails and cannot be considered a readable SUITES declaration",
  codes(missingRunnerProblems).includes("missing-file") && codes(missingRunnerProblems).includes("runner-unreadable"), missingRunnerProblems);

const notRun = run("not-run", { run: [] });
check("fixture: a runner entry that test/run.mjs does not run fails", codes(notRun).join() === "runner-missing", notRun);
const notListed = run("not-listed", { files: [...base().files, "test/beta.mjs"], run: ["alpha", "beta"] }, (() => { const m = goodManifest(); m.entries.push(entry("beta", "deferred", { deferred: { reason: "x", issue: "#3" } })); return m; })());
check("fixture: test/run.mjs running a suite the manifest calls deferred fails (lane drift)", codes(notListed).join() === "runner-lane", notListed);

const noReason = goodManifest(); delete noReason.entries[3].deferred.reason;
check("fixture: a deferred entry without a reason fails", codes(run("no-reason", {}, noReason)).join() === "deferred-without-reason");
const noIssue = goodManifest(); noIssue.entries[3].deferred.issue = "soon";
check("fixture: a deferred entry without a #issue fails", codes(run("no-issue", {}, noIssue)).join() === "deferred-without-reason");
const badLane = goodManifest(); badLane.entries[1].lane = "sometimes";
check("fixture: an unknown lane fails", codes(run("bad-lane", {}, badLane)).includes("bad-lane"));
const noExit = goodManifest(); delete noExit.entries[1].exit;
check("fixture: an entry without an exit contract fails", codes(run("no-exit", {}, noExit)).join() === "bad-exit");
const noOwner = goodManifest(); noOwner.entries[1].owner = "";
check("fixture: an entry without an owner fails", codes(run("no-owner", {}, noOwner)).join() === "no-owner");

const noTimeout = goodManifest(); delete noTimeout.entries[1].timeout_s;
check("fixture: an entry without a timeout fails", codes(run("no-timeout", {}, noTimeout)).join() === "bad-timeout");
const shortTimeout = goodManifest(); shortTimeout.entries[1].timeout_s = 30;
check("fixture: a timeout shorter than the budget fails", codes(run("short-timeout", {}, shortTimeout)).join() === "bad-timeout");
const unassigned = goodManifest(); unassigned.entries[1].owner = "unassigned";
check("fixture: an owner that is neither an issue nor a listed role fails", codes(run("unassigned", {}, unassigned)).join() === "bad-owner");
const roleOwner = goodManifest(); roleOwner.owner_roles = ["designated owner"]; roleOwner.entries[1].owner = "designated owner";
check("fixture: an owner from owner_roles is accepted", run("role-owner", {}, roleOwner).length === 0, run("role-owner", {}, roleOwner));
const noTotal = goodManifest(); noTotal.entries[1].exit.total = "none";
check("fixture: a runner suite whose exit contract has no total the runner reads fails", codes(run("no-total", {}, noTotal)).join() === "bad-exit");

const NPM = "name: t\non: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n      - run: node test/alpha.mjs\n";
const dupRun = goodManifest(); dupRun.entries[1].workflows = [".github/workflows/n.yml"];
const dupRunP = run("dup-run", { workflows: { "w.yml": WF, "n.yml": NPM } }, dupRun);
check("fixture: a runner suite run again by name in a workflow that runs npm test is a duplicate run",
  codes(dupRunP).join() === "duplicate-run" && /n\.yml runs npm test and runs it again by name/.test(dupRunP[0].message), dupRunP);
dupRun.entries[1].rerun = { reason: "writes a report artifact" };
check("fixture: the same rerun with a stated reason is accepted", run("dup-run-ok", { workflows: { "w.yml": WF, "n.yml": NPM } }, dupRun).length === 0);

const idx = (status, entry = "alpha") => ({ registrations: [{ file: "test/run.mjs", entry, test: `test/${entry}.mjs`, status, pr: 1 }, { file: "worker/index.js", entry: "x", status: "main", pr: 2 }] });
check("fixture: a contract-index runner line recorded as on main for a runner entry agrees", run("reg-ok", { index: idx("main") }).length === 0);
const regStaleIndex = run("reg-stale", { index: idx("requested") });
check("fixture: a contract-index runner line still \"requested\" for a suite already in the runner fails (one source)",
  codes(regStaleIndex).join() === "registration-stale" && /still lists the test\/run\.mjs line "alpha" as requested/.test(regStaleIndex[0].message), regStaleIndex);
const regLaneIndex = run("reg-lane", { index: idx("main", "step") });
check("fixture: a contract-index runner line recorded as on main for a non-runner entry fails",
  codes(regLaneIndex).join() === "registration-lane", regLaneIndex);
check("fixture: a registration for a file not on the tree is not a manifest problem", run("reg-absent", { index: idx("requested", "future-suite") }).length === 0);
check("runnerRegistrations keeps test/run.mjs lines only", JSON.stringify(runnerRegistrations(idx("main"))) === '{"alpha":"main"}');
check("runsNpmTest finds npm test and node test/run.mjs run: lines, not comments or other commands",
  runsNpmTest(NPM) && runsNpmTest("    steps:\n      - name: x\n        run: node test/run.mjs\n") &&
  !runsNpmTest("      # run: npm test\n      - run: npm ci\n") && !runsNpmTest(WF));

// --- reading run: steps ----------------------------------------------------------------------
const yml = [
  "on:",
  "  pull_request:",
  "    paths:",
  "      - test/paths-filter-only.mjs",
  "jobs:",
  "  a:",
  "    steps:",
  "      # node test/commented-out.mjs",
  "      - run: node test/inline.mjs --flag   # trailing comment test/not-this.mjs",
  "      - name: block",
  "        run: |",
  "          node --import ./test/lib/net-guard.mjs test/block-one.mjs",
  "          # node test/comment-in-block.mjs",
  "          xvfb-run node ./test/block-two.cjs",
  "      - name: after",
  "        env:",
  "          FILE: test/env-only.mjs",
  "      - run: >-",
  "          node test/folded.mjs",
].join("\n");
const ran = workflowRuns(yml);
check("run: lines are read, inline and in | and >- blocks; comments, paths: filters and env values are not",
  JSON.stringify(ran) === JSON.stringify(["test/block-one.mjs", "test/block-two.cjs", "test/folded.mjs", "test/inline.mjs", "test/lib/net-guard.mjs"]), ran);
check("runnerSuites reads the SUITES names and nothing else",
  JSON.stringify(runnerSuites('const X = [["no", "x"]];\nconst SUITES = [\n  ["a", "d"],\n  // ["commented", "x"],\n  ["b-c", "d, with comma"],\n];\n')) === '["a","b-c"]');
check("listFiles covers test/*.mjs|cjs and test/acceptance/, not test/lib or data files",
  JSON.stringify(listFiles(tree("list", { files: [...base().files, "test/data.json"] }))) === JSON.stringify(["test/alpha.mjs", "test/run.mjs", "test/step.mjs", "test/acceptance/accept.mjs"]));

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;

