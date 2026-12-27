#!/usr/bin/env node
// Third-party scripts come from this site (#1731), in a real browser, under the
// response policy the site sends. Synthetic data only.
//   node scripts/build-site.mjs && node test/vendor-scripts-browser.cjs
"use strict";
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("dashboard/approvals/index.html");

const WALLET = "0x" + "1".repeat(40); // synthetic
const REPORT = { pdfTitle: "Synthetic profile", riskProfile: "Balanced", summary: "Synthetic summary.", recommendations: [{ project: "Example", riskLevel: "Low", reason: "Synthetic reason." }] };

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  →  " + String(JSON.stringify(d)).slice(0, 600)}`); };
  const { SECURITY_HEADERS } = await import("../worker/lib/edge-headers.js");
  // The local server has no TLS, so the one directive that needs it is left out.
  const policy = SECURITY_HEADERS["Content-Security-Policy"].replace(/;\s*upgrade-insecure-requests/, "");
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  async function open(url, { change = null } = {}) {
    const api = (u, route) => route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(u.pathname === "/api/chatbot/consent" ? { success: true } : u.pathname === "/api/chatbot/message" ? { success: true, reply: "Synthetic reply.", finalReport: REPORT } : { success: false, error: "stubbed" }) });
    const r = await H.newPage(browser, base, { api });
    const scripts = [], refused = [];
    r.page.on("request", (q) => { if (q.resourceType() === "script") scripts.push(q.url()); });
    r.page.on("console", (m) => { if (/integrity|Content Security Policy/i.test(m.text())) refused.push(m.text()); });
    await r.ctx.route((u) => u.origin === base && !u.pathname.startsWith("/api/"), async (route) => {
      const res = await route.fetch();
      let body = await res.body();
      if (change && route.request().url().includes(change)) { body = Buffer.from(body); body[body.length >> 1] ^= 1; }
      await route.fulfill({ response: res, body, headers: { ...res.headers(), "content-security-policy": policy } });
    });
    await r.ctx.addInitScript((wallet) => {
      try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {}
      // A wallet that answers one thing: a chain the scan does not cover.
      window.ethereum = { request: async ({ method }) => { if (method === "eth_chainId") return "0x539"; if (method === "net_version") return "1337"; return method === "eth_requestAccounts" ? [wallet] : []; }, on() {}, removeListener() {} };
    }, WALLET);
    await r.page.goto(base + url, { waitUntil: "load" });
    return { ...r, scripts, refused, outside: () => scripts.filter((s) => new URL(s).origin !== base) };
  }
  // A file may still be on its way when the checks are done: let its handler finish.
  const close = async (o) => { await o.ctx.unrouteAll({ behavior: "wait" }); await o.ctx.close(); };
  const scan = (page) => page.evaluate(() => { window.DefiWallet.connectWith(window.ethereum); });
  const box = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById("approvals-checker-container").innerText), re, { timeout: 15000 }).then(() => true, () => false);
  const report = async (page) => {
    await page.click("#chat-start"); // the chat needs no address
    await page.fill("#chat-input", "Synthetic answer.");
    await page.click("#chat-finish");
    await page.locator("#chat-report-download").waitFor({ state: "visible" });
  };

  for (const [url, lib] of [["/dashboard/", "Chart"], ["/dashboard/approvals/", "lucide"], ["/dashboard/risk-chatbot/", "lucide"], ["/dashboard/audit-toolkit/", "jspdf"]]) {
    const o = await open(url);
    const has = await o.page.evaluate((n) => !!window[n] && !!window.lucide, lib);
    ok(`${url}: the libraries load, every script is from this site, and nothing is refused`, has && o.outside().length === 0 && o.scripts.length > 5 && o.refused.length === 0 && o.errors.length === 0, { has, outside: o.outside(), refused: o.refused, errors: o.errors });
    await close(o);
  }
  {
    const o = await open("/dashboard/approvals/");
    ok("the wallet library is not loaded before a scan needs it", !o.scripts.some((s) => s.includes("/ethers/")));
    await scan(o.page);
    ok("a scan loads it from this site and gets an answer from the wallet", await box(o.page, "chain \\(id 1337\\)") && o.scripts.some((s) => s.startsWith(base + "/assets/vendor/ethers/")) && o.outside().length === 0, o.scripts);
    await close(o);
  }
  {
    const o = await open("/dashboard/approvals/", { change: "/vendor/ethers/" });
    await scan(o.page);
    ok("a wallet library with one changed byte is refused, and the page says so", await box(o.page, "Could not load the wallet library") && await o.page.evaluate(() => !window.ethers) && o.refused.length > 0, o.refused);
    await close(o);
  }
  for (const url of ["/dashboard/risk-chatbot/", "/dashboard/rwa-chatbot/"]) {
    const o = await open(url);
    await report(o.page);
    ok(`${url}: the PDF library is not loaded before the download`, !o.scripts.some((s) => s.includes("/jspdf/")));
    const [d] = await Promise.all([o.page.waitForEvent("download"), o.page.click("#chat-report-download")]);
    ok(`${url}: Download PDF loads it from this site and saves the file`, /\.pdf$/.test(d.suggestedFilename()) && o.scripts.some((s) => s.startsWith(base + "/assets/vendor/jspdf/")) && o.outside().length === 0 && o.refused.length === 0, { outside: o.outside(), refused: o.refused });
    await close(o);
  }
  {
    const o = await open("/dashboard/risk-chatbot/", { change: "/vendor/jspdf/" });
    await report(o.page);
    await o.page.click("#chat-report-download");
    const said = await o.page.waitForFunction(() => /The PDF could not be made/.test(document.getElementById("chat-report-error").innerText), null, { timeout: 15000 }).then(() => true, () => false);
    ok("a PDF library with one changed byte is refused, and the page says so", said && await o.page.evaluate(() => !window.jspdf) && o.refused.length > 0, o.refused);
    await close(o);
  }

  await browser.close();
  server.close();
  const n = results.filter(Boolean).length;
  console.log(`\n${n}/${results.length} passed`);
  process.exit(n === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
