// Browser matrix: run rules and workflow evidence, offline (#564).
//
// test/acceptance/browser-matrix.cjs needs a built site and a browser, so it
// is not part of `npm test`. What it concludes from a run is decided by
// test/acceptance/lib/matrix-evidence.cjs, which needs neither: this suite
// feeds it synthetic reports. It also starts the real runner in the three
// cases that open no browser (usage errors, a table without a step, no
// engine installed) and gives the built evidence to the #246 gate evaluator.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { evaluate, WORKFLOW_ENGINES, WORKFLOW_STEPS, VIEWPORTS, DEGRADED_STATES } from "../scripts/release-gates.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const E = createRequire(import.meta.url)("./acceptance/lib/matrix-evidence.cjs");
const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const RESEARCH = read("test/acceptance/views-research.json");
const DEFAULT = read("test/acceptance/views.json");
const bound = E.bindWorkflow(RESEARCH).steps;

// ---- synthetic reports, in the shape the runner writes ----
// Every step completed and every state seen, in each engine at both sizes.
// States as the runner records them: loading and degraded on each data view,
// empty on the view that states its empty answer.
function fullRun(engines = ["chromium"], table = RESEARCH) {
  const steps = [], states = [];
  const b = E.bindWorkflow(table).steps;
  for (const engine of engines) for (const viewport of E.WORKFLOW_VIEWPORTS) {
    for (const step of E.WORKFLOW_STEPS) if (b[step]) steps.push({ engine, viewport, step, view: b[step].path, completed: true, detail: "ok" });
    for (const v of new Set(Object.values(b))) {
      for (const state of E.WORKFLOW_STATES) if (state === "empty" ? v.empty_state : v.data) states.push({ engine, viewport, view: v.path, state, observed: true });
    }
  }
  return {
    engines: engines.map((engine) => ({ engine, status: "tested", version: "1" })),
    views: engines.flatMap((engine) => table.views.filter((v) => v.present).map((v) => ({ engine, view: v.path }))),
    failures: [], known: [], workflow: { steps, states },
  };
}
const NOT_INSTALLED = (engine) => ({ engine, status: "not tested", reason: `${engine} browser not installed` });
const noEngine = () => ({ engines: ["firefox", "webkit"].map(NOT_INSTALLED), views: [], failures: [], known: [], workflow: { steps: [], states: [] } });
const reached = (ev, vp) => Object.fromEntries(ev.runs.find((r) => r.viewport === vp).steps.map((s) => [s.name, s.reached]));
const anyReached = (ev) => ev.runs.some((r) => r.steps.some((s) => s.reached !== false));
const allReached = (ev, vp) => Object.values(reached(ev, vp)).every((x) => x === true);
const covered = (ev, vp) => ev.runs.find((r) => r.viewport === vp).states_covered;

// ---- engine flags ----
{
  const d = E.parseEngines(undefined, undefined);
  check("engines: the default is the three known engines, none required by name",
    d.engines.join() === "chromium,firefox,webkit" && d.required.length === 0 && d.problems.length === 0, d);
  check("engines: an unknown name is a usage problem", E.parseEngines("firefox,nosuch").problems.some((p) => /unknown engine "nosuch"/.test(p)));
  check("engines: a flag without a value is a usage problem, not the default", E.parseEngines("").problems.length > 0);
  check("engines: an unknown required engine is a usage problem", E.parseEngines("chromium", "lynx").problems.some((p) => /--require-engines: unknown engine "lynx"/.test(p)));
  check("engines: a required engine that is not requested is a usage problem",
    E.parseEngines("chromium", "webkit").problems.some((p) => /webkit is not in --engines/.test(p)));
  check("engines: a required engine that is requested is accepted", E.parseEngines("chromium,webkit", "webkit").problems.length === 0);
  check("engines: an engine listed twice is a usage problem",
    E.parseEngines("chromium,chromium").problems.some((p) => /--engines: an engine is listed twice/.test(p))
    && E.parseEngines("chromium", "chromium,chromium").problems.some((p) => /--require-engines: an engine is listed twice/.test(p)));
}

// ---- view tables name their steps ----
{
  const r = E.bindWorkflow(RESEARCH), d = E.bindWorkflow(DEFAULT);
  check("table: views-research.json names all four steps", r.problems.length === 0 && E.WORKFLOW_STEPS.every((s) => r.steps[s]), r.problems);
  check("table: views.json names all four steps", d.problems.length === 0 && E.WORKFLOW_STEPS.every((s) => d.steps[s]), d.problems);
  check("table: compare is the /research/compare/ view", new URL(r.steps.compare.path, "http://x").pathname === "/research/compare/", r.steps.compare?.path);
  check("table: export is a view with an export block", !!r.steps.export.export, r.steps.export?.path);
  check("table: inspect is an asset view and discover is the index",
    r.steps.inspect.path.startsWith("/research/asset/?id=") && r.steps.discover.path === "/research/");
  check("table: the index view states its empty answer", !!r.steps.discover.empty_state?.path);

  // Position means nothing: the same views in reverse order bind the same way.
  const rev = E.bindWorkflow({ ...RESEARCH, views: [...RESEARCH.views].reverse() });
  check("table: reversing the view order changes no binding",
    rev.problems.length === 0 && E.WORKFLOW_STEPS.every((s) => rev.steps[s].path === r.steps[s].path));

  const without = (step) => ({ ...RESEARCH, views: RESEARCH.views.map((v) => ({ ...v, workflow_steps: (v.workflow_steps || []).filter((s) => s !== step) })) });
  for (const s of E.WORKFLOW_STEPS) {
    check(`table: one that names no ${s} view is refused`, E.bindWorkflow(without(s)).problems.some((p) => p.includes(`no view names workflow step ${s}`)));
  }
  const move = (step, toPath) => ({ ...RESEARCH, views: without(step).views.map((v) => (v.path === toPath ? { ...v, workflow_steps: [...(v.workflow_steps || []), step] } : v)) });
  check("table: compare on an asset view is refused",
    E.bindWorkflow(move("compare", bound.inspect.path)).problems.some((p) => /compare must be a \/research\/compare\/ view/.test(p)));
  check("table: export on a view with no export block is refused",
    E.bindWorkflow(move("export", bound.compare.path)).problems.some((p) => /has no export block/.test(p)));
  const repath = (step, path) => ({ ...RESEARCH, views: RESEARCH.views.map((v) => ((v.workflow_steps || []).includes(step) ? { ...v, path } : v)) });
  check("table: an inspect view that names no asset is refused",
    E.bindWorkflow(repath("inspect", "/research/asset/?as_of=2026-12-01")).problems.some((p) => /inspect: .* names no asset/.test(p)));
  check("table: a compare view that names one asset is refused",
    E.bindWorkflow(repath("compare", "/research/compare/?ids=a")).problems.some((p) => /compare: .* names fewer than two assets/.test(p)));
  check("table: one step named by two views is refused",
    E.bindWorkflow({ ...RESEARCH, views: RESEARCH.views.map((v, i) => (i === 1 ? { ...v, workflow_steps: ["discover"] } : v)) }).problems.some((p) => /named by two views/.test(p)));
  check("table: an unknown step name is refused",
    E.bindWorkflow({ ...RESEARCH, views: RESEARCH.views.map((v, i) => (i === 1 ? { ...v, workflow_steps: ["browse"] } : v)) }).problems.some((p) => /unknown workflow step "browse"/.test(p)));
}

// ---- the route a keyboard action must land on ----
check("route: the compare route with the same assets in another order matches",
  E.sameRoute("/research/compare/?ids=b%2Ca", "/research/compare/?ids=a,b"));
check("route: one asset short does not match", !E.sameRoute("/research/compare/?ids=a", "/research/compare/?ids=a,b"));
check("route: another asset does not match", !E.sameRoute("/research/asset/?id=y&as_of=2026-12-01", "/research/asset/?id=x&as_of=2026-12-01"));
check("route: another page does not match", !E.sameRoute("/research/?id=x", "/research/asset/?id=x"));
check("route: the page without the asset the view names does not match",
  !E.sameRoute("/research/asset/", "/research/asset/?id=x") && !E.sameRoute("/research/asset/?as_of=2026-12-01", "/research/asset/?id=x&as_of=2026-12-01"));
check("route: a query value the view does not state is ignored", E.sameRoute("/research/asset/?id=x&tab=inputs", "/research/asset/?id=x"));

// ---- a complete run ----
{
  const rep = fullRun();
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("complete run: no run problem and exit 0", E.runProblems(rep).length === 0 && E.exitCodeFor(rep) === 0);
  check("complete run: every step reached at both sizes", allReached(ev, "desktop") && allReached(ev, "390"), ev);
  check("complete run: loading, empty and degraded covered at both sizes",
    covered(ev, "desktop").join() === "loading,empty,degraded" && covered(ev, "390").join() === "loading,empty,degraded", ev.runs.map((r) => r.states_covered));
  check("complete run: each step names the view the table bound it to",
    ev.runs.every((r) => r.steps.every((s) => s.view === bound[s.name].path)));
  check("complete run: the run names its engine", ev.runs.every((r) => r.engine === "chromium"));
  check("complete run: each run carries the version of every engine it names",
    ev.runs.every((r) => JSON.stringify(r.engine_versions) === JSON.stringify({ chromium: "1" })), ev.runs.map((r) => r.engine_versions));
  check("complete run: each reached step keeps what its action observed, per engine",
    ev.runs.every((r) => r.steps.every((s) => s.evidence && s.evidence.length === 1 && s.evidence[0].engine === "chromium" && s.evidence[0].detail === "ok")));
}
{
  // Two engines, two versions; an engine that was not tested names no version.
  const rep = fullRun(["chromium", "webkit"]);
  rep.engines[1].version = "26.0";
  rep.engines.push(NOT_INSTALLED("firefox"));
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("versions: each tested engine's own version, an untested one is absent",
    ev.runs.every((r) => JSON.stringify(r.engine_versions) === JSON.stringify({ chromium: "1", webkit: "26.0" })), ev.runs.map((r) => r.engine_versions));
  // A step that did not complete carries no evidence of completion.
  const part = fullRun();
  part.workflow.steps.find((x) => x.viewport === "390" && x.step === "export").completed = false;
  const pev = E.buildWorkflowsEvidence(part, RESEARCH);
  const ex = pev.runs.find((r) => r.viewport === "390").steps.find((s) => s.name === "export");
  check("versions: a step that did not complete has no evidence entry", ex.reached === false && !ex.evidence, ex);
  check("versions: no engine gives no versions", E.buildWorkflowsEvidence(noEngine(), RESEARCH).runs.every((r) => Object.keys(r.engine_versions).length === 0));
}

// ---- no engine ----
{
  const rep = noEngine();
  const rows = E.runProblems(rep);
  rep.failures.push(...rows);
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("no engine: the run fails (exit 1)", E.exitCodeFor(rep) === 1, rows);
  check("no engine: each engine is named with its reason",
    ["firefox", "webkit"].every((e) => rows.some((r) => r.engine === e && /at least one engine was tested/.test(r.check) && r.detail.includes("not installed"))), rows);
  check("no engine: no step is reached at either size", !anyReached(ev), ev);
  check("no engine: no state is covered", ev.runs.every((r) => r.states_covered.length === 0), ev.runs.map((r) => r.states_covered));
  check("no engine: the evidence says engine none", ev.runs.every((r) => r.engine === "none"));

  // Rows left over for an engine that did not run prove nothing.
  const stray = noEngine();
  stray.workflow = fullRun(["firefox"]).workflow;
  const sev = E.buildWorkflowsEvidence(stray, RESEARCH);
  check("no engine: recorded actions of an engine that was not tested reach nothing", !anyReached(sev) && sev.runs.every((r) => r.states_covered.length === 0), sev);
  check("no engine requested: the run fails", E.runProblems({ engines: [], views: [] }).length === 1);
}

// ---- an engine that opened no page ----
{
  const rep = { engines: [{ engine: "chromium", status: "tested", version: "1" }], views: [], failures: [], known: [], workflow: { steps: [], states: [] } };
  const rows = E.runProblems(rep);
  rep.failures.push(...rows);
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("no page: an engine that evaluated no view fails the run",
    E.exitCodeFor(rep) === 1 && rows.some((r) => r.engine === "chromium" && /at least one page was opened/.test(r.check)), rows);
  check("no page: no step is reached and no state is covered", !anyReached(ev) && ev.runs.every((r) => r.states_covered.length === 0), ev);
  check("no page: each step says its action did not run", ev.runs.every((r) => r.steps.every((s) => /did not run/.test(s.note || ""))), ev.runs[0].steps);

  // Two engines tested, one of them opened nothing.
  const two = fullRun(["chromium", "webkit"]);
  two.views = two.views.filter((v) => v.engine === "chromium");
  check("no page: one of two tested engines opening nothing fails the run",
    E.runProblems(two).some((r) => r.engine === "webkit" && /at least one page was opened/.test(r.check)));
}

// ---- required engines ----
{
  const rep = fullRun(["chromium"]);
  rep.engines.push(NOT_INSTALLED("webkit"));
  check("required: without a named requirement one tested engine is enough", E.runProblems(rep).length === 0);
  const rows = E.runProblems(rep, { required: ["webkit"] });
  check("required: a required engine that is not installed fails the run, with the reason",
    rows.length === 1 && rows[0].engine === "webkit" && /required engine was tested/.test(rows[0].check) && rows[0].detail.includes("not installed"), rows);
  check("required: a required engine that ran passes", E.runProblems(rep, { required: ["chromium"] }).length === 0);
}

// ---- a failure at 390 only ----
{
  const rep = fullRun();
  const row = rep.workflow.steps.find((s) => s.viewport === "390" && s.step === "compare");
  row.completed = false; row.detail = "Tab never reached the compare link";
  rep.failures.push({ engine: "chromium", view: row.view, viewport: "390 workflow", check: "step compare completes by keyboard", ok: false, detail: row.detail });
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("390 only: the desktop run keeps every step reached", allReached(ev, "desktop"), reached(ev, "desktop"));
  check("390 only: the 390 run reports compare not reached, with the reason",
    reached(ev, "390").compare === false && /Tab never reached the compare link/.test(ev.runs.find((r) => r.viewport === "390").steps.find((s) => s.name === "compare").note), ev.runs[1]);
  check("390 only: the other 390 steps stay reached",
    reached(ev, "390").discover && reached(ev, "390").inspect && reached(ev, "390").export, reached(ev, "390"));
  check("390 only: the run fails", E.exitCodeFor(rep) === 1);

  // An unexpected failure on the step's view at one size blocks it there only.
  const other = fullRun();
  other.failures.push({ engine: "chromium", view: bound.compare.path, viewport: "390 api=hang", check: "no uncaught page errors", ok: false, detail: "TypeError" });
  const oev = E.buildWorkflowsEvidence(other, RESEARCH);
  check("390 only: an unexpected failure on the compare view at 390 blocks compare at 390, not at desktop",
    reached(oev, "390").compare === false && reached(oev, "desktop").compare === true, oev.runs.map((r) => r.steps[2]));
  const zoom = fullRun();
  zoom.failures.push({ engine: "chromium", view: bound.compare.path, viewport: "200%", check: "no horizontal scroll", ok: false, detail: "700 > 640" });
  const zev = E.buildWorkflowsEvidence(zoom, RESEARCH);
  check("a failure at 200% zoom counts against the desktop run", reached(zev, "desktop").compare === false && reached(zev, "390").compare === true);

  // A step counts on the view the table bound it to, nowhere else.
  const moved = fullRun();
  moved.workflow.steps.find((s) => s.viewport === "390" && s.step === "compare").view = bound.inspect.path;
  const mev = E.buildWorkflowsEvidence(moved, RESEARCH);
  check("a compare action recorded on another view does not reach compare",
    reached(mev, "390").compare === false && reached(mev, "desktop").compare === true
    && /did not run/.test(mev.runs.find((r) => r.viewport === "390").steps.find((s) => s.name === "compare").note), mev.runs[1].steps[2]);

  // A linked known issue is listed and does not block.
  const kn = fullRun();
  kn.known.push({ engine: "chromium", view: bound.discover.path, viewport: "390", check: "focus lands on the heading after navigation", ok: false, issue: "#136" });
  const kev = E.buildWorkflowsEvidence(kn, RESEARCH);
  check("a known deviation is listed on its step and size, and does not block it",
    reached(kev, "390").discover === true && kev.runs.find((r) => r.viewport === "390").steps[0].known_issues?.join() === "#136"
    && kev.runs.find((r) => r.viewport === "desktop").steps[0].known_issues === undefined, kev.runs.map((r) => r.steps[0]));
}

// ---- two engines ----
{
  const rep = fullRun(["chromium", "webkit"]);
  check("two engines: the run names both", E.buildWorkflowsEvidence(rep, RESEARCH).runs.every((r) => r.engine === "chromium+webkit"));
  rep.workflow.steps = rep.workflow.steps.filter((s) => !(s.engine === "webkit" && s.viewport === "desktop" && s.step === "export"));
  rep.workflow.states = rep.workflow.states.filter((s) => !(s.engine === "webkit" && s.viewport === "390" && s.state === "empty"));
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("two engines: a step one engine did not complete is not reached",
    reached(ev, "desktop").export === false && reached(ev, "390").export === true && /webkit/.test(ev.runs[0].steps[3].note), ev.runs[0].steps[3]);
  check("two engines: a state one engine did not show is not covered",
    covered(ev, "390").join() === "loading,degraded" && covered(ev, "desktop").join() === "loading,empty,degraded", ev.runs.map((r) => r.states_covered));
}

// ---- states are listed only when observed ----
{
  const rep = fullRun();
  rep.workflow.states.find((s) => s.viewport === "390" && s.state === "empty").observed = false;
  const ev = E.buildWorkflowsEvidence(rep, RESEARCH);
  check("states: an empty state not observed at 390 is missing at 390 only",
    covered(ev, "390").join() === "loading,degraded" && covered(ev, "desktop").join() === "loading,empty,degraded", ev.runs.map((r) => r.states_covered));
  // One workflow view hides its loading state at 390; the others show it.
  const hidden = fullRun();
  const shownElsewhere = hidden.workflow.states.filter((s) => s.viewport === "390" && s.state === "loading");
  hidden.workflow.states.find((s) => s.viewport === "390" && s.state === "loading" && s.view === bound.inspect.path).observed = false;
  const hev = E.buildWorkflowsEvidence(hidden, RESEARCH);
  check("states: a loading state one workflow view did not show at 390 is not covered there, though the other views showed it",
    shownElsewhere.length >= 3 && shownElsewhere.filter((s) => s.observed).length === shownElsewhere.length - 1
    && covered(hev, "390").join() === "empty,degraded" && covered(hev, "desktop").join() === "loading,empty,degraded", hev.runs.map((r) => r.states_covered));
  const pass = read("test/fixtures/release-contract/pass.json");
  pass.gates.workflows = hev;
  const hg = evaluate(pass).gates.workflows;
  check("states: with that evidence the workflows gate fails at 390 for the loading state only",
    hg.status === "fail" && hg.failures.length === 1 && /^390: .*loading/.test(hg.failures[0]), hg.failures);
  const none = fullRun();
  none.workflow.states = [];
  check("states: a run that recorded no state covers none", E.buildWorkflowsEvidence(none, RESEARCH).runs.every((r) => r.states_covered.length === 0));
  const off = fullRun();
  for (const s of off.workflow.states) s.view = "/pricing/";
  check("states: a state seen on a view outside the workflow does not count", E.buildWorkflowsEvidence(off, RESEARCH).runs.every((r) => r.states_covered.length === 0));
}

// ---- views that are not on the build, and a table without a step ----
{
  const rep = fullRun(["chromium"], { ...DEFAULT, views: DEFAULT.views.map((v) => ({ ...v })) });
  const ev = E.buildWorkflowsEvidence(rep, DEFAULT);
  check("views.json: its research views are not on the build, so no step is reached even with recorded actions",
    !anyReached(ev) && ev.runs.every((r) => r.steps.every((s) => /view not on this build/.test(s.note))), ev.runs[0].steps);
  check("views.json: no state is covered", ev.runs.every((r) => r.states_covered.length === 0), ev.runs.map((r) => r.states_covered));

  const noCompare = { ...RESEARCH, views: RESEARCH.views.map((v) => ({ ...v, workflow_steps: (v.workflow_steps || []).filter((s) => s !== "compare") })) };
  const nev = E.buildWorkflowsEvidence(fullRun(), noCompare);
  check("a table without a compare view: compare is not reached at either size, the bound steps are",
    reached(nev, "desktop").compare === false && reached(nev, "390").compare === false && reached(nev, "desktop").discover === true
    && /no view in the table names this step/.test(nev.runs[0].steps[2].note), nev.runs[0].steps);
}

// ---- the #246 gate reads this evidence ----
{
  check("gate: the evaluator's engine list equals the runner's", WORKFLOW_ENGINES.join() === E.KNOWN_ENGINES.join());
  check("gate: steps, viewports and states agree between the evaluator and the runner",
    WORKFLOW_STEPS.join() === E.WORKFLOW_STEPS.join() && VIEWPORTS.join() === E.WORKFLOW_VIEWPORTS.join() && DEGRADED_STATES.join() === E.WORKFLOW_STATES.join());
  const pass = read("test/fixtures/release-contract/pass.json");
  const gate = (ev) => { const b = clone(pass); b.gates.workflows = ev; return evaluate(b).gates.workflows; };
  const good = gate(E.buildWorkflowsEvidence(fullRun(), RESEARCH));
  check("gate: evidence from a complete run passes the workflows gate", good.status === "pass", good.failures);
  const none = gate(E.buildWorkflowsEvidence(noEngine(), RESEARCH));
  check("gate: evidence from a run with no engine fails on every step and on the engine",
    none.status === "fail" && none.failures.some((f) => /"none" is not a browser engine/.test(f))
    && ["desktop", "390"].every((vp) => E.WORKFLOW_STEPS.every((s) => none.failures.some((f) => f.startsWith(`${vp}: step ${s} unreachable`)))), none.failures);
  // What the runner used to write with no engine, with the states filled in.
  const old = { runs: ["desktop", "390"].map((viewport) => ({ viewport, input: "keyboard", engine: "none",
    steps: E.WORKFLOW_STEPS.map((name) => ({ name, reached: true })), states_covered: [...E.WORKFLOW_STATES] })) };
  const og = gate(old);
  check("gate: engine none fails even when every step claims reached and every state is listed",
    og.status === "fail" && og.failures.length === 2 && og.failures.every((f) => /"none" is not a browser engine/.test(f)), og.failures);
  const at390 = fullRun();
  at390.workflow.steps.find((s) => s.viewport === "390" && s.step === "export").completed = false;
  const g390 = gate(E.buildWorkflowsEvidence(at390, RESEARCH));
  check("gate: a step not completed at 390 fails the gate at 390 only",
    g390.status === "fail" && g390.failures.length === 1 && g390.failures[0].startsWith("390: step export unreachable"), g390.failures);
}

// ---- the runner itself, in the cases that open no browser ----
{
  const runner = path.join(here, "acceptance", "browser-matrix.cjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-evidence-"));
  const site = path.join(tmp, "site"), browsers = path.join(tmp, "no-browsers");
  fs.mkdirSync(site); fs.mkdirSync(browsers);
  fs.writeFileSync(path.join(site, "index.html"), "<!doctype html><title>x</title><main><h1>x</h1></main>\n");
  // An empty browser directory: Firefox and WebKit are "not installed" on any machine.
  const env = { ...process.env, SITE_DIR: site, PLAYWRIGHT_BROWSERS_PATH: browsers };
  delete env.NODE_OPTIONS;
  const run = (...a) => spawnSync(process.execPath, [runner, ...a], { cwd: root, env, encoding: "utf8", timeout: 60000 });

  let p = run("--engines", "firefox,nosuch");
  check("runner: an unknown engine name is a usage error (exit 2)", p.status === 2 && /unknown engine "nosuch"/.test(p.stderr), { status: p.status, stderr: p.stderr });
  p = run("--engines");
  check("runner: --engines without a value is a usage error (exit 2)", p.status === 2 && /--engines: an engine name is missing/.test(p.stderr), { status: p.status, stderr: p.stderr });
  p = run("--engines", "firefox", "--require-engines", "webkit");
  check("runner: requiring an engine that is not requested is a usage error (exit 2)", p.status === 2 && /webkit is not in --engines/.test(p.stderr), { status: p.status, stderr: p.stderr });

  const bad = path.join(tmp, "no-compare.json");
  fs.writeFileSync(bad, JSON.stringify({ ...RESEARCH, views: RESEARCH.views.map((v) => ({ ...v, workflow_steps: (v.workflow_steps || []).filter((s) => s !== "compare") })) }));
  p = run("--views", bad, "--engines", "firefox");
  check("runner: a table that names no compare view is refused (exit 2)", p.status === 2 && /view table: no view names workflow step compare/.test(p.stderr), { status: p.status, stderr: p.stderr });

  const out = path.join(tmp, "report.json");
  p = run("--views", path.join(here, "acceptance", "views-research.json"), "--engines", "firefox,webkit", "--json", out);
  const rep = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("runner: with no engine installed it exits 1", p.status === 1, { status: p.status, stdout: p.stdout, stderr: p.stderr });
  check("runner: it names each engine and why it was not tested",
    ["firefox", "webkit"].every((e) => new RegExp(`✗ \\[${e}\\] \\(run\\) @-: at least one engine was tested \\(.+\\)`).test(p.stdout)), p.stdout);
  check("runner: it opened no view and wrote no step as reached",
    !!rep && rep.views.length === 0 && rep.workflows_evidence.runs.length === 2 && !anyReached(rep.workflows_evidence)
    && rep.workflows_evidence.runs.every((r) => r.engine === "none" && r.states_covered.length === 0), rep?.workflows_evidence);

  p = run("--engines", "firefox,webkit", "--require-engines", "webkit");
  check("runner: a required engine that is not installed fails the run and is named",
    p.status === 1 && /✗ \[webkit\] \(run\) @-: required engine was tested \(.+\)/.test(p.stdout), { status: p.status, stdout: p.stdout });
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- skip register and support statement (#140) ----
{
  const REG = read("test/acceptance/engine-skips.json");
  const rep = fullRun(["chromium"]);
  rep.engines.push(NOT_INSTALLED("firefox"), NOT_INSTALLED("webkit"));
  check("skips: engines listed with an issue are reported, not failed", E.skipProblems(rep, REG).length === 0, E.skipProblems(rep, REG));
  check("skips: an unlisted skipped engine fails", E.skipProblems(rep, { skips: [REG.skips[0]] }).some((r) => r.engine === "webkit" && /skip register/.test(r.check)));
  check("skips: a listed skip without an issue fails", E.skipProblems(rep, { skips: [{ engine: "firefox" }, REG.skips[1]] }).some((r) => r.engine === "firefox" && /links an issue/.test(r.check)));
  check("skips: every register entry links an issue", REG.skips.every((x) => /^#\d+$/.test(x.issue)));
  const st = E.supportStatement(rep, { date: "2026-12-14" });
  check("support: names the tested engine with its version", /Chromium 1\b/.test(st), st);
  check("support: names each skipped engine as not tested", /Not tested: Firefox/.test(st) && /Not tested: WebKit/.test(st), st);
  check("support: no conformance or certification wording", !/\b(conforms?|conformant|compliant|certified|fully supports?)\b/i.test(st.replace(/not a conformance or certification claim/, "")), st);
  const none = E.supportStatement(noEngine());
  check("support: with no engine it states that nothing ran and names no engine as tested", /No browser engine ran/.test(none) && !/ran at 1280/.test(none), none);
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
