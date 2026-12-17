#!/usr/bin/env node
// The test manifest (#556): every executable script under test/ is classified
// exactly once in test/manifest.json, as
//   runner         a SUITES entry in test/run.mjs (npm test);
//   workflow-step  run by name from a `run:` step of a workflow, not by npm test;
//   helper         imported or spawned by another test, never run on its own;
//   deferred       not run anywhere yet, with a reason and a tracking issue.
// An entry may also list `workflows`: the workflow files whose `run:` steps
// name it (a runner suite can be run again by deploy.yml, for example).
//
// The checks are pure functions over the facts read from a tree, so the test
// (test/test-manifest.mjs) runs them on the real checkout and on fixtures.
//
//   node scripts/test-manifest.mjs            check this checkout, exit 1 on any problem
//   node scripts/test-manifest.mjs --json     the same, as JSON
//   node scripts/test-manifest.mjs --root DIR check another tree
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LANES = ["runner", "workflow-step", "helper", "deferred"];
export const PREREQUISITES = ["node-sqlite", "chromium", "site-build", "workerd", "git-history", "args", "network-guard"];
export const EXIT_TOTALS = ["suite-result", "count", "passed-failed", "pass-lines", "none"];
const SCRIPT = /\.(mjs|cjs)$/;
// Directories under test/ that hold modules, data and fixtures, not entry points.
export const SUPPORT_DIRS = ["test/lib", "test/fixtures", "test/sim", "test/acceptance/fixtures", "test/acceptance/lib"];

// Executable scripts: test/*.{mjs,cjs} and test/acceptance/*.{mjs,cjs}.
export function listFiles(root) {
  const out = [];
  for (const dir of ["test", "test/acceptance"]) {
    const abs = path.join(root, dir);
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs).sort()) {
      if (SCRIPT.test(f) && statSync(path.join(abs, f)).isFile()) out.push(`${dir}/${f}`);
    }
  }
  return out;
}

// SUITES names from test/run.mjs: the first string of each `["name", "desc"]` line.
export function runnerSuites(runSource) {
  const body = /const SUITES = \[([\s\S]*?)\n\];/.exec(runSource);
  if (!body) return null;
  return [...body[1].matchAll(/^\s*\[\s*"([^"]+)"\s*,/gm)].map((m) => m[1]);
}

// test/ scripts named on `run:` lines of a workflow. Comments, `paths:` filters
// and other keys are ignored; both `run: cmd` and `run: |` blocks are read.
export function workflowRuns(yaml) {
  const found = new Set();
  const lines = yaml.split("\n");
  let block = null; // indentation of an open `run: |` block
  const scan = (s) => { for (const m of s.matchAll(/(?:^|[\s"'=(])\.?\/?(test\/[A-Za-z0-9_./-]+\.(?:mjs|cjs))\b/g)) found.add(m[1].replace(/^\.\//, "")); };
  for (const raw of lines) {
    const indent = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (block !== null) {
      if (t === "" ) continue;
      if (indent > block) { if (!t.startsWith("#")) scan(t.replace(/\s#.*$/, "")); continue; }
      block = null;
    }
    const m = /^(-\s+)?run:\s*(.*)$/.exec(t);
    if (!m) continue;
    const rest = m[2].trim();
    if (/^[|>][-+]?\s*(#.*)?$/.test(rest)) block = indent + (m[1] ? m[1].length : 0);
    else scan(rest.replace(/\s#.*$/, ""));
  }
  return [...found].sort();
}

// Everything the checks need, read from a checkout.
export function readFacts(root) {
  const wfDir = path.join(root, ".github", "workflows");
  const workflows = {};
  if (existsSync(wfDir)) {
    for (const f of readdirSync(wfDir).sort()) if (/\.ya?ml$/.test(f)) workflows[`.github/workflows/${f}`] = workflowRuns(readFileSync(path.join(wfDir, f), "utf8"));
  }
  const runPath = path.join(root, "test", "run.mjs");
  const indexPath = path.join(root, "docs", "contract-index.json");
  return {
    files: listFiles(root),
    suites: existsSync(runPath) ? runnerSuites(readFileSync(runPath, "utf8")) : null,
    workflows,
    registrations: existsSync(indexPath) ? runnerRegistrations(JSON.parse(readFileSync(indexPath, "utf8"))) : null,
  };
}

/** Runner-line registrations from docs/contract-index.json (#200): [{ entry, test, status }]. */
export function runnerRegistrations(index) {
  return (index?.registrations || []).filter((r) => r.file === "test/run.mjs")
    .map((r) => ({ entry: r.entry, test: r.test, status: r.status }));
}

// Returns a list of problems: { code, file?, id?, message }.
export function checkManifest(manifest, facts) {
  const problems = [];
  const add = (code, message, extra = {}) => problems.push({ code, message, ...extra });
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  if (!Array.isArray(manifest?.entries)) add("manifest-shape", "test/manifest.json has no entries array");
  const files = new Set(facts.files);
  const byId = new Map(), byFile = new Map();
  for (const e of entries) {
    const where = { id: e.id, file: e.file };
    if (!e.id || !e.file) { add("entry-shape", `an entry needs id and file: ${JSON.stringify(e)}`, where); continue; }
    if (byId.has(e.id)) add("duplicate-id", `id "${e.id}" is listed twice`, where); else byId.set(e.id, e);
    if (byFile.has(e.file)) add("duplicate-file", `${e.file} is listed twice (ids "${byFile.get(e.file).id}" and "${e.id}")`, where); else byFile.set(e.file, e);
    if (!files.has(e.file)) add("missing-file", `${e.file} is in test/manifest.json but does not exist: add it, or remove its entry`, where);
    if (!LANES.includes(e.lane)) add("bad-lane", `${e.file}: lane "${e.lane}" is not one of ${LANES.join(", ")}`, where);
    if (!e.owner) add("no-owner", `${e.file}: no owner`, where);
    for (const p of e.prerequisites || []) if (!PREREQUISITES.includes(p)) add("bad-prerequisite", `${e.file}: prerequisite "${p}" is not one of ${PREREQUISITES.join(", ")}`, where);
    if (e.lane !== "helper") {
      if (!e.exit || e.exit.code !== 0 || !EXIT_TOTALS.includes(e.exit.total)) add("bad-exit", `${e.file}: exit contract needs {code: 0, total: ${EXIT_TOTALS.join("|")}}`, where);
      if (!(Number.isFinite(e.budget_s) && e.budget_s > 0)) add("bad-budget", `${e.file}: budget_s must be a positive number of seconds`, where);
    }
    if (e.lane === "deferred" && !(e.deferred && e.deferred.reason && /^#\d+$/.test(String(e.deferred.issue || "")))) {
      add("deferred-without-reason", `${e.file}: a deferred entry needs deferred.reason and deferred.issue (#n)`, where);
    }
    if (e.lane === "runner" && e.file !== `test/${e.id}.mjs`) add("runner-file", `${e.file}: a runner entry's file must be test/<id>.mjs (the runner starts test/${e.id}.mjs)`, where);
  }
  for (const f of facts.files) if (!byFile.has(f)) add("unclassified", `${f} is not in test/manifest.json: classify it as runner, workflow-step, helper or deferred`, { file: f });

  // The runner: SUITES and runner entries agree, both ways.
  if (facts.suites) {
    const seen = new Set();
    for (const s of facts.suites) {
      if (seen.has(s)) add("duplicate-suite", `test/run.mjs lists "${s}" twice`, { id: s });
      seen.add(s);
      const e = byId.get(s);
      if (!e) add("runner-unlisted", `test/run.mjs runs "${s}", which test/manifest.json does not list`, { id: s });
      else if (e.lane !== "runner") add("runner-lane", `test/run.mjs runs "${s}", but test/manifest.json places it in lane ${e.lane}`, { id: s, file: e.file });
    }
    for (const e of entries) if (e.lane === "runner" && !seen.has(e.id)) add("runner-missing", `test/manifest.json places "${e.id}" in the runner, but test/run.mjs does not run it`, { id: e.id, file: e.file });
  }

  // The contract index's runner-line registrations (#200) agree with the manifest, so the
  // manifest is the one source for what the runner runs (#556): a line recorded as on
  // main is a runner entry, and a line still recorded as requested is not already one.
  for (const r of facts.registrations || []) {
    const e = byId.get(r.entry);
    if (r.status === "main" && !(e && e.lane === "runner")) {
      add("registration-not-in-runner", `docs/contract-index.json records runner line "${r.entry}" as main, but test/manifest.json ${e ? `places it in lane ${e.lane}` : "does not list it"}`, { id: r.entry });
    } else if (r.status !== "main" && e && e.lane === "runner") {
      add("registration-stale", `docs/contract-index.json records runner line "${r.entry}" as ${r.status}, but test/manifest.json already places it in the runner: mark it main`, { id: r.entry, file: e.file });
    }
  }

  // Workflows: every test/ script a `run:` step names is placed there, and vice versa.
  for (const [wf, ran] of Object.entries(facts.workflows)) {
    for (const f of ran) {
      const e = byFile.get(f);
      if (SUPPORT_DIRS.some((d) => f.startsWith(d + "/"))) continue; // a preloaded module, e.g. --import ./test/lib/net-guard.mjs
      if (!e) { if (!files.has(f)) add("workflow-missing-file", `${wf} runs ${f}, which does not exist`, { file: f }); continue; }
      if (!(e.workflows || []).includes(wf)) add("workflow-unlisted", `${wf} runs ${f}, but its manifest entry does not list that workflow`, { file: f, id: e.id });
    }
  }
  for (const e of entries) {
    for (const wf of e.workflows || []) {
      if (!(wf in facts.workflows)) add("workflow-unknown", `${e.file}: workflow ${wf} does not exist`, { file: e.file, id: e.id });
      else if (!facts.workflows[wf].includes(e.file)) add("workflow-stale", `${e.file}: the manifest places it in ${wf}, but no run: step there names it`, { file: e.file, id: e.id });
    }
    if (e.lane === "workflow-step" && !(e.workflows || []).length) add("workflow-step-without-workflow", `${e.file}: lane workflow-step needs at least one workflow`, { file: e.file, id: e.id });
  }
  return problems;
}

export function summarize(manifest) {
  const by = {};
  for (const e of manifest.entries || []) by[e.lane] = (by[e.lane] || 0) + 1;
  return by;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const root = args.includes("--root") ? path.resolve(args[args.indexOf("--root") + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = JSON.parse(readFileSync(path.join(root, "test", "manifest.json"), "utf8"));
  const problems = checkManifest(manifest, readFacts(root));
  if (args.includes("--json")) console.log(JSON.stringify({ lanes: summarize(manifest), problems }, null, 2));
  else {
    for (const p of problems) console.log(`${p.code}: ${p.message}`);
    const lanes = Object.entries(summarize(manifest)).map(([k, v]) => `${v} ${k}`).join(", ");
    console.log(problems.length ? `\ntest manifest: ${problems.length} problem(s) (${lanes})` : `test manifest: ${manifest.entries.length} entries agree with the tree (${lanes})`);
  }
  process.exitCode = problems.length ? 1 : 0;
}
