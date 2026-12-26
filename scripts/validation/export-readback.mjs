// Writes real export files, prints each report page to PDF in Chromium, then has scripts/oracle/export_readback.py read
// JSON, CSV, HTML and PDF back with tools that share no code with this project, and compares the figures (#778, #779).
// Synthetic reports only.
//
// node scripts/validation/export-readback.mjs          (needs Chromium and pdftotext; CHROMIUM may name the browser)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { allCases, loadFixture, wideFixture } from "./pro-report-matrix.mjs";
import { toCSV, toJSON, toPrintHTML } from "../../assets/js/pro/export.js";
import { FORMATS, renderReport } from "../../worker/lib/report-render.js";
import { buildReportRecord } from "../../worker/lib/report-record.js";

const { chromium } = createRequire(import.meta.url)("playwright");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "export-readback-"));
const write = (name, body) => fs.writeFileSync(path.join(dir, name), body);

const names = [...allCases(), ...allCases(wideFixture(loadFixture()))].filter((c) => c.ok).map((c, i) => {
  const n = `p${String(i).padStart(3, "0")}`;
  write(`${n}.json`, toJSON(c.model)); write(`${n}.csv`, toCSV(c.model)); write(`${n}.html`, toPrintHTML(c.model));
  return n;
});

const { record } = buildReportRecord({
  type: "portfolio_exposure", subject: { type: "portfolio", id: "prt_fixture" },
  inputs: { snapshot_ids: ["snap_a"], model_versions: ["exposure-1"], registry_version: "reg-1" }, created_at: "2026-12-01T10:00:00.000Z",
  snapshot: {
    schema_version: "exposure-report/1", generated_at: "2026-12-01T10:00:00.000Z", subject: { kind: "portfolio", id: "prt_fixture" },
    model_version: "exposure-1", status: "partial", notes: "line one\nline two, with a comma and a (parenthesis)",
    exact: "0.1234567890123456789", negative: "-400.00", zero: "0", nothing: null, unread: { status: "unavailable", value_usd: null },
    holdings: [{ asset: "SYN-A", value_usd: "1000", ok: true }, { asset: "SYN-B", value_usd: null, reason: "unpriced", ok: false }],
  },
});
for (const f of FORMATS) {
  const out = renderReport(record, f);
  if (!out.ok) throw new Error(`stored record ${f}: ${out.error}`);
  write(`r00.${f}`, out.body);
}
write("record.json", JSON.stringify(record));

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  await Promise.all([0, 1, 2, 3].map(async (k) => {
    const page = await browser.newPage();
    for (let i = k; i < names.length; i += 4) {
      await page.goto(`file://${dir}/${names[i]}.html`);
      await page.pdf({ path: path.join(dir, `${names[i]}.pdf`), preferCSSPageSize: true });
    }
  }));
} finally { await browser.close(); }

const run = spawnSync("python3", ["-I", fileURLToPath(new URL("../oracle/export_readback.py", import.meta.url)), dir], { stdio: "inherit" });
if (process.argv.includes("--keep")) console.log(`files kept in ${dir}`); else fs.rmSync(dir, { recursive: true, force: true });
process.exit(run.status ?? 1);
