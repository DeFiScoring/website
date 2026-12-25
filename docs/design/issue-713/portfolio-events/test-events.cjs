"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../../../..");
const harnessPath = path.join(root, "test/browser-harness.cjs");
const capture = process.argv.includes("--capture");
const tick = "2026-12-22T12:00:00Z";
const portfolio = "/dashboard/portfolio/";
const dossiers = "/dashboard/dossiers/";
const events = dossiers + "#news";

async function frame(page, name, selector) {
  if (!capture) return;
  if (selector) await page.locator(selector).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(__dirname, "evidence", name + ".png"), animations: "disabled" });
}

async function withSite(siteDir, browser, caps, run) {
  process.env.SITE_DIR = siteDir;
  delete require.cache[require.resolve(harnessPath)];
  const harness = require(harnessPath);
  const server = await harness.serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sessions = [];
  const api = (url, route) => {
    assert.doesNotMatch(url.pathname, /inference|assistant|trade|purchase/i);
    const body = {
      "/api/v2/reports/capabilities": caps,
      "/api/auth/me": { success: true, user: { id: "u_incident_fixture" }, subscription: { tier: "pro" } },
      "/api/wallets": { success: true, wallets: [] },
    }[url.pathname] || {};
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  };
  const open = async (route, width, height, blocked = false) => {
    const result = await harness.newPage(browser, origin, { width, height, api });
    sessions.push(result);
    await result.ctx.addInitScript((blockHandoff) => {
      localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
      if (blockHandoff) {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "defiscoring.pro.handoff") throw new Error("fixture storage block");
          return original.call(this, key, value);
        };
      }
    }, blocked);
    result.page.setDefaultTimeout(9000);
    await result.page.clock.setFixedTime(new Date(tick));
    await result.page.emulateMedia({ reducedMotion: "reduce" });
    await result.page.goto(origin + route);
    return result.page;
  };
  try {
    await run(open, harness);
    assert.deepEqual(sessions.flatMap(({ errors }) => errors), []);
  } finally {
    await Promise.allSettled(sessions.map(({ ctx }) => ctx.close()));
    await new Promise((resolve) => server.close(resolve));
  }
}

const outlined = (locator) => locator.evaluate((el) => getComputedStyle(el).outlineStyle === "solid");
const focused = (locator) => locator.evaluate((el) => document.activeElement === el);

async function main() {
  const { build } = await import("../../../../scripts/build-site.mjs");
  const { resolveCapabilities } = await import("../../../../assets/js/pro/capabilities.js");
  const caps = resolveCapabilities({ account: { id: "u_incident_fixture", plan: "pro" }, flags: { pro_reports: true } });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "855-incident-"));
  let browser;
  try {
    const overlay = path.join(tmp, "flags.yml");
    fs.writeFileSync(overlay, "pro_shell: true\npro_reports: true\n");
    const on = path.join(tmp, "on");
    const off = path.join(tmp, "off");
    await build({ target: "worker", out: on, config: `_config.yml,${overlay}`, time: tick });
    await build({ target: "worker", out: off, time: tick });
    const chromiumPath = process.env.CHROMIUM_PATH || (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
    browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox"] });
    console.log(`Chromium ${browser.version()} · local Worker builds · mocked Pro owner`);

    await withSite(on, browser, caps, async (open, harness) => {
      for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
        const page = await open(events, width, height);
        await page.locator("#pd-news-comparison").waitFor();
        await page.waitForFunction(() => document.getElementById("defi-tier-pill").textContent.trim() === "Pro");
        assert.equal(await harness.horizontalOverflow(page), 0, `document overflow at ${width}`);
        if (width === 320) await frame(page, "N3-Reflow-320", "#pd-news-comparison");
        if (width === 390) await frame(page, "N3-Phone-390", "#pd-news-comparison");
        if (width === 1440) await frame(page, "N3-Desktop-1440", "#pd-news-comparison");
        await page.locator("#pd-news-evidence summary").click();
        await page.locator("#panel-news").evaluate((panel) => {
          const elements = [...panel.querySelectorAll("*")];
          const sizes = elements.map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
          elements.forEach((element, i) => { if (Number.isFinite(sizes[i])) element.style.fontSize = `${2 * sizes[i]}px`; });
        });
        assert.equal(await harness.horizontalOverflow(page), 0, `document overflow at ${width} with 200% text`);
        console.log(`PASS ${width}×${height} at normal and 200% text`);
      }

      const desktop = await open(portfolio, 1440, 900);
      await desktop.getByRole("link", { name: "Portfolio events" }).focus();
      await desktop.keyboard.press("Enter");
      await desktop.waitForURL((url) => url.pathname + url.hash === events);
      const newsTab = desktop.getByRole("tab", { name: "News impact" });
      await newsTab.focus();
      await desktop.keyboard.press("Home");
      assert.equal(await desktop.getByRole("tab", { name: "Protocol" }).getAttribute("aria-selected"), "true");
      await desktop.keyboard.press("ArrowLeft");
      assert.equal(await newsTab.getAttribute("aria-selected"), "true");
      assert.equal(await focused(newsTab), true);
      const comparison = desktop.locator("#pd-news-comparison");
      assert.match(await comparison.innerText(), /Unconfirmed figure.*Text withheld.*First observed.*Different time windows/s);
      assert.doesNotMatch(await comparison.innerText(), /Reserves are sufficient/);
      const summary = desktop.locator("#pd-news-evidence summary");
      await summary.focus();
      assert.equal(await outlined(summary), true);
      await desktop.keyboard.press("Enter");
      assert.match(await desktop.locator("#pd-news-evidence").innerText(), /share one disclosure root.*reserve_notice/s);
      assert.match(await desktop.locator("#pd-news-impact").innerText(), /Independent observations: 2.*Wallet A.*Wallet B.*1\.4000 → 1\.3300.*1500\.00 USD.*A rumor never changes/s);
      assert.match(await desktop.locator("#pd-news-correction").innerText(), /corr_1.*2026-12-10T09:00:00Z.*0 inference calls.*Flagged for review.*version itself is unchanged.*Replay revoked.*Permitted result linked/s);
      await frame(desktop, "N3-Impact-1440", "#pd-news-impact");
      await desktop.getByRole("link", { name: "Back to Portfolio" }).click();
      await desktop.waitForURL((url) => url.pathname === portfolio);
      console.log("PASS Portfolio entry, keyboard tabs and source table, grouped disclosure, holdings and correction return");

      const phone = await open(events, 390, 844);
      await frame(phone, "N3-Entry-390", "#pd-news-heading");
      const challenge = phone.getByRole("button", { name: "Challenge this claim" });
      await challenge.focus();
      await phone.keyboard.press("Enter");
      const openDialog = phone.getByRole("dialog", { name: "Challenge this claim" });
      await openDialog.waitFor();
      const submit = openDialog.getByRole("button", { name: "Record local challenge" });
      assert.equal(await focused(submit), true);
      assert.match(await openDialog.innerText(), /Book North.*revision.*2026-12-10T12:00:00Z/s);
      await phone.keyboard.press("Enter");
      assert.match(await openDialog.innerText(), /Local challenge recorded · case-1/);
      await frame(phone, "N3-Challenge-390");
      await phone.keyboard.press("Escape");
      await openDialog.waitFor({ state: "hidden" });
      assert.equal(await focused(challenge), true);
      await phone.keyboard.press("Enter");
      await openDialog.waitFor();
      assert.match(await openDialog.innerText(), /same page|this page/);
      assert.match(await openDialog.innerText(), /case-1/);
      assert.equal(await submit.isVisible(), false);
      await phone.keyboard.press("Escape");
      const governance = phone.locator("#pd-news-correction summary");
      await governance.focus();
      await phone.keyboard.press("Enter");
      assert.match(await phone.locator("#pd-news-correction details").innerText(), /proposed.*voted.*executed/s);
      await frame(phone, "N3-Correction-390", "#pd-news-correction");

      const select = phone.locator("#pd-news-fixture");
      await select.selectOption("removed");
      assert.equal(await focused(select), true);
      assert.match(await phone.locator("#pd-news-comparison").innerText(), /No source/);
      assert.doesNotMatch(await phone.locator("#panel-news").innerText(), /1\.3300|Flagged for review|Reserves are sufficient/);
      await frame(phone, "N3-Missing-390", "#pd-news-comparison");
      await select.selectOption("none");
      assert.match(await phone.locator("#pd-news-state").innerText(), /Monitoring and deterministic reports are unaffected/);
      assert.equal(await phone.locator("#pd-news-report").isDisabled(), true);
      assert.equal(await phone.getByRole("link", { name: "Open Reports" }).isVisible(), true);
      await frame(phone, "N3-Empty-390", "#pd-news-heading");
      console.log("PASS keyboard challenge, local receipt and focus return, no-source state and monitoring fallback");

      const reportScope = dossiers + "?news=onchain#news";
      const report = await open(reportScope, 390, 844);
      await report.locator("#pd-news-report").click();
      await report.waitForURL((url) => url.pathname === "/dashboard/reports/");
      await report.locator("#pr-comp-h").waitFor();
      await report.locator("#pr-preview-btn").click();
      const print = report.locator("#pr-doc");
      await print.waitFor();
      const html = await print.getAttribute("srcdoc");
      assert.match(html, /News and corrections affecting this book.*On-chain redemptions paused/s);
      assert.doesNotMatch(html, /cl_issuer_change|Unconfirmed figure|Synthetic Wire|1\.3300/);
      const heading = report.frameLocator("#pr-doc").getByRole("heading", { name: "News and corrections affecting this book" }).first();
      await heading.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await frame(report, "N3-Report-390", "#pr-doc");
      await report.goBack();
      await report.waitForURL((url) => url.pathname + url.search + url.hash === reportScope);
      assert.equal(await report.locator("#pd-news-fixture").inputValue(), "onchain");

      const interrupted = await open(events, 390, 844, true);
      await interrupted.locator("#pd-news-report").click();
      assert.match(await interrupted.locator("#pd-news-status").innerText(), /blocked session storage.*Nothing was saved/);
      assert.equal(await interrupted.evaluate(() => sessionStorage.getItem("defiscoring.pro.handoff")), null);
      assert.equal(new URL(interrupted.url()).pathname, dossiers);
      await frame(interrupted, "N3-Interrupted-390", "#pd-news-report-actions");
      console.log("PASS local report, exact return URL and blocked-storage recovery");
    });

    await withSite(off, browser, caps, async (open) => {
      const page = await open(events, 390, 844);
      await page.getByRole("heading", { name: "Dossiers preview unavailable" }).waitFor();
      assert.equal(await page.locator("#pd-root").count(), 0);
      assert.equal(await page.locator("script[src*='dossiers-app.js']").count(), 0);
      await frame(page, "N3-Denied-390", "#pd-disabled");
      await page.getByRole("link", { name: "Return to Portfolio" }).click();
      await page.waitForURL((url) => url.pathname === portfolio);
      assert.equal(await page.locator("#port-events").count(), 0);
      console.log("PASS disabled direct route and Portfolio return");
    });
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
