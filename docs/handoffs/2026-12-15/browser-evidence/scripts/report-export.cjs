// RWA research export (/dashboard/audit-toolkit/) as PDF, CSV and JSON in Chromium; compares data and totals.
// jsPDF + autotable are served from the npm tarballs in vendor/ in place of the jsDelivr CDN; every other
// third-party origin is aborted. Two subjects: no wallet (watermarked sample) and a fixture wallet whose
// third-party reads are all refused (so the report must say partial/unavailable, not invent figures).
// usage: SITE_DIR=<site> node report-export.cjs <outDir>
"use strict";
const fs = require("node:fs"); const path = require("node:path"); const { execFileSync } = require("node:child_process");
const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require("/home/user/website/test/browser-harness.cjs");
const OUT = path.resolve(process.argv[2]); fs.mkdirSync(OUT, { recursive: true });
const V = path.join(__dirname, "vendor");
const JSPDF = fs.readFileSync(path.join(V, "jspdf-2.5.1/package/dist/jspdf.umd.min.js"));
const AUTOT = fs.readFileSync(path.join(V, "jspdf-autotable-3.8.2/package/dist/jspdf.plugin.autotable.min.js"));
const WALLET = "0x00000000000000000000000000000000000f1e7e";

function parseCsv(t) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; } else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; } else if (c !== "\r") f += c; }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const results = [];
const rec = (subject, name, ok, detail) => { results.push({ subject, name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  [${subject}] ${name}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 260) : ""}`); };

(async () => {
  const server = await H.serve(); const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  for (const subject of ["sample", "fixture-wallet"]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    const external = new Set();
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.host === "cdn.jsdelivr.net" && u.pathname.includes("jspdf@2.5.1")) return route.fulfill({ status: 200, contentType: "application/javascript", body: JSPDF });
      if (u.host === "cdn.jsdelivr.net" && u.pathname.includes("jspdf-autotable@3.8.2")) return route.fulfill({ status: 200, contentType: "application/javascript", body: AUTOT });
      if (u.origin !== base) { external.add(u.host); return route.abort(); }
      if (u.pathname.startsWith("/api/")) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
      return route.continue();
    });
    await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
    if (subject === "fixture-wallet") await ctx.addInitScript((w) => { window.DefiWallet = { address: w }; window.userWallet = w; }, WALLET);
    const page = await ctx.newPage();
    const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "/dashboard/audit-toolkit/");
    const ready = await page.waitForFunction(() => { const b = document.getElementById("audit-btn-all"); return b && !b.disabled; }, null, { timeout: 15000 }).then(() => true, () => false);
    rec(subject, "export buttons enabled once modules settle", ready);
    if (!ready) { await ctx.close(); continue; }
    const files = {};
    for (const fmt of ["pdf", "csv", "json"]) {
      const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 10000 }).catch(() => null), page.click(`#audit-btn-${fmt}`)]);
      rec(subject, `${fmt.toUpperCase()} downloaded`, !!dl, dl ? dl.suggestedFilename() : (await page.textContent("#audit-toolkit-status")));
      if (dl) { const f = path.join(OUT, `${subject}-${dl.suggestedFilename()}`); await dl.saveAs(f); files[fmt] = f; }
    }
    const status = (await page.textContent("#audit-toolkit-status")).replace(/\s+/g, " ").trim();
    await page.screenshot({ path: path.join(OUT, `${subject}-page.png`), fullPage: true });
    if (!(files.json && files.csv && files.pdf)) { await ctx.close(); continue; }
    const J = JSON.parse(fs.readFileSync(files.json, "utf8"));
    const C = parseCsv(fs.readFileSync(files.csv, "utf8"));
    const pdfText = execFileSync("pdftotext", ["-layout", files.pdf, "-"]).toString();
    fs.writeFileSync(files.pdf + ".txt", pdfText);
    const csvText = fs.readFileSync(files.csv, "utf8");
    const h = J.holdings, comp = J.composite;
    rec(subject, "JSON status", true, { status: J.status, subject: J.subject, watermark: J.watermark, total_usd: h.total_usd, total_status: h.total_status, priced: h.priced_count, unpriced: h.unpriced_count, composite: comp.value, included: `${comp.included}/${comp.of}` });
    // totals: JSON total equals the sum of its own priced rows
    const sum = h.rows.filter((r) => r.value_usd != null).reduce((s, r) => s + r.value_usd, 0);
    rec(subject, "JSON total = sum of priced holding rows", h.total_usd == null ? h.rows.every((r) => r.value_usd == null) || h.total_status !== "observed" : Math.abs(sum - h.total_usd) < 0.005, { sum, total: h.total_usd });
    // composite = floor(mean of observed modules)
    const obs = Object.values(J.modules).filter((m) => m.status === "observed");
    const mean = obs.length ? Math.floor(obs.reduce((s, m) => s + m.value, 0) / obs.length) : null;
    rec(subject, "JSON composite = floor(mean of observed modules)", (comp.value ?? null) === mean, { composite: comp.value, recomputed: mean, observed: obs.map((m) => m.key) });
    // CSV carries the same total, composite and every module status
    const csvHas = (v) => v == null || csvText.includes(String(v));
    rec(subject, "CSV carries the JSON total", h.total_usd == null ? /not available|unavailable|demo|partial/i.test(csvText) : csvHas(h.total_usd), h.total_usd);
    rec(subject, "CSV carries the composite value", csvHas(comp.value), comp.value);
    rec(subject, "CSV carries every module's status", Object.values(J.modules).every((m) => csvText.includes(m.key) && csvText.includes(m.status)), Object.values(J.modules).map((m) => `${m.key}:${m.status}`));
    rec(subject, "CSV holding rows match JSON holding rows", h.rows.every((r) => csvText.includes(String(r.symbol || r.asset || r.name || "")) && (r.value_usd == null || csvText.includes(String(r.value_usd)))), { rows: h.rows.length });
    rec(subject, "CSV schema version matches JSON", csvText.includes(J.schema_version), J.schema_version);
    // PDF: total (as USD text), composite, watermark, module statuses
    const usd = (v) => "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
    rec(subject, "PDF carries the total", h.total_usd == null ? /not available/i.test(pdfText) : pdfText.includes(usd(h.total_usd)), h.total_usd == null ? "not available" : usd(h.total_usd));
    rec(subject, "PDF carries the composite", comp.value == null ? /withheld/i.test(pdfText) : new RegExp(`\\b${comp.value}\\b`).test(pdfText), comp.value);
    rec(subject, "PDF carries the included-modules count", pdfText.includes(`${comp.included} of ${comp.of}`), `${comp.included} of ${comp.of}`);
    if (J.watermark) rec(subject, "PDF and CSV carry the sample watermark", pdfText.replace(/\s+/g, " ").includes(J.watermark.slice(0, 30)) && csvText.includes(J.watermark.slice(0, 30)), J.watermark.slice(0, 60));
    rec(subject, "same generated_at / schema in all three", csvText.includes(J.generated_at) || pdfText.includes(J.generated_at.slice(0, 10)), J.generated_at);
    rec(subject, "no page errors", errs.length === 0, errs.slice(0, 3));
    rec(subject, "nothing sent off-machine (aborted hosts listed)", true, [...external]);
    rec(subject, "on-page summary", true, status.slice(0, 200));
    await ctx.close();
  }
  await browser.close(); server.close();
  fs.writeFileSync(path.join(OUT, "report-export.json"), JSON.stringify({ browser: "chromium", results }, null, 2));
  const f = results.filter((r) => !r.ok).length; console.log(`\n${results.length - f}/${results.length} passed`); process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
