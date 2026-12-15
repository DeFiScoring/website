#!/usr/bin/env node
// Shared data states (#138) in a real Chromium: the gallery page
// /dashboard/states-gallery/ at 390px and 1280px, and at 200% zoom.
//
// Not part of `npm test` (needs _site/ and a browser). CI runs it in the
// "Jekyll site build" job of .github/workflows/tests.yml. Locally:
//
//   bundle exec jekyll build
//   node test/states-a11y.cjs
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const URL_PATH = "/dashboard/states-gallery/";
const T = H.counter(); // single tally object
const ok = T.check;

async function gallery(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, vp);
  // Observe aria-busy on the slow fixture from the very first paint.
  await page.addInitScript(() => {
    window.__busySeen = [];
    new MutationObserver((ms) => {
      for (const m of ms) {
        const t = m.target;
        if (m.attributeName === "aria-busy" && t.getAttribute && t.getAttribute("data-fixture") === "slow") {
          window.__busySeen.push(t.getAttribute("aria-busy"));
        }
      }
    }).observe(document, { attributes: true, subtree: true, attributeFilter: ["aria-busy"] });
  });
  await page.goto(base + URL_PATH);
  const states = await page.evaluate(() => Object.keys(window.DefiStatus.STATES));
  ok(`${vp.name}: gallery loads the vocabulary`, states.length >= 11, states.length);

  // Each state's block carries its label in text.
  const labels = await page.evaluate(() => [...document.querySelectorAll("#gallery-blocks .defi-state")].map((el) => ({
    state: el.dataset.state, label: el.querySelector(".defi-state__label strong")?.textContent,
    want: window.DefiStatus.STATES[el.dataset.state].label,
  })));
  ok(`${vp.name}: one block per state`, labels.length === states.length, labels.length);
  ok(`${vp.name}: every block shows its label in text (not colour alone)`,
    labels.every((l) => l.label && l.label === l.want), labels.filter((l) => l.label !== l.want));

  // Badges in the table: visible text, and value column obeys the figure guard.
  const rows = await page.evaluate(() => [...document.querySelectorAll("#gallery-table tbody tr")].map((tr) => ({
    state: tr.dataset.stateRow, badge: tr.querySelector(".defi-state-badge")?.innerText.trim(),
    value: tr.querySelector("td.num")?.innerText.trim(),
  })));
  ok(`${vp.name}: badge row per state with visible text`, rows.length === states.length && rows.every((r) => r.badge && r.badge.length > 2));
  const noFig = ["unavailable", "insufficient", "withheld", "unpriced", "error", "loading"];
  ok(`${vp.name}: states that forbid figures print no digits in the value column`,
    rows.filter((r) => noFig.includes(r.state)).every((r) => !/\d/.test(r.value)), rows.filter((r) => noFig.includes(r.state)));

  // Slow response: busy, then settled.
  await page.waitForFunction(() => !document.querySelector('[data-fixture="slow"]').hasAttribute("aria-busy"), null, { timeout: 5000 });
  const busy = await page.evaluate(() => window.__busySeen);
  ok(`${vp.name}: slow fixture is aria-busy=true while loading, then cleared`,
    busy.includes("true") && (await page.$('[data-fixture="slow"][aria-busy]')) === null, busy);

  const scan = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-fixture]")].map((el) => [
    el.dataset.fixture, { state: el.querySelector(".defi-state")?.dataset.state || null, text: el.innerText },
  ])));
  ok(`${vp.name}: 2-of-5 provider failure reads Partial with '2 of 5 chains unavailable'`,
    scan.partial.state === "partial" && scan.partial.text.includes("2 of 5 chains unavailable"), scan.partial);
  ok(`${vp.name}: all chains failed reads Unavailable`, scan.unavailable.state === "unavailable", scan.unavailable);
  ok(`${vp.name}: unavailable fixture shows no $ amount and no score`,
    !/\$\s?\d/.test(scan.unavailable.text) && !/\b[3-8]\d\d\b/.test(scan.unavailable.text.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, "")),
    scan.unavailable.text);
  ok(`${vp.name}: verified empty wallet reads No holdings`, scan["empty-wallet"].state === "no-holdings", scan["empty-wallet"]);

  // One live region for the view, and it has spoken.
  const live = await page.evaluate(() => [...document.querySelectorAll('[aria-live], [role="status"]')].map((e) => e.textContent));
  ok(`${vp.name}: exactly one live region in the view`, live.length === 1, live);
  ok(`${vp.name}: the live region announced a status change`, live.length === 1 && live[0].length > 0, live);

  // Symbols are decorative; the label is the name.
  const iconsHidden = await page.evaluate(() => [...document.querySelectorAll(".defi-state__icon")].every((e) => e.getAttribute("aria-hidden") === "true"));
  ok(`${vp.name}: state symbols are hidden from assistive technology`, iconsHidden);

  const overflow = await H.horizontalOverflow(page);
  ok(`${vp.name}: no horizontal scrolling`, overflow <= 0, `${overflow}px`);

  // Keyboard: the replay control is reachable and re-runs loading.
  await page.focus("#gallery-replay");
  await page.keyboard.press("Enter");
  const busyAgain = await page.evaluate(() => document.querySelector('[data-fixture="slow"]').getAttribute("aria-busy"));
  ok(`${vp.name}: replay by keyboard sets aria-busy again`, busyAgain === "true", busyAgain);
  ok(`${vp.name}: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

(async () => {
  H.requireBuilt("dashboard/states-gallery/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);
  try {
    for (const vp of [
      { name: "390px", width: 390, height: 844 },
      { name: "1280px", width: 1280, height: 800 },
      // 200% zoom on a 1280px window lays out like a 640px viewport at 2x.
      { name: "200% zoom", width: 640, height: 400, deviceScaleFactor: 2 },
    ]) {
      console.log(`\n${vp.name}`);
      await gallery(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
