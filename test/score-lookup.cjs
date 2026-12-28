#!/usr/bin/env node
// Browser checks for the public score of any address (/dashboard/score/?wallet=0x…)
// and the places that lead to it: the address fields on the home page and on the
// score page, and the wallet dialog. Also what the reader's own page says about a
// pillar without activity next to one that could not be read.
//
//   SITE_DIR=dist node test/score-lookup.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed. Not a device or screen-reader run.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const OWN = "0x" + "a1".repeat(20), OTHER = "0x" + "11".repeat(20), THIRD = "0x" + "22".repeat(20);
const PAGE = "/dashboard/score/";
const at = (wallet) => PAGE + "?wallet=" + wallet;
const ASKED = (wallet) => "GET /api/wallet-score?wallet=" + wallet;

const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const ME = { success: true, user: { id: "m", primary_wallet: OWN, email: "m@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } };
const WALLETS = [{ wallet_address: OWN, label: null, tags: [], is_primary: 1, connected_at: 1, last_seen_at: 1 }];

// One answer of the route. The engine's sentences quote what the wallet holds,
// which is what the public view must leave out.
const PILLARS = {
  loan_reliability: { weight: 0.35, real: true, value: 85, rationale: "Lowest health factor across Aave V3: 2.41 (Aave V3)." },
  portfolio_health: { weight: 0.25, real: true, value: 100, rationale: "$44,303 across 4 chain(s); top position 32% of portfolio." },
  liquidity_provision: { weight: 0.15, real: false, value: 50, rationale: "No Uniswap V3 LP positions found \u2014 neutral score." },
  governance: { weight: 0.10, real: false, value: 50, rationale: "Snapshot API unavailable \u2014 neutral score." },
  account_age: { weight: 0.15, real: true, value: 80, rationale: "1127 days since first transaction (oldest on Ethereum)." },
};
const PRIVATE = ["44,303", "2.41", "32%", "1127", "Snapshot API", "HF >", "+50"];
const DATE = "2026-12-20T08:30:00.000Z";
const scored = (wallet, extra) => ({ success: true, wallet, scored: true, score: 694, score_band: "good", model: "2026.11", coverage: 0.75, raw_h_s: 79.25,
  pillars: PILLARS, adjustments: [{ name: "aave_safe_lender", delta: 50, reason: "HF > 2.0 (2.41)" }], timestamp: DATE,
  status: "partial", inputs_failed: [{ input: "governance", chain: null, source: "snapshot" }], ...extra });
const empty = (p) => ({ ...p, real: false, value: 50, rationale: "Nothing found \u2014 neutral score." });
const unscored = (wallet, reason) => scored(wallet, { scored: false, score: null, score_band: "unscored", reason, explanation: "engine wording", coverage: 0.25, adjustments: [],
  pillars: { ...PILLARS, loan_reliability: empty(PILLARS.loan_reliability), portfolio_health: empty(PILLARS.portfolio_health), governance: { ...PILLARS.governance, real: true, value: 30 } },
  inputs_failed: reason === "data_unavailable" ? [{ input: "portfolio", chain: "ethereum", source: "native" }] : [] });

(async () => {
  H.requireBuilt("dashboard/score/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  // `answer(wallet)` is what GET /api/wallet-score says: [status, body], or a promise of it.
  // `other(path)` answers the reads of history and summary the same way.
  const open = async (route, { signedIn = false, answer = (w) => [200, scored(w)], other = () => null, wallets = WALLETS, width = 1440, height = 900, newcomer = false, init } = {}) => {
    const calls = [];
    const state = { answer, other, signedIn };
    const { ctx, page, errors } = await H.newPage(browser, base, { width, height, api: async (u, r) => {
      calls.push(r.request().method() + " " + u.pathname + u.search);
      if (u.pathname === "/api/auth/logout") { state.signedIn = false; return json(r, 200, { success: true }); }
      if (u.pathname === "/api/auth/me") return state.signedIn ? json(r, 200, ME) : json(r, 401, { success: false, error: "unauthorized" });
      if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: state.signedIn ? wallets : [] });
      if (u.pathname === "/api/wallet-score") { const a = await state.answer((u.searchParams.get("wallet") || "").toLowerCase()); return a ? json(r, ...a) : undefined; }
      const more = await state.other(u.pathname + u.search);
      return more ? json(r, 200, { success: true, ...more }) : json(r, 404, { success: false, error: "stubbed" });
    } });
    if (!newcomer) await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    if (init) await ctx.addInitScript(init);
    await page.goto(base + route);
    return { ctx, page, errors, state, about: () => calls.filter((c) => /0x|explanation|history|portfolio|\/defi/.test(c)), base };
  };
  const text = (page, sel) => page.locator(sel).innerText().then((t) => t.replace(/\s+/g, " ").trim());
  const shows = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src).test((document.querySelector(s) || {}).innerText || ""), [sel, re.source], { timeout: 5000 }).then(() => true, () => false);
  const look = (page) => page.evaluate(() => {
    const seen = (id) => document.getElementById(id).getClientRects().length > 0;
    return { path: location.pathname + location.search, title: document.title, h1: document.querySelector("h1").textContent.trim(), focus: document.activeElement.id,
      field: document.getElementById("score-lookup-address").value, message: document.getElementById("score-lookup-msg").textContent,
      invalid: document.getElementById("score-lookup-address").getAttribute("aria-invalid"),
      view: seen("score-public"), own: seen("score-main"), signedOut: seen("score-empty"), back: seen("score-public-back"), signIn: seen("score-public-signin"),
      stored: JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]), wallet: window.DefiState.wallet, entries: history.length };
  });

  // ---- the public view, for somebody who has never been here --------------------------------
  {
    const { ctx, page, errors, about } = await open(at(OTHER), { newcomer: true, init: () => localStorage.setItem("defi_scan_count", "9") }); // enough scans for the banner
    ok("public view: the score arrives", await shows(page, "#score-public-body", /694/), await text(page, "#score-public"));
    const s = await look(page), card = await text(page, "#score-public"), all = await text(page, "body");
    ok("public view: the page is named after the address", s.h1 === "Public score for 0x1111…1111" && s.title.startsWith(s.h1) && await text(page, ".defi-breadcrumb__page").then((t) => /public score/i.test(t)), s);
    ok("public view: score, band, coverage, date, model and the whole address",
      /694 out of 850/i.test(card) && /good · 660–719/i.test(card) && /75% live data/i.test(card) && /Computed [^·]*2026/.test(card) && /model 2026\.11/.test(card) && card.includes(OTHER), card);
    ok("public view: the date is the score's own", (await page.getAttribute("#score-public [data-as-of]", "data-as-of")) === DATE);
    const rows = await page.locator("#score-public .defi-factor").allInnerTexts().then((all) => all.map((t) => t.replace(/\s+/g, " ").trim()));
    ok("public view: five pillars, each with its score, weight and state in words", rows.length === 5 &&
      /^\S+ Loan reliability .* 85 \/ 100 35% weight Read from live data\.$/.test(rows[0]) && /^\S+ Portfolio health .* 100 \/ 100 25% weight Read from live data\.$/.test(rows[1]) &&
      /^\S+ Liquidity provision .* 50 \/ 100 15% weight No activity found, so this is held at a neutral 50\.$/.test(rows[2]) &&
      /^\S+ Governance .* 50 \/ 100 10% weight Could not be read, so this is estimated at a neutral 50\.$/.test(rows[3]) && /^\S+ Account age .* 80 \/ 100 15% weight Read from live data\.$/.test(rows[4]), rows);
    const bar = await page.locator("#score-public .defi-cov__seg").evaluateAll((all) => all.map((e) => { const b = getComputedStyle(e).backgroundImage; return b === "none" ? "empty" : /repeating/.test(b) ? "hatched" : "filled"; }));
    ok("public view: in the bar, a pillar without activity looks different from one that could not be read", bar.join() === "filled,filled,empty,hatched,filled", bar);
    ok("public view: no balance, position, health factor or bonus anywhere on the page", !PRIVATE.some((p) => all.includes(p)), PRIVATE.filter((p) => all.includes(p)));
    ok("public view: no share button, history, summary or breakdown", !s.own && !(await page.locator("#score-share-btn").isVisible()) && (await page.locator("#score-public [data-factor-name], #score-public [role=button], #score-public canvas").count()) === 0 && !/ai-generated|score over time/i.test(all));
    ok("public view: one public request, and nothing else about the address", about().join() === ASKED(OTHER), about());
    ok("public view: the address is not stored and is not taken for the reader's wallet", !/0x11/i.test(s.stored) && s.wallet === null, s.stored);
    ok("public view: signing in is offered for the reader's own wallet, with no way back to a score they do not have",
      s.signIn && !s.back && (await page.getAttribute("#score-public-signin a", "href")) === "/account/?next=%2Fdashboard%2Fscore%2F", s);
    ok("public view: the result is announced", await H.heard(page, "score-public", /Public score for 0x1111…1111: 694 out of 850, Good\./));
    ok("public view: search engines are kept out, as on the rest of the dashboard", /noindex/.test(await page.getAttribute('meta[name="robots"]', "content")) && (await page.locator('link[rel="canonical"]').count()) === 0);
    await page.waitForTimeout(1200);
    ok("public view: no welcome dialog and no upgrade banner in front of it", (await page.locator("#defi-ob-backdrop.is-open, #defi-nudge, #defi-tour-line").count()) === 0);
    ok("public view: no page errors", errors.length === 0, errors);
    await page.goto(base + PAGE);
    ok("the same newcomer is offered the tour on the page without an address (control)", await page.waitForSelector("#defi-tour-line", { timeout: 5000 }).then(() => true, () => false));
    await ctx.close();
  }

  {
    // The first loan is a debt whose cover did not answer, the second was read on some chains only.
    const answer = (w) => [200, scored(w, w === OTHER
      ? { pillars: { ...PILLARS, loan_reliability: { weight: 0.35, real: true, value: 50, lowestHealthFactor: null, rationale: "Compound V3 borrower, but the collateral backing the debt could not be read." } }, inputs_failed: [{ input: "defi", chain: "ethereum", source: "compound-v3:collateral" }] }
      : { inputs_failed: [{ input: "defi", chain: "base", source: "aave-v3:read" }] })];
    const { ctx, page } = await open(at(OTHER), { answer });
    const loan = async () => { await shows(page, "#score-public-body", /694/); return text(page, "#score-public .defi-factor >> nth=0"); };
    const debt = await loan(), live = await text(page, "#score-public-body");
    ok("public view: a debt whose cover did not answer is not called live data", /50 \/ 100 35% weight Could not be read, so this is estimated at a neutral 50\.$/.test(debt) && /40% live data/i.test(live), [debt, live.slice(0, 200)]);
    await page.fill("#score-lookup-address", THIRD); await page.keyboard.press("Enter"); await shows(page, "h1", /2222/);
    const half = await loan();
    ok("public view: a loan that was read on some chains only says so", /85 \/ 100 35% weight Partly read: some sources did not answer, so the real value can differ\.$/.test(half), half);
    await ctx.close();
  }

  // ---- not an address, or none -------------------------------------------------------------
  for (const [name, value, message] of [["a short address", "0x1234", /^That is not a wallet address\. An address is 0x followed by 40 characters/], ["an ENS name", "name.eth", /^ENS names are not supported\. Paste the 0x address instead\.$/],
    ["markup", "%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E", /^That is not a wallet address\./], ["an empty parameter", "", /^$/]]) {
    const { ctx, page, about, errors } = await open(at(value));
    await page.waitForFunction(() => document.activeElement.id === "score-lookup-address", null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    const s = await look(page);
    ok(`${name}: ${value ? "said next to the field" : "just the field, no error"}, focus in it, nothing requested`,
      message.test(s.message) && (s.invalid === "true") === !!value && s.focus === "score-lookup-address" && s.h1 === "Public wallet score" && about().length === 0 && errors.length === 0, [s, about()]);
    if (name === "markup") ok("markup in the address stays text", s.field === "<img src=x onerror=alert(1)>" && (await page.locator("main img[src=x]").count()) === 0, s.field);
    await ctx.close();
  }
  {
    const { ctx, page, about } = await open(PAGE);
    const enter = async (value) => { await page.fill("#score-lookup-address", value); await page.keyboard.press("Enter"); return look(page); };
    let s = await enter("0x12");
    ok("typed in the page, a wrong address changes nothing but the message", /^That is not a wallet address/.test(s.message) && s.path === PAGE && s.signedOut && s.focus === "score-lookup-address" && about().length === 0, s);
    ok("the message belongs to the field", await page.evaluate(() => document.getElementById("score-lookup-address").getAttribute("aria-describedby").split(" ").includes("score-lookup-msg") && document.getElementById("score-lookup-msg").getAttribute("role") === "alert"));
    await page.keyboard.type("3");
    ok("typing on clears it", (await look(page)).message === "" && (await look(page)).invalid === null);
    ok("nothing entered asks for an address", (await enter("  ")).message === "Enter an address first." && about().length === 0);
    // The rule is a copy of the research search's, whose script is not on this page.
    const box = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../assets/js/subject-search.js"), "utf8"), box);
    const samples = [OTHER, " " + OTHER.toUpperCase().replace("0X", "0x") + "\n", OTHER + "0", OTHER.slice(0, -1), "0x", "0x" + "g".repeat(40), "11".repeat(20), "eip155:1/erc20:" + OTHER, "", "  "];
    const here = await page.evaluate((all) => all.map((t) => window.DefiScoreLookup.parse(t)), samples);
    const there = samples.map((t) => box.DefiSubjectSearch.parse(t));
    ok("the same texts are addresses here and in the research search", samples.every((t, i) => (here[i].kind === "address") === (there[i].kind === "address") && here[i].address === (there[i].kind === "address" ? there[i].address : undefined)), [here, there]);
    ok("and the rule is worded the same", here[2].message.endsWith(there[2].message) && /40 characters/.test(there[2].message), [here[2], there[2]]);
    await ctx.close();
  }

  // ---- every way of not getting a score ----------------------------------------------------
  const RETRY = "#score-public [data-score-retry]";
  for (const [name, answer, said, again] of [
    ["no activity", (w) => [200, unscored(w, "no_onchain_history")], /No score yet — no on-chain activity was found for this wallet\./, false],
    ["no source answered", (w) => [200, unscored(w, "data_unavailable")], /Score unavailable — our sources did not answer\. This is not a zero\./, true],
    ["rate limited", () => [429, { success: false, error: "rate_limit_exceeded_marker" }], /Too many scores were checked in the last minute.* Try again in a minute\./, true],
    ["the service failed", () => [500, { success: false, error: "internal_error_marker" }], /could not be read just now\. This says nothing about the wallet, and it is not a zero\./, true],
    ["scores are paused", (w) => [200, scored(w, { current_score_hold: { reason: "price_feed_stopped", last_verified_at: "2026-12-20T05:00:00.000Z" } })], /paused because a price feed has stopped\. It was last verified .*2026.* This is not about the wallet\./, false],
  ]) {
    const { ctx, page, errors } = await open(at(OTHER), { answer });
    ok(`${name}: says so in words`, await shows(page, "#score-public-body", said), await text(page, "#score-public"));
    const card = await text(page, "#score-public");
    ok(`${name}: no score, no zero and no code`, !/694|\b0 out of|_marker|\b(429|500)\b/.test(card) && (await page.locator("#score-public .defi-factor").count()) === 0 && errors.length === 0, card);
    ok(`${name}: ${again ? "offers to try again" : "no button that could not help"}`, (await page.locator(RETRY).count()) === (again ? 1 : 0));
    ok(`${name}: announced`, await H.heard(page, "score-public", said));
    await ctx.close();
  }
  {
    const { ctx, page, about, state } = await open(at(OTHER), { answer: () => [500, { success: false }] });
    await page.waitForSelector(RETRY);
    state.answer = (w) => [200, scored(w)];
    await page.focus(RETRY);
    await page.keyboard.press("Enter");
    ok("Try again reads it again and focus stays with the result", await shows(page, "#score-public-body", /694/) && (await look(page)).focus === "score-public" && about().join() === [ASKED(OTHER), ASKED(OTHER)].join(), about());
    await ctx.close();
  }
  {
    // The Worker refuses some addresses, whatever the page: with one in the address bar a reload would show a bare error.
    const { ctx, page } = await open(PAGE, { answer: () => [403, { success: false, error: "Request blocked." }] });
    await page.fill("#score-lookup-address", OTHER);
    await page.keyboard.press("Enter");
    ok("refused: says that there is no score to show, and what to do", await shows(page, "#score-public-body", /We cannot show a score for this address\. Check that it is the one you meant, or check another address\./), await text(page, "#score-public"));
    const s = await look(page);
    ok("refused: the address leaves the address bar and stays in the field", s.path === PAGE + "?wallet=" && s.field === OTHER && s.h1 === "Public wallet score" && !/blocked|sanction/i.test(await text(page, "main")), s);
    await ctx.close();
  }

  // ---- lookups without leaving the page ----------------------------------------------------
  {
    const { ctx, page, about, errors, state } = await open(PAGE, { width: 390, height: 844 });
    const before = await look(page);
    await page.focus("#score-lookup-address");
    await page.keyboard.insertText("  " + OTHER + " ");
    await page.keyboard.press("Enter");
    ok("keyboard, 390px: Enter in the field shows the score", await shows(page, "#score-public-body", /694/));
    let s = await look(page);
    ok("the address is in the link, without the pasted spaces", s.path === at(OTHER) && s.field === OTHER && s.view && !s.signedOut, s);
    const top = await page.evaluate(() => document.getElementById("score-public").getBoundingClientRect().top);
    ok("focus moves to the result, and it is at the top of the screen", s.focus === "score-public" && top >= 0 && top <= 40, [s.focus, top]);
    const next = []; for (let i = 0; i < 4; i++) { await page.keyboard.press("Tab"); next.push(await page.evaluate(() => { const a = document.activeElement, o = getComputedStyle(a); return [a.textContent.trim(), !!a.closest("#score-public"), o.outlineStyle !== "none" && parseFloat(o.outlineWidth) > 0]; })); }
    ok("Tab goes on through the controls of the result, each with a visible outline", next.map((n) => n[0]).join() === "Try again,Methodology,methodology,Sign in to track your own wallet" && next.every((n) => n[1] && n[2]), next);
    await page.fill("#score-lookup-address", THIRD); await page.keyboard.press("Enter");
    await shows(page, "h1", /2222/); await page.goBack(); await shows(page, "h1", /1111/); await shows(page, "#score-public-body", /694/); s = await look(page);
    ok("Back shows the address before", s.h1.includes("0x1111…1111") && s.field === OTHER && s.path === at(OTHER), s);
    await page.goBack(); await shows(page, "h1", /My Score/); s = await look(page);
    ok("Back again is the page it started from", s.path === PAGE && s.signedOut && !s.view && s.field === "" && s.title === before.title, s);
    state.answer = () => new Promise(() => {}); // no answer yet: the first of these two is given up for the second
    for (const w of [THIRD, OTHER]) { await page.fill("#score-lookup-address", w); await page.keyboard.press("Enter"); await shows(page, "h1", new RegExp(w.slice(2, 6))); }
    await page.waitForTimeout(200);
    const waiting = await text(page, "#score-public-body");
    ok("a lookup given up for another one is not called a failure", /Reading this address/.test(waiting) && !/could not be read/.test(waiting), waiting);
    ok("lookups leave storage as it was and ask for nothing but the public score", s.stored === before.stored && about().every((c) => c === ASKED(OTHER) || c === ASKED(THIRD)), [s.stored, about()]);
    ok("the field is large enough that an iPhone does not zoom into it", await page.evaluate(() => parseFloat(getComputedStyle(document.getElementById("score-lookup-address")).fontSize)) >= 16);
    ok("lookups: no page errors", errors.length === 0, errors);
    await ctx.close();
  }

  // ---- signed in -----------------------------------------------------------------------------
  {
    const { ctx, page, about, errors } = await open(at(OWN), { signedIn: true });
    await shows(page, "#score-main", /694/);
    let s = await look(page);
    ok("signed in, own address: the normal page", s.own && !s.view && s.h1 === "My Score" && about().some((c) => c.startsWith("GET /api/health-score/" + OWN)), s);
    await page.click('#score-main a[href="#score-lookup-address"]');
    ok("own page: \"Check another address\" leads to the field", await page.waitForFunction(() => document.activeElement.id === "score-lookup-address", null, { timeout: 3000 }).then(() => true, () => false) && (await look(page)).own);
    const below = (sel) => page.evaluate((q) => Math.round(document.querySelector(q).getBoundingClientRect().top - document.querySelector(".defi-topbar").getBoundingClientRect().bottom), sel);
    ok("own page: and the field's label is not under the bar", await below("label[for=score-lookup-address]") >= 0, await below("label[for=score-lookup-address]"));
    const n = about().length;
    await page.keyboard.insertText(OTHER); await page.keyboard.press("Enter");
    await shows(page, "#score-public-body", /694/); s = await look(page);
    ok("signed in, another address: the public view with a way back", s.view && !s.own && s.back && !s.signIn && s.h1 === "Public score for 0x1111…1111", s);
    const gap = await below("#score-public");
    ok("signed in, another address: the result starts just below the bar", gap >= 0 && gap <= 40, gap);
    ok("signed in, another address: only its public score is read", about().slice(n).join() === ASKED(OTHER), about().slice(n));
    ok("signed in, another address: the dashboard keeps the reader's own wallet", s.wallet === OWN && !/0x11/.test(s.stored), [s.wallet, s.stored]);
    await page.click("#defi-scan-btn"); await page.waitForTimeout(300);
    ok("Scan reads the address on the page again, not the reader's own", about().slice(n).join() === [ASKED(OTHER), ASKED(OTHER)].join(), about().slice(n));
    await page.fill("#score-lookup-address", OWN); await page.keyboard.press("Enter"); await shows(page, "#score-main", /694/); s = await look(page);
    ok("entering the reader's own address opens their own page", s.own && !s.view && s.h1 === "My Score" && /its own page/.test(s.message) && s.field === "", s);
    await page.goBack(); await shows(page, "#score-public-body", /694/);
    await page.click("#score-public-back a"); await page.waitForURL(base + PAGE); await shows(page, "#score-main", /694/); s = await look(page);
    ok("Back to my score", s.own && !s.view && s.path === PAGE, s);
    ok("signed in: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  {
    const { ctx, page } = await open(at(OTHER), { signedIn: true });
    await shows(page, "#score-public-body", /694/);
    const s = await look(page);
    ok("signed in, opened from a link: the public view, own wallet kept", s.view && s.back && !s.own && s.wallet === OWN, s);
    await page.evaluate(() => window.DefiAuth.signOut());
    ok("signing out there keeps the view and offers signing in", await page.waitForSelector("#score-public-signin a", { state: "visible", timeout: 5000 }).then(() => true, () => false) && await look(page).then((x) => x.view && !x.back && x.wallet === null));
    await ctx.close();
  }

  // ---- the ways in ---------------------------------------------------------------------------
  for (const width of [320, 390, 1440]) {
    const { ctx, page } = await open("/", { width, height: 844 });
    const f = await page.evaluate(() => { const form = document.querySelector("main form.ds-check"), i = form.querySelector("input"), b = form.querySelector("button"); const h = (e) => Math.round(e.getBoundingClientRect().height);
      return { method: form.method, action: form.getAttribute("action"), name: i.name, label: form.querySelector("label[for='" + i.id + "']").textContent, button: b.textContent, hint: document.getElementById(i.getAttribute("aria-describedby")).textContent, heights: [h(i), h(b)],
        after: !!(document.querySelector('.ds-hero__cta a[href="/dashboard/"]').compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING), scripts: [...document.scripts].filter((s) => /score-lookup/.test(s.src)).length }; });
    ok(`home, ${width}px: a plain form that needs no script`, f.method === "get" && f.action === PAGE && f.name === "wallet" && f.label === "Check any wallet address" && f.button === "Check score" && /0x addresses only: ENS names are not supported/.test(f.hint) && f.after && f.scripts === 0, f);
    ok(`home, ${width}px: 44px controls, no sideways scrolling`, Math.min(...f.heights) >= 44 && (await H.horizontalOverflow(page)) <= 0, [f.heights, await H.horizontalOverflow(page)]);
    if (width === 390) {
      ok("home: the field is large enough that an iPhone does not zoom into it", await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".ds-check input")).fontSize)) >= 16);
      await page.focus(".ds-check input"); await page.keyboard.insertText(OTHER + " "); await page.keyboard.press("Enter"); await page.waitForURL(/dashboard\/score/);
      ok("home: Enter opens the public score", await shows(page, "#score-public-body", /694/), page.url());
    }
    await ctx.close();
  }
  for (const width of [320, 390]) {
    const { ctx, page } = await open(at(OTHER), { width, height: 844 });
    await shows(page, "#score-public-body", /694/);
    const over = await H.horizontalOverflow(page);
    const low = await page.evaluate(() => [...document.querySelectorAll("#score-lookup input, #score-lookup button, #score-public .defi-btn")].filter((e) => e.getClientRects().length && e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim() || e.id));
    ok(`public view, ${width}px: no sideways scrolling, 44px controls`, over <= 0 && low.length === 0, [over, low]);
    await ctx.close();
  }
  for (const found of [false, true]) {
    const { ctx, page } = await open("/dashboard/", { init: found ? () => { window.ethereum = { isMetaMask: true, request: async () => [], on() {}, removeListener() {} }; } : null });
    await page.waitForFunction(() => window.DefiWallet, null, { timeout: 5000 });
    await page.evaluate(() => { window.DefiWallet.connect(); });
    await page.waitForSelector(".defi-wm__btn");
    const link = page.locator(".defi-wm__body a", { hasText: "No wallet? Check any address" });
    if (found) ok("wallet dialog: with a wallet the list is unchanged", (await link.count()) === 0);
    else {
      ok("wallet dialog: without one, a link to the address field", (await link.count()) === 1 && (await link.getAttribute("href")) === PAGE + "?wallet=" && (await link.boundingBox()).height >= 24);
      ok("wallet dialog: the terms it asks to agree to are linked", (await page.locator('.defi-wm__footer a[href="/terms/"]').innerText()) === "project terms");
      await link.focus(); await page.keyboard.press("Enter"); await page.waitForURL(/dashboard\/score/);
      ok("wallet dialog: the link opens the field", await page.waitForFunction(() => document.activeElement.id === "score-lookup-address", null, { timeout: 5000 }).then(() => true, () => false) && (await look(page)).message === "");
    }
    await ctx.close();
  }

  // ---- the reader's own page: another wallet, chosen in the menu --------------------------------
  {
    const day = (n) => new Date(Date.UTC(2026, 11, n)).toISOString();
    const about2 = { [OWN]: { name: "first", score: 694, low: 641 }, [THIRD]: { name: "second", score: 611, low: 598 } };
    const more = (p) => { const w = (p.match(/0x[0-9a-f]{40}/) || [])[0], x = about2[w]; if (!x) return null;
      if (/\/history/.test(p)) return { history: [{ score: x.low, computed_at: day(1), model: "2026.11" }, { score: x.score, computed_at: day(9), model: "2026.11" }] };
      return /score-explanation/.test(p) ? { explanation: `Written about the ${x.name} wallet.`, based_on: { score: x.score } } : null; };
    const answer = (w) => [200, scored(w, { score: about2[w].score, scan_scope: { persisted: true } })];
    const choose = (page, w) => page.evaluate((x) => window.DefiState.setWallet(x), w);
    const main = (page) => text(page, "#score-main");
    const both = [...WALLETS, { ...WALLETS[0], wallet_address: THIRD, is_primary: 0 }];
    const { ctx, page, state, errors } = await open(PAGE, { signedIn: true, answer, other: more, wallets: both, init: () => {
      const real = window.fetch; window.asked = [];
      window.fetch = (u, o) => { if (/wallet-score/.test(u)) window.asked.push((o && o.cache) || "default"); return real(u, o); };
    } });
    await shows(page, "#score-main", /Written about the first wallet/); await shows(page, "#score-main", /lowest 641/);
    let now = await main(page);
    ok("own page: score, history and summary of the wallet", /694/.test(now) && /lowest 641/.test(now) && /Written about the first wallet/.test(now), now);

    let go; const wait = new Promise((r) => { go = r; });
    state.answer = async (w) => { await wait; return answer(w); };
    await choose(page, THIRD); await shows(page, "#score-notice", /Computing/);
    now = await main(page);
    const share = page.locator("#score-share-btn");
    ok("another wallet: nothing of the first one stays while its score is read", !/694|641|first wallet/.test(now) && (await page.locator("#score-main .defi-factor, #score-main svg").count()) === 0, now);
    ok("another wallet: and there is nothing to share yet", await share.isDisabled());
    go(); await shows(page, "#score-main", /Written about the second wallet/);
    ok("another wallet: then its own", /611/.test(await main(page)) && !/694|first wallet/.test(await main(page)), await main(page));

    // Back to the first, whose history and summary now take longer than the reader does.
    let late; const slow = new Promise((r) => { late = r; });
    state.answer = answer; state.other = async (p) => { if (p.includes(OWN)) await slow; return more(p); };
    await choose(page, OWN); await shows(page, "#score-main", /694/);
    await choose(page, THIRD); await shows(page, "#score-main", /Written about the second wallet/); await shows(page, "#score-main", /lowest 598/);
    late(); await page.waitForTimeout(300); now = await main(page);
    ok("another wallet: late history and a late summary of the first one are dropped", /611/.test(now) && /lowest 598/.test(now) && /second wallet/.test(now) && !/641|first wallet/.test(now), now);

    // The same with the score itself.
    let last; const slower = new Promise((r) => { last = r; });
    state.other = more; state.answer = async (w) => { if (w === OWN) await slower; return answer(w); };
    await choose(page, OWN); await shows(page, "#score-notice", /Computing/);
    await choose(page, THIRD); await shows(page, "#score-main", /611/);
    last(); await page.waitForTimeout(300); now = await main(page);
    ok("another wallet: and so is a late score", /611/.test(now) && !/694/.test(now), now);

    // Sharing a score that was saved.
    const [tab] = await Promise.all([ctx.waitForEvent("page"), share.click()]);
    ok("Share score card opens the card's page and asks it to stay", tab.url() === base + "/share/" + THIRD + "?stay=1", tab.url());
    await tab.close();
    ok("and says that the link has the whole address", /shortened address and no balances\. The link to it contains the full address\./.test(await text(page, "#score-share-note")), await text(page, "#score-share-note"));

    // A new scan that got less, while the summary is still about the score before.
    const asked = await page.evaluate(() => window.asked.splice(0));
    state.answer = (w) => [200, scored(w, { score: 578, scan_scope: { persisted: false }, inputs_failed: [{ input: "pricing", chain: null, source: "native_prices" }] })];
    await page.click("#defi-scan-btn"); await shows(page, "#score-main", /578/); await page.waitForTimeout(200); now = await main(page);
    ok("a summary of an earlier score is not shown under this one", !/Written about/.test(now), now);
    ok("Scan is a new request, not the copy the browser keeps", asked.every((c) => c === "default") && (await page.evaluate(() => window.asked)).join() === "reload", [asked, await page.evaluate(() => window.asked)]);
    ok("a score that was not saved has no card to share, and says why", await share.isDisabled() && /Share unavailable Some sources did not answer, so this score was not saved and has no card\. Scan again later\./.test(now), now);
    ok("another wallet: no page errors", errors.length === 0, errors);
    await ctx.close();
  }

  // ---- the reader's own page: nothing there, or not read ---------------------------------------
  {
    const { ctx, page, errors, state } = await open(PAGE, { signedIn: true });
    await shows(page, "#score-main", /694/);
    const row = (name) => page.locator("#score-main .defi-factor", { hasText: name });
    const words = async (name) => (await row(name).innerText()).replace(/\s+/g, " ");
    const liquidity = await words("Liquidity provision"), governance = await words("Governance"), legend = await text(page, "#score-coverage");
    ok("own page: a pillar without activity says so, with what would move it", /No activity found, so this is held at a neutral 50\./.test(liquidity) && /What moves it Without a live Uniswap V3 position this pillar stays at 50/i.test(liquidity) && !/could not be read|estimated/i.test(liquidity), liquidity);
    ok("own page: a pillar that was not read says that, and does not blame the wallet", /Could not be read, so this is estimated at a neutral 50\./.test(governance) && /Nothing on your side/.test(governance) && !/no activity/i.test(governance), governance);
    ok("own page: the legend keeps the two apart", /no activity found in liquidity provision/.test(legend) && /governance could not be read and is estimated/.test(legend), legend);
    for (const [name, key, said, not] of [["Liquidity provision", "Enter", /No activity found/, /could not be read/i], ["Governance", " ", /Could not be read/i, /no activity found/i]]) {
      await row(name).focus(); await page.keyboard.press(key);
      const dialog = page.locator(".defi-breakdown-modal.is-open, .defi-breakdown-modal[open], .defi-breakdown-modal:visible").first();
      const t = await dialog.innerText({ timeout: 3000 }).then((x) => x.replace(/\s+/g, " "), () => "");
      ok(`own page: the ${name.toLowerCase()} breakdown, opened with ${key === " " ? "Space" : key}, says the same as its row`, said.test(t) && !not.test(t), t.slice(0, 400));
      const behind = () => page.evaluate(() => [...document.body.children].filter((n) => n.id !== "defi-breakdown-modal" && !n.inert).length);
      ok(`own page: with the ${name.toLowerCase()} breakdown open the page behind is out of reach`, await behind() === 0, await behind());
      await page.keyboard.press("Escape"); await page.waitForTimeout(150);
      ok("own page: closing gives the page and the focus back", await page.evaluate((n) => !document.querySelector("[inert]") && (document.activeElement.dataset.factorName || "").startsWith(n), name));
    }

    // Beside the number, once: what the score was made without.
    const line = page.locator("#score-incomplete"), again = line.getByRole("button", { name: "Try again" });
    ok("own page: an incomplete score says what is missing beside the number", /Incomplete\. Snapshot votes could not be read in full, so the real score can differ\. Try again/.test((await line.innerText()).replace(/\s+/g, " ")) &&
      !/Could not be read:/.test(await text(page, "#score-main")), await line.innerText());
    state.answer = (w) => [200, scored(w, { inputs_failed: [], status: "observed", pillars: { ...PILLARS, governance: { weight: 0.1, real: true, value: 55, rationale: "3 Snapshot votes across 2 DAOs." } } })];
    await again.focus(); await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.getElementById("score-incomplete").textContent);
    ok("own page: trying again reads the score anew, and the focus goes to the headline", await page.evaluate(() => document.activeElement.id === "score-headline"));

    // Without a score no pillar shows a value.
    state.answer = (w) => [200, unscored(w, "no_onchain_history")];
    await page.click("#defi-scan-btn"); await shows(page, "#score-headline", /No score yet/);
    const rows = await text(page, "#score-factors");
    ok("own page, not scored: no pillar has a number", (rows.match(/Not scored/g) || []).length === 5 && !/\/ 100|neutral 50/.test(rows), rows);
    await row("Account age").click();
    const card = await page.locator(".defi-breakdown-modal.is-open").innerText();
    ok("own page, not scored: the breakdown shows none either", /Not scored/i.test(card) && !/\d \/ 100|neutral 50|Score as of/.test(card), card);
    await page.keyboard.press("Escape");
    // The breakdown says about each part what its row says: read and empty, or not read.
    const dialogOf = async (reason, name) => {
      state.answer = (w) => [200, unscored(w, reason)];
      await page.click("#defi-scan-btn"); await page.waitForTimeout(400);
      await row(name).click();
      const t = await page.locator(".defi-breakdown-modal.is-open").innerText();
      await page.keyboard.press("Escape");
      return t;
    };
    const nothing = await dialogOf("no_onchain_history", "Loan reliability"), failed = await dialogOf("data_unavailable", "Loan reliability");
    ok("own page, not scored: the breakdown of an empty part says that nothing was found", /No activity found\./.test(nothing) && /Read on 2026-12-20/.test(nothing) && !/Could not be read/.test(nothing), nothing);
    ok("own page, not scored: the breakdown of an unread part says so, and gives no day of reading", /Could not be read\./.test(failed) && !/Read on|No activity found/.test(failed) && /model 2026\.11/.test(failed), failed);
    // Three chains or more: one "and".
    state.answer = (w) => [200, scored(w, { inputs_failed: ["base", "polygon", "ethereum"].map((chain) => ({ input: "defi", chain, source: "aave-v3:read" })), pillars: { ...PILLARS, governance: { weight: 0.1, real: true, value: 55, rationale: "3 Snapshot votes across 2 DAOs." } } })];
    await page.click("#defi-scan-btn"); await shows(page, "#score-incomplete", /Polygon/);
    const missing = await text(page, "#score-incomplete");
    ok("own page: three chains that did not answer are one list", /Aave V3 loans on Base, Polygon and Ethereum could not be read/.test(missing), missing);
    // The page's own code fails.
    await page.evaluate(() => { window.DefiAPI.getScore = () => { throw new Error("broken"); }; });
    await page.click("#defi-scan-btn"); await shows(page, "#score-notice", /could not be shown/);
    const [note, button] = [await text(page, "#score-notice"), await text(page, "#defi-scan-btn")];
    ok("own page: a score that could not be shown names the button that is there", note === `Your score could not be shown. Press ${button} to try again.`, [note, button]);
    ok("own page: no page errors", errors.length === 0, errors);
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
