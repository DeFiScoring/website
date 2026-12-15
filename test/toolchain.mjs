// Deploy toolchain: one Node declaration, the lockfile CLI, no silent fallback (#130).
//
// Pins the facts behind the December 2026 outage — a Node 20 deploy job, a
// lockfile Wrangler 4 that refuses it, and a deploy action that quietly
// installed Wrangler 3.90.0 — so each one fails here instead of at upload.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkToolchain, readToolchain, satisfies, minVersion, declaredCeiling } from "../scripts/toolchain-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const codes = (r) => r.problems.map((p) => p.code).sort();

// ---- semver helper ----
check("semver: 22.23.5 satisfies >=22.12.0 <23", satisfies("22.23.5", ">=22.12.0 <23"));
check("semver: 20.20.2 does not satisfy >=22.12.0", !satisfies("20.20.2", ">=22.12.0"));
check("semver: 23.0.0 does not satisfy >=22.12.0 <23", !satisfies("23.0.0", ">=22.12.0 <23"));
check("semver: `22.x` and `^22.12.0` behave as ranges",
  satisfies("22.1.0", "22.x") && satisfies("22.13.0", "^22.12.0") && !satisfies("24.0.0", "^22.12.0"));
check("semver: `||` alternatives", satisfies("24.1.0", "^22.12.0 || ^24.0.0"));
check("semver: minVersion of the declared range", minVersion(">=22.12.0 <23") === "22.12.0", minVersion(">=22.12.0 <23"));

// ---- fixtures ----
const healthy = {
  nodeVersion: "22.23.5", declaredNode: "22",
  lockCli: "4.172.1", lockCliEngines: ">=22.12.0", installedCli: "4.172.1", executedCli: "4.172.1",
};
let r = checkToolchain(healthy);
check("fixture: matching toolchain passes", r.ok, r.problems);

// The outage, exactly: deploy job on Node 20, lockfile Wrangler 4.
r = checkToolchain({ ...healthy, nodeVersion: "20.20.2" });
check("fixture: Node 20 + lockfile Wrangler 4.172.1 fails before upload",
  !r.ok && codes(r).includes("node-out-of-range") && codes(r).includes("node-below-cli"), r.problems);
check("fixture: …and the message names both versions",
  r.problems.some((p) => p.message.includes("20.20.2") && p.message.includes(">=22.12.0")), r.problems);

// The action's fallback: it installed and ran 3.90.0.
r = checkToolchain({ ...healthy, executedCli: "3.90.0" });
check("fixture: a CLI other than the lockfile's (action fallback 3.90.0) fails",
  !r.ok && codes(r).includes("cli-mismatch") && r.problems[0].message.includes("3.90.0"), r.problems);
r = checkToolchain({ ...healthy, installedCli: "3.114.17" });
check("fixture: node_modules out of step with the lockfile fails", codes(r).includes("cli-mismatch"), r.problems);
r = checkToolchain({ ...healthy, installedCli: null, executedCli: null });
check("fixture: CLI not installed fails with an npm ci hint",
  codes(r).includes("cli-not-installed") && /npm ci/.test(r.problems[0].message), r.problems);
r = checkToolchain({ ...healthy, nodeVersion: "20.20.2", declaredNode: "20" });
check("fixture: .node-version 20 fails against Wrangler 4's engines even when the runner matches it",
  codes(r).includes("declared-below-cli") && codes(r).includes("node-below-cli") && !codes(r).includes("node-out-of-range"), r.problems);
r = checkToolchain({ ...healthy, nodeVersion: "24.22.1" });
check("fixture: Workers Builds' default Node 24 against .node-version 22 is node-out-of-range",
  codes(r).join() === "node-out-of-range", r.problems);
r = checkToolchain({ ...healthy, declaredNode: "22.23.5" });
check("fixture: an exact .node-version is honoured", r.ok, r.problems);
r = checkToolchain({ ...healthy, declaredNode: null });
check("fixture: no .node-version fails", codes(r).includes("node-undeclared"), r.problems);
r = checkToolchain({ ...healthy, declaredNode: ">=22 <23" });
check("fixture: a range in .node-version is refused (Workers Builds needs a version)", codes(r).includes("node-undeclared"), r.problems);
check("declaredCeiling: `22` resolves to the newest 22.x", declaredCeiling("22") === "22.999.999");

// ---- this repository ----
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
const lockW = lock.packages["node_modules/wrangler"];
const nv = fs.existsSync(path.join(root, ".node-version")) ? fs.readFileSync(path.join(root, ".node-version"), "utf8").trim() : null;
check("repo: .node-version holds one major (read by setup-node and by Workers Builds)", /^\d+$/.test(nv ?? ""), nv);
check("repo: newest release of that major satisfies the lockfile wrangler's engines",
  nv && satisfies(declaredCeiling(nv), lockW.engines.node), { declared: nv, wrangler: lockW.engines });
check("repo: no second declaration (.nvmrc, package.json engines.node)",
  !fs.existsSync(path.join(root, ".nvmrc")) && !pkg.engines?.node, { nvmrc: fs.existsSync(path.join(root, ".nvmrc")), engines: pkg.engines });
check("repo: devDependency range admits the locked wrangler",
  satisfies(lockW.version, pkg.devDependencies.wrangler), { range: pkg.devDependencies.wrangler, locked: lockW.version });
const tc = readToolchain(root, { runCli: false });
if (tc.installedCli) {
  r = checkToolchain(tc);
  check("repo: the running Node and installed CLI pass the preflight", r.ok, r.problems);
}

const npmrc = fs.existsSync(path.join(root, ".npmrc")) ? fs.readFileSync(path.join(root, ".npmrc"), "utf8") : "";
check(".npmrc: engine-strict=true (EBADENGINE is an error, not a warning)", /^\s*engine-strict\s*=\s*true\s*$/m.test(npmrc), npmrc);

// ---- workflows: one Node source, lockfile CLI, preflight before upload ----
const wfDir = path.join(root, ".github/workflows");
const workflows = fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ f, text: fs.readFileSync(path.join(wfDir, f), "utf8") }));

// Each `uses: actions/setup-node` step, up to the next step.
function setupNodeSteps(text) {
  const out = [];
  const lines = text.split("\n");
  lines.forEach((l, i) => {
    if (!/uses:\s*actions\/setup-node@/.test(l)) return;
    const indent = l.indexOf("-") >= 0 && /^\s*-\s/.test(l) ? l.search(/\S/) : l.search(/\S/) - 2;
    const block = [l];
    for (let j = i + 1; j < lines.length; j++) {
      const s = lines[j];
      if (/^\s*-\s/.test(s) && s.search(/\S/) <= indent) break;
      if (s.trim() && s.search(/\S/) < indent) break;
      block.push(s);
    }
    out.push({ line: i + 1, block: block.join("\n") });
  });
  return out;
}
for (const { f, text } of workflows) {
  for (const s of setupNodeSteps(text)) {
    check(`${f}:${s.line}: setup-node reads .node-version (node-version-file), no inline node-version`,
      /node-version-file:\s*['"]?\.node-version['"]?/.test(s.block) && !/^\s*node-version:/m.test(s.block), s.block);
  }
  // Stale statement from before #130: "deploy pins Node 20 for wrangler".
  check(`${f}: no comment claims deploy runs Node 20`,
    !/(node 20|the 20 below).{0,60}(wrangler|deploy)|(deploy|wrangler).{0,60}node 20/i.test(text.replace(/\n\s*#\s*/g, " ")));
}

// The application's Node comes only from .node-version (above). The Node an
// action itself runs on comes from the action's pinned release (runs.using,
// checked per pin by test/action-compat.mjs), and is never forced or relaxed
// from a workflow: these runner variables would hide a Node 20 action behind
// a different runtime instead of updating it (#574).
const RUNTIME_OVERRIDES = ["ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION", "FORCE_JAVASCRIPT_ACTIONS_TO_NODE24", "ACTIONS_RUNNER_FORCE_ACTIONS_NODE_VERSION"];
function runtimeOverrides(text) {
  const out = [];
  text.split("\n").forEach((l, i) => {
    if (/^\s*#/.test(l)) return;
    for (const v of RUNTIME_OVERRIDES) if (new RegExp(`\\b${v}\\b\\s*[:=]`).test(l)) out.push(`${i + 1}: ${v}`);
  });
  return out;
}
check("fixture: an action-runtime override in a job env is found, with its line",
  runtimeOverrides("jobs:\n  a:\n    env:\n      FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true\n").join() === "4: FORCE_JAVASCRIPT_ACTIONS_TO_NODE24");
check("fixture: an override written to $GITHUB_ENV is found",
  runtimeOverrides("      - run: echo \"ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION=true\" >> \"$GITHUB_ENV\"\n").length === 1);
check("fixture: a comment naming the variable is not an override", runtimeOverrides("# FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true\n").length === 0);
for (const { f, text } of workflows) {
  const o = runtimeOverrides(text);
  check(`${f}: no action-runtime override (${RUNTIME_OVERRIDES.join(", ")})`, o.length === 0, o);
}

const deploy = workflows.find((w) => w.f === "deploy.yml")?.text || "";
check("deploy.yml: does not use cloudflare/wrangler-action (it falls back to its own CLI)",
  !/^\s*-?\s*uses:\s*cloudflare\/wrangler-action/m.test(deploy));
check("deploy.yml: uploads with the lockfile CLI (npx --no-install wrangler deploy)",
  /npx --no-install wrangler deploy/.test(deploy));
const pre = deploy.indexOf("scripts/toolchain-check.mjs");
const up = deploy.indexOf("npx --no-install wrangler deploy");
check("deploy.yml: toolchain preflight runs before the upload", pre > 0 && up > pre, { pre, up });

// ---- automation that the repo claims must exist (#84) ----
// `_data/scores.yml` once named a six-hour workflow that was never in
// .github/workflows/. Any tracked file that names a workflow path must
// name a real one, so a claim of automation can't outlive (or predate) it.
const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
const missingRefs = [];
if (tracked.status === 0) {
  for (const f of tracked.stdout.split("\0").filter(Boolean)) {
    // Test inputs invent workflow paths (test/security-quality.mjs,
    // test/dependabot-config.mjs). Those are fixtures, not claims that the
    // path exists.
    if (!/\.(ya?ml|md|py|m?js|json|jsonc|html|txt|toml|sh)$/.test(f) || f.startsWith("test/")) continue;
    let text;
    try { text = fs.readFileSync(path.join(root, f), "utf8"); } catch { continue; }
    for (const m of text.matchAll(/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml/g)) {
      if (!fs.existsSync(path.join(root, m[0]))) missingRefs.push(`${f}: ${m[0]}`);
    }
  }
}
check("repo: tracked files list (git ls-files)", tracked.status === 0, tracked.stderr);
check("repo: every .github/workflows/*.yml a file names exists", missingRefs.length === 0, missingRefs);
const scoresHead = fs.readFileSync(path.join(root, "_data/scores.yml"), "utf8").split("\n").filter((l) => l.startsWith("#")).join("\n");
const refresher = fs.readFileSync(path.join(root, "scripts/refresh_scores.py"), "utf8");
check("_data/scores.yml: header claims no schedule (no workflow refreshes it)",
  !/every\s+\d+\s+hours|scheduled|refresh-scores\.yml/i.test(scoresHead), scoresHead);
check("refresh_scores.py: the header it writes claims no schedule either",
  !/Refreshed every|refresh-scores\.yml/.test(refresher));

// ---- the script itself, end to end, with a Node the fixture repo refuses ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toolchain-"));
try {
  fs.mkdirSync(path.join(tmp, "scripts"));
  fs.mkdirSync(path.join(tmp, "node_modules/wrangler"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "node_modules/.bin"), { recursive: true });
  fs.copyFileSync(path.join(root, "scripts/toolchain-check.mjs"), path.join(tmp, "scripts/toolchain-check.mjs"));
  const writeRepo = (declared, wranglerEngines) => {
    fs.writeFileSync(path.join(tmp, ".node-version"), declared + "\n");
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ packages: { "node_modules/wrangler": { version: "4.172.1", engines: { node: wranglerEngines } } } }));
    fs.writeFileSync(path.join(tmp, "node_modules/wrangler/package.json"), JSON.stringify({ version: "4.172.1" }));
  };
  const bin = path.join(tmp, "node_modules/.bin/wrangler");
  fs.writeFileSync(bin, "#!/bin/sh\necho ' ⛅️ wrangler 4.172.1'\n");
  fs.chmodSync(bin, 0o755);
  const run = () => {
    const summary = path.join(tmp, "summary.md");
    fs.rmSync(summary, { force: true });
    const p = spawnSync(process.execPath, [path.join(tmp, "scripts/toolchain-check.mjs"), "--summary"],
      { cwd: tmp, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
    return { code: p.status, out: p.stdout + p.stderr, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" };
  };
  const cur = process.versions.node;
  const major = Number(cur.split(".")[0]);

  writeRepo(`${major}`, `>=${major}.0.0`);
  let p = run();
  check("script: exits 0 when Node and CLI match", p.code === 0 && /matches the lockfile/.test(p.summary), p);

  // A CLI that needs a newer Node than the one running — the Node 20 / Wrangler 4 situation.
  writeRepo(`${major + 1}`, `>=${major + 1}.0.0`);
  p = run();
  check("script: wrong Node exits non-zero before upload", p.code === 1, p);
  check("script: job summary states nothing was published",
    /nothing was published/.test(p.summary) && /node-out-of-range/.test(p.summary), p.summary);

  writeRepo(`${major}`, `>=${major}.0.0`);
  fs.writeFileSync(bin, "#!/bin/sh\necho ' ⛅️ wrangler 3.90.0'\n");
  p = run();
  check("script: an executable reporting another version (3.90.0) exits non-zero", p.code === 1 && /3\.90\.0/.test(p.out), p);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
