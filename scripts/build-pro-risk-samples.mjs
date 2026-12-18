#!/usr/bin/env node
// Write the synthetic R15/R16 sample reports and export fixtures (#783, #784).
//
//   node scripts/build-pro-risk-samples.mjs          write test/fixtures/pro-reports/risk-sections/
//   node scripts/build-pro-risk-samples.mjs --check  exit 1 if any written file differs (used by the test)
//
// Each specimen gets:
//   <name>.section.json   the frozen pro-report-section/1 block(s), as the worker library froze them
//   <name>.json           the shared report-export/1 JSON
//   <name>.csv            the shared typed CSV (BOM, CRLF, sealed)
//   <name>.html           the self-contained print document (print it to make the PDF)
// Simulated data only. Nothing is fetched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { specimens, renderReport, T, P } from "../test/lib/pro-risk-samples.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OUT_DIR = path.join(root, "test/fixtures/pro-reports/risk-sections");

export function buildAll() {
  const files = {};
  for (const [name, sections] of Object.entries(specimens())) {
    const atts = sections.map((s) => (s.kind === "treasury_schedule" ? T(s) : P(s)));
    const R = renderReport(atts, { title: name.startsWith("treasury") ? "Treasury cash coverage review" : name.startsWith("performance") ? "Performance attribution review" : "Treasury and performance review" });
    if (!R.r.ok) throw new Error(`${name}: revision refused: ${R.r.error}`);
    files[`${name}.section.json`] = JSON.stringify(sections.length === 1 ? sections[0] : sections, null, 2) + "\n";
    files[`${name}.json`] = R.json;
    files[`${name}.csv`] = R.csv;
    files[`${name}.html`] = R.html;
  }
  return files;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const check = process.argv.includes("--check");
  const files = buildAll();
  let diff = 0;
  if (!check) fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const p = path.join(OUT_DIR, name);
    if (check) {
      const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
      if (cur !== text) { diff++; console.log(`differs: ${path.relative(root, p)}`); }
    } else fs.writeFileSync(p, text);
  }
  if (check) {
    const extra = fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR, { withFileTypes: true }).filter((e) => e.isFile() && !(e.name in files) && e.name !== "README.md").map((e) => e.name) : [];
    for (const f of extra) { diff++; console.log(`not generated: ${f}`); }
    console.log(diff ? `${diff} fixture file(s) out of date; run node scripts/build-pro-risk-samples.mjs` : `${Object.keys(files).length} fixture files up to date`);
    process.exit(diff ? 1 : 0);
  }
  console.log(`wrote ${Object.keys(files).length} files to ${path.relative(root, OUT_DIR)}`);
}
