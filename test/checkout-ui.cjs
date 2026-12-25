#!/usr/bin/env node
// Browser checks for the usage-data switch on /account/privacy/. Each check
// reads what the page says and what it sends, not only one of the two.
//
//   SITE_DIR=dist node test/checkout-ui.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed: no real account. Not a device or
// screen-reader run.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
const WALLET = "0x" + "11".repeat(20);
const CONSENT = "defi:intel:consent";

const signedIn = (tier, status = "active", more = {}) =>
  [200, { success: true, user: { id: "m", primary_wallet: null, email: "m@example.test" }, subscription: { tier, status, current_period_end: null, cancel_at_period_end: false, ...more } }];

(async () => {
  H.requireBuilt("account/privacy/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  // answers: /api path → [status, body].
  const visit = async (route, answers, { width = 1440, height = 900, stored = {} } = {}) => {
    const sent = [];
    const { ctx, page, errors } = await H.newPage(browser, base, {
      width, height,
      api: async (u, r) => {
        sent.push({ path: u.pathname, body: r.request().postDataJSON() });
        const [status, body] = answers[u.pathname] || [404, { success: false, error: "stubbed" }];
        return r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      },
    });
    await ctx.addInitScript((s) => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); } }, stored);
    await page.goto(base + route);
    const count = (p) => sent.filter((s) => s.path === p).length;
    return { ctx, page, errors, sent, count };
  };

  /* ---------- usage data: the switch and what is sent ---------- */

  const INTEL = "/api/intel/event";
  // What a page with a connected wallet reports, through the script itself.
  const report = (page) => page.evaluate(async (wallet) => {
    window.DefiWallet = { address: wallet };
    await window.DefiIntel.log("profiler_run", { riskProfile: "Conservative" });
  }, WALLET);
  const privacy = (value, opts = {}) => visit("/account/privacy/", { [INTEL]: [200, { success: true }] }, { ...opts, stored: { "defi:research:consent": "granted", ...(value ? { [CONSENT]: value } : {}) } });
  const setting = async (page) => ({
    on: await page.getByRole("switch", { name: "Share usage data" }).isChecked(),
    word: await page.locator("#pref-usage-state").innerText(),
    ...(await page.evaluate((k) => ({ stored: localStorage.getItem(k), research: localStorage.getItem("defi:research:consent") }), CONSENT)),
  });
  for (const [value, on, stored] of [["on", true, "on"], ["off", false, "off"], [null, false, null], ["denied", false, "off"], ["granted", false, null]]) {
    const { ctx, page, count } = await privacy(value);
    same(`privacy: stored ${value} shows as ${on ? "on" : "off"}`, await setting(page), { on, word: on ? "On" : "Off", stored, research: null });
    await report(page);
    await page.waitForTimeout(200);
    ok(`privacy: stored ${value} sends ${on ? "one report" : "nothing"}`, count(INTEL) === (on ? 1 : 0), count(INTEL));
    await ctx.close();
  }
  {
    const { ctx, page, count, sent, errors } = await privacy("on", { width: 390, height: 844 });
    const sw = page.getByRole("switch", { name: "Share usage data" });
    await sw.press("Space");
    same("privacy: switched off by keyboard", await setting(page), { on: false, word: "Off", stored: "off", research: null });
    ok("privacy: the change is announced", (await page.getByRole("status").innerText()) === "Saved. This browser does not share usage data.");
    await report(page);
    await page.waitForTimeout(200);
    ok("privacy: switching off stops the reports", count(INTEL) === 0, count(INTEL));
    await sw.click();
    ok("privacy: switched on again by touch", (await setting(page)).stored === "on" && (await page.getByRole("status").innerText()) === "Saved. This browser now shares usage data.");
    await report(page);
    await page.waitForTimeout(200);
    ok("privacy: switching on starts them, without the wallet address", count(INTEL) === 1 && !JSON.stringify(sent).includes(WALLET), sent);
    const text = await page.locator(".privacy-page").innerText();
    ok("privacy: no storage names, and a way back to the account page", !/defi:|localStorage|consent/i.test(text) && (await page.getByRole("link", { name: "Account & Privacy" }).getAttribute("href")) === "/account/", text);
    // A new kind of report must be named here before a page may send it.
    const NAMED = { profiler_run: /risk profiler/, approvals_scan: /approvals scan/ };
    const scripts = new Set();
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (e.name.endsWith(".html")) for (const m of fs.readFileSync(f, "utf8").matchAll(/<script\b[^>]*\bsrc="(\/assets\/js\/[^"?]+)/g)) scripts.add(m[1]);
      }
    })(H.SITE);
    const kinds = [...new Set([...scripts].flatMap((s) => [...fs.readFileSync(path.join(H.SITE, s), "utf8").matchAll(/DefiIntel\.log\("(\w+)"/g)].map((m) => m[1])))].sort();
    ok("privacy: every report a page can send is named on the page", kinds.length > 0 && kinds.every((k) => NAMED[k] && NAMED[k].test(text)), kinds);
    ok("privacy: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  {
    // Storage that refuses to write must not be reported as saved.
    const { ctx, page } = await privacy(null);
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("blocked", "QuotaExceededError"); }; });
    await page.getByRole("switch", { name: "Share usage data" }).click();
    ok("privacy: a choice the browser refused is not shown as saved", !(await setting(page)).on && /did not save this. Sharing is still off/.test(await page.getByRole("status").innerText()));
    await ctx.close();
  }
  for (const [value, asks] of [["granted", true], ["denied", false]]) {
    // Someone who never opens the privacy page again: the dashboard banner.
    const { ctx, page } = await visit("/dashboard/", { "/api/auth/me": signedIn("free") }, { stored: { [CONSENT]: value, defi_onboarding_state: '{"status":"skipped"}' } });
    await page.waitForFunction(() => window.DefiWallet && window.DefiIntel);
    await page.evaluate((w) => Object.defineProperty(window.DefiWallet, "address", { value: w, configurable: true }), WALLET);
    await page.waitForTimeout(1200);   // the banner looks again every half second
    ok(`dashboard: an old "${value}" ${asks ? "is asked again, because nothing was ever shared" : "stays a refusal"}`, (await page.locator("#defi-consent-banner").isVisible()) === asks);
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
