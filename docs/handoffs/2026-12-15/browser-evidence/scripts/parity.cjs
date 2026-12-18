// Cross-surface parity on the frozen research fixture (ds-demo-2026-12-01):
// rankings JSON (source) vs index row, detail page, rating permalink, JSON export, CSV export.
// usage: SITE_DIR=<site> node parity.cjs <outDir>
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require("/home/user/website/test/browser-harness.cjs");
const OUT = path.resolve(process.argv[2]); fs.mkdirSync(OUT, { recursive: true });
const SNAP = "2026-12-01";
const src = JSON.parse(fs.readFileSync(path.join(H.SITE, `assets/fixtures/research/rankings-fungible-${SNAP}.json`), "utf8"));
const results = [];
const rec = (id, surface, field, expected, actual) => {
  const ok = String(expected) === String(actual);
  results.push({ id, surface, field, expected, actual, ok });
  if (!ok) console.log(`MISMATCH ${id} ${surface}.${field}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
};
function parseCsv(t) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; } else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; } else if (c !== "\r") f += c; }
  if (f || row.length) { row.push(f); rows.push(row); }
  const [h, ...rest] = rows; return rest.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]])));
}
(async () => {
  const server = await H.serve(); const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900 });
  const pageErrors = []; page.on("pageerror", (e) => pageErrors.push(String(e)));
  // index: every row's displayed severity
  await page.goto(`${base}/research/?as_of=${SNAP}&page=1`); await page.waitForLoadState("networkidle");
  const indexText = {};
  for (let p = 1; p <= 3; p++) {
    await page.goto(`${base}/research/?as_of=${SNAP}&page=${p}`); await page.waitForLoadState("networkidle");
    const rows = await page.evaluate(() => [...document.querySelectorAll("main table tbody tr")].map((tr) => ({ href: tr.querySelector("a[href*='/research/asset/']")?.getAttribute("href") || "", text: tr.innerText })));
    for (const r of rows) { const m = r.href.match(/id=(ast_[a-z0-9]+)/); if (m) indexText[m[1]] = r.text; }
  }
  for (const row of src.rows) {
    const id = row.asset_id, rt = row.rating;
    const shown = rt.value != null;
    // index
    const it = indexText[id];
    rec(id, "index", "row present", true, !!it);
    if (it && shown) rec(id, "index", "severity shown", true, new RegExp(`\\b${rt.value}\\b`).test(it));
    if (it && rt.status === "withheld") rec(id, "index", "no number for withheld", true, !/\b\d{1,3}\s*\/\s*100\b/.test(it));
    // detail
    await page.goto(`${base}/research/asset/?id=${id}&as_of=${SNAP}`); await page.waitForLoadState("networkidle");
    const main = await page.locator("main").innerText();
    if (shown) rec(id, "detail", "value /100", true, new RegExp(`\\b${rt.value}\\s*/\\s*100`).test(main));
    if (rt.status === "withheld") rec(id, "detail", "Not scored", true, /Not scored/i.test(main));
    if (row.rank != null) rec(id, "detail", "rank", true, new RegExp(`#?${row.rank}\\b`).test(main));
    // exports
    for (const kind of ["JSON", "CSV"]) {
      const btn = page.getByRole("button", { name: new RegExp(`Download ${kind}`) }).or(page.getByRole("link", { name: new RegExp(`Download ${kind}`) })).first();
      if (!(await btn.count())) { rec(id, kind.toLowerCase(), "control present", true, false); continue; }
      const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }).catch(() => null), btn.click()]);
      if (!dl) { rec(id, kind.toLowerCase(), "download", true, false); continue; }
      const f = path.join(OUT, dl.suggestedFilename()); await dl.saveAs(f);
      const body = fs.readFileSync(f, "utf8");
      if (kind === "JSON") {
        const j = JSON.parse(body);
        rec(id, "json", "snapshot_id", rt.snapshot_id, j.snapshot?.snapshot_id ?? j.snapshot?.id);
        rec(id, "json", "status", rt.status, j.rating?.status);
        rec(id, "json", "band", rt.band, j.rating?.band);
        rec(id, "json", "value", shown ? rt.value : "null", shown ? j.rating?.value?.value : String(j.rating?.value?.value ?? "null"));
        rec(id, "json", "model_version", rt.model_version, j.snapshot?.model_version ?? j.rating?.model_version ?? JSON.stringify(j).match(/asset-20[0-9.]+-demo/)?.[0]);
        rec(id, "json", "cap_usd", row.cap_usd ?? null, (j.capitalization?.value && typeof j.capitalization.value === "object" ? j.capitalization.value.value : j.capitalization?.value) ?? null);
      } else {
        const rows = parseCsv(body);
        const get = (section, field) => rows.find((r) => r.section === section && r.field === field)?.value;
        rec(id, "csv", "rating.value", shown ? rt.value : "", get("rating", "value") ?? "");
        rec(id, "csv", "rating.band", rt.band ?? "", get("rating", "band") ?? "");
        rec(id, "csv", "rating.status", rt.status, get("rating", "status"));
        rec(id, "csv", "snapshot_id column", rt.snapshot_id, rows[0]?.snapshot_id);
      }
    }
    // rating permalink
    await page.goto(`${base}/research/rating/?id=${id}&snapshot=${rt.snapshot_id}`); await page.waitForLoadState("networkidle");
    const rmain = await page.locator("main").innerText();
    if (shown) rec(id, "rating-permalink", "value", true, new RegExp(`\\b${rt.value}\\b`).test(rmain));
    if (rt.status === "withheld") rec(id, "rating-permalink", "withheld, no number", true, /withheld|not scored/i.test(rmain));
    rec(id, "rating-permalink", "names model", true, rmain.includes(rt.model_version));
  }
  await browser.close(); server.close();
  const fails = results.filter((r) => !r.ok);
  const summary = { snapshot: src.snapshot, assets: src.rows.length, checks: results.length, mismatches: fails.length, pageErrors, browser: "chromium" };
  fs.writeFileSync(path.join(OUT, "parity.json"), JSON.stringify({ summary, results }, null, 2));
  console.log(JSON.stringify(summary));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
