#!/usr/bin/env node
// P26 trust boards for #741: pass3/T26Methods (U197 model methodology, new)
// and pass3/T26Phone (global 404, offline, 403, quota, degraded, recovered,
// report and policy states, now addressable with ?scenario=).
// A tests.yml browser step (needs Chromium), like prototype-713-p20-p25.cjs.
// It opens the built prototype pages, so prototype/713/ must be current.
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-t26.cjs [--shots]
//
// For every declared ?scenario= of both boards: no script error, the
// research-prototype label, no document overflow and nothing drawn outside
// the board (content inside its own scroll container excepted) at 390×844,
// 320×568 (with the #905 phone reflow rule for the fixed-width T26Phone),
// 320 with a wide fallback font, and for T26Methods 1440×900 and 1440 at
// 200% zoom; every control named. Then Tab order with visible focus, 44 px
// targets, and the U197 and recovery journeys.
// --shots writes screenshots to docs/design/issue-713/qa/s16/.
// Headless Chromium emulation of a design prototype: not a device or
// screen-reader test, and not backend behaviour.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.env.SITE_DIR = path.resolve(__dirname, "..");
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const SHOTS = process.argv.includes("--shots");
const SHOT_DIR = path.resolve(__dirname, "../docs/design/issue-713/qa/s16");
const REFLOW_905 = ".p713-fixed{max-width:100%}.p713-fixed>*{max-width:100%}";
const PHONE = [
  { id: "390", width: 390, height: 844, dsf: SHOTS ? 2 : 1 },
  { id: "320", width: 320, height: 568, reflow: true },
  { id: "320 wide font", width: 320, height: 568, reflow: true, wideFont: true },
];
const DESK = [{ id: "1440", width: 1440, height: 900 }, { id: "1440@200%", width: 720, height: 450, dsf: 2 }];
const BOARDS = {
  T26Methods: { scens: ["index", "card", "legacy", "draft", "retired", "notscored", "missing", "loading", "offline", "error"], views: PHONE.concat(DESK) },
  T26Phone: { scens: ["offline", "nf", "forbidden", "quota", "degraded", "ok", "report", "pol"], views: PHONE },
};

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d)}`); };
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });

  async function open(board, scenario, v = PHONE[0]) {
    const r = await H.newPage(browser, base, { width: v.width, height: v.height, deviceScaleFactor: v.dsf || 1 });
    const consoleErrors = [];
    const failedReqs = [];
    r.page.on("requestfailed", (q) => failedReqs.push(q.url()));
    r.page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    await r.page.goto(`${base}/prototype/713/pass3/${board}.html${scenario ? "?scenario=" + scenario : ""}`, { waitUntil: "load" });
    if (v.reflow) await r.page.addStyleTag({ content: REFLOW_905 });
    if (v.wideFont) await r.page.addStyleTag({ content: '#dc-root *{font-family:"DejaVu Sans Mono",monospace!important}' });
    await r.page.waitForSelector("#dc-root > *");
    // The harness blocks other origins; the Inter stylesheet's failed load is expected.
    const fontOnly = failedReqs.every((u) => u.startsWith("https://fonts.googleapis.com/"));
    r.consoleErrors = fontOnly ? consoleErrors.filter((e) => !/^Failed to load resource/.test(e)) : consoleErrors.concat(failedReqs);
    r.text = () => r.page.locator("#dc-root").innerText();
    // the state itself, without the state table and engineering notes under it
    r.stateText = async () => (await r.text()).split("\nState table")[0];
    r.btn = (name) => r.page.locator("#dc-root").getByRole("button", { name, exact: false }).first();
    r.visible = (sel) => r.page.evaluate((s) => { const e = document.querySelector(s); return !!e && e.getBoundingClientRect().height > 0; }, sel);
    return r;
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOT_DIR, name + ".png") }); };

  // ---------------------------------------------------------------- sweep
  for (const [board, { scens, views }] of Object.entries(BOARDS)) {
    console.log(`\n${board}: ${scens.length} scenarios × ${views.length} views`);
    for (const v of views) {
      const bad = [];
      for (const sc of scens) {
        const r = await open(board, sc, v);
        const m = await r.page.evaluate(() => {
          const root = document.getElementById("dc-root");
          const rb = root.firstElementChild.getBoundingClientRect();
          const inScroller = (el) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return true; return false; };
          let outside = 0;
          for (const el of root.querySelectorAll("*")) {
            const b = el.getBoundingClientRect();
            if (!b.width || inScroller(el)) continue;
            if (b.right > rb.right + 1 || b.left < rb.left - 1) outside++;
          }
          const unnamed = [...root.querySelectorAll("button,a[href],input,select,textarea")].filter((el) => {
            const n = (el.getAttribute("aria-label") || el.innerText || el.labels?.[0]?.innerText || "").trim();
            return !n;
          }).length;
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, outside, unnamed, label: /Research prototype · simulated data/.test(root.innerText) };
        });
        if (m.overflow > 0) bad.push([sc, "document overflow " + m.overflow]);
        if (m.outside) bad.push([sc, m.outside + " elements outside the board"]);
        if (m.unnamed) bad.push([sc, m.unnamed + " unnamed controls"]);
        if (!m.label) bad.push([sc, "no research-prototype label"]);
        if (r.errors.length || r.consoleErrors.length) bad.push([sc, r.errors.concat(r.consoleErrors)]);
        if (SHOTS && board === "T26Methods" && ["index", "card", "retired"].includes(sc) && ["390", "320", "1440"].includes(v.id)) await shot(r.page, `${board}-${sc}-${v.id}`);
        if (SHOTS && board === "T26Phone" && ["forbidden", "degraded"].includes(sc) && v.id === "390") await shot(r.page, `${board}-${sc}-390`);
        await r.ctx.close();
      }
      ok(`${board} @ ${v.id}${v.reflow ? " (with #905 reflow rule)" : ""}: every scenario renders, fits, names its controls, no errors`, bad.length === 0, bad.slice(0, 6));
    }

    const r = await open(board, null);
    const stops = [];
    for (let i = 0; i < 60; i++) {
      await r.page.keyboard.press("Tab");
      const f = await r.page.evaluate(() => {
        const el = document.activeElement;
        if (!el || !document.getElementById("dc-root").contains(el)) return null;
        const cs = getComputedStyle(el);
        const b = el.getBoundingClientRect();
        return { tag: el.tagName, name: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 40), outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2, h: Math.round(b.height) };
      });
      if (f) stops.push(f);
    }
    const noRing = stops.filter((s) => !s.outline);
    ok(`${board}: Tab reaches ${stops.length} stops, each with a 2px focus outline`, stops.length > 8 && noRing.length === 0, noRing.slice(0, 5));
    const small = stops.filter((s) => s.h < 44 && !["INPUT", "DIV"].includes(s.tag));
    ok(`${board}: every focusable button and link is at least 44 px high`, small.length === 0, small.slice(0, 5));
    await r.ctx.close();
  }

  // ------------------------------------------------ U197 journeys (T26Methods)
  console.log("\nU197 journeys (T26Methods)");
  {
    let r = await open("T26Methods", "index");
    let t = await r.text();
    ok("phone index: every entry has a version and an effective-date chip", /hf-demo\.1/.test(t) && /Effective 14 Nov 2026 · simulated/.test(t) && /No effective date · thresholds not measured/.test(t) && (await r.visible(".mh-list")) && !(await r.visible(".mh-card")));
    ok("phone index: says how many asset classes are shown and that no composite number exists", /3 of 8 shown here/.test(t) && /No composite number combines them/.test(t));
    await r.btn("Health factor (specimen)").click();
    t = await r.text();
    ok("phone: opening a card replaces the list and shows a back control", (await r.visible(".mh-card")) && !(await r.visible(".mh-list")) && (await r.btn("All models").isVisible()));
    ok("card: version, scale direction, inputs, exclusions, abstention and change history", ["hf-demo.1", "higher is safer", "Inputs", "Exclusions", "never dropped from a total", "Abstention", "What changed"].every((k) => t.includes(k)));
    const fx = r.page.locator('#dc-root [role="region"][aria-label^="Formula"]');
    ok("card: the formula sits in a labelled, focusable scroll region with a text equivalent", (await fx.count()) === 1 && (await fx.getAttribute("tabindex")) === "0" && /In words: multiply eligible collateral/.test(t));
    await r.btn("All models").click();
    ok("back: All models returns to the index", (await r.visible(".mh-list")) && !(await r.visible(".mh-card")));
    await r.btn("Wallet score").click();
    t = await r.text();
    ok("legacy wallet card: 300 to 850, higher is better, never combined with protocol safety", /300 to 850: higher is better/.test(t) && /never combined/.test(t));
    await r.btn("All models").click();
    await r.btn("Stablecoins: Algorithmic").click();
    t = await r.text();
    ok("draft card: rating withheld with reason class_model_not_ready, risk 0 to 100 where higher means more risk", /Overall rating withheld/.test(t) && /class_model_not_ready/.test(t) && /higher number means more risk/.test(t));
    await r.ctx.close();

    r = await open("T26Methods", "retired");
    t = await r.text();
    ok("retired card: labelled retired, stored results stay readable", /Retired · replaced/.test(t) && /stay readable, dated and labelled retired/.test(t));
    await r.btn("Open the replacement").click();
    t = await r.text();
    ok("retired → replacement opens rwa-risk@0.1.0-draft", /rwa-risk@0\.1\.0-draft/.test(t) && /Real-world assets/.test(t));
    await r.ctx.close();

    r = await open("T26Methods", "notscored");
    t = await r.text();
    ok("not scored: no model, listed as excluded exposure, never removed from a total", /No model/.test(t) && /never removed from a displayed total/.test(t));
    await r.ctx.close();

    r = await open("T26Methods", "missing");
    t = await r.text();
    ok("missing card: says so without inventing one, offers the index and a report link", /No model card at this address/.test(t) && (await r.page.locator('#dc-root a[href*="T26Help"]').count()) >= 1);
    await r.btn("Open the model index").click();
    ok("missing → Open the model index shows the index", await r.visible(".mh-list"));
    await r.ctx.close();

    r = await open("T26Methods", "loading");
    t = await r.stateText();
    ok("loading: no version numbers drawn while loading", /Loading the model index/.test(t) && !/hf-demo|@0\.1\.0/.test(t));
    await r.ctx.close();

    r = await open("T26Methods", "offline");
    t = await r.text();
    ok("offline: saved index shown, dated 12:00:18 UTC", /Showing the model index saved at 12:00:18 UTC/.test(t) && (await r.visible(".mh-list")));
    await r.btn("Try again").click();
    ok("offline → Try again once: still offline, says so", /Still offline/.test(await r.text()));
    await r.btn("Try again").click();
    ok("offline → Try again twice: back online, index unchanged since 12:00:18", /Back online at 12:03:30 UTC/.test(await r.text()));
    await r.ctx.close();

    r = await open("T26Methods", "error");
    t = await r.stateText();
    ok("error: nothing shown in place of versions, with retry and service status", /The model index did not load/.test(t) && !/hf-demo/.test(t) && (await r.page.locator('#dc-root a[href*="T26Status"]').count()) === 1);
    await r.btn("Try again").click();
    ok("error → Try again once: still not loading", /Still not loading/.test(await r.text()));
    await r.btn("Try again").click();
    ok("error → Try again twice: index loads", await r.visible(".mh-list"));
    await r.ctx.close();

    r = await open("T26Methods", "index", DESK[0]);
    ok("1440: index and card side by side", (await r.visible(".mh-list")) && (await r.visible(".mh-card")) && !(await r.btn("All models").isVisible()));
    await r.btn("Protocol safety score").click();
    t = await r.text();
    ok("1440: picking a model updates the card and marks it current", /protocol-safety@legacy-2026/.test(t) && (await r.btn("Protocol safety score").getAttribute("aria-current")) === "true" && (await r.visible(".mh-list")));
    await r.ctx.close();
  }

  // ------------------------------------------- recovery journeys (T26Phone)
  console.log("\nGlobal recovery journeys (T26Phone, 390×844)");
  {
    const want = { nf: /Page not found/, offline: /You are offline/, forbidden: /You do not have access/, quota: /Monthly scan budget reached/, degraded: /Live results paused/, ok: /Back online/, report: /Report an issue/, pol: /Policies and contact/ };
    const bad = [];
    for (const [sc, re] of Object.entries(want)) {
      const r = await open("T26Phone", sc);
      const t = await r.text();
      if (!re.test(t)) bad.push(sc);
      if ((await r.btn(sc === "nf" ? "404" : sc === "forbidden" ? "403" : sc === "ok" ? "Recovered" : sc === "pol" ? "Policies" : sc[0].toUpperCase() + sc.slice(1)).getAttribute("aria-pressed")) !== "true") bad.push(sc + " tab not pressed");
      await r.ctx.close();
    }
    ok("each ?scenario= opens its state with the matching tab pressed", bad.length === 0, bad);
    let r = await open("T26Phone", "forbidden");
    let t = await r.text();
    ok("403: says access is needed and shows nothing of the content, with a way back", /We do not show what it contains/.test(t) && !/P-01|EX-104|Book North/.test(t) && (await r.page.locator('#dc-root a[href="Main.html"], #dc-root a[href*="Main"]').count()) >= 1);
    await r.ctx.close();
    r = await open("T26Phone", "degraded");
    t = await r.text();
    ok("degraded: dated notice, live values suppressed, exports keep dated evidence", /stale since 12:02:00 UTC/.test(t) && /suppressed/.test(t) && /EX-104/.test(t));
    await r.ctx.close();
    r = await open("T26Phone", "quota");
    t = await r.text();
    ok("quota: existing results stay readable; no partial scan shown as complete", /stay readable and dated/.test(t) && /No partial scan is shown as complete/.test(t));
    await r.ctx.close();
  }

  await browser.close();
  server.close();
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed · emulation in headless Chromium`);
  console.log(`suite-result ${JSON.stringify({ suite: "prototype-713-t26", passed, failed: results.length - passed, total: results.length })}`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
