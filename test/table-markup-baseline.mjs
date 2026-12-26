/* Shrinking table-markup baseline (#535).
 *
 * Screens should build tables through assets/js/data-table.js (DefiTable).
 * Chart data equivalents stay in assets/js/chart-table.js (#137). Every other
 * script that still assembles "<table" markup itself is recorded with its
 * count in test/fixtures/table-markup-baseline.json. This check fails when:
 *   - a script not in the baseline starts assembling table markup;
 *   - a script has more "<table" occurrences than recorded;
 *   - a script has FEWER than recorded (a screen moved to the module): lower
 *     the baseline with --update so a later regression cannot hide.
 * Scripts in subfolders (assets/js/pro/) are scanned too.
 * Each screen owner migrates their own screen (rollback is per screen).
 *
 *   node test/table-markup-baseline.mjs            # check
 *   node test/table-markup-baseline.mjs --update   # lower counts (never raises)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(root, "test/fixtures/table-markup-baseline.json");
const DIR = path.join(root, "assets/js");
const SHARED = new Set(["data-table.js", "chart-table.js"]);
const base = JSON.parse(fs.readFileSync(FILE, "utf8"));

// Every script below the folder, by its path there: "pro/export.js", not only the top level.
function count(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => f.endsWith(".js")).sort()) {
    if (SHARED.has(f)) continue;
    const n = (fs.readFileSync(path.join(dir, f), "utf8").match(/<table\b/g) || []).length;
    if (n) out[f] = n;
  }
  return out;
}
const now = count(DIR);

const grew = [], shrank = [];
for (const [f, n] of Object.entries(now)) {
  const b = base.files[f] || 0;
  if (n > b) grew.push(`${f}: ${b} → ${n}`);
  if (n < b) shrank.push(`${f}: ${b} → ${n}`);
}
for (const f of Object.keys(base.files)) if (!(f in now)) shrank.push(`${f}: ${base.files[f]} → 0`);

if (process.argv.includes("--update")) {
  if (grew.length) { console.error("refusing to raise the baseline:\n  " + grew.join("\n  ")); process.exit(1); }
  base.files = now;
  fs.writeFileSync(FILE, JSON.stringify(base, null, 2) + "\n");
  console.log("baseline lowered:", shrank.length ? shrank.join(", ") : "no change");
  process.exit(0);
}

// The scan itself, on a made-up tree: a nested script counts, the shared module does not, its namesake in a subfolder does.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "table-markup-"));
fs.mkdirSync(path.join(tmp, "a/b"), { recursive: true });
for (const f of ["data-table.js", "a/b/screen.js", "a/data-table.js"]) fs.writeFileSync(path.join(tmp, f), "x = '<table class=t>';\n");
fs.writeFileSync(path.join(tmp, "a/none.js"), "x = '<tablet>';\n");
const seen = count(tmp);
fs.rmSync(tmp, { recursive: true });

const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
let failed = 0, ran = 0;
const check = (name, ok, detail) => { ran++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "\n  " + detail.join("\n  "))); if (!ok) failed++; };
check("no new or increased table markup outside the shared table module", grew.length === 0, grew);
check("baseline is current (lower it with --update after a screen migrates)", shrank.length === 0, shrank);
check("scripts in subfolders are scanned, only the shared modules are left out", JSON.stringify(seen) === '{"a/b/screen.js":1,"a/data-table.js":1}', [JSON.stringify(seen)]);
console.log(`\ntable markup outside DefiTable: ${total(now)} in ${Object.keys(now).length} scripts (baseline ${total(base.files)})`);
// The total line test/run.mjs's result contract (#661) reads.
console.log(`${ran - failed}/${ran} passed`);
if (failed) process.exit(1);
