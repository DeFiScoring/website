"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../../../..");
const harnessPath = path.join(root, "test/browser-harness.cjs");
const capture = process.argv.includes("--capture");
const flowRoute = "/dashboard/flows/";
const tick = "2026-12-22T12:00:00Z";

async function frame(page, name, selector, block = "start") {
  if (!capture) return;
  if (selector) await page.locator(selector).evaluate((element, alignment) => element.scrollIntoView({ block: alignment }), block);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(__dirname, "evidence", name + ".png"), animations: "disabled" });
}

async function waitForFocus(page, id) {
  await page.waitForFunction((target) => document.activeElement.id === target, id);
}

async function field(page, id, value) {
  const input = page.locator("#" + id);
  await input.fill(value);
  await input.dispatchEvent("change");
}

async function withSite(siteDir, browser, caps, run) {
  process.env.SITE_DIR = siteDir;
  delete require.cache[require.resolve(harnessPath)];
  const harness = require(harnessPath);
  const server = await harness.serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sessions = [];
  const api = (url, route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify(url.pathname === "/api/v2/reports/capabilities" ? caps
      : url.pathname === "/api/auth/me" ? { success: true, user: { id: "u_flow_fixture" }, subscription: { tier: "pro" } }
      : url.pathname === "/api/wallets" ? { success: true, wallets: [] } : {}),
  });
  const open = async (route, width, height, { blockStorage = false } = {}) => {
    const result = await harness.newPage(browser, origin, { width, height, api });
    sessions.push(result);
    await result.ctx.addInitScript((blocked) => {
      localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
      if (blocked) {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "defiscoring.pro.handoff") throw new Error("fixture storage block");
          return original.call(this, key, value);
        };
      }
    }, blockStorage);
    result.page.setDefaultTimeout(9000);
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

async function main() {
  const { build } = await import("../../../../scripts/build-site.mjs");
  const { resolveCapabilities } = await import("../../../../assets/js/pro/capabilities.js");
  const caps = resolveCapabilities({ account: { id: "u_flow_fixture", plan: "pro" }, flags: { pro_reports: true } });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "852-flows-"));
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
    console.log(`Chromium ${browser.version()} · fixture-only Worker builds · Pro capability stub`);

    await withSite(on, browser, caps, async (open, harness) => {
      for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
        const page = await open(flowRoute, width, height);
        await page.locator("#pf-flows").waitFor();
        await page.waitForFunction(() => document.getElementById("defi-tier-pill").textContent.trim() === "Pro");
        assert.equal(await page.locator("#pf-flows tbody tr").count(), 11);
        assert.equal(await harness.horizontalOverflow(page), 0, `overflow at ${width}`);
        assert.equal(await page.locator("#pf-timeline").evaluate((el) => el.open), width > 640);
        if (width === 320) await frame(page, "F4-Reflow-320", "#pf-root");
        if (width === 390) await frame(page, "F4-Phone-390", "#pf-root");
        if (width <= 640) await page.locator("#pf-timeline summary").click();
        await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
        assert.ok((await harness.horizontalOverflow(page)) <= 0, `overflow at ${width} with expanded timeline and 200% text`);
        console.log(`PASS ${width}×${height} reflow, timeline and 200% text`);
      }

      const desktop = await open("/dashboard/", 1440, 900);
      await desktop.locator('.defi-sidebar a[href="/dashboard/flows/"]').click();
      await desktop.waitForURL((url) => url.pathname === flowRoute);
      await desktop.waitForFunction(() => document.getElementById("defi-tier-pill").textContent.trim() === "Pro");
      assert.match(await desktop.locator("#pf-range").innerText(), /Incomplete: Base 2026-11-12/);
      assert.equal(await desktop.locator("#pf-chart [data-flow-point]").count(), await desktop.locator("#pf-flows tbody tr").count());
      await frame(desktop, "F4-Desktop-1440", "#pf-timeline");
      await desktop.locator("#pf-table-link").focus();
      await desktop.keyboard.press("Enter");
      await waitForFocus(desktop, "pf-table-h");
      const marker = desktop.getByRole("button", { name: /Swap \(one transaction\).*go to evidence row/ });
      const point = await marker.getAttribute("data-flow-point");
      const manifest = await marker.getAttribute("data-flow-manifest");
      await marker.focus();
      assert.equal(await marker.evaluate((el) => getComputedStyle(el).outlineStyle), "solid");
      await marker.evaluate((el) => { el.dataset.flowManifest = "fixture-stale-revision"; });
      await desktop.keyboard.press("Enter");
      await desktop.waitForFunction(() => document.getElementById("pro-live").textContent.includes("different revision"));
      assert.equal(await marker.evaluate((el) => document.activeElement === el), true);
      await marker.evaluate((el, manifestHash) => { el.dataset.flowManifest = manifestHash; }, manifest);
      await desktop.keyboard.press("Enter");
      const evidence = desktop.locator(`[data-point="${point}"]`);
      assert.equal(await evidence.evaluate((el) => document.activeElement === el), true);
      await desktop.locator(".pf-legs summary").focus();
      await desktop.keyboard.press("Enter");
      assert.match(await desktop.locator(".pf-legs").innerText(), /399\.50.*not member volume/s);
      assert.equal(await desktop.getByRole("button", { name: /Evidence for Swap/ }).count(), 1);
      assert.match(await desktop.locator("#pf-flows").innerText(), /Gave 200 USDC/);
      assert.match(await desktop.locator("#pf-flows").innerText(), /labelled destination does not make this a sale/);
      assert.match(await desktop.locator("#pf-summary").innerText(), /60 USDC, not yet received/);
      assert.doesNotMatch(await desktop.locator("#pf-root").innerText(), /0x[0-9a-f]{40}/i);
      await frame(desktop, "F4-Swap-1440", "#pf-flows tbody tr:has(.pf-legs)", "center");
      await desktop.selectOption("#pf-asset", "ast_eth");
      assert.equal(await desktop.locator("#pf-flows tbody tr").count(), 1);
      assert.match(await desktop.locator("#pf-flows").innerText(), /received 0\.0655 ETH/);
      console.log("PASS Pro navigation, keyboard timeline-to-row, stale selection guard, one 200 USDC swap, 399.50 pool legs, unknown intent and pending bridge");

      const mobile = await open(flowRoute, 390, 844);
      await mobile.getByRole("button", { name: /Evidence for Quarantined/ }).click();
      assert.match(await mobile.locator("#pf-drawer").innerText(), /15 USDC.*Trace coverage missing/s);
      await frame(mobile, "F4-Missing-Evidence-390");
      await mobile.keyboard.press("Escape");
      await mobile.selectOption("#pf-wallet", "wal_a");
      assert.match(await mobile.locator("#pf-membership").innerText(), /version 4 \(2 wallets\), unchanged/);
      assert.match(await mobile.locator("#pf-flows").innerText(), /crosses that wallet's boundary/);
      await mobile.selectOption("#pf-protocol", "sample_dex");
      await field(mobile, "pf-from", "2026-11-08");
      await field(mobile, "pf-to", "2026-11-08");
      assert.equal(await mobile.locator("#pf-flows tbody tr").count(), 2);
      assert.equal(new URL(mobile.url()).searchParams.get("protocol"), "sample_dex");
      const swapEvidence = mobile.getByRole("button", { name: /Evidence for Swap/ });
      await swapEvidence.focus();
      await mobile.keyboard.press("Enter");
      await mobile.locator("#pf-drawer[open]").waitFor();
      assert.match(await mobile.locator("#pf-drawer").innerText(), /Revision rev_2 · Sample DEX/);
      assert.match(await mobile.locator("#pf-drawer").innerText(), /eip155:1:0xswap:1/);
      await waitForFocus(mobile, "pf-drawer-close");
      await frame(mobile, "F4-Receipt-390");
      await mobile.keyboard.press("Escape");
      await mobile.locator("#pf-drawer[open]").waitFor({ state: "hidden" });
      assert.equal(await swapEvidence.evaluate((el) => document.activeElement === el), true);
      assert.equal(new URL(mobile.url()).searchParams.get("from"), "2026-11-08");
      assert.equal(new URL(mobile.url()).searchParams.get("wallet"), "wal_a");

      await mobile.selectOption("#pf-wallet", "wal_b");
      await mobile.selectOption("#pf-protocol", "all");
      await field(mobile, "pf-from", "2026-11-15");
      await field(mobile, "pf-to", "2026-11-15");
      await mobile.click("#pf-compare");
      assert.match(await mobile.locator("#pf-cmp-added").innerText(), /75 USDC.*0xunk:0/);
      assert.match(await mobile.locator("#pf-cmp-removed").innerText(), /70 USDC.*0xunk_old:0/);
      await frame(mobile, "F4-Revision-390", "#pf-cmp-h");
      await mobile.selectOption("#pf-rev", "rev_1");
      assert.match(await mobile.locator("#pf-membership").innerText(), /Superseded revision rev_1/);
      await field(mobile, "pf-from", "2026-12-01");
      assert.match(await mobile.locator("#pf-flows").innerText(), /No flows match/);
      assert.equal(await mobile.locator("#pf-report").isDisabled(), true);
      await frame(mobile, "F4-Empty-390", "#pf-table-h");
      console.log("PASS quarantined receipt, wallet boundary, asset, protocol and date filters, Escape focus return, superseded comparison and empty scope");

      const reportUrl = flowRoute + "?book=bk_sample&wallet=wal_a&from=2026-11-08&to=2026-11-08&protocol=sample_dex";
      const report = await open(reportUrl, 390, 844);
      await report.click("#pf-report");
      await report.waitForURL((url) => url.pathname === "/dashboard/reports/");
      await report.locator("#pr-comp-h").waitFor();
      await report.locator("#pr-preview-btn").click();
      const documentFrame = report.locator("#pr-doc");
      await documentFrame.waitFor();
      const documentHtml = await documentFrame.getAttribute("srcdoc");
      assert.match(documentHtml, /Wallet flows traced to receipts/);
      assert.match(documentHtml, /Book currency USD.*Sample DEX.*2026-11-08.*9 row\(s\) outside.*incomplete: Base/s);
      assert.match(documentHtml, /token units/);
      assert.match(documentHtml, /Fee.*0\.40/s);
      const attachment = report.frameLocator("#pr-doc").getByRole("heading", { name: "Wallet flows traced to receipts" });
      await attachment.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await frame(report, "F4-Report-390", "#pr-doc");
      const notes = report.frameLocator("#pr-doc").getByText("Amounts are token units.", { exact: false });
      await notes.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await frame(report, "F4-Report-Scope-390", "#pr-doc");
      await report.goBack();
      await report.waitForURL((url) => url.pathname + url.search === reportUrl);
      assert.equal(await report.locator("#pf-protocol").inputValue(), "sample_dex");
      assert.equal(await report.locator("#pf-wallet").inputValue(), "wal_a");

      const interrupted = await open(reportUrl, 390, 844, { blockStorage: true });
      await interrupted.click("#pf-report");
      assert.match(await interrupted.locator("#pf-report-status").innerText(), /blocked session storage.*Nothing was saved/);
      assert.equal(await interrupted.evaluate(() => sessionStorage.getItem("defiscoring.pro.handoff")), null);
      assert.equal(new URL(interrupted.url()).searchParams.get("protocol"), "sample_dex");
      await frame(interrupted, "F4-Interrupted-390", "#pf-rep-h");

      const missing = await open(flowRoute + "?book=unknown", 390, 844);
      await missing.locator("#pf-book-unavailable").waitFor();
      assert.equal(await missing.locator("#pf-flows").count(), 0);
      await missing.getByRole("link", { name: "Open the sample book" }).click();
      await missing.locator("#pf-flows").waitFor();
      console.log("PASS report handoff, exact filter return, blocked storage recovery and unknown book return");
    });

    await withSite(off, browser, caps, async (open) => {
      const page = await open(flowRoute, 390, 844);
      await page.getByRole("heading", { name: "Flow preview unavailable" }).waitFor();
      assert.equal(await page.locator("#pf-root").count(), 0);
      assert.equal(await page.locator('.defi-sidebar a[href="/dashboard/flows/"]').count(), 0);
      assert.equal(await page.locator('script[src*="/flows-app.js"]').count(), 0);
      await frame(page, "F4-Flag-Off-390", "#pf-disabled-h");
      await page.getByRole("link", { name: "Return to portfolio" }).click();
      await page.waitForURL((url) => url.pathname === "/dashboard/portfolio/");
      console.log("PASS disabled direct route hides the explorer and returns to portfolio");
    });
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
