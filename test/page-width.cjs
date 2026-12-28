#!/usr/bin/env node
// Every built page on a phone, at 390 and 320px: none is wider than the screen
// and no text runs past its right edge. The pages with the dashboard's top bar
// are opened signed in as well, because the bar then holds more.
//
// The same visit reads the outline of the page as a screen reader gets it:
// heading levels that go down by one, and the landmarks of the dashboard pages.
//
// The pages are open on a touch screen, so the visit also measures what a finger
// and an eye need: the height of the controls, the text and the edge of the
// fields, and that no text is under 12px, there and on a wide screen.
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

// Text under 12px, as "size text". Not counted: the labels of a chart's scale.
function smallText() {
  const out = new Set(), texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = texts.nextNode());) {
    const el = n.parentElement, size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 12 && n.data.trim() && !el.closest("svg") && el.checkVisibility()) out.add(`${size}px "${n.data.trim().slice(0, 30)}"`);
  }
  return [...out];
}

// Controls that are too low for a finger and fields that are hard to see or make
// an iPhone zoom. A control may be 44px high itself, or answer to a press in an
// area around it: there a neighbour can take a few pixels, so 40 are enough.
function hardToUse() {
  const out = [], name = (e) => `${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") || e.textContent.trim() || e.name || e.id).replace(/\s+/g, " ").slice(0, 30)}"`;
  if (!matchMedia("(pointer: coarse)").matches) return ["not a touch screen"];
  const parse = (c) => { const n = (c.match(/[\d.]+/g) || []).map(Number); return { rgb: n.slice(0, 3), a: n.length > 3 ? n[3] : 1 }; };
  const over = (top, under) => top.rgb.map((v, i) => v * top.a + under[i] * (1 - top.a));
  const lum = (rgb) => rgb.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const behind = (el) => { const layers = []; for (let p = el; p; p = p.parentElement) { const c = parse(getComputedStyle(p).backgroundColor); layers.push(c); if (c.a === 1) break; } return layers.reverse().reduce((u, c) => over(c, u), [255, 255, 255]); };
  for (const e of document.querySelectorAll('button, summary, select, textarea, input:not([type="hidden"], [type="checkbox"], [type="radio"]), .defi-btn, .ds-btn, .defi-sidebar__link')) {
    let r = e.getBoundingClientRect();
    if (r.width < 2 || r.right < 0 || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (r.height < 43.5) {
      e.scrollIntoView({ block: "center", behavior: "instant" });
      r = e.getBoundingClientRect();
      let reach = 0;
      for (let y = r.top - 30; y < r.bottom + 30; y++) if (e.contains(document.elementFromPoint(r.left + r.width / 2, y))) reach++;
      if (reach < 40) out.push(`${name(e)} is ${Math.round(reach)}px high`);
    }
    if (!/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) || /^(button|submit|file|range)$/.test(e.type)) continue;
    const cs = getComputedStyle(e), around = behind(e.parentElement), edge = contrast(over(parse(cs.borderBottomColor), around), around);
    if (parseFloat(cs.fontSize) < 16) out.push(`${name(e)} has ${cs.fontSize} text`);
    if (parseFloat(cs.borderBottomWidth) < 1 || edge < 3) out.push(`${name(e)} has an edge of ${edge.toFixed(1)}:1`);
    if (e.placeholder) {
      const p = getComputedStyle(e, "::placeholder"), c = parse(p.color), field = behind(e);
      c.a *= Number(p.opacity);
      if (contrast(over(c, field), field) < 4.5) out.push(`${name(e)} has a faint placeholder`);
    }
  }
  return [...new Set(out)];
}

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);

  const open = async (me) => {
    const { ctx, page } = await H.newPage({ newContext: (o) => browser.newContext({ ...o, hasTouch: true }) }, base, {
      width: 390, height: 844,
      api: (u, r) => {
        if (r.request().resourceType() === "document") return r.continue(); // /api/ and /api/migration/ are pages
        if (u.pathname === "/api/auth/me") return me ? json(r, 200, me) : json(r, 401, { success: false, error: "unauthorized" });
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
    await page.setContent('<body style="background:#111;color:#eee"><button style="height:30px">low</button><button style="height:44px">fine</button><button style="height:24px;position:relative"><i style="position:absolute;inset:-10px 0"></i></button><input name="q" placeholder="x" style="height:44px;box-sizing:border-box;font-size:13px;background:#111;border:1px solid #333"><style>::placeholder{color:#444}</style><p style="font-size:11px">tiny</p><svg><text style="font-size:9px" y="9">300</text></svg></body>');
    const found = [await page.evaluate(hardToUse), await page.evaluate(smallText)];
    ok("the probe finds a low button, a field with small text, a faint edge and a faint hint, and small text, and passes the rest",
      found[0].length === 4 && /low.*30px high/.test(found[0][0]) && /13px text/.test(found[0][1]) && /edge/.test(found[0][2]) && /placeholder/.test(found[0][3]) && found[1].join() === '11px "tiny"', found);
    await ctx.close();
  }

  const files = fs.readdirSync(H.SITE, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => f.endsWith(".html")).sort();
  const route = (f) => "/" + f.replace(/(^|\/)index\.html$/, "$1");
  const withBar = files.filter((f) => fs.readFileSync(path.join(H.SITE, f), "utf8").includes('class="defi-topbar"'));
  const jobs = [...files.map((f) => [route(f), null]), ...withBar.map((f) => [route(f), ME])];
  const all = jobs.length, bad = { 390: {}, 320: {} }, seen = { 390: 0, 320: 0 }, outlines = [], hard = {}, small = {};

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
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const t = await page.evaluate(smallText);
          if (t.length) small[`${where}${me ? " signed in" : ""} at ${width}px`] = t.slice(0, 3);
        }
        const h = await page.evaluate(hardToUse);
        if (h.length) hard[where + (me ? " signed in" : "")] = h.slice(0, 3);
      }
      for (const width of [390, 320]) {
        if (width === 320) { await page.setViewportSize({ width, height: 640 }); await page.waitForTimeout(50); }
        let m = await page.evaluate(pastTheEdge);
        // A chart takes a moment to follow the new width. A page that stays too wide still fails.
        for (let i = 0; i < 4 && (m.needs > m.vw + 1 || m.cut.length); i++) { await page.waitForTimeout(250); m = await page.evaluate(pastTheEdge); }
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

  ok("on a touch screen every control is 44px high, and every field has 16px text, an edge and a hint that can be seen", Object.keys(hard).length === 0, Object.entries(hard).slice(0, 8));
  ok("no text is under 12px, on a phone or on a wide screen", Object.keys(small).length === 0, Object.entries(small).slice(0, 8));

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

  // Signed out, the dashboard home loads without moving, and its sample stays readable.
  {
    const { ctx, page } = await H.newPage(browser, base, { api: async (u, r) => {
      await new Promise((go) => setTimeout(go, 300));
      return json(r, u.pathname === "/api/auth/me" ? 401 : 404, { success: false, error: "stubbed" });
    } });
    await ctx.addInitScript(() => {
      window.tops = [];
      const look = () => { const e = document.querySelector(".defi-content"); if (e) { const y = Math.round(e.getBoundingClientRect().top + scrollY); if (window.tops.at(-1) !== y) window.tops.push(y); } requestAnimationFrame(look); };
      look();
    });
    const moved = {};
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(base + "/dashboard/");
      await page.waitForFunction(() => document.getElementById("defi-wallet-status").textContent === "Not signed in" && document.querySelector("#defi-fiat-pref select"));
      await page.waitForTimeout(150);
      const tops = await page.evaluate(() => window.tops);
      if (tops.length !== 1) moved[width] = tops;
    }
    ok("dashboard home, signed out: the content keeps its place while the page loads, at 390, 360 and 320px", Object.keys(moved).length === 0, moved);
    const over = [];
    for (const [where, width] of [["/dashboard/", 390], ["/dashboard/score/", 390], ["/dashboard/", 1440]]) for (const k of [1, 1.5, 2]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(base + where);
      await page.waitForSelector("[data-gate-sample] svg, .defi-gate__sample svg");
      await page.waitForFunction(() => document.querySelector(".defi-gate__sample .defi-cred__readout")?.getClientRects().length);
      const gap = await page.evaluate((x) => {
        const all = [...document.querySelectorAll("body *")].filter((e) => !e.closest("svg")), px = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
        all.forEach((e, i) => e.style.setProperty("font-size", px[i] * x + "px", "important"));
        const at = (s) => document.querySelector(".defi-gate__sample " + s).getBoundingClientRect();
        return Math.round(at("figcaption").top - at(".defi-cred__scale").bottom);
      }, k);
      if (gap < 0) over.push([where, width, k, gap]);
    }
    ok("the sample score: the line that calls it a sample stays below the number with text at 100, 150 and 200%", over.length === 0, over);
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
