// CLI entry points must execute from checkouts with URL-escaped characters.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "defi script paths "));
const copy = path.join(tmp, "space # percent %");
let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (error) { failed++; console.error(`FAIL  ${name}: ${error.message}`); }
}
try {
  fs.mkdirSync(copy);
  for (const dir of ["scripts", "docs", "_layouts", "_data"]) fs.cpSync(path.join(root, dir), path.join(copy, dir), { recursive: true });
  for (const name of ["package.json", "_config.yml"]) fs.copyFileSync(path.join(root, name), path.join(copy, name));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(copy, "node_modules"), "dir");
  fs.mkdirSync(path.join(copy, "test"));
  fs.cpSync(path.join(root, "test/lib"), path.join(copy, "test/lib"), { recursive: true });
  const cli = (script, args = []) => spawnSync(process.execPath, [path.join(copy, "scripts", script), ...args], { cwd: copy, encoding: "utf8" });
  for (const script of ["smoke.mjs", "pages-deploy-meta.mjs", "pages-smoke-matrix.mjs"]) {
    check(`${script} executes and rejects missing required arguments in an escaped path`, () => {
      const result = cli(script);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.trim().length > 0);
      assert.ok(!/ReferenceError/.test(result.stderr));
    });
  }
  check("parity CLI actually rejects missing trees in an escaped path", () => {
    const result = cli("parity.mjs", ["--old", "absent-old", "--new", "absent-new"]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout + result.stderr, /PROBLEM/);
  });
  check("suite runner preloads stdio from the decoded path", () => {
    const url = pathToFileURL(path.join(copy, "test/lib/run-summary.mjs")).href;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const {runSuite} = await import(${JSON.stringify(url)});
      const result = await runSuite(process.execPath, ['-e', "console.log('1/1 passed')"], {echo: false});
      if (result.code !== 0 || result.passed !== 1) throw Error(JSON.stringify(result));
      console.log('runner loaded');
    `], { cwd: copy, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /runner loaded/);
  });
  check("builder resolves the decoded checkout path when imported", () => {
    const url = pathToFileURL(path.join(copy, "scripts/build-site.mjs")).href;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); console.log('loaded')`], { cwd: copy, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /loaded/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
