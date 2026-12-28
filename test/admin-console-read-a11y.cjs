#!/usr/bin/env node
// The read-only console pages (#244, #241) in a real Chromium at 1280px and
// 390px, against the real Worker over the node:sqlite D1 shim: every role gets
// the sections its permissions allow and nothing else, by keyboard only.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/admin-console-read-a11y.cjs
"use strict";
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const PAGES = { nodes: "registry.read", models: "model.read", incidents: "audit.read", universe: "universe.read" };
for (const p of Object.keys(PAGES)) H.requireBuilt(`admin/${p}/index.html`);
const c = H.counter(), ok = c.check;

(async () => {
  const [{ consoleWorld }, { MATRIX, ROLES }] = await Promise.all([import("./lib/console-world.mjs"), import("../worker/lib/permissions.js")]);
  const w = consoleWorld();
  let who = "auditor", sent = [];
  const api = async (u, route) => {
    const q = route.request(); sent.push(q.method());
    const r = await w.call(who, u.pathname + u.search, { method: q.method() });
    return route.fulfill({ status: r.status, contentType: "application/json", body: r.text });
  };
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const open = async (vp, page, query = "") => {
    const x = await H.newPage(browser, base, { width: vp, height: 844, api });
    await x.page.goto(`${base}/admin/${page}/${query}`);
    await x.page.waitForFunction(() => !/^\s*Loading/.test(document.querySelector("main").textContent));
    return x;
  };
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) for (const p of Object.keys(PAGES)) {
      const n = (s) => `${vp}px ${p}: ${s}`;
      who = "auditor"; sent = [];
      const { ctx, page, errors } = await open(vp, p);
      const text = await page.textContent("main");
      ok(n("the auditor gets the section, with no control in it"), !(await page.$("main [data-gate]")) && !(await page.$("main button, main form, main input, main select, main textarea")) && text.trim().length > 40, text.slice(0, 200));
      ok(n("only reads were sent"), sent.length > 0 && sent.every((m) => m === "GET"), sent);
      ok(n("no sideways scroll of the page"), await H.horizontalOverflow(page) <= 0, await H.horizontalOverflow(page));
      ok(n("one h1, and the current page marked in the navigation"), (await page.$$("h1")).length === 1 && await page.getAttribute(`nav a[aria-current="page"]`, "href").then((h) => h.endsWith(`/admin/${p}/`)));
      ok(n("links are at least 44px high"), !(await page.$$eval("nav a", (l) => l.filter((a) => a.getBoundingClientRect().height < 44).length)));
      const reached = await page.evaluate(() => [...document.querySelectorAll("main *")].filter((e) => e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(e).overflowX) && e.tabIndex < 0).map((e) => e.className || e.tagName));
      ok(n("what scrolls sideways can be reached by keyboard"), !reached.length, reached);
      const stops = new Set();
      for (let i = 0; i < 25; i++) { await page.keyboard.press("Tab"); stops.add(await page.evaluate(() => (document.activeElement.tagName + " " + document.activeElement.textContent.trim()).slice(0, 40))); }
      ok(n("Tab reaches the skip link and every section"), stops.has("A Skip to content") && ["Nodes", "Models", "Incidents", "Universe"].every((t) => stops.has("A " + t)), [...stops]);
      ok(n("no page error, nothing kept in the browser"), !errors.length && await page.evaluate(() => localStorage.length + sessionStorage.length) === 0, errors);
      await ctx.close();
    }
    {
      // Going back by keyboard in a low window: the sticky bar covers nothing.
      who = "auditor";
      const { ctx, page } = await open(1280, "nodes");
      await page.setViewportSize({ width: 1280, height: 400 });
      await page.evaluate(() => { const all = document.querySelectorAll("main a, main button, main [tabindex='0']"); all[all.length - 1].focus(); scrollTo(0, document.documentElement.scrollHeight); });
      const under = []; let back = 0;
      for (; back < 60; back++) {
        await page.keyboard.press("Shift+Tab");
        const at = await page.evaluate(() => { const e = document.activeElement; return e.closest("main") && { name: e.textContent.trim().slice(0, 40), top: e.getBoundingClientRect().top, bar: document.querySelector(".ds-admin__topbar").getBoundingClientRect().bottom, high: e.offsetHeight }; });
        if (!at) break;
        if (at.high < 200 && at.top < at.bar - 1) under.push(at);
      }
      ok("Shift+Tab: no control ends up under the bar", back > 3 && !under.length, { back, under });
      await ctx.close();
    }
    for (const role of Object.keys(ROLES)) {
      const wrong = [];
      for (const [p, action] of Object.entries(PAGES)) {
        who = role;
        const { ctx, page } = await open(1280, p), gated = !!(await page.$("main [data-gate]"));
        if (gated === MATRIX[role].includes(action) || (gated && /ep_fx|al1/.test(await page.content()))) wrong.push(p);
        await ctx.close();
      }
      ok(`${role}: sees exactly the sections the permission matrix allows`, !wrong.length, wrong);
    }
    who = "infra_operator";
    let x = await open(390, "nodes");
    ok("390px list: the quarantined node is first, its state in view without scrolling, and one line counts the states",
      await x.page.$eval("tbody tr", (r) => r.dataset.endpoint === "ep_fx_eth" && r.children[1].textContent === "Quarantined" && r.children[1].getBoundingClientRect().right <= innerWidth)
      && await x.page.$$eval("tbody tr", (l) => l.length).then(async (n) => await x.page.textContent(".ds-nodes__summary") === `${n} endpoints · 1 quarantined · ${n - 1} registered, not verified`), await x.page.textContent(".ds-nodes__summary"));
    await x.ctx.close();
    x = await open(390, "nodes", "?id=ep_fx_eth");
    ok("390px: one node shows its quarantine and reason, without a control", /lag over budget/.test(await x.page.textContent("main")) && !(await x.page.$("main button")) && await H.horizontalOverflow(x.page) <= 0, await x.page.textContent("main"));
    await x.ctx.close();
    who = null;
    x = await open(390, "models");
    ok("signed out: asked to sign in, no data", await x.page.getAttribute("main [data-gate]", "data-gate") === "reauth" && /^Sign in required/.test((await x.page.textContent("main")).trim()));
    ok("signed out: signing in leads back to this page", await x.page.getAttribute("main [data-gate] a", "href") === "/account/?next=%2Fadmin%2Fmodels%2F");
    await x.ctx.close();
    x = await open(390, "nodes", "?id=ep_fx_eth");
    ok("signed out on one node: signing in leads back to that node", await x.page.getAttribute("main [data-gate] a", "href") === "/account/?next=" + encodeURIComponent("/admin/nodes/?id=ep_fx_eth"));
    await x.ctx.close();
    w.env.ADMIN_CONSOLE_READS_ENABLED = undefined; who = "owner";
    x = await open(390, "incidents");
    ok("switched off: not found, not an empty history", !!(await x.page.$("main [data-gate]")) && !/No incident is recorded/.test(await x.page.textContent("main")));
    await x.ctx.close();
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
