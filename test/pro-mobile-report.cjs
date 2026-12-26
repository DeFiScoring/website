#!/usr/bin/env node
// The mobile report checks of #833 on the built Reports route, at the five
// phone widths, with the page's own modules and a stubbed capability answer.
//
//   npm run build && node test/pro-mobile-report.cjs            run them
//   node test/pro-mobile-report.cjs --record                    and write docs/validation/route-coverage/mobile-report.json
//
// Emulated Chromium: not a phone, not a screen reader, not a real backend.
// scripts/validation/ui-release-gate.mjs reads the record into the release map.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const WIDTHS = [[320, 568], [360, 780], [375, 667], [390, 844], [430, 932]];
const OUT = path.join(__dirname, "../docs/validation/route-coverage/mobile-report.json");
const KEYS = ["preview_in_first_view", "no_pricing_overflow", "correct_client_and_cutoff", "one_handed_stress", "canceled_export", "inaccessible_draft", "stale_source", "evidence_correction"];
// What a check names that no page offers yet. It keeps the check unrun, whatever the rest shows.
const NOT_COVERED = { correct_client_and_cutoff: "the cutoff and the person's own book are checked; no page shows a client's book yet" };
const T = H.counter(), seen = Object.fromEntries(KEYS.map((k) => [k, []]));
H.requireBuilt("dashboard/reports/index.html");

(async () => {
  const caps = await import("../assets/js/pro/capabilities.js");
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/pro-reports/ex-104.json"), "utf8"));
  delete fixture._comment;
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  const one = async ([width, height]) => {
    const ok = (key, name, cond, detail) => { seen[key].push({ width, ok: !!cond }); T.check(`${width}px ${key}: ${name}`, cond, detail); };
    const start = async (user = { id: "u1" }) => {
      const s = { user, sent: [] };
      const r = await H.newPage(browser, base, { width, height, api: (u, route) => {
        const json = (status, b) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
        s.sent.push(route.request().method() + " " + u.pathname);
        if (u.pathname === "/api/v2/reports/capabilities") return json(200, caps.resolveCapabilities({ account: { id: s.user.id, plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }));
        if (u.pathname === "/api/auth/me") return json(200, { user: s.user });
        return json(404, { error: "stubbed" });
      } });
      await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* storage off */ } });
      return Object.assign(s, r);
    };
    const library = async (s) => { await s.page.goto(`${base}/dashboard/reports/`); await s.page.waitForSelector("#pro-library h2"); };
    // Another page hands its book over in this browser's session storage.
    // The device clock stands six hours after the book's cutoff: a book older than a day needs the dated mode first.
    const handOver = async (s, input) => {
      await s.page.clock.setFixedTime(Date.parse(input.cutoff) + 6 * 3600e3);
      const h = { schema: "report-handoff/1", input, view: { book_id: input.book_id, cutoff: input.cutoff, selected: input.positions.map((p) => ({ id: p.id, kind: p.kind, label: p.asset })), excluded: [] } };
      await library(s);
      await s.page.evaluate((v) => sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(v)), h);
      await s.page.goto(`${base}/dashboard/reports/?from=portfolio&template=lending_stress`);
      await s.page.waitForSelector("#pr-preview-btn");
    };
    const press = (s, name) => s.page.getByRole("button", { name, exact: true }).click();
    const doc = async (s) => {
      await s.page.waitForFunction(() => /Disclosures/.test(document.querySelector("#pr-doc")?.contentDocument?.body?.innerText || ""));
      return s.page.evaluate(() => document.querySelector("#pr-doc").contentDocument.body.innerText);
    };
    const inView = (b) => !!b && b.y >= 0 && b.y + b.height <= height && b.x >= 0 && b.x + b.width <= width;

    { // the preview action, the scope and the stress result, by single taps
      const s = await start(); await library(s);
      await press(s, "Lending stress");
      const box = await s.page.locator("#pr-preview-btn").boundingBox();
      ok("preview_in_first_view", "Preview report is on the first screen, before the person scrolls", inView(box), box);
      await press(s, "Preview report");
      const text = await doc(s);
      const label = await s.page.locator("#pro-preview .pr-mode").boundingBox();
      ok("preview_in_first_view", "after the tap, the preview and its label are on screen", inView(label), label);
      ok("one_handed_stress", "the −15% result is reached with two taps: health factor 1.0625, 500 USD left", /1\.0625/.test(text) && /500\.00 USD/.test(text));
      const small = await s.page.locator("#pro-reports button:visible, #pro-reports select:visible, #pro-reports input:not([type=checkbox]):visible").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [e.textContent.trim().slice(0, 20) || e.id, Math.round(r.width), Math.round(r.height)]; }).filter(([, w, h]) => w < 44 || h < 44));
      ok("one_handed_stress", "every control is at least 44 px, and nothing needs a sideways scroll", !small.length && (await H.horizontalOverflow(s.page)) <= 0, small);
      await s.ctx.close();
    }
    { // pricing
      const s = await start(); await s.page.goto(`${base}/pricing/`);
      ok("no_pricing_overflow", "the pricing page fits the screen", (await H.horizontalOverflow(s.page)) <= 0, await H.horizontalOverflow(s.page));
      const cut = await s.page.locator("main, body").first().evaluate((root, w) => [...root.querySelectorAll("h1,h2,h3,button,.price,[class*=price]")].filter((e) => e.getClientRects().length && getComputedStyle(e).position !== "fixed").map((e) => [e.textContent.trim().slice(0, 30), Math.round(e.getBoundingClientRect().right)]).filter(([, r]) => r > w + 1), width);
      ok("no_pricing_overflow", "no heading, price or button is cut off", !cut.length, cut);
      await s.ctx.close();
    }
    { // the book that was handed over, not the sample
      const s = await start(), book = copy(fixture);
      book.book_id = "bk_other"; book.cutoff = book.observed_at = "2026-11-20T06:00:00Z";
      for (const e of book.evidence) e.observed_at = book.cutoff;
      book.fx.EUR.as_of = book.cutoff;
      book.positions.find((p) => p.id === "h1").asset = "OWN-ASSET";
      await handOver(s, book); await press(s, "Preview report");
      const text = await doc(s), screen = await s.page.locator("#pro-reports").innerText();
      ok("correct_client_and_cutoff", "composer, preview and document show the cutoff of the book handed over", (screen.match(/2026-11-20/g) || []).length >= 2 && /2026-11-20/.test(text) && !/2026-12-01/.test(screen + text), screen.slice(0, 400));
      ok("correct_client_and_cutoff", "it is not called sample data", !/simulated|sample/i.test(await s.page.locator("#pro-composer").innerText()));
      await s.ctx.close();
    }
    { // exports that do not finish
      const s = await start(); await library(s);
      await press(s, "Lending stress"); await press(s, "Preview report"); await doc(s); await press(s, "Save draft");
      const stored = () => s.page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([k]) => k.startsWith("defiscoring.pro.reports")).sort()));
      const before = await stored(), n = s.sent.length;
      await s.page.evaluate(() => { document.querySelector("#pr-doc").contentWindow.print = () => {}; }); // the dialog is closed without saving
      await s.page.click("[data-export=pdf]");
      await s.page.waitForFunction(() => document.querySelector("#pr-export-status").textContent.trim());
      const pdf = await s.page.locator("#pr-export-status").innerText();
      ok("canceled_export", "a closed print dialog is not called saved, and the draft is unchanged", !/downloaded|exported|saved to/i.test(pdf) && /If nothing appeared/.test(pdf) && await stored() === before, pdf);
      await s.page.evaluate(() => { URL.createObjectURL = () => { throw new Error("blocked"); }; });
      await s.page.click("[data-export=json]");
      await s.page.waitForFunction(() => /did not start/.test(document.querySelector("#pr-export-status").textContent));
      ok("canceled_export", "a blocked download says so, keeps the draft and the preview, and sends nothing", await stored() === before && await s.page.locator("#pr-doc").count() === 1 && s.sent.length === n, s.sent.slice(n));
      await s.ctx.close();
    }
    { // a saved draft: old sources, then another person on the same phone
      const s = await start(); await library(s);
      await press(s, "Lending stress"); await press(s, "Preview report"); await doc(s); await press(s, "Save draft");
      await library(s);
      const listed = await s.page.locator("[data-open]").getAttribute("data-open");
      await s.page.locator("[data-open]").click(); await doc(s);
      const fresh = s.page.locator("#pr-freshness"); // the fixture's cutoff is 2026-12-01, more than a day ago
      ok("stale_source", "a reopened report says its sources are out of date, beside the figures", await fresh.getAttribute("data-freshness") === "stale" && /2026-12-01/.test(await s.page.locator("#pro-preview").innerText()), await fresh.innerText());
      s.user = { id: "u2" };
      await s.page.goto(`${base}/dashboard/reports/?draft=${encodeURIComponent(listed)}`); await s.page.waitForSelector("#pro-library h2", { state: "attached" }); await s.page.waitForTimeout(200);
      const root = await s.page.locator("#pro-reports").innerText();
      ok("inaccessible_draft", "another account sees neither the draft in the list nor its content by direct link", await s.page.locator("[data-open]").count() === 0 && await s.page.locator("#pr-doc").count() === 0 && !/1\.0625/.test(root), listed);
      ok("inaccessible_draft", "that account still has a way on", await s.page.getByRole("button", { name: "Blank report" }).isEnabled());
      await s.ctx.close();
    }
    { // evidence that is old, then evidence taken back, then the corrected book
      const s = await start(), book = (status) => { const b = copy(fixture); b.evidence[0].status = status; return b; };
      await handOver(s, book("stale")); await press(s, "Preview report");
      await s.page.waitForSelector("#pr-hist, #pr-doc");
      ok("stale_source", "old evidence is not shown as current: a dated historical report must be chosen", await s.page.locator("#pr-doc").count() === 0 && !/1\.0625/.test(await s.page.locator("#pro-preview").innerText()));
      if (await s.page.locator("#pr-hist").count()) await s.page.click("#pr-hist");
      ok("stale_source", "the chosen report is labelled historical", /historical/i.test(await s.page.locator("#pro-preview .pr-mode").innerText()) && /historical/i.test(await doc(s)));
      await handOver(s, book("retracted")); await press(s, "Preview report");
      await s.page.waitForSelector("#pro-preview .pr-mode");
      const text = await s.page.waitForFunction(() => { const d = document.querySelector("#pr-doc"); return d ? d.contentDocument?.body?.innerText : "none"; }).then((h) => h.jsonValue());
      ok("evidence_correction", "evidence taken back withholds the report: no figure on screen or in the document", /Withheld/.test(await s.page.locator("#pro-preview .pr-mode").innerText()) && !/1\.0625|500\.00|12,500/.test(text + await s.page.locator("#pro-reports").innerText()), text.slice(0, 300));
      const old = await s.page.locator("#pro-preview code").first().innerText();
      const fixed = book("current"); fixed.evidence[0].digest = "sha256:" + "4".repeat(64); fixed.positions[0].price = "2400";
      await handOver(s, fixed); await press(s, "Preview report");
      const after = await doc(s);
      ok("evidence_correction", "the corrected book is a new revision with its own figures", /1\.02/.test(after) && !/1\.0625/.test(after) && await s.page.locator("#pro-preview code").first().innerText() !== old);
      await s.ctx.close();
    }
  };

  await Promise.all(WIDTHS.map(one)); // each width has its own browser context
  await browser.close();
  server.close();

  if (process.argv.includes("--record")) {
    const record = {
      version: "mobile-report/1", route: "/dashboard/reports/", pricing_route: "/pricing/", widths: WIDTHS.map(([w]) => w),
      retest: "npm run build && node test/pro-mobile-report.cjs --record",
      environment: "Emulated Chromium (Playwright). /api/* stubbed, synthetic book EX-104. Not a physical phone, not a screen reader, not a real backend.",
      checks: Object.fromEntries(KEYS.map((k) => [k, { assertions: seen[k].length, failed_widths: [...new Set(seen[k].filter((r) => !r.ok).map((r) => r.width))], ...(NOT_COVERED[k] ? { not_covered: NOT_COVERED[k] } : {}) }])),
    };
    fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + "\n");
  }
  console.log(`\npro-mobile-report: ${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
