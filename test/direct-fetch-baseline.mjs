/* Shrinking direct-fetch baseline (#538).
 *
 * Screens should reach /api/v1 through assets/js/api-client.js. Existing
 * direct fetch() call sites are recorded per file in
 * test/fixtures/direct-fetch-baseline.json. This check fails when:
 *   - a file not in the baseline gains a fetch() call (new direct fetch);
 *   - a file has more fetch() calls than its baseline count;
 *   - a file has FEWER calls than recorded (the baseline must shrink with the
 *     migration, so it never hides a later regression): run --update.
 * Authentication and account scripts stay on their owners' fetch logic until
 * those owners adopt the client; this only stops the count growing.
 *
 *   node test/direct-fetch-baseline.mjs            # check
 *   node test/direct-fetch-baseline.mjs --update   # lower counts after a migration (never raises)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(root, "test/fixtures/direct-fetch-baseline.json");
const DIR = path.join(root, "assets/js");
const base = JSON.parse(fs.readFileSync(FILE, "utf8"));

const now = {};
for (const f of fs.readdirSync(DIR).filter((f) => f.endsWith(".js")).sort()) {
  if (f === "api-client.js") continue;
  const n = (fs.readFileSync(path.join(DIR, f), "utf8").match(/\bfetch\(/g) || []).length;
  if (n) now[f] = n;
}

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

const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
let failed = 0, ran = 0;
const check = (name, ok, detail) => { ran++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "\n  " + detail.join("\n  "))); if (!ok) failed++; };
check("no new or increased direct fetch() call sites", grew.length === 0, grew);
check("baseline is current (lower it with --update after a migration)", shrank.length === 0, shrank);
console.log(`\ndirect fetch() sites: ${total(now)} in ${Object.keys(now).length} files (baseline ${total(base.files)})`);
// The total line test/run.mjs's result contract (#661) reads.
console.log(`${ran - failed}/${ran} passed`);
if (failed) process.exit(1);
