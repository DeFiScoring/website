#!/usr/bin/env node
// Runs the offline validation suites (test/validation-*.mjs) and exits
// non-zero if any fails. Discovers suites by filename so a new suite needs no
// edit here and no edit to the shared test/run.mjs (registration is requested
// on #200). Every suite is pure: synthetic or recorded data, no live calls.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(root, "test");
const suites = fs.readdirSync(testDir).filter((f) => /^validation-[a-z0-9-]+\.mjs$/.test(f)).sort();

let failed = 0;
for (const f of suites) {
  console.log(`\n\x1b[1m── ${f.replace(/\.mjs$/, "")}\x1b[0m`);
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", path.join(testDir, f)], { cwd: root, stdio: "inherit" });
    p.on("close", resolve);
  });
  if (code !== 0) failed++;
}
console.log(failed ? `\n\x1b[31m${failed} validation suite(s) failed\x1b[0m` : `\n\x1b[32m${suites.length} validation suite(s) passed\x1b[0m`);
process.exit(failed ? 1 : 0);
