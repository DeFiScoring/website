#!/usr/bin/env node
// Responsive shell (#809) on a flag-on rehearsal build and the default build.
//   PRO_SHELL_SITE=<dir built with pro_shell and pro_reports true>
//   - 390×844: Reports opens in one primary navigation action.
//   - the fixed bar never covers content or the focused element.
//   - 320/360/390/430/768/1440 with 200% text: no document overflow.
//   - default build (_site, flags off): no bar, sidebar has no Reports item.
//
// Locally:
//   bundle exec jekyll build
//   printf 'pro_shell: true\npro_reports: true\n' > /tmp/pro-flags.yml
//   bundle exec jekyll build --config _config.yml,/tmp/pro-flags.yml -d /tmp/site-pro
//   PRO_SHELL_SITE=/tmp/site-pro node test/pro-shell.cjs
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const ON = process.env.PRO_SHELL_SITE;
if (!ON || !fs.existsSync(path.join(ON, "dashboard/index.html"))) { console.error("Set PRO_SHELL_SITE to a flag-on build (see header)."); process.exit(2); }

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d)}`); };
  const caps = await import("../assets/js/pro/capabilities.js");
  const browser = await chromium.launch(require("./browser-harness.cjs").chromiumLaunchOptions());

  async function withSite(dir, fn) {
    process.env.SITE_DIR = dir;
    delete require.cache[require.resolve("./browser-harness.cjs")];
    const H = require("./browser-harness.cjs");
    const server = await H.serve();
    const base = `http://127.0.0.1:${server.address().port}`;
    const api = (u, route) => route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(u.pathname === "/api/v2/reports/capabilities" ? caps.resolveCapabilities({ account: { id: "u1", plan: "pro" } }) : u.pathname === "/api/auth/me" ? { user: { id: "u1" } } : {}) });
    const open = async (url, w, h) => {
      const r = await H.newPage(browser, base, { width: w, height: h, api });
      await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
      await r.page.goto(base + url);
      return r;
    };
    try { await fn({ H, open, base }); } finally { server.close(); }
  }

  await withSite(ON, async ({ H, open, base }) => {
    const { ctx, page } = await open("/dashboard/", 390, 844);
    const link = page.locator(".pro-shell a", { hasText: "Reports" });
    ok("390×844: Reports is a visible primary navigation item", await link.isVisible());
    await link.click();
    await page.waitForURL(/\/dashboard\/reports\/$/);
    await page.waitForSelector("#pro-library h2");
    ok("390×844: one action opens Reports, marked current", (await page.locator('.pro-shell a[aria-current="page"]').innerText()).includes("Reports"));
    const bar = await page.locator(".pro-shell").boundingBox();
    // Tab through the page; no focused element may sit under the bar.
    let covered = null;
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press("Tab");
      const r = await page.evaluate(() => { const e = document.activeElement; if (!e || e.closest(".pro-shell")) return null; e.scrollIntoView({ block: "nearest" }); const b = e.getBoundingClientRect(); return { bottom: b.bottom, tag: e.tagName }; });
      if (r && r.bottom > bar.y + 1) { covered = r; break; }
    }
    ok("fixed bar never covers keyboard focus", covered === null, covered);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const lastBottom = await page.evaluate(() => { const els = [...document.querySelectorAll("#defi-main > *")]; return Math.max(...els.map((e) => e.getBoundingClientRect().bottom)); });
    const padded = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#defi-main")).paddingBottom));
    ok("fixed bar never covers content (main has matching bottom padding)", padded >= bar.height && lastBottom <= bar.y + padded, { padded, bar: bar.height });
    await ctx.close();
    for (const w of [320, 360, 390, 430, 768, 1440]) {
      const r = await open("/dashboard/reports/", w, 900);
      await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      ok(`${w}px, 200% text: no document overflow`, (await H.horizontalOverflow(r.page)) <= 0);
      if (w >= 1024) ok("1440: bar hidden, desktop rail in use", !(await r.page.locator(".pro-shell").isVisible()));
      await r.ctx.close();
    }
    // #817 plan comparison (flag on)
    for (const w of [320, 360]) {
      const r = await open("/pricing/#reports", w, 800);
      await r.page.waitForSelector("#pr-reports-table table");
      const txt = await r.page.locator("#pr-reports-table").innerText();
      ok(`${w}px pricing: reports comparison present, full Enterprise label, no overflow`, /\bEnterprise\b/i.test(txt) && (await H.horizontalOverflow(r.page)) <= 0);
      if (w === 320) {
        const plans = (await import("../assets/js/pro/plans.js")).comparisonRows();
        const rows = await r.page.locator("#pr-reports-table tbody tr").evaluateAll((trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent.trim())));
        const label = (v) => (v === "included" ? "✓ Included" : v === "separate" ? "Separate permission" : "—");
        ok("pricing table equals the capability contract cell for cell", rows.length === plans.rows.length && plans.rows.every((pr, i) => rows[i][0] === pr.label && plans.plans.every((p, j) => rows[i][j + 1] === label(pr.cells[p.id]))));
        ok("pricing: personal PDF/CSV/JSON explicit Pro benefits", /Personal reports: create, save, PDF, CSV and JSON export/.test(await r.page.locator(".pr-compare__table").first().innerText()));
      }
      await r.ctx.close();
    }
    // #820 trust center
    {
      const r = await open("/trust/", 390, 844);
      await r.page.waitForFunction(() => !/Checking/.test(document.getElementById("tc-rows").textContent));
      const t = await r.page.locator("#tc-rows").innerText();
      ok("trust: no health evidence → every component Unknown, none Operational", !/Operational/.test(t) && (t.match(/Unknown/g) || []).length === 6);
      ok("trust: current scores paused banner shown when feeds lack evidence", /Current scores are paused/.test(await r.page.locator("#tc-banner").innerText()));
      await r.ctx.route("**/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
      await r.page.getByRole("button", { name: "Check again" }).click();
      await r.page.waitForFunction(() => /Operational/.test(document.getElementById("tc-rows").textContent));
      const t2 = await r.page.locator("#tc-rows").innerText();
      ok("trust: healthy site with no feed evidence → site Operational, feeds Unknown", /Website\s+Operational/.test(t2) && /Price feeds\s+Unknown/.test(t2));
      ok("trust: no private scope on the page", !/0x[0-9a-f]{6}|book|wallet address/i.test(await r.page.locator(".tc").innerText()));
      ok("trust: keyboard reaches the retry control", await (async () => { for (let i = 0; i < 40; i++) { await r.page.keyboard.press("Tab"); if (await r.page.evaluate(() => document.activeElement?.id === "tc-retry")) return true; } return false; })());
      await r.ctx.close();
    }
    // #743: portfolio → "Create a report" → a draft over those holdings.
    {
      const W = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
      const PORT = { success: true, address: W, wallet: W, fiat: "USD", updatedAt: "2026-12-16T10:00:00Z",
        positions: [
          { name: "Native ETH", chain: "Ethereum", chainId: "eth", amount: 1.5, symbol: "ETH", value_usd: 3000.1, price_status: "priced", contract: "native" },
          { name: "FOO", chain: "Base", chainId: "base", amount: 10, symbol: "FOO", value_usd: null, price_status: "unpriced", contract: "0xb" }],
        chainSummaries: [{ chain: "arb", chainName: "Arbitrum", error: "alchemy: 429" }] };
      const r = await H.newPage(browser, base, { width: 390, height: 844, api: (u, route) => route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify(u.pathname === "/api/portfolio" ? PORT : u.pathname === "/api/v2/reports/capabilities" ? caps.resolveCapabilities({ account: { id: "u1", plan: "pro" } })
          : u.pathname === "/api/auth/me" ? { success: true, user: { id: "u1", primary_wallet: W } }
          : u.pathname === "/api/wallets" ? { success: true, wallets: [{ wallet_address: W, is_primary: true }] } : {}) }) });
      await r.ctx.addInitScript((w) => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); localStorage.setItem("defi.wallet", w); } catch (_) {} }, W);
      await r.page.goto(base + "/dashboard/portfolio/");
      const btn = r.page.locator("#port-report-link");
      await btn.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      ok("portfolio: 'Create a report' appears once holdings load", await btn.isVisible());
      ok("portfolio: it says what the report will list as not assessed or excluded",
        /1 unpriced holding.*not assessed/.test(await r.page.locator("#port-report-note").innerText()) && /1 chain.*excluded/.test(await r.page.locator("#port-report-note").innerText()));
      await btn.click();
      await r.page.waitForURL(/\/dashboard\/reports\/$/);
      await r.page.waitForSelector("#pr-comp-h", { timeout: 10000 }).catch(() => {});
      const comp = await r.page.locator("#pro-reports").innerText().catch(() => "");
      ok("reports: the draft starts from the portfolio, not the sample, and ?from= is dropped",
        !/sample/i.test(comp.split("\n").find((l) => /Cutoff/.test(l)) || "sample") && /2026-12-16/.test(comp) && !/from=/.test(r.page.url()), comp.slice(0, 300));
      ok("reports: the hand-off is read once", await r.page.evaluate(() => sessionStorage.getItem("defiscoring.pro.handoff")) === null);
      ok("reports: the wallet address is not on the page", !comp.toLowerCase().includes(W));
      // A late response for a wallet that is no longer selected is not offered.
      await r.page.goto(base + "/dashboard/portfolio/");
      await btn.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      await r.page.evaluate(() => document.dispatchEvent(new CustomEvent("defi:portfolio-loaded", { detail: { address: "0x0000000000000000000000000000000000000001", positions: [{ chainId: "eth", symbol: "X", amount: 1, value_usd: 1 }] } })));
      ok("portfolio: a stale response for another wallet hides the report link", await btn.isHidden());
      await r.page.goto(base + "/dashboard/reports/?from=portfolio");
      await r.page.waitForSelector("#pr-handoff-missing", { timeout: 10000 }).catch(() => {});
      ok("reports: a stale ?from= link says the data is gone instead of starting on sample data",
        await r.page.locator("#pr-handoff-missing").isVisible() && (await r.page.locator("#pr-comp-h").count()) === 0);
      await r.ctx.close();
    }
    const s = await open("/dashboard/", 320, 568);
    const first = await s.page.evaluate(() => {
      const el = [...document.querySelectorAll("#defi-main a, #defi-main button")].find((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== "hidden"; });
      if (!el) return null; const b = el.getBoundingClientRect(); return { y: b.y, height: b.height, text: el.textContent.trim().slice(0, 40) };
    });
    ok("320×568: first action visible above the bar", first && first.y + first.height <= 568 - 56, first);
    await s.ctx.close();
  });

  const DEF = path.join(__dirname, "..", "_site");
  await withSite(DEF, async ({ open }) => {
    const { ctx, page } = await open("/dashboard/", 390, 844);
    ok("flag off: no shell bar, legacy layout unchanged", (await page.locator(".pro-shell").count()) === 0);
    ok("flag off: no report link on the portfolio page", await (async () => { const p = await open("/dashboard/portfolio/", 390, 844); const n = await p.page.locator("#port-report").count(); await p.ctx.close(); return n === 0; })());
    ok("flag off: no Reports item in the sidebar", (await page.locator('.defi-sidebar a[href="/dashboard/reports/"]').count()) === 0);
    const pr = await open("/pricing/", 390, 844);
    ok("flag off: pricing page keeps today's rows, no reports comparison", (await pr.page.locator("#pr-reports-table").count()) === 0 && /PDF report export/.test(await pr.page.locator(".pr-compare__table").innerText()));
    await pr.ctx.close();
    await ctx.close();
  });

  await browser.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\npro-shell: ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
