// #581: a failed build cannot poison a later suite; generated trees never
// become source. All mutations happen in an archive copy, never this checkout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";
import { sourceFiles } from "./lib/source-files.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "build-isolation-"));
const checkout = path.join(tmp, "source"), scratch = path.join(tmp, "scratch");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)}`);
}
const generated = ["dist", "test-dist-build", "test-dist-pages", "test-dist-pipeline", "test-dist-build-pr"];
try {
  fs.cpSync(root, checkout, { recursive: true, filter: (file) => {
    const rel = path.relative(root, file), first = rel.split(path.sep)[0];
    return ![".git", "node_modules", "vendor", "_site", ".wrangler", "dist"].includes(first) && !/^test-dist-/.test(first);
  } });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"));
  fs.mkdirSync(scratch);
  const run = (suite) => {
    const r = spawnSync(process.execPath, ["--import", "./test/lib/net-guard.mjs", `test/${suite}.mjs`], {
      cwd: checkout, encoding: "utf8", timeout: 90000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, TMPDIR: scratch, DEFI_SUITE_ID: suite },
    });
    const output = r.stdout + r.stderr;
    return { code: r.status, passed: (r.stdout.match(/^PASS  /gm) || []).length,
      failed: (r.stdout.match(/^FAIL  /gm) || []).length, error: r.error?.message,
      detail: output.slice(-1800) };
  };
  const same = (a, b) => a.code === b.code && a.passed === b.passed && a.failed === b.failed;
  const suites = ["site-build", "pages-router", "pages-pipeline", "canvas-inventory", "claims", "baseline-comparison"];
  const clean = Object.fromEntries(suites.map((s) => [s, run(s)]));
  check("clean archive: build, router, pipeline and source scans pass", Object.values(clean).every((r) => r.code === 0 && r.passed > 0), clean);
  check("successful build suites clean their temporary directories", fs.readdirSync(scratch).filter((n) => /^(site-build-|pages-router-|pages-pipeline-|parity-)/.test(n)).length === 0, fs.readdirSync(scratch));

  const bad = path.join(checkout, "unlisted-build-isolation.html");
  fs.writeFileSync(bad, "---\nlayout: default\n---\n<p>page outside the publish manifest</p>\n");
  for (const s of ["site-build", "pages-router", "pages-pipeline"]) {
    const r = run(s);
    check(`${s}: intentional build failure is a harness error`, r.code === 2 && /publish manifest/.test(r.detail), r);
    check(`${s}: failure leaves no temporary output`, fs.readdirSync(scratch).filter((n) => /^(site-build-|pages-router-|pages-pipeline-|parity-)/.test(n)).length === 0 && generated.every((d) => !fs.existsSync(path.join(checkout, d))), fs.readdirSync(scratch));
  }
  const canvas = run("canvas-inventory");
  check("canvas scan still passes immediately after failed builds", same(canvas, clean["canvas-inventory"]), canvas);
  fs.rmSync(bad);
  for (let i = 1; i <= 2; i++) {
    const r = run("site-build");
    check(`site-build: recovery run ${i} matches the clean run`, same(r, clean["site-build"]), r);
  }

  // Deliberately hostile built copy: every old output name plus a future one.
  for (const d of [...generated, "test-dist-future"]) {
    fs.mkdirSync(path.join(checkout, d));
    fs.writeFileSync(path.join(checkout, d, "bad.html"), '<canvas></canvas><p>better than the baseline</p><a href="https://github.com/DeFiScoring/website">source</a>');
  }
  for (const s of suites) {
    const dirty = run(s);
    check(`${s}: generated trees do not change pass counts`, same(dirty, clean[s]), { clean: clean[s], dirty });
  }

  // The builder uses the same discovery as above; this also checks the output
  // itself rather than depending on a suite's pass count to expose a copy.
  const out = path.join(tmp, "built");
  const build = spawnSync(process.execPath, ["scripts/build-site.mjs"], { cwd: checkout, encoding: "utf8", env: { ...process.env, SITE_OUT: out } });
  check("builder accepts an absolute output and never copies test-dist-*", build.status === 0 && fs.existsSync(path.join(out, "index.html")) && !fs.readdirSync(out).some((f) => /^test-dist-/.test(f)), build.stderr);

  // With an actual index, untracked files are excluded while edited tracked
  // files are read from disk, as a local developer expects.
  const indexed = path.join(tmp, "indexed"); fs.mkdirSync(indexed);
  fs.writeFileSync(path.join(indexed, ".gitignore"), "dist/\n/test-dist-*\n");
  fs.writeFileSync(path.join(indexed, "tracked.html"), "<p>tracked</p>");
  execFileSync("git", ["init", "-q"], { cwd: indexed });
  execFileSync("git", ["add", "."], { cwd: indexed });
  fs.writeFileSync(path.join(indexed, "scratch.html"), "<canvas></canvas>");
  check("indexed scans exclude untracked pages", sourceFiles(indexed, [".html"]).join() === "tracked.html");
  check("archive scans honour ignore patterns and generated trees", sourceFiles(checkout, [".html"]).every((f) => !/^(dist|test-dist-)/.test(f)));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
suiteResult(passed, failed);
