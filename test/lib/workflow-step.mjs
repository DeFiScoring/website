// Run the `run:` steps of a GitHub Actions workflow offline, the way the
// runner does: `bash --noprofile --norc -eo pipefail`, with $GITHUB_OUTPUT and
// $GITHUB_STEP_SUMMARY files, step `if:` conditions and `${{ }}` env values
// evaluated, and stand-in `gh`, `wrangler` and `npx` first on PATH.
//
//   const wf = loadWorkflow("deploy");                 // .github/workflows/deploy.yml
//   const s = findStep(wf, "upload", "current");       // by id, or by name prefix
//   const t = standIns();                              // temp bin/ with gh, wrangler, npx
//   const r = await runStep(s.run, { FAKE_GH_TIP: sha }, { standIns: t });
//   const j = await runJob(wf, "production", { values: { "needs.build.outputs.revision": sha, ... }, standIns: t });
//
// Stand-in `gh`: FAKE_GH_MODE=tip (default; prints $FAKE_GH_TIP), fail (stderr
// "HTTP 502", exit 1) or null (prints `null`, exit 0, as `--jq .sha` does on
// an unexpected body). Every call is logged. Stand-in `wrangler` and `npx`
// log their arguments and exit 0, so "zero calls" is countable.
//
// Expressions: literals, context paths, == != (strings compared without
// case, as GitHub does), && || !, parentheses, and the functions success(),
// failure(), always(), cancelled(), contains(), startsWith(), endsWith(),
// format().
// A context path the caller did not supply throws, unless it starts with one
// of `nullContexts` (GitHub gives null for a missing property): a forgotten
// fixture value fails the suite instead of evaluating to ''.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as yaml from "js-yaml";

export function loadWorkflow(name, root = ".") {
  const file = /\.ya?ml$/.test(name) ? name : path.join(root, ".github/workflows", `${name}.yml`);
  return yaml.load(fs.readFileSync(file, "utf8"));
}

export function findStep(wf, job, key) {
  const s = (wf.jobs?.[job]?.steps || []).find((x) => x.id === key || (x.name || "").startsWith(key));
  if (!s) throw new Error(`no step ${job}/${key}`);
  return s;
}

const GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
case "\${FAKE_GH_MODE:-tip}" in
  fail) echo "HTTP 502: Bad Gateway (fake gh)" >&2; exit 1 ;;
  null) echo null; exit 0 ;;
  *) echo "$FAKE_GH_TIP" ;;
esac
`;
const LOGGER = (name) => `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_WRANGLER_LOG, JSON.stringify({ tool: ${JSON.stringify(name)}, args: process.argv.slice(2), cwd: process.cwd(), token: !!process.env.CLOUDFLARE_API_TOKEN }) + "\\n");
if (process.env.WRANGLER_OUTPUT_FILE_PATH) fs.appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "pages-deploy-detailed", fake: true }) + "\\n");
`;

export function standIns(dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-step-"))) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "gh"), GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "wrangler"), LOGGER("wrangler"), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "npx"), LOGGER("npx"), { mode: 0o755 });
  // $GITHUB_WORKSPACE/node_modules/.bin/wrangler, as the Pages upload steps call it.
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(path.join(workspace, "node_modules/.bin"), { recursive: true });
  fs.copyFileSync(path.join(bin, "wrangler"), path.join(workspace, "node_modules/.bin/wrangler"));
  fs.chmodSync(path.join(workspace, "node_modules/.bin/wrangler"), 0o755);
  const ghLog = path.join(dir, "gh.log"), wranglerLog = path.join(dir, "wrangler.ndjson");
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
  return {
    dir, bin, workspace,
    env: { FAKE_GH_LOG: ghLog, FAKE_WRANGLER_LOG: wranglerLog },
    reset() { fs.rmSync(ghLog, { force: true }); fs.rmSync(wranglerLog, { force: true }); },
    ghCalls: () => read(ghLog),
    wranglerCalls: () => read(wranglerLog).map((l) => JSON.parse(l)),
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

// One script, as the runner runs it.
export function runStep(script, env = {}, { cwd, standIns: t, dir } = {}) {
  const base = dir || t?.dir || fs.mkdtempSync(path.join(os.tmpdir(), "wf-step-"));
  const out = path.join(base, "gh-output"), sum = path.join(base, "gh-summary"), rt = path.join(base, "runner-temp");
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(out, ""); fs.writeFileSync(sum, "");
  return new Promise((resolve) => {
    const p = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: cwd || base,
      env: { PATH: `${t ? t.bin + path.delimiter : ""}${process.env.PATH}`, HOME: base, RUNNER_TEMP: rt, GITHUB_WORKSPACE: t?.workspace || cwd || base,
        GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, ...(t?.env || {}), ...env },
    });
    let log = "";
    p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d));
    p.on("close", (code) => {
      const outputs = {};
      for (const l of fs.readFileSync(out, "utf8").split("\n").filter(Boolean)) {
        const i = l.indexOf("=");
        if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
      }
      resolve({ code, outputs, log, summary: fs.readFileSync(sum, "utf8") });
    });
  });
}

// ---------------------------------------------------------------- expressions
function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let s = ""; i++;
      for (;;) {
        if (i >= src.length) throw new Error(`unterminated string in ${src}`);
        if (src[i] === "'" && src[i + 1] === "'") { s += "'"; i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        s += src[i++];
      }
      toks.push({ t: "str", v: s }); continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "&&", "||", "<=", ">="].includes(two)) { toks.push({ t: "op", v: two }); i += 2; continue; }
    if ("()!,<>".includes(c)) { toks.push({ t: "op", v: c }); i++; continue; }
    const m = /^(-?\d+(\.\d+)?)/.exec(src.slice(i));
    if (m && !/[A-Za-z_]/.test(src[i])) { toks.push({ t: "num", v: Number(m[1]) }); i += m[1].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_\-.*]*/.exec(src.slice(i));
    if (id) { toks.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    throw new Error(`cannot tokenize ${JSON.stringify(src.slice(i))} in ${src}`);
  }
  return toks;
}
const truthy = (v) => !(v === false || v === 0 || v === "" || v == null || Number.isNaN(v));
const num = (v) => (v == null ? 0 : typeof v === "boolean" ? +v : typeof v === "number" ? v : v === "" ? 0 : Number(v));
function eq(a, b) {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (a == null && b == null) return true;
  if (typeof a === typeof b) return a === b;
  return num(a) === num(b);
}

export function evaluate(expr, ctx) {
  const src = String(expr).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p], next = () => toks[p++];
  const want = (v) => { const t = next(); if (!t || t.v !== v) throw new Error(`expected ${v} in ${src}`); };
  function primary() {
    const t = next();
    if (!t) throw new Error(`unexpected end of ${src}`);
    if (t.t === "str" || t.t === "num") return t.v;
    if (t.v === "(") { const v = or(); want(")"); return v; }
    if (t.v === "!") return !truthy(primary());
    if (t.t === "id") {
      if (t.v === "true") return true;
      if (t.v === "false") return false;
      if (t.v === "null") return null;
      if (peek()?.v === "(") {
        next(); const args = [];
        while (peek()?.v !== ")") { args.push(or()); if (peek()?.v === ",") next(); }
        want(")");
        return call(t.v, args, ctx);
      }
      return ctx.lookup(t.v);
    }
    throw new Error(`unexpected ${t.v} in ${src}`);
  }
  function cmp() {
    let a = primary();
    while (["==", "!=", "<", ">", "<=", ">="].includes(peek()?.v)) {
      const op = next().v, b = primary();
      a = op === "==" ? eq(a, b) : op === "!=" ? !eq(a, b) : op === "<" ? num(a) < num(b) : op === ">" ? num(a) > num(b) : op === "<=" ? num(a) <= num(b) : num(a) >= num(b);
    }
    return a;
  }
  function and() { let a = cmp(); while (peek()?.v === "&&") { next(); const b = cmp(); a = truthy(a) ? b : a; } return a; }
  function or() { let a = and(); while (peek()?.v === "||") { next(); const b = and(); a = truthy(a) ? a : b; } return a; }
  const v = or();
  if (p !== toks.length) throw new Error(`trailing tokens in ${src}`);
  return v;
}
function call(fn, args, ctx) {
  const s = (v) => String(v ?? "").toLowerCase();
  switch (fn) {
    case "success": return !ctx.failed;
    case "failure": return !!ctx.failed;
    case "always": return true;
    case "cancelled": return false;
    case "contains": return Array.isArray(args[0]) ? args[0].some((x) => eq(x, args[1])) : s(args[0]).includes(s(args[1]));
    case "startsWith": return s(args[0]).startsWith(s(args[1]));
    case "endsWith": return s(args[0]).endsWith(s(args[1]));
    case "format": return String(args[0]).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i) + 1] ?? ""));
    default: throw new Error(`expression function ${fn}() is not supported by test/lib/workflow-step.mjs`);
  }
}
const STATUS = /\b(success|failure|always|cancelled)\s*\(/;
export function stepRuns(cond, ctx) {
  if (cond == null || cond === "") return !ctx.failed;
  const src = String(cond).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  // No status function: GitHub applies success() as well.
  return truthy(evaluate(src, ctx)) && (STATUS.test(src) || !ctx.failed);
}
// "a ${{ x }} b" → string with each expression evaluated.
export function interpolate(value, ctx) {
  if (typeof value !== "string") return value == null ? "" : String(value);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => { const v = evaluate(e, ctx); return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); });
}

// The steps of one job, in order. `uses:` steps are recorded as success and
// not run (checkout, setup-node, artifacts). `values` maps full context paths
// (e.g. "needs.build.outputs.revision", "github.token", "secrets.X") to
// values; steps.<id>.outputs/outcome come from the run itself.
export async function runJob(wf, job, { values = {}, nullContexts = ["inputs.", "vars."], standIns: t, cwd, env = {}, only } = {}) {
  const j = wf.jobs[job];
  if (!j) throw new Error(`no job ${job}`);
  const state = { steps: {}, failed: false, ran: [], failedAt: null };
  const rt = path.join(t?.dir || os.tmpdir(), "runner-temp");
  const ctx = {
    get failed() { return state.failed; },
    lookup(p) {
      const m = /^steps\.([A-Za-z0-9_-]+)\.(outputs\.([A-Za-z0-9_-]+)|outcome|conclusion)$/.exec(p);
      if (m) { const s = state.steps[m[1]]; if (!s) return ""; return m[3] ? s.outputs[m[3]] ?? "" : s.outcome; }
      if (p === "runner.temp") return values[p] ?? rt;
      if (p in values) return values[p];
      if (nullContexts.some((c) => p.startsWith(c))) return null;
      throw new Error(`workflow-step: no value for ${p} (supply it in values)`);
    },
  };
  const baseEnv = {};
  for (const scope of [wf.env || {}, j.env || {}]) for (const [k, v] of Object.entries(scope)) baseEnv[k] = interpolate(v, ctx);
  for (const s of j.steps || []) {
    const key = s.id || s.name || s.uses || s.run.slice(0, 40);
    if (only && !only.includes(s.id)) continue;
    if (s["continue-on-error"]) throw new Error(`${job}/${key}: continue-on-error is not modelled`);
    if (!stepRuns(s.if, ctx)) { state.steps[s.id || key] = { outcome: "skipped", outputs: {} }; continue; }
    if (s.uses) { state.steps[s.id || key] = { outcome: "success", outputs: {} }; continue; }
    const stepEnv = {};
    for (const [k, v] of Object.entries(s.env || {})) stepEnv[k] = interpolate(v, ctx);
    const wd = s["working-directory"] ? interpolate(s["working-directory"], ctx) : cwd;
    if (wd) fs.mkdirSync(wd, { recursive: true });
    const r = await runStep(s.run, { RUNNER_TEMP: rt, ...baseEnv, ...stepEnv, ...env }, { standIns: t, cwd: wd });
    const outcome = r.code === 0 ? "success" : "failure";
    state.steps[s.id || key] = { outcome, outputs: r.outputs, log: r.log, summary: r.summary };
    state.ran.push(s.id || key);
    if (outcome === "failure" && !state.failed) { state.failed = true; state.failedAt = s.id || key; }
  }
  const outputs = {};
  for (const [k, v] of Object.entries(j.outputs || {})) outputs[k] = interpolate(v, ctx);
  return { result: state.failed ? "failure" : "success", failedAt: state.failedAt, steps: state.steps, ran: state.ran, outputs };
}
