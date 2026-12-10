#!/usr/bin/env node
// Deploy toolchain preflight (#130).
//
//   node scripts/toolchain-check.mjs            # check the running Node + installed CLI
//   node scripts/toolchain-check.mjs --summary  # also append a table to $GITHUB_STEP_SUMMARY
//
// Fails, before anything is uploaded, when the toolchain that is about to run
// `wrangler deploy` is not the one the repository declares:
//
//   node-undeclared     no .node-version (the single Node declaration)
//   node-out-of-range   the running Node is not the .node-version one
//   declared-below-cli  .node-version names a Node the lockfile CLI refuses
//   cli-not-installed   node_modules has no wrangler (npm ci did not run)
//   cli-mismatch        installed / executable wrangler differs from package-lock.json
//
// .node-version (e.g. `22`) is read by every actions/setup-node step
// (node-version-file) AND by Cloudflare Workers Builds, the Git-integration
// publisher, which ignores package.json engines and defaults to Node 24. One
// file, so both publishers run the same Node major.
//
// Why: in December 2026 a Node 20 deploy job could not run the lockfile's
// Wrangler 4; cloudflare/wrangler-action then silently installed its default
// Wrangler 3.90.0, which does not read wrangler.jsonc, and the upload died on
// "Missing entry-point". Every one of those facts was knowable before upload.
//
// `checkToolchain` is pure so test/toolchain.mjs can feed it fixtures,
// including the exact Node 20 + Wrangler 4.172.1 state of that failure.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ---- minimal semver (no dependency): x.y.z, comparators, `||`, x-ranges ----
export function parseVersion(v) {
  const m = String(v).trim().replace(/^v/, "").match(/^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/);
  if (!m) return null;
  const n = (s) => (s === undefined || s === "x" || s === "*" ? null : Number(s));
  return [Number(m[1]), n(m[2]), n(m[3])];
}
const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const full = (p) => [p[0], p[1] ?? 0, p[2] ?? 0];

function comparatorOk(version, comp) {
  const m = comp.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/);
  if (!m) return false;
  const op = m[1] || "=";
  const p = parseVersion(m[2]);
  if (!p) return false;
  const v = full(version);
  const lo = full(p);
  if (op === "^") return cmp(v, lo) >= 0 && v[0] === lo[0];
  if (op === "~") return cmp(v, lo) >= 0 && v[0] === lo[0] && v[1] === lo[1];
  if (op === "=") {
    // `22`, `22.x` and `22.12` match any version with that prefix.
    return v[0] === p[0] && (p[1] === null || v[1] === p[1]) && (p[2] === null || v[2] === p[2]);
  }
  const c = cmp(v, lo);
  return { ">=": c >= 0, ">": c > 0, "<=": c <= 0, "<": c < 0 }[op];
}

export function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v || v[1] === null || v[2] === null) return false;
  return String(range).split("||").some((set) => {
    const comps = set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    return comps.length > 0 && comps.every((c) => comparatorOk(v, c));
  });
}

// Lowest version a range admits, for "does the declared range fit inside the
// CLI's engine range?". Only lower bounds (>=, ^, ~, bare) are considered.
export function minVersion(range) {
  const firstSet = String(range).split("||").map((s) => s.trim());
  let best = null;
  for (const set of firstSet) {
    let lo = null;
    for (const c of set.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean)) {
      const m = c.match(/^(>=|\^|~|=)?(.+)$/);
      if (!m || c.startsWith("<") || c.startsWith(">") && !c.startsWith(">=")) continue;
      const p = parseVersion(m[2]);
      if (p && (!lo || cmp(full(p), lo) > 0)) lo = full(p);
    }
    if (lo && (!best || cmp(lo, best) < 0)) best = lo;
  }
  return best ? best.join(".") : null;
}

// Highest Node a .node-version value resolves to: `22` → 22.999.999 (setup-node
// and Workers Builds both take the newest 22.x), `22.23.4` → itself.
export function declaredCeiling(declared) {
  const p = parseVersion(declared);
  return p ? `${p[0]}.${p[1] ?? 999}.${p[2] ?? 999}` : null;
}
export const validDeclaration = (d) => /^v?\d+(\.\d+){0,2}$/.test(String(d ?? "").trim());

// ---- the check ----
export function checkToolchain({ nodeVersion, declaredNode, lockCli, lockCliEngines, installedCli, executedCli }) {
  const problems = [];
  if (!validDeclaration(declaredNode)) {
    problems.push({ code: "node-undeclared",
      message: declaredNode ? `.node-version must hold one version such as \`22\`, found ${JSON.stringify(declaredNode)}`
        : "no .node-version; the Node version must be declared exactly once there" });
  } else {
    const d = String(declaredNode).trim().replace(/^v/, "");
    if (!satisfies(nodeVersion, d)) {
      problems.push({ code: "node-out-of-range", message: `Node ${nodeVersion} is not the .node-version "${d}"` });
    }
    const top = declaredCeiling(d);
    if (lockCliEngines && !satisfies(top, lockCliEngines)) {
      problems.push({ code: "declared-below-cli",
        message: `.node-version "${d}" resolves to Node ${d.split(".").length < 3 ? `${d}.x` : d}, but wrangler ${lockCli} requires ${lockCliEngines}` });
    }
  }
  if (lockCliEngines && !satisfies(nodeVersion, lockCliEngines)) {
    problems.push({ code: "node-below-cli",
      message: `wrangler ${lockCli} (package-lock.json) requires Node ${lockCliEngines}; running ${nodeVersion}` });
  }
  if (!lockCli) {
    problems.push({ code: "cli-unlocked", message: "package-lock.json has no node_modules/wrangler entry" });
  } else if (!installedCli) {
    problems.push({ code: "cli-not-installed", message: `wrangler ${lockCli} is locked but not installed — run npm ci` });
  } else if (installedCli !== lockCli) {
    problems.push({ code: "cli-mismatch", message: `installed wrangler ${installedCli} differs from package-lock.json ${lockCli}` });
  }
  if (lockCli && executedCli !== undefined && executedCli !== lockCli) {
    problems.push({ code: "cli-mismatch",
      message: `\`wrangler --version\` reports ${executedCli ?? "nothing"}, package-lock.json has ${lockCli}` });
  }
  return { ok: problems.length === 0, problems };
}

// ---- reading the repository ----
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };

export function readToolchain(root, { runCli = true } = {}) {
  let declared = null;
  try { declared = fs.readFileSync(path.join(root, ".node-version"), "utf8").trim(); } catch {}
  const lock = readJson(path.join(root, "package-lock.json")) || {};
  const lw = lock.packages?.["node_modules/wrangler"] || {};
  const inst = readJson(path.join(root, "node_modules/wrangler/package.json"));
  let executedCli;
  if (runCli) {
    executedCli = null;
    try {
      const out = execFileSync(path.join(root, "node_modules/.bin/wrangler"), ["--version"],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
      // Last x.y.z on the output: wrangler may print warnings (e.g. proxy) first.
      const all = out.match(/\d+\.\d+\.\d+/g);
      executedCli = all ? all[all.length - 1] : null;
    } catch { executedCli = null; }
  }
  return {
    nodeVersion: process.versions.node,
    declaredNode: declared,
    lockCli: lw.version || null,
    lockCliEngines: lw.engines?.node || null,
    installedCli: inst?.version || null,
    executedCli,
  };
}

export function summaryMarkdown(tc, result) {
  const row = (k, v) => `| ${k} | \`${v ?? "—"}\` |`;
  return [
    result.ok ? "### ✅ Deploy toolchain matches the lockfile" : "### ❌ Deploy toolchain mismatch — nothing was published",
    "",
    "| | |", "|---|---|",
    row("Node (running)", tc.nodeVersion),
    row("Node (.node-version)", tc.declaredNode),
    row("wrangler (package-lock.json)", tc.lockCli),
    row("wrangler engines", tc.lockCliEngines),
    row("wrangler (installed)", tc.installedCli),
    row("wrangler --version", tc.executedCli),
    "",
    ...result.problems.map((p) => `- **${p.code}**: ${p.message}`),
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tc = readToolchain(root);
  const result = checkToolchain(tc);
  const md = summaryMarkdown(tc, result);
  console.log(md);
  if (process.argv.includes("--summary") && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
  process.exit(result.ok ? 0 : 1);
}
