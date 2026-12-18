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
import { execFileSync } from "node:child_process";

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

// Inline <script> in tracked, published HTML (#538 item 39): a fetch() there is invisible to the assets/js scan.
const html = {};
const tracked = execFileSync("git", ["ls-files", "*.html"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean)
  .filter((f) => !/^(prototype|_site|dist|node_modules)\//.test(f));
for (const f of tracked.sort()) {
  const scripts = [...fs.readFileSync(path.join(root, f), "utf8").matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  const n = (scripts.match(/\bfetch\(/g) || []).length;
  if (n) html[f] = n;
}

const grew = [], shrank = [];
const compare = (cur, was) => {
  for (const [f, n] of Object.entries(cur)) {
    const b = was[f] || 0;
    if (n > b) grew.push(`${f}: ${b} → ${n}`);
    if (n < b) shrank.push(`${f}: ${b} → ${n}`);
  }
  for (const f of Object.keys(was)) if (!(f in cur)) shrank.push(`${f}: ${was[f]} → 0`);
};
compare(now, base.files);
compare(html, base.html || {});

if (process.argv.includes("--update")) {
  if (grew.length) { console.error("refusing to raise the baseline:\n  " + grew.join("\n  ")); process.exit(1); }
  base.files = now;
  base.html = html;
  // Reasons follow their entries: a file that left the baseline drops its reason.
  base.reasons = Object.fromEntries(Object.entries(base.reasons || {}).filter(([f]) => f in now));
  base.html_reasons = Object.fromEntries(Object.entries(base.html_reasons || {}).filter(([f]) => f in html));
  fs.writeFileSync(FILE, JSON.stringify(base, null, 2) + "\n");
  console.log("baseline lowered:", shrank.length ? shrank.join(", ") : "no change");
  process.exit(0);
}

const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
let failed = 0, ran = 0;
const check = (name, ok, detail) => { ran++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "\n  " + detail.join("\n  "))); if (!ok) failed++; };
check("no new or increased direct fetch() call sites", grew.length === 0, grew);
check("baseline is current (lower it with --update after a migration)", shrank.length === 0, shrank);
const cats = Object.keys(base.categories || {});
const unexplained = [...Object.keys(now).filter((f) => !cats.includes((base.reasons || {})[f])),
  ...Object.keys(html).filter((f) => !cats.includes((base.html_reasons || {})[f]))];
check("every remaining direct fetch() file names a documented reason category (credentialed, mutating, legacy_unversioned, external_or_static, migrate)",
  unexplained.length === 0 && cats.length > 0 && cats.every((c) => (base.categories[c] || "").length > 20), unexplained);
const misfiled = Object.keys(now).filter((f) => (base.reasons || {})[f] !== "migrate" && /\/api\/v1\//.test(fs.readFileSync(path.join(DIR, f), "utf8"))
  && !/credentials:\s*["']include|method:/.test(fs.readFileSync(path.join(DIR, f), "utf8")));
check("a signed-out GET of /api/v1 is never filed under another reason (it must be 'migrate')", misfiled.length === 0, misfiled);
console.log(`\ndirect fetch() sites: ${total(now)} in ${Object.keys(now).length} files (baseline ${total(base.files)}); inline HTML: ${total(html)} in ${Object.keys(html).length} pages; to migrate: ${Object.keys(now).filter((f) => base.reasons[f] === "migrate").join(", ")}`);
// The total line test/run.mjs's result contract (#661) reads.
console.log(`${ran - failed}/${ran} passed`);
if (failed) process.exit(1);
