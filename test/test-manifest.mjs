// The test manifest (#556): every executable script under test/ is classified
// once in test/manifest.json, and the classification agrees with test/run.mjs
// and with the run: steps of every workflow. Each failure the validator must
// catch has a fixture here.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/test-manifest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkManifest, readFacts, listFiles, runnerSuites, workflowRuns } from "../scripts/test-manifest.mjs";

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
check("test/acceptance/ entry points are classified too",
  manifest.entries.some((e) => e.file === "test/acceptance/account-pages.mjs") && manifest.entries.some((e) => e.file === "test/acceptance/browser-matrix.cjs"));

// --- fixtures: a minimal tree per failure ---------------------------------------------------
const tmp = mkdtempSync(path.join(tmpdir(), "test-manifest-"));
function tree(name, { files = [], run = [], workflows = {} } = {}) {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, "test", "acceptance"), { recursive: true });
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  for (const f of files) writeFileSync(path.join(dir, f), "// fixture\n");
  writeFileSync(path.join(dir, "test", "run.mjs"), `const SUITES = [\n${run.map((s) => `  ["${s}", "fixture"],`).join("\n")}\n];\n`);
  for (const [wf, body] of Object.entries(workflows)) writeFileSync(path.join(dir, ".github", "workflows", wf), body);
  return dir;
}
const entry = (id, lane, extra = {}) => ({
  id, file: extra.file ?? (id.startsWith("acceptance/") ? `test/${id}.mjs` : `test/${id}.mjs`), lane, prerequisites: [], owner: "#556",
  ...(lane === "helper" ? {} : { exit: { code: 0, total: "count" }, budget_s: 60 }), ...extra,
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
