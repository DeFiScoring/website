// Run rules and workflow evidence for test/acceptance/browser-matrix.cjs (#564).
//
// Pure: no browser, no file and no network access, so test/matrix-evidence.mjs
// runs it inside `npm test`. The runner records what it did (engines launched,
// views opened, step actions, states seen); this module decides what that
// proves. Nothing here can turn "did not run" into "reached":
//   • a step is reached at a viewport only when its action completed there in
//     every tested engine and no unexpected failure sits on its view there
//   • a state is covered at a viewport only when it was observed there, on
//     every workflow view that was asked for it
//   • no tested engine, a required engine missing, or an engine that opened
//     no page, is a failure of the run
"use strict";

const KNOWN_ENGINES = Object.freeze(["chromium", "firefox", "webkit"]);
// The #246 "workflows" gate reads these (scripts/release-gates.mjs keeps its
// own copy; test/matrix-evidence.mjs compares the two).
const WORKFLOW_STEPS = Object.freeze(["discover", "inspect", "compare", "export"]);
const WORKFLOW_VIEWPORTS = Object.freeze(["desktop", "390"]);
const WORKFLOW_STATES = Object.freeze(["loading", "empty", "degraded"]);
// The route each step's view must be on. export has no fixed route: its view
// must carry an `export` block, which is what makes the runner download.
const STEP_ROUTES = Object.freeze({ discover: "/research/", inspect: "/research/asset/", compare: "/research/compare/" });

const url = (p) => new URL(String(p), "http://x");
const idList = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

// --engines / --require-engines. `undefined` means the flag was not given.
function parseEngines(requested, required) {
  const list = (s) => String(s).split(",").map((x) => x.trim());
  const engines = requested === undefined ? [...KNOWN_ENGINES] : list(requested);
  const req = required === undefined ? [] : list(required);
  const problems = [];
  for (const [flag, names] of [["--engines", engines], ["--require-engines", req]]) {
    for (const e of names) {
      if (!KNOWN_ENGINES.includes(e)) problems.push(`${flag}: ${e ? `unknown engine ${JSON.stringify(e)}` : "an engine name is missing"} (known: ${KNOWN_ENGINES.join(", ")})`);
    }
    if (new Set(names).size !== names.length) problems.push(`${flag}: an engine is listed twice`);
  }
  for (const e of req) if (KNOWN_ENGINES.includes(e) && !engines.includes(e)) problems.push(`--require-engines: ${e} is not in --engines`);
  return { engines, required: req, problems };
}

// Each step names its view with "workflow_steps": [...] on that view. No
// position in the table means anything.
function bindWorkflow(table) {
  const steps = {}, problems = [];
  for (const v of (table && table.views) || []) {
    for (const s of v.workflow_steps || []) {
      if (!WORKFLOW_STEPS.includes(s)) problems.push(`${v.path}: unknown workflow step ${JSON.stringify(s)}`);
      else if (steps[s]) problems.push(`workflow step ${s} is named by two views (${steps[s].path} and ${v.path})`);
      else steps[s] = v;
    }
  }
  for (const s of WORKFLOW_STEPS) {
    const v = steps[s];
    if (!v) { problems.push(`no view names workflow step ${s} ("workflow_steps": ["${s}"])`); continue; }
    const u = url(v.path);
    if (STEP_ROUTES[s] && u.pathname !== STEP_ROUTES[s]) problems.push(`workflow step ${s} must be a ${STEP_ROUTES[s]} view, not ${v.path}`);
    if (s === "inspect" && !u.searchParams.get("id")) problems.push(`workflow step inspect: ${v.path} names no asset (?id=)`);
    if (s === "compare" && idList(u.searchParams.get("ids")).length < 2) problems.push(`workflow step compare: ${v.path} names fewer than two assets (?ids=)`);
    // A view that is not on the build is never exercised; once it is, the
    // export step needs the block that makes the runner download.
    if (s === "export" && v.present && !v.export) problems.push(`workflow step export: ${v.path} has no export block`);
  }
  return { steps, problems };
}

// True when `href` is the view's route: same path, and every query value the
// view states. ?ids= is a set (the order is the order picked).
function sameRoute(href, viewPath) {
  let got, want;
  try { got = url(href); want = url(viewPath); } catch { return false; }
  if (got.pathname !== want.pathname) return false;
  for (const [k, v] of want.searchParams) {
    const g = got.searchParams.get(k);
    if (g === null) return false;
    if (k === "ids" ? idList(g).sort().join() !== idList(v).sort().join() : g !== v) return false;
  }
  return true;
}

const testedEngines = (report) => (report.engines || []).filter((e) => e.status === "tested").map((e) => e.engine);
// A failure row belongs to the workflow viewport it was measured for. 640×400
// is the desktop page at 200% zoom, so it counts against the desktop run; the
// 320 layout pass is a phone, the 768 one is not.
const viewportOf = (label) => (/^(390|320)/.test(String(label)) ? "390" : "desktop");

// Failure rows for a run that tested too little. They go into report.failures,
// so the run exits 1 like any other failure.
function runProblems(report, opts = {}) {
  const rows = [];
  const row = (engine, check, detail) => rows.push({ engine, view: "(run)", viewport: "-", check, ok: false, detail });
  const engines = report.engines || [];
  const tested = testedEngines(report);
  const required = opts.required || [];
  for (const name of required) {
    const e = engines.find((x) => x.engine === name);
    if (!e || e.status !== "tested") row(name, "required engine was tested", e ? e.reason || e.status : "engine was not run");
  }
  if (!tested.length) {
    for (const e of engines) if (!required.includes(e.engine)) row(e.engine, "at least one engine was tested", e.reason || e.status);
    if (!engines.length) row("-", "at least one engine was tested", "no engine was run");
  }
  for (const name of tested) {
    if (!(report.views || []).some((v) => v.engine === name)) row(name, "at least one page was opened", "0 views evaluated");
  }
  return rows;
}

// Engine skips (#140): an engine that was asked for and did not run must be
// in the register with a linked issue. An unlisted skip is a failure row; a
// listed one is reported, never counted as a pass.
function skipProblems(report, register) {
  const listed = ((register && register.skips) || []);
  const rows = [];
  for (const e of report.engines || []) {
    if (e.status === "tested") continue;
    const hit = listed.find((x) => x.engine === e.engine);
    if (!hit) rows.push({ engine: e.engine, view: "(run)", viewport: "-", check: "a skipped engine is in the skip register (test/acceptance/engine-skips.json)", ok: false, detail: e.reason || e.status });
    else if (!/^#\d+$/.test(String(hit.issue || ""))) rows.push({ engine: e.engine, view: "(run)", viewport: "-", check: "a listed skip links an issue", ok: false, detail: JSON.stringify(hit.issue) });
  }
  return rows;
}

// The support statement, generated from what ran (#140): it names only the
// engines tested, with their versions, and every skip with its reason. It is
// a record of automated checks, never a conformance or certification claim.
const ENGINE_NAMES = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" };
function supportStatement(report, { date } = {}) {
  const tested = (report.engines || []).filter((e) => e.status === "tested");
  const skipped = (report.engines || []).filter((e) => e.status !== "tested");
  const lines = [];
  lines.push(tested.length
    ? `Automated keyboard checks ran${date ? ` on ${date}` : ""} at 1280\u00d7800, 390\u00d7844 and 1280\u00d7800 at 200% zoom in: ${tested.map((e) => `${ENGINE_NAMES[e.engine] || e.engine} ${e.version || "(version not recorded)"}`).join(", ")}.`
    : `No browser engine ran${date ? ` on ${date}` : ""}; there is no automated browser result to state.`);
  for (const e of skipped) lines.push(`Not tested: ${ENGINE_NAMES[e.engine] || e.engine} (${e.reason || e.status}).`);
  lines.push("Real devices and assistive technologies are covered only by the recorded manual pass (docs/accessibility-manual-pass.md); emulation is not a device result. This statement records what was run; it is not a conformance or certification claim.");
  return lines.join(" ");
}

// Evidence for the #246 "workflows" gate, from the actions the runner
// recorded in report.workflow ({ steps: [...], states: [...] }).
function buildWorkflowsEvidence(report, table) {
  const { steps: bound } = bindWorkflow(table);
  const tested = testedEngines(report);
  const done = (report.workflow && report.workflow.steps) || [];
  const seen = (report.workflow && report.workflow.states) || [];
  const workflowViews = new Set(Object.values(bound).filter((v) => v.present).map((v) => v.path));
  const runs = WORKFLOW_VIEWPORTS.map((vp) => ({
    viewport: vp, input: "keyboard", engine: tested.join("+") || "none",
    // Which build of each engine produced this run (#564): a result without
    // its browser version cannot be compared with a later one.
    engine_versions: Object.fromEntries((report.engines || []).filter((e) => e.status === "tested").map((e) => [e.engine, e.version || "unknown"])),
    steps: WORKFLOW_STEPS.map((name) => {
      const v = bound[name];
      if (!v) return { name, reached: false, note: "no view in the table names this step" };
      if (!v.present) return { name, reached: false, view: v.path, note: `view not on this build${v.owner ? ` (${v.owner})` : ""}` };
      if (!tested.length) return { name, reached: false, view: v.path, note: "no engine was tested" };
      const why = [], evidence = [];
      for (const e of tested) {
        const r = done.find((x) => x.engine === e && x.viewport === vp && x.step === name && x.view === v.path);
        if (!r) why.push(`${e}: the step's action did not run`);
        else if (r.completed !== true) why.push(`${e}: ${r.detail || "the step's action did not complete"}`);
        // What the action observed (the download names, the assets on the
        // comparison, the heading reached), kept with the step it proves.
        if (r && r.completed === true) evidence.push({ engine: e, detail: r.detail || "" });
      }
      const blocked = (report.failures || []).filter((f) => f.view === v.path && viewportOf(f.viewport) === vp
        && !/^step \w+ completes by keyboard$/.test(f.check)).length;
      if (blocked) why.push(`${blocked} unexpected failure${blocked > 1 ? "s" : ""} on this view at ${vp}`);
      // Linked known issues are listed, not hidden.
      const known = (report.known || []).filter((k) => k.view === v.path && viewportOf(k.viewport) === vp).map((k) => k.issue);
      return { name, reached: why.length === 0, view: v.path, ...(why.length ? { note: why.join("; ") } : {}),
        ...(evidence.length ? { evidence } : {}),
        ...(known.length ? { known_issues: [...new Set(known)] } : {}) };
    }),
    // One workflow view that did not show a state is not made up for by
    // another that did: every record of it here must be an observation.
    states_covered: WORKFLOW_STATES.filter((st) => tested.length > 0 && tested.every((e) => {
      const rows = seen.filter((x) => x.engine === e && x.viewport === vp && x.state === st && workflowViews.has(x.view));
      return rows.length > 0 && rows.every((x) => x.observed === true);
    })),
  }));
  return { runs };
}

const exitCodeFor = (report) => ((report.failures || []).length ? 1 : 0);

module.exports = {
  KNOWN_ENGINES, WORKFLOW_STEPS, WORKFLOW_VIEWPORTS, WORKFLOW_STATES, STEP_ROUTES,
  parseEngines, bindWorkflow, sameRoute, runProblems, skipProblems, supportStatement, buildWorkflowsEvidence, exitCodeFor, testedEngines, viewportOf,
};
