// Shared browser environment, offline (#579).
//
//   node test/browser-env.mjs
//
// Covers, without a network or a browser download:
//   1. scripts/browser-install.sh retries the installation only: a first
//      attempt that fails recovers with one warning; three failures end red;
//      an unknown engine is a usage error. A browser check that fails after a
//      recovered install still fails.
//   2. scripts/browser-revision.mjs reads the lockfile's expected builds and
//      compares versions exactly on the components the lockfile states.
//   3. test/browser-harness.cjs captures the first failure of a suite (check,
//      URL, screenshot when a page is open) and changes no result.
//   4. test/acceptance/lib/browser-verdict.cjs: a successful preview never
//      stands in for the browser job.
//   5. workflowProblems(): the workflow rules S03 applies (pinned image, one
//      shared install, the revision check, no retried or soft-failed browser
//      check). Checked on synthetic workflows; on the real ones it reports
//      what is still to apply and fails only once the shared install is used.
// If a real Chromium is available, (3) is also run with a real page.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expectedBrowsers, sameVersion } from "../scripts/browser-revision.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browser-env-"));

// ── 1. installation retries ────────────────────────────────────────────────
// A fake installer that fails its first N calls, counting in a file.
const fake = path.join(tmp, "fake-install.sh");
fs.writeFileSync(fake, `#!/usr/bin/env bash\nn=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$COUNT"\necho "fake install $* (call $n)"\n[ "$n" -gt "$FAILS" ]\n`);
fs.chmodSync(fake, 0o755);
function install(fails, args = []) {
  const count = path.join(tmp, `count-${fails}-${args.join("-") || "default"}`);
  fs.rmSync(count, { force: true });
  const r = spawnSync("bash", [path.join(root, "scripts/browser-install.sh"), ...args], {
    encoding: "utf8", env: { ...process.env, BROWSER_INSTALL_CMD: fake, BROWSER_INSTALL_BACKOFF: "0", COUNT: count, FAILS: String(fails) },
  });
  const out = r.stdout + r.stderr;
  return { code: r.status, warnings: (out.match(/::warning::/g) || []).length, errors: (out.match(/::error::/g) || []).length, out, calls: Number(fs.readFileSync(count, "utf8").trim() || 0) };
}
{
  const ok0 = install(0);
  check("install: first attempt succeeds → exit 0, no warning, one call, chromium by default",
    ok0.code === 0 && ok0.warnings === 0 && ok0.calls === 1 && /fake install chromium/.test(ok0.out), ok0);
  const ok1 = install(1);
  check("install: a failed first attempt recovers → exit 0 with exactly one warning", ok1.code === 0 && ok1.warnings === 1 && ok1.calls === 2, ok1);
  const ok2 = install(2);
  check("install: two failures then success → exit 0, two warnings", ok2.code === 0 && ok2.warnings === 2 && ok2.calls === 3, ok2);
  const bad = install(3);
  check("install: three failures → exit 1, three warnings, an error naming the engines, no fourth attempt",
    bad.code === 1 && bad.warnings === 3 && bad.errors === 1 && bad.calls === 3 && /chromium/.test(bad.out), bad);
  const multi = install(0, ["chromium", "firefox", "webkit"]);
  check("install: several engines are installed in one call", multi.code === 0 && /fake install chromium firefox webkit/.test(multi.out), multi.out);
  const r = spawnSync("bash", [path.join(root, "scripts/browser-install.sh"), "chromium", "lynx"], { encoding: "utf8", env: { ...process.env, BROWSER_INSTALL_CMD: "false" } });
  check("install: an unknown engine is a usage error (exit 2) before any attempt", r.status === 2 && /unknown engine "lynx"/.test(r.stdout), r.stdout);
  // A recovered install does not soften a failing check: the check runs once,
  // outside the retry, and its exit code is the step's.
  const suite = path.join(tmp, "failing-check.cjs");
  fs.writeFileSync(suite, `const H = require(${JSON.stringify(path.join(root, "test/browser-harness.cjs"))});\nconst T = H.counter();\nT.check("a real assertion", false, "wrong");\nprocess.exit(T.failed ? 1 : 0);\n`);
  const after = install(1);
  const ran = spawnSync(process.execPath, [suite], { encoding: "utf8", env: { ...process.env, BROWSER_FAILURE_DIR: path.join(tmp, "fail-a") } });
  check("install recovered with a warning, the browser check after it still fails (exit 1)", after.code === 0 && after.warnings === 1 && ran.status === 1, { after: after.code, check: ran.status });
}

// ── 2. lockfile revision ───────────────────────────────────────────────────
{
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const pinned = lock.packages["node_modules/playwright"].version;
  const e = expectedBrowsers(root);
  check("revision: the expected list comes from the installed lockfile Playwright", e.playwright === pinned, { pinned, installed: e.playwright });
  check("revision: chromium, firefox and webkit each have a revision and a version",
    ["chromium", "firefox", "webkit"].every((n) => e[n] && e[n].revision && e[n].browserVersion), e);
  check("revision: the same version matches", sameVersion("159.0.8154.6", "159.0.8154.6"));
  check("revision: an older build does not match", !sameVersion("159.0.8154.6", "158.0.8127.88"));
  check("revision: a different patch does not match", !sameVersion("159.0.8154.6", "159.0.8154.7"));
  check("revision: firefox '159.0' matches '159.0' and not '158.0'", sameVersion("159.0", "159.0") && !sameVersion("159.0", "158.0"));
  check("revision: nothing installed does not match", !sameVersion("159.0.8154.6", null) && !sameVersion(undefined, "159"));
}

// ── 3. first-failure capture ───────────────────────────────────────────────
{
  const dir = path.join(tmp, "cap");
  const suite = path.join(tmp, "capture-suite.cjs");
  fs.writeFileSync(suite, `const H = require(${JSON.stringify(path.join(root, "test/browser-harness.cjs"))});\nconst T = H.counter();\nT.check("first passes", true);\nT.check("second fails", false, { got: 1 });\nT.check("third fails too", false, "later");\nconsole.log("counts", T.passed, T.failed);\nprocess.exit(T.failed ? 1 : 0);\n`);
  const r = spawnSync(process.execPath, [suite], { encoding: "utf8", env: { ...process.env, BROWSER_FAILURE_DIR: dir } });
  const f = path.join(dir, "capture-suite", "first-failure.json");
  const rec = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  check("capture: the first failing check is written, with its detail", rec && rec.check === "second fails" && rec.detail && rec.detail.got === 1, rec);
  check("capture: a later failure does not overwrite it", rec && rec.check !== "third fails too");
  check("capture: results are unchanged (1 passed, 2 failed, exit 1)", /counts 1 2/.test(r.stdout) && r.status === 1, r.stdout);
  const passing = path.join(tmp, "passing-suite.cjs");
  fs.writeFileSync(passing, `const H = require(${JSON.stringify(path.join(root, "test/browser-harness.cjs"))});\nconst T = H.counter();\nT.check("ok", true);\n`);
  spawnSync(process.execPath, [passing], { encoding: "utf8", env: { ...process.env, BROWSER_FAILURE_DIR: dir } });
  check("capture: a passing suite writes nothing", !fs.existsSync(path.join(dir, "passing-suite")));
}

// ── 4. a preview is not browser evidence ───────────────────────────────────
{
  const { browserVerdict, BROWSER_JOB } = require("./acceptance/lib/browser-verdict.cjs");
  const run = (name, status, conclusion, started_at = "2026-12-14T10:00:00Z", id = 1) => ({ name, status, conclusion, started_at, id });
  const preview = [run("Verify preview", "completed", "success"), run("Workers Builds: defiscoring", "completed", "success"), run("Preview upload (credentialed)", "completed", "success")];
  const v1 = browserVerdict(preview);
  check("verdict: successful previews and no browser job → pending, and the previews are listed as not counted",
    v1.verdict === "pending" && v1.ignored.length === 3, v1);
  check("verdict: browser job skipped + preview success → failed", browserVerdict([...preview, run(BROWSER_JOB, "completed", "skipped")]).verdict === "failed");
  check("verdict: browser job cancelled → failed", browserVerdict([...preview, run(BROWSER_JOB, "completed", "cancelled")]).verdict === "failed");
  check("verdict: browser job failed → failed", browserVerdict([...preview, run(BROWSER_JOB, "completed", "failure")]).verdict === "failed");
  check("verdict: browser job running → pending", browserVerdict([...preview, run(BROWSER_JOB, "in_progress", null)]).verdict === "pending");
  check("verdict: browser job success → passed", browserVerdict([run(BROWSER_JOB, "completed", "success")]).verdict === "passed");
  check("verdict: the newest attempt decides (failed, then a re-run that passed)",
    browserVerdict([run(BROWSER_JOB, "completed", "failure", "2026-12-14T10:00:00Z", 1), run(BROWSER_JOB, "completed", "success", "2026-12-14T11:00:00Z", 2)]).verdict === "passed");
}

// ── 5. workflow rules (for S03) ────────────────────────────────────────────
// Returns the problems with a pair of workflow files, as text.
export function workflowProblems(tests, deploy) {
  const p = [];
  const browserJobs = (yml) => yml.split(/\n(?=  [\w-]+:\s*\n)/).filter((j) => /playwright|browser-install\.sh|chromium\.launch|node test\/[\w-]+-a11y\.cjs/.test(j));
  const label = (j) => (j.match(/runs-on:\s*(\S+)/) || [])[1];
  const labels = [...browserJobs(tests), ...browserJobs(deploy)].map(label);
  if (labels.some((l) => !l || /-latest$/.test(l))) p.push(`a browser job uses a floating runner label (${labels.join(", ")})`);
  if (new Set(labels).size > 1) p.push(`browser jobs name different images (${[...new Set(labels)].join(", ")})`);
  for (const [n, yml] of [["tests.yml", tests], ["deploy.yml", deploy]]) {
    if (/npx playwright install/.test(yml)) p.push(`${n}: installs browsers inline instead of scripts/browser-install.sh`);
    if (browserJobs(yml).length && !/scripts\/browser-revision\.mjs/.test(yml)) p.push(`${n}: no lockfile revision check (scripts/browser-revision.mjs)`);
    const steps = yml.split(/\n(?=\s+- name:)/);
    for (const s of steps) {
      if (/node test\/[\w-]+\.c?js/.test(s) && /continue-on-error:\s*true/.test(s)) p.push(`${n}: a browser check is continue-on-error`);
      if (/node test\/[\w-]+\.c?js/.test(s) && /for i in|until |retry/.test(s)) p.push(`${n}: a browser check runs inside a retry`);
    }
    if (browserJobs(yml).length && !/BROWSER_FAILURE_DIR/.test(yml)) p.push(`${n}: first-failure captures are not uploaded (BROWSER_FAILURE_DIR)`);
  }
  return p;
}
{
  const job = (label, body) => `jobs:\n  site:\n    runs-on: ${label}\n    env:\n      BROWSER_FAILURE_DIR: \${{ runner.temp }}/browser-failures\n    steps:\n${body}\n`;
  const good = `      - name: Install browsers\n        run: scripts/browser-install.sh chromium\n      - name: Browser revision\n        run: node scripts/browser-revision.mjs chromium\n      - name: Onboarding\n        run: node test/onboarding-a11y.cjs\n`;
  check("workflow rules: pinned, shared install, revision check, captures → no problem", workflowProblems(job("ubuntu-24.04", good), job("ubuntu-24.04", good)).length === 0,
    workflowProblems(job("ubuntu-24.04", good), job("ubuntu-24.04", good)));
  check("workflow rules: ubuntu-latest is a floating label", workflowProblems(job("ubuntu-latest", good), job("ubuntu-24.04", good)).some((x) => /floating/.test(x)));
  check("workflow rules: two different images fail", workflowProblems(job("ubuntu-22.04", good), job("ubuntu-24.04", good)).some((x) => /different images/.test(x)));
  check("workflow rules: an inline install fails", workflowProblems(job("ubuntu-24.04", good + `      - name: x\n        run: npx playwright install chromium\n`), job("ubuntu-24.04", good)).some((x) => /inline/.test(x)));
  check("workflow rules: a soft-failed browser check fails",
    workflowProblems(job("ubuntu-24.04", good + `      - name: y\n        continue-on-error: true\n        run: node test/states-a11y.cjs\n`), job("ubuntu-24.04", good)).some((x) => /continue-on-error/.test(x)));
  check("workflow rules: a retried browser check fails",
    workflowProblems(job("ubuntu-24.04", good + `      - name: z\n        run: for i in 1 2 3; do node test/states-a11y.cjs && break; done\n`), job("ubuntu-24.04", good)).some((x) => /retry/.test(x)));
  check("workflow rules: no revision check fails", workflowProblems(job("ubuntu-24.04", good.replace(/.*browser-revision.*\n/, "")), job("ubuntu-24.04", good)).some((x) => /revision/.test(x)));

  const tests = fs.readFileSync(path.join(root, ".github/workflows/tests.yml"), "utf8");
  const deploy = fs.readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
  const real = workflowProblems(tests, deploy);
  // Enforced once S03 moves the jobs onto the shared install; until then the
  // remaining items are printed, not failed (#579, patch on #200).
  if (/scripts\/browser-install\.sh/.test(tests) || /scripts\/browser-install\.sh/.test(deploy)) check("workflow rules: tests.yml and deploy.yml follow them (#579)", real.length === 0, real);
  else for (const x of real) console.log(`NOTE  #579 to apply (S03): ${x}`);
}

// Optional: a real page, when a browser is available.
{
  let chromium = null;
  try { ({ chromium } = require("playwright")); } catch {}
  const H = require("./browser-harness.cjs");
  let browser = null;
  try { browser = chromium ? await chromium.launch(H.chromiumLaunchOptions()) : null; } catch { browser = null; }
  if (!browser) console.log("SKIP  capture with a real page: no browser here (the offline checks above still ran)");
  else {
    const dir = path.join(tmp, "real");
    const suite = path.join(tmp, "real-suite.cjs");
    fs.writeFileSync(suite, `const H = require(${JSON.stringify(path.join(root, "test/browser-harness.cjs"))});\nconst { chromium } = require("playwright");\n(async () => {\n  const server = await H.serve(); const base = "http://127.0.0.1:" + server.address().port;\n  const b = await chromium.launch(H.chromiumLaunchOptions());\n  const { ctx, page } = await H.newPage(b, base, {});\n  await page.goto(base + "/");\n  const T = H.counter();\n  T.check("a heading says nonsense", false, "real page");\n  await new Promise((r) => setTimeout(r, 1500));\n  await ctx.close(); await b.close(); server.close();\n  process.exit(T.failed ? 1 : 0);\n})();\n`);
    await browser.close();
    const haveSite = fs.existsSync(path.join(H.SITE, "index.html"));
    if (!haveSite) console.log("SKIP  capture with a real page: no built site");
    else {
      const r = spawnSync(process.execPath, [suite], { encoding: "utf8", cwd: root, env: { ...process.env, BROWSER_FAILURE_DIR: dir } });
      const base = path.join(dir, "real-suite");
      const rec = fs.existsSync(path.join(base, "first-failure.json")) ? JSON.parse(fs.readFileSync(path.join(base, "first-failure.json"), "utf8")) : {};
      check("capture (real page): exit 1, the URL of the open page and a screenshot are kept",
        r.status === 1 && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(rec.url || "") && fs.existsSync(path.join(base, "first-failure.png")), { status: r.status, rec, out: r.stdout.slice(-300) });
    }
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
