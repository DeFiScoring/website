#!/usr/bin/env node
// Browser checks for the way to a paid plan (/pricing/, /account/ and back) and
// for the usage-data switch on /account/privacy/. Each check reads what the
// page says and what it sends, not only one of the two.
//
//   SITE_DIR=dist node test/checkout-ui.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed: no Stripe and no real account. Not a
// device or screen-reader run.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
const WALLET = "0x" + "11".repeat(20);
const CONSENT = "defi:intel:consent";

const OUT = [401, { success: false, error: "unauthorized" }];
const signedIn = (tier, status = "active", more = {}) =>
  [200, { success: true, user: { id: "m", primary_wallet: null, email: "m@example.test" }, subscription: { tier, status, current_period_end: null, cancel_at_period_end: false, ...more } }];
const failed = (status, error) => [status, { success: false, error }];
const goesTo = (url) => [200, { success: true, url }];
const ENDS = Date.UTC(2031, 0, 15, 12);

// What a visitor gets, in words: the pill, one entry per card (its button, link
// or text, and where a button leads), the notice and the messages by role.
const read = (page) => page.evaluate(() => {
  const shown = (e) => !!e && e.getClientRects().length > 0;
  const text = (e) => e.textContent.replace(/\s+/g, " ").trim();
  const pill = document.getElementById("pr-current-plan"), notice = document.getElementById("pr-notice");
  return {
    path: location.pathname + location.search,
    pill: shown(pill) ? text(pill) : null,
    cards: [...document.querySelectorAll(".pr-tier[data-tier]")].map((c) => [...c.querySelectorAll(".pr-cta, .pr-tier__current")].filter(shown)
      .map((e) => (e.tagName === "BUTTON" ? `[${text(e)}] ${e.dataset.prAction}` : text(e))).join(" + ")),
    notice: notice.textContent ? text(notice) : null,
    status: text(document.getElementById("pr-toast-status")), alert: text(document.getElementById("pr-toast-alert")),
    focus: document.activeElement === document.body ? null : text(document.activeElement),
    sideways: document.documentElement.scrollWidth - innerWidth,
  };
});
const where = (page) => page.evaluate(() => location.pathname + location.search);

(async () => {
  H.requireBuilt("pricing/index.html");
  // The address the page itself gives; the messages must name the same one.
  const SALES = /mailto:(sales@[^"?]+)"/.exec(fs.readFileSync(path.join(H.SITE, "pricing/index.html"), "utf8"))[1];
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  // answers: /api path → [status, body], "offline", or a function returning one.
  // chosen: the plan this page noted in the tab before it sent the person to sign in.
  const visit = async (route, answers, { width = 1440, height = 900, stored = {}, chosen = null, clock = false } = {}) => {
    const sent = [];
    const { ctx, page, errors } = await H.newPage(browser, base, {
      width, height,
      api: async (u, r) => {
        let a = answers[u.pathname];
        if (typeof a === "function") a = await a();
        sent.push({ path: u.pathname, body: r.request().postDataJSON() });
        if (a === "offline") return r.abort();
        const [status, body] = a || [404, { success: false, error: "stubbed" }];
        return r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      },
    });
    await ctx.addInitScript(([s, plan]) => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); if (plan) sessionStorage.setItem("defi.pricing.checkout", plan); } }, [stored, chosen]);
    if (clock) await page.clock.install();
    await page.goto(base + route);
    const count = (p) => sent.filter((s) => s.path === p).length;
    return { ctx, page, errors, sent, count, card: (tier) => page.locator(`.pr-tier[data-tier="${tier}"]`) };
  };
  const pricing = async (account, answers = {}, opts = {}) => {
    const v = await visit("/pricing/" + (opts.query || ""), { "/api/auth/me": account, ...answers }, opts);
    // The account answer is on the page: a pill, or nothing left to wait for.
    if (Array.isArray(account) && account[0] === 200) await v.page.locator("#pr-current-plan").waitFor();
    else await v.page.waitForLoadState("networkidle");
    return v;
  };
  const CHECKOUT = "/api/billing/checkout", PORTAL = "/api/billing/portal";

  /* ---------- 1. what each account sees ---------- */

  const SALE = "Contact sales", OWN = "Current plan";
  const OUT_CARDS = ["[Get started] dashboard", "[Upgrade to Pro] checkout", "[Upgrade to Plus] checkout", SALE];
  const FREE_CARDS = [OWN, "[Upgrade to Pro] checkout", "[Upgrade to Plus] checkout", SALE];
  const PRO_CARDS = ["[Change plan to Free] portal", OWN, "[Change plan to Plus] portal", SALE];
  for (const [who, account, pill, cards] of [
    ["signed out", OUT, null, OUT_CARDS],
    ["Free", signedIn("free"), "You're on the Free plan. Upgrade for alerts and more wallets", FREE_CARDS],
    ["Free after a cancelled plan", signedIn("free", "canceled"), "You're on the Free plan. Upgrade for alerts and more wallets", FREE_CARDS],
    ["Pro", signedIn("pro"), "You're on the Pro plan. Manage subscription", PRO_CARDS],
    ["Plus", signedIn("plus"), "You're on the Plus plan. Manage subscription", ["[Change plan to Free] portal", "[Change plan to Pro] portal", OWN, SALE]],
    ["Enterprise", signedIn("enterprise"), "You're on the Enterprise plan. Manage subscription", ["[Change plan to Free] portal", "[Change plan to Pro] portal", "[Change plan to Plus] portal", OWN + " + " + SALE]],
    ["Pro, payment overdue", signedIn("pro", "past_due"), "You're on the Pro plan. Your last payment did not go through. Update payment", PRO_CARDS],
    ["Free, payment overdue", signedIn("free", "past_due"), "You're on the Free plan. Your last payment did not go through. Update payment", [OWN, "[Change plan to Pro] portal", "[Change plan to Plus] portal", SALE]],
    ["Pro, set to cancel", signedIn("pro", "active", { cancel_at_period_end: true, current_period_end: ENDS }), "You're on the Pro plan until January 15, 2031. It will not renew. Manage subscription", PRO_CARDS],
    ["Pro, never paid for", signedIn("pro", "incomplete"), "The payment for your Pro plan is not complete. Manage subscription", OUT_CARDS],
    // Not read is not "Free" and not "signed out": the page names no plan.
    ["account not readable", failed(500, "internal_error"), null, OUT_CARDS],
  ]) {
    const { ctx, page, errors } = await pricing(account);
    const s = await read(page);
    same(`plan buttons, ${who}`, { pill: s.pill, cards: s.cards }, { pill, cards });
    if (who === "Free") {
      await page.locator('a[href="#plan-pro"]').click();
      await page.waitForFunction(() => { const y = scrollY, still = y > 0 && y === window.lastY; window.lastY = y; return still; }, null, { polling: 200 });
      const gap = await page.evaluate(() => document.getElementById("plan-pro").getBoundingClientRect().top - document.querySelector(".ds-nav").getBoundingClientRect().bottom);
      ok("the link to a plan stops with the plan just below the bar", gap >= 0 && gap <= 40, gap);
    }
    if (who === "Pro") {
      ok("the current plan is text, not a button that does nothing", (await page.getByRole("button", { name: OWN }).count()) === 0);
      ok("no page errors", errors.length === 0, errors);
    }
    await ctx.close();
  }

  /* ---------- 2. starting a checkout ---------- */

  {
    const { ctx, page, card, count, sent } = await pricing(signedIn("free"), { [CHECKOUT]: async () => { await new Promise((r) => setTimeout(r, 400)); return goesTo("/terms/?stripe"); } });
    const pro = card("pro").getByRole("button");
    await pro.focus();
    await page.keyboard.press("Enter");
    const busy = await pro.evaluate((b) => [b.textContent, b.getAttribute("aria-disabled"), document.activeElement === b]);
    await page.keyboard.press("Enter");
    await page.waitForURL(/\?stripe/);
    same("checkout: the button says it is working and keeps the focus", busy, ["Opening…", "true", true]);
    ok("checkout: pressing twice asks once, for the chosen plan", count(CHECKOUT) === 1 && sent.find((s) => s.path === CHECKOUT).body.tier === "pro", sent);
    await ctx.close();
  }
  {
    let account = OUT;
    const { ctx, page, card, count } = await pricing(() => account, { [CHECKOUT]: () => (account === OUT ? OUT : goesTo("/terms/?stripe")), "/api/auth/methods": [200, { wallet: true, email: true, google: true }] });
    await card("plus").getByRole("button").click();
    await page.locator("#pr-toast-status p").waitFor();
    ok("checkout, signed out: says where it goes on", (await read(page)).status.includes("Sign in to continue. We will bring you back to Plus checkout."));
    await page.waitForURL((u) => u.pathname === "/account/");
    ok("checkout, signed out: sign-in keeps the plan", new URL(page.url()).searchParams.get("next") === "/pricing/?checkout=plus", page.url());
    await page.getByText("After you sign in you will return to checkout for Plus.").waitFor();
    ok("checkout, signed out: asked once", count(CHECKOUT) === 1);
    const back = new URL(page.url()).searchParams.get("next");
    account = signedIn("free");
    await page.goto(base + back);
    await page.waitForURL(/\?stripe/);
    ok("checkout, back after signing in: goes on by itself, once", count(CHECKOUT) === 2, count(CHECKOUT));
    await page.goto(base + back);
    await page.getByRole("button", { name: "Continue to Plus checkout" }).waitFor();
    ok("checkout, the same link once more: asks, because that choice was used", count(CHECKOUT) === 2, count(CHECKOUT));
    await ctx.close();
  }
  {
    const { ctx, page, card, count } = await pricing(signedIn("free"), { [CHECKOUT]: failed(409, "already_subscribed"), [PORTAL]: goesTo("/terms/?portal") });
    await card("plus").getByRole("button").click();
    await page.waitForURL(/\?portal/);
    ok("checkout refused for a second subscription: the billing portal opens instead", count(CHECKOUT) === 1 && count(PORTAL) === 1);
    await ctx.close();
  }
  for (const [bought, focus] of [["pro", "Change plan to Plus"], ["plus", "Manage subscription"]]) {
    // Bought in another tab since this page was opened, and Stripe is down.
    let plan = signedIn("free");
    const { ctx, page, card } = await pricing(() => plan, { [CHECKOUT]: failed(409, "already_subscribed"), [PORTAL]: failed(502, "stripe_portal_failed") });
    await page.locator("#pr-current-plan").waitFor();
    plan = signedIn(bought);
    await card("plus").getByRole("button").click();
    await page.locator("#pr-toast-alert p").waitFor();
    const s = await read(page);
    ok(`checkout refused, ${bought} bought meanwhile, portal fails: says why no checkout was started, and what to do`, s.alert.startsWith("You already have a subscription, so no new checkout was started. The billing portal did not open. Nothing was changed. Try again, or email " + SALES), s.alert);
    ok(`checkout refused, ${bought} bought meanwhile, portal fails: the page shows the plan as it is now`, s.pill === `You're on the ${bought === "pro" ? "Pro" : "Plus"} plan. Manage subscription` && s.cards[bought === "pro" ? 1 : 2] === OWN, s);
    await page.getByRole("button", { name: "Close this message" }).click();
    ok(`checkout refused, ${bought} bought meanwhile, portal fails: closing the message leads to a button that is there`, (await read(page)).focus === focus, (await read(page)).focus);
    await ctx.close();
  }
  for (const [what, answer, says, again] of [
    ["500", failed(500, "stripe_checkout_failed"), `Checkout did not open. You have not been charged. Try again, or email ${SALES} for help.`, true],
    ["no connection", "offline", "We could not reach the server, so checkout did not open. You have not been charged. Check your connection and try again.", true],
    ["Stripe not set up", failed(503, "stripe_not_configured"), `Online checkout for Pro is not available right now. You have not been charged. To start the plan, email ${SALES}.`, false],
  ]) for (const [width, height] of [[1440, 900], [390, 844]]) {
    const { ctx, page, card, count } = await pricing(signedIn("free"), { [CHECKOUT]: answer }, { width, height });
    const pro = card("pro").getByRole("button");
    await pro.click();
    await page.locator("#pr-toast-alert p").waitFor();
    const s = await read(page);
    ok(`checkout, ${what} @${width}: plain words, no code`, s.alert.includes(says) && !/stripe_|_/.test(s.alert), s.alert);
    if (says.includes(SALES)) ok(`checkout, ${what} @${width}: the address is a link`, (await page.locator("#pr-toast-alert a").getAttribute("href")) === "mailto:" + SALES);
    ok(`checkout, ${what} @${width}: the button is back as it was, with the focus`, s.cards[1] === "[Upgrade to Pro] checkout" && s.focus === "Upgrade to Pro", s);
    await page.locator(".pr-toast").evaluate((e) => Promise.all(e.getAnimations().map((x) => x.finished)));
    const box = await page.evaluate(() => { const t = document.querySelector(".pr-toast").getBoundingClientRect(); return [t.top - document.querySelector(".ds-nav").getBoundingClientRect().bottom, t.left, innerWidth - t.right].map(Math.round); });
    ok(`checkout, ${what} @${width}: the message clears the header and the edges`, box.every((n) => n >= 12) && s.sideways <= 0, { box, sideways: s.sideways });
    ok(`checkout, ${what} @${width}: offers another try only when one can help`, (await page.getByRole("button", { name: "Try again" }).count()) === (again ? 1 : 0));
    if (again) {
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForFunction(() => document.querySelector(".pr-toast p"));
      ok(`checkout, ${what} @${width}: trying again asks again`, count(CHECKOUT) === 2, count(CHECKOUT));
    }
    await page.getByRole("button", { name: "Close this message" }).click();
    ok(`checkout, ${what} @${width}: closing gives the focus back`, (await read(page)).focus === "Upgrade to Pro" && (await page.locator(".pr-toast").count()) === 0);
    await ctx.close();
  }

  {
    const { ctx, page, card } = await pricing(signedIn("free"), { [CHECKOUT]: failed(500, "internal_error") });
    await page.evaluate(() => document.querySelector('a[href^="mailto:sales@"]').remove());
    await card("pro").getByRole("button").click();
    await page.locator("#pr-toast-alert p").waitFor();
    ok("the message still says who to ask when the page no longer gives the address", (await read(page)).alert.includes("Try again, or email our sales team for help."));
    await ctx.close();
  }

  /* ---------- 3. the billing portal ---------- */

  {
    const { ctx, page, card, count, sent } = await pricing(signedIn("plus"), { [PORTAL]: goesTo("/terms/?portal") });
    await card("pro").getByRole("button").click();
    await page.waitForURL(/\?portal/);
    same("the portal is asked to lead back to this page", sent.find((s) => s.path === PORTAL).body, { return_to: "pricing" });
    ok("a paid plan changes in the portal, never through a new checkout", count(PORTAL) === 1 && count(CHECKOUT) === 0);
    await ctx.close();
  }
  {
    const { ctx, page, card } = await pricing(signedIn("pro"), { [PORTAL]: failed(502, "stripe_portal_failed") });
    for (const [label, control] of [["Change plan to Plus", card("plus").getByRole("button")], ["Manage subscription", page.locator("#pr-current-plan button")]]) {
      await control.click();
      await page.locator("#pr-toast-alert p").waitFor();
      const s = await read(page);
      ok(`portal fails from "${label}": says nothing changed, and the label comes back`, s.alert.includes("The billing portal did not open. Nothing was changed.") && s.focus === label, s);
      await page.getByRole("button", { name: "Close this message" }).click();
    }
    await ctx.close();
  }
  {
    // A plan our team set up by hand has no Stripe customer.
    const { ctx, page, card, count } = await pricing(signedIn("pro"), { [PORTAL]: failed(409, "no_billing_account"), [CHECKOUT]: goesTo("/terms/?stripe") }, { width: 320, height: 700 });
    await card("plus").getByRole("button").click();
    await page.locator("#pr-toast-status p").waitFor();
    const s = await read(page);
    ok("plan set by hand: says why there is no portal, and starts nothing by itself", s.status.includes("Your Pro plan was not bought online, so there is no billing to manage here. Nothing was changed.") && s.status.includes(SALES) && count(CHECKOUT) === 0, s.status);
    ok("plan set by hand @320: no sideways scrolling", s.sideways <= 0, s.sideways);
    await page.getByRole("button", { name: "Start Plus checkout" }).click();
    await page.waitForURL(/\?stripe/);
    ok("plan set by hand: the higher plan can still be bought, with a click of its own", count(CHECKOUT) === 1);
    await ctx.close();
  }

  /* ---------- 4. coming back from sign-in and from Stripe ---------- */

  for (const [what, chosen, blocked] of [["from somewhere else", null], ["for another plan than the one chosen here", "plus"], ["in a browser that stores nothing", "pro", true]]) {
    const { ctx, page, count, sent } = await visit("/terms/", { "/api/auth/me": signedIn("free"), [CHECKOUT]: goesTo("/terms/?stripe") }, { width: 390, height: 844, chosen });
    if (blocked) await ctx.addInitScript(() => { if (location.pathname === "/pricing/") Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("blocked", "SecurityError"); } }); });
    await page.goto(base + "/pricing/?checkout=pro");
    const go = page.locator("#pr-notice").getByRole("button", { name: "Continue to Pro checkout" });
    await go.waitFor();
    const s = await read(page);
    ok(`a checkout link ${what}: asks first, and says when a payment is made`, count(CHECKOUT) === 0 && s.path === "/pricing/" && s.sideways <= 0
      && s.notice === "You can start the Pro plan now. You are not charged before you confirm the payment at Stripe.Continue to Pro checkout", { n: count(CHECKOUT), s });
    await go.press("Enter");
    await page.waitForURL(/\?stripe/);
    ok(`a checkout link ${what}: opens after that click, once`, count(CHECKOUT) === 1 && sent.find((x) => x.path === CHECKOUT).body.tier === "pro", sent);
    await ctx.close();
  }
  {
    const { ctx, page, count, sent } = await visit("/terms/", { "/api/auth/me": signedIn("free"), [CHECKOUT]: goesTo("/terms/?stripe") }, { chosen: "pro" });
    await page.goto(base + "/pricing/?checkout=pro");
    await page.waitForURL(/\?stripe/);
    ok("back from sign-in on Free: the checkout goes on by itself, once", count(CHECKOUT) === 1 && sent.find((s) => s.path === CHECKOUT).body.tier === "pro");
    await page.goBack();
    await page.locator("#pr-current-plan").waitFor();
    await page.waitForLoadState("networkidle");
    ok("Back from Stripe: the plans, and no second checkout", (await read(page)).path === "/pricing/" && count(CHECKOUT) === 1, { path: (await read(page)).path, n: count(CHECKOUT) });
    await ctx.close();
  }
  for (const [what, account, checkout] of [["still signed out", OUT, OUT], ["signed in for the page but not for the checkout", signedIn("free"), OUT]]) {
    const answers = { "/api/auth/me": account, [CHECKOUT]: checkout };
    const { ctx, page, count } = await visit("/pricing/?checkout=pro", answers, { chosen: "pro" });
    const link = page.locator("#pr-notice").getByRole("link", { name: "Sign in" });
    await link.waitFor();
    // Longer than the pause before a click's redirect.
    await page.waitForTimeout(2000);
    const s = await read(page);
    ok(`${what}: a notice with a link, and no redirect that could loop`, s.path === "/pricing/" && s.notice === "You are not signed in. Sign in to continue to Pro checkout.Sign in" && (await link.getAttribute("href")) === "/account/?next=%2Fpricing%2F%3Fcheckout%3Dpro", s);
    ok(`${what}: at most one request for a checkout`, count(CHECKOUT) <= 1, count(CHECKOUT));
    same(`${what}: the page does not name a plan next to that`, { pill: s.pill, cards: s.cards }, { pill: null, cards: OUT_CARDS });
    // The account page sends someone who is signed in straight back, so it gets no answer here.
    answers["/api/auth/me"] = () => new Promise(() => {});
    await link.click();
    await page.waitForURL((u) => u.pathname === "/account/");
    ok(`${what}: that link counts as the person's own choice`, (await page.evaluate(() => sessionStorage.getItem("defi.pricing.checkout"))) === "pro");
    await ctx.close();
  }
  {
    // Another plan chosen while the account is still being read.
    let answer; const account = new Promise((r) => { answer = r; });
    const { ctx, page, card, sent } = await visit("/pricing/?checkout=plus", { "/api/auth/me": () => account, [CHECKOUT]: failed(502, "stripe_checkout_failed") }, { chosen: "plus" });
    await page.getByText("Checking your account before Plus checkout opens").waitFor();
    await card("pro").getByRole("button").first().click();
    await page.locator("#pr-toast-alert p").waitFor();
    answer(signedIn("free"));
    await page.locator("#pr-current-plan").waitFor();
    await page.waitForTimeout(300);
    same("another plan chosen while the account is read: only that one is asked for", sent.filter((s) => s.path === CHECKOUT).map((s) => s.body.tier), ["pro"]);
    await ctx.close();
  }
  for (const [what, account, tier, says, action] of [
    ["another plan", signedIn("pro"), "plus", "You already have the Pro plan, so no new checkout was started. You can change your plan in the billing portal.", "Change plan"],
    ["the same plan", signedIn("pro"), "pro", "You already have the Pro plan, so no new checkout was started.", "Manage subscription"],
    ["an overdue payment", signedIn("pro", "past_due"), "plus", "Your last payment did not go through, so no new checkout was started.", "Update payment"],
    ["an account that cannot be read", failed(500, "internal_error"), "pro", "We could not check your account, so checkout did not open. You have not been charged.", "Try again"],
  ]) {
    const { ctx, page, count } = await visit("/pricing/?checkout=" + tier, { "/api/auth/me": account }, { width: 390, height: 844 });
    await page.locator("#pr-notice").getByRole("button", { name: action }).waitFor();
    const s = await read(page);
    ok(`back from sign-in with ${what}: says so and starts nothing`, s.notice.startsWith(says) && count(CHECKOUT) === 0 && s.sideways <= 0, s);
    await ctx.close();
  }
  {
    const { ctx, page, count } = await pricing(signedIn("free"), { [CHECKOUT]: goesTo("/terms/?stripe") }, { query: "?checkout=enterprise&ref=a" });
    const s = await read(page);
    ok("an unknown plan in the address is ignored and removed, the rest stays", s.path === "/pricing/?ref=a" && s.notice === null && count(CHECKOUT) === 0, s);
    await page.goto(base + "/pricing/?billing=cancelled&checkout=pro");
    await page.locator("#pr-toast-status p").waitFor();
    await page.locator("#pr-current-plan").waitFor();
    const c = await read(page);
    ok("cancelled at Stripe: says nothing was charged and does not start again", c.status.includes("Checkout cancelled. You have not been charged.") && c.path === "/pricing/" && count(CHECKOUT) === 0, c);
    await ctx.close();
  }
  for (const [where, stays] of [["elsewhere", false], ["in it", true]]) {
    // A message that needs no answer leaves by itself, but not from under the keyboard.
    const { ctx, page } = await visit("/terms/", { "/api/auth/me": OUT });
    await page.clock.install();
    await page.goto(base + "/pricing/?billing=cancelled");
    const close = page.getByRole("button", { name: "Close this message" });
    await close.waitFor();
    if (stays) await close.focus();
    await page.clock.runFor(9000);
    ok(`a message with the keyboard ${where} ${stays ? "stays, and keeps it" : "goes after 8 seconds"}`, (await close.count()) === (stays ? 1 : 0) && (await close.evaluateAll((b) => b.every((x) => x === document.activeElement))));
    await ctx.close();
  }
  {
    // The browser can bring the page back as it was left, mid-click.
    let plan = signedIn("free");
    const { ctx, page, card } = await pricing(() => plan, { [CHECKOUT]: () => new Promise(() => {}) });
    await page.locator("#pr-current-plan").waitFor();
    await card("pro").getByRole("button").click();
    plan = signedIn("pro");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await page.getByText("Manage subscription").waitFor();
    same("restored page: no stuck button, and the plan as it is now", (await read(page)).cards, PRO_CARDS);
    await ctx.close();
  }

  /* ---------- 5. how the page looks ---------- */

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const { ctx, page } = await pricing(OUT, {}, { width, height });
    const look = await page.evaluate(() => {
      const lum = (c) => c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
      const rgb = (s) => s.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      const left = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().left; };
      const links = [...document.querySelectorAll("a.pr-cta")].map((a) => {
        const s = getComputedStyle(a);
        const stops = [...s.backgroundImage.matchAll(/rgb\([^)]+\)/g)].map((m) => rgb(m[0]));
        const text = lum(rgb(s.color));
        return { name: a.textContent.trim(), underline: s.textDecorationLine, worst: Math.min(...stops.map((c) => { const b = lum(c); return (Math.max(text, b) + 0.05) / (Math.min(text, b) + 0.05); })) };
      });
      const legend = document.querySelector(".pr-compare .pr-table__legend"), frame = legend.closest(".pr-compare__scroll").getBoundingClientRect();
      return {
        links, gap: document.querySelector(".pr-compare .pr-h2").getBoundingClientRect().top - document.querySelector(".pr-ent").getBoundingClientRect().bottom,
        legend: left(legend) - frame.left, cell: left(document.querySelector(".pr-compare__table tbody th")) - frame.left,
      };
    });
    const dash = look.links.find((l) => l.name === "Open dashboard");
    ok(`"Open dashboard" @${width}: dark text without underline, 4.5:1 at both ends of its gradient`, dash && dash.underline === "none" && dash.worst >= 4.5, look.links);
    ok(`"Contact sales" @${width}: looks like the other plan buttons`, look.links.find((l) => l.name === "Contact sales")?.underline === "none", look.links);
    ok(`"Compare every feature" @${width}: stands clear of the Enterprise strip`, look.gap >= 48, look.gap);
    ok(`the note under the table @${width}: starts where the cells do`, Math.abs(look.legend - look.cell) <= 2, look);
    await ctx.close();
  }

  /* ---------- 6. usage data: the switch and what is sent ---------- */

  const INTEL = "/api/intel/event";
  // What a page with a connected wallet reports, through the script itself.
  const report = (page) => page.evaluate(async (wallet) => {
    window.DefiWallet = { address: wallet };
    await window.DefiIntel.log("profiler_run", { riskProfile: "Conservative" });
  }, WALLET);
  const privacy = (value, opts = {}) => visit("/account/privacy/", { [INTEL]: [200, { success: true }] }, { ...opts, stored: { "defi:research:consent": "granted", ...(value ? { [CONSENT]: value } : {}) } });
  // The header can hold a status line of its own (the subject search, behind research_entry).
  const said = (page) => page.locator(".privacy-page").getByRole("status").innerText();
  const setting = async (page) => ({
    on: await page.getByRole("switch", { name: "Share usage data" }).isChecked(),
    word: await page.locator("#pref-usage-state").innerText(),
    ...(await page.evaluate((k) => ({ stored: localStorage.getItem(k), research: localStorage.getItem("defi:research:consent") }), CONSENT)),
  });
  for (const [value, on, stored] of [["on", true, "on"], ["off", false, "off"], [null, false, null], ["denied", false, "off"], ["granted", false, null]]) {
    const { ctx, page, count } = await privacy(value);
    same(`privacy: stored ${value} shows as ${on ? "on" : "off"}`, await setting(page), { on, word: on ? "On" : "Off", stored, research: null });
    await report(page);
    await page.waitForTimeout(200);
    ok(`privacy: stored ${value} sends ${on ? "one report" : "nothing"}`, count(INTEL) === (on ? 1 : 0), count(INTEL));
    await ctx.close();
  }
  {
    const { ctx, page, count, sent, errors } = await privacy("on", { width: 390, height: 844 });
    const sw = page.getByRole("switch", { name: "Share usage data" });
    await sw.press("Space");
    same("privacy: switched off by keyboard", await setting(page), { on: false, word: "Off", stored: "off", research: null });
    ok("privacy: the change is announced", (await said(page)) === "Saved. This browser does not share usage data.");
    await report(page);
    await page.waitForTimeout(200);
    ok("privacy: switching off stops the reports", count(INTEL) === 0, count(INTEL));
    await sw.click();
    ok("privacy: switched on again by touch", (await setting(page)).stored === "on" && (await said(page)) === "Saved. This browser now shares usage data.");
    await report(page);
    await page.waitForTimeout(200);
    ok("privacy: switching on starts them, without the wallet address", count(INTEL) === 1 && !JSON.stringify(sent).includes(WALLET), sent);
    const text = await page.locator(".privacy-page").innerText();
    ok("privacy: no storage names, and a way back to the account page", !/defi:|localStorage|consent/i.test(text) && (await page.getByRole("link", { name: "Account & Privacy" }).getAttribute("href")) === "/account/", text);
    // A new kind of report must be named here before a page may send it.
    const NAMED = { profiler_run: /risk profiler/, approvals_scan: /approvals scan/ };
    const scripts = new Set();
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (e.name.endsWith(".html")) for (const m of fs.readFileSync(f, "utf8").matchAll(/<script\b[^>]*\bsrc="(\/assets\/js\/[^"?]+)/g)) scripts.add(m[1]);
      }
    })(H.SITE);
    const kinds = [...new Set([...scripts].flatMap((s) => [...fs.readFileSync(path.join(H.SITE, s), "utf8").matchAll(/DefiIntel\.log\("(\w+)"/g)].map((m) => m[1])))].sort();
    ok("privacy: every report a page can send is named on the page", kinds.length > 0 && kinds.every((k) => NAMED[k] && NAMED[k].test(text)), kinds);
    ok("privacy: the profiler reports on opening as well, for the profile that is selected then", /opening or running the risk profiler sends us the selected profile \(Balanced unless you pick another\)/.test(text)
      && /let selectedId = "balanced"/.test(fs.readFileSync(path.join(H.SITE, "assets/js/dashboard-risk.js"), "utf8")), text);
    // Another tab: the message about the last change here must not outlive it.
    const other = await ctx.newPage();
    await other.goto(base + "/account/privacy/");
    await other.evaluate(() => localStorage.setItem("something-else", "1"));
    await page.waitForFunction(() => localStorage.getItem("something-else") === "1");
    const kept = await said(page);
    await other.getByRole("switch", { name: "Share usage data" }).click();
    await page.waitForFunction(() => document.getElementById("pref-usage-state").textContent === "Off");
    same("privacy: switched off in another tab, this one no longer says that it shares", { kept, now: await said(page), on: (await setting(page)).on },
      { kept: "Saved. This browser now shares usage data.", now: "", on: false });
    ok("privacy: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  {
    // Storage that refuses to write must not be reported as saved.
    const { ctx, page } = await privacy(null);
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("blocked", "QuotaExceededError"); }; });
    await page.getByRole("switch", { name: "Share usage data" }).click();
    ok("privacy: a choice the browser refused is not shown as saved", !(await setting(page)).on && /did not save this. Sharing is still off/.test(await said(page)));
    await ctx.close();
  }
  for (const [value, asks] of [["granted", true], ["denied", false]]) {
    // Someone who never opens the privacy page again: the dashboard banner.
    const { ctx, page } = await visit("/dashboard/", { "/api/auth/me": signedIn("free") }, { stored: { [CONSENT]: value, defi_onboarding_state: '{"status":"skipped"}' } });
    await page.waitForFunction(() => window.DefiWallet && window.DefiIntel);
    await page.evaluate((w) => Object.defineProperty(window.DefiWallet, "address", { value: w, configurable: true }), WALLET);
    await page.waitForTimeout(1200);   // the banner looks again every half second
    const question = page.locator("#defi-consent-banner");
    ok(`dashboard: an old "${value}" ${asks ? "is asked again, because nothing was ever shared" : "stays a refusal"}`, (await question.isVisible()) === asks);
    if (asks) {
      const text = (await question.innerText()).replace(/\s+/g, " ");
      ok("dashboard: the question names what the privacy page names, and leads there", /risk profiler sends us the selected profile and your result\./.test(text)
        && /approvals scan sends us the network, how many approvals it found and how many of them are unlimited\. Each report also carries a code made from your wallet address \(a hash\), not the address itself\./.test(text)
        && (await question.getByRole("link", { name: "privacy preferences" }).getAttribute("href")) === "/account/privacy/", text);
    }
    await ctx.close();
  }

  /* ---------- 7. back on the dashboard after paying ---------- */

  const ME = "/api/auth/me";
  const home = (query, me) => visit("/dashboard/" + query, { [ME]: me }, { clock: true, stored: { [CONSENT]: "off", defi_onboarding_state: '{"status":"skipped"}' } });
  const message = (page, role) => page.locator(`.defi-toast.is-show [role=${role}]`);
  const says = async (page, role, text) => { await message(page, role).filter({ hasText: text }).waitFor(); return true; };
  const WAITING = "Checkout finished. Waiting for the payment to be confirmed…", LATER = "Your new plan starts by itself once it is. To see your plan, open the Pricing page in a few minutes.";
  // Let the next questions be asked and answered.
  const waitOut = async (page) => { for (let i = 0; i < 7; i++) { await page.clock.fastForward(15000); await page.waitForTimeout(60); } };
  {
    let me = signedIn("free");
    const { ctx, page, count, errors } = await home("?billing=success&tier=pro&chain=base", () => me);
    ok("back from Stripe: the page does not call the plan active before the account does", await says(page, "status", WAITING));
    ok("back from Stripe: the address keeps only what is not about the checkout", (await where(page)) === "/dashboard/?chain=base");
    const over = await page.evaluate(() => { const b = document.querySelector(".defi-toast").getBoundingClientRect(), h = document.querySelector(".defi-topbar, header").getBoundingClientRect(); return b.top < h.bottom; });
    ok("back from Stripe: the message is not over the header", !over);
    me = signedIn("pro");
    await page.clock.fastForward(2500);
    ok("back from Stripe: the plan is active once the account says so", await says(page, "status", "Your Pro plan is active."));
    ok("back from Stripe: and the plan in the bar is the new one", (await page.locator("#defi-tier-pill").textContent()).trim() === "Pro", await page.locator("#defi-tier-pill").textContent());
    const asked = count(ME);
    await waitOut(page);
    ok("back from Stripe: then it stops asking", count(ME) === asked, [asked, count(ME)]);
    ok("back from Stripe: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  for (const [name, query, me, text] of [
    ["never confirmed", "?billing=success&tier=pro", signedIn("free"), "Your payment is still being confirmed. " + LATER],
    ["recorded, but not paid", "?billing=success&tier=pro", signedIn("pro", "incomplete"), "Your payment is still being confirmed. " + LATER],
    ["another plan than the one bought", "?billing=success&tier=plus", signedIn("pro"), "Your payment is still being confirmed. " + LATER],
    ["the account cannot be read", "?billing=success&tier=pro", failed(500, "internal_error"), "We could not check whether your payment is confirmed. " + LATER],
    ["no connection", "?billing=success&tier=pro", "offline", "We could not check whether your payment is confirmed. " + LATER],
    ["an address somebody made up", "?billing=success&tier=%3Cb%3Efree%20money", signedIn("free"), "Your payment is still being confirmed. " + LATER],
    ["an address with a name from the language", "?billing=success&tier=constructor", signedIn("free"), "Your payment is still being confirmed. " + LATER],
  ]) {
    const { ctx, page } = await home(query, me);
    await says(page, "status", WAITING);
    await waitOut(page);
    const seen = await page.locator(".defi-toast [role=alert]").textContent();
    ok(`back from Stripe, ${name}: says so after a few tries, and names no plan`, seen === text, seen);
    await ctx.close();
  }
  for (const [name, query, me, role, text] of [
    ["signed out", "?billing=success&tier=pro", OUT, "alert", "Checkout finished. Sign in to see your plan."],
    ["no plan in the address", "?billing=success", signedIn("plus"), "status", "Your Plus plan is active."],
    ["cancelled", "?billing=cancelled", signedIn("free"), "status", "Checkout cancelled. You have not been charged."],
  ]) {
    const { ctx, page } = await home(query, me);
    ok(`back from Stripe, ${name}: "${text}"`, await says(page, role, text));
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
