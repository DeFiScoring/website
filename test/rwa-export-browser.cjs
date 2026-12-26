#!/usr/bin/env node
// The RWA research export in a real browser (#814: "route RWA export through
// the existing toolkit without losing its local mode"). Synthetic data only.
//   node scripts/build-site.mjs && node test/rwa-export-browser.cjs
//
// The page loads jsPDF from a CDN, pinned by hash. By default the CDN is blocked
// and a recording stub is defined in the page instead. To run
// the published files instead, unpack jspdf@2.5.1 and jspdf-autotable@3.8.2 and set
//   JSPDF_FILE=<…/jspdf.umd.min.js> AUTOTABLE_FILE=<…/jspdf.plugin.autotable.min.js>
"use strict";
const fs = require("node:fs");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("dashboard/audit-toolkit/index.html");

const REAL = process.env.JSPDF_FILE ? { core: fs.readFileSync(process.env.JSPDF_FILE, "utf8"), table: fs.readFileSync(process.env.AUTOTABLE_FILE, "utf8") } : null;
// Writes what the page asks for as plain text and downloads it under the same name.
const STUB = `(() => { class jsPDF { constructor() { this.t = ["%PDF-stub"]; this["internal"] = { pageSize: { getWidth: () => 595, getHeight: () => 842 }, getNumberOfPages: () => 1 }; this.lastAutoTable = { finalY: 300 };
  return new Proxy(this, { get: (o, k) => k in o ? o[k] : k === "text" ? (x) => { o.t.push([].concat(x).join("\\n")); } : k === "autoTable" ? (a) => { o.t.push(JSON.stringify([a.head, a.body])); o.lastAutoTable = { finalY: 300 }; }
    : k === "splitTextToSize" ? (x) => [x] : k === "save" ? (n) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([o.t.join("\\n")])); a.download = n; document.body.appendChild(a); a.click(); a.remove(); } : () => o }); } }
  window.jspdf = { jsPDF }; })();`;

// Repeated-digit addresses: synthetic, nobody's wallet or contract.
const fake = (digit) => "0x" + digit.repeat(40);

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  →  " + String(JSON.stringify(d)).slice(0, 700)}`); };
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  async function open({ width = 1440, height = 900, pdf = true, wallet = null, api, without = null, wait = true } = {}) {
    const r = await H.newPage(browser, base, { width, height, api });
    if (without) await r.ctx.route(without, (x) => x.abort());
    if (pdf && !REAL) await r.ctx.addInitScript(STUB);
    if (pdf && REAL) {
      await r.ctx.route(/cdn\.jsdelivr\.net\/npm\/jspdf@/, (x) => x.fulfill({ contentType: "application/javascript", headers: { "access-control-allow-origin": "*" }, body: REAL.core }));
      await r.ctx.route(/cdn\.jsdelivr\.net\/npm\/jspdf-autotable@/, (x) => x.fulfill({ contentType: "application/javascript", headers: { "access-control-allow-origin": "*" }, body: REAL.table }));
    }
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await r.page.goto(base + "/dashboard/audit-toolkit/");
    // The page's own modules report first: one that answers later would replace the fixture.
    if (wallet) await r.page.waitForFunction(() => window.DefiRwaReport.reported().length === window.DefiRwaReport.MODULE_KEYS.length, null, { timeout: 15000 });
    if (wallet) await r.page.evaluate(({ address, holdings, modules }) => {
      window.userWallet = address; if (window.DefiWallet) window.DefiWallet.address = address;
      const reg = window.DefiRwaReport; reg.reset();
      for (const k of reg.MODULE_KEYS) reg.publishModule(k, modules[k] || { status: "unavailable", reason: "fixture_missing" });
      reg.publishHoldings(holdings);
    }, wallet);
    if (wait) await r.page.waitForFunction(() => { const b = document.getElementById("audit-btn-csv"); return b && !b.disabled; }, null, { timeout: 15000 });
    return r;
  }
  // What a reader sees of the page's own state, without scrolling through the tables.
  const look = (page) => page.evaluate(() => {
    const at = (id) => document.getElementById(id), text = (e) => (e ? e.innerText.replace(/\s+/g, " ").trim() : "");
    const top = (e) => e.getBoundingClientRect().top + scrollY, all = at("audit-btn-all");
    const button = (id) => { const b = at(id); return b.offsetParent === null ? "hidden" : (b.disabled ? "off: " : "") + text(b); };
    return { title: text(at("audit-toolkit-title")), said: text(at("audit-toolkit-state")), summary: text(at("audit-toolkit-summary")),
      main: button("audit-btn-all"), each: ["pdf", "csv", "json"].map((f) => button("audit-btn-" + f)), primary: all.classList.contains("defi-btn--primary"),
      above: all.offsetParent === null || top(at("audit-toolkit-summary")) + at("audit-toolkit-summary").offsetHeight <= top(at("audit-toolkit-files")),
      tall: [...document.querySelectorAll("#audit-toolkit-container button")].filter((b) => b.offsetParent !== null).every((b) => b.offsetHeight >= 44),
      over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      page: text(document.querySelector("main") || document.body) };
  });
  async function downloads(page, n, act) {
    const got = [];
    const on = (d) => got.push(d);
    page.on("download", on);
    await act();
    for (let i = 0; i < 40 && got.length < n; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(500); // one download too many is seen as well
    page.off("download", on);
    const out = {};
    for (const d of got) out[d.suggestedFilename()] = fs.readFileSync(await d.path(), "latin1");
    return out;
  }
  const file = (files, re) => { const k = Object.keys(files).find((x) => re.test(x)); return k ? { name: k, latin1: files[k], text: Buffer.from(files[k], "latin1").toString("utf8") } : { name: "", latin1: "", text: "" }; };

  // ── no wallet: a sample, in every format ──
  {
    const { ctx, page, errors } = await open();
    const sent = [];
    page.on("request", (q) => { if (!q.url().startsWith("blob:")) sent.push(q.url()); });
    await page.waitForTimeout(500);
    sent.length = 0;
    const files = await downloads(page, 3, () => page.click("#audit-btn-all"));
    const csv = file(files, /\.csv$/), json = file(files, /\.json$/), pdf = file(files, /\.pdf$/);
    ok("one click downloads a PDF, a CSV and a JSON file, each named SAMPLE", Object.keys(files).length === 3 && Object.keys(files).every((n) => n.includes("SAMPLE")), Object.keys(files));
    ok("local mode: exporting sends no request", sent.length === 0, sent);
    const snap = JSON.parse(json.text || "{}");
    ok("the sample is marked in every file and names no wallet", snap.watermark && snap.subject.kind === "demo" && csv.text.startsWith("# SAMPLE DATA") && /SAMPLE DATA/.test(pdf.latin1) && !/0x[0-9a-f]{40}/i.test(csv.text.split("\n").filter((l) => /^meta,subject/.test(l)).join()), { w: snap.watermark });
    ok("the PDF file is a PDF with the report's text", pdf.latin1.startsWith("%PDF-") && pdf.latin1.includes("RWA Research Export") && pdf.latin1.includes(snap.generated_at), pdf.latin1.slice(0, 80));
    ok("the three files are one snapshot (same generation time)", csv.text.includes(`meta,generated_at,${snap.generated_at}`));
    const time = page.locator('[data-field="generated_at"]');
    ok("the on-page summary shows the same time and sample mark", (await time.getAttribute("datetime")) === snap.generated_at &&
      (await time.innerText()) === snap.generated_at.slice(0, 16).replace("T", " ") + " UTC" && await page.locator(".rwa-report-watermark").isVisible(), await time.innerText());
    ok("the status says what was downloaded, and that it is a sample", (await page.locator("#audit-toolkit-status").innerText()) === "Downloaded PDF, CSV and JSON. They hold sample data, not a wallet.");
    ok("the status line is announced to screen readers", (await page.locator("#audit-toolkit-status").getAttribute("role")) === "status");
    ok("no script error", errors.length === 0, errors);
    await ctx.close();
  }

  // ── a wallet: missing, disputed and stale stay what they are ──
  const wallet = { address: fake("1"),
    holdings: { status: "partial", as_of: "2026-12-01T00:00:00Z", source: "fixture", rows: [
      { asset: "SYN-A", issuer: "Issuer, \"One\"", value_usd: 1000, status: "observed", contract: fake("2"), quantity_raw: "1000000" },
      { asset: "SYN-B", issuer: "Issuer Two", value_usd: null, status: "unpriced", contract: fake("3"), quantity_raw: "5" }] },
    modules: { assetRisk: { status: "observed", value: 700, as_of: "2026-11-30", source: "fixture", model_version: "fx-1" }, custodyPor: { status: "conflicting", reason: "disputed_reserve" },
      oracleIntegrity: { status: "stale", value: 640, as_of: "2026-06-01", source: "fixture", model_version: "fx-1", reason: "past_review_date" }, liquidityRedemption: { status: "insufficient", reason: "redemption_locked" } } };
  {
    const { ctx, page } = await open({ wallet });
    const files = await downloads(page, 3, () => page.click("#audit-btn-all"));
    const csv = file(files, /\.csv$/).text, snap = JSON.parse(file(files, /\.json$/).text || "{}"), pdf = file(files, /\.pdf$/).latin1;
    ok("a wallet report has no sample mark and no sample holding", snap.watermark === null && Object.keys(files).every((n) => !n.includes("SAMPLE")) && !/BUIDL|SAMPLE DATA/.test(csv) && !/SAMPLE DATA/.test(pdf));
    ok("a disputed reserve, a locked redemption and a missing module keep their reason and get no score",
      [["custodyPor", "conflicting", "disputed_reserve"], ["liquidityRedemption", "insufficient", "redemption_locked"], ["legalCompliance", "unavailable", "fixture_missing"]].every(([k, s, r]) => snap.modules[k].status === s && snap.modules[k].value === null && snap.modules[k].reason === r && csv.includes(`module,${k},,${s},`)), snap.modules);
    ok("a stale module is excluded from the composite, which says how many it includes", snap.modules.oracleIntegrity.status === "stale" && snap.composite.included === 1 && snap.composite.of === 8, snap.composite);
    ok("an unpriced holding is listed without a value and left out of the total", snap.holdings.total_usd === 1000 && snap.holdings.unpriced_count === 1 && /\nSYN-B,Issuer Two,,/.test(csv));
    ok("PDF, CSV and JSON carry the same total and composite", csv.includes(`composite,score,${snap.composite.value},`) && pdf.includes(String(snap.composite.value)) && pdf.includes("SYN-A") && pdf.includes("SYN-B"));
    await ctx.close();
  }

  // ── what the page says before any file is made, for each kind of visitor ──
  {
    const MINE = "0x" + "a1".repeat(20);
    const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const member = (primary_wallet) => ({ success: true, user: { id: "m", primary_wallet, email: "m@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } });
    const portfolio = (positions) => ({ success: true, wallet: MINE, fiat: "USD", updatedAt: "2026-12-01T00:00:00Z", positions,
      chains: [{ chain: "ethereum", chainName: "Ethereum", tokens: [], sources: ["erc20"], errors: null }] });
    const USDY = { name: "USDY", symbol: "USDY", chain: "Ethereum", chainId: "ethereum", amount: 100, price_usd: 1.1, value_usd: 110, price_status: "priced", source: "erc20", contract: "0x96f6ef951840721adbf46ac996b59e0235cb985c" }; // identity-hygiene: public-contract
    const site = (session, read) => (u, r) => (u.pathname === "/api/auth/me" ? (session === 503 ? json(r, 503, { success: false }) : session ? json(r, 200, session) : json(r, 401, { success: false }))
      : u.pathname === "/api/wallets" ? json(r, 200, { success: true, wallets: [] })
      : u.pathname === "/api/portfolio" && read ? (read === 500 ? json(r, 500, { success: false, error: "stubbed" }) : json(r, 200, read)) : json(r, 404, { success: false, error: "stubbed" }));
    const NO_FILES = ["hidden", "hidden", "hidden"], FILES = ["PDF only", "CSV only", "JSON only"];
    const run = async (label, options, title, want, never, main, { files = FILES, primary = false } = {}) => {
      const { ctx, page, errors } = await open({ width: 390, height: 844, wait: false, ...options });
      const ended = await page.waitForFunction((t) => document.getElementById("audit-toolkit-title").textContent === t, title, { timeout: 12000 }).then(() => true, () => false);
      const v = await look(page), text = v.said + " " + v.summary;
      ok(`${label}: '${title}'`, ended && want.every((re) => re.test(text)) && !never.test(text), v);
      ok(`${label}: the buttons say what the files hold${primary ? "" : " and are not the main action"}`, v.main === main && v.primary === primary && v.above && v.tall && JSON.stringify(v.each) === JSON.stringify(files), v);
      ok(`${label}: no sideways scrolling at 390 and no script error`, v.over <= 0 && errors.length === 0, { over: v.over, errors });
      await ctx.close();
      return v;
    };
    const shown = await run("signed out", { api: site(null) }, "Sample export", [/You are not signed in/, /SAMPLE DATA/, /\$346,000 \(sample\)/], /0x[0-9a-f]{4}/i, "Download sample files");
    ok("the promise about the files is made once, in the banner", (shown.page.match(/nothing is sent when you export/gi) || []).length === 1 && (shown.page.match(/not an audit/gi) || []).length === 1, shown.page.slice(0, 400));
    await run("a wallet with a tracked token", { api: site(member(MINE), portfolio([USDY])) }, "Ready to export", [/Wallet 0xa1a1…a1a1/, /RWA value in USD \$110 /, /USDY Ondo Finance 0x96f6…985c \$110 Priced/, /Issuer & Protocol Due Diligence No dated record —/],
      /sample|record_undated|insufficient|observed/i, "Download PDF, CSV and JSON", { primary: true });
    await run("a wallet without one", { api: site(member(MINE), portfolio([])) }, "Nothing to export yet", [/No issuer has a dated research record yet/, /None of the tracked RWA tokens is in this wallet\./], /sample|did not answer/i, "Download files without results");
    await run("a wallet that could not be read", { api: site(member(MINE), 500) }, "Nothing to export yet", [/did not answer\. That does not mean the wallet is empty\./, /RWA value in USD Not available/, /The wallet was not read/],
      /sample|None of the tracked|\$0|stubbed|_/i, "Download files without results");
    await run("no linked wallet", { api: site(member(null)) }, "Nothing to export yet", [/Link a wallet to your account/], /sample/i, "hidden", { files: NO_FILES });
    await run("the account could not be checked", { api: site(503) }, "Export not available", [/We could not check your account/], /sample|sign in/i, "hidden", { files: NO_FILES });
    await run("a part of the page that never arrives", { api: site(member(MINE), portfolio([USDY])), without: "**/assets/js/oracle-integrity.js*" }, "Ready to export", [/Oracle & Data Integrity No answer yet —/], /waiting/i, "Download PDF, CSV and JSON", { primary: true });

    // While the session is not known there is no sample and nothing to press. Then the wallet is read again, by keyboard.
    let answer, reads = 0;
    const { ctx, page } = await open({ wait: false, api: async (u, r) => { if (u.pathname === "/api/auth/me") await new Promise((go) => { answer = go; }); if (u.pathname === "/api/portfolio") reads++; return site(member(MINE), reads > 1 ? portfolio([USDY]) : 500)(u, r); } });
    await page.waitForTimeout(900);
    const first = await look(page);
    ok("while the session is checked: loading, no sample, no button to press", first.title === "Getting the export ready" && first.summary === "" && first.main.startsWith("off: ") && first.each.every((b) => b.startsWith("off: ")), first);
    answer();
    const again = page.locator("#audit-toolkit-state [data-rwa-refresh]");
    await again.waitFor({ timeout: 12000 });
    await again.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("audit-toolkit-title").textContent === "Ready to export", null, { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(200);
    const end = await page.evaluate(() => ({ focus: document.activeElement.id, heard: [...document.querySelectorAll('[role="status"]')].map((e) => e.textContent).join(" ") }));
    ok("Try again reads the wallet again, keeps the reader in the card and announces the outcome", reads === 2 && end.focus === "audit-toolkit-title" && /Ready to export\./.test(end.heard), { reads, ...end });
    await ctx.close();
  }

  // ── keyboard ──
  {
    const { ctx, page } = await open();
    await page.locator("#audit-btn-pdf").focus();
    await page.keyboard.press("Tab");
    ok("Tab moves from PDF to CSV", await page.evaluate(() => document.activeElement.id) === "audit-btn-csv");
    const ring = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return { outline: s.outlineStyle, width: parseFloat(s.outlineWidth), shadow: s.boxShadow }; });
    ok("the focused button has a visible focus mark", (ring.outline !== "none" && ring.width > 0) || ring.shadow !== "none", ring);
    const files = await downloads(page, 1, () => page.keyboard.press("Enter"));
    ok("Enter exports the CSV and focus stays on the button", Object.keys(files).length === 1 && /\.csv$/.test(Object.keys(files)[0]) && await page.evaluate(() => document.activeElement.id) === "audit-btn-csv", Object.keys(files));
    await ctx.close();
  }

  // ── the PDF library is blocked: the data files still arrive, and a retry works ──
  {
    const { ctx, page } = await open({ pdf: false });
    const files = await downloads(page, 2, () => page.click("#audit-btn-all"));
    const status = await page.locator("#audit-toolkit-status").innerText();
    ok("without the PDF library, the full report still gives CSV and JSON and says the PDF failed", Object.keys(files).length === 2 && status === "Downloaded CSV and JSON. They hold sample data, not a wallet. The PDF could not be made because part of this page did not load. Reload the page, then try again.", { files: Object.keys(files), status: status.slice(0, 200) });
    const none = await downloads(page, 0, () => page.click("#audit-btn-pdf"));
    ok("PDF only: nothing is downloaded and the reason is shown", Object.keys(none).length === 0 && (await page.locator("#audit-toolkit-status").innerText()) === "The PDF could not be made because part of this page did not load. Reload the page, then try again. Nothing was downloaded.");
    await page.evaluate(REAL ? REAL.core : STUB);
    if (REAL) await page.evaluate(REAL.table);
    const retry = await downloads(page, 1, () => page.click("#audit-btn-pdf"));
    ok("once the library is there, the same button works", Object.keys(retry).length === 1 && /\.pdf$/.test(Object.keys(retry)[0]), Object.keys(retry));
    await ctx.close();
  }

  // ── reflow, with the summary on the page ──
  for (const [width, height] of [[320, 568], [390, 844], [1440, 900]]) {
    const { ctx, page } = await open({ width, height, wallet });
    await downloads(page, 1, () => page.click("#audit-btn-json"));
    const m = await page.evaluate(() => {
      const de = document.documentElement, box = document.getElementById("audit-toolkit-summary").getBoundingClientRect();
      const cut = [...document.querySelectorAll("#audit-toolkit-summary table")].filter((t) => { let e = t; while (e && e !== document.body) { if (/(auto|scroll)/.test(getComputedStyle(e).overflowX)) return false; e = e.parentElement; } return t.getBoundingClientRect().right > de.clientWidth + 1; }).length;
      return { over: de.scrollWidth - de.clientWidth, cut, tables: document.querySelectorAll("#audit-toolkit-summary table").length, w: box.width };
    });
    ok(`${width}×${height}: the page does not scroll sideways and no table is cut off`, m.over <= 1 && m.cut === 0 && m.tables === 2, m);
    await ctx.close();
  }

  await browser.close();
  server.close();
  const n = results.filter(Boolean).length;
  console.log(`\n${n}/${results.length} passed${REAL ? " (published jsPDF files)" : " (jsPDF stub)"}`);
  process.exit(n === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
