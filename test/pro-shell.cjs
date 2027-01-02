#!/usr/bin/env node
// Responsive shell (#809) on a flag-on rehearsal build and the default build.
//   PRO_SHELL_SITE=<dir built with pro_shell and pro_reports true>
//   - 390×844: Reports opens in one primary navigation action.
//   - the fixed bar never covers content or the focused element.
//   - 320/360/390/430/768/1440 with 200% text: no document overflow.
//   - default build (_site, flags off): no bar, sidebar has no Reports item.
//
// Locally:
//   node scripts/build-site.mjs --target worker --out _site
//   printf 'pro_shell: true\npro_reports: true\n' > /tmp/pro-flags.yml
//   node scripts/build-site.mjs --target worker --config _config.yml,/tmp/pro-flags.yml --out /tmp/site-pro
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
      body: JSON.stringify(u.pathname === "/api/v2/reports/capabilities" ? caps.resolveCapabilities({ account: { id: "u1", plan: "pro" }, flags: { pro_reports: true } }) : u.pathname === "/api/auth/me" ? { user: { id: "u1" } } : {}) });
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
    const lastBottom = await page.evaluate(() => { const els = [...document.querySelectorAll("#defi-main > *, .defi-column > *")]; return Math.max(...els.map((e) => e.getBoundingClientRect().bottom)); });
    const padded = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".defi-column")).paddingBottom));
    ok("fixed bar never covers content (its column has matching bottom padding)", padded >= bar.height && lastBottom <= bar.y + padded, { padded, bar: bar.height });
    await ctx.close();
    // Every label in the bar is the title of the page it opens; More is the menu, and the only one.
    for (const w of [320, 390]) {
      const r = await open("/dashboard/", w, 844), P = r.page;
      const more = P.locator(".pro-shell button"), state = () => P.evaluate(() => ({ open: document.body.classList.contains("defi-sidebar-open"), more: document.querySelector(".pro-shell button").getAttribute("aria-expanded"), inside: document.getElementById("defi-sidebar").contains(document.activeElement), focus: document.activeElement.textContent.trim() }));
      ok(`${w}px: More is the only menu control`, (await more.innerText()).trim() === "More" && await more.isVisible() && !(await P.locator(".defi-hamburger").isVisible()));
      const cut = await P.locator(".pro-shell span").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth && getComputedStyle(e).display !== "inline" || e.getBoundingClientRect().right > innerWidth).length);
      const sizes = await P.locator(".pro-shell a, .pro-shell button").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).every((b) => b.height >= 44 && b.width >= 44));
      ok(`${w}px: the bar's labels fit and its targets are at least 44px`, cut === 0 && sizes, cut);
      await more.focus(); await P.keyboard.press("Enter");
      const opened = await state();
      ok(`${w}px: More opens the sidebar and focus moves into it`, opened.open && opened.more === "true" && opened.inside, opened);
      await P.waitForTimeout(300);
      ok(`${w}px: the open sidebar lies above the bar`, await P.evaluate(() => { const b = document.querySelector(".pro-shell").getBoundingClientRect(); return !!document.elementFromPoint(20, b.top + 10).closest("#defi-sidebar"); }));
      await P.keyboard.press("Escape");
      const closed = await state();
      ok(`${w}px: Escape closes it and focus returns to More`, !closed.open && closed.more === "false" && closed.focus === "More", closed);
      const items = await P.locator(".pro-shell a").evaluateAll((as) => as.map((a) => [a.textContent.trim(), a.getAttribute("href")]));
      ok(`${w}px: Alerts opens the alerts page, not the sample inbox`, items.some(([t, h]) => t === "Alerts" && h === "/dashboard/alerts/") && !items.some(([, h]) => /inbox/.test(h)), items);
      for (const [label, href] of items) {
        await P.goto(base + href);
        ok(`${w}px: "${label}" opens a page with that title, marked current`, (await P.locator("h1").innerText()).trim() === label && (await P.locator('.pro-shell [aria-current="page"]').innerText()).replace(/\s+/g, " ").trim() === label);
      }
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/", 768, 900);
      ok("768px: the sidebar is on screen, so the bar has no More", await r.page.locator("#defi-sidebar").isVisible() && await r.page.locator(".pro-shell").isVisible() && !(await r.page.locator(".pro-shell button").isVisible()));
      const groups = await r.page.locator(".defi-sidebar__group").evaluateAll((gs) => Object.fromEntries(gs.map((g) => [g.querySelector(".defi-sidebar__group-label").textContent.trim(), [...g.querySelectorAll("a")].map((a) => a.getAttribute("href"))])));
      ok("sidebar: the sample pages stand apart in Preview, none among the wallet pages", ["inbox", "workspace", "dossiers", "flows", "usage"].every((x) => groups.Preview?.includes(`/dashboard/${x}/`) && !groups["Wallet Scoring"].includes(`/dashboard/${x}/`)), groups);
      await r.ctx.close();
    }
    // Sample pages: tagged, in plain words, and the review controls need ?review=1.
    {
      const RAW = /\d{4}-\d{2}-\d{2}T|\b(no_price|market_not_covered|hf_below|ltv_above|stale_source|deployment[ _]not[ _]admitted|suppressed_quiet_hours|eoa)\b|\bHF \d|undefined|NaN|\[object/;
      const controls = "#pi-outage, #pv-fixture, #tab-admin, #pd-scn, #pp-fixture, #pp-new, [data-try], #pu-scenario, #pu-account";
      for (const [u, n] of [["inbox", 2], ["workspace", 8], ["usage", 2]]) {
        const r = await open(`/dashboard/${u}/`, 390, 844), P = r.page;
        await P.waitForLoadState("networkidle");
        const seen = [];
        for (const t of [null, ...await P.locator('[role="tab"]:visible').all()]) {
          if (t) await t.click();
          for (const b of await P.locator("[data-open]:visible, [data-case]:visible").all()) await b.click().catch(() => {});
          seen.push(await P.locator(".pw").innerText());
        }
        const shown = await P.locator(controls).evaluateAll((els) => els.filter((e) => e.getClientRects().length).map((e) => e.id || "data-try"));
        ok(`${u}: tagged Sample, no review control, no stored code or raw time`, /sample/i.test(await P.locator(".pr-sample").first().innerText()) && !shown.length && !RAW.test(seen.join("\n")), [shown, seen.join("\n").match(RAW)]);
        await P.goto(base + `/dashboard/${u}/?review=1`);
        await P.waitForLoadState("networkidle");
        ok(`${u}: ?review=1 brings the review controls back`, (await P.locator(controls).evaluateAll((els) => els.length)) >= n);
        await r.ctx.close();
      }
      const r = await open("/dashboard/workspace/#admin/U192", 390, 844);
      ok("workspace: a staff link without ?review=1 opens the first tab", await r.page.locator("#panel-scope").isVisible() && !(await r.page.locator("#panel-admin").isVisible()) && !r.errors.length, r.errors);
      await r.ctx.close();
    }
    for (const w of [320, 360, 390, 430, 768, 1440]) {
      const r = await open("/dashboard/reports/", w, 900);
      await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      ok(`${w}px, 200% text: no document overflow`, (await H.horizontalOverflow(r.page)) <= 0);
      if (w >= 1024) ok("1440: bar hidden, desktop rail in use", !(await r.page.locator(".pro-shell").isVisible()));
      await r.ctx.close();
    }
    // #809: the sample portfolio on the signed-out Overview.
    for (const [w, h] of [[320, 568], [390, 844], [768, 1024], [1440, 900], [640, 400]]) {
      const r = await H.newPage(browser, base, { width: w, height: h, api: (u, route) => route.fulfill({ status: 401, contentType: "application/json", body: '{"success":false,"error":"not_authenticated"}' }) });
      await r.ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
      await r.page.goto(base + "/dashboard/");
      await r.page.waitForSelector("#pp-sample li");
      const t = await r.page.locator(".pp").innerText();
      ok(`${w}px signed out: the sample is labelled simulated, with its coverage and date`, /simulated data, not a real wallet/.test(t) && /1 of 3 assessed, as of 2026-12-01/.test(t), t);
      const items = await r.page.locator("#pp-sample li").allInnerTexts();
      ok(`${w}px signed out: an unpriced and an uncovered position say why, with no figure and no zero`, items.length === 3 && /Value \$12,500 · Health factor 1\.25 · Loan to value 64%/.test(items[0]) && /No price/.test(items[1]) && /not covered/.test(items[2]) && !/\d/.test(items[1] + items[2]), items);
      ok(`${w}px signed out: no document overflow, no script error`, (await H.horizontalOverflow(r.page)) <= 0 && !r.errors.length, r.errors);
      ok(`${w}px signed out: nothing in the sample is cut off`, await r.page.locator(".pp, .pp *").evaluateAll((es) => es.every((e) => e.getBoundingClientRect().right <= innerWidth && e.scrollWidth <= Math.ceil(e.clientWidth || e.scrollWidth))));
      const links = r.page.locator(".pp a");
      await links.first().focus();
      ok(`${w}px signed out: its links are at least 24px high and show focus`, (await links.evaluateAll((as) => as.every((a) => a.getBoundingClientRect().height >= 24))) && (await links.first().evaluate((a) => getComputedStyle(a).outlineStyle)) !== "none");
      if (w === 390) {
        await r.page.keyboard.press("Enter");
        await r.page.waitForSelector("#pro-library, .pr-empty, #pro-app", { timeout: 10000 }).catch(() => {});
        ok("390px signed out: the sample's first link opens Reports with the keyboard", /\/dashboard\/reports\/$/.test(r.page.url()), r.page.url());
        await r.page.goBack();
        await r.page.waitForSelector("#pp-sample li");
        ok("390px signed out: Back returns to the sample", /\/dashboard\/$/.test(r.page.url()));
      }
      await r.ctx.close();
    }
    {
      const W = "0x" + "ab".repeat(20);
      const r = await H.newPage(browser, base, { width: 390, height: 844, api: (u, route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(u.pathname === "/api/auth/me" ? { success: true, user: { id: 1, primary_wallet: W } } : u.pathname === "/api/wallets" ? { success: true, wallets: [{ wallet_address: W, is_primary: 1 }] } : {}) }) });
      await r.ctx.addInitScript((a) => { localStorage.setItem("defi.wallet", a); localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); }, W);
      await r.page.goto(base + "/dashboard/");
      await r.page.waitForSelector("#defi-home-grid", { state: "visible" });
      ok("with a wallet: the sample is gone", !(await r.page.locator(".pp").isVisible()));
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
      // Two-plan comparison (#817, S04): fits the phone width without its own horizontal scroll.
      await r.page.waitForSelector("#pr-two-table table");
      const fit = await r.page.evaluate(() => { const t = document.querySelector("#pr-two-table table"); const box = document.getElementById("pr-two"); return { t: t.getBoundingClientRect().right, box: box.getBoundingClientRect().right, vw: document.documentElement.clientWidth, heads: [...t.querySelectorAll("thead th")].map((h) => h.textContent.trim()),
        // A word split across lines (e.g. "Enterpri|se") shows as a cell whose content is wider than the cell.
        split: [...t.querySelectorAll("thead th, tbody th, tbody td")].flatMap((c) => {
          const out = [];
          for (const n of [...c.childNodes].filter((x) => x.nodeType === 3)) {
            for (const m of n.data.matchAll(/\S+/g)) {
              const rg = document.createRange(); rg.setStart(n, m.index); rg.setEnd(n, m.index + m[0].length);
              const lines = new Set([...rg.getClientRects()].map((q) => Math.round(q.top)));
              if (lines.size > 1 || c.scrollWidth > c.clientWidth + 1) out.push(m[0]);
            }
          }
          return out;
        }) }; });
      ok(`${w}px pricing: two-plan comparison fits (no scroll), full Enterprise label`, fit.t <= fit.box + 0.5 && fit.box <= fit.vw && fit.heads[1] === "Pro" && fit.heads[2] === "Enterprise" && fit.split.length === 0, fit);
      if (w === 320) {
        await r.page.selectOption("#pr-two-a", "free"); await r.page.selectOption("#pr-two-b", "plus");
        const two = await r.page.locator("#pr-two-table tbody tr").evaluateAll((trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent.trim())));
        const t2 = (await import("../assets/js/pro/plans.js")).comparisonRows(["free", "plus"]);
        const label2 = (v) => (v === "included" ? "✓ Included" : v === "separate" ? "Separate permission" : "—");
        ok("pricing: changing the pair re-renders Free vs Plus from the contract", two.length === t2.rows.length && t2.rows.every((pr, i) => two[i][1] === label2(pr.cells.free) && two[i][2] === label2(pr.cells.plus)));
        ok("pricing: reports-use-no-AI statement shown beside the comparison", /Reports are built without AI/.test(await r.page.locator("#pr-reports-ai").innerText()));
      }
      await r.ctx.close();
    }
    // #820 trust center
    {
      const r = await open("/trust/", 390, 844);
      await r.page.waitForFunction(() => !/Checking/.test(document.getElementById("tc-rows").textContent));
      const t = await r.page.locator("#tc-rows").innerText();
      ok("trust: no health evidence → every component Unknown, none Operational", !/Operational/.test(t) && (t.match(/Unknown/g) || []).length === 6);
      const tb = await r.page.locator("#tc-banner").innerText();
      ok("trust: with no feed evidence the banner says so, and does not claim a pause", /no current health evidence/.test(tb) && !/paused/i.test(tb), tb);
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
        chainSummaries: [{ chain: "arb", chainName: "Arbitrum", error: "moralis: 429" }] };
      const r = await H.newPage(browser, base, { width: 390, height: 844, api: (u, route) => route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify(u.pathname === "/api/portfolio" ? PORT : u.pathname === "/api/v2/reports/capabilities" ? caps.resolveCapabilities({ account: { id: "u1", plan: "pro" }, flags: { pro_reports: true } })
          : u.pathname === "/api/auth/me" ? { success: true, user: { id: "u1", primary_wallet: W } }
          : u.pathname === "/api/wallets" ? { success: true, wallets: [{ wallet_address: W, is_primary: true }] } : {}) }) });
      await r.ctx.addInitScript((w) => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); localStorage.setItem("defi.wallet", w); } catch (_) {} }, W);
      const from809 = "/dashboard/portfolio/?chain=base";
      await r.page.goto(base + from809);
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
      // #777: the holdings are days old. The dated mode or a refresh through the portfolio page is needed.
      {
        const P = await r.ctx.newPage(), tap = (name) => P.getByRole("button", { name, exact: true }).click();
        await P.goto(base + from809); await P.locator("#port-report-link").click(); await P.waitForSelector("#pr-comp-h");
        await tap("Preview report"); await tap("Save draft");
        ok("refresh: old holdings are not previewed as current", await P.locator("#pr-doc").count() === 0 && await P.locator("#pr-hist").count() === 1);
        PORT.updatedAt = new Date().toISOString(); PORT.positions[0].value_usd = 4100.5;
        await tap("Refresh into a new report"); await P.waitForURL(/\/dashboard\/portfolio\//);
        await P.locator("#port-report-link").waitFor({ state: "visible" });
        ok("refresh: the portfolio page says what its button now does", /Refresh your report from this portfolio/.test(await P.locator("#port-report-link").innerText()));
        await P.locator("#port-report-link").click(); await P.waitForSelector("#pr-refreshed"); await tap("Preview report");
        await P.waitForFunction(() => /4100\.50 USD/.test(document.querySelector("#pr-doc")?.contentDocument?.body?.innerText || ""));
        ok("refresh: a new report with the newer figure names the earlier revision; the earlier one is still in the library", /Previous revision sha256:/.test(await P.locator("#pro-preview").innerText()) && await P.evaluate(() => Object.keys(localStorage).filter((k) => /:draft:/.test(k)).length) === 1);
        await P.close();
      }
      // #809: Back from the draft returns to the permitted route with its filter.
      await r.page.goBack();
      await r.page.waitForURL((u) => u.pathname === "/dashboard/portfolio/", { timeout: 10000 }).catch(() => {});
      ok("#809: Back from the report draft returns to the original route and filter",
        await r.page.evaluate(() => location.pathname + location.search) === from809, r.page.url());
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
    // ---- Risk inbox (#810–#812) ----
    {
      const r = await open("/dashboard/inbox/", 390, 844);
      const P = r.page;
      ok("inbox: sample label and partial summary", /Sample data/.test(await P.locator("#pi-root, #defi-main").first().innerText()) && /2 of 4 assessed\. Not a complete book/.test(await P.locator("#pi-summary").innerText()));
      ok("inbox: no-debt row shows No debt, never infinity", /No debt/.test(await P.locator("#pi-rows").innerText()) && !/Infinity|∞/.test(await P.locator("#pi-rows").innerText()));
      await P.locator("[data-open]").first().click();
      ok("inbox: −15% on Main wallet loan gives health factor 1.06, buffer 500", /health factor 1\.06 /.test(await P.locator("#pi-result").innerText()) && /buffer 500\.00/.test(await P.locator("#pi-result").innerText()));
      await P.locator('#pi-detail [data-shock="-0.20"]').click();
      ok("inbox: −20% reaches the threshold (health factor 1.00) and keeps focus on the button", /At the liquidation threshold: health factor 1\.00 /.test(await P.locator("#pi-result").innerText()) && (await P.evaluate(() => document.activeElement?.dataset?.shock)) === "-0.20");
      await P.fill("#pi-custom", "abc"); await P.locator("#pi-custom").dispatchEvent("change");
      ok("inbox: a bad custom change is explained, not applied", (await P.locator("#pi-custom-err").innerText()).length > 0 && /health factor 1\.00 /.test(await P.locator("#pi-result").innerText()));
      for (const [typed, want] of [["-1", /^Collateral −1%\. Above threshold: health factor 1\.24 /], ["-1%", /^Collateral −1%\. Above threshold: health factor 1\.24 /], ["-0.5", /^Collateral −0\.5%\. /], ["−12 %", /^Collateral −12%\. Above threshold: health factor 1\.10 /]]) {
        await P.fill("#pi-custom", typed); await P.locator("#pi-custom").dispatchEvent("change");
        ok(`inbox: a custom change of ${typed} is a percentage, and the result names it`, want.test(await P.locator("#pi-result").innerText()), await P.locator("#pi-result").innerText());
      }
      await P.locator('#pi-detail [data-shock="-0.15"]').click();
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=inbox/), P.locator("#pi-to-report").click()]);
      await P.waitForSelector("#pr-comp-h", { timeout: 5000 }).catch(() => null);
      ok("inbox → reports: comparison arrives as a draft, ?from= dropped", (await P.locator("#pr-comp-h").count()) === 1 && !/from=/.test(P.url()), P.url());
      if (!await P.locator("#pr-doc").count()) await P.locator("#pr-preview-btn").click();
      await P.waitForSelector("#pr-doc", { timeout: 5000 }).catch(() => null);
      ok("inbox → reports: the sample previews at once, labelled simulated at its own date", /Simulated sample dated 2026-12-10/.test(await P.locator("#pro-preview").innerText()));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/inbox/#cases", 390, 844);
      const P = r.page;
      ok("inbox: hash opens the Alert cases tab", (await P.locator("#tab-cases").getAttribute("aria-selected")) === "true" && await P.locator("#panel-cases").isVisible());
      await P.locator("#tab-cases").focus(); await P.keyboard.press("ArrowRight");
      ok("inbox: arrow key moves to Coverage", (await P.locator("#tab-coverage").getAttribute("aria-selected")) === "true" && (await P.evaluate(() => document.activeElement.id)) === "tab-coverage");
      await P.keyboard.press("Home");
      ok("inbox: Home returns to the first tab", (await P.locator("#tab-risk").getAttribute("aria-selected")) === "true");
      await P.locator("#tab-cases").click();
      await P.locator("[data-case]").first().click();
      const before = await P.locator("#pc-detail").innerText();
      ok("cases: deliveries list a blocked destination", /blocked/i.test(before), before.slice(0, 300));
      await P.locator("#pc-ack").click();
      ok("cases: acknowledging records who and when, button disabled", /You, 10 Dec 2026, 12:00 UTC/.test(await P.locator("#pc-detail").innerText()) && await P.locator("#pc-ack").isDisabled());
      await P.locator("#tab-coverage").click();
      const cov = await P.locator("#panel-coverage").innerText();
      ok("coverage: LP-heavy reads 1 known active, 19 unknown, with unassessed reasons", /1 known active/.test(cov) && /19 unknown/.test(cov), cov.slice(0, 400));
      await r.ctx.close();
    }
    // ---- Workspace (#816–#820) ----
    {
      const r = await open("/dashboard/workspace/?review=1", 390, 844);
      const P = r.page;
      {
        // The two plan tables on a phone: rows of "label: value", and no word is split.
        await P.locator("#tab-plan").click();
        const split = await P.evaluate(() => {
          const out = [];
          for (const c of document.querySelectorAll("#panel-plan .pr-table th, #panel-plan .pr-table td")) {
            const t = document.createTreeWalker(c, NodeFilter.SHOW_TEXT).nextNode();
            if (!t || !c.getClientRects().length || c.closest("thead")) continue;
            for (const m of t.data.matchAll(/[^\s-]+/g)) {
              const r = document.createRange();
              r.setStart(t, m.index); r.setEnd(t, m.index + m[0].length);
              if (new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1) out.push(m[0]);
            }
          }
          return out;
        });
        ok("plan: at 390px no word in the plan tables is split", split.length === 0 && (await P.locator("#panel-plan .pr-table td[data-label]").count()) > 0, split);
        await P.locator("#tab-scope").click();
      }
      const sc = await P.locator("#panel-scope").innerText();
      ok("workspace: return restored only after the access check", /interrupted, then completed: restored/.test(sc) && /role removed meanwhile: not restored/.test(sc) && /another workspace: not restored/.test(sc));
      await P.locator('[data-withdraw="ai"]').click();
      const sc2 = await P.locator("#panel-scope").innerText();
      ok("workspace: withdrawing the assistant leaves sharing on and shows a receipt with retention", (await P.locator('#ps-receipt [data-receipt="wd_ai"]').count()) === 1 && /withdrawn 10 Dec 2026, 12:00 UTC/.test(sc2) && /Send book data to the assistant: Off/.test(sc2) && /Share reports with recipients: On/.test(sc2) && /No further book data is sent/.test(sc2));
      // #816 account center (S04)
      ok("account: EUR return path shows values with the dated rate", /0\.95 per USD, rate dated 10 Dec 2026, 08:00 UTC/.test(await P.locator("#pc-cur-out").innerText()));
      await P.selectOption("#pc-cur", "CHF");
      ok("account: missing CHF rate → values withheld, label kept, no USD fallback; focus stays on the picker", /Withheld/.test(await P.locator("#pc-cur-out").innerText()) && /not shown in USD under a CHF label/.test(await P.locator("#pc-cur-out").innerText()) && await P.evaluate(() => document.activeElement?.id === "pc-cur"));
      await P.selectOption("#pc-cur", "GBP");
      ok("account: stale GBP rate → withheld", /older than 24 hours/.test(await P.locator("#pc-cur-out").innerText()));
      await P.selectOption("#pd-scn", { label: "Deletion with records under retention" });
      await P.locator("#pd-go").focus(); await P.keyboard.press("Enter");
      const delRec = await P.locator("#pd-receipt").innerText();
      ok("account: restricted deletion receipt by keyboard — id, removed, kept until a date with reason, challenge link; focus on the receipt", /Receipt del_20261210120000/.test(delRec) && /users: 1 removed/.test(delRec) && /Issued report copies — kept until 30 Jun 2027/.test(delRec) && /cannot reach or delete them/.test(delRec) && (await P.locator('#pd-receipt a[href="/dashboard/report-issue/"]').count()) === 1 && await P.evaluate(() => document.activeElement?.id === "pd-receipt-h"));
      await P.selectOption("#pd-scn", { label: "Deletion did not finish" }); await P.locator("#pd-go").click();
      ok("account: partial deletion names what failed and keeps sign-in for retry", /alert rules/.test(await P.locator("#pd-receipt").innerText()) && /retry/.test(await P.locator("#pd-receipt").innerText()));
      await P.selectOption("#pd-scn", { label: "Deletion service unavailable" }); await P.locator("#pd-go").click();
      ok("account: unavailable deletion says nothing was deleted", /Nothing was deleted/.test(await P.locator("#pd-receipt").innerText()));
      const teamTxt = await P.locator("#pt-team").innerText();
      ok("account: analyst sees masked emails except their own, removed and invited states", /o•••@example\.test/.test(teamTxt) && /analyst@example\.test/.test(teamTxt) && !/owner@example\.test/.test(teamTxt) && /Removed/.test(teamTxt) && /Invited/.test(teamTxt));
      ok("account: AI digest off because the assistant permission was withdrawn; company sign-in not ready, never enabled", /Assistant-written weekly digest: Off\. Off because the assistant permission is withdrawn/.test(await P.locator("#pn-list").innerText()) && /Not ready/.test(await P.locator("#pe-sso").innerText()));
      await P.locator("#tab-plan").click();
      await P.selectOption("#pp-fixture", { label: "Free" });
      ok("plan: Free account sees a disabled New report with the reason", await P.locator("#pp-new").isDisabled() && (await P.locator("#pp-why").innerText()).length > 0 && /they agree/.test(await P.locator("#panel-plan").innerText()));
      await P.selectOption("#pp-fixture", { label: "Solo Pro" });
      await P.locator("#pp-new").click(); await P.locator("#pp-new").click();
      ok("plan: a double click starts one request", /Requests started: 1 /.test(await P.locator("#pp-ran").innerText()));
      await P.selectOption("#pp-fixture", { label: "Pro, invoice status unknown" });
      ok("plan: unknown invoice is shown as unknown, local exports kept", /Unknown — we could not read/.test(await P.locator("#panel-plan").innerText()) && /Still available/.test(await P.locator("#panel-plan").innerText()));
      // #817 entitlement-aware account states (S04)
      const planText = async (label) => { await P.selectOption("#pp-fixture", { label }); return P.locator("#panel-plan").innerText(); };
      ok("plan: restoration says active again and drafts kept", /Active \(restored\)/.test(await planText("Pro, restored after a lapse")) && !(await P.locator("#pp-new").isDisabled()));
      const tr = await planText("Pro, trial ending");
      ok("plan: expiring trial shows days left", /Trial access ends in 2 days/.test(tr));
      ok("plan: cancelled renewal shows the end date", /Ends on 31 Dec 2026 \(renewal cancelled\)/.test(await planText("Pro, renewal cancelled")));
      const team = await planText("Plus team, all seats in use, assistant over allowance");
      ok("plan: full seats pause invites but New report stays enabled", /5 of 5 in use/.test(team) && /New invitations wait/.test(team) && !(await P.locator("#pp-new").isDisabled()));
      ok("plan: assistant usage beyond allowance shows unknown cost, never zero, and reports use no AI", /230 of 200 requests used/.test(team) && /30 beyond the allowance, extra charge not yet priced \(shown as unknown, not as zero\)/.test(team) && /Reports are built without AI/.test(team));
      ok("plan: Pro shows assistant as not included", /Assistant \(AI\) usage\s+Not included in this plan/.test(await planText("Solo Pro")));
      const unr = await planText("Plan record unreadable");
      ok("plan: unreadable record is Unknown, New report disabled with reason, local exports kept", /Plan state\s+Unknown/.test(unr) && await P.locator("#pp-new").isDisabled() && /could not be confirmed/.test(await P.locator("#pp-why").innerText()) && /Still available/.test(unr) && /they agree/.test(unr));
      await P.selectOption("#pp-a", "free"); await P.selectOption("#pp-b", "enterprise");
      const heads = await P.locator("#pp-two thead th").allInnerTexts();
      ok("plan: two-plan picker renders the chosen pair with the full Enterprise label; focus stays on the picker", heads[1] === "Free" && heads[2] === "Enterprise" && await P.evaluate(() => document.activeElement?.id === "pp-b"));
      await P.selectOption("#pp-a", "pro"); await P.selectOption("#pp-b", "free");
      ok("plan: a downgrade names what ends and what is kept", /Moving from Pro to Free: ends .*Create reports.*Kept: Drafts and files already on this device/.test(await P.locator("#pp-change").innerText()));
      await planText("Pro, issued-copy allowance exhausted");
      ok("plan: no issued copies left, but New report still works", /Signed issued copies left\s+exhausted/i.test(await P.locator("#panel-plan").innerText()) && !(await P.locator("#pp-new").isDisabled()));
      await P.locator("#tab-admin").click();
      ok("admin: production controls are off", /Production controls are off/.test(await P.locator("#panel-admin").innerText()));
      await P.check("#pa-reauth");
      await P.locator('[data-act="freeze"]').click();
      ok("admin: freeze refused while elevation has expired", /refused \(elevation expired\)/.test(await P.locator("#pa-log").innerText()));
      await P.locator('[data-act="enable"]').click();
      ok("admin: enabling a network is refused for every role", /Enable “base” as operator: refused/.test(await P.locator("#pa-log").innerText()));
      await P.locator("#tab-recovery").click();
      const rec = await P.locator("#panel-recovery").innerText();
      ok("recovery: nine states, trust link, outside return ignored", (await P.locator("#panel-recovery li").count()) === 9 && (await P.locator('#panel-recovery a[href="/trust/"]').count()) === 1 && /falls back to the dashboard \(\/dashboard\/\)/.test(rec));
      await r.ctx.close();
    }
    // ---- Role workspaces (#819), by keyboard ----
    for (const w of [390, 1440]) {
      const r = await open("/dashboard/workspace/?review=1#admin", w, 900);
      const P = r.page, txt = (q) => P.locator(q).innerText(), focused = () => P.evaluate(() => document.activeElement?.id || document.activeElement?.dataset?.open || document.activeElement?.dataset?.step);
      const press = async (q) => { await P.locator(q).focus(); await P.keyboard.press("Enter"); };
      const view = async (role, id) => { await P.selectOption("#ar-role", role); await press(`[data-open="${id}"]`); return P.locator("#ar-view").getAttribute("data-state"); };
      ok(`roles ${w}: 16 destinations are listed with the access of the chosen role`, (await P.locator("#ar-table tbody tr").count()) === 16 && /U027 Users\s+Masked/.test(await txt("#ar-table")) && /U190 Release approval\s+No access/.test(await txt("#ar-table")));
      const errors = [];
      for (const role of ["support", "finance", "research", "publisher", "auditor", "operator", "owner", "member"]) for (const id of await P.locator("[data-open]").evaluateAll((n) => n.map((x) => x.dataset.open))) {
        const st = await view(role, id), label = await P.locator(`#ar-table tr:has([data-open="${id}"]) td`).first().innerText();
        if ((st === "denied") !== /No access/.test(label) || !["ready", "denied"].includes(st) || (await focused()) !== "ar-view-h" || (await H.horizontalOverflow(P)) > 0 || /undefined|NaN|\[object/.test(await txt("#ar-view"))) errors.push(`${role} ${id} ${st} ${label}`);
      }
      ok(`roles ${w}: all 128 role and view pairs open by keyboard, match the list, focus the heading and fit the page`, errors.length === 0, errors.slice(0, 5));
      await P.selectOption("#ar-load", "empty"); const empty = await view("auditor", "U187"), emptyTxt = await txt("#ar-view");
      await P.selectOption("#ar-load", "unavailable"); const un = await view("auditor", "U187"), unTxt = await txt("#ar-view");
      await press("#ar-retry");
      ok(`roles ${w}: empty is not a pass; unavailable is unknown and can be retried`, empty === "empty" && /not a pass/.test(emptyTxt) && un === "unavailable" && /state is unknown/.test(unTxt) && (await P.locator("#ar-view").getAttribute("data-state")) === "ready");
      await P.check("#ar-old"); const re = await view("auditor", "U194");
      await press("#ar-signin");
      ok(`roles ${w}: an old session signs in again and returns to the same view`, re === "reauth" && (await txt("#ar-view-h")) === "U194 Access audit" && (await P.locator("#ar-view").getAttribute("data-state")) === "ready" && /#admin\/U194$/.test(P.url()));
      await press("#ar-back");
      ok(`roles ${w}: Back returns focus to the row that was opened`, (await focused()) === "U194");
      await view("support", "U028"); await press("#ar-grant");
      const granted = await txt("#ar-view"); await press("#ar-lapse");
      ok(`roles ${w}: support reads one view for a case, masked, and loses it after 30 minutes`, /ends at 2026-12-15T12:32:00/.test(granted) && !/[0-9a-f]{12,}/.test(granted) && (await P.locator("#ar-view").getAttribute("data-state")) === "denied");
      await view("support", "U027");
      ok(`roles ${w}: support cases show a masked scope; an expired case is not shown`, /0x••••5678/.test(await txt("#ar-cases")) && !/@example|0x1234567890/.test(await txt("#ar-cases")) && /access to the case has expired/.test(await txt("#ar-cases")));
      await view("publisher", "U190");
      const step = async (a, who) => { if (who) await P.selectOption("#ar-person", who); await press(`[data-step="${a}"]`); return txt("#ar-msg"); };
      const m = [await step("propose", "pub1"), await step("approve"), await step("approve", "pub2"), await step("promote")];
      ok(`roles ${w}: release needs a second publisher; focus stays on the button`, /done/.test(m[0]) && /different publisher/.test(m[1]) && /done/.test(m[2]) && /Active version is hf-demo\.2\./.test(m[3]) && (await focused()) === "promote", m);
      await press('[data-open="U191"]');
      const n = [await step("rollback_propose")];
      await P.fill("#ar-reason", "Stale results"); n.push(await step("rollback_propose"), await step("rollback_confirm"), await step("rollback_confirm", "pub1"));
      const hist = await txt("#ar-view table");
      ok(`roles ${w}: rollback needs a reason and a second publisher; the history keeps all 8 attempts`, /reason is required/.test(n[0]) && /done/.test(n[1]) && /cannot also approve/.test(n[2]) && /Active version is hf-demo\.1\./.test(n[3]) && (await P.locator("#ar-view tbody tr").count()) === 8 && /Stale results/.test(hist), n);
      await view("publisher", "U190"); const blocked = [];
      for (const c of ["hf-demo.2d", "hf-demo.2e", "hf-demo.2b"]) { await P.selectOption("#ar-cand", c); blocked.push(await step("propose")); }
      ok(`roles ${w}: expired validation, expired override and an exception are refused with the reason`, /validation has expired/.test(blocked[0]) && /override has expired/.test(blocked[1]) && /exception blocks/.test(blocked[2]), blocked);
      await view("finance", "U192"); const fin = await txt("#ar-view");
      await press("#ar-try-policy");
      ok(`roles ${w}: finance sees unknown prices as unknown, and the policy editor is off`, /Unknown: no quoted price/.test(fin) && /At least USD 9\.61/.test(fin) && !/USD 0(\.00|(?!\.))/.test(fin) && (await P.locator("#ar-limit").isDisabled()) && /editor is off/.test(await txt("#ar-policy-msg")));
      await P.selectOption("#ar-usage", "exhausted");
      ok(`roles ${w}: an exhausted budget is stated`, /Used up/.test(await txt("#ar-cost")));
      await view("research", "U192");
      ok(`roles ${w}: research sees quantities with cost hidden`, /Hidden for this role/.test(await txt("#ar-cost")) && !/USD \d/.test(await txt("#ar-cost")));
      await r.ctx.close();
    }
    for (const w of [320, 360, 1440]) {
      const r = await open("/dashboard/workspace/?review=1#admin", w, 800), split = [];
      let hidden = 0;
      for (const [role, id] of [["support", "U027"], ["finance", "U028"], ["publisher", "U186"], ["publisher", "U190"], ["auditor", "U192"]]) {
        await r.page.selectOption("#ar-role", role); await r.page.click(`[data-open="${id}"]`);
        if (id === "U190") for (const a of ["propose", "approve"]) await r.page.click(`[data-step="${a}"]`);
        else hidden += await r.page.evaluate(() => { const h = document.getElementById("ar-view-h"), b = h.getBoundingClientRect(); return document.elementFromPoint(b.x + 4, b.y + b.height / 2) === h ? 0 : 1; });
        // A word drawn on more than one line has more than one top edge.
        split.push(...await r.page.evaluate(() => { const out = []; for (const c of document.querySelectorAll("#ar-view td, #ar-view tbody th")) { const t = c.firstChild; if (!t) continue; for (const m of t.data.matchAll(/[A-Za-z]{2,}/g)) { const g = document.createRange(); g.setStart(t, m.index); g.setEnd(t, m.index + m[0].length); if (new Set([...g.getClientRects()].map((x) => Math.round(x.top))).size > 1) out.push(m[0]); } } return out; }));
      }
      ok(`roles ${w}: no word in a table is split across lines, and the opened heading is not covered`, split.length === 0 && hidden === 0, { split: split.slice(0, 5), hidden });
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/workspace/?review=1#admin/U192", 390, 844);
      ok("roles: a direct link opens its view, denied for a role without access", (await r.page.locator("#ar-view").getAttribute("data-state")) === "denied" && /U192/.test(await r.page.locator("#ar-view-h").innerText()));
      await r.ctx.close();
    }
    // ---- Attached sections into a report (#811, #813–#815) ----
    const previewDoc = async (P) => {
      await P.waitForSelector("#pr-comp-h", { timeout: 5000 }).catch(() => null);
      await P.locator("#pr-preview-btn").click();
      await P.waitForSelector("#pr-doc", { timeout: 5000 }).catch(() => null);
      return (await P.locator("#pr-doc").getAttribute("srcdoc")) || "";
    };
    {
      const r = await open("/dashboard/inbox/#cases", 390, 844);
      const P = r.page;
      await P.locator("[data-case]").first().click();
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=inbox/), P.locator("#pc-to-report").click()]);
      const doc = await previewDoc(P);
      ok("#811 case → report: the incident section shows the original fire time and its evidence", doc.includes("10 Dec 2026, 10:00 UTC") && doc.includes("ev_10_00"), doc.slice(0, 300));
      ok("#811 case → report: gap, reorg replacement and blocked delivery are in the exported section", /Monitoring gap — nothing checked/.test(doc) && /reorg/.test(doc) && /Delivery to webhook/.test(doc));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/", 390, 844);
      const P = r.page;
      const t = await P.locator("#panel-protocol").innerText();
      ok("#813 dossier: sample label, stale assessment withheld, proposed threshold not in effect", /Sample data/.test(await P.locator("#pd-notice").innerText()) && /Withheld/.test(t) && /Proposed — not in effect/.test(t));
      ok("#813 dossier: TVL, withdrawals, credit limits and debt are separate; conflicting sources named", ["TVL", "Available withdrawals", "Credit limits", "Debt outstanding"].every((l) => t.includes(l)) && /Sources disagree/.test(t));
      ok("#813 dossier: the audit does not cover the current version and is not a safety claim", /No — earlier implementation/.test(t) && /not a general safety guarantee/.test(t));
      ok("#813 dossier: the affected book opens for a member", /book bk_sample, position p1/.test(await P.locator("#pd-affected").innerText()));
      await P.locator('.pd-book[data-book="bk_sample"] summary').focus(); await P.keyboard.press("Enter");
      ok("#813 dossier: the keyboard opens the book, with the affected position marked", /p1[\s\S]*syn-lend:weth[\s\S]*Affected/.test(await P.locator(".pd-book table").innerText()));
      await P.selectOption("#pd-viewer", "nobody");
      const aff = await P.locator("#pd-affected").innerText();
      ok("#813 dossier: a viewer without book access sees no account information; focus stays on the control", /No book you can open is affected/.test(aff) && !/bk_|p1|p9/.test(aff) && (await P.evaluate(() => document.activeElement.id)) === "pd-viewer");
      await P.locator("#tab-protocol").focus(); await P.keyboard.press("ArrowRight");
      ok("#813 arrow key moves to Contracts: absent, not assessed and disputed controls read differently", await (async () => {
        const c = await P.locator("#panel-contracts").innerText();
        return (await P.locator("#tab-contracts").getAttribute("aria-selected")) === "true" && /#contracts$/.test(P.url()) && /None — checked and absent/.test(c) && /Unknown — not assessed/.test(c) && /Withheld: sources disagree/.test(c) && /86400 seconds \(24 hours\)/.test(c);
      })());
      await P.keyboard.press("ArrowRight");
      ok("dossiers: the next arrow key moves to Asset classes and the hash follows", (await P.locator("#tab-class").getAttribute("aria-selected")) === "true" && /#class$/.test(P.url()));
      await P.keyboard.press("End");
      ok("dossiers: End selects the last tab, News impact", (await P.locator("#tab-news").getAttribute("aria-selected")) === "true" && /#news$/.test(P.url()));
      // Denied path: the browser refuses session storage, so nothing is carried and the page says so.
      await P.locator("#tab-protocol").click();
      await P.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("blocked"); }; });
      await P.locator("#pd-proto-report").click();
      ok("#813 storage blocked: explained, nothing carried, still on the dossier", /could not be carried to Reports/.test(await P.locator("#pd-proto-status").innerText()) && /\/dashboard\/dossiers\//.test(P.url()));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/#protocol", 1440, 900);
      const P = r.page;
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=dossiers/), P.locator("#pd-proto-report").click()]);
      const doc = await previewDoc(P);
      ok("#813 dossier → report: a dated protocol evidence section, proposed value labelled", /Protocol evidence: syn-lend/.test(doc) && /as of 10 Dec 2026, 00:00 UTC/.test(doc) && /Proposed — not in effect/.test(doc) && /Simulated sample dated 2026-12-10/.test(doc) && !/from=/.test(P.url()));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/#protocol", 390, 844);
      const P = r.page, affected = () => P.locator("#pd-affected").innerText();
      const pick = (text) => P.locator("#pd-event option", { hasText: text }).first().getAttribute("value").then((v) => P.locator("#pd-event").selectOption(v));
      const lend = await P.locator("#panel-protocol").innerText();
      ok("#813 dossier: two price sources from one date read as a dispute; each parameter names its market", /feed-D[\s\S]{0,80}Withheld: sources disagree/.test(lend) && /feed-D vs feed-E/.test(lend) && /syn-lend:usdc\s+0\.90/.test(lend), lend.slice(0, 1500));
      await pick("0ximplB");
      ok("#813 dossier: an event of the whole protocol touches both of its markets; focus stays", /2 position\(s\)/.test(await affected()) && /p1[\s\S]*p2/.test(await affected()) && !/p3|p9|bk_other/.test(await affected()) && (await P.evaluate(() => document.activeElement.id)) === "pd-event", await affected());
      await P.locator("#pd-family").focus(); await P.keyboard.press("ArrowDown");
      await P.waitForFunction(() => /syn-swap/.test(document.querySelector("#pd-proto-h").textContent));
      const dex = await P.locator("#panel-protocol").innerText();
      ok("#813 dossier: the keyboard changes the protocol; pool depth and a conflict of records show, debt does not apply", /1900000 USD/.test(dex) && /Records conflict/.test(dex) && /Debt outstanding[\s\S]{0,40}Does not apply/.test(dex) && (await P.evaluate(() => document.activeElement.id)) === "pd-family");
      await P.locator("#tab-contracts").click();
      ok("#813 dossier: the Contracts tab follows the chosen protocol", /syn-swap/.test(await P.locator("#pd-contracts-h").innerText()) && (await P.locator("#pd-contract-family").inputValue()) === "dex");
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/#class", 390, 844);
      const P = r.page;
      ok("#814 hash opens Asset classes with the stablecoin sample", await P.locator("#panel-class").isVisible() && /Stablecoin redeemability/.test(await P.locator("#pd-class-h").innerText()));
      const t = await P.locator("#panel-class").innerText();
      ok("#814 disputed reserve withheld with its reason; issuer claim labelled", /The evidence is disputed/.test(t) && /Issuer claim/.test(t));
      ok("#814 peers: four ranked, E and F incompatible, G not listed at the cutoff, D delisted", /Delisted 2026-10-01/.test(t) && /incompatible method/.test(t) && /not listed at cutoff/.test(t));
      await P.selectOption("#pd-class", "rwa");
      const t2 = await P.locator("#panel-class").innerText();
      ok("#814 RWA: legal review and issuer claim stay separate; locked redemption withheld", /Legal review/.test(t2) && /Issuer claim/.test(t2) && /Redemption is currently locked/.test(t2));
      await P.selectOption("#pd-class", "nft");
      ok("#814 NFT: a thin floor is withheld", /Too few independent sales/.test(await P.locator("#panel-class").innerText()));
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=dossiers/), P.locator("#pd-class-report").click()]);
      const doc = await previewDoc(P);
      ok("#814 class → report: the NFT section with its withheld floor", /NFT collections and items: NFT/.test(doc) && /Too few independent sales/.test(doc));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/#exposure", 390, 844);
      const P = r.page;
      ok("#815 shared wrapper and cycle: conclusion withheld, cycle listed, capacity shared once", /Conclusion withheld/.test(await P.locator("#pd-nav").innerText()) && /cycle/.test(await P.locator("#panel-exposure").innerText()) && (await P.locator("#panel-exposure").innerText()).match(/Shared exit capacity/g).length === 1);
      ok("#815 junior tranche exhausted first", /junior\s+200\s+200\s+0\s+Exhausted/.test(await P.locator("#panel-exposure").innerText()));
      await P.selectOption("#pd-fixture", "claims");
      const t = await P.locator("#panel-exposure").innerText();
      ok("#815 pending, receivable and restricted are not cash now", /Available now\s+2000/.test(t) && /Pending \(not cash now\)\s+4000/.test(t) && /Restricted \(not cash now\)\s+100/.test(t) && /leg inaccessible/.test(t));
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=dossiers/), P.locator("#pd-lt-report").click()]);
      const doc = await previewDoc(P);
      ok("#815 look-through → report: availability split and the unresolved leg", /Position look-through/.test(doc) && /Pending \(not cash now\)/.test(doc) && /Leg inaccessible/.test(doc) && !/leg_inaccessible/.test(doc));
      await r.ctx.close();
    }
    // ---- News impact (#853–#855) ----
    {
      const r = await open("/dashboard/dossiers/#news", 390, 844);
      const P = r.page;
      await P.waitForSelector("#pd-news-cmp", { timeout: 5000 }).catch(() => null);
      const t = await P.locator("#panel-news").innerText();
      ok("#855 news: synthetic, no feed; comparison available and the expired source hidden", /no news feed, no remote browsing/.test(t) && /available from \d admitted external item/.test(t) && /1 item\(s\) hidden/.test(t));
      await P.locator("#pd-news-evidence summary").click();
      const evidence = await P.locator("#pd-news-evidence table").first().innerText();
      ok("#853 news: independent times and licensed attribution remain visible", /Effective.*Corrected.*Knowledge cutoff/s.test(evidence) && /unknown/.test(evidence) && /Synthetic Wire/.test(evidence));
      ok("#855 news: the issuer change is applied (HF 1.4000 → 1.3300); the rumour is shown and not applied", /1\.4000 → 1\.3300/.test(t) && /A rumor never changes a valuation or a health factor/.test(t) && /Proposed impact — shown, not applied/.test(t));
      ok("#855 news: exposure counted once (1500.00, not 2000.00)", /Exposure through all paths: 1500\.00 USD, each holding counted once/.test(t) && !/2000\.00/.test(t));
      ok("#855 news: issuer statement beside the observation, unconfirmed figure and different windows labelled", /Unconfirmed figure/.test(t) && /Different time windows/.test(t));
      ok("#855 news: correction flags the draft, links the approved version and permitted result, revokes restricted replay", /Flagged for review/.test(t) && /version itself is unchanged/.test(t) && /Permitted result linked/.test(t) && /Replay revoked/.test(t));
      await P.selectOption("#pd-news-fixture", "onchain");
      await P.waitForTimeout(100);
      const chainOnly = await P.locator("#panel-news").innerText();
      ok("#853 news: on-chain evidence stays while external titles, claims and effects are withheld", /News comparison unavailable/.test(chainOnly) && /On-chain redemptions paused/.test(chainOnly) && !/1\.3300|A rumor never changes|Unconfirmed figure|Issuer: reserves/.test(chainOnly) && (await P.evaluate(() => document.activeElement.id)) === "pd-news-fixture");
      await P.selectOption("#pd-news-fixture", "removed");
      const removed = await P.locator("#panel-news").innerText();
      ok("#853 news: removal withdraws the issuer and its effect while the admitted wire remains", /Synthetic Wire/.test(removed) && !/1\.3300|Issuer: reserves|Unconfirmed figure|Flagged for review/.test(removed));
      await P.selectOption("#pd-news-fixture", "none");
      await P.waitForTimeout(100);
      ok("#855 news: no-news state keeps monitoring and deterministic reports usable", /Monitoring and deterministic reports are unaffected/.test(await P.locator("#pd-news-state").innerText()));
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/dossiers/#news", 1440, 900);
      const P = r.page;
      await P.clock.setFixedTime(new Date("2026-12-22T12:00:00Z"));
      await P.waitForSelector("#pd-news-report", { timeout: 5000 }).catch(() => null);
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=dossiers/), P.locator("#pd-news-report").click()]);
      const doc = await previewDoc(P);
      ok("#853 news → report: independently permitted evidence stays while restricted claims and impacts are withheld", /News and corrections affecting this book/.test(doc) && /On-chain redemptions paused/.test(doc) && !/cl_issuer_change|cl_rumor|Effective: SYNUSD|Proposed — not applied: SYNUSD|Unconfirmed figure|0\.87/.test(doc), doc.slice(0, 300));
      for (const fmt of ["csv", "json"]) {
        const [download] = await Promise.all([P.waitForEvent("download", { timeout: 5000 }), P.locator(`[data-export="${fmt}"]`).click()]);
        const contents = fs.readFileSync(await download.path(), "utf8");
        ok(`#853 ${fmt} download keeps permitted evidence and omits restricted claims`, /On-chain redemptions paused/.test(contents) && !/cl_issuer_change|cl_rumor|Unconfirmed figure|Synthetic Wire/.test(contents));
      }
      await r.ctx.close();
    }
    for (const w of [320, 768]) {
      const r = await open("/dashboard/dossiers/#news", w, 900);
      await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      await r.page.waitForTimeout(100);
      ok(`dossiers news at ${w}px, 200% text: no document overflow`, (await H.horizontalOverflow(r.page)) <= 0);
      await r.ctx.close();
    }
    // ---- Flow explorer (#852) ----
    {
      const r = await open("/dashboard/flows/", 390, 844);
      const P = r.page;
      await P.waitForSelector("#pf-flows", { timeout: 5000 }).catch(() => null);
      const t = await P.locator("#pf-flows").innerText();
      ok("#852 flows: sample labelled, source range says incomplete", /simulated data/.test(await P.locator("#pf-notice").innerText()) && /Incomplete: Base 2026-11-12/.test(await P.locator("#pf-range").innerText()));
      ok("#852 flows: the 200-unit swap is one row; pool legs sit in its detail", (t.match(/Swap \(one transaction\)/g) || []).length === 1 && /Gave 200 USDC/.test(t) && (await P.locator("#pf-flows tbody tr").count()) === 11);
      await P.locator(".pf-legs summary").focus();
      await P.keyboard.press("Enter");
      ok("#852 flows: pool-leg detail opens by keyboard and shows 399.50 as venue activity", /399\.50/.test(await P.locator(".pf-legs").innerText()) && /not member volume/.test(await P.locator(".pf-legs").innerText()));
      ok("#852 flows: unknown intent stays visible; a labelled exchange deposit is not a sale", (t.match(/Purpose not established/g) || []).length === 3 && /does not make this a sale/.test(t));
      const cell = await P.evaluate(() => { const td = document.querySelector("#pf-flows tbody td"); const b = td.getBoundingClientRect(); return { w: b.width, h: b.height }; });
      ok("#852 flows at 390px: each flow is a readable card (date cell is wide and one line tall)", cell.w > 200 && cell.h < 60, cell);
      ok("#852 flows: no address on the page", !/0x[0-9a-f]{40}/i.test(await P.locator("#pf-root").innerText()));
      // One wallet: membership unchanged, boundary explained.
      await P.selectOption("#pf-wallet", "wal_a");
      await P.waitForTimeout(100);
      const ta = await P.locator("#pf-flows").innerText();
      ok("#852 one wallet: filters, says membership is unchanged, explains the boundary", /\?wallet=wal_a/.test(P.url()) && /membership version 4 \(2 wallets\), unchanged/.test(await P.locator("#pf-membership").innerText()) && /crosses that wallet's boundary/.test(ta) && /Combined: Internal transfer/.test(ta));
      await P.fill("#pf-from", "2026-11-20");
      await P.locator("#pf-from").dispatchEvent("change");
      await P.waitForTimeout(100);
      const dates = await P.locator("#pf-flows tbody tr td:first-child").allInnerTexts();
      ok("#852 date filter: only rows on or after 2026-11-20 for Wallet A, kept in the URL", dates.length > 0 && dates.every((d) => d >= "2026-11-20") && /from=2026-11-20/.test(P.url()), dates);
      // Evidence drawer: open, read, return focus, filters kept.
      const btn = P.locator("[data-ev]").first();
      await btn.focus();
      await P.keyboard.press("Enter");
      await P.waitForSelector("#pf-drawer[open]", { timeout: 3000 }).catch(() => null);
      const dr = await P.locator("#pf-drawer").innerText().catch(() => "");
      ok("#852 evidence drawer: opens with receipts and the revision", /eip155:1:0x/.test(dr) && /Revision rev_2/.test(dr) && await P.evaluate(() => document.getElementById("pf-drawer").contains(document.activeElement)));
      await P.keyboard.press("Escape");
      await P.waitForTimeout(100);
      ok("#852 evidence drawer: Escape returns focus to the row's Evidence button and keeps the filters", await P.evaluate(() => document.activeElement?.dataset?.ev === "0") && /wallet=wal_a/.test(P.url()) && /from=2026-11-20/.test(P.url()));
      // Superseded revision.
      await P.selectOption("#pf-wallet", "all");
      await P.fill("#pf-from", "");
      await P.locator("#pf-from").dispatchEvent("change");
      await P.locator("#pf-compare").click();
      const cmp = await P.locator("#pf-cmp").innerText();
      ok("#852 compare: the replaced receipt is named on each side, both manifests kept", /0xunk:0/.test(await P.locator("#pf-cmp-added").innerText()) && /0xunk_old:0/.test(await P.locator("#pf-cmp-removed").innerText()) && /never merged/.test(cmp) && (await P.locator("#pf-compare").getAttribute("aria-expanded")) === "true");
      await P.selectOption("#pf-rev", "rev_1");
      await P.waitForTimeout(100);
      ok("#852 superseded revision can be viewed and is marked", /Superseded revision rev_1/.test(await P.locator("#pf-membership").innerText()) && /rev=rev_1/.test(P.url()));
      await r.ctx.close();
    }
    {
      // A deep link with filters is restored; Back from the report returns to it.
      const route = "/dashboard/flows/?wallet=wal_b&from=2026-11-10";
      const r = await open(route, 1440, 900);
      const P = r.page;
      await P.waitForSelector("#pf-flows", { timeout: 5000 }).catch(() => null);
      ok("#852 deep link restores wallet and date filters", (await P.locator("#pf-wallet").inputValue()) === "wal_b" && (await P.locator("#pf-from").inputValue()) === "2026-11-10");
      await Promise.all([P.waitForURL(/\/dashboard\/reports\/\?from=flows/), P.locator("#pf-report").click()]);
      const doc = await previewDoc(P);
      ok("#852 flows → report: units, fees, omissions and membership version are in the section", /Wallet flows traced to receipts/.test(doc) && /token units/.test(doc) && /membership version 4/.test(doc) && /incomplete: Base/.test(doc) && /Simulated sample dated 2026-11-30/.test(doc), doc.slice(0, 300));
      await P.goBack();
      await P.waitForURL((u) => u.pathname === "/dashboard/flows/", { timeout: 10000 }).catch(() => {});
      ok("#852 Back from the report returns to the same filtered view", await P.evaluate(() => location.pathname + location.search) === route, P.url());
      await r.ctx.close();
    }
    {
      const r = await open("/dashboard/flows/", 390, 844);
      const P = r.page;
      await P.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error("blocked"); }; });
      await P.reload();
      await P.waitForSelector("#pf-flows", { timeout: 5000 }).catch(() => null);
      await P.locator("#pf-report").click();
      await P.waitForTimeout(200);
      ok("#852 storage blocked: explained, nothing carried, still on flows", /could not be carried to Reports/.test(await P.locator("#pf-report-status").innerText()) && /\/dashboard\/flows\//.test(P.url()));
      await r.ctx.close();
    }
    for (const w of [320, 360, 390, 430, 768, 1440]) {
      const r = await open("/dashboard/flows/?wallet=wal_a", w, 900);
      await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      await r.page.waitForTimeout(100);
      ok(`flows at ${w}px, 200% text: no document overflow`, (await H.horizontalOverflow(r.page)) <= 0);
      await r.ctx.close();
    }
    for (const tab of ["exposure", "protocol", "contracts"]) for (const w of [320, 360, 390, 430, 768, 1440]) {
      const r = await open(`/dashboard/dossiers/#${tab}`, w, 900);
      await r.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      await r.page.waitForTimeout(100);
      ok(`dossiers ${tab} at ${w}px, 200% text: no document overflow`, (await H.horizontalOverflow(r.page)) <= 0);
      await r.ctx.close();
    }
    for (const u of ["/dashboard/inbox/#coverage", "/dashboard/workspace/?review=1#admin", "/dashboard/workspace/?review=1#admin/U027", "/dashboard/workspace/#plan", "/dashboard/workspace/#scope", "/dashboard/dossiers/#protocol", "/dashboard/dossiers/#contracts", "/dashboard/dossiers/#class"]) for (const w of [320, 390, 1440]) {
      const r = await open(u, w, 900);
      await r.page.waitForTimeout(150);
      const ov = await H.horizontalOverflow(r.page);
      ok(`${u} at ${w}: no horizontal overflow`, ov <= 0, ov);
      await r.ctx.close();
    }
    const s = await open("/dashboard/", 320, 568);
    // No action is offered until the session is known.
    await s.page.waitForSelector('[data-gate-when="checking"]', { state: "hidden" });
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
    ok("flag off: no Inbox, Workspace, Dossiers or Flows item in the sidebar", (await page.locator('.defi-sidebar a[href="/dashboard/inbox/"], .defi-sidebar a[href="/dashboard/workspace/"], .defi-sidebar a[href="/dashboard/dossiers/"], .defi-sidebar a[href="/dashboard/flows/"]').count()) === 0);
    for (const [u, t] of [["inbox", "Risk inbox is"], ["workspace", "Workspace is"], ["usage", "Usage and AI costs are"]]) {
      const p = await open(`/dashboard/${u}/`, 390, 844);
      const main = await p.page.locator(".defi-content").innerText();
      ok(`flag off: ${u} says it is not available yet and serves no sample`, main.includes(`${t} not available yet`) && !/sample/i.test(main) && (await p.page.locator(".pw").count()) === 0 && (await p.page.locator('.defi-content a[href="/dashboard/"]').count()) === 1, main);
      await p.ctx.close();
    }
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
