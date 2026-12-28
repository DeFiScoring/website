#!/usr/bin/env node
// Browser checks for the S38 route-sweep fixes (#1032–#1039, #1043 incl. the
// shared wallet-bar session-ended signal). Each
// check asserts the rendered result, not an attribute: #1032 shipped because
// the admin suite read `hidden` on a DOM stub while CSS kept the card on
// screen.
//
// Then what a phone or a small window changes on every kind of page: the score
// first on the Overview, the audit directory, the sticky headers, the scroll
// boxes of the reading pages. Whether every page fits a phone is
// test/page-width.cjs.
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
// background, or on the nearest ancestor with one. On a gradient of solid
// colours: the lowest contrast on any of them.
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
  const stops = (getComputedStyle(el).backgroundImage.match(/rgb\([^)]*\)/g) || []).map(rgb);
  const a = lum(rgb(getComputedStyle(el).color));
  return Math.min(...(stops.length ? stops : [bg || [255, 255, 255]]).map(lum).map((b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)));
}

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  const open = async (route, { me = null, api, width = 1440, height = 900, wallets = [] } = {}) => {
    const { ctx, page, errors } = await H.newPage(browser, base, {
      width, height,
      api: (u, r) => {
        if (r.request().resourceType() === "document") return r.continue(); // /api/ and /api/migration/ are pages
        if (u.pathname === "/api/auth/me") return me ? json(r, 200, me) : json(r, 401, { success: false, error: "unauthorized" });
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets });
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
    const twice = [], unguarded = [], mute = [], says = new Map();
    const fs = require("fs"), path = require("path");
    // Does this script show messages with DefiToast(), which toast.js defines?
    const usesToast = (src) => {
      if (!says.has(src)) { const f = path.join(H.SITE, src); says.set(src, !src.endsWith("/toast.js") && fs.existsSync(f) && /\bDefiToast\(/.test(fs.readFileSync(f, "utf8"))); }
      return says.get(src);
    };
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) return walk(f);
      if (!f.endsWith(".html")) return;
      const srcs = [...fs.readFileSync(f, "utf8").matchAll(/<script\b[^>]*\bsrc="([^"?]+)/g)].map((m) => m[1]);
      const dup = srcs.filter((s, i) => srcs.indexOf(s) !== i);
      if (dup.length) twice.push([path.relative(H.SITE, f), ...dup]);
      if (srcs.filter(usesToast).length && !srcs.includes("/assets/js/toast.js")) mute.push(path.relative(H.SITE, f));
      // auth.js anywhere, or private-page.js before the first script that reads as the member.
      const reads = srcs.findIndex((s) => /^\/assets\/js\//.test(s) && !/\/(auth|private-page)\.js$/.test(s) && /credentials:\s*["'](include|same-origin)/.test(fs.readFileSync(path.join(H.SITE, s), "utf8")));
      const guard = srcs.indexOf("/assets/js/private-page.js");
      if (reads >= 0 && !srcs.includes("/assets/js/auth.js") && (guard < 0 || guard > reads)) unguarded.push([path.relative(H.SITE, f), srcs[reads]]);
    });
    walk(H.SITE);
    ok("no built page loads the same script twice", twice.length === 0, twice);
    ok("every page whose scripts show messages loads the message box", mute.length === 0 && [...says.values()].filter(Boolean).length >= 3, mute);
    ok("#1043 every page that reads private data handles Back after signing out", unguarded.length === 0, unguarded);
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

  // The scanner: which wallet it reads and when, one Rescan button at a time,
  // and a failure that is not taken for an empty wallet.
  {
    const TYPED = "0x" + "1".repeat(40);
    let reply, asked = [];
    const result = (more) => [200, { success: true, status: "observed", cached: true, timestamp: new Date(Date.now() - 190000).toISOString(), summary: { chain_errors: null }, exposures: [
      { slug: "a", name: "First <b>protocol</b>", category: "lending", chain_id: 1, score: 55, band: "yellow", high_risk: true, status: "observed" },
      { slug: "b", name: "Second", category: "dex", chain_id: 137, score: 90, band: "green", high_risk: false, status: "observed" }], ...more }];
    const api = (u, r) => {
      if (u.pathname !== "/api/exposure") return json(r, 404, { success: false, error: "stubbed" });
      asked.push(JSON.parse(r.request().postData()).wallet);
      return reply ? json(r, ...reply) : r.abort();
    };
    const look = (page) => page.evaluate(() => {
      const seen = (e) => e && e.checkVisibility(), say = (id) => { const e = document.getElementById(id); return seen(e) ? e.innerText.replace(/\s+/g, " ").trim() : ""; };
      return { wallet: say("defi-scanner-wallet"), verdict: say("defi-scanner-verdict"), notice: say("defi-scanner-notice"), when: say("defi-scanner-when"), rows: [...document.querySelectorAll("#defi-scanner-rows tr")].filter(seen).map((e) => e.innerText.replace(/\s+/g, " ").trim()),
        rescans: [...document.querySelectorAll("button")].filter((e) => seen(e) && e.textContent.trim() === "Rescan").map((e) => e.id).join(), connect: say("defi-scanner-connect"), disconnect: say("defi-scanner-disconnect"), own: say("defi-scanner-own"), field: document.getElementById("defi-scanner-address-msg").textContent, focus: document.activeElement.id };
    });
    const until = async (page, right) => { let v; for (let i = 0; i < 40; i++) { v = await look(page); if (right(v)) break; await new Promise((r) => setTimeout(r, 50)); } return v; };

    reply = result();
    let { ctx, page, errors } = await open("/dashboard/scanner/", { me: ME.member, wallets: [{ wallet_address: WALLET, is_primary: 1 }], api });
    let v = await until(page, (x) => x.when);
    ok("scanner, signed in: the account's wallet is scanned on load, once", asked.join() === WALLET && v.wallet === "Wallet " + WALLET && v.when === "Last scanned 3 min ago." && v.verdict.startsWith("1 of 2 "), [asked, v]);
    ok("scanner, signed in: one Rescan, in the bar, and nothing about connecting", v.rescans === "defi-scan-btn" && !v.connect && !v.disconnect, v);
    ok("scanner: a flagged row says so in words, and a name is text", /^First <b>protocol<\/b> lending Ethereum 55 \/ 100 Yellow band Flagged: below 60$/.test(v.rows[0]) && !/Flagged/.test(v.rows[1]), v.rows);
    await page.click("#defi-scan-btn");
    v = await until(page, (x) => /kept/.test(x.when));
    ok("scanner: Rescan asks again, and says why the time did not change", asked.length === 2 && /^Last scanned 3 min ago\. A result is kept for 10 minutes, so a new scan can run after \d/.test(v.when), v.when);
    reply = [502, { success: false, error: "Catalog unavailable" }];
    await page.click("#defi-scan-btn");
    v = await until(page, (x) => x.notice);
    ok("scanner: a scan that failed keeps the last result and says it is the last one", v.notice === "The scan did not finish because of a problem on our side. Press Rescan in a few minutes. The result below is from the scan before." && v.rows.length === 2 && v.when === "Last scanned 3 min ago.", v);
    await page.fill("#defi-scanner-address", "0x12");
    await page.keyboard.press("Enter");
    v = await look(page);
    ok("scanner: what is not an address is refused beside the field, and nothing is asked", /^That is not a wallet address\./.test(v.field) && v.focus === "defi-scanner-address" && asked.length === 3, v);
    reply = null;
    await page.fill("#defi-scanner-address", TYPED);
    await page.keyboard.press("Enter");
    v = await until(page, (x) => x.notice);
    ok("scanner: no answer for another address: said in words, with nothing of the first wallet left", asked[3] === TYPED && v.wallet === "Wallet " + TYPED && v.notice === "No answer from DeFi Scoring. Check your connection, then press Rescan. There is no result to show." && !v.verdict && !v.when && !v.rows.length && v.focus === "defi-scanner", v);
    reply = result();
    await page.click("#defi-scan-btn");
    v = await until(page, (x) => x.when);
    ok("scanner: the bar's Rescan reads the address on the page", asked[4] === TYPED && v.rows.length === 2 && v.rescans === "defi-scan-btn" && v.own === "Show my wallet", [asked, v]);
    await page.click("#defi-scanner-own");
    v = await until(page, (x) => x.wallet === "Wallet " + WALLET);
    ok("scanner: back to the account's own wallet", asked[5] === WALLET && !v.own && v.focus === "defi-scanner", v);
    ok("scanner, signed in: no page errors", errors.length === 0, errors);
    await ctx.close();

    asked = [];
    ({ ctx, page, errors } = await open("/dashboard/scanner/", { api }));
    v = await until(page, (x) => x.connect);
    ok("scanner, signed out: connect or enter an address, and no empty box", v.connect === "Connect wallet" && /enter any address below/.test(v.wallet) && !v.verdict && !v.notice && !v.rescans && asked.length === 0 &&
      await page.evaluate(() => ["defi-scanner-verdict", "defi-scanner-notice"].every((id) => getComputedStyle(document.getElementById(id)).display === "none")), v);
    ok("scanner: its main button is the standard one", await page.evaluate(() => { const other = document.getElementById("defi-connect-btn"), mine = document.getElementById("defi-scanner-connect"); return ["backgroundImage", "borderTopLeftRadius", "color", "fontSize"].every((p) => getComputedStyle(other)[p] === getComputedStyle(mine)[p]) && mine.offsetHeight >= 44; }));
    await page.fill("#defi-scanner-address", TYPED);
    await page.click("#defi-scanner-form button");
    v = await until(page, (x) => x.when);
    ok("scanner, signed out: any address, with its own Rescan", asked.join() === TYPED && v.rescans === "defi-scanner-rescan", v);
    ok("scanner, signed out: no page errors", errors.length === 0, errors);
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
    const { ctx, page } = await open(route, { api: (u, r) => json(r, 401, { success: false, error: "unauthorized" }) });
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

  // The browser's own controls are dark like the pages, except in print.
  for (const route of ["/dashboard/alerts/", "/audits/", "/admin/"]) {
    const { ctx, page } = await open(route, {});
    const scheme = () => page.evaluate(() => { const s = getComputedStyle(document.documentElement); return [s.colorScheme, s.accentColor, getComputedStyle(document.body).backgroundColor]; });
    const screen = await scheme();
    await page.emulateMedia({ media: "print" });
    const print = await scheme();
    ok(`${route}: the browser draws its own controls dark on a screen and light in print`, screen[0] === "dark" && screen[1] === "rgb(0, 245, 255)" && screen[2] === "rgb(10, 10, 10)" && print[0] !== "dark", { screen, print });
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

  // First-run step 3: the rule it makes is the one it describes, and without an
  // address that mail can go to it makes none and says so.
  for (const [name, channels, posts, says] of [
    ["a confirmed address", [{ id: "c", kind: "email", destination: "m@example.test", is_verified: 1 }], 1, /Rule active\..* we'll email m@example\.test when/],
    ["an address that is not confirmed", [{ id: "c", kind: "email", destination: "m@example.test", is_verified: 0 }], 0, /not confirmed yet, so no rule was made/],
    ["no address", [{ id: "c", kind: "telegram", destination: "4242424242", is_verified: 1 }], 0, /no email address for alerts yet, so no rule was made/],
    ["settings that cannot be read", null, 0, /could not be read, so no rule was made/],
  ]) {
    const made = [];
    const { ctx, page } = await open("/account/privacy/", { me: ME.member, api: (u, r) => {
      if (u.pathname === "/api/alerts/channels") return channels ? json(r, 200, { success: true, channels, sign_in_email: null }) : json(r, 500, { success: false, error: "internal_error" });
      if (u.pathname === "/api/alerts/rules" && r.request().method() === "POST") { made.push(r.request().postDataJSON()); return json(r, 200, { success: true, id: "r" }); }
      return json(r, 404, { success: false });
    } });
    await ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"in_progress","step":3}'));
    await page.goto(base + "/dashboard/");
    await page.click("#ob-create-rule", { timeout: 5000 });
    const text = await page.waitForFunction(() => document.getElementById("ob-alert-result").textContent.trim(), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => "");
    ok(`first-run alert, ${name}: ${posts ? "one rule at the value shown" : "no rule, and the reason"}`,
      says.test(text) && made.length === posts && made.every((m) => m.kind === "health_factor" && JSON.stringify(m.params) === '{"threshold":1.3,"direction":"below"}'), { text, made });
    await ctx.close();
  }

  // #1038 badge reflow
  {
    const { ctx, page } = await open("/badge/", { width: 320, height: 568 });
    ok("#1038 /badge/ at 320: no horizontal overflow", (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await ctx.close();
  }

  // Reads again until the answer is the expected one, for two seconds at most.
  const until = async (read, right) => { let v; for (let i = 0; i < 40; i++) { v = await read(); if (right(v)) break; await new Promise((r) => setTimeout(r, 50)); } return v; };

  // #1043 Alerts: a failed load is not an empty list
  let held = null; // an answer waits for this
  const alertsWith = async (status, label) => {
    const { ctx, page } = await open("/dashboard/alerts/", {
      me: ME.member, width: 390, height: 844,
      api: async (u, r) => (await held, u.pathname.startsWith("/api/alerts/")) ? json(r, status, { success: false, error: label }) : json(r, 404, { success: false }),
    });
    await page.waitForTimeout(800);
    return { ctx, page };
  };
  {
    const { ctx, page } = await alertsWith(401, "unauthorized");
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
    // The button is replaced each time, so focus is moved: never back to the top.
    const gap = await page.evaluate(() => { const box = document.querySelector("#rules-error"), b = box.querySelector("button"), text = document.createRange(); text.setStart(box, 0); text.setEndBefore(b); return b.getBoundingClientRect().top - text.getBoundingClientRect().bottom; });
    let answer;
    held = new Promise((r) => { answer = r; });
    await page.focus("#rules-error [data-alerts-retry]");
    await page.keyboard.press("Enter");
    const trying = await page.locator("#rules-error [data-alerts-retry]").innerText();
    answer();
    const again = await until(() => page.evaluate(() => ({ focus: document.activeElement.textContent, inside: document.activeElement.parentNode.id, alert: document.querySelector(".defi-toast [role=alert]").textContent })), (v) => v.alert);
    ok("alerts 503: a second failure is said, and focus is on the new Try again, clear of the text above it",
      again.alert === "Your alert rules still could not be loaded. Try again in a few minutes." && again.focus === "Try again" && again.inside === "rules-error" && gap >= 8, { again, gap });
    ok("alerts 503: the button says that it is trying, and no list still says that it is loading", trying === "Trying again\u2026" && await page.locator("#channels-loading:visible, #rules-loading:visible, #deliveries-loading:visible").count() === 0, trying);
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
    ok("alerts retry: focus is on the title of the list that loaded", await page.evaluate(() => document.activeElement.textContent) === "Delivery channels");
    await ctx.close();
  }

  // The message box of the dashboard pages (assets/js/toast.js). The page clock
  // is held, so that "how long" is measured and not waited for.
  for (const [width, height] of [[1440, 900], [320, 568]]) {
    const { ctx, page, errors } = await open("/dashboard/watchlist/", { me: ME.member, width, height });
    const name = (n) => `message box@${width}: ${n}`;
    await page.emulateMedia({ reducedMotion: "reduce" }); // no fade to wait for
    await page.clock.install();
    const say = (text, kind, id) => page.evaluate((a) => window.DefiToast(...a), [text, kind, id]);
    const box = () => page.evaluate(() => {
      const e = document.querySelector(".defi-toast"), r = e.getBoundingClientRect(), bar = document.querySelector(".defi-topbar").getBoundingClientRect();
      const button = e.querySelector("button"), text = (role) => e.querySelector(`[role=${role}]`).textContent;
      return { boxes: document.querySelectorAll(".defi-toast").length, shown: getComputedStyle(e).opacity === "1", status: text("status"), alert: text("alert"),
        button: getComputedStyle(button).visibility === "visible" && button.offsetWidth >= 24 && button.offsetHeight >= 24 && button.getAttribute("aria-label"),
        inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, clearOfTopBar: r.top >= bar.bottom || r.bottom <= bar.top, focus: document.activeElement.id };
    });
    const rest = await box();
    ok(name("both live regions are there, empty, before the first message; nothing to tab to"), rest.boxes === 1 && !rest.shown && rest.status === "" && rest.alert === "" && !rest.button, rest);

    await say("Saved.");
    let b = await box();
    ok(name("a success is a polite status, with a named way to dismiss it"), b.shown && b.status === "Saved." && b.alert === "" && b.button === "Dismiss message", b);
    await page.clock.runFor(4500);
    ok(name("a short message is still there after 4.5 seconds"), (await box()).shown);
    await page.clock.runFor(2000);
    b = await box();
    ok(name("then it goes, and its text with it"), !b.shown && b.status === "", b);

    const long = "The rule was not turned on because of a problem on our side. Try again in a few minutes.";
    await say(long, "bad");
    b = await box();
    ok(name("a failure is an alert, inside the screen and clear of the top bar"), b.shown && b.alert === long && b.status === "" && b.inside && b.clearOfTopBar, b);
    await page.hover(".defi-toast");
    await page.clock.runFor(60000);
    ok(name("it stays while the pointer is on it"), (await box()).shown);
    await page.mouse.move(2, 2);
    await page.clock.runFor(60000);
    ok(name("and goes after the pointer has left"), !(await box()).shown);

    await say(long, "bad", "one");
    await say("Rule turned off: health factor below 1.3 for 0x2222\u20262222.", "ok", "two");
    b = await box();
    ok(name("a success about something else stands under a failure that is still there"), b.shown && b.alert === long && /^Rule turned off/.test(b.status) && b.inside && b.clearOfTopBar, b);
    await say("Rule turned on.", "ok", "one");
    b = await box();
    ok(name("a success about the same thing takes its place"), b.shown && b.alert === "" && b.status === "Rule turned on.", b);

    await page.focus("#defi-wallet-picker-toggle, .defi-wallet-picker button, .defi-topbar button");
    const from = await page.evaluate(() => { document.activeElement.id = document.activeElement.id || "from-here"; return document.activeElement.id; });
    await say("Not saved.", "bad");
    await page.focus(".defi-toast button");
    await page.clock.runFor(60000);
    ok(name("it stays while it has focus"), (await box()).shown);
    await page.keyboard.press("Enter");
    b = await box();
    ok(name("dismissing by keyboard hides it and gives focus back"), !b.shown && b.focus === from, b);
    await say("Not saved.", "warn");
    await page.keyboard.press("Escape");
    ok(name("Escape hides it"), !(await box()).shown);
    ok(name("no page errors"), errors.length === 0, errors);
    await ctx.close();
  }

  // Alerts: channels and rules, with the Worker's answers and plan limits.
  const [W1, W2] = ["1", "2"].map((c) => "0x" + c.repeat(40));
  const HF = "Rule active: health factor below 1.3 for 0x1111\u20261111";
  const someRules = () => [
    { id: "r1", wallet_address: W1, kind: "health_factor", params: { threshold: 1.3, direction: "below" }, channels: ["email", "webhook"], is_active: true, last_value: { hf: 1.62 }, last_fired_at: 1765000000000, updated_at: 1765000000000 },
    { id: "r2", wallet_address: W2, kind: "score_change", params: { delta: 30, direction: "down" }, channels: ["email"], is_active: false, last_value: null, last_fired_at: null, updated_at: 1765000000000, is_cooling_down: true, next_eligible_at: 1765003600000 },
  ];
  const someChannels = () => [
    { id: "c1", kind: "email", destination: "member@example.test", label: "Personal", is_verified: 1, created_at: 1765000000000 },
    { id: "c2", kind: "webhook", destination: "https://hooks.example.test/a/long/path/that/goes/on?token=" + "0123456789".repeat(5), label: null, is_verified: 0, created_at: 1765000000000 },
  ];
  // answer(method, pathname, body) may return [status, body] or "drop"; else
  // the request is carried out on the lists above.
  const alertsPage = async ({ tier = "plus", width = 1440, height = 900, rules = someRules(), channels = someChannels(), answer = () => null } = {}) => {
    const sent = [], said = [];
    const s = await open("/dashboard/alerts/", { me: { ...ME.member, subscription: { tier, status: "active" } }, width, height, wallets: [{ wallet_address: W1, is_primary: 1 }], api: async (u, r) => {
      const m = r.request().method(), p = u.pathname, body = r.request().postDataJSON(), id = p.split("/").pop();
      if (m !== "GET") sent.push([m, p, body]);
      const a = await answer(m, p, body);
      if (a === "drop") return r.abort();
      if (a) return json(r, a[0], a[1]);
      if (m === "PUT") rules.find((x) => x.id === id).is_active = body.is_active;
      if (m === "DELETE") for (const list of [rules, channels]) { const i = list.findIndex((x) => x.id === id); if (i >= 0) list.splice(i, 1); }
      if (m === "POST" && p.endsWith("/channels")) {
        const code = { code_sent: true, code_expires_at: Date.now() + 1800000 };
        channels.unshift({ id: "c9", ...body, is_verified: 0, created_at: 1765000000000, code_expires_at: code.code_expires_at });
        return json(r, 200, { success: true, id: "c9", confirmed: false, ...code });
      }
      return json(r, 200, { success: true, rules, channels, deliveries: [] });
    } });
    s.page.on("dialog", (d) => { said.push(d.message()); d.dismiss(); });
    const message = () => s.page.evaluate(() => { const t = document.querySelector(".defi-toast"); return { status: t.querySelector("[role=status]").textContent, alert: t.querySelector("[role=alert]").textContent }; });
    const announced = async (role, text) => (await until(message, (m) => m[role] === text))[role] === text;
    // Remove, and Remove again in the question that takes its place. It takes no answer in the first half second.
    const remove = async (name) => { await s.page.getByRole("button", { name, exact: typeof name === "string" }).press("Enter"); await s.page.waitForTimeout(520); await s.page.keyboard.press("Enter"); };
    return { ...s, sent, said, message, announced, remove };
  };

  // On a desktop a table, on a phone a card for each row, in both cases with
  // rows and headers and with every control inside the screen.
  for (const [width, height, cards] of [[1440, 900, false], [768, 1024, true], [390, 844, true], [320, 568, true]]) {
    const { ctx, page, errors } = await alertsPage({ width, height });
    for (const [table, headers] of [["Delivery channels", ["Type", "Destination", "Status", "Added", "Actions"]], ["Alert rules", ["Wallet", "Trigger", "Threshold", "Now", "Channels", "Active", "Last fired", "Actions"]]]) {
      const t = page.getByRole("table", { name: table });
      const roles = { rows: await t.getByRole("row").count(), headers: await t.getByRole("columnheader").count(), named: await t.getByRole("columnheader", { name: "Actions" }).count(), cells: await t.getByRole("row").nth(1).getByRole("cell").count() };
      ok(`alerts@${width}: "${table}" has its rows, headers and cells`, roles.rows === 3 && roles.headers === headers.length && roles.named === 1 && roles.cells === headers.length, roles);
      const look = await t.evaluate((el) => ({ row: getComputedStyle(el.querySelector("tbody tr")).display, side: el.parentElement.scrollWidth - el.parentElement.clientWidth,
        labels: [...el.querySelectorAll("tbody tr:first-child td")].map((c) => getComputedStyle(c, "::before").content.replace(/^"|"$/g, "")),
        out: [...el.querySelectorAll("button, [role=switch]")].filter((b) => { const r = b.getBoundingClientRect(); return r.width === 0 || r.left < 0 || r.right > innerWidth; }).length }));
      ok(`alerts@${width}: "${table}" shows ${cards ? "a card for each row, a name beside each value" : "a table"}; no control off the screen`, (look.row === "table-row") === !cards && look.side <= 0 && look.out === 0 &&
        (cards ? look.labels.slice(0, -1).join() === headers.slice(0, -1).join() : look.labels.every((l) => l === "none")), look);
    }
    const size = await page.evaluate(() => { const px = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.width, r.height]; }; return { knob: px("[data-rule-toggle]"), label: px(".defi-switch"), remove: px("[data-rule-del]") }; });
    ok(`alerts@${width}: the switch is 44 by 24 with a 44px target${cards ? ", and so is Remove" : ""}`, size.knob[0] === 44 && size.knob[1] === 24 && size.label[1] >= 44 && (!cards || size.remove[1] >= 44), size);
    ok(`alerts@${width}: the page does not scroll sideways`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await page.click("#channel-new-btn");
    await page.click("#rule-new-btn");
    await page.waitForSelector("#rule-channels input:checked");
    const forms = await page.evaluate(() => ({
      narrow: [...document.querySelectorAll("#alerts-app form :is(.defi-input, .defi-select)")].filter((e) => e.offsetWidth && e.offsetWidth < 140).map((e) => `${e.id} ${e.offsetWidth}`),
      cut: [...document.querySelectorAll("#rule-channels label")].filter((e) => e.getBoundingClientRect().right > innerWidth).length }));
    forms.side = await H.horizontalOverflow(page);
    ok(`alerts@${width}: both forms fit as well: no field is squeezed and a long destination wraps`, forms.side <= 0 && forms.narrow.length === 0 && forms.cut === 0, forms);
    ok(`alerts@${width}: no page errors`, errors.length === 0, errors);
    await ctx.close();
  }

  // The switch of a rule: named after the rule, moved by keyboard, announced,
  // and back where it was when the change was not saved.
  {
    let reply = null;
    const { ctx, page, sent, message } = await alertsPage({ answer: (m) => (m === "PUT" ? reply : null) });
    const hf = page.getByRole("switch", { name: HF, exact: true }), drop = page.getByRole("switch", { name: "Rule active: score drop of 30 points or more for 0x2222\u20262222", exact: true });
    const word = (l) => l.evaluate((e) => getComputedStyle(e.nextElementSibling, "::after").content.replace(/"/g, ""));
    ok("alerts: each switch says which rule it is for, and its state in a word", await hf.isChecked() && !(await drop.isChecked()) && await word(hf) === "On" && await word(drop) === "Off");
    await hf.focus();
    await page.keyboard.press("Space");
    let m = await until(message, (v) => v.status);
    ok("alerts: Space turns the rule off, and that is announced", !(await hf.isChecked()) && await word(hf) === "Off" && JSON.stringify(sent) === '[["PUT","/api/alerts/rules/r1",{"is_active":false}]]' && m.status === "Rule turned off: health factor below 1.3 for 0x1111\u20261111." && m.alert === "", { sent, m });
    ok("alerts: the switch keeps focus", await hf.evaluate((e) => e === document.activeElement));

    let go;
    reply = new Promise((r) => { go = r; });
    await page.keyboard.press("Space");
    await page.keyboard.press("Space");
    await page.waitForTimeout(200);
    ok("alerts: a second press waits for the answer to the first", sent.length === 2 && await hf.isChecked(), sent);
    go([500, { success: false, error: "internal_error" }]);
    m = await until(message, (v) => v.alert);
    ok("alerts: not saved: the switch goes back and says so in plain words", !(await hf.isChecked()) && await word(hf) === "Off" && m.alert === "The rule \u201chealth factor below 1.3 for 0x1111\u20261111\u201d was not turned on because of a problem on our side. Try again in a few minutes." && m.status === "", m);
    reply = "drop";
    await page.keyboard.press("Space");
    m = await until(message, (v) => /^No answer/.test(v.alert));
    ok("alerts: no answer: does not claim to know whether it was saved", !(await hf.isChecked()) && /^No answer from DeFi Scoring, so we can't tell whether the rule \u201chealth factor below 1\.3 for 0x1111\u20261111\u201d was turned on\./.test(m.alert), m);
    reply = [403, { success: false, error: "wallet_not_linked_to_user" }];
    await drop.click();
    m = await until(message, (v) => /linked/.test(v.alert));
    ok("alerts: a rule for a wallet that is no longer linked stays off, and says why", !(await drop.isChecked()) && /still off, because 0x2222\u20262222 is no longer linked/.test(m.alert), m);
    reply = [404, { success: false, error: "rule_not_found" }];
    await drop.click();
    m = await until(message, (v) => /already removed/.test(v.alert));
    ok("alerts: a rule that was removed elsewhere says so", m.alert === "That rule was already removed, so there is nothing to turn on.", m);
    reply = [503, { success: false, error: "unavailable" }];
    await hf.click();
    await until(message, (v) => /health factor/.test(v.alert));
    reply = null;
    await drop.click();
    m = await until(message, (v) => v.status);
    ok("alerts: the failure of one rule stays to be read when another one is switched", /^The rule \u201chealth factor below 1\.3 .* was not turned on/.test(m.alert) && /^Rule turned on: score drop/.test(m.status), m);
    await hf.click();
    m = await until(message, (v) => !v.alert);
    ok("alerts: and goes when the same rule is switched after all", m.alert === "" && /^Rule turned on: health factor/.test(m.status) && await hf.isChecked(), m);
    await ctx.close();
  }

  // Removing asks in the row itself: the question names the item, and focus
  // goes into it, back out of it, or to the next row when the item is gone.
  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
    let reply = null;
    const { ctx, page, said, sent, announced, remove } = await alertsPage({ width, height, answer: (m) => (m === "DELETE" ? reply : null) });
    const n = (what) => `alerts@${width}: ${what}`, HF_RULE = "Remove rule: health factor below 1.3 for 0x1111\u20261111", DROP_RULE = "Remove rule: score drop of 30 points or more for 0x2222\u20262222";
    const focus = () => page.evaluate(() => { const a = document.activeElement; return a.getAttribute("aria-label") || a.id || a.textContent; });
    const question = (name) => page.getByRole("group", { name: name + "?", exact: true });
    const columns = () => page.evaluate(() => [...document.querySelectorAll("#channels-table th, #rules-table th")].map((e) => Math.round(e.getBoundingClientRect().left)).join());
    const wide = width >= 1440 && await columns();
    await page.getByRole("button", { name: HF_RULE, exact: true }).press("Enter");
    ok(n("Remove asks first, in the row, and focus is on the answer"), await question(HF_RULE).isVisible() && await focus() === "Remove" && (await question(HF_RULE).innerText()).startsWith("Remove this rule?") && sent.length === 0, await focus());
    ok(n("the question fits: no sideways scroll, no column moves, its buttons are 44px high in a card"), (await H.horizontalOverflow(page)) <= 0 && (!wide || await columns() === wide) &&
      await question(HF_RULE).locator("button").evaluateAll((b, card) => b.length === 2 && b.every((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.height >= (card ? 44 : 24); }), !wide));
    await page.keyboard.press("Tab");
    const keep = await focus();
    await page.keyboard.press("Enter");
    ok(n("Keep removes nothing and gives focus back"), keep === "Keep" && await focus() === HF_RULE && sent.length === 0 && await question(HF_RULE).count() === 0, [keep, await focus()]);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    ok(n("and so does Escape"), await focus() === HF_RULE && sent.length === 0 && await question(HF_RULE).count() === 0, await focus());
    await page.getByRole("button", { name: HF_RULE, exact: true }).dblclick();
    ok(n("a double click asks and does not answer"), await question(HF_RULE).isVisible() && sent.length === 0, sent);
    await page.getByRole("button", { name: DROP_RULE, exact: true }).click();
    ok(n("one question at a time"), await question(DROP_RULE).isVisible() && await question(HF_RULE).count() === 0);
    await page.keyboard.press("Escape");

    reply = [500, { success: false, error: "internal_error" }];
    await remove(HF_RULE);
    ok(n("not removed: says so, the row stays and focus is on its button"), await announced("alert", "The rule was not removed because of a problem on our side. Try again in a few minutes.") && await focus() === HF_RULE && sent.length === 1, await focus());
    reply = null;
    await remove(HF_RULE);
    ok(n("removing a rule says it is done and moves focus to the next one"), await announced("status", "Rule removed: health factor below 1.3 for 0x1111\u20261111.") && await focus() === DROP_RULE, await focus());
    await remove(DROP_RULE);
    ok(n("after the last rule, focus is on + Add rule"), await announced("status", "Rule removed: score drop of 30 points or more for 0x2222\u20262222.") && await focus() === "rule-new-btn" && await page.isVisible("#rules-empty"), await focus());
    await page.getByRole("button", { name: "Remove member@example.test", exact: true }).press("Enter");
    const asked = await question("Remove member@example.test").innerText();
    await page.waitForTimeout(520);
    await page.keyboard.press("Enter");
    ok(n("removing a channel says what stops, then that it is done"), /^Remove this channel\? Alerts will no longer be sent there\./.test(asked) && await announced("status", "Email channel removed.") && /^Remove https:/.test(await focus()) && sent.length === 4, { asked, sent, focus: await focus() });
    ok(n("no browser window asks anything"), said.length === 0, said);
    await ctx.close();
  }

  // What each plan allows, in the Worker's own numbers.
  {
    const { ctx, page } = await alertsPage({ tier: "free" });
    ok("alerts, Free: the Pro offer, and no empty lists or forms", await page.isVisible("#alerts-paywall") && await page.isHidden("#alerts-app"));
    await ctx.close();
  }
  for (const [tier, limits, more] of [["pro", { rules: 10, channels: 2 }, ", or choose a larger plan."], ["plus", { rules: 100, channels: 10 }, "."]]) {
    const over = (error, limit) => [402, { success: false, error, current: limit, limit, current_tier: tier, upgrade_url: "/pricing/" }];
    const { ctx, page, message, announced } = await alertsPage({ tier, answer: (m, p, body) => (m !== "POST" ? null
      : p.endsWith("/rules") ? over("alert_limit_reached", limits.rules)
      : body.kind === "webhook" && tier === "pro" ? [402, { success: false, error: "upgrade_required", current_tier: tier, required_tier: "plus", upgrade_url: "/pricing/" }]
      : over("channel_limit_reached", limits.channels)) });
    const Plan = tier === "pro" ? "Pro" : "Plus", full = (n, things) => `Your ${Plan} plan includes ${n} ${things} and you have ${n}, so nothing was added. Remove one to make room${more}`;
    await page.click("#channel-new-btn");
    await page.fill("#channel-destination", "second@example.test");
    await page.click("#channel-form button[type=submit]");
    ok(`alerts, ${Plan}: a channel too many says what the plan includes and keeps the address`, await announced("alert", full(limits.channels, "delivery channels")) && await page.inputValue("#channel-destination") === "second@example.test", await message());
    if (tier === "pro") {
      await page.selectOption("#channel-kind", "webhook");
      await page.fill("#channel-destination", "https://hooks.example.test/defiscoring");
      await page.click("#channel-form button[type=submit]");
      ok("alerts, Pro: a webhook says which plan has it", await announced("alert", "Webhook channels are part of the Plus plan. You are on Pro, so nothing was added."), await message());
    }
    await page.click("#rule-new-btn");
    await page.waitForSelector("#rule-channels input:checked");
    await page.fill("#rule-threshold", "1.4");
    await page.click("#rule-form button[type=submit]");
    ok(`alerts, ${Plan}: a rule too many says what the plan includes and keeps the form`, await announced("alert", full(limits.rules, "alert rules")) && await page.inputValue("#rule-threshold") === "1.4", await message());
    await ctx.close();
  }

  // What the rows say about a rule: which token it is about, and the last value
  // we could read, never rounded to the other side of the limit and with the
  // time it was read. Then the same page with things that are already gone.
  {
    const T1 = "0x" + "a0".repeat(20), T2 = "0x" + "b0".repeat(20), AT = 1764000000000;
    const row = (id, kind, params, last_value) => ({ id, wallet_address: W1, kind, params, channels: ["email"], is_active: true, last_value, last_fired_at: null, updated_at: 1765000000000 });
    const { ctx, page, sent, announced, remove } = await alertsPage({ answer: (m) => (m === "DELETE" ? [404, { success: false, error: "rule_not_found" }] : null), rules: [
      row("p1", "price", { token: T1, chain: "ethereum", threshold: 0.00001, direction: "below" }, { price: 0.0000123, at: AT }),
      row("p2", "price", { token: T2, chain: "ethereum", threshold: 0.995, direction: "below" }, { price: 0.9951, at: AT }),
      row("p3", "price", { token: T2, chain: "ethereum", threshold: 1800, direction: "below" }, { price: 68123.456, at: AT }),
      row("h1", "health_factor", { threshold: 1, direction: "below" }, { hf: 0.9962, at: AT }),
      row("h2", "health_factor", { threshold: 1.3, direction: "below" }, { hf: 1.2963 }),
      row("s1", "score_change", { drop: 30 }, null),
    ] });
    const rows = await page.evaluate(() => [...document.querySelectorAll("#rules-tbody tr")].map((tr) => ({ limit: tr.cells[2].textContent, now: tr.cells[3].textContent, fired: tr.cells[6].textContent, name: tr.querySelector("[role=switch]").getAttribute("aria-label") })));
    ok("alerts: the last value is never rounded to nothing, nor to the other side of the limit", rows.map((r) => r.now).join(" | ") === "$0.0000123 | $0.9951 | $68,123.46 | HF 0.99 | HF 1.29 | no reading yet", rows.map((r) => r.now));
    const when = await page.evaluate((ms) => new Date(ms).toLocaleString(), AT);
    ok("alerts: a value has the time it was read; without one no time is claimed", rows.map((r) => r.fired).join(" | ") === [when, when, when, when].map((t) => "\u2014last reading " + t).concat("\u2014", "\u2014").join(" | "), rows.map((r) => r.fired));
    ok("alerts: a price rule says which token it is about, in its row and in its name", rows[0].limit === "< $0.00001 (token 0xa0a0\u2026a0a0)" && rows[1].limit === "< $0.995 (token 0xb0b0\u2026b0b0)" && rows[1].name === "Rule active: price of token 0xb0b0\u2026b0b0 below $0.995 for 0x1111\u20261111", rows.slice(0, 2));
    ok("alerts: a rule from the first version of the form is called a drop, as its row says", rows[5].name === "Rule active: score drop of 30 points or more for 0x1111\u20261111", rows[5]);
    await remove(/^Remove rule: score drop/);
    ok("alerts: removing a rule that is already gone is no failure", await announced("status", "Rule removed: score drop of 30 points or more for 0x1111\u20261111.") && sent.length === 1, sent);
    await ctx.close();
  }

  // The rule form: which number is meant is never guessed, and what is hidden
  // does not hold it back. An answer that got lost is not a rule that was not
  // added, and one that comes late does not take the focus.
  {
    const mine = [], TOKEN = "0x" + "a0".repeat(20);
    let act = null, letGo;
    const { ctx, page, sent, message, announced } = await alertsPage({ width: 390, height: 844, rules: mine, answer: async (m, p, body) => {
      if (m !== "POST") return null;
      const how = act;
      if (how === "held") await new Promise((r) => { letGo = r; });
      if (p.endsWith("/rules") && how !== "lost") mine.push({ id: "n" + mine.length, ...body, last_value: null, last_fired_at: null, updated_at: 1765000000000 });
      return how === "unheard" || how === "lost" ? "drop" : null;
    } });
    const see = () => page.evaluate(() => { const f = document.querySelector("#rule-threshold"), e = document.querySelector("#rule-threshold-error"); return { error: e.textContent, seen: e.getBoundingClientRect().top >= 0 && f.getBoundingClientRect().bottom <= innerHeight, invalid: f.getAttribute("aria-invalid"), value: f.value, focus: document.activeElement.id, open: f.form.getClientRects().length > 0, rows: document.querySelectorAll("#rules-tbody tr").length }; });
    const openForm = async (kind) => { if (!(await see()).open) await page.click("#rule-new-btn"); await page.waitForSelector("#rule-channels input:checked"); await page.selectOption("#rule-kind", kind); };
    const add = async (text) => { await page.fill("#rule-threshold", text); await page.press("#rule-threshold", "Enter"); return see(); };
    const last = () => JSON.stringify(sent.length ? sent[sent.length - 1][2].params : null);

    await openForm("health_factor");
    await page.evaluate(() => scrollBy(0, document.querySelector("#rule-threshold").getBoundingClientRect().bottom - innerHeight)); // at the edge of the screen
    let s = await add("abc");
    ok("rule form: letters are refused at the field, which is marked and has the focus", s.error === "Enter a number above 0, such as 1.5." && s.seen && s.invalid === "true" && s.focus === "rule-threshold" && sent.length === 0, { s, sent });
    await page.keyboard.press("End"); await page.keyboard.type("1");
    s = await see();
    ok("rule form: typing takes the reason away", s.error === "" && s.invalid === null, s);
    await add("1,3");
    ok("rule form: 1,3 is 1.3, and the message says which rule was added", await announced("status", "Rule added and turned on: health factor below 1.3 for 0x1111\u20261111.") && last() === '{"threshold":1.3,"direction":"below"}' && sent.length === 1, { sent, m: await message() });
    await openForm("price");
    await page.fill("#rule-token", TOKEN);
    s = await add("1,800");
    ok("rule form: 1,800 as a price is not guessed", s.error === "Enter a price above 0 without a thousands separator, such as 1800 or 0.95." && sent.length === 1 && (await until(message, (m) => !m.status)).status === "", { s, sent, m: await message() });
    await page.fill("#rule-token", "0xa0a0"); // half an address, then another trigger
    await openForm("score_change");
    ok("rule form: another trigger takes the reason away", (await see()).error === "");
    for (const text of ["-30", "0", "30.5"]) {
      s = await add(text);
      ok(`rule form: ${text} points are refused`, s.error === "Enter a whole number of points above 0, such as 30." && sent.length === 1, { s, sent });
    }
    await add("30");
    ok("rule form: a token field that is hidden does not hold the form back", await announced("status", "Rule added and turned on: score drop of 30 points or more for 0x1111\u20261111.") && last() === '{"delta":30,"direction":"down"}', { sent, s: await see() });

    act = "unheard";
    await openForm("liquidation_risk");
    await add("1.1");
    ok("rule form: a rule that was saved without an answer counts as added", await announced("status", "Rule added and turned on: liquidation risk, health factor below 1.1 for 0x1111\u20261111.") && (await until(see, (v) => v.rows === 3)).rows === 3 && !(await see()).open && sent.length === 3, { sent, s: await see() });
    act = "lost";
    await openForm("health_factor");
    await add("1.2");
    ok("rule form: when the list does not have it either, nothing is claimed and the form stays", (await until(message, (v) => v.alert)).alert === "No answer from DeFi Scoring, so we can't tell whether the rule was added. Check your connection and try again." && (await see()).open && (await see()).value === "1.2", await message());

    // The person is somewhere else when the answer comes.
    act = "held";
    await page.press("#rule-threshold", "Enter");
    await until(() => letGo, Boolean);
    await page.click("#channel-new-btn");
    await page.focus("#channel-destination");
    await page.keyboard.type("second@exam");
    if (letGo) letGo();
    await announced("status", "Rule added and turned on: health factor below 1.2 for 0x1111\u20261111.");
    await page.keyboard.type("ple.test");
    ok("alerts: a rule that was added does not take the focus from the other form", await page.inputValue("#channel-destination") === "second@example.test", await see());
    letGo = null;
    await openForm("health_factor");
    await page.press("#channel-destination", "Enter");
    await until(() => letGo, Boolean);
    await page.focus("#rule-threshold");
    if (letGo) letGo();
    ok("alerts: nor does a channel that was added", await announced("status", "Email channel added. Enter the code we sent to confirm it.") && (await see()).focus === "rule-threshold", await see());
    await ctx.close();
  }
  {
    // While one rule is being removed, the next one is typed: Enter must not
    // land on the Remove button of another rule.
    let letGo;
    const { ctx, page, sent, announced, remove } = await alertsPage({ answer: async (m) => { if (m === "DELETE") await new Promise((r) => { letGo = r; }); return null; } });
    await page.click("#rule-new-btn");
    await page.waitForSelector("#rule-channels input:checked");
    await remove(/^Remove rule: health factor below 1\.3/);
    await until(() => letGo, Boolean);
    await page.fill("#rule-threshold", "1.4");
    if (letGo) letGo();
    await announced("status", "Rule removed: health factor below 1.3 for 0x1111\u20261111.");
    await page.keyboard.press("Enter");
    ok("alerts: a removal that is done does not take the focus from the rule that is being typed", await announced("status", "Rule added and turned on: health factor below 1.4 for 0x1111\u20261111.") && sent.length === 2, sent);
    await ctx.close();
  }
  {
    // The channel form and its answers, and a channel that is already gone.
    const mine = someChannels(), secret = "whsec_" + "0123456789abcdef".repeat(3);
    let reply = [400, { success: false, error: "invalid_email" }];
    const { ctx, page, message, announced, remove } = await alertsPage({ channels: mine, answer: (m) => {
      if (m !== "DELETE") return m === "POST" ? reply : null;
      mine.shift();
      return [404, { success: false, error: "channel_not_found" }];
    } });
    const focus = () => page.evaluate(() => document.activeElement.getAttribute("aria-label") || document.activeElement.id);
    await page.click("#channel-new-btn");
    await page.fill("#channel-destination", "second@example.test");
    await page.press("#channel-destination", "Enter");
    ok("alerts: an address that the server refuses is called one, and its field has the focus", await until(() => page.innerText("#channel-destination-error"), Boolean) === "That is not an email address, so nothing was added." && await focus() === "channel-destination", await message());
    reply = [200, { success: true, id: "c10", secret, secret_notice: "Shown once." }];
    await page.selectOption("#channel-kind", "webhook");
    await page.fill("#channel-destination", "https://hooks.example.test/defiscoring");
    await page.press("#channel-destination", "Enter");
    const box = await until(() => page.evaluate(() => { const e = document.querySelector("#webhook-secret"); return { text: e.getClientRects().length ? e.textContent : "", focus: e.contains(document.activeElement) }; }), (v) => v.text && v.focus); // the focus comes after the list was read
    ok("alerts: the signing secret of a new webhook is on the page, with the focus on it", box.text.includes(secret) && box.focus, box);
    await remove("Remove member@example.test");
    ok("alerts: removing a channel that is already gone is no failure, and the focus goes to the next one", await announced("status", "Email channel removed.") && /^Remove https:/.test(await until(focus, (v) => /^Remove /.test(v))), [await message(), await focus()]);
    await ctx.close();
  }
  {
    // A new channel is not confirmed. The way to confirm it, through the real
    // Worker: test/alert-channels-ui.cjs.
    const { ctx, page, message, announced } = await alertsPage({ channels: [] });
    await page.click("#channel-new-btn");
    await page.fill("#channel-destination", "second@example.test");
    await page.click("#channel-form button[type=submit]");
    ok("alerts: a channel that was added is called not confirmed, and says where its code went", await announced("status", "Email channel added. Enter the code we sent to confirm it.") &&
      await until(() => page.getByRole("cell").filter({ hasText: /^Not confirmedWe sent an 8-digit code to s\u2026\u2060@example\.test\. Enter it here within 30 minutes, by / }).count(), (n) => n === 1) === 1, await message());
    await ctx.close();
  }

  // The wallet menu of every dashboard page shows its results in the same box:
  // what happened and what to do next, never a code.
  {
    const W3 = "0x" + "3".repeat(40), linked = [W1, W2].map((wallet_address, i) => ({ wallet_address, label: null, tags: [], is_primary: i === 0 }));
    const sent = []; // the messages of the linking requests
    let answer; // [status, body], null for no answer at all, or "nonce" for a session that is already gone
    const { ctx, page, errors } = await open("/dashboard/watchlist/", { me: ME.member, wallets: linked, api: (u, r) => {
      if (u.pathname === "/api/auth/nonce" && answer === "nonce") return json(r, 401, { success: false, error: "unauthorized", reason: "session_not_found_or_expired" });
      if (u.pathname === "/api/auth/nonce" && u.searchParams.get("chain_id") !== "8453") return json(r, 400, { success: false, error: "unsupported_chain" });
      if (u.pathname === "/api/wallets/link") sent.push(JSON.parse(r.request().postData()).message);
      if (u.pathname === "/api/auth/nonce") return json(r, 200, { success: true, nonce: "n12345678", address_checksum: W3 });
      if (u.pathname !== "/api/auth/logout" && !u.pathname.startsWith("/api/wallets/")) return json(r, 404, { success: false, error: "stubbed" });
      return answer ? json(r, ...answer) : r.abort();
    } });
    const asked = [];
    page.on("dialog", (d) => { asked.push(d.message()); d.accept(); });
    await page.clock.install();
    const press = (selector) => page.evaluate((s) => document.querySelector(s).click(), selector);
    const rename = async () => {
      await page.evaluate(() => { const c = document.querySelector("[data-edit-cancel]"); if (c) c.click(); document.querySelector("[data-rename]").click(); });
      await page.evaluate(() => { document.querySelector("#defi-wallet-edit-label").value = "Cold storage"; document.querySelector("[data-edit] [type=submit]").click(); });
    };
    // The wallet is a synthetic provider behind the page's own signing code, so its
    // refusals arrive the way a wallet sends them.
    const link = async (signs, wallet = {}) => {
      await page.evaluate(([address, ok, { chains = ["0x2105"], refuse = { code: 4001, message: "User rejected the request." } }]) => {
        const provider = { request: async ({ method, params }) => {
          if (method === "eth_requestAccounts") return [address];
          if (method === "eth_chainId") { const c = chains.length > 1 ? chains.shift() : chains[0]; if (!c) throw { code: 4900, message: "Disconnected." }; return c; }
          if (method !== "personal_sign" || params[1] !== address) throw new Error("unexpected request");
          if (!ok) throw refuse;
          return "0x1234";
        } };
        window.DefiWallet.connect = () => window.DefiWallet.connectWith(provider);
      }, [W3, signs, wallet]);
      await press("#defi-wallet-picker-add");
    };
    const box = () => page.evaluate(() => document.querySelector(".defi-toast [role=status]").textContent + document.querySelector(".defi-toast [role=alert]").textContent);
    const no = (status, error, more) => [status, { success: false, error, ...more }];
    for (const [what, act, reply, want] of [
      ["unlink, the only way to sign in", () => press("[data-unlink]"), no(409, "last_signin_method"), "That wallet is your only way to sign in, so it was not unlinked. Add another way under Manage account first."],
      ["unlink, an old session", () => press("[data-unlink]"), no(403, "recent_signin_required"), "That needs a recent sign-in, so nothing was changed. Sign out, sign in again, then try within 10 minutes."],
      ["unlink, a server error", () => press("[data-unlink]"), no(500, "internal_error"), "The wallet was not unlinked because of a problem on our side. Try again in a few minutes."],
      ["unlink, no answer", () => press("[data-unlink]"), null, "No answer from DeFi Scoring, so we can't tell whether the wallet was unlinked. Check your connection and try again."],
      ["unlink", () => press("[data-unlink]"), [200, { success: true, removed: 1, deactivated_alert_rules: 0 }], "Unlinked 0x2222\u20262222."],
      ["unlink, a wallet with alert rules", () => press("[data-unlink]"), [200, { success: true, removed: 1, deactivated_alert_rules: 2 }], "Unlinked 0x2222\u20262222. 2 alert rules for it turned off."],
      ["rename, a server error", rename, no(500), "The change was not saved because of a problem on our side. Try again in a few minutes."],
      ["rename, unlinked in another tab", rename, no(404, "wallet_not_found"), "That wallet is no longer linked to your account, so nothing was saved."],
      ["sign out, a server error", () => press("#defi-wallet-picker-signout"), no(500), "You were not signed out because of a problem on our side. Try again in a few minutes."],
      ["sign out, no answer", () => press("#defi-wallet-picker-signout"), null, "No answer from DeFi Scoring, so we can't tell whether you were signed out. Check your connection and try again."],
      ["link, declined in the wallet", () => link(false), null, "Your wallet did not sign the request, so nothing was linked. Try again and approve it there."],
      ["link, declined with a text and no number", () => link(false, { refuse: { message: "User denied message signature" } }), null, "Your wallet did not sign the request, so nothing was linked. Try again and approve it there."],
      ["link, a request is still open in the wallet", () => link(false, { refuse: { code: -32002, message: "Already processing." } }), null, "A request is already open in your wallet. Finish or dismiss it there, then try again. Nothing was linked."],
      ["link, the wallet fails", () => link(false, { refuse: { code: -32603, message: "Internal error." } }), null, "Your wallet could not sign the message. Unlock it, then try again. Nothing was linked."],
      ["link, a network we do not support", () => link(true, { chains: ["0x14a34"] }), null, "Switch to Ethereum or Base in your wallet, then try again. Nothing was linked."],
      ["link, the network changes before signing", () => link(true, { chains: ["0x2105", "0x1"] }), null, "Your wallet changed networks. Try again on the network you want to use. Nothing was linked."],
      ["link, the wallet is locked", () => link(true, { chains: [null] }), null, "Could not read the wallet network. Unlock your wallet and try again. Nothing was linked."],
      ["link, another account's wallet", () => link(true), no(409, "wallet_owned_by_another_user"), "That wallet is linked to another account, so it was not linked to yours."],
      ["link, one too many", () => link(true), no(402, "wallet_limit_reached", { current: 3, limit: 3, current_tier: "pro", upgrade_url: "/pricing/" }), "Your Pro plan includes 3 linked wallets and you have 3, so nothing was linked. Unlink one to make room, or choose a larger plan."],
      ["link, after the plan got smaller", () => link(true), no(402, "wallet_limit_reached", { current: 7, limit: 3, current_tier: "pro", upgrade_url: "/pricing/" }), "Your Pro plan includes 3 linked wallets and you have 7, so nothing was linked. Unlink 5 to make room, or choose a larger plan."],
    ]) {
      answer = reply;
      await act();
      const got = await until(box, (v) => v === want);
      ok(`wallet menu: ${what}: says so in words`, got === want, got);
    }
    ok("wallet menu: a label that was not saved stays in its field", await page.inputValue("#defi-wallet-edit-label") === "Cold storage");
    ok("wallet menu: only unlinking asks in a dialog of the browser", asked.length === 6 && asked.every((q) => q.startsWith("Unlink ")), asked);
    ok("wallet menu: only a signed request is sent, for the network of the wallet", sent.length === 3 && sent.every((m) => m.includes("\nChain ID: 8453\n")), sent);
    ok("wallet menu: unlinking says first what happens to the alert rules", asked[0] === "Unlink 0x2222\u20262222? Alert rules for it are turned off. You can link it again later, but its rules stay off until you turn them on.", asked[0]);
    // How the buttons wrap depends on the width, and the menu hangs from one of them.
    if (!(await page.isVisible("#defi-wallet-picker-menu"))) await press("#defi-wallet-picker-toggle");
    const menus = [];
    for (const width of [320, 360, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      menus.push(await page.evaluate(() => { const r = document.querySelector("#defi-wallet-picker-menu").getBoundingClientRect(); return [r.left, r.right, innerWidth]; }));
    }
    ok("wallet menu: it opens inside a phone's screen", menus.every(([left, right, screen]) => left >= 0 && right > left && right <= screen), menus);
    await page.clock.runFor(5000);
    ok("wallet menu: the message about the plan stays to be read: the page does not leave", new URL(page.url()).pathname === "/dashboard/watchlist/" && /^Your Pro plan/.test(await box()), page.url());
    for (const [what, act, reply, want] of [
      ["link, a signature that is not accepted, which is not an ended session", () => link(true), no(401, "unknown_or_expired_nonce"), "The signature was not accepted, so nothing was linked. You are still signed in. Try again and approve the request within 5 minutes."],
      ["link, with no session left to ask from", () => link(true), "nonce", "The wallet was not linked because your session has ended. Sign in again first."],
      ["unlink, a session that has ended", () => press("[data-unlink]"), no(401, "unauthorized"), "The wallet was not unlinked because your session has ended. Sign in again first."],
    ]) {
      answer = reply;
      await act();
      const got = await until(box, (v) => v === want);
      ok(`wallet menu: ${what}: says so in words`, got === want, got);
    }
    ok("wallet menu: no page errors", errors.length === 0, errors);
    await ctx.close();
  }

  // The bar and its menu, by keyboard: where the focus goes, and that a label is
  // written in the menu itself.
  {
    const wallets = [W1, W2].map((wallet_address, i) => ({ wallet_address, label: i ? null : "Main", tags: i ? ["ledger"] : [], is_primary: i === 0 }));
    const sent = [];
    const { ctx, page, errors } = await open("/dashboard/portfolio/", { me: { ...ME.member, user: { ...ME.member.user, primary_wallet: W1 } }, wallets, api: (u, r) => {
      if (r.request().method() !== "PATCH") return json(r, 404, { success: false, error: "stubbed" });
      sent.push([u.pathname, JSON.parse(r.request().postData())]);
      Object.assign(wallets.find((w) => u.pathname.endsWith(w.wallet_address)), sent[sent.length - 1][1]);
      return json(r, 200, { success: true });
    } });
    const at = () => page.evaluate(() => { const e = document.activeElement; return { on: e.id || e.getAttribute("aria-label") || e.dataset.pick || e.tagName, open: document.querySelector("#defi-wallet-picker-menu").checkVisibility(), expanded: document.querySelector("#defi-wallet-picker-toggle").getAttribute("aria-expanded") }; });
    const button = "defi-wallet-picker-toggle", closed = (v) => v.on === button && !v.open && v.expanded === "false";
    const said = await page.evaluate(() => { const t = document.querySelector("#defi-wallet-picker-toggle"); return t.textContent + "|" + t.getAttribute("aria-label") + "|" + [...document.querySelectorAll(".defi-topbar__buttons button")].filter((e) => e.checkVisibility()).map((e) => e.textContent.trim()); });
    ok("bar: the wallet in use is the button of the menu, and there is no other wallet button", said === "0x1111\u20261111|0x1111\u20261111, wallet menu|Refresh", said);
    await page.focus("#" + button);
    await page.keyboard.press("Enter");
    let v = await at();
    ok("wallet menu, by keyboard: opening it moves the focus to the wallet in use", v.on === W1 && v.open && v.expanded === "true", v);
    await page.keyboard.press("Escape");
    ok("wallet menu, by keyboard: Escape closes it and gives the focus back", closed(await at()), await at());
    await page.keyboard.press("Enter");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
    v = await at();
    ok("wallet menu, by keyboard: the buttons of a wallet name the wallet", v.on === "Edit label of 0x2222\u20262222", v);
    await page.keyboard.press("Enter");
    v = await at();
    ok("wallet menu, by keyboard: editing starts in the label field", v.on === "defi-wallet-edit-label" && v.open, v);
    await page.keyboard.type("Vault");
    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await page.keyboard.type(", 2, 3, 4, 5, 6, 7, 8, 9");
    await page.keyboard.press("Enter");
    v = await at();
    ok("wallet menu: a ninth tag, which would be dropped, is refused beside the field", v.on === "defi-wallet-edit-tags" && sent.length === 0 && await page.textContent("#defi-wallet-edit-error") === "Up to 8 tags are kept, and there are 9 here. Remove 1.", v);
    await page.fill("#defi-wallet-edit-tags", "ledger, cold ");
    await page.keyboard.press("Enter");
    v = await until(at, (x) => /^Edit/.test(x.on));
    ok("wallet menu: the label and tags are saved, shown, and the focus is back on their button", JSON.stringify(sent) === JSON.stringify([["/api/wallets/" + W2, { label: "Vault", tags: ["ledger", "cold"] }]]) &&
      v.on === "Edit label of 0x2222\u20262222" && v.open && /Vault\s*Tags: ledger, cold/.test(await page.innerText("#defi-wallet-picker-list")), [sent, v]);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    v = await at();
    ok("wallet menu, by keyboard: Escape leaves the form first", v.on === "Edit label of 0x2222\u20262222" && v.open, v);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    ok("wallet menu, by keyboard: choosing a wallet closes it and gives the focus back", closed(await at()) && await page.textContent("#" + button) === "0x2222\u20262222", await at());
    await page.keyboard.press("Enter");
    await page.focus("#defi-scan-btn");
    v = await at();
    ok("wallet menu: going to another control closes it and leaves the focus there", v.on === "defi-scan-btn" && !v.open, v);
    await page.click("#" + button);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("defi:session-expired")));
    v = await at();
    ok("wallet menu: when the session ends it closes, and the focus is on Sign in again", v.on === "defi-connect-btn" && !v.open, v);
    ok("wallet menu, by keyboard: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  // The sidebar: the gas prices stay inside their pill, the open page is marked.
  for (const [route, mark, label] of [["/dashboard/scanner/", "page", "Wallet Scanner"], ["/audits/", "true", "Audit Directory"]]) {
    const { ctx, page } = await open(route, { api: (u, r) => u.pathname === "/api/gas"
      ? json(r, 200, { success: true, timestamp: "2026-01-02T03:04:05.000Z", chains: [["ethereum", 123.4], ["arbitrum", 0.12], ["polygon", 1234.5]].map(([chain, gwei]) => ({ chain, gwei, real: true })) }) : json(r, 404, { success: false }) });
    const v = await page.evaluate(() => { const pill = document.querySelector(".defi-sidebar__gas"), box = pill.getBoundingClientRect(), side = document.querySelector(".defi-sidebar").getBoundingClientRect();
      return { text: pill.textContent, past: [...pill.children].map((e) => e.getBoundingClientRect()).filter((r) => r.right > box.right || r.left < box.left || r.bottom > box.bottom).length, inside: box.right <= side.right, current: [...document.querySelectorAll(".defi-sidebar [aria-current]")].map((e) => e.getAttribute("aria-current") + " " + e.textContent.trim()) }; });
    ok(`sidebar on ${route}: the gas prices and their unit are inside the pill`, /ETH123.*POL1235.*gwei/.test(v.text) && v.past === 0 && v.inside, v);
    ok(`sidebar on ${route}: one item is marked as the open ${mark === "page" ? "page" : "section"}`, v.current.join() === mark + " " + label, v.current);
    await ctx.close();
  }
  {
    // Which pages have a Refresh and the currency, and the size of the controls.
    const { ctx, page } = await open("/dashboard/", { me: ME.member, width: 390, height: 844, wallets: [{ wallet_address: W1, is_primary: 1 }] });
    const got = {}, small = [];
    for (const route of ["", "score/", "portfolio/", "risk-profiler/", "scanner/", "approvals/", "alerts/", "watchlist/", "settings/", "rwa-asset-score/"]) {
      await page.goto(base + "/dashboard/" + route);
      await page.waitForFunction(() => document.querySelector("#defi-wallet-picker").checkVisibility());
      const v = await page.evaluate(() => { const seen = (e) => !!e && e.checkVisibility(), scan = document.querySelector("#defi-scan-btn");
        return { has: (seen(scan) ? scan.textContent.trim() : "-") + (seen(document.querySelector("#defi-fiat-pref-select")) ? " +currency" : ""),
          small: [...document.querySelectorAll(".defi-topbar :is(button, a, select)")].filter(seen).filter((e) => e.offsetHeight < 44 || e.offsetWidth < 44).map((e) => e.id || e.textContent) }; });
      got[route] = v.has; small.push(...v.small);
    }
    const want = { "": "Refresh +currency", "score/": "Refresh", "portfolio/": "Refresh +currency", "risk-profiler/": "Refresh", "scanner/": "Rescan", "approvals/": "Scan", "alerts/": "-", "watchlist/": "-", "settings/": "-", "rwa-asset-score/": "-" };
    ok("bar: Refresh and the currency are only on the pages that follow them", JSON.stringify(got) === JSON.stringify(want), got);
    ok("bar on a phone: every control is at least 44px", small.length === 0, small);
    await ctx.close();
    const failed = await open("/dashboard/alerts/", { me: ME.member, api: (u, r) => json(r, 404, { success: false }) });
    await failed.page.unroute("**/*").catch(() => {});
    await failed.ctx.route("**/api/wallets", (r) => json(r, 500, { success: false }));
    const nobody = { ...ME.member, user: { ...ME.member.user, primary_wallet: null } };
    await failed.ctx.route("**/api/auth/me", (r) => json(r, 200, nobody));
    await failed.page.goto(base + "/dashboard/alerts/");
    await failed.page.waitForFunction(() => document.querySelector("#defi-wallet-picker").checkVisibility());
    const said = await failed.page.evaluate(() => { document.querySelector("#defi-wallet-picker-toggle").click(); return [document.querySelector("#defi-wallet-picker-toggle").textContent, document.querySelector("#defi-wallet-picker-list").innerText, document.querySelector("#defi-connect-btn").checkVisibility()]; });
    ok("bar: linked wallets that could not be read are not called missing", said[0] === "Wallets not read" && /could not be read/.test(said[1]) && said[2] === false, said);
    await failed.ctx.close();
  }

  // #1043 wallet bar: once a data call answers 401 while /api/auth/me still
  // says signed in (a session that ended mid-task), the bar stops presenting
  // the wallet and plan as live and one shared notice says so.
  const all401 = (u, r) => json(r, 401, { success: false, error: "unauthorized", reason: "session_not_found_or_expired" });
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
    await ctx.close();
  }
  {
    // A 401 for another reason than the session, by its code: the bar stays live.
    let body = null;
    const { ctx, page } = await open("/dashboard/watchlist/", { me: ME.member, width: 390, height: 844, api: (u, r) => (body ? json(r, 401, body) : json(r, 404, { success: false, error: "stubbed" })) });
    const ask = (path) => page.evaluate((p) => fetch(p, { method: "POST" }).then((r) => r.json()).then((j) => [j, window.DefiAuth.isSessionExpired()]), path);
    for (const [path, error, reason] of [
      ["/api/auth/email/verify", "invalid_or_expired_code"],
      ...["signature_address_mismatch", "malformed_signature", "message_expired", "unknown_or_expired_nonce", "domain_mismatch"].map((e) => ["/api/wallets/link", e]),
      ["/api/quota", "unauthorized", "session_hmac_key_unset"],
    ]) {
      body = { success: false, error, ...(reason ? { reason } : {}) };
      const [got, ended] = await ask(path);
      const b = await bar(page);
      ok(`#1043 bar control: 401 ${reason || error} from ${path} is not an ended session, and the page still reads the answer`, !ended && got.error === error && !b.notice && b.tier, [got, ended, b]);
    }
    // Each answer of requireSession() without a session ends it, before the page has read the answer.
    for (const reason of ["no_session_cookie", "invalid_session_signature", "session_not_found_or_expired", "account_unavailable"]) {
      body = null;
      await page.evaluate(() => window.DefiAuth.refresh());
      body = { success: false, error: "unauthorized", reason };
      const [got, ended] = await ask("/api/wallets/link");
      ok(`#1043 bar: 401 unauthorized, ${reason}, is an ended session`, ended && got.reason === reason && (await bar(page)).notice, [got, ended]);
    }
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
      if (status !== 200) return json(r, status, { success: false, error: status === 401 ? "unauthorized" : "stubbed" });
      if (u.pathname.startsWith("/api/votes/")) return json(r, 200, { success: true, total: 0, up: 0, down: 0, score: null, quorum: 25, verified: false });
      return EMPTY[u.pathname] ? json(r, 200, EMPTY[u.pathname]) : json(r, 404, { success: false });
    };
    // Each surface: what it says when truly empty, and what it says on a refusal.
    const SURFACES = [
      { route: "/dashboard/alerts/", at: "#alerts-app", empty: /No alerts yet/, 401: /session has ended, so your delivery history/, 403: /delivery history could not be loaded/ },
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
      const LISTS = { ...EMPTY, "/api/alerts/channels": { success: true, channels: [{ id: "c1", kind: "email", destination: "a***@example.test", is_verified: 1 }, { id: "c2", kind: "telegram", destination: "4242424242", is_verified: 1 }] } };
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => {
        if (status !== 200) return json(r, status, { success: false, error: "unauthorized" });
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
    // A page the browser kept in memory (Back) still holds what it drew. After
    // signing out, or once someone else is signed in, none of it may stay.
    const SEEN = "0x" + "c3".repeat(20);
    const LIST = (n) => ({
      "/api/watched-wallets": { success: true, entries: [{ id: "w", wallet: SEEN, label: n, score: 700, scored_at: "2026-01-01T00:00:00Z" }] },
      "/api/alerts/channels": { success: true, channels: [{ id: "c", kind: "email", destination: `${n}@example.test`, label: n, is_verified: true }] },
      "/api/alerts/rules": { success: true, rules: [] },
      "/api/admin/users": { success: true, users: [{ id: "u", primary_wallet: SEEN, email: `${n}@example.test`, tier: "pro" }] },
    });
    for (const route of ["/dashboard/watchlist/", "/dashboard/alerts/", "/admin/"]) for (const then of ["signed out", "someone else"]) jobs.push(async () => {
      let name = "firstperson";
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => {
        if (!name) return json(r, 401, { success: false });
        if (u.pathname === "/api/auth/me") return json(r, 200, { ...ME.admin, user: { ...ME.admin.user, id: name } });
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: [] });
        return LIST(name)[u.pathname] ? json(r, 200, LIST(name)[u.pathname]) : json(r, 404, { success: false });
      } });
      await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
      const seen = (n) => page.evaluate((t) => document.body.innerText.includes(t), n);
      const back = async () => { await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))); await page.waitForTimeout(1500); };
      await page.goto(base + route);
      await page.waitForTimeout(1200);
      ok(`#1043 Back ${route}, ${then}: private data was on the page`, await seen("firstperson"));
      name = then === "signed out" ? null : "secondperson";
      await back();
      ok(`#1043 Back ${route}, ${then}: nothing of the first person stays`, !(await seen("firstperson")) && (!name || await seen("secondperson")));
      await ctx.close();
    });
    // The pages without auth.js: only a page that showed private data reloads.
    for (const signedIn of [true, false]) jobs.push(async () => {
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => json(r, signedIn ? 200 : 401, { success: signedIn }) });
      await page.goto(base + "/research/watchlists/");
      await page.waitForTimeout(800);
      await page.evaluate(() => { window.keptInMemory = true; window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
      await page.waitForTimeout(1000);
      ok(`#1043 Back /research/watchlists/, ${signedIn ? "signed in" : "signed out"}: ${signedIn ? "loads again" : "stays as it was"}`, (await page.evaluate(() => window.keptInMemory === true)) === !signedIn);
      await ctx.close();
    });
    // Two tabs of one browser: the account changes in the second while the first
    // is open. The first may not keep the earlier person's data, nor save for them.
    for (const route of ["/dashboard/watchlist/", "/research/watchlists/"]) for (const then of ["signs out", "someone else signs in", "the same person signs in again"]) jobs.push(async () => {
      let name = "firstperson"; const label = `#1043 two tabs ${route}, ${then}`;
      const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900, api: (u, r) => {
        if (u.pathname === "/api/auth/logout") { name = null; return json(r, 200, { success: true }); }
        if (!name) return json(r, 401, { success: false });
        if (u.pathname === "/api/auth/me") return json(r, 200, { ...ME.admin, user: { ...ME.admin.user, id: name } });
        if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: [] });
        return json(r, 200, LIST(name)[u.pathname] || { success: true });
      } });
      await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
      const other = await ctx.newPage();
      await other.goto(base + "/account/"); await other.waitForTimeout(600);
      await page.goto(base + route); await page.waitForTimeout(1200);
      await page.evaluate(() => { window.sameDocument = true; });
      if (then === "signs out") await other.evaluate(() => window.DefiAuth.signOut());
      else { name = then === "someone else signs in" ? "secondperson" : null; if (!name) { await other.evaluate(() => window.DefiAuth.refresh()); name = "firstperson"; } await other.goto(base + "/account/"); }
      await page.waitForTimeout(1800);
      const kept = await page.evaluate(() => window.sameDocument === true), text = await page.evaluate(() => document.body.innerText);
      if (then === "the same person signs in again") ok(`${label}: the page is left alone`, kept);
      else ok(`${label}: the page starts again without the first person's data`, !kept && !text.includes("firstperson"), [kept, text.slice(0, 200)]);
      if (then === "signs out") ok(`${label}: no account id is left in the browser`, (await page.evaluate(() => localStorage.getItem("defi_session_user"))) === null);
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
      await page.locator('main a[href="#protocol-safety-score-0100"]:visible').first().click();
      const followed = await gap("protocol-safety-score-0100");
      ok(`methodology@${width}: a linked heading is just below the header`, [arrived, followed].every((g) => g >= 8 && g <= 40), { arrived, followed });
      await ctx.close();
    });

    // The long documents: a list of sections that is always at hand. From
    // 1100px it is a rail beside the text; below that a closed fold under the
    // title, and a bar at the bottom edge that leads back to it.
    const docState = () => {
      const seen = (s) => { const e = document.querySelector(s); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden"; };
      const bar = document.querySelector(".doc-back__bar"), r = bar.getBoundingClientRect(), rail = document.querySelector(".doc-toc__box");
      const text = [...document.querySelectorAll(".legal-page > p")].filter((p) => p.textContent.length > 300);
      return { rail: seen(".doc-toc__box") && rail.getBoundingClientRect().top >= 60 && rail.getBoundingClientRect().bottom <= innerHeight, railSeen: seen(".doc-toc__box"),
        fold: seen(".doc-toc__fold > summary"), open: document.querySelector(".doc-toc__fold").open, bar: seen(".doc-back__bar") && r.top < innerHeight, end: Math.round(innerHeight - r.bottom), solid: getComputedStyle(bar).backgroundColor, wide: r.width >= innerWidth - 1,
        marked: [...document.querySelectorAll(".doc-toc a[aria-current]")].filter((a) => a.getClientRects().length || !document.querySelector(".doc-toc__fold").open).map((a) => a.textContent), here: document.querySelector("[data-doc-here]").textContent,
        line: Math.max(...text.map((p) => p.textContent.length / (p.clientHeight / parseFloat(getComputedStyle(p).lineHeight)))), focus: document.activeElement === document.body, sideways: document.documentElement.scrollWidth - innerWidth };
    };
    for (const [route, width, height] of [["/methodology/", 1440, 900], ["/api/", 1100, 800], ["/api/", 390, 844], ["/methodology/", 820, 1000], ["/api/migration/", 320, 640]]) jobs.push(async () => {
      const { ctx, page } = await open(route, { width, height });
      const at = `${route}@${width}`, rail = width >= 1100;
      const goTo = async (y) => { await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), y); await page.waitForTimeout(150); return page.evaluate(docState); };
      const top = await page.evaluate(docState);
      ok(`${at}: ${rail ? "the rail stands beside the text" : "the list is a closed fold, and no bar covers the first screen"}`, top.railSeen === rail && top.fold === !rail && !top.open && !top.bar && top.sideways <= 0, top);
      ok(`${at}: a line of text has no more than about 80 characters`, top.line <= 84, top.line);
      const second = await page.evaluate(() => { const h = document.querySelectorAll(".legal-page h2")[1]; return { y: h.getBoundingClientRect().top + scrollY - 88, text: h.textContent }; });
      const mid = await goTo(second.y);
      ok(`${at}: the section being read is marked, and the focus did not move`, mid.marked.length > 0 && mid.marked.every((t) => t === second.text) && mid.here === second.text && mid.focus, mid);
      const far = await goTo(height * 3);
      if (rail) ok(`${at}: the rail stays in view while the text moves`, far.rail && !far.bar, far);
      else {
        ok(`${at}: after a screen the bar is a solid strip at the bottom edge`, far.bar && far.end === 0 && far.wide && !/, 0(\.\d+)?\)$/.test(far.solid), far);
        await page.locator("[data-doc-contents]").click();
        await page.waitForFunction(() => { const y = scrollY; return y < innerHeight && y === (window.__y ?? -1) || ((window.__y = y), false); }, null, { polling: 200 });
        const back = await page.evaluate(() => ({ open: document.querySelector(".doc-toc__fold").open, on: document.activeElement.textContent, top: document.activeElement.getBoundingClientRect().top }));
        ok(`${at}: Contents opens the list and puts the focus on it, below the header`, back.open && back.on === "On this page" && back.top >= 69 && back.top < 200, back);
        const small = await page.evaluate(() => [...document.querySelectorAll(".doc-toc__fold a, .doc-toc__fold summary, .doc-back a, .rs-crumbs a")].filter((e) => e.getBoundingClientRect().height < 24).length);
        ok(`${at}: every link of the list is at least 24px high`, small === 0, small);
      }
      await page.emulateMedia({ media: "print" });
      const printed = await page.evaluate(() => [".ds-nav", ".doc-toc", ".doc-back", ".rs-crumbs"].filter((s) => document.querySelector(s).getClientRects().length));
      ok(`${at}: a print has the text without the list, the bar and the header`, printed.length === 0, printed);
      await ctx.close();
    });

    // API samples: readable, whole on a phone, and copied as they stand.
    for (const [width, height] of [[1440, 900], [390, 844]]) jobs.push(async () => {
      const { ctx, page } = await open("/api/", { width, height });
      await page.evaluate(() => { window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { if (window.__deny) throw new Error("denied"); window.__copied.push(t); } } }); });
      const m = await page.evaluate(() => { const pre = [...document.querySelectorAll(".legal-page pre")];
        return { size: [...new Set(pre.map((e) => getComputedStyle(e.querySelector("code")).fontSize))].join(), cut: pre.filter((e) => e.scrollWidth > e.clientWidth + 1).length, all: pre.length,
          bare: pre.filter((e) => { const h = e.closest(".highlighter-rouge").querySelector(".doc-code"), b = h?.querySelector("button"); return !b || h.textContent === "Copy" || b.getBoundingClientRect().height < 24 || !b.getAttribute("aria-label").startsWith("Copy "); }).length }; });
      ok(`/api/@${width}: every sample is set in 13px, has a label and a Copy button${width === 390 ? ", and fits the screen" : ""}`, m.all > 100 && m.size === "13px" && m.bare === 0 && (width !== 390 || m.cut === 0), m);
      const sample = () => page.evaluate(() => { const b = document.activeElement; return { word: b.textContent, said: document.querySelector(".doc-code__said").textContent, copied: window.__copied, code: b.closest(".highlighter-rouge").querySelector("pre").textContent, picked: String(getSelection()) }; });
      const button = page.locator('[id="submitting-a-correction"] ~ .language-json .doc-code__copy').first();
      await button.focus(); await page.keyboard.press("Enter"); await page.waitForFunction(() => document.activeElement.textContent !== "Copy");
      const done = await sample();
      ok(`/api/@${width}: Copy takes the plain sample, says so and keeps the focus`, done.word === "Copied" && /^Copied/.test(done.said) && done.copied.length === 1 && done.copied[0] === done.code.trimEnd() && JSON.parse(done.copied[0]).data.recorded === true, done);
      await page.evaluate(() => { window.__deny = true; }); await page.keyboard.press("Enter"); await page.waitForFunction(() => document.activeElement.textContent === "Not copied");
      const no = await sample();
      ok(`/api/@${width}: without a clipboard it says that nothing was copied, and selects the sample`, /^Not copied/.test(no.said) && no.copied.length === 1 && no.picked.trim().startsWith("{"), no);
      await ctx.close();
    });
    jobs.push(async () => {
      const { ctx, page } = await open("/api/migration/", { width: 390, height: 844 });
      const narrow = await page.evaluate(() => [...document.querySelectorAll(".mh-prose td:nth-child(2)")].map((e) => e.clientWidth).filter((w) => w < 150));
      const boxes = await page.evaluate(() => [...document.querySelectorAll(".mh-prose")].map((e) => [e.scrollWidth > e.clientWidth, e.getBoundingClientRect().right <= innerWidth]));
      ok("/api/migration/@390: the wide tables scroll in their own box, with columns wide enough to read", boxes.length === 2 && boxes.flat().every(Boolean) && narrow.length === 0, { boxes, narrow });
      await ctx.close();
    });

    // Reading pages: a table or code block that is too wide is reached with Tab
    // and scrolled with the arrow keys, and one that fits is no Tab stop.
    for (const [route, width, wide] of [["/api/", 1440, true], ["/api/", 390, false], ["/methodology/", 1440, false], ["/methodology/", 390, true], ["/api/migration/", 390, true]]) jobs.push(async () => {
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

    // Public pages: the header is one row or a menu, never wrapped, and the
    // menu can be used, left and closed with the keyboard and the pointer.
    jobs.push(async () => {
      const { ctx, page, errors } = await open("/pricing/", { width: 390, height: 844 });
      const bar = [];
      for (let width = 320; width <= 1440; width += width < 1000 ? 20 : 110) {
        await page.setViewportSize({ width, height: 800 });
        const m = await page.evaluate(() => {
          const seen = [...document.querySelectorAll(".ds-nav a, .ds-nav button")].filter((e) => e.getClientRects().length);
          return { h: document.querySelector(".ds-nav").offsetHeight, wide: document.documentElement.scrollWidth - innerWidth, out: seen.some((e) => { const r = e.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; }) };
        });
        if (m.h > 80 || m.wide > 0 || m.out) bar.push([width, m]);
      }
      ok("public header: one row, inside the window, at every width from 320 to 1440", bar.length === 0, bar);

      await page.setViewportSize({ width: 390, height: 844 });
      const at = () => page.evaluate(() => ({ focus: (document.activeElement.textContent || "").trim() || document.activeElement.getAttribute("aria-label"), name: document.querySelector("[data-ds-menu-toggle]").getAttribute("aria-label"),
        expanded: document.querySelector("[data-ds-menu-toggle]").getAttribute("aria-expanded"), shown: document.getElementById("ds-menu").getClientRects().length > 0 }));
      const button = page.locator("[data-ds-menu-toggle]");
      const opened = (s) => s.shown && s.expanded === "true" && s.name === "Close menu", shut = (s) => !s.shown && s.expanded === "false" && s.name === "Open menu";
      await button.focus(); await page.keyboard.press("Enter");
      let s = await at();
      ok("public menu: opening it puts focus on the first link, and the button says Close menu", opened(s) && s.focus === "Features", s);
      await page.keyboard.press("Escape"); s = await at();
      ok("public menu: Escape closes it and returns focus to the button", shut(s) && s.focus === "Open menu", s);
      await page.keyboard.press("Enter");
      for (let i = await page.locator("#ds-menu a").count(); i > 1; i--) await page.keyboard.press("Tab");
      s = await at();
      ok("public menu: Tab reaches the last link", opened(s) && s.focus === "Open dashboard", s);
      await page.keyboard.press("Tab"); s = await at();
      ok("public menu: Tab past the last link closes it and returns focus to the button", shut(s) && s.focus === "Open menu", s);
      await page.keyboard.press("Enter"); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Shift+Tab"); s = await at();
      ok("public menu: Shift+Tab out of it does the same", shut(s) && s.focus === "Open menu", s);
      await button.click(); await page.mouse.click(195, 800); s = await at();
      ok("public menu: a click outside closes it and returns focus to the button", shut(s) && s.focus === "Open menu", s);
      await button.click(); await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForFunction(() => document.querySelector("[data-ds-menu-toggle]").getAttribute("aria-expanded") === "false", null, { timeout: 5000 }).catch(() => {}); s = await at();
      ok("public menu: a wider window does not keep it open", s.shown && s.expanded === "false" && s.name === "Open menu", s);
      for (const [width, height] of [[640, 360], [320, 256]]) {
        await page.setViewportSize({ width, height });
        await button.click(); await page.waitForFunction(() => document.getElementById("ds-menu").contains(document.activeElement), null, { timeout: 5000 }).catch(() => {}); await page.locator("#ds-menu a").last().focus();
        const last = await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return { text: document.activeElement.textContent, top: r.top, bottom: r.bottom, h: innerHeight }; });
        ok(`public menu: the last link can be scrolled into view at ${width}x${height}`, last.text === "Open dashboard" && last.top >= 0 && last.bottom <= last.h, last);
        await page.keyboard.press("Escape");
      }
      ok("public menu: no script error", errors.length === 0, errors);
      await ctx.close();
    });

    // The sample score is the same number and word from the first paint on.
    for (const [name, opts] of [["phone", { viewport: { width: 390, height: 844 } }], ["desktop", { viewport: { width: 1440, height: 900 } }], ["reduced motion", { viewport: { width: 390, height: 844 }, reducedMotion: "reduce" }], ["no script", { viewport: { width: 390, height: 844 }, javaScriptEnabled: false }]]) jobs.push(async () => {
      const ctx = await browser.newContext(opts), page = await ctx.newPage();
      await page.route((u) => u.origin !== base, (r) => r.abort());
      await page.goto(base + "/", { waitUntil: "domcontentloaded" });
      const read = async () => (await page.locator(".ds-gauge__center").innerText()).replace(/\s+/g, " ");
      const seen = [await read()];
      await page.waitForTimeout(500); seen.push(await read());
      await page.locator(".ds-gauge__value").scrollIntoViewIfNeeded(); seen.push(await read());
      await page.waitForTimeout(700); seen.push(await read());
      ok(`home sample score, ${name}: 712 and Good at every moment`, seen.every((x) => /score 712 Good$/i.test(x)), seen);
      if (name === "no script") ok("public header without scripts: the links are shown, the button is not", (await page.locator("#ds-menu a:visible").count()) >= 6 && !(await page.locator("[data-ds-menu-toggle]").isVisible()));
      await ctx.close();
    });

    for (const [route, width] of [["/pricing/", 320], ["/pricing/", 390], ["/pricing/", 960], ["/dashboard/report-issue/", 390], ["/dashboard/report-issue/", 1100], ["/audits/", 600]]) jobs.push(async () => {
      const { ctx, page } = await open(route, { width, height: 844 });
      const m = await page.evaluate(() => {
        const foot = document.querySelector(".df-footer"), links = [...foot.querySelectorAll("a")];
        const lines = (e) => { const g = document.createRange(); g.selectNodeContents(e); return new Set([...g.getClientRects()].map((r) => Math.round(r.top))).size; };
        return { heads: [...foot.querySelectorAll("h1,h2,h3,h4")].map((h) => h.tagName + parseFloat(getComputedStyle(h).fontSize)).join(), low: Math.min(...links.filter((a) => innerWidth <= 720 || !a.closest(".df-footer__disclaimer")).map((a) => a.getBoundingClientRect().height)),
          broken: [...foot.querySelectorAll(".df-footer__col a")].filter((a) => lines(a) > 1).map((a) => a.textContent), wide: foot.scrollWidth - foot.clientWidth, page: document.documentElement.scrollWidth - innerWidth };
      });
      ok(`footer ${route}@${width}: titles are h2 of 12px, links are ${width <= 720 ? 44 : 24}px high, nothing is cut`,
        m.heads === "H212,H212,H212,H212" && m.low >= (width <= 720 ? 44 : 24) && m.broken.length === 0 && m.wide <= 0 && m.page <= 0, m);
      await ctx.close();
    });

    for (const width of [1440, 390]) jobs.push(async () => {
      const { ctx, page, errors } = await open("/badge/", { width, height: 844 });
      const field = page.locator("#badge-addr");
      const st = () => page.evaluate(() => ({ error: document.getElementById("badge-error").textContent, invalid: document.getElementById("badge-addr").getAttribute("aria-invalid"),
        off: [...document.querySelectorAll("[data-copy]")].map((b) => b.disabled), hints: [...document.querySelectorAll("[data-badge-wait]")].filter((p) => p.getClientRects().length).length, md: document.getElementById("snip-md").textContent }));
      let s = await st();
      ok(`badge@${width}: the steps are there from the start, disabled, with a hint`, s.off.length === 4 && s.off.every(Boolean) && s.hints === 2 && !s.error && !s.invalid && /0x…\.svg/.test(s.md), s);
      await field.pressSequentially("0x12"); s = await st();
      ok(`badge@${width}: an address that is still being typed is no error`, !s.error && !s.invalid, s);
      await field.press("Tab"); s = await st();
      const short = s;
      await field.fill("name.eth"); s = await st();
      ok(`badge@${width}: a short address and a name are refused in words`, [short, s].every((x) => /0x followed by 40 characters\. ENS names are not supported\./.test(x.error) && x.invalid === "true" && x.off.every(Boolean)), [short, s]);
      const good = "0x" + "11".repeat(20);
      await field.fill(good); s = await st();
      ok(`badge@${width}: a full address enables the snippets`, !s.error && !s.invalid && s.hints === 0 && !s.off.some(Boolean) && s.md.includes(`/badge/${good}.svg`), s);
      const over = await page.evaluate(() => [...document.querySelectorAll(".snippet-row")].filter((row) => { const a = row.querySelector("button").getBoundingClientRect(), b = row.querySelector(".snippet").getBoundingClientRect(); return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom; }).length);
      const code = await page.evaluate(() => document.querySelector(".snippet").getBoundingClientRect().width / document.querySelector(".snippet-row").getBoundingClientRect().width);
      ok(`badge@${width}: no Copy button covers its code, and a phone gives the code the full width`, over === 0 && (width > 640 || code > 0.99), { over, code });
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } }));
      await page.getByRole("button", { name: "Copy HTML", exact: true }).click(); await page.waitForFunction(() => [...document.querySelectorAll(".badge-said")].some((p) => p.textContent), null, { timeout: 5000 }).catch(() => {});
      const said = await page.evaluate(() => ({ text: document.querySelector(".badge-said").textContent, picked: String(getSelection()), code: document.getElementById("snip-html").textContent }));
      ok(`badge@${width}: a copy that fails says so and selects the text`, /^Could not copy\./.test(said.text) && said.picked.trim() === said.code, said);
      await page.evaluate(() => { navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve(); }; });
      await page.getByRole("button", { name: "Copy Share link", exact: true }).click(); await page.waitForFunction(() => [...document.querySelectorAll(".badge-said")].some((p) => p.textContent), null, { timeout: 5000 }).catch(() => {});
      ok(`badge@${width}: a copy that works says so`, (await page.evaluate(() => window.__copied)) === (await page.textContent("#snip-share")) && (await page.locator(".badge-said:visible").last().textContent()) === "Share link copied.");
      ok(`badge@${width}: no script error`, errors.length === 0, errors);
      await ctx.close();
    });

    await Promise.all([0, 1].map(async () => { let j; while ((j = jobs.shift())) await j(); }));
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
