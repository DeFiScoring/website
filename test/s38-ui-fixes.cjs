#!/usr/bin/env node
// Browser checks for the S38 route-sweep fixes (#1032–#1039, #1043 incl. the
// shared wallet-bar session-ended signal). Each
// check asserts the rendered result, not an attribute: #1032 shipped because
// the admin suite read `hidden` on a DOM stub while CSS kept the card on
// screen.
//
// Then what a phone or a small window changes on every kind of page: the score
// first on the Overview, the audit directory, the sticky headers, the scroll
// boxes of the reading pages, and last, every built page at 390 and 320px.
//
//   SITE_DIR=dist node test/s38-ui-fixes.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed. Not a device or screen-reader run.
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const WALLET = "0x" + "a1".repeat(20);
const ME = {
  admin: { success: true, user: { id: "a", primary_wallet: WALLET, email: "ops@example.test", is_admin: true }, subscription: { tier: "pro", status: "active" } },
  member: { success: true, user: { id: "m", primary_wallet: WALLET, email: "m@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } },
  free: { success: true, user: { id: "f", primary_wallet: WALLET, email: "f@example.test", is_admin: false }, subscription: { tier: "free", status: "none" } },
};
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

// WCAG relative-luminance contrast of an element's text on its own solid
// background, or on the nearest ancestor with one.
function contrastOf(sel) {
  const el = document.querySelector(sel);
  if (!el) return null;
  const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  let bg = null;
  for (let p = el; p && !bg; p = p.parentElement) {
    const c = rgb(getComputedStyle(p).backgroundColor);
    if (c.length >= 3 && (c.length < 4 || c[3] > 0.95)) bg = c;
  }
  bg = bg || [255, 255, 255];
  const a = lum(rgb(getComputedStyle(el).color)), b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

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

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  const open = async (route, { me = null, api, width = 1440, height = 900 } = {}) => {
    const { ctx, page, errors } = await H.newPage(browser, base, {
      width, height,
      api: (u, r) => {
        if (r.request().resourceType() === "document") return r.continue(); // /api/ and /api/migration/ are pages
        if (u.pathname === "/api/auth/me") return me ? json(r, 200, me) : json(r, 401, { success: false, error: "unauthenticated" });
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: [] });
        if (api) return api(u, r);
        return json(r, 404, { success: false, error: "stubbed" });
      },
    });
    await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await page.goto(base + route);
    await page.waitForTimeout(1200);
    return { ctx, page, errors };
  };

  // A script listed twice runs twice: every Alerts button was bound twice, so
  // "+ Add rule" opened the form and closed it again.
  {
    const twice = [];
    const fs = require("fs"), path = require("path");
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) return walk(f);
      if (!f.endsWith(".html")) return;
      const srcs = [...fs.readFileSync(f, "utf8").matchAll(/<script\b[^>]*\bsrc="([^"?]+)/g)].map((m) => m[1]);
      const dup = srcs.filter((s, i) => srcs.indexOf(s) !== i);
      if (dup.length) twice.push([path.relative(H.SITE, f), ...dup]);
    });
    walk(H.SITE);
    ok("no built page loads the same script twice", twice.length === 0, twice);
    for (const kind of ["rule", "channel"]) {
      const posts = [];
      const { ctx, page } = await open("/dashboard/alerts/", { me: ME.member, api: (u, r) => {
        if (r.request().method() === "POST") posts.push(u.pathname);
        return json(r, 200, { success: true, channels: [], rules: [], deliveries: [] });
      } });
      await page.click(`#${kind}-new-btn`);
      ok(`alerts: "+ Add ${kind}" opens its form`, await page.locator(`#${kind}-form`).isVisible());
      if (kind === "channel") {
        await page.fill("#channel-destination", "someone@example.test");
        await page.click("#channel-form button[type=submit]");
        await page.waitForTimeout(400);
        ok("alerts: one submit sends one request", posts.length === 1, posts);
      }
      await ctx.close();
    }
  }

  {
    // The saved wallet is still restored on the scanner, whose scripts load
    // around the layout's single wallet-connect.js.
    const { ctx, page } = await open("/account/privacy/", { me: ME.member });
    await page.evaluate((w) => localStorage.setItem("defi.wallet", w), WALLET);
    await page.goto(base + "/dashboard/scanner/");
    await page.waitForTimeout(1200);
    const ui = await page.evaluate(() => ({ text: document.getElementById("defi-scanner-wallet").textContent, connect: document.getElementById("defi-scanner-connect").hidden, module: !!window.DefiWallet }));
    ok("scanner: a saved wallet is restored", ui.text.includes(WALLET) && ui.connect && ui.module, ui);
    await ctx.close();
  }

  // #1032 admin console
  for (const width of [390, 1440]) {
    let { ctx, page } = await open("/admin/", { me: ME.admin, width });
    ok(`#1032 admin@${width}: lockout card is not rendered`, await page.locator("#admin-gate").isHidden());
    ok(`#1032 admin@${width}: one h1`, (await page.locator("h1:visible").count()) === 1);
    await ctx.close();
  }
  {
    const { ctx, page } = await open("/admin/", { me: ME.member, width: 390 });
    ok("#1032 non-admin: gate shows 'Admin access only'", (await page.locator("#admin-gate-title").textContent({ timeout: 3000 }).catch(() => null)) === "Admin access only");
    ok("#1032 non-admin: header does not say 'Not signed in'", /Signed in · no admin access/.test(await page.locator("#admin-me").innerText()));
    await ctx.close();
  }

  // #1033 prose link contrast
  for (const [route, sel] of [["/dashboard/settings/", 'main a[href="/api/"]'], ["/dashboard/score/", 'main a[href="/api/"]'], ["/admin/nodes/", "main a"]]) {
    // Signed out: every API call answers 401, which is when /admin/nodes/
    // offers its "Sign in from the dashboard" link.
    const { ctx, page } = await open(route, { api: (u, r) => json(r, 401, { success: false, error: "unauthenticated" }) });
    await page.waitForSelector(sel, { timeout: 5000 }).catch(() => {});
    const c = await page.evaluate(contrastOf, sel);
    ok(`#1033 ${route}: prose link contrast ≥ 4.5:1`, c !== null && c >= 4.5, c && c.toFixed(2));
    await ctx.close();
  }

  // #1034 skip link
  for (const route of ["/dashboard/score/", "/dashboard/reports/", "/admin/"]) {
    const { ctx, page } = await open(route, { me: route === "/admin/" ? ME.admin : null });
    await page.keyboard.press("Tab");
    const first = await page.evaluate(() => ({ text: document.activeElement.textContent.trim(), top: document.activeElement.getBoundingClientRect().top }));
    const isSkip = first.text === "Skip to content";
    ok(`#1034 ${route}: first Tab stop is a visible skip link`, isSkip && first.top >= 0, first);
    // Enter on anything else (the brand link on main) would navigate away.
    if (isSkip) { await page.keyboard.press("Enter"); await page.keyboard.press("Tab"); }
    ok(`#1034 ${route}: after the skip link, focus is inside <main>`, isSkip && await page.evaluate(() => !!document.activeElement.closest("main")));
    await ctx.close();
  }

  // #1036 scanner
  {
    const { ctx, page } = await open("/dashboard/scanner/", { width: 390, height: 844 });
    const c = await page.evaluate(contrastOf, "#defi-scanner-connect");
    ok("#1036 scanner: Connect Wallet contrast ≥ 4.5:1", c >= 4.5, c && c.toFixed(2));
    ok("#1036 scanner: one h1", (await page.locator("h1:visible").count()) === 1);
    ok("#1036 scanner: title names the brand once", (await page.title()) === "Wallet Scanner — DeFi Scoring", await page.title());
    await ctx.close();
  }

  // #1037 labels
  for (const [route, sel, me] of [["/badge/", "#badge-addr"], ["/admin/", "#users-q", ME.admin], ["/dashboard/market-intel/", "#intel-admin-token"], ["/dashboard/market-intel/", "#intel-window"]]) {
    const { ctx, page } = await open(route, { me });
    const name = await page.evaluate((s) => { const e = document.querySelector(s); return e && (e.getAttribute("aria-label") || (e.labels && e.labels[0] && e.labels[0].textContent) || ""); }, sel);
    ok(`#1037 ${route} ${sel}: has an accessible name`, !!(name && name.trim()), name);
    await ctx.close();
  }

  // #1038 badge reflow
  {
    const { ctx, page } = await open("/badge/", { width: 320, height: 568 });
    ok("#1038 /badge/ at 320: no horizontal overflow", (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await ctx.close();
  }

  // #1043 Alerts: a failed load is not an empty list
  const alertsWith = async (status, label) => {
    const { ctx, page } = await open("/dashboard/alerts/", {
      me: ME.member, width: 390, height: 844,
      api: (u, r) => u.pathname.startsWith("/api/alerts/") ? json(r, status, { success: false, error: label }) : json(r, 404, { success: false }),
    });
    await page.waitForTimeout(800);
    return { ctx, page };
  };
  {
    const { ctx, page } = await alertsWith(401, "unauthenticated");
    ok("#1043 alerts 401: no 'No rules configured yet'", await page.locator("#rules-empty").isHidden());
    ok("#1043 alerts 401: no 'No delivery channels yet'", await page.locator("#channels-empty").isHidden());
    const t = await page.locator("#rules-error").innerText({ timeout: 3000 }).catch(() => "");
    ok("#1043 alerts 401: says the session ended and nothing was deleted", /session has ended/.test(t) && /Nothing was deleted/.test(t), t);
    await ctx.close();
  }
  {
    const { ctx, page } = await alertsWith(503, "unavailable");
    const t = await page.locator("#channels-error").innerText({ timeout: 3000 }).catch(() => "");
    ok("#1043 alerts 503: says nothing changed and offers retry", /could not be loaded just now/.test(t) && (await page.locator("#channels-error [data-alerts-retry]").count()) === 1, t);
    // Retry after recovery: the real (empty) state replaces the failure.
    await page.unroute("**/*").catch(() => {});
    await page.route("**/*", (r) => {
      const u = new URL(r.request().url());
      if (u.origin !== base) return r.abort();
      if (u.pathname === "/api/auth/me") return json(r, 200, ME.member);
      if (u.pathname === "/api/alerts/channels") return json(r, 200, { success: true, channels: [] });
      if (u.pathname === "/api/alerts/rules") return json(r, 200, { success: true, rules: [] });
      if (u.pathname.startsWith("/api/")) return json(r, 404, { success: false });
      return r.continue();
    });
    const canRetry = (await page.locator("#channels-error [data-alerts-retry]").count()) === 1;
    if (canRetry) { await page.click("#channels-error [data-alerts-retry]"); await page.waitForTimeout(600); }
    ok("#1043 alerts retry: failure cleared, true empty state shown",
      canRetry && await page.locator("#channels-error").isHidden() && await page.locator("#channels-empty").isVisible());
    await ctx.close();
  }

  // #1043 wallet bar: once a data call answers 401 while /api/auth/me still
  // says signed in (a session that ended mid-task), the bar stops presenting
  // the wallet and plan as live and one shared notice says so.
  const all401 = (u, r) => json(r, 401, { success: false, error: "unauthenticated" });
  const bar = (page) => page.evaluate(() => {
    const vis = (s) => { const e = document.querySelector(s); return !!e && !e.hidden && getComputedStyle(e).display !== "none" && e.getClientRects().length > 0; };
    const link = document.querySelector("#defi-session-ended-signin");
    return {
      notice: vis("#defi-session-ended"),
      noticeText: (document.querySelector("#defi-session-ended") || {}).textContent || "",
      href: link ? link.getAttribute("href") : null,
      status: (document.querySelector("#defi-wallet-status") || {}).textContent || "",
      tier: vis("#defi-tier-pill"),
      picker: vis("#defi-wallet-picker"),
      quota: vis("#defi-quota-widget"),
      connect: ((document.querySelector("#defi-connect-btn") || {}).textContent || "").trim(),
    };
  });
  for (const [route, width] of [["/dashboard/watchlist/", 390], ["/dashboard/reports/", 390], ["/dashboard/settings/", 390], ["/dashboard/alerts/", 1440]]) {
    const { ctx, page } = await open(route, { me: ME.member, width, height: width === 390 ? 844 : 900, api: all401 });
    await page.waitForTimeout(600);
    const b = await bar(page);
    ok(`#1043 bar ${route}@${width}: shared 'session ended' notice is shown`, b.notice && /session has ended/.test(b.noticeText) && /Nothing you saved was deleted/.test(b.noticeText), b);
    ok(`#1043 bar ${route}@${width}: wallet and plan no longer shown as live`, b.status === "Session ended" && !b.tier && !b.picker && !b.quota, b);
    ok(`#1043 bar ${route}@${width}: sign-in returns to this page`, b.connect === "Sign in again" && b.href === "/account/?next=" + encodeURIComponent(route), b);
    await ctx.close();
  }
  {
    const { ctx, page } = await open("/dashboard/watchlist/", { me: ME.member, width: 320, height: 568, api: all401 });
    await page.waitForTimeout(600);
    ok("#1043 bar at 320: notice shown without horizontal overflow", (await bar(page)).notice && (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await ctx.close();
  }
  {
    // Control: other failures (404/5xx) are not an ended session.
    const { ctx, page } = await open("/dashboard/watchlist/", { me: ME.member, width: 390, height: 844, api: (u, r) => json(r, 503, { success: false }) });
    await page.waitForTimeout(600);
    const b = await bar(page);
    ok("#1043 bar control: a 503 leaves the session shown as live", !b.notice && b.tier && b.status !== "Session ended", b);
    // A rejected sign-in code under /api/auth/ is not an ended session either.
    await page.evaluate(() => fetch("/api/auth/email/verify", { method: "POST" }).catch(() => {}));
    await page.waitForTimeout(300);
    ok("#1043 bar control: a 401 from /api/auth/email/verify is ignored", !(await bar(page)).notice);
    await ctx.close();
  }
  {
    // Signed out from the start: no session to end, no notice.
    const { ctx, page } = await open("/dashboard/watchlist/", { width: 390, height: 844, api: all401 });
    await page.waitForTimeout(600);
    const b = await bar(page);
    ok("#1043 bar signed out: no 'session ended' notice", !b.notice && b.status === "Not signed in", b);
    await ctx.close();
  }
  {
    // Late expiry and recovery: the bar is live, a later call answers 401,
    // then signing in again (DefiAuth.refresh with a live /me) clears it.
    let expire = false;
    const { ctx, page } = await open("/dashboard/watchlist/", {
      me: ME.member, width: 390, height: 844,
      api: (u, r) => expire ? all401(u, r) : json(r, 404, { success: false, error: "stubbed" }),
    });
    ok("#1043 bar late: live before the 401", !(await bar(page)).notice && (await bar(page)).tier);
    expire = true;
    await page.evaluate(() => fetch("/api/quota", { credentials: "include" }).catch(() => {}));
    await page.waitForTimeout(300);
    const b = await bar(page);
    ok("#1043 bar late: a later 401 ends the session in the bar", b.notice && b.status === "Session ended" && !b.tier, b);
    ok("#1043 bar late: DefiAuth exposes the signal", await page.evaluate(() => window.DefiAuth.snapshot().sessionExpired === true && window.DefiAuth.isSessionExpired()));
    expire = false;
    await page.evaluate(() => window.DefiAuth.refresh());
    await page.waitForTimeout(300);
    const after = await bar(page);
    ok("#1043 bar recovery: a live /me clears the notice and restores the bar", !after.notice && after.tier && after.status !== "Session ended", after);
    await ctx.close();
  }

  // #1043 every other signed-in surface: a 401 or 403 (and a 503) is never an
  // empty list, a zero, a cached copy or another provider's figures. The 200
  // control proves the true empty state still shows.
  {
    const EMPTY = {
      "/api/alerts/deliveries": { success: true, deliveries: [] }, "/api/alerts/channels": { success: true, channels: [] },
      "/api/alerts/rules": { success: true, rules: [] }, ["/api/watchlist/" + WALLET]: { success: true, items: [] },
      "/api/wallet-score": { success: true, scored: false, score: null, pillars: {} },
      "/api/portfolio": { success: true, positions: [], total_value_usd: 0, fiat: "USD" },
    };
    const CACHED = "cached-elsewhere";
    const answer = (status, except) => (u, r) => {
      if (except && except[u.pathname]) return json(r, except[u.pathname], { success: false });
      if (status !== 200) return json(r, status, { success: false, error: "stubbed" });
      if (u.pathname.startsWith("/api/votes/")) return json(r, 200, { success: true, total: 0, up: 0, down: 0, score: null, quorum: 25, verified: false });
      return EMPTY[u.pathname] ? json(r, 200, EMPTY[u.pathname]) : json(r, 404, { success: false });
    };
    // Each surface: what it says when truly empty, and what it says on a refusal.
    const SURFACES = [
      { route: "/dashboard/alerts/", at: "#alerts-app", empty: /No alert deliveries yet/, 401: /session has ended, so your delivery history/, 403: /delivery history could not be loaded/ },
      { route: "/dashboard/", at: "#defi-watchlist", empty: /No items yet/, 401: /session has ended, so your watchlist/, 403: /do not have access to this watchlist/ },
      { route: "/dashboard/score/", at: "#score-main", empty: /No score yet/, 401: /Session ended — sign in again/, 403: /Score access denied/ },
      { route: "/dashboard/portfolio/", at: "#port-main", empty: /\$0\.00|No native balances/, 401: /session has ended.*see your balances/i, 403: /do not have access to these balances/ },
      { route: "/dashboard/risk-profiler/", at: "[data-defi-votes]", empty: /Awaiting quorum \(0\/25\)/i, 401: /session has ended/, 403: /do not have access to these votes/ },
    ];
    const jobs = [];
    for (const sf of SURFACES) for (const status of [200, 401, 403, 503]) jobs.push(async () => {
      const external = [];
      const { ctx, page } = await open("/account/privacy/", { me: ME.member, width: 390, height: 844, api: answer(status) });
      page.on("request", (q) => { if (/\/api\/onchain\/|\/onchain\//.test(q.url())) external.push(q.url()); });
      await page.evaluate(([w, c]) => localStorage.setItem("defi.watchlist." + w, JSON.stringify([{ item: c, kind: "protocol", label: c }])), [WALLET, CACHED]);
      await page.goto(base + sf.route);
      await page.waitForTimeout(1800);
      const t = await page.locator(sf.at).first().innerText({ timeout: 3000 }).catch(() => "");
      const name = `#1043 ${sf.route} ${sf.at} ${status}`;
      if (status === 200) ok(`${name}: the true empty state still shows`, sf.empty.test(t), t.slice(0, 400));
      else ok(`${name}: never the empty state`, t !== "" && !sf.empty.test(t), t.slice(0, 400));
      if (status === 401 || status === 403) {
        ok(`${name}: says why`, sf[status].test(t), t.slice(0, 400));
        ok(`${name}: no fallback read, no cached copy`, external.length === 0 && !t.includes(CACHED), external);
      }
      if (sf.route.endsWith("/score/") && status !== 200) ok(`${name}: no pillar count, total or computed date`, !/pillars read|\/ 100|Computed/.test(t), t.slice(0, 400));
      await ctx.close();
    });
    jobs.push(async () => {
      // The portfolio service is down and the fallback is refused.
      const { ctx, page } = await open("/dashboard/portfolio/", { me: ME.member, api: answer(503, { "/api/onchain/snapshot": 403 }) });
      const t = await page.locator("#port-main").innerText();
      ok("#1043 portfolio: a refused fallback read is a refusal, not $0", /do not have access to these balances/.test(t) && !/\$0/.test(t), t.slice(0, 300));
      await ctx.close();
    });
    jobs.push(async () => {
      // An edit refused mid-task: said so, and not kept as if it were saved.
      let status = 200;
      const { ctx, page } = await open("/dashboard/", { me: ME.member, api: (u, r) => u.pathname.startsWith("/api/watchlist/") && status !== 200 ? json(r, status, { success: false }) : answer(200)(u, r) });
      status = 401;
      await page.selectOption("#defi-wl-protocol", { index: 1 });
      await page.waitForTimeout(500);
      const t = await page.locator("#defi-watchlist").innerText();
      ok("#1043 watchlist: a refused save says the change was not saved and takes no more edits",
        /last change was not saved/.test(t) && !/offline/.test(t) && (await page.locator("#defi-wl-protocol").count()) === 0, t);
      await ctx.close();
    });
    jobs.push(async () => {
      // The rule form reads wallets and channels too.
      const { ctx, page } = await open("/dashboard/alerts/", { me: ME.member, api: answer(403) });
      await page.click("#rule-new-btn");
      await page.waitForTimeout(500);
      const t = await page.locator("#rule-channels").innerText();
      ok("#1043 rule form 403: refused channels are not 'add a channel first'", /could not be loaded/.test(t) && !/Add a delivery channel/.test(t), t);
      await ctx.close();
      const w = await open("/dashboard/alerts/", { me: ME.member, api: answer(403) });
      await w.page.unroute("**/*").catch(() => {});
      await w.page.route("**/api/wallets", (r) => json(r, 403, { success: false }));
      await w.page.route("**/api/auth/me", (r) => json(r, 200, ME.member));
      await w.page.evaluate(() => window.DefiAuth.refresh());
      await w.page.click("#rule-new-btn");
      await w.page.waitForTimeout(500);
      const o = await w.page.locator("#rule-wallet").textContent();
      ok("#1043 rule form 403: a refused wallet list is not 'No linked wallets'", /could not be loaded/.test(o) && !/No linked wallets/.test(o), o);
      await w.ctx.close();
    });
    // The session can answer before dashboard.js has loaded. The page must still
    // learn which wallet is signed in, or that nobody is.
    const OTHER = "0x" + "b2".repeat(20);
    for (const [label, me, status, stored, want, never] of [
      ["signed in", ME.member, 200, null, /No score yet/, /Sign in with your wallet/],
      ["ended session", ME.member, 401, null, /Session ended — sign in again/, /Sign in with your wallet/],
      ["refused", ME.member, 403, null, /Score access denied/, /Sign in with your wallet/],
      ["signed out, earlier wallet saved", null, 200, OTHER, /Sign in with your wallet/, /No score yet/],
    ]) jobs.push(async () => {
      const { ctx, page } = await open("/account/privacy/", { me, api: answer(status) });
      await page.evaluate((w) => w ? localStorage.setItem("defi.wallet", w) : localStorage.removeItem("defi.wallet"), stored);
      let session = false, early = null;
      page.on("response", (r) => { if (r.url().includes("/api/auth/me")) session = true; });
      await page.route(/\/assets\/js\/dashboard\.js/, async (r) => {
        for (let i = 0; i < 50 && !session; i++) await new Promise((d) => setTimeout(d, 50));
        await new Promise((d) => setTimeout(d, 400));
        early = await page.evaluate(() => window.DefiAuth.snapshot().ready && !window.DefiState);
        await r.continue();
      });
      await page.goto(base + "/dashboard/score/");
      await page.waitForTimeout(1200);
      const t = await page.evaluate(() => document.getElementById("defi-main").innerText);
      ok(`#1043 late dashboard.js, ${label}: the session did answer first`, early === true, early);
      ok(`#1043 late dashboard.js, ${label}: the page follows the session`, want.test(t) && !never.test(t), t.slice(0, 600));
      ok(`#1043 late dashboard.js, ${label}: active wallet`, (await page.evaluate(() => window.DefiState.wallet)) === (me ? WALLET : null));
      await ctx.close();
    });
    jobs.push(async () => {
      // A rule half typed when the session ended is still there after signing in.
      let status = 200;
      const LISTS = { ...EMPTY, "/api/alerts/channels": { success: true, channels: [{ id: "c1", kind: "email", destination: "a***@example.test", is_verified: 1 }, { id: "c2", kind: "webhook", destination: "https://hooks.example.test", is_verified: 1 }] } };
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => {
        if (status !== 200) return json(r, status, { success: false, error: "unauthenticated" });
        if (u.pathname === "/api/auth/me") return json(r, 200, ME.member);
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: [{ wallet_address: WALLET, is_primary: 1 }] });
        return LISTS[u.pathname] ? json(r, 200, LISTS[u.pathname]) : json(r, 404, { success: false });
      } });
      await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
      const form = () => page.evaluate(() => ({ shown: getComputedStyle(document.getElementById("rule-form")).display !== "none", kind: document.getElementById("rule-kind").value,
        threshold: document.getElementById("rule-threshold").value, wallet: document.getElementById("rule-wallet").value,
        channels: [...document.querySelectorAll("#rule-channels input")].map((c) => c.checked) }));
      await page.goto(base + "/dashboard/alerts/");
      await page.waitForTimeout(1500);
      await page.click("#rule-new-btn");
      await page.selectOption("#rule-kind", "health_factor");
      await page.fill("#rule-threshold", "1.37");
      await page.locator("#rule-channels input").nth(1).setChecked(true);
      await page.locator("#rule-channels input").nth(0).setChecked(false);
      const typed = await form();
      status = 401;
      await page.click("#rule-form button[type=submit]");
      await page.waitForTimeout(600);
      ok("#1043 half-typed rule: a refused save keeps the form", JSON.stringify(await form()) === JSON.stringify(typed) && (await bar(page)).notice, [typed, await form()]);
      status = 200;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(1200);
      ok("#1043 half-typed rule: signing in elsewhere keeps the form", JSON.stringify(await form()) === JSON.stringify(typed) && !(await bar(page)).notice, [typed, await form()]);
      await ctx.close();
    });
    // Signed in again without a reload (another tab, or Back to a kept page):
    // the page must drop "session ended" and reload, for this account only.
    for (const [route, at] of [["/dashboard/", "#defi-home-score, #defi-home-grid"], ["/dashboard/score/", "#score-main"], ["/dashboard/portfolio/", "#port-main"], ["/dashboard/risk-profiler/", "#defi-main"]]) jobs.push(async () => {
      let status = 200, who = ME.member, down = false;
      const reads = [];
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => {
        if (u.pathname === "/api/auth/me" && down) return json(r, 503, { success: false });
        if (u.pathname === "/api/auth/me") return who && status === 200 ? json(r, 200, who) : json(r, 401, { success: false });
        if (u.pathname === "/api/wallets") return status === 200 ? json(r, 200, { success: true, wallets: [] }) : json(r, status, { success: false });
        if (/portfolio|wallet-score|snapshot|health-score/.test(u.pathname)) reads.push(u.href);
        return answer(status)(u, r);
      } });
      await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
      const text = async () => (await page.locator(at).allInnerTexts()).join("\n");
      const show = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const back = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      const end = async () => {
        status = 401;
        await page.evaluate(() => fetch("/api/quota").catch(() => {}));
        await page.evaluate(() => document.dispatchEvent(new CustomEvent("defi:scan", { detail: { wallet: window.DefiState.wallet } })));
        await page.waitForTimeout(700);
      };
      const name = `#1043 recovery ${route}`;
      await page.goto(base + route);
      await page.waitForTimeout(1500);
      await end();
      ok(`${name}: the page said the session ended`, /session (has )?ended/i.test(await text()));
      const before = reads.length;
      await show();
      await page.waitForTimeout(500);
      ok(`${name}: still signed out: nothing is redrawn or read`, reads.length === before && /session (has )?ended/i.test(await text()) && (await bar(page)).notice, reads.slice(before));
      status = 200;
      await show();
      await page.waitForTimeout(1500);
      const t = await text();
      ok(`${name}: signed in again: the page reloads and stops saying it`, !/session (has )?ended|sign in again/i.test(t) && reads.length > before && !(await bar(page)).notice, t.slice(0, 400));
      await end();
      status = 200; who = { ...ME.member, user: { ...ME.member.user, id: "other", primary_wallet: OTHER } };
      const from = reads.length;
      await back();
      await page.waitForTimeout(1500);
      ok(`${name}: another account: only its wallet is read`, (await page.evaluate(() => window.DefiState.wallet)) === OTHER && reads.length > from && !reads.slice(from).some((h) => h.toLowerCase().includes(WALLET)), reads.slice(from));
      down = true;
      await back();
      await page.waitForTimeout(700);
      ok(`${name}: Back while the server is failing: still signed in`, (await bar(page)).tier && (await page.evaluate(() => window.DefiState.wallet)) === OTHER, await bar(page));
      down = false; who = null;
      await back();
      await page.waitForTimeout(700);
      const gone = await bar(page);
      ok(`${name}: Back after signing out: not shown as signed in`, !gone.tier && /Session ended|Not signed in/.test(gone.status), gone);
      await ctx.close();
    });
    await Promise.all([0, 1, 2, 3].map(async () => { let j; while ((j = jobs.shift())) await j(); }));
  }

  // Phones and small windows, two pages at a time.
  {
    const jobs = [];

    // The score is the first thing on the Overview: gauge and verdict on the
    // first screen of a phone, the promotion after them in the page itself.
    for (const plan of ["free", "member"]) jobs.push(async () => {
      const { ctx, page } = await open("/dashboard/", { me: ME[plan], width: 390, height: 844, api: (u, r) => u.pathname === "/api/wallet-score"
        ? json(r, 200, { success: true, wallet: WALLET, scored: true, score: 701, factors: {}, coverage: 0.6 }) : json(r, 404, { success: false, error: "stubbed" }) });
      const m = await page.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        // A row of account controls starts below the bottom of the last one.
        const controls = [...document.querySelectorAll(".defi-topbar__actions > :not(.defi-topbar__buttons), .defi-topbar__buttons > *")].filter((e) => e.checkVisibility());
        let rows = 0, bottom = 0;
        for (const r of controls.map((e) => e.getBoundingClientRect()).sort((a, b) => a.top - b.top)) { if (r.top >= bottom) rows++; bottom = Math.max(bottom, r.bottom); }
        return { shown: box("#score-mini-circle").height > 100, gauge: Math.round(box("#score-mini-circle").bottom), verdict: Math.round(box("#score-headline").bottom), text: document.getElementById("score-headline").textContent, rows,
          order: !!(document.getElementById("score-mini-circle").compareDocumentPosition(document.querySelector(".defi-cta-card")) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      ok(`overview on a phone, ${plan}: the gauge and its verdict are on the first screen`, m.shown && m.gauge <= 844 && m.verdict <= 844 && !/Loading/.test(m.text), m);
      ok(`overview on a phone, ${plan}: the promotion follows the score, and the account controls take three rows at most`, m.order && m.rows <= 3, m);
      await ctx.close();
    });

    // The audit directory once its scores have loaded.
    for (const width of [390, 320]) jobs.push(async () => {
      const at = "2026-01-02T03:04:05.000Z";
      const { ctx, page } = await open("/audits/", { width, height: 844, api: (u, r) => u.pathname.startsWith("/api/score/") ? json(r, 200, {
        success: true, protocol: { slug: u.pathname.split("/").pop(), name: "Example", category: "Lending", contract: null }, score: 88, band: "green", status: "observed", status_version: "1", coverage: 1, min_coverage: 0.5,
        pillars: { trust: { weight: 0.4, value: 100 }, liveness: { weight: 0.3, value: 100 }, security: { weight: 0.3, value: 60, real: true } }, sources: ["defillama", "etherscan"], timestamp: at, as_of: at }) : json(r, 404, { success: false }) });
      const heads = await page.$$eval(".defi-audit-group__head", (hs) => hs.map((h) => {
        const range = document.createRange(), card = h.getBoundingClientRect();
        range.selectNodeContents(h);
        const pill = h.querySelector(".defi-risk-badge");
        return { text: h.innerText.replace(/\s+/g, " ").trim(), past: Math.round(Math.max(...[...range.getClientRects()].map((r) => r.right)) - card.right), pill: pill && Math.round(pill.getBoundingClientRect().height) };
      }));
      ok(`audit directory@${width}: score, date and method link stay inside their card, the score on one line`,
        heads.length > 0 && heads.every((h) => /88/.test(h.text) && h.past <= 0 && h.pill && h.pill < 30), heads);
      await ctx.close();
    });

    // The sticky bar: shorter than half the window, and never over the control
    // that has the focus. Backwards, because then the browser brings each
    // control in at the top edge, which is where the bar is.
    for (const [width, height] of [[1280, 800], [1024, 768], [844, 390]]) jobs.push(async () => {
      const { ctx, page } = await open("/dashboard/", { me: ME.member, width, height });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const covered = [];
      await page.evaluate(() => [...document.querySelectorAll("footer a[href]")].filter((e) => e.checkVisibility()).pop().focus());
      let stops = 0;
      for (; stops < 80; stops++) {
        await page.keyboard.press("Shift+Tab");
        const r = await page.evaluate(() => {
          const e = document.activeElement, bar = document.querySelector(".defi-topbar");
          if (!e || e === document.body || e.closest(".defi-topbar, .defi-sidebar")) return null;
          const edge = getComputedStyle(bar).position === "sticky" ? bar.getBoundingClientRect().bottom : 0;
          return { under: e.getBoundingClientRect().top < edge - 1, name: (e.textContent || e.id).trim().slice(0, 30) };
        });
        if (!r) break;
        if (r.under) covered.push(r.name);
      }
      const bar = await page.evaluate(() => { const b = document.querySelector(".defi-topbar"); return getComputedStyle(b).position === "sticky" ? b.offsetHeight : 0; });
      ok(`dashboard@${width}x${height}: no focused control is under the top bar, which leaves half the window free`, stops > 10 && covered.length === 0 && bar < height / 2, { stops, bar, covered });
      await ctx.close();
    });

    // Reading pages: a section link lands with its heading just below the
    // header, whether it is followed or arrives with the page.
    for (const [width, height] of [[1440, 900], [390, 844]]) jobs.push(async () => {
      const { ctx, page } = await open("/methodology/#model-versioning", { width, height });
      const gap = async (id) => { for (let y = -1, i = 0; i < 30; i++) { const now = await page.evaluate(() => scrollY); if (now === y) break; y = now; await page.waitForTimeout(150); }
        return page.evaluate((h) => Math.round(document.getElementById(h).getBoundingClientRect().top - document.querySelector(".ds-nav").getBoundingClientRect().bottom), id); };
      const arrived = await gap("model-versioning");
      await page.locator('main a[href="#protocol-safety-score-0100"]').first().click();
      const followed = await gap("protocol-safety-score-0100");
      ok(`methodology@${width}: a linked heading is just below the header`, [arrived, followed].every((g) => g >= 8 && g <= 40), { arrived, followed });
      await ctx.close();
    });

    // Reading pages: a table or code block that is too wide is reached with Tab
    // and scrolled with the arrow keys, and one that fits is no Tab stop.
    for (const [route, width, wide] of [["/api/", 1440, true], ["/api/", 390, true], ["/methodology/", 1440, false], ["/methodology/", 390, true], ["/api/migration/", 390, true]]) jobs.push(async () => {
      const { ctx, page } = await open(route, { width, height: 844 });
      const m = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll(".legal-page .mh-scroll, .legal-page pre")].map((e) => ({ wide: e.scrollWidth > e.clientWidth + 1, stop: e.tabIndex === 0, name: e.getAttribute("aria-label"), role: e.getAttribute("role") }));
        const lines = (e) => new Set([...e.getClientRects()].map((r) => Math.round(r.top))).size;
        return { all: boxes.length, wide: boxes.filter((b) => b.wide).length, wrong: boxes.filter((b) => b.wide !== b.stop || !b.name || !b.role).slice(0, 3),
          broken: [...document.querySelectorAll(".legal-page td code")].filter((e) => e.textContent.length <= 16 && lines(e) > 1).map((e) => e.textContent).slice(0, 3),
          hidden: [...document.querySelectorAll(".legal-page table")].filter((t) => t.querySelectorAll("th").length === 2 && [...t.querySelectorAll("td")].some((e) => e.getBoundingClientRect().right > innerWidth)).length };
      });
      ok(`${route}@${width}: the wide boxes, and only those, are named Tab stops`, m.all > 0 && (m.wide > 0) === wide && m.wrong.length === 0, m);
      if (width === 390) ok(`${route}@${width}: short codes stay on one line, and a table of two columns shows both`, m.broken.length === 0 && m.hidden === 0, m);
      if (wide) {
        await page.evaluate(() => document.querySelector(".legal-page [tabindex='0'][aria-label]")?.focus());
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(400);
        const s = await page.evaluate(() => ({ left: document.activeElement.scrollLeft, ring: getComputedStyle(document.activeElement).outlineStyle }));
        ok(`${route}@${width}: the arrow keys scroll a wide box, which shows that it has the focus`, s.left > 0 && s.ring !== "none", s);
      }
      await ctx.close();
    });

    await Promise.all([0, 1].map(async () => { let j; while ((j = jobs.shift())) await j(); }));
  }

  // Every built page on a phone, two at a time: none is wider than the screen
  // and no text runs past its right edge. The pages with the dashboard's top bar
  // are opened signed in as well, because the bar then holds more.
  {
    // Boards of the research prototype (#713) whose tab bar is drawn 390px wide,
    // so that its last tab is lost at 320px. The list is exact: a board that is
    // redrawn has to leave it.
    const BOARDS = ["Alerts", "Evidence", "More", "Overview", "Report", "Stress"].map((b) => `/prototype/713/pass1/${b}.html`);
    const fs = require("fs"), path = require("path");
    const files = fs.readdirSync(H.SITE, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => f.endsWith(".html")).sort();
    const route = (f) => "/" + f.replace(/(^|\/)index\.html$/, "$1");
    const jobs = [...files.map((f) => [route(f), null]), ...files.filter((f) => fs.readFileSync(path.join(H.SITE, f), "utf8").includes('class="defi-topbar"')).map((f) => [route(f), "member"])];
    const bad = {}, seen = { 390: 0, 320: 0 };
    const all = jobs.length;
    let probe = null;
    await Promise.all([0, 1].map(async () => {
      const tabs = {};
      for (let j; (j = jobs.shift());) {
        const [where, who] = j;
        const { page } = tabs[who] ||= await open("/404.html", { me: ME[who], width: 390, height: 844 });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(base + where);
        await page.waitForTimeout(where.startsWith("/prototype/") ? 50 : 250);
        for (const width of [390, 320]) {
          if (width === 320) { await page.setViewportSize({ width, height: 640 }); await page.waitForTimeout(50); }
          const m = await page.evaluate(pastTheEdge);
          seen[width]++;
          if (m.needs > m.vw + 1 || m.cut.length) (bad[width] ||= {})[where + (who ? " signed in" : "")] = m.needs > m.vw + 1 ? `needs ${m.needs}px` : m.cut.slice(0, 2).join(", ");
        }
      }
      // The probe itself, on a page that loses both ways.
      if (!probe) {
        probe = {};
        const { page } = Object.values(tabs)[0];
        await page.setContent('<body style="overflow-x:hidden;margin:0"><p style="width:500px">too wide</p></body>');
        probe.wide = await page.evaluate(pastTheEdge);
        await page.setContent('<body style="margin:0"><p style="overflow:hidden;white-space:nowrap">' + "cut off ".repeat(20) + '</p><p style="overflow:auto;white-space:nowrap">' + "scrolls ".repeat(20) + "</p></body>");
        probe.text = await page.evaluate(pastTheEdge);
      }
      for (const t of Object.values(tabs)) await t.ctx.close();
    }));
    ok("page width: the probe finds a page that is too wide and a line that is cut, and passes one in a scroll box",
      probe.wide.needs === 500 && probe.text.needs === probe.text.vw && probe.text.cut.length === 1 && /cut off/.test(probe.text.cut[0]), probe);
    for (const [width, listed] of [[390, []], [320, BOARDS]]) {
      const found = bad[width] || {}, more = Object.entries(found).filter(([w]) => !listed.includes(w)), gone = listed.filter((b) => !found[b]);
      ok(`page width: ${all} loads of ${files.length} pages fit a ${width}px screen and cut no text${listed.length ? `, except the ${listed.length} listed boards` : ""}`,
        seen[width] === all && more.length === 0 && gone.length === 0, { loads: seen[width], more: more.slice(0, 8), gone });
    }
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
