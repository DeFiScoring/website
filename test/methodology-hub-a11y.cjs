#!/usr/bin/env node
// Methodology hub (#220) in a real Chromium at 320px, 390px, 1280px and 200%
// zoom: /methodology/models/ and every generated card page, signed out.
//
// Expected values come from scripts/methodology-hub.mjs buildHub(), which reads
// the model cards, gate-status.md and the registry, so the test fails when the
// served page and those records disagree.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
//   bundle exec jekyll build && node test/methodology-hub-a11y.cjs
// SHOTS_DIR=<dir> also writes a screenshot of each page and width.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const VPS = [
  { name: "320px", width: 320, height: 720 },
  { name: "390px", width: 390, height: 844 },
  { name: "1280px", width: 1280, height: 900 },
];
const SHOTS = process.env.SHOTS_DIR || null;

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

async function hub(browser, base, vp, HUB) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, deviceScaleFactor: SHOTS ? 2 : 1 });
  const res = await page.goto(base + "/methodology/models/");
  ok(`${vp.name} hub: served`, res && res.status() === 200);
  ok(`${vp.name} hub: signed out, no wallet prompt`, !(await page.isVisible("text=Connect a wallet").catch(() => false)));
  ok(`${vp.name} hub: no horizontal page scroll`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));

  const summary = await page.$eval("[data-gate-summary]", (el) => ({ text: el.innerText, passed: el.dataset.passed, classes: el.dataset.classes }));
  ok(`${vp.name} hub: gate summary equals the registry records (${HUB.passed} of ${HUB.classes.length})`,
    summary.passed === String(HUB.passed) && summary.classes === String(HUB.classes.length) && new RegExp(`${HUB.passed} of ${HUB.classes.length} asset classes`).test(summary.text), summary);
  if (HUB.passed === 0) ok(`${vp.name} hub: says that every overall rating is withheld, without a reason code`, /No asset risk rating is published: every asset's overall rating is withheld\./.test(summary.text) && !/_/.test(summary.text), summary.text);

  // The scores in use are open; drafts and older models are folded, and open with the keyboard.
  const live = await page.$$eval("table.mh-index tbody tr", (trs) => trs.filter((tr) => tr.checkVisibility()).map((tr) => tr.dataset.model));
  ok(`${vp.name} hub: only the live scores are open at first`, live.sort().join() === "protocol-safety,wallet-credit", live);
  for (const s of await page.$$("details.mh-fold > summary")) {
    await s.focus();
    const m = await s.evaluate((e) => ({ h: e.getBoundingClientRect().height, ring: getComputedStyle(e).outlineStyle }));
    await page.keyboard.press("Enter");
    ok(`${vp.name} hub: a fold is 44px tall, shows its focus and opens with Enter`, m.h >= 44 && m.ring !== "none" && await s.evaluate((e) => e.parentElement.open), m);
  }

  const tables = await page.$$eval("table.mh-index", (ts) => ts.map((t) => ({ caption: (t.querySelector("caption") || {}).textContent || "", cols: [...t.querySelectorAll("thead th")].every((th) => th.getAttribute("scope") === "col"), rows: [...t.querySelectorAll("tbody tr")].every((tr) => tr.querySelector("th[scope=row]")) })));
  ok(`${vp.name} hub: every table has a caption, column headers and row headers`, tables.length >= 2 && tables.every((t) => t.caption && t.cols && t.rows), tables);

  const rows = await page.$$eval("table.mh-index tbody tr", (trs) => trs.map((tr) => ({ model: tr.dataset.model, version: (tr.querySelector('[data-label="Version"]') || {}).innerText, overall: (tr.querySelector('[data-label="Overall ratings"], [data-label="Status"]') || {}).innerText, href: (tr.querySelector("th a") || {}).getAttribute ? tr.querySelector("th a").getAttribute("href") : null })));
  for (const c of HUB.cards) {
    const r = rows.find((x) => x.model === c.slug);
    ok(`${vp.name} hub: ${c.slug} listed with registered version ${c.version_id} and its card link`, r && r.version === c.version_id && r.href === `/methodology/models/${c.slug}/`, r);
  }
  for (const u of HUB.uncarded) ok(`${vp.name} hub: ${u.version_id} listed without a card, not invented`, rows.some((r) => r.model === u.family_id && r.version === u.version_id && r.href === null && /No model card/.test(r.overall)));
  const gatedRows = rows.filter((r) => HUB.cards.some((c) => c.slug === r.model && c.kind === "gated" && c.gate && c.gate.gate_state !== "passed"));
  ok(`${vp.name} hub: every class not passed shows its overall rating withheld, never a number`, gatedRows.length > 0 && gatedRows.every((r) => /^Withheld: class model not ready$/.test(r.overall.trim())), gatedRows);

  if (vp.width < 760) {
    const reflow = await page.$eval("table.mh-index tbody td[data-label]", (td) => getComputedStyle(td, "::before").content);
    ok(`${vp.name} hub: rows reflow into labelled blocks`, /Scale/.test(reflow), reflow);
    const thead = await page.$eval("table.mh-index thead", (el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, inTree: el.querySelectorAll("th").length }; });
    ok(`${vp.name} hub: column headers hidden visually but kept for assistive technology`, thead.w <= 1 && thead.h <= 1 && thead.inTree === 4, thead);
    const target = await page.$$eval("table.mh-index tbody th a", (as) => Math.min(...as.map((a) => a.getBoundingClientRect().height)));
    ok(`${vp.name} hub: model links are at least 24px tall to tap (WCAG 2.5.8)`, target >= 24, target);
  }

  // Keyboard: Tab reaches the first model link; Enter opens its card.
  await page.focus("body");
  let reached = false;
  for (let i = 0; i < 80 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(() => document.activeElement && document.activeElement.matches("table.mh-index tbody th a"));
  }
  ok(`${vp.name} hub: Tab reaches the first model link`, reached);
  const first = await page.evaluate(() => document.activeElement.getAttribute("href"));
  const visibleFocus = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0; });
  ok(`${vp.name} hub: focused link shows a visible outline`, visibleFocus);
  await Promise.all([page.waitForURL("**" + first), page.keyboard.press("Enter")]);
  ok(`${vp.name} hub: Enter opens the card page`, new URL(page.url()).pathname === first, page.url());
  await page.goBack();
  ok(`${vp.name} hub: Back returns to the hub`, new URL(page.url()).pathname === "/methodology/models/");
  await shot(page, `hub-${vp.name}`);
  ok(`${vp.name} hub: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function cards(browser, base, vp, HUB, overallText) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, deviceScaleFactor: SHOTS ? 2 : 1 });
  for (const c of HUB.cards) {
    const res = await page.goto(base + `/methodology/models/${c.slug}/`);
    ok(`${vp.name} ${c.slug}: served`, res && res.status() === 200);
    const facts = await page.$$eval(".mh-facts > div", (ds) => Object.fromEntries(ds.map((d) => [d.querySelector("dt").textContent.trim(), d.querySelector("dd").textContent.trim()])));
    ok(`${vp.name} ${c.slug}: version, gate and overall-rating facts equal the records`,
      facts["Version"] === c.version_id && (c.kind === "legacy" ? facts["Status"] === overallText(c) && /^\d+ to \d+, higher is (better|safer)$/.test(facts["Scale"]) : facts["Overall ratings"] === overallText(c) && "Readiness review" in facts && "Registry state" in facts), facts);
    const sections = await page.$$eval("section > h2", (hs) => hs.map((h) => h.textContent.trim()));
    ok(`${vp.name} ${c.slug}: every public card section rendered, including limitations and prohibited uses`,
      JSON.stringify(sections) === JSON.stringify(c.sections.map((s) => s.heading)) && sections.includes("Uses it must not be put to") && sections.includes("Known limitations and failure modes"), sections);
    ok(`${vp.name} ${c.slug}: no horizontal page scroll`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    const regions = await page.$$eval(".mh-scroll", (rs) => rs.map((r) => ({ tab: r.tabIndex, label: r.getAttribute("aria-label"), caption: !!r.querySelector("caption") })));
    ok(`${vp.name} ${c.slug}: every card table is a focusable, labelled scroll region with a caption`, regions.every((r) => r.tab === 0 && r.label && r.caption), regions);
    const links = await page.$$eval("#methodology-card a[href]", (as) => as.map((a) => a.getAttribute("href")));
    ok(`${vp.name} ${c.slug}: links are https, site-relative or in-page only`, links.every((h) => /^(https:\/\/|\/|#)/.test(h)), links.filter((h) => !/^(https:\/\/|\/|#)/.test(h)));
    ok(`${vp.name} ${c.slug}: links back to the hub, and its notes for maintainers are folded`, links.includes("/methodology/models/") && await page.$$eval("details.mh-maintainers", (ds) => ds.length === 1 && !ds[0].open));
    ok(`${vp.name} ${c.slug}: no link to the source repository`, !links.some((h) => /github\.com\/DeFiScoring/i.test(h)));
    if (c.kind === "gated" && c.gate && c.gate.gate_state !== "passed") {
      const text = await page.$eval("#methodology-card", (el) => el.innerText);
      ok(`${vp.name} ${c.slug}: states that no overall rating is published`, /publishes no overall rating/.test(text));
    }
    if (c.slug === "wallet-credit") ok(`${vp.name} ${c.slug}: links the wallet methodology page`, links.includes("/methodology/"));
    if (c.slug === HUB.cards[0].slug) {
      // Keyboard: the first table-of-contents link moves to its section.
      const toc = await page.$eval(".mh-toc a", (a) => a.getAttribute("href"));
      // landing.css scrolls smoothly, and headless Chromium sometimes stops that
      // animation after one frame (about 1 run in 7 here; it never stops with
      // instant scrolling, and disabling scroll anchoring does not help). The
      // check is that Enter reaches the section, so it runs as a visitor who asked
      // for reduced motion, which landing.css serves with instant scrolling. The
      // smooth-scroll animation itself is not covered.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.focus(".mh-toc a");
      await page.keyboard.press("Enter");
      // The hash lands asynchronously after the key press: wait for the section
      // to be in view rather than reading the URL or position at once.
      const moved = await page.waitForFunction((h) => {
        const t = document.querySelector(h);
        if (location.hash !== h || !t) return false;
        const top = t.getBoundingClientRect().top;
        return top >= 0 && top < innerHeight;
      }, toc, { timeout: 5000 }).then(() => true, () => false);
      const top = await page.$eval(toc, (el) => el.getBoundingClientRect().top);
      ok(`${vp.name} ${c.slug}: table of contents link moves to its section`, moved && top >= 0 && top < vp.height, { hash: new URL(page.url()).hash, top });
      await page.emulateMedia({ reducedMotion: null });
      await shot(page, `card-${c.slug}-${vp.name}`);
    }
  }
  ok(`${vp.name} cards: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function zoom(browser, base, HUB) {
  // 200% zoom of a 1280px window is a 640px CSS viewport at scale 2.
  const { ctx, page, errors } = await H.newPage(browser, base, { width: 640, height: 450, deviceScaleFactor: 2 });
  for (const url of ["/methodology/models/", ...HUB.cards.map((c) => `/methodology/models/${c.slug}/`)]) {
    await page.goto(base + url);
    ok(`200% zoom ${url}: no horizontal page scroll`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
  }
  ok("200% zoom: no page errors", errors.length === 0, errors);
  await ctx.close();
}

async function linked(browser, base) {
  const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900 });
  await page.goto(base + "/methodology/");
  const hrefs = await page.$$eval("a[href]", (as) => as.map((a) => a.getAttribute("href")));
  ok("methodology page links the model hub", hrefs.some((h) => h === "/methodology/models/"));
  const sm = fs.readFileSync(path.join(H.SITE, "sitemap.xml"), "utf8");
  ok("hub and card pages are in the sitemap", /\/methodology\/models\/<\/loc>/.test(sm) && /\/methodology\/models\/wallet-credit\/<\/loc>/.test(sm));
  await ctx.close();
}

async function reading(browser, base) {
  // The last sections of a page cannot reach the top of a tall window.
  const { ctx, page } = await H.newPage(browser, base, { width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const url of ["/methodology/corrections/", "/methodology/capitalization/"]) {
    await page.goto(base + url);
    const last = page.locator(".doc-toc__rail a").last();
    const name = await last.textContent();
    const marked = () => page.waitForFunction((t) => document.querySelector(".doc-toc__rail [aria-current]")?.textContent === t, name, { timeout: 3000 }).then(() => true, () => false);
    await last.click();
    ok(`1920px ${url}: the last entry of the contents list is marked after a click`, await marked(), name);
    await page.goto(base + url + "?again");
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    ok(`1920px ${url}: and after reading to the end`, await marked(), name);
  }
  // Text enlarged on its own, without zooming the page.
  await page.goto(base + "/pricing/");
  for (const [k, widths] of [[1.5, [1024, 1100, 1280]], [2, [1024, 1280, 1440]]]) {
    await page.reload();
    await page.evaluate((x) => {
      const all = [...document.querySelectorAll(".ds-nav *")], px = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
      all.forEach((e, i) => e.style.setProperty("font-size", px[i] * x + "px", "important"));
    }, k);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      const past = await page.evaluate(() => Math.max(...[...document.querySelectorAll(".ds-nav a")].map((a) => a.getBoundingClientRect().right)) - innerWidth);
      ok(`${width}px, text at ${k * 100}%: the header keeps every link inside the window`, past <= 0, past);
    }
  }
  await ctx.close();
}

(async () => {
  H.requireBuilt("methodology/models/index.html");
  const { buildHub, overallText } = await import("../scripts/methodology-hub.mjs");
  const HUB = buildHub();
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VPS) {
      console.log(`\n${vp.name}`);
      await hub(browser, base, vp, HUB);
      await cards(browser, base, vp, HUB, overallText);
    }
    console.log("\n200% zoom");
    await zoom(browser, base, HUB);
    console.log("\nlinks");
    await linked(browser, base);
    await reading(browser, base);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
