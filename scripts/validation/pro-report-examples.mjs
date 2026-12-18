#!/usr/bin/env node
// scripts/validation/pro-report-examples.mjs
// ----------------------------------------------------------------------------
// Synthetic Pro report examples (S35, #743). Writes one PDF-ready print HTML,
// CSV and JSON per selected case under docs/validation/pro-reports-s35/examples/
// plus manifest.json with each file's sha256. test/pro-export-parity.mjs
// rebuilds every case and compares it with the manifest, so the committed
// examples are reproducible acceptance fixtures.
//
//   node scripts/validation/pro-report-examples.mjs          write
//   node scripts/validation/pro-report-examples.mjs --check  compare only (exit 1 on drift)
//
// Synthetic data only. Nothing is uploaded, signed, billed or sent.
// ----------------------------------------------------------------------------
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCase } from "./pro-report-matrix.mjs";
import { sha256Hex } from "../../assets/js/pro/canon.js";

export const OUT_DIR = fileURLToPath(new URL("../../docs/validation/pro-reports-s35/examples/", import.meta.url));

/** The cases a reader needs: one per template, plus each book state and the recipient copy. */
export const EXAMPLES = Object.freeze([
  { template: "personal_risk_review", state: "complete", audience: "owner", presentation: "usd_units", why: "Complete personal report: every section, nothing left out but the stress scenarios it does not show" },
  { template: "personal_risk_review", state: "exceptions", audience: "owner", presentation: "usd_units", why: "One unpriced and one excluded holding: labelled exceptions-only, unknown value out of totals" },
  { template: "personal_risk_review", state: "exceptions", audience: "recipient", presentation: "eur_thousands", why: "Recipient copy in EUR thousands: no quantity, no owner-only note, dated FX rate" },
  { template: "personal_risk_review", state: "historical", audience: "owner", presentation: "usd_units", why: "Dated historical report" },
  { template: "personal_risk_review", state: "withheld", audience: "owner", presentation: "usd_units", why: "Retracted evidence: withheld, no figures in any format" },
  { template: "lending_stress", state: "exceptions", audience: "owner", presentation: "usd_units", why: "Lending stress: −15% and −20% collateral; holdings left out by layout and named as such" },
  { template: "multi_asset_exposure", state: "complete", audience: "owner", presentation: "usd_units", why: "Multi-asset exposure without loans" },
  { template: "exceptions", state: "exceptions", audience: "owner", presentation: "usd_units", why: "Exceptions only: coverage exceptions and method, no figures" },
  { template: "blank", state: "complete", audience: "owner", presentation: "usd_units", why: "Blank: summary, coverage and method; every figure named as left out" },
]);

export function renderExamples() {
  const files = {}, cases = [];
  for (const e of EXAMPLES) {
    const c = buildCase(e);
    if (!c.ok) throw new Error(`example ${JSON.stringify(e)} did not build: ${JSON.stringify(c.error).slice(0, 300)}`);
    const base = `${e.template}--${e.state}--${e.audience}--${e.presentation}`;
    const entry = { ...e, revision_digest: c.model.revision_digest, output_mode: c.model.output_mode, download_names: c.names, files: {} };
    for (const [ext, text] of [["json", c.json], ["csv", c.csv], ["html", c.html]]) {
      const name = `${base}.${ext}`;
      files[name] = text;
      entry.files[ext] = { name, sha256: sha256Hex(text), bytes: Buffer.byteLength(text) };
    }
    cases.push(entry);
  }
  const manifest = { schema: "pro-report-examples/1", generator: "scripts/validation/pro-report-examples.mjs", fixture: "test/fixtures/pro-reports/ex-104.json",
    note: "Synthetic data only. Open the .html in a browser and print to PDF; it is the same document the Reports preview shows.", cases };
  files["manifest.json"] = JSON.stringify(manifest, null, 2) + "\n";
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = renderExamples();
  if (process.argv.includes("--check")) {
    const drift = Object.entries(files).filter(([n, t]) => !fs.existsSync(path.join(OUT_DIR, n)) || fs.readFileSync(path.join(OUT_DIR, n), "utf8") !== t).map(([n]) => n);
    if (drift.length) { console.error(`examples drifted: ${drift.join(", ")}`); process.exit(1); }
    console.log(`examples: ${Object.keys(files).length} files match`);
  } else {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(OUT_DIR, n), t);
    console.log(`wrote ${Object.keys(files).length} files to ${path.relative(process.cwd(), OUT_DIR)}`);
  }
}
