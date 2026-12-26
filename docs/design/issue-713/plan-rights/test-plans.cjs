"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../../../..");
const harnessPath = path.join(root, "test/browser-harness.cjs");
const capture = process.argv.includes("--capture");
const tick = "2026-12-15T12:02:00Z";
const usage = "/dashboard/usage/";
const pricing = "/pricing/#reports";

async function frame(page, name, selector) {
  if (!capture) return;
  if (selector) await page.locator(selector).evaluate((node) => node.scrollIntoView({ block: "start" }));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(__dirname, "evidence", name + ".png"), animations: "disabled" });
}

async function withSite(siteDir, browser, capabilities, run) {
  process.env.SITE_DIR = siteDir;
  delete require.cache[require.resolve(harnessPath)];
  const harness = require(harnessPath);
  const server = await harness.serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sessions = [];
  const calls = [];
  const open = async (route, width, height) => {
    const api = (url, reply) => {
      calls.push(url.pathname);
      const body = {
        "/api/v2/reports/capabilities": capabilities(),
        "/api/auth/me": { success: true, user: { id: "u_plan_fixture" }, subscription: { tier: "pro" } },
        "/api/wallets": { success: true, wallets: [] },
      }[url.pathname] || {};
      return reply.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    };
    const result = await harness.newPage(browser, origin, { width, height, api });
    sessions.push(result);
    await result.ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
    result.page.setDefaultTimeout(9000);
    await result.page.clock.setFixedTime(new Date(tick));
    await result.page.emulateMedia({ reducedMotion: "reduce" });
    await result.page.goto(origin + route);
    return result.page;
  };
  try {
    await run(open, harness);
    assert.deepEqual(sessions.flatMap(({ errors }) => errors), []);
    assert.ok(!calls.some((name) => /checkout|billing|inference|specialist|workers-ai|explain/i.test(name)), calls.join(", "));
  } finally {
    await Promise.allSettled(sessions.map(({ ctx }) => ctx.close()));
    await new Promise((resolve) => server.close(resolve));
  }
}

async function focusWithin(locator) {
  return locator.evaluate((node) => node === document.activeElement || node.contains(document.activeElement));
}

async function main() {
  const { build } = await import("../../../../scripts/build-site.mjs");
  const { resolveCapabilities } = await import("../../../../assets/js/pro/capabilities.js");
  const capabilities = () => resolveCapabilities({ account: { id: "u_plan_fixture", plan: "pro", ai_balance_nano: 0, reviewer_seat: false }, flags: { pro_reports: true } });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "856-plan-"));
  let browser;
  try {
    const paths = {};
    for (const [name, flags] of Object.entries({ on: "pro_shell: true\npro_reports: true\n", usageOnly: "pro_shell: true\n", off: "{}\n" })) {
      const overlay = path.join(tmp, name + ".yml");
      fs.writeFileSync(overlay, flags);
      paths[name] = path.join(tmp, name);
      await build({ target: "worker", out: paths[name], config: `_config.yml,${overlay}`, time: tick });
    }
    const binary = process.env.CHROMIUM_PATH || (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
    browser = await chromium.launch({ executablePath: binary, args: ["--no-sandbox"] });
    console.log(`Chromium ${browser.version()} · local Worker builds · mocked solo Pro owner`);

    await withSite(paths.on, browser, capabilities, async (open, harness) => {
      for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
        const page = await open(usage, width, height);
        await page.waitForFunction(() => document.getElementById("defi-tier-pill").textContent.trim() === "Pro");
        await page.locator("#pu-plan-lead").waitFor();
        assert.equal(await harness.horizontalOverflow(page), 0, `overflow at ${width}`);
        if (width === 320) await frame(page, "U1-Reflow-320", "#pu-plan");
        if (width === 390) await frame(page, "U1-Phone-390", "#pu-plan");
        if (width === 1440) await frame(page, "U1-Desktop-1440", "#pu-plan");
        await page.locator("#pu-rights-details summary").click();
        await page.selectOption("#pu-transition", "pro");
        await page.locator("#pu-plan, #pu-capacity").evaluateAll((sections) => {
          const elements = sections.flatMap((section) => [...section.querySelectorAll("*")]);
          const sizes = elements.map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
          elements.forEach((element, i) => { if (Number.isFinite(sizes[i])) element.style.fontSize = `${2 * sizes[i]}px`; });
        });
        assert.equal(await harness.horizontalOverflow(page), 0, `overflow at ${width} with 200% panel text`);
        console.log(`PASS ${width}×${height}, normal and 200% plan text`);
      }

      const desktop = await open("/dashboard/", 1440, 900);
      const nav = desktop.locator('.defi-sidebar a[href="/dashboard/usage/"]');
      await nav.focus();
      await desktop.keyboard.press("Enter");
      await desktop.waitForURL((url) => url.pathname === usage);
      assert.match(await desktop.locator("#pu-plan-limits").innerText(), /USD 15 per month.*Linked limit.*3.*Watched limit.*50.*20 per day/s);
      assert.match(await desktop.locator("#pu-invoice-boundary").innerText(), /Checkout is unresolved.*Provider payments are disabled/);
      const summary = desktop.locator("#pu-rights-details summary");
      await summary.focus();
      await desktop.keyboard.press("Enter");
      assert.equal(await summary.evaluate((el) => getComputedStyle(el).outlineStyle), "solid");
      const rights = desktop.locator("#pu-rights");
      assert.match(await rights.innerText(), /Daily AI explanation.*Daily allowance.*Hosted AI review.*Hosted AI \(metered\)/s);
      const account = desktop.locator("#pu-account");
      for (const kind of ["free", "expired", "restricted", "organization", "plus", "pro"]) {
        await account.selectOption(kind);
        assert.match(await rights.locator("tr").filter({ hasText: "Anonymous public export" }).innerText(), /without signing in/);
        assert.match(await rights.locator("tr").filter({ hasText: "Export a report as PDF" }).innerText(),
          ["organization", "plus", "pro"].includes(kind) ? /Nothing metered/ : /Unavailable/);
      }

      const phone = await open(usage + "?change=pro", 390, 844);
      const form = phone.locator("#pu-capacity-form");
      await phone.locator("#pu-capacity-apply").focus();
      await phone.keyboard.press("Enter");
      assert.equal(await phone.locator("#pu-capacity-result").isVisible(), false);
      assert.match(await phone.locator("#pu-selection-status").innerText(), /Select exactly 3.*No changes/);
      assert.equal(await focusWithin(form.locator("input").first()), true);
      await frame(phone, "U1-Selection-390", "#pu-selection-status");
      for (const name of ["Wallet 01", "Wallet 04", "Wallet 06"]) {
        const wallet = form.getByRole("checkbox", { name, exact: true });
        await wallet.focus();
        await phone.keyboard.press("Space");
        assert.equal(await wallet.isChecked(), true);
      }
      await phone.locator("#pu-capacity-apply").press("Enter");
      const result = phone.locator("#pu-capacity-result");
      assert.equal(await focusWithin(result), true);
      assert.match(await result.innerText(), /Active links \(3\).*Wallet 01, Wallet 04, Wallet 06.*Inactive links \(7\).*50 active · 10 paused.*Wallet 08 review · Paused.*Watch 56 review · Paused/s);
      await frame(phone, "U1-Downgrade-390", "#pu-capacity-result");
      await phone.selectOption("#pu-transition", "plus");
      await phone.locator("#pu-capacity-apply").click();
      assert.match(await result.innerText(), /Active links \(10\).*Inactive links \(0\).*60 active · 0 paused/s);
      await phone.selectOption("#pu-transition", "expired");
      await form.getByRole("checkbox", { name: "Wallet 08", exact: true }).check();
      await phone.locator("#pu-capacity-apply").click();
      assert.match(await result.innerText(), /Active links \(1\).*Wallet 08.*Inactive links \(9\).*5 active · 55 paused/s);
      console.log("PASS keyboard entry and plan rights, renewal, explicit downgrade selection, separate watched capacity and cancellation");

      const zeroScope = usage + "?scenario=none";
      const report = await open(zeroScope, 390, 844);
      assert.match(await report.locator("#pu-plan-lead").innerText(), /zero hosted balance and no reviewer seat/);
      assert.match(await report.locator("#pu-quote-warn").innerText(), /USD 0(?:\.0)? of AI allowance left/);
      assert.equal(await report.locator("#pu-hosted-opt-in").isDisabled(), true);
      assert.equal(await report.locator("#pu-accept").getAttribute("aria-disabled"), "true");
      await report.locator("#pu-included").click();
      assert.match(await report.locator("#pu-quote-status").innerText(), /no model call and no charge/);
      assert.equal(await report.locator("#pu-rcpt").isVisible(), false);
      await frame(report, "U1-Zero-390", "#pu-quote-h");
      await report.getByRole("link", { name: "Open Reports" }).click();
      await report.waitForURL((url) => url.pathname === "/dashboard/reports/");
      await report.locator('[data-template="personal_risk_review"]').click();
      await report.locator("#pr-preview-btn").click();
      const print = report.locator("#pr-doc");
      await print.waitFor();
      await report.frameLocator("#pr-doc").locator("body").evaluate(() => {
        window.print = () => { window.parent.document.body.dataset.samplePrintRequested = "true"; };
      });
      await report.locator('[data-export="pdf"]').click();
      assert.equal(await report.locator("body").getAttribute("data-sample-print-requested"), "true");
      await report.locator("#pr-save").click();
      assert.match(await report.locator("#pr-save-status").innerText(), /Saved on this device/);
      for (const fmt of ["csv", "json"]) {
        const [file] = await Promise.all([report.waitForEvent("download"), report.locator(`[data-export="${fmt}"]`).click()]);
        const text = fs.readFileSync(await file.path(), "utf8");
        assert.ok(text.length > 100, fmt);
        if (fmt === "json") assert.ok(JSON.parse(text).revision_digest);
        else assert.match(text, /record_type/);
      }
      await frame(report, "U1-Report-390", "#pro-preview");
      await report.locator("#pr-close").click();
      await report.locator("[data-open]").click();
      await report.locator("#pr-comp-h").waitFor();
      await report.goBack(); // an open report closes to the library first (#776)
      await report.locator("#pr-comp-h").waitFor({ state: "hidden" });
      await report.goBack();
      await report.waitForURL((url) => url.pathname + url.search === zeroScope);
      assert.equal(await report.locator("#pu-scenario").inputValue(), "none");
      console.log("PASS zero-balance calculation, mock PDF print request, saved and reopened report, CSV/JSON downloads and exact Back");

      const viewer = await open(usage + "?scenario=viewer", 390, 844);
      assert.match(await viewer.locator("#pu-stm").innerText(), /Only the payer and finance can see charges/);
      assert.equal(await viewer.locator("#pu-hosted").isVisible(), false);
      assert.equal(await viewer.locator("#pu-recurring").isVisible(), false);
      await frame(viewer, "U1-Restricted-390", "#pu-stm-h");

      const comparison = await open(pricing, 320, 568);
      await comparison.locator("#pr-two-table table").waitFor();
      await comparison.selectOption("#pr-two-a", "pro");
      await comparison.selectOption("#pr-two-b", "plus");
      const two = comparison.locator("#pr-two-table");
      assert.match(await two.innerText(), /Pro.*Plus.*Personal PDF export/s);
      const fit = await two.evaluate((el) => el.scrollWidth <= el.clientWidth);
      assert.equal(fit, true);
      await comparison.locator("#pr-two").evaluate((el) => { el.scrollIntoView({ block: "start" }); window.scrollBy(0, -76); });
      await frame(comparison, "U1-Two-Plans-320");
      console.log("PASS report viewer denial and two-plan comparison at 320px");
    });

    await withSite(paths.usageOnly, browser, capabilities, async (open) => {
      const page = await open(usage, 390, 844);
      assert.match(await page.locator("#pu-plan-lead").innerText(), /solo Pro reports preview is disabled/);
      assert.equal(await page.locator("#pu-plan-reports").count(), 0);
      console.log("PASS usage-only build preserves separate report preview gate");
    });

    await withSite(paths.off, browser, capabilities, async (open) => {
      const page = await open(usage, 390, 844);
      await page.getByRole("heading", { name: "Usage and AI costs are not available yet" }).waitFor();
      assert.equal(await page.locator("#pu-root").count(), 0);
      assert.equal(await page.locator("script[src*='usage-app.js']").count(), 0);
      await frame(page, "U1-Denied-390", "#pu-disabled");
      await page.getByRole("link", { name: "Return to Dashboard" }).click();
      await page.waitForURL((url) => url.pathname === "/dashboard/");
      assert.equal(await page.locator('.defi-sidebar a[href="/dashboard/usage/"]').count(), 0);
      const legacy = await open(pricing, 390, 844);
      assert.equal(await legacy.locator("#pr-reports-table").count(), 0);
      const pdf = legacy.getByRole("row").filter({ hasText: "PDF report export" }).first();
      assert.equal(await pdf.locator('[data-tier-label="Pro"]').innerText(), "—");
      assert.equal(await pdf.locator('[data-tier-label="Plus"]').innerText(), "✓");
      console.log("PASS disabled direct route, Dashboard return and current Plus PDF pricing row");
    });
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
