#!/usr/bin/env node
// Every built page on a phone, at 390 and 320px: none is wider than the screen
// and no text runs past its right edge. The pages with the dashboard's top bar
// are opened signed in as well, because the bar then holds more.
//
// The same visit reads the outline of the page as a screen reader gets it:
// heading levels that go down by one, and the landmarks of the dashboard pages.
//
//   SITE_DIR=dist node test/page-width.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed. Not a run on a phone.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const ME = { success: true, user: { id: "m", primary_wallet: "0x" + "a1".repeat(20), email: "m@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } };
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

// Boards of the research prototype (#713) whose tab bar is drawn 390px wide, so
// that its last tab is lost at 320px. The list is exact: a board that is
// redrawn has to leave it.
const BOARDS = ["Alerts", "Evidence", "More", "Overview", "Report", "Stress"].map((b) => `/prototype/713/pass1/${b}.html`);

// What a phone visitor loses: the width the page needs, and every line of text
// that runs past the right edge of the screen. Below 720px <body> hides what is
// too wide, so <html> alone reports a good width. Not counted: a line in a box
// that scrolls, and the 1px boxes that hold text for screen readers.
function pastTheEdge() {
  const root = document.documentElement, vw = root.clientWidth, line = document.createRange(), cut = [];
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = texts.nextNode());) {
    const el = n.parentElement;
    if (!n.data.trim() || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    line.selectNodeContents(n);
    const right = Math.max(0, ...[...line.getClientRects()].filter((r) => r.width > 1 && r.height > 1).map((r) => r.right));
    if (right <= vw + 1) continue;
    let lost = true;
    for (let p = el; lost && p !== document.body; p = p.parentElement)
      lost = p.offsetWidth > 1 && !(p.scrollWidth > p.clientWidth && /auto|scroll/.test(getComputedStyle(p).overflowX));
    if (lost) cut.push(`"${n.data.trim().replace(/\s+/g, " ").slice(0, 40)}" to ${Math.round(right)}px`);
  }
  return { needs: Math.max(root.scrollWidth, document.body.scrollWidth), vw, cut };
}

// Headings of the page itself, under its h1: no level is left out on the way
// down. The site footer's column titles are not part of <main>.
function outline() {
  const main = document.querySelector("main") || document.body, skipped = [];
  let level = 1;
  for (const h of main.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    if (!h.checkVisibility() || h.closest(".df-footer")) continue;
    const at = Number(h.tagName[1]);
    if (at > level + 1) skipped.push(`h${level} to h${at} "${h.textContent.trim().replace(/\s+/g, " ").slice(0, 40)}"`);
    level = at;
  }
  const wrong = [], footer = document.querySelector("footer.df-footer");
  if (document.querySelector(".defi-shell")) {
    if (!footer || footer.closest("main, article, section, nav, aside")) wrong.push("the footer is not a landmark of its own");
    const nav = document.querySelector(".defi-sidebar__nav");
    if (!nav || !nav.getAttribute("aria-label")) wrong.push("the menu has no name");
    if (document.querySelectorAll("main").length !== 1) wrong.push("not one main");
  }
  return { skipped, wrong };
}

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);

  const open = async (me) => {
    const { ctx, page } = await H.newPage(browser, base, {
      width: 390, height: 844,
      api: (u, r) => {
        if (r.request().resourceType() === "document") return r.continue(); // /api/ and /api/migration/ are pages
        if (u.pathname === "/api/auth/me") return me ? json(r, 200, me) : json(r, 401, { success: false, error: "unauthenticated" });
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: [] });
        return json(r, 404, { success: false, error: "stubbed" });
      },
    });
    await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    return { ctx, page };
  };

  // The probe itself, on two pages that lose something and one box that scrolls.
  {
    const { ctx, page } = await open(null);
    await page.setContent('<body style="overflow-x:hidden;margin:0"><p style="width:500px">too wide</p></body>');
    const wide = await page.evaluate(pastTheEdge);
    await page.setContent('<body style="margin:0"><p style="overflow:hidden;white-space:nowrap">' + "cut off ".repeat(20) + '</p><p style="overflow:auto;white-space:nowrap">' + "scrolls ".repeat(20) + "</p></body>");
    const text = await page.evaluate(pastTheEdge);
    ok("the probe finds a page that is too wide and a line that is cut, and passes one in a scroll box",
      wide.needs === 500 && text.needs === text.vw && text.cut.length === 1 && /cut off/.test(text.cut[0]), { wide, text });
    await ctx.close();
  }

  const files = fs.readdirSync(H.SITE, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => f.endsWith(".html")).sort();
  const route = (f) => "/" + f.replace(/(^|\/)index\.html$/, "$1");
  const withBar = files.filter((f) => fs.readFileSync(path.join(H.SITE, f), "utf8").includes('class="defi-topbar"'));
  const jobs = [...files.map((f) => [route(f), null]), ...withBar.map((f) => [route(f), ME])];
  const all = jobs.length, bad = { 390: {}, 320: {} }, seen = { 390: 0, 320: 0 }, outlines = [];

  await Promise.all([0, 1].map(async () => {
    const tabs = new Map();
    for (let j; (j = jobs.shift());) {
      const [where, me] = j;
      if (!tabs.has(me)) tabs.set(me, await open(me));
      const { page } = tabs.get(me);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(base + where);
      await page.waitForTimeout(where.startsWith("/prototype/") ? 50 : 250);
      if (!where.startsWith("/prototype/")) {
        const o = await page.evaluate(outline);
        if (o.skipped.length || o.wrong.length) outlines.push([where + (me ? " signed in" : ""), ...o.wrong, ...o.skipped.slice(0, 2)].join(": "));
      }
      for (const width of [390, 320]) {
        if (width === 320) { await page.setViewportSize({ width, height: 640 }); await page.waitForTimeout(50); }
        const m = await page.evaluate(pastTheEdge);
        seen[width]++;
        if (m.needs > m.vw + 1 || m.cut.length) bad[width][where + (me ? " signed in" : "")] = m.needs > m.vw + 1 ? `needs ${m.needs}px` : m.cut.slice(0, 2).join(", ");
      }
    }
    for (const t of tabs.values()) await t.ctx.close();
  }));

  for (const [width, listed] of [[390, []], [320, BOARDS]]) {
    const more = Object.entries(bad[width]).filter(([w]) => !listed.includes(w)), gone = listed.filter((b) => !bad[width][b]);
    ok(`${all} loads of ${files.length} pages fit a ${width}px screen and cut no text${listed.length ? `, except the ${listed.length} listed boards` : ""}`,
      withBar.length > 0 && seen[width] === all && more.length === 0 && gone.length === 0, { loads: seen[width], more: more.slice(0, 8), gone });
  }

  ok("no page leaves out a heading level, and on the dashboard the footer and the menu are landmarks of their own", outlines.length === 0, outlines);

  // Places that have been too narrow for their text, and a link that has to look like one.
  {
    const { ctx, page } = await open(null);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(base + "/");
    await page.evaluate(() => { for (const [e, size] of [...document.querySelectorAll("body *")].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)])) e.style.fontSize = size * 1.3 + "px"; });
    const more = await H.horizontalOverflow(page);
    ok("home page: text 1.3 times as large still fits a 320px screen", more <= 0, more);
    const report = files.filter((f) => /^audits\/[^/]+\/index\.html$/.test(f)).find((f) => fs.readFileSync(path.join(H.SITE, f), "utf8").includes("defi-audit__sev"));
    await page.goto(base + route(report));
    const out = [];
    for (const width of [320, 460, 590, 820]) {
      await page.setViewportSize({ width, height: 640 });
      out.push(...await page.evaluate((w) => [...document.querySelectorAll(".defi-audit__sev .defi-card__title")].filter((t) => { const r = document.createRange(); r.selectNodeContents(t); return r.getBoundingClientRect().right > t.parentElement.getBoundingClientRect().right; }).map((t) => t.textContent + "@" + w), width));
    }
    ok("audit report: the names of the finding counts stay in their boxes", out.length === 0, out);
    await page.goto(base + "/account/");
    await page.waitForFunction(() => window.DefiWalletModal);
    await page.evaluate(() => { window.DefiWalletModal.open(); });
    ok("wallet dialog on the account page: the terms link looks like a link", await page.$eval(".defi-wm__footer a", (a) => getComputedStyle(a).textDecorationLine) === "underline");
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
