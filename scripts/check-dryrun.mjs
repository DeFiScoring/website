#!/usr/bin/env node
// Credential-free deploy dry-run gate for pull requests (#131).
//
//   node scripts/check-dryrun.mjs --run --outdir <dir> [--summary]
//       runs `wrangler deploy --dry-run` with the lockfile CLI (which also runs
//       the static site build from wrangler.jsonc build.command), then checks it
//   node scripts/check-dryrun.mjs --run --outdir <dir> --config <file> --json <file>
//       the same gate against another config (the deploy job's build-free
//       wrangler.release.jsonc, scripts/release-assets.mjs) and the verdict as
//       JSON, so the bundle digest can be compared across jobs
//   node scripts/check-dryrun.mjs --log <file> --exit <code> [--outdir <dir>] [--config <file>]
//       checks a recorded run (used by test/dryrun.mjs fixtures)
//
// The first time the Worker bundle was built and wrangler.jsonc parsed used to
// be the production upload on main. A CLI major bump (#102) went green on its
// PR and broke every deploy (#130). This runs the deploy toolchain on the PR
// with no secret, and turns the parts of its output that matter into a verdict:
//
//   pass             exit 0, lockfile CLI, config read cleanly, bundle built,
//                    expected bindings / crons / compatibility settings present
//   fail-version     the CLI that ran is not the package-lock.json version
//   fail-site-build  the static build (build.command) failed — reported as such,
//                    not as the confusing "assets.directory does not exist"
//   fail-config      config warnings ("Unexpected fields …"), no entry point,
//                    or bindings / crons / compatibility drifted from
//                    scripts/dryrun-expected.json without the PR updating it
//   fail-bundle      the Worker did not bundle (import/resolve errors)
//   fail-unknown     non-zero exit with none of the above recognised
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

// JSONC → JSON: drop // and /* */ comments outside strings, and trailing commas.
export function parseJsonc(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") { out += n ?? ""; i += 2; continue; }
      if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i = text.indexOf("*/", i + 2); i = i < 0 ? text.length : i + 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// What the config must still say. Changing any of these is allowed, but the PR
// has to change scripts/dryrun-expected.json too, so a reviewer sees it.
export function configFacts(cfg) {
  const bindings = [];
  if (cfg.assets?.binding) bindings.push(cfg.assets.binding);
  if (cfg.ai?.binding) bindings.push(cfg.ai.binding);
  if (cfg.version_metadata?.binding) bindings.push(cfg.version_metadata.binding);
  for (const k of cfg.kv_namespaces || []) bindings.push(k.binding);
  for (const d of cfg.d1_databases || []) bindings.push(d.binding);
  for (const s of cfg.services || []) bindings.push(s.binding);
  for (const r of cfg.r2_buckets || []) bindings.push(r.binding);
  for (const q of cfg.queues?.producers || []) bindings.push(q.binding);
  return {
    main: cfg.main || null,
    compatibility_date: cfg.compatibility_date || null,
    compatibility_flags: [...(cfg.compatibility_flags || [])].sort(),
    crons: [...(cfg.triggers?.crons || [])].sort(),
    bindings: bindings.sort(),
  };
}

function dirDigest(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else files.push(p);
    }
  };
  walk(dir);
  const h = crypto.createHash("sha256");
  let bytes = 0;
  for (const f of files) {
    // Source maps embed absolute paths of the machine that built them; leave
    // them out so the digest names the bundle, not the runner.
    if (f.endsWith(".map")) continue;
    const b = fs.readFileSync(f);
    bytes += b.length;
    h.update(path.relative(dir, f) + "\0").update(b).update("\0");
  }
  return { sha256: h.digest("hex"), files: files.filter((f) => !f.endsWith(".map")).length, bytes };
}

// The verdict. Pure, so fixtures can drive every state.
export function analyzeDryRun({ log, exitCode, lockCli, expected, actual, outdir }) {
  const text = stripAnsi(log);
  const problems = [];
  const add = (state, message) => problems.push({ state, message });

  const banner = text.match(/wrangler (\d+\.\d+\.\d+)/);
  const cli = banner ? banner[1] : null;
  if (lockCli && cli !== lockCli) {
    add("fail-version", `dry-run ran wrangler ${cli ?? "(no version banner)"}, package-lock.json has ${lockCli}`);
  }

  const size = text.match(/Total Upload:\s*([\d.]+\s*\w+)\s*\/\s*gzip:\s*([\d.]+\s*\w+)/);
  const customBuild = /\[custom build\] Running:/.test(text);
  const customBuildFailed = customBuild && /\[custom build\][\s\S]*?(Process exited with non-zero status|Running custom build[^\n]*failed)/.test(text) && !size;
  if (customBuildFailed) {
    const status = text.match(/non-zero status \((\d+)\)/);
    add("fail-site-build", `static site build (wrangler.jsonc build.command) failed${status ? ` with exit ${status[1]}` : ""}; the Worker was not bundled`);
  }

  const cfgWarn = text.match(/Processing [^\n]*configuration:\s*\n((?:\s+- [^\n]+\n?)+)/);
  if (cfgWarn) add("fail-config", `configuration warnings: ${cfgWarn[1].trim().replace(/\s*\n\s*/g, "; ")}`);
  const unexpected = text.match(/Unexpected fields? found in [^\n]+/g);
  if (unexpected && !cfgWarn) add("fail-config", `configuration warnings: ${unexpected.join("; ")}`);
  if (/Missing entry-point|assets-only Worker|provide a Worker script/.test(text)) {
    add("fail-config", "entry point not resolved: wrangler did not find `main`");
  }

  if (!customBuildFailed && /Build failed with \d+ error|Could not resolve "/.test(text)) {
    const what = text.match(/Could not resolve "[^"]+"/);
    add("fail-bundle", `Worker bundle failed${what ? `: ${what[0]}` : ""}`);
  }

  if (exitCode === 0) {
    for (const b of expected?.bindings || []) {
      if (!new RegExp(`env\\.${b}\\b`).test(text)) add("fail-config", `binding ${b} is missing from the dry-run bindings table`);
    }
    if (!size) add("fail-bundle", "no \"Total Upload\" line: the bundle size was not reported");
    if (!/--dry-run: exiting now/.test(text)) add("fail-unknown", "dry-run did not reach \"--dry-run: exiting now.\"");
  }

  if (expected && actual) {
    if (!actual.main) add("fail-config", "wrangler.jsonc has no `main`");
    for (const k of ["compatibility_date", "compatibility_flags", "crons", "bindings"]) {
      const a = JSON.stringify(actual[k]), e = JSON.stringify(expected[k]);
      if (a !== e) {
        if (k === "crons") {
          const missing = expected.crons.filter((c) => !actual.crons.includes(c));
          const extra = actual.crons.filter((c) => !expected.crons.includes(c));
          add("fail-config", `cron triggers changed (missing ${JSON.stringify(missing)}, added ${JSON.stringify(extra)}); update scripts/dryrun-expected.json if intended`);
        } else {
          add("fail-config", `${k} is ${a}, expected ${e}; update scripts/dryrun-expected.json if intended`);
        }
      }
    }
  }

  if (exitCode !== 0 && problems.length === 0) add("fail-unknown", `wrangler exited ${exitCode}; see the log above`);

  // One state for the run: the first cause in pipeline order.
  const order = ["fail-version", "fail-site-build", "fail-config", "fail-bundle", "fail-unknown"];
  const state = problems.length ? order.find((s) => problems.some((p) => p.state === s)) : "pass";
  return {
    state, ok: state === "pass", problems, cli,
    size: size ? { total: size[1].replace(/\s+/, " "), gzip: size[2].replace(/\s+/, " ") } : null,
    output: dirDigest(outdir),
  };
}

export function summaryMarkdown(r, { node = process.versions.node } = {}) {
  return [
    r.ok ? "### ✅ Deploy dry-run (no credentials): pass" : `### ❌ Deploy dry-run (no credentials): \`${r.state}\``,
    "",
    "| | |", "|---|---|",
    `| wrangler | \`${r.cli ?? "—"}\` |`,
    `| Node | \`${node}\` |`,
    `| Bundle (total / gzip) | ${r.size ? `${r.size.total} / ${r.size.gzip}` : "—"} |`,
    `| Output digest (sha256, excl. source maps) | ${r.output ? `\`${r.output.sha256.slice(0, 16)}…\` · ${r.output.files} files · ${r.output.bytes} bytes` : "—"} |`,
    "",
    ...r.problems.map((p) => `- **${p.state}**: ${p.message}`),
    "",
  ].join("\n");
}

export function repoContext(configPath = path.join(root, "wrangler.jsonc")) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const expected = JSON.parse(fs.readFileSync(path.join(root, "scripts/dryrun-expected.json"), "utf8"));
  const actual = configFacts(parseJsonc(fs.readFileSync(configPath, "utf8")));
  return { lockCli: lock.packages?.["node_modules/wrangler"]?.version || null, expected, actual };
}

function runDryRun(outdir, configPath) {
  const args = ["deploy", "--dry-run", "--outdir", outdir];
  if (configPath) args.push("--config", configPath);
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  // No credential may reach this run, even if a caller's environment has one.
  delete env.CLOUDFLARE_API_TOKEN; delete env.CLOUDFLARE_API_KEY; delete env.CF_API_TOKEN;
  return new Promise((resolve) => {
    let log = "";
    const p = spawn(path.join(root, "node_modules/.bin/wrangler"), args, { cwd: root, env });
    p.stdout.on("data", (d) => { log += d; process.stdout.write(d); });
    p.stderr.on("data", (d) => { log += d; process.stderr.write(d); });
    p.on("error", (e) => { log += `\n${e.message}\n`; resolve({ log, exitCode: 127 }); });
    p.on("close", (code) => resolve({ log, exitCode: code ?? 1 }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : undefined; };
  const outdir = arg("--outdir");
  const configPath = arg("--config");
  let run;
  if (process.argv.includes("--run")) {
    if (!outdir) { console.error("--run needs --outdir <dir>"); process.exit(2); }
    run = await runDryRun(path.resolve(outdir), configPath && path.resolve(configPath));
  } else if (arg("--log")) {
    run = { log: fs.readFileSync(arg("--log"), "utf8"), exitCode: Number(arg("--exit") ?? 0) };
  } else {
    console.error("usage: check-dryrun.mjs --run --outdir <dir> | --log <file> --exit <code>"); process.exit(2);
  }
  const ctx = repoContext(configPath ? path.resolve(configPath) : undefined);
  const r = analyzeDryRun({ ...run, ...ctx, outdir: outdir && path.resolve(outdir) });
  const md = summaryMarkdown(r);
  console.log("\n" + md);
  if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify(r, null, 2) + "\n");
  if (process.argv.includes("--summary") && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
  process.exit(r.ok ? 0 : 1);
}
