#!/usr/bin/env node
// Third-party scripts come from this site, and no page needs an inline script
// (#1731), in a real browser. Every page runs under STRICT_CSP, which allows less
// than the policy the site sends. Synthetic data only.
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
  const { STRICT_CSP } = await import("../worker/lib/edge-headers.js");
  // The local server has no TLS, so the one directive that needs it is left out.
  const policy = STRICT_CSP.replace(/;\s*upgrade-insecure-requests/, "");
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  async function open(url, { change = null, inject = "", width = 1280, wallet = true } = {}) {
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
      if (inject && /text\/html/.test(res.headers()["content-type"] || "")) body = Buffer.from(String(body).replace("</body>", inject + "</body>"));
      await route.fulfill({ response: res, body, headers: { ...res.headers(), "content-security-policy": policy } });
    });
    await r.ctx.addInitScript((wallet) => {
      try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {}
      // A wallet that answers one thing: a chain the scan does not cover.
      window.ethereum = { request: async ({ method }) => { if (method === "eth_chainId") return "0x539"; if (method === "net_version") return "1337"; return method === "eth_requestAccounts" ? [wallet] : []; }, on() {}, removeListener() {} };
    }, WALLET);
    await r.page.setViewportSize({ width, height: 844 });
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

  // ---- what the inline scripts used to do ----
  const step = async (name, url, opts, run) => {
    const o = await open(url, opts);
    let got; try { got = await run(o.page, o); } catch (e) { got = String(e.message).slice(0, 200); }
    ok(`${url}: ${name}`, got === true && o.refused.length === 0 && o.errors.length === 0, { got, refused: o.refused, errors: o.errors });
    await close(o);
  };
  await step("the drawer opens, holds the keyboard and gives focus back; the bar is measured; icons are drawn", "/dashboard/", { width: 390 }, async (page) => {
    await page.click("[data-defi-sidebar-open]");
    const inside = await page.evaluate(() => document.getElementById("defi-sidebar").contains(document.activeElement));
    await page.keyboard.press("Shift+Tab");
    const still = await page.evaluate(() => document.getElementById("defi-sidebar").contains(document.activeElement));
    await page.keyboard.press("Escape");
    return page.evaluate(([a, b]) => a && b && !document.body.classList.contains("defi-sidebar-open") && document.activeElement.hasAttribute("data-defi-sidebar-open")
      && parseInt(getComputedStyle(document.documentElement).getPropertyValue("--defi-topbar-h")) > 40 && document.querySelectorAll("svg.lucide").length > 3, [inside, still]);
  });
  await step("the usage question appears once a wallet is connected, and an answer closes it for good", "/dashboard/", {}, async (page) => {
    const hidden = await page.evaluate(() => document.getElementById("defi-consent-banner").hidden);
    await page.evaluate(() => { window.DefiWallet = { address: "0x" + "1".repeat(40) }; window.dispatchEvent(new Event("defi:wallet-changed")); });
    const shown = await page.evaluate(() => !document.getElementById("defi-consent-banner").hidden);
    await page.evaluate(() => document.querySelector('[data-intel-consent="off"]').click());
    return page.evaluate(([h, s]) => h && s && document.getElementById("defi-consent-banner").hidden && window.DefiIntel.getConsent() === "off", [hidden, shown]);
  });
  await step("the Research link keeps the date and the filters", "/research/compare/?as_of=2026-12-01", {}, async (page) => {
    await page.evaluate(() => { sessionStorage.setItem("defi.research.index", "type=token&page=2"); });
    await page.hover('[data-crumb="index"]');
    return (await page.getAttribute('[data-crumb="index"]', "href")) === "/research/?type=token&as_of=2026-12-01";
  });
  await step("has no link back to itself", "/research/", {}, async (page) => (await page.locator("[data-crumb]").count()) === 0);
  await step("an address gives absolute snippets", "/badge/", {}, async (page) => {
    await page.fill("#badge-addr", WALLET);
    return (await page.textContent("#snip-md")).startsWith("[![DeFi Score](https://defiscoring.com/badge/" + WALLET + ".svg)");
  });
  await step("the switch shows the stored choice and saves a new one", "/account/privacy/", {}, async (page) => {
    const was = await page.isChecked("#pref-usage");
    await page.evaluate(() => document.getElementById("pref-usage").click());
    return !was && (await page.textContent("#pref-usage-state")) === "On" && await page.evaluate(() => window.DefiIntel.getConsent() === "on");
  });
  await step("signed out: says so and disables both buttons", "/dashboard/settings/", {}, async (page) => {
    await page.waitForFunction(() => !document.getElementById("ds-settings-signed-out").hidden, null, { timeout: 10000 });
    return page.evaluate(() => document.getElementById("ds-billing-portal-btn").disabled && document.getElementById("ds-signout-btn").disabled);
  });
  await step("both filters work", "/dashboard/audits/", {}, async (page) => {
    const all = await page.locator(".audit-firm[data-chips]:visible").count();
    await page.evaluate(() => [...document.querySelectorAll(".audit-filter__btn")].find((b) => b.dataset.chipFilter).click());
    const some = await page.locator(".audit-firm[data-chips]:visible").count();
    return some < all && (await page.locator("#audit-protocol option").count()) > 1 && /^Showing \d+ of \d+ reports/.test(await page.textContent("[data-protocol-count]"));
  });
  await step("asks for a token before it reads", "/dashboard/market-intel/", {}, async (page) => {
    await page.click("#intel-refresh");
    return /Enter your ADMIN_TOKEN/.test(await page.textContent("#intel-status"));
  });
  await step("offers the profiles of the data file", "/dashboard/risk-profiler/", {}, async (page) => page.evaluate(() => document.querySelectorAll("#risk-profile-picker [data-profile]").length === window.DEFI_RISK_PROFILES.length
    && window.DEFI_RISK_PROFILES.length >= 3 && Object.keys(window.DEFI_PROTOCOL_CLASSES).length > 3 && window.DEFI_RISK_PROFILES.every((p) => typeof p.target.max_ltv === "number" && p.summary)));
  for (const url of ["/", "/pricing/", "/account/", "/methodology/", "/trust/", "/research/asset/", "/research/watchlists/", "/research/portfolio/", "/dashboard/score/", "/dashboard/portfolio/", "/dashboard/alerts/", "/dashboard/reports/", "/dashboard/rwa-asset-score/", "/dashboard/rwa-chatbot/", "/dashboard/usage/", "/admin/", "/audits/"])
    await step("nothing is refused", url, {}, async () => true);
  {
    const o = await open("/pricing/", { inject: "<script>window.__inline = 1</script><img src=x onerror='window.__inline = 2'>" });
    await o.page.waitForTimeout(200);
    ok("an inline script and an inline handler are refused, and the check sees both", await o.page.evaluate(() => window.__inline === undefined) && o.refused.length >= 2, o.refused);
    await close(o);
  }

  await browser.close();
  server.close();
  const n = results.filter(Boolean).length;
  console.log(`\n${n}/${results.length} passed`);
  process.exit(n === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
