// Deploy toolchain: one Node declaration, the lockfile CLI, no silent fallback (#130).
//
// Pins the facts behind the December 2026 outage — a Node 20 deploy job, a
// lockfile Wrangler 4 that refuses it, and a deploy action that quietly
// installed Wrangler 3.90.0 — so each one fails here instead of at upload.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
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
// ---- no automation writes remote D1; deploy applies no migration (#82) ----
// Migrations reach production only through the owner-run `npm run
// migrate:remote` (docs/release-publisher.md; the schema gate in deploy.yml
// only reads D1_SCHEMA_READY_THROUGH). No workflow step, no other package
// script and no repository script may write remote D1, so a deploy can never
// apply a migration or a destructive repair as a side effect.
const strip = (text) => text.split("\n").map((l) => (/^\s*#/.test(l) ? "" : l.replace(/\s+#\s.*$/, ""))).join("\n");
// One logical command per line: join `\` continuations, drop JS quotes and
// commas so ["d1", "migrations", "apply", db, "--local"] reads as a command.
function remoteD1Writes(text, { allowMessages = false } = {}) {
  const out = [];
  const lines = text.replace(/\\\n\s*/g, " ").split("\n");
  lines.forEach((raw, i) => {
    const l = raw.replace(/["'`,\[\]]/g, " ").replace(/\s+/g, " ");
    const why =
      /\bd1 migrations apply\b/.test(l) && !/--local\b/.test(l) ? "d1 migrations apply without --local" :
      /\bd1 execute\b/.test(l) && !/--local\b/.test(l) ? "d1 execute without --local" :
      /\bd1\b.*--remote\b|--remote\b.*\bd1\b/.test(l) ? "d1 command with --remote" :
      /\bmigrate:remote\b/.test(l) && (!allowMessages || /\b(spawn|exec)\w*\s*\(/.test(raw)) ? "runs migrate:remote" :
      /\/d1\/database\/[^/\s]+\/(query|raw|import)\b/.test(l) ? "D1 HTTP API write endpoint" : null;
    if (why) out.push(`${i + 1}: ${why}: ${raw.trim().slice(0, 120)}`);
  });
  return out;
}
check("fixture: a remote migrations apply in a workflow is refused, named",
  remoteD1Writes("jobs:\n  upload:\n    steps:\n      - name: Apply\n        run: npx wrangler d1 migrations apply defi_health --remote\n").join().startsWith("5: d1 migrations apply without --local"));
check("fixture: `npm run migrate:remote` in a workflow step is refused",
  remoteD1Writes("      - run: npm run migrate:remote\n").length === 1);
check("fixture: a continued `d1 execute … \\ --remote` command is refused",
  remoteD1Writes("      - run: |\n          npx wrangler d1 execute defi_health \\\n            --remote --command 'DELETE FROM job_runs'\n").length === 1);
check("fixture: a script spawning wrangler d1 with --remote is refused",
  remoteD1Writes('spawnSync("npx", ["wrangler", "d1", "execute", db, "--remote", "--file", f]);\n', { allowMessages: true }).length === 1);
check("fixture: `--local` applies and a printed `npm run migrate:remote` hint are allowed",
  remoteD1Writes('wrangler(["d1", "migrations", "apply", db, "--local", "--persist-to", dir]);\nconsole.log("apply with `npm run migrate:remote`");\n', { allowMessages: true }).length === 0);
check("fixture: a commented-out remote apply is not a step", remoteD1Writes(strip("      # run: npx wrangler d1 migrations apply defi_health --remote\n")).length === 0);

const wfWrites = workflows.flatMap(({ f, text }) => remoteD1Writes(strip(text)).map((w) => `${f}:${w}`));
check("toolchain: no workflow step writes remote D1", wfWrites.length === 0, wfWrites);
check("deploy.yml: applies no migration at all (no `migrations apply`, no `d1 execute`, no migrate:* script)",
  !/migrations apply|d1 execute|migrate:/.test(strip(deploy)), strip(deploy).match(/.*(migrations apply|d1 execute|migrate:).*/)?.[0]);
const pkgScripts = Object.entries(pkg.scripts || {});
check("package.json: migrate:remote is the one remote apply, exactly as the owner runs it",
  pkg.scripts?.["migrate:remote"] === "wrangler d1 migrations apply defi_health --remote", pkg.scripts?.["migrate:remote"]);
const pkgWrites = pkgScripts.filter(([k]) => k !== "migrate:remote").flatMap(([k, v]) => remoteD1Writes(v).map((w) => `${k}: ${w}`));
check("package.json: no other script writes remote D1 or chains migrate:remote", pkgWrites.length === 0, pkgWrites);
check("package.json: no npm lifecycle hook around deploy, build, test or install (pre*/post*) that could chain a migration",
  pkgScripts.every(([k]) => !/^(pre|post)(deploy|build|test|install|ci)$/.test(k)), pkgScripts.map(([k]) => k));
// Every script under scripts/ and test/ (npm test runs test/run.mjs in the
// deploy build job). Two suites carry the refused command as a fixture string.
const FIXTURE_FILES = new Set(["test/toolchain.mjs", "test/publishers.mjs"]);
const codeWrites = [];
if (tracked.status === 0) {
  for (const f of tracked.stdout.split("\0").filter(Boolean)) {
    if (!/^(scripts|test|tools)\//.test(f) || f.startsWith("test/fixtures/") || FIXTURE_FILES.has(f) || !/\.(m?js|cjs|sh|py)$/.test(f)) continue;
    let text;
    try { text = fs.readFileSync(path.join(root, f), "utf8"); } catch { continue; }
    // Comment lines describe commands; they do not run them.
    const code = text.split("\n").map((l) => (/^\s*(\/\/|\*|\/\*|#)/.test(l) ? "" : l)).join("\n");
    for (const w of remoteD1Writes(code, { allowMessages: true })) codeWrites.push(`${f}:${w}`);
  }
}
check("scripts: no repository script or test writes remote D1 (only --local applies, hints that print migrate:remote)", codeWrites.length === 0, codeWrites);

const scoresHead = fs.readFileSync(path.join(root, "_data/scores.yml"), "utf8").split("\n").filter((l) => l.startsWith("#")).join("\n");
const refresher = fs.readFileSync(path.join(root, "scripts/refresh-scores.mjs"), "utf8");
check("_data/scores.yml: header claims no schedule (no workflow refreshes it)",
  !/every\s+\d+\s+hours|scheduled|refresh-scores\.yml/i.test(scoresHead), scoresHead);
check("refresh-scores.mjs: the header it writes claims no schedule either",
  !/Refreshed every|refresh-scores\.yml/.test(refresher));
// The docstring used to promise the content "stays fresh" on the next build,
// beside the line saying nothing runs it (#84).
check("refresh-scores.mjs: claims no freshness (nothing runs it, nothing reads its output)",
  !/stays? fresh|kept fresh|always (?:up[- ]to[- ]date|current)|picks up the file/i.test(refresher) && /No scheduler runs this/.test(refresher),
  refresher.split("\n").slice(0, 16).join("\n"));

// refresh-scores.mjs replaces the Python helper (#530 decision A): offline render only, no fetch.
{
  const rs = await import(pathToFileURL(path.join(root, "scripts/refresh-scores.mjs")).href);
  const doc = rs.render({ generatedAt: null, worker: "https://example.invalid", rows: [rs.placeholder("a", "A", "dex")], failures: ["a"] });
  check("refresh-scores.mjs: render writes the no-schedule header and the same fields as before",
    doc.startsWith(rs.HEADER) && /^protocol_count: 1$/m.test(doc) && /^failure_count: 1$/m.test(doc) && /error: true/.test(doc), doc);
  const rec = rs.toRecord("s", "S", "dex", { score: 70, band: "green", pillars: { liveness: { tvl_usd: 5 }, trust: { audit_count: 2 }, security: { real: 1 } } });
  check("refresh-scores.mjs: a missing pillar field is null, never 0", rec.tvl_change_7d_pct === null && rec.age_days === null && rec.security_real === true, rec);
  check("scripts: no Python file imports a third-party package (#530 decision A)",
    fs.readdirSync(path.join(root, "scripts")).filter((f) => f.endsWith(".py")).every((f) => !/^\s*(?:import|from)\s+(?!os\b|sys\b|json\b|hashlib\b|decimal\b|pathlib\b|datetime\b|time\b|re\b|math\b|__future__\b|urllib\b|collections\b|typing\b|argparse\b|csv\b)/m.test(fs.readFileSync(path.join(root, "scripts", f), "utf8"))));
}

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
