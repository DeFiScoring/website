#!/usr/bin/env node
// The #136 signed-out research journey, keyboard only, in Chromium at 1280px
// and 390px: home → asset index (filter, sort, announced counts) → asset
// detail ("why this rating") → compare two assets → back. Also: signed-out
// /dashboard/ offers the index next to the connect option, and no research
// page loads the onboarding dialog.
//
// Needs a site built with the research pages (#267 stack) AND the entry
// points switched on:
//   printf 'research_entry: true\n' > /tmp/flag-on.yml
//   SITE_OUT=/tmp/site-on SITE_CONFIG=_config.yml,/tmp/flag-on.yml node scripts/build-site.mjs
//   SITE_DIR=/tmp/site-on node test/research-journey-a11y.cjs
// Turning the flag on is the owner's decision (#376). Until then CI runs
// this file twice (#597), and the flag stays off in _config.yml:
//   control:   node test/research-journey-a11y.cjs --expect-off
//              (default build: passes only on the flag-off refusal)
//   rehearsal: build a flag-on copy elsewhere and point SITE_DIR at it:
//              SITE_OUT="$DIR" SITE_CONFIG=_config.yml,flag-on.yml node scripts/build-site.mjs
//              SITE_DIR="$DIR" node test/research-journey-a11y.cjs
//              (exactly CHECKS_PER_VIEWPORT checks at each viewport, else exit 1)
// Each run prints the browser, Playwright, builder, flag and build digest.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;

// The viewports the journey is prescribed at, and how many checks each must
// run. A count that moves (a check lost or added) fails the run until this
// number is changed on purpose (#597).
const VIEWPORTS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }, { name: "200% zoom", width: 640, height: 450 }];
const CHECKS_PER_VIEWPORT = 20;
const EXPECT_OFF = process.argv.includes("--expect-off");

const REFUSAL = "This build has research_entry off: no /research/ link on the home page.";

// The control (--expect-off) needs the research pages built and the entry
// points off; it exits 0 only on that refusal, 1 on anything else. A missing
// prerequisite page is a failure, not a pass.
function preflight() {
  for (const rel of ["index.html", "research/index.html"]) {
    if (!fs.existsSync(path.join(H.SITE, rel))) {
      console.error(`No ${path.join(H.SITE, rel)}: build the site first (npm run build, or SITE_DIR=<dir>).`);
      process.exit(1);
    }
  }
  const on = H.researchEntryOn();
  const site = H.siteIdentity();
  if (EXPECT_OFF) {
    console.log(`control: research_entry=${on ? "on" : "off"} builder=${H.siteBuilder()} site_dir=${site.dir} site_files=${site.files} site_digest=${site.digest}`);
    if (on) { console.error("FAIL  control: this build has research_entry ON; the control expects the default (off) build."); process.exit(1); }
    console.log(`PASS  control: ${REFUSAL}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- research journey control: refused as expected (research_entry=off, site_digest=${site.digest})\n`); } catch {}
    }
    process.exit(0);
  }
  if (!on) {
    console.error(`${REFUSAL} Build with the flag on (see the header of this file).`);
    process.exit(2);
  }
}

// Press Tab until the focused element matches, or give up.
async function tabTo(page, match, max = 250) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const hit = await page.evaluate(match);
    if (hit) return true;
  }
  return false;
}
const focusedIs = (sel, text) => new Function(`const a = document.activeElement; return !!a && a.matches(${JSON.stringify(sel)})` +
  (text ? ` && /${text}/i.test(a.textContent)` : "") + ";");
const dialogOpen = (page) => page.evaluate(() => [...document.querySelectorAll("dialog[open], [role=dialog]")].some((d) => {
  const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(d).visibility !== "hidden";
}));
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);
const settled = (page, id) => page.waitForFunction((i) => {
  const b = document.getElementById(i);
  return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]') && b.innerHTML.trim() !== "";
}, id, { timeout: 10000 });

async function journey(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await page.goto(base + "/");
  ok(`${vp.name} home: no dialog opens for a signed-out visitor`, !(await dialogOpen(page)));
  const subject = await page.evaluate(() => document.body.innerText);
  ok(`${vp.name} home: the sample score is labelled as a wallet score, not an asset rating`, /wallet credit score/i.test(subject) && /not an asset risk rating/i.test(subject));

  // One activation from home, keyboard only.
  ok(`${vp.name} home → index: reachable by Tab`, await tabTo(page, focusedIs('a[href="/research/"]', "preview the asset index \\(sample data\\)")));
  await Promise.all([page.waitForURL(/\/research\/$/), page.keyboard.press("Enter")]);
  await settled(page, "rs-results");
  ok(`${vp.name} index: loaded with no wallet prompt or dialog`, !(await dialogOpen(page)) && !(await page.$('script[src*="onboarding.js"]')));
  ok(`${vp.name} index: demo rows labelled`, !!(await page.$('#rs-banners [data-state="demo"]')));
  const sev = await page.$eval("#rs-table thead", (t) => t.innerText);
  ok(`${vp.name} index: the score column names its subject and direction`, /severity/i.test(sev), sev);
  ok(`${vp.name} index: snapshot as-of shown`, /2026-12-01/.test(await page.$eval("#rs-table caption", (c) => c.innerText)));

  // Filter by keyboard: a severity band applies when it is chosen; the count changes and is announced.
  const before = await page.$eval("#rs-count", (c) => c.textContent);
  if (await page.isVisible("#rs-fold")) { await page.focus("#rs-fold"); await page.keyboard.press("Enter"); }
  await page.focus("#rs-band");
  await page.selectOption("#rs-band", "low");
  await page.waitForFunction((b) => document.getElementById("rs-count").textContent !== b, before, { timeout: 5000 });
  ok(`${vp.name} index filter: the band is in the address without another press, focus stays on it`, new URL(page.url()).searchParams.get("band") === "low" && await page.evaluate(() => document.activeElement.id) === "rs-band", page.url());
  const after = await page.$eval("#rs-count", (c) => c.textContent);
  ok(`${vp.name} index filter: visible count changes and is announced`, after !== before && await H.heard(page, "research-index", new RegExp(after.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\.$/, ""))), { before, after });

  // Sort by keyboard: the rank header button.
  await page.focus('#rs-table th[data-key="name"] .rs-sort');
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /Sorted by/.test((document.querySelector("#research-index [data-defi-live]") || {}).textContent || ""), null, { timeout: 5000 });
  ok(`${vp.name} index sort: header reports aria-sort and the sort is announced`,
    (await page.$eval('#rs-table th[data-key="name"]', (th) => th.getAttribute("aria-sort"))) === "ascending");

  // Into a detail page by keyboard.
  ok(`${vp.name} index → detail: first asset link reachable by Tab`, await tabTo(page, focusedIs("#rs-table tbody th a")));
  const name = await page.evaluate(() => document.activeElement.textContent.trim());
  await Promise.all([page.waitForURL(/\/research\/asset\//), page.keyboard.press("Enter")]);
  await settled(page, "ra-body");
  const first = await page.$eval(".ra-rating", (e) => e.innerText);
  await page.focus(".ra-about > summary");
  await page.keyboard.press("Enter");
  const rating = await page.$eval(".ra-rating", (e) => e.innerText);
  ok(`${vp.name} detail (${name}): rating names its subject and as-of; "About this rating" opens the subject type and the time`,
    /Asset rating · as of \d{4}-\d\d-\d\d/.test(first) && /SUBJECT\s*asset/i.test(rating) && /\d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(rating), rating.slice(0, 200));
  ok(`${vp.name} detail: "why this rating" from the explanation fields`, !!(await page.$("[data-lead]")) || /No dimension|not shown while a reviewer/.test(await page.$eval("#ra-body", (b) => b.innerText)));
  ok(`${vp.name} detail: no dialog, no onboarding script`, !(await dialogOpen(page)) && !(await page.$('script[src*="onboarding.js"]')));

  // Compare two assets from the Peers section, keyboard only.
  ok(`${vp.name} detail → compare: a peer's Compare link reachable by Tab`, await tabTo(page, focusedIs('[data-section="peers"] li[data-peer] a.rs-btn'), 400));
  await Promise.all([page.waitForURL(/\/research\/compare\//), page.keyboard.press("Enter")]);
  await settled(page, "rc-body");
  const cols = await page.$$eval("#rc-table thead th[data-subject]", (t) => t.length);
  ok(`${vp.name} compare: two assets side by side with the checks shown`, cols === 2 && (await page.$$(".rc-checks li")).length === 4);
  ok(`${vp.name} compare: no page scroll`, await fits(page, vp));

  await page.goBack();
  await settled(page, "ra-body");
  ok(`${vp.name} back: returns to the same detail page`, /\/research\/asset\//.test(page.url()) && (await page.$eval("h1", (h) => h.textContent)).includes(name));
  ok(`${vp.name} journey: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function dashboardGuest(browser, base, vp) {
  const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await page.goto(base + "/dashboard/");
  await page.waitForTimeout(800);
  // The sidebar copy may be off-canvas at 390px; any visible entry counts.
  const visibleIndex = await page.evaluate(() => [...document.querySelectorAll('a[href="/research/"]')].some((a) => {
    const r = a.getBoundingClientRect(); return a.offsetParent && r.width > 0 && r.right > 0 && r.left < innerWidth;
  }));
  const signIn = await page.evaluate(() => [...document.querySelectorAll("#defi-main a[data-gate-signin]")].filter((a) => a.offsetParent).map((a) => [a.textContent.trim(), a.getAttribute("href")]));
  ok(`${vp.name} signed-out /dashboard/: offers the public index, and one way to sign in that comes back here`, !!visibleIndex && signIn.length === 1 && signIn[0][0] === "Sign in" && signIn[0][1].startsWith("/account/?next=") && decodeURIComponent(signIn[0][1]).endsWith("next=/dashboard/"), { visibleIndex, signIn });
  await ctx.close();
}

(async () => {
  preflight();
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const counts = [];
  try {
    H.runIdentity(browser);
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      const before = T.passed + T.failed;
      await journey(browser, base, vp);
      await dashboardGuest(browser, base, vp);
      counts.push({ vp: vp.name, ran: T.passed + T.failed - before });
    }
  } finally {
    await browser.close();
    server.close();
  }
  // Exactly the prescribed number of checks at each viewport (#597).
  for (const c of counts) ok(`${c.vp}: exactly ${CHECKS_PER_VIEWPORT} journey checks ran`, c.ran === CHECKS_PER_VIEWPORT, `${c.ran} ran`);
  console.log(`\nper viewport: ${counts.map((c) => `${c.vp} ${c.ran}`).join(", ")}`);
  console.log(`${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
