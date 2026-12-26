// Runs every suite cited in docs/validation/ui-evidence.json once and looks for each quoted check
// as a passed line in the output (#713, #833). A quoted check can be in a suite's source and still
// never run; this tells the two apart. It proves execution, not that the check is enough.
//
//   node scripts/validation/ui-evidence-run.mjs [--only id,id] [--jobs 3] [--out result.json]
//
// Exit 1 when a suite fails or a quoted check was not seen to pass. Needs Chromium; set PLAYWRIGHT_CHROMIUM_EXECUTABLE when Playwright has no own copy. Takes about 5 minutes.
// Builds the same flag-on sites as .github/workflows/tests.yml in a temporary folder, and _site/ if it is missing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));
const entries = read("docs/validation/ui-evidence.json").entries;
const manifest = new Map(read("test/manifest.json").entries.filter((e) => e?.id).map((e) => [e.id, e]));
const only = arg("only")?.split(",");
const TIMEOUT_MS = 300_000;

// A helper has no run of its own; its checks print inside the suite that calls it.
const RUNS_IN = { "account-login-ui": "onboarding-a11y" };
const FLAG_SITES = {
  research: { flags: "research_entry: true\n", env: { "navigation-a11y": "SITE_DIR", "onboarding-a11y": "SITE_DIR", "access-state-a11y": "SITE_DIR" } },
  pro: { flags: "pro_shell: true\npro_reports: true\n", env: { "pro-shell": "PRO_SHELL_SITE" } },
  lab: { flags: "pro_shell: true\npro_reports: true\nportfolios_page: true\nstress_lab: true\n", env: { "stress-lab-browser": "SITE_DIR" } },
  assistant: { flags: "research_assistant: true\n", env: { "research-assistant-browser": "SITE_DIR" } },
};

const node = (args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
  let text = "";
  p.stdout.on("data", (d) => { text += d; });
  p.stderr.on("data", (d) => { text += d; });
  const timer = setTimeout(() => p.kill("SIGKILL"), TIMEOUT_MS);
  p.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, text }); });
});

const cited = [...new Set(entries.flatMap((e) => e.suites.map((s) => RUNS_IN[s.id] ?? s.id)))].filter((id) => !only || only.includes(id));
const absent = cited.filter((id) => !manifest.has(id));      // in a pull request that is still open
const ids = cited.filter((id) => manifest.has(id));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-evidence-"));
const env = {}, results = new Map();
let bad = 0;
try {
  if (!fs.existsSync(path.join(root, "_site"))) await node(["scripts/build-site.mjs", "--target", "worker"], { SITE_OUT: "_site" });
  for (const [name, { flags, env: users }] of Object.entries(FLAG_SITES)) {
    if (!Object.keys(users).some((id) => ids.includes(id))) continue;
    const cfg = path.join(tmp, `${name}.yml`), out = path.join(tmp, name);
    fs.writeFileSync(cfg, flags);
    const b = await node(["scripts/build-site.mjs", "--target", "worker"], { SITE_OUT: out, SITE_CONFIG: `_config.yml,${cfg}` });
    if (b.code) throw new Error(`the ${name} build failed: ${b.text.slice(-400)}`);
    for (const [id, key] of Object.entries(users)) env[id] = { [key]: out };
  }
  const queue = [...ids];
  await Promise.all(Array.from({ length: Number(arg("jobs", 3)) }, async () => {
    while (queue.length) {
      const id = queue.shift(), m = manifest.get(id);
      const guard = m.lane === "runner" ? ["--import", "./test/lib/net-guard.mjs"] : [];
      results.set(id, await node(["--no-warnings", ...guard, m.file], env[id]));
      console.log(`${results.get(id).code === 0 ? "ok    " : "FAILED"}  ${id}`);
      if (results.get(id).code !== 0) console.log(results.get(id).text.trimEnd().split("\n").slice(-12).map((l) => `        ${l.slice(0, 300)}`).join("\n"));
    }
  }));
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

const escape = (s) => s.replace(/[.*+?^()|[\]\\{}$]/g, "\\$&");
const checks = [];
for (const e of entries) for (const s of e.suites) {
  const id = RUNS_IN[s.id] ?? s.id, r = results.get(id);
  if (!r) { if (absent.includes(id)) checks.push({ id: e.id, suite: s.id, check: s.checks, result: "suite_not_here" }); continue; }
  // The quote is source text, so a ${value} in it matches whatever was printed there.
  const quote = new RegExp(s.checks.replace(/\\(["'`])/g, "$1").split(/\$\{[^}]*\}/).map(escape).join(".*?"));
  const lines = r.text.split("\n").filter((l) => quote.test(l));
  const failed = lines.some((l) => /^\s*(FAIL|✗|✘|not ok)/.test(l)), passed = lines.some((l) => /^\s*(PASS|✓|✔|ok\b)/.test(l));
  checks.push({ id: e.id, suite: s.id, check: s.checks, result: failed ? "failed" : passed ? "passed" : "not_seen" });
}
const count = (v) => checks.filter((c) => c.result === v).length;
const summary = { suites: ids.length, suites_failed: ids.filter((id) => results.get(id).code !== 0), suites_not_here: absent, checks: checks.length,
  passed: count("passed"), failed: count("failed"), not_seen: count("not_seen"), suite_not_here: count("suite_not_here") };
for (const c of checks) if (["failed", "not_seen"].includes(c.result)) { bad++; console.log(`${c.result}  ${c.id}  ${c.suite}: ${c.check}`); }
if (arg("out")) fs.writeFileSync(arg("out"), JSON.stringify({ summary, checks }, null, 2) + "\n");
console.log(JSON.stringify(summary));
process.exit(bad || summary.suites_failed.length ? 1 : 0);
