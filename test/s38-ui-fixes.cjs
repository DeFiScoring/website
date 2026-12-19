#!/usr/bin/env node
// Browser checks for the S38 route-sweep fixes (#1032–#1039, #1043 incl. the
// shared wallet-bar session-ended signal). Each
// check asserts the rendered result, not an attribute: #1032 shipped because
// the admin suite read `hidden` on a DOM stub while CSS kept the card on
// screen.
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

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  const open = async (route, { me = null, api, width = 1440, height = 900 } = {}) => {
    const { ctx, page, errors } = await H.newPage(browser, base, {
      width, height,
      api: (u, r) => {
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

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
