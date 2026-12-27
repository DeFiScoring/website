#!/usr/bin/env node
// The Risk Profiler and the two AI advisors as a visitor meets them, in a real
// Chromium at 1280, 390 and 320 px: which state is shown and in which words,
// where keyboard focus goes, what is announced, and what is sent.
//
//   node test/advisors-a11y.cjs     (after npm run build)
//
// Emulated Chromium with /api/* and the AI answers stubbed. Not a device or
// screen-reader run.
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const WALLET = "0x" + "a1".repeat(20);
const SIZES = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }, { name: "320px", width: 320, height: 640 }];
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const words = (s) => String(s || "").replace(/\s+/g, " ").trim();
const focused = (page) => page.evaluate(() => { const a = document.activeElement; return a ? a.id || a.tagName : null; });
// The page's one live region is written a frame after the content.
const heard = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector("[data-defi-live]") || {}).textContent || ""), re.source, { timeout: 3000 }).then(() => true, () => false);

// me: null signs the visitor out; `account` is awaited before the account
// answers. api(path, request) answers what is left: [status, body], "drop" for
// a request that never gets an answer, or nothing.
async function open(browser, base, vp, route, { me = {}, account, api = () => null, ai, wallet } = {}) {
  const sent = [];
  const user = me && { id: "m", primary_wallet: WALLET, email: "member@example.test", is_admin: false, ...me };
  const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: async (u, r) => {
    const body = r.request().postDataJSON();
    if (u.pathname === "/api/auth/me") await account;
    if (u.pathname === "/api/auth/me") return user ? json(r, 200, { success: true, user, subscription: { tier: "pro", status: "active" } }) : json(r, 401, { success: false, error: "unauthenticated" });
    if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: user && user.primary_wallet ? [{ wallet_address: WALLET, is_primary: 1 }] : [] });
    if (r.request().method() === "POST" && u.pathname.startsWith("/api/chatbot/")) sent.push({ path: u.pathname, body });
    const a = await api(u.pathname, body, sent, u);
    if (a === "drop") return r.abort();
    return a ? json(r, a[0], a[1]) : json(r, 404, { success: false, error: "stubbed" });
  } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
  if (wallet) await ctx.addInitScript((w) => { try { localStorage.setItem("defi.wallet", w); } catch (_) {} }, wallet);
  // The profiler asks for its summary on the site root.
  await page.route(base + "/", async (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    sent.push({ path: "/", body: r.request().postDataJSON() });
    const said = typeof ai === "function" ? await ai() : ai;
    return said ? json(r, 200, said) : json(r, 502, { success: false, error: "AI call failed" });
  });
  await page.goto(base + route);
  return { ctx, page, errors, sent };
}

/* ---------- Risk Profiler ---------- */

// An answer of /api/portfolio. holdings: [chain, contract, symbol, value], with
// value null for a token without a price.
const CHAIN = { ethereum: "Ethereum", arbitrum: "Arbitrum One", polygon: "Polygon" };
function portfolio(holdings, { failed } = {}) {
  const positions = holdings.map(([chainId, contract, symbol, value]) => ({ name: contract === "native" ? "Native " + symbol : symbol, symbol, chain: CHAIN[chainId], chainId, contract,
    amount: 1, price_usd: value, value_usd: value, price_status: value == null ? "unpriced" : "priced" }));
  const unpricedCount = positions.filter((p) => p.value_usd == null).length;
  return { success: true, wallet: WALLET, fiat: "USD", requested_fiat: "USD", positions, unpricedCount, pricingStatus: unpricedCount ? "partial" : "complete",
    chains: Object.values(CHAIN).map((chainName) => ({ chainName, errors: chainName === failed ? [{ source: "erc20", message: "rate limited" }] : null })) };
}
const UNKNOWN = (n) => "0x" + String(n).repeat(40);
// Two contracts from worker/lib/defi-protocols.js.
const CUSDC = "0xc3d688b66703497daa19211eedff47f25384cdc3"; // identity-hygiene: public-contract
const WSTETH = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0"; // identity-hygiene: public-contract
const HELD_AS_TOKENS = [["ethereum", "native", "ETH", 14280], ["ethereum", UNKNOWN(1), "Aave", 12500], ["arbitrum", "native", "ETH", 2720], ["ethereum", WSTETH, "wstETH", 8421]];
const LENDING = [["ethereum", CUSDC, "cUSDCv3", 9000], ["ethereum", "native", "ETH", 1000]];
const profilerApi = (answer) => (path) => (path === "/api/portfolio" ? (typeof answer === "function" ? answer() : [200, answer]) : null);

const look = (page) => page.evaluate(() => {
  const shown = (id) => { const el = document.getElementById(id); return !!el && el.getClientRects().length > 0; };
  const text = (id) => (shown(id) ? document.getElementById(id).innerText.replace(/\s+/g, " ").trim() : null);
  const tiles = [...document.querySelectorAll("#risk-heatmap .defi-heat-cell")];
  return {
    gate: text("defi-risk-empty"), state: text("risk-state"), score: text("risk-score"), breaches: text("risk-breaches-note"), longtail: text("risk-longtail"),
    shares: text("risk-shares"), summary: text("risk-summary-card"), source: text("risk-source"), holdings: text("risk-heatmap-title"),
    bars: shown("risk-bars-card"), refresh: shown("risk-run-btn"),
    tiles: tiles.map((t) => t.innerText.replace(/\s+/g, " ").trim()),
    cards: [...document.querySelectorAll("#risk-profile-picker > *")].map((c) => ({ tag: c.tagName, role: c.getAttribute("role"), pressed: c.getAttribute("aria-pressed"), text: c.innerText.replace(/\s+/g, " ").trim(),
      radius: parseFloat(getComputedStyle(c).borderTopLeftRadius), align: getComputedStyle(c).textAlign })),
  };
});
const settled = (page) => page.waitForFunction(() => /score|\/100/.test((document.getElementById("risk-source") || {}).textContent || ""), null, { timeout: 8000 }).catch(() => {});

async function profiler(browser, base, vp) {
  const at = `${vp.name} profiler`, route = "/dashboard/risk-profiler/";
  { // signed out
    const { ctx, page, errors, sent } = await open(browser, base, vp, route + "?from=test", { me: null });
    await page.locator("#risk-gate-action a").waitFor({ timeout: 8000 });
    const v = await look(page);
    const link = page.locator("#risk-gate-action a");
    ok(`${at}, signed out: one Sign in button that comes back to this page`, words(await link.innerText()) === "Sign in" && (await link.getAttribute("href")) === "/account/?next=" + encodeURIComponent(route + "?from=test"), v.gate);
    ok(`${at}, signed out: that is where the top bar's button goes`, await (async () => { const want = base + (await link.getAttribute("href")); await page.locator("#defi-connect-btn").click(); await page.waitForURL(/\/account\//, { timeout: 5000 }); return page.url() === want; })());
    ok(`${at}, signed out: the four profiles are text to read, not buttons`, v.cards.length === 4 && v.cards.every((c) => c.tag === "DIV" && c.role === "listitem" && c.pressed === null) && !v.refresh, v.cards);
    ok(`${at}, signed out: limits are spelled out`, /Max loan-to-value 40%, min health factor 2\.5/.test(v.cards[0].text) && !v.cards.some((c) => /LTV|\bHF\b/.test(c.text)), v.cards[0]);
    ok(`${at}, signed out: no request to the AI service, no page errors`, !sent.length && !errors.length, [sent, errors]);
    await ctx.close();
  }
  { // signed in, held as tokens
    const { ctx, page, errors, sent } = await open(browser, base, vp, route, { api: profilerApi(portfolio(HELD_AS_TOKENS)) });
    await settled(page);
    const v = await look(page);
    ok(`${at}, held as tokens: no score, no breaches, no summary, and no request to the AI service`, v.score === null && v.breaches === null && v.summary === null && v.longtail === null && !v.bars && !sent.length, [v, sent]);
    ok(`${at}, held as tokens: one sentence says why`, /^\S+ Rating withheld · Alignment with Balanced This page recognises only deposits in Compound's USDC markets so far\. It cannot classify all of this wallet's priced value, so there is nothing to compare with a target\.$/.test(v.state), v.state);
    ok(`${at}, held as tokens: what it holds is still shown, by its own name and in plain groups`, /largest holding native eth 44\.8% of priced value, on Ethereum and Arbitrum One/i.test(v.shares) && /native coins 44\.8%/i.test(v.shares) && /other tokens 33%/i.test(v.shares) && /liquid staking tokens 22\.2%/i.test(v.shares), v.shares);
    ok(`${at}, held as tokens: every tile says "not scored" and the title does not promise risk`, v.tiles.length === 4 && v.tiles.every((t) => / not scored$/.test(t)) && /^holdings by value$/i.test(v.holdings), [v.holdings, v.tiles]);
    ok(`${at}: a selected card says so in words and to a screen reader`, v.cards.map((c) => c.pressed).join() === "false,true,false,false" && v.cards.filter((c) => /Selected/.test(c.text)).length === 1 && /^Balanced Selected/.test(v.cards[1].text), v.cards);
    await page.locator('[data-profile="balanced"]').waitFor();
    const said = await page.locator("#risk-profile-picker").ariaSnapshot();
    ok(`${at}: a card is read as what it shows, once`, /button "Balanced [^"]*Max loan-to-value[^"]*"/.test(said) && !(await page.locator("#risk-profile-picker [aria-describedby]").count()), said);
    ok(`${at}: cards are cards: left aligned, not pills`, v.cards.every((c) => c.align === "left" && c.radius <= 16), v.cards.map((c) => [c.align, c.radius]));
    ok(`${at}: the result is announced`, await heard(page, /no score\. This page recognises only deposits/));
    ok(`${at}, held as tokens: no sideways scrolling`, (await H.horizontalOverflow(page)) <= 0);
    // Keyboard: choose another profile.
    await page.locator('[data-profile="balanced"]').focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const after = await look(page);
    ok(`${at}: Enter on a card selects it and focus stays there`, after.cards[2].pressed === "true" && after.cards[1].pressed === "false" && await page.evaluate(() => document.activeElement.dataset.profile === "aggressive"), after.cards);
    const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement); return c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 2; });
    ok(`${at}: the focused card is outlined`, ring);
    ok(`${at}: choosing a profile compares again without reading the wallet again`, /Alignment with Aggressive/.test(after.state), after.state);
    ok(`${at}, held as tokens: no page errors`, !errors.length, errors);
    await ctx.close();
  }
  { // one token without a price
    const { ctx, page, sent } = await open(browser, base, vp, route, { api: profilerApi(portfolio([...LENDING, ["ethereum", UNKNOWN(2), "MYSTERY", null]])) });
    await settled(page);
    const v = await look(page);
    ok(`${at}, one unpriced token: it is named, the rest is described, and nothing is scored`, /1 token has no price: MYSTERY \(Ethereum\)\. Without it your full allocation is not known/.test(v.state) && /blue-chip lending 90%/i.test(v.shares) && v.score === null && !sent.length && v.tiles.some((t) => /MYSTERY Ethereum · unpriced not scored/.test(t)), [v.state, v.shares, v.tiles]);
    await ctx.close();
  }
  { // the service does not answer, then does
    let up = false;
    const { ctx, page } = await open(browser, base, vp, route, { api: profilerApi(() => (up ? [200, portfolio(LENDING)] : [503, { success: false, error: "portfolio_unavailable" }])) });
    await settled(page);
    const v = await look(page);
    ok(`${at}, service down: one block names the cause and does not call the wallet empty`, /Unavailable · Your holdings The portfolio service did not answer, so your holdings could not be read\. This does not mean the wallet is empty\. Try again$/.test(v.state) && v.shares === null && !v.tiles.length && !/portfolio_unavailable|503/.test(v.state), v);
    up = true;
    await page.locator("#risk-state button").focus();
    await page.keyboard.press("Enter");
    await page.locator("#risk-score").waitFor({ timeout: 8000 });
    ok(`${at}, service down: Try again shows the result and moves focus to it`, (await look(page)).score === "40/100" && (await focused(page)) === "defi-risk-grid", [(await look(page)).score, await focused(page)]);
    await ctx.close();
  }
  { // scored, AI service failing, then answering
    const { ctx, page, sent, errors } = await open(browser, base, vp, route, { api: profilerApi(portfolio(LENDING)) });
    await page.waitForFunction(() => /rule-based/i.test(document.getElementById("risk-summary-title").textContent), null, { timeout: 8000 });
    const v = await look(page);
    ok(`${at}, scored: the breach is named, and value without a class is not long tail`, v.score === "40/100" && v.breaches === "Compound concentration 90.0% exceeds target max 35%." && v.longtail === "0.0%" && /^10% of the value has no known class/.test(await page.locator("#risk-unclassified-note").innerText()), v);
    ok(`${at}, scored: the request carries the alignment score under its own name`, sent.length === 1 && sent[0].body.alignmentScore === 40 && !("deFiScore" in sent[0].body), sent);
    ok(`${at}, scored without the AI service: the card says the text is rule-based`, /^summary & recommendations \(rule-based\) The AI summary is not available right now, so this text follows fixed rules\. It is not financial advice\./i.test(v.summary), v.summary);
    ok(`${at}, scored: no sideways scrolling, no page errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, errors);
    await ctx.close();
    const ai = await open(browser, base, vp, route, { api: profilerApi(portfolio(LENDING)), ai: { success: true, profile: { riskProfile: "Moderate", summary: "Mostly <b>lending</b>.", recommendations: [{ project: "P", reason: "R", riskLevel: "Low" }] } } });
    await ai.page.waitForFunction(() => /^AI summary/.test(document.getElementById("risk-summary-title").textContent), null, { timeout: 8000 });
    const card = (await look(ai.page)).summary;
    ok(`${at}, scored with the AI service: the card names the author, says it can be wrong, and prints its text as text`, /Written by an AI model.*It can be wrong and is not financial advice\. Mostly <b>lending<\/b>\. P \(Low risk\): R/.test(card), card);
    await ai.ctx.close();
  }
  { // the session ends while the page is open
    let status = 200;
    const { ctx, page } = await open(browser, base, vp, route, { api: profilerApi(() => [status, status === 200 ? portfolio(LENDING) : { success: false, error: "unauthenticated" }]) });
    await settled(page);
    status = 401;
    await page.locator("#risk-run-btn").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /Session ended/.test(document.getElementById("risk-state").textContent), null, { timeout: 8000 });
    const v = await look(page);
    ok(`${at}, session ended: no figures and no controls stay, and focus is on the block that says so`, v.score === null && v.shares === null && !v.refresh && v.cards.every((c) => c.tag === "DIV") && (await focused(page)) === "risk-state" && /Sign in again to see your allocation/.test(v.state), [v, await focused(page)]);
    await ctx.close();
  }
}

async function late(browser, base, vp) {
  const at = `${vp.name} profiler`, route = "/dashboard/risk-profiler/";
  { // signed out, with a wallet remembered in the browser
    let asked = 0, free;
    const account = new Promise((r) => { free = r; });
    const { ctx, page, errors } = await open(browser, base, vp, route + "?remembered", { me: null, account, wallet: WALLET, api: (path) => { if (path === "/api/portfolio") asked++; return null; } });
    await until(page, () => /Reading balances/.test(document.getElementById("risk-state").textContent));
    const early = asked;
    free();
    await until(page, () => /^Sign in to/.test(document.getElementById("risk-gate-text").textContent));
    ok(`${at}, signed out with a remembered wallet: balances are not asked for, before or after the sign-in check, and the page offers to sign in`, early === 0 && asked === 0 && (await look(page)).gate === "Sign in to compare your wallet with one of these profiles. Sign in" && !errors.length, [early, asked, (await look(page)).gate]);
    await ctx.close();
  }
  { // a sign-in check that never answers
    const { ctx, page } = await open(browser, base, vp, route, { me: null, account: new Promise(() => {}) });
    const before = (await look(page)).gate;
    await page.waitForFunction(() => /could not be checked/.test(document.getElementById("risk-gate-text").textContent), null, { timeout: 14000 }).catch(() => {});
    ok(`${at}, the sign-in check never answers: says so after a while and offers to reload`, before === "Checking your sign-in…" && (await look(page)).gate === "Your sign-in could not be checked. Reload the page", [before, (await look(page)).gate]);
    await ctx.close();
  }
  { // answers that come late, about the wallet or the profile that was left
    const OTHER = "0x" + "b2".repeat(20), wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let slow = WALLET, slowSummary = false, asked, reading = new Promise((r) => { asked = r; });
    const { ctx, page } = await open(browser, base, vp, route, {
      api: async (path, body, all, u) => { if (path !== "/api/portfolio") return null; asked(); const w = u.searchParams.get("wallet").toLowerCase(); if (w === slow) await wait(700); return [200, portfolio([["ethereum", CUSDC, "cUSDCv3", 9000], ["ethereum", UNKNOWN(3), w === OTHER ? "SECOND" : "FIRST", 1000]])]; },
      ai: async () => { if (slowSummary) { slowSummary = false; await wait(700); } } });
    const change = (w) => page.evaluate((x) => window.DefiState.setWallet(x), w);
    const held = async () => (await look(page)).tiles.join(" ");
    await reading;
    await change(OTHER);
    await page.waitForTimeout(1000);
    ok(`${at}, wallet changed while the first was read: the late answer does not replace the second wallet`, /SECOND/.test(await held()) && !/FIRST/.test(await held()), await held());
    await change(WALLET);
    await page.waitForTimeout(100);
    ok(`${at}, wallet changed again: nothing of the one that was left stays while the next is read`, !/SECOND/.test(await held()) && (await look(page)).shares === null, await look(page));
    await until(page, () => /FIRST/.test(document.getElementById("risk-heatmap").innerText));
    slowSummary = true;
    await page.locator('[data-profile="conservative"]').click();
    await page.locator('[data-profile="aggressive"]').click();
    await page.waitForTimeout(1000);
    const text = (await look(page)).summary;
    ok(`${at}, another profile chosen while a summary was written: the text is about the one that is selected`, /Aggressive/.test(text) && !/Conservative/.test(text), text);
    await ctx.close();
  }
}
async function twice(browser, base, vp) {
  const at = `${vp.name} risk advisor`, route = "/dashboard/risk-chatbot/";
  { // the answer to Finish is lost, and somebody comes back when it is no longer kept
    const { ctx, page, sent } = await open(browser, base, vp, route, { api: chatApi([says("How long?"), "drop", "drop"]) });
    await page.locator("#chat-start").click();
    await write(page, "I want steady yield.");
    await answered(page, 4);
    await page.locator("#chat-finish").click();
    await filled(page, "chat-error");
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 5 * 60 * 1000; });
    await page.locator("#chat-retry").click();
    await page.waitForTimeout(300);
    ok(`${at}, a lost report is asked for again under the same id`, sent.length === 3 && sent[1].body.messageId === sent[2].body.messageId && sent[1].body.messageId !== sent[0].body.messageId, sent);
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 5 * 60 * 1000; });
    await page.locator("#chat-retry").click();
    await page.waitForTimeout(300);
    const v = await chatState(page);
    ok(`${at}, ten minutes after a lost report: nothing is written from an empty conversation, a new chat is offered`, sent.length === 3 && v.error === "The report did not arrive, and it is no longer kept. Start a new chat to get one." && v.retry === "Start a new chat", [v, sent.length]);
    await ctx.close();
  }
  { // pressed again while the answer is on its way
    const { ctx, page, sent } = await open(browser, base, vp, route, { api: (path) => new Promise((r) => setTimeout(() => r(path === "/api/chatbot/consent" ? SAVED : says("How long?")), 300)) });
    const twice = async (press) => { const n = sent.length; await press(); await press(); await page.waitForTimeout(500); return sent.length - n; };
    await page.locator("#chat-consent-checkbox").check();
    await page.locator("#chat-email").fill("other@example.test");
    const n = [await twice(() => page.locator("#chat-email").press("Enter")), await twice(() => write(page, "Two years.")), await twice(() => page.locator("#chat-finish").press("Enter"))];
    ok(`${at}, pressed twice: one request for the address, for an answer and for the report`, n.join() === "1,1,1", n);
    await ctx.close();
  }
}

/* ---------- The two AI advisors ---------- */

const REPORT = { riskProfile: "Moderate", pdfTitle: "Your report", summary: "You want steady <b>yield</b> and would hold after a loss.",
  recommendations: [{ project: "Aave <i>", reason: "Deep liquidity.", riskLevel: "Low" }, { project: "GMX", reason: "Only a small part.", riskLevel: "High" }, { project: "Lido", reason: "No level was given.", riskLevel: null }] };
const says = (reply, finalReport = null) => [200, { success: true, reply, finalReport }];
const fails = (status, error) => [status, { success: false, error }];
const SAVED = [200, { success: true, message: "Email address saved." }];
// answers: what the message endpoint gives back, one after another.
const chatApi = (answers, consent = SAVED) => { const left = answers.slice(); return (path) => (path === "/api/chatbot/consent" ? (typeof consent === "function" ? consent() : consent) : path === "/api/chatbot/message" ? left.shift() : null); };

// null for a text that is hidden or empty.
const chatState = (page) => page.evaluate(() => {
  const at = (id) => document.getElementById(id);
  const seen = (id) => at(id).getClientRects().length > 0;
  const text = (id) => (seen(id) && at(id).innerText.replace(/\s+/g, " ").trim()) || null;
  const input = at("chat-input");
  return { step: seen("chat-consent"), panel: seen("chat-panel"), report: text("chat-report"), title: text("chat-report-title"), focus: document.activeElement.id,
    email: seen("chat-email") ? at("chat-email").value : null, emailError: text("chat-email-error"), emailInvalid: at("chat-email").getAttribute("aria-invalid"),
    startError: text("chat-start-error"), start: text("chat-start"), without: text("chat-start-without"),
    field: input.value, disabled: input.disabled, invalid: input.getAttribute("aria-invalid"), describedby: (input.getAttribute("aria-describedby") || "").split(" "),
    error: text("chat-error"), retry: text("chat-retry"), status: text("chat-status"), pdfError: text("chat-report-error"), pdfStatus: text("chat-report-status"),
    messages: [...document.querySelectorAll("#chat-messages .chat-bubble")].map((b) => b.textContent) };
});
// Every control that can be pressed right now, with its size.
const smallTargets = (page, min) => page.evaluate((m) => [...document.querySelectorAll(".chat button, .chat input, .chat label.chat-check")]
  .filter((n) => n.getClientRects().length && !(n.type === "checkbox")).map((n) => [n.id || n.className, Math.round(n.getBoundingClientRect().height)]).filter(([, h]) => h < m), min);
// Waits give up quietly: the check that follows says what was there instead.
const until = (page, fn, arg = null) => page.waitForFunction(fn, arg, { timeout: 5000 }).then(() => true, () => false);
const appears = (page, id) => until(page, (i) => document.getElementById(i).getClientRects().length > 0, id);
const filled = (page, id) => until(page, (i) => document.getElementById(i).textContent !== "", id);
const answered = (page, n) => until(page, (k) => document.querySelectorAll("#chat-messages .chat-bubble").length === k && !document.getElementById("chat-send").hasAttribute("aria-disabled"), n);
const idle = (page) => until(page, () => !document.getElementById("chat-send").hasAttribute("aria-disabled"));
const write = async (page, text) => { await page.locator("#chat-input").fill(text); await page.keyboard.press("Enter"); };

async function advisor(browser, base, vp, kind) {
  const at = `${vp.name} ${kind} advisor`, route = `/dashboard/${kind === "rwa" ? "rwa" : "risk"}-chatbot/`;
  const narrow = async (page, state) => ok(`${at}, ${state}: no sideways scrolling`, (await H.horizontalOverflow(page)) <= 0);

  { // signed out: what is said and asked before the first message
    const { ctx, page, errors, sent } = await open(browser, base, vp, route, { me: null, api: chatApi([says("How long?")]) });
    await page.locator("#chat-start").waitFor();
    const facts = (await page.locator(".chat-facts li").allInnerTexts()).map(words);
    ok(`${at}, before the start: who reads the answers, how long they are kept, that they can be wrong and are not financial advice`,
      /^An AI model reads what you type\. Cloudflare runs it for us\.$/.test(facts[0]) && facts.some((f) => /deleted as soon as your report is ready, or one hour after your last message\. The last answer, which can be the report, is kept for ten minutes, so that it can be sent again if it did not reach you\. The report is not emailed/.test(f)) &&
      facts.some((f) => /can be wrong\. Nothing it writes is financial advice/.test(f)) && facts.some((f) => /Never type a seed phrase or a private key/.test(f)), facts);
    ok(`${at}, before the start: ${kind === "rwa" ? "names the other things the model gets, and what it does not get" : "nothing else is sent, so nothing else is named"}`,
      facts.some((f) => /if a wallet is linked to your account or connected in this browser, the names and issuers of the RWA tokens found in it\. It does not get your wallet address or any amounts/.test(f)) === (kind === "rwa") && facts.length === (kind === "rwa" ? 5 : 4), facts);
    if (kind === "rwa") {
      const banner = await page.waitForFunction(() => { const b = document.querySelector("[data-rwa-provenance]"); return /No dated record published/.test(b.innerText) && b.innerText.replace(/\s+/g, " "); }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => "");
      ok(`${at}: the banner prints no review date while no record behind the advisor has one`, /so the advisor is told that these pages have no score/.test(banner) && !/Last reviewed|dataset/.test(banner), banner || await page.locator("[data-rwa-provenance]").innerText());
    }
    const all = words(await page.locator("body").innerText()) + " " + words(await page.locator(".chat").evaluate((n) => n.textContent));
    ok(`${at}: no internal wording, and nothing that promises an email with the report`, !/module 10|flagship|gated|institutional|mailing list|\blead\b|unlock|we.ll (send|email)|emailed to you/i.test(all), all.match(/.{30}(module 10|flagship|gated|institutional|mailing list|\blead\b|unlock).{30}/i));
    let v = await chatState(page);
    ok(`${at}, before the start: no email is asked for, the box for updates is not ticked`, v.step && !v.panel && v.email === null && !(await page.locator("#chat-consent-checkbox").isChecked()) && /product updates \(optional\)/.test(words(await page.locator(".chat-check").innerText())), v);
    ok(`${at}, before the start: every control is at least 44 px high`, !(await smallTargets(page, 44)).length, await smallTargets(page, 44));

    // Keyboard only: tick, leave the address wrong, correct the choice.
    await page.locator("#chat-consent-checkbox").focus();
    await page.keyboard.press("Space");
    v = await chatState(page);
    ok(`${at}, box ticked, signed out: an empty email field appears and says what it is for`, v.email === "" && /^Used only for product updates\. The chat and the report do not need it\./.test(words(await page.locator("#chat-email-note").innerText())), v);
    const contact = new URL(await page.locator("#chat-email-note a").evaluate((a) => a.href));
    const target = await (await page.request.get(contact.href)).text();
    ok(`${at}, box ticked: "how to contact us" leads to a section that names an address`, contact.origin === base && contact.hash.length > 1 && new RegExp(`id="${contact.hash.slice(1)}"[^]{0,400}\\S@\\S`).test(target), contact.href);
    await page.keyboard.press("Tab");
    await page.keyboard.type("member@example");
    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, wrong address: Enter shows the reason under the field, marks it and keeps focus there`, v.step && !v.panel && v.focus === "chat-email" && v.email === "member@example" && v.emailInvalid === "true" && /^Enter an email address such as .*or untick the box above\. The chat does not need one\.$/.test(v.emailError) &&
      await page.evaluate(() => { const f = document.getElementById("chat-email"), e = document.getElementById("chat-email-error"); return e.getAttribute("role") === "alert" && f.getAttribute("aria-describedby").split(" ").includes(e.id) && e.getBoundingClientRect().top >= f.getBoundingClientRect().bottom && !e.closest("#chat-panel"); }), v);
    await narrow(page, "wrong address");
    await page.locator("#chat-consent-checkbox").focus();
    await page.keyboard.press("Space");
    v = await chatState(page);
    ok(`${at}, box unticked again: the field and its error are gone`, v.email === null && v.emailError === null && v.emailInvalid === null, v);
    await page.locator("#chat-start").focus();
    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, started without updates: no address and no consent is sent`, v.panel && !v.step && !sent.length, [v, sent]);
    ok(`${at}, started: focus is on the answer field, which carries the first question`, v.focus === "chat-input" && await page.evaluate((ids) => /^Advisor: First question: /.test(document.getElementById(ids[0]).textContent), v.describedby) && v.messages.length === 2, v);
    ok(`${at}, started: messages are a log, and the field and both buttons are at least 44 px high`, (await page.locator("#chat-messages").getAttribute("role")) === "log" && !(await smallTargets(page, 44)).length, await smallTargets(page, 44));

    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, empty answer: says so at the field, sends nothing`, v.error === "Type your answer first." && v.invalid === "true" && v.focus === "chat-input" && v.retry === null && !sent.length, v);
    await page.locator("#chat-finish").click();
    v = await chatState(page);
    ok(`${at}, finished before the first answer: says why there is no report yet`, /^Answer the first question before you finish\./.test(v.error) && v.focus === "chat-input" && !sent.length, v);
    ok(`${at}, signed out: no page errors`, !errors.length, errors);
    await ctx.close();
  }

  { // signed in, address not saved, then a conversation up to the report
    let store = fails(503, "D1 binding HEALTH_DB unavailable");
    const long = "w".repeat(180);
    const { ctx, page, errors, sent } = await open(browser, base, vp, route, { api: chatApi([says("How long have you used DeFi?"), says("And your time horizon?"), says("Before I write it: any chain you avoid?"), says(JSON.stringify(REPORT), REPORT)], () => store) });
    await until(page, () => window.DefiAuth && window.DefiAuth.snapshot().isSignedIn);
    await page.locator("#chat-consent-checkbox").check();
    let v = await chatState(page);
    ok(`${at}, box ticked, signed in: the account's address is filled in`, v.email === "member@example.test", v);
    await page.locator("#chat-email").fill("other@example.test");
    await page.keyboard.press("Enter");
    await filled(page, "chat-start-error");
    v = await chatState(page);
    ok(`${at}, address not saved: a sentence, the typed address and two ways on`, v.step && !v.panel && v.startError === "Your email address could not be saved. Try again, or start the chat without updates." && v.start === "Try again" && v.without === "Start without updates" && v.email === "other@example.test", v);
    await narrow(page, "address not saved");
    store = SAVED;
    await page.locator("#chat-start").click();
    await appears(page, "chat-panel");
    v = await chatState(page);
    ok(`${at}, address saved: the request says exactly what was ticked, and the page says that it was saved`, sent.length === 2 && sent.every((x) => x.path === "/api/chatbot/consent" && JSON.stringify(x.body) === JSON.stringify({ email: "other@example.test", marketing: true })) && v.status === "Your email address was saved.", [sent, v.status]);

    await write(page, "I want steady yield.");
    await answered(page, 4);
    await write(page, "Two years. " + long);
    await answered(page, 6);
    v = await chatState(page);
    ok(`${at}, conversation: each message says who wrote it, and focus stays in the empty field`, v.messages[2] === "You: I want steady yield." && v.messages[3] === "Advisor: How long have you used DeFi?" && v.focus === "chat-input" && v.field === "" && v.error === null, v);
    await narrow(page, "conversation with a very long word");
    const asked = sent.slice(2).map((x) => x.body);
    ok(`${at}, conversation: a message carries the session and the text, never the address`, asked.length === 2 && asked.every((b) => Object.keys(b).sort().join() === "message,messageId,sessionId") && asked[0].sessionId === asked[1].sessionId && !JSON.stringify(asked).includes("example.test"), asked);
    const first = asked[0].message;
    ok(`${at}, conversation: ${kind === "rwa" ? "the research results go along once, without the wallet's address, within the Worker's limit" : "the text goes out as it was typed"}`,
      kind === "rwa" ? /^PORTFOLIO CONTEXT[\s\S]*Wallet connected: yes[\s\S]*\n\nUSER: I want steady yield\.$/.test(first) && !first.toLowerCase().includes(WALLET) && first.length <= 1500 && asked[1].message === "Two years. " + long && /^rwa-[0-9a-f]{16}$/.test(asked[0].sessionId)
        : first === "I want steady yield." && /^[0-9a-f]{16}$/.test(asked[0].sessionId), asked);

    await page.locator("#chat-finish").focus();
    await page.keyboard.press("Enter");
    await answered(page, 7);
    v = await chatState(page);
    ok(`${at}, one more question instead of the report: shown, with what to do next`, v.report === null && v.messages[6] === "Advisor: Before I write it: any chain you avoid?" && /another question before the report\. Answer it, or press Finish & report again\.$/.test(v.status), v);
    await page.locator("#chat-input").fill("No new chains.");
    await page.locator("#chat-finish").click();
    await appears(page, "chat-report");
    v = await chatState(page);
    ok(`${at}, Finish & report: asks for the report without a message that says "finish"`, sent.slice(-2).map((x) => x.body.message).join("|") === "finish|No new chains.\n\nfinish" && !v.messages.some((m) => /finish$/i.test(m)) && v.messages[7] === "You: No new chains." && v.messages.length === 8, [sent.slice(-2), v.messages]);
    ok(`${at}, report: focus is on its heading, in view, and the field is switched off`, v.focus === "chat-report-title" && v.title === "Your risk profile: Moderate" && v.disabled && await page.evaluate(() => { const r = document.getElementById("chat-report-title").getBoundingClientRect(), top = document.elementFromPoint(r.left + 5, r.top + 5); return r.top >= 0 && r.bottom <= innerHeight && !!top && !!top.closest("#chat-report"); }), v);
    ok(`${at}, report: names its author, says it can be wrong and whose risk levels these are, and prints text as text`, /Written by a language model from your answers\. It can be wrong and is not financial advice\. The projects and their risk levels are the model's view, not DeFi Scoring ratings\./.test(v.report) && /steady <b>yield<\/b>/.test(v.report) && /Aave <i> ?Low risk/.test(v.report) && /GMX ?High risk/.test(v.report), v.report);
    ok(`${at}, report: both buttons are at least 44 px high`, !(await smallTargets(page, 44)).filter(([id]) => /^chat-report/.test(id)).length);
    await narrow(page, "report");

    // The PDF library cannot be reached at first; then a stand-in is there.
    await page.route("**/assets/vendor/jspdf**", (r) => r.abort());
    await page.locator("#chat-report-download").focus();
    await page.keyboard.press("Enter");
    await filled(page, "chat-report-error");
    v = await chatState(page);
    ok(`${at}, PDF library not reached: says so, and the report stays`, v.pdfError === "The PDF could not be made. Your report is still here. Press Download PDF to try again." && v.focus === "chat-report-download" && /Moderate/.test(v.title), v);
    const pdf = await page.evaluate(async () => {
      const out = [];
      class Pdf { internal = { pageSize: { getWidth: () => 595, getHeight: () => 842 }, getNumberOfPages: () => 1 }; lastAutoTable = { finalY: 200 };
        splitTextToSize(t) { return [String(t)]; } text(t) { out.push([].concat(t).join(" ")); } autoTable(o) { out.push(JSON.stringify(o.body)); } save(name) { out.push("saved " + name); } }
      for (const m of ["setFont", "setFontSize", "setTextColor", "setDrawColor", "setFillColor", "line", "rect", "roundedRect", "addPage", "setPage"]) Pdf.prototype[m] = () => {};
      Pdf.API = { autoTable: Pdf.prototype.autoTable };
      window.jspdf = { jsPDF: Pdf };
      document.getElementById("chat-report-download").click();
      await new Promise((r) => setTimeout(r, 50));
      return out.join("\n");
    });
    v = await chatState(page);
    ok(`${at}, PDF: holds the report, says a language model wrote it, and the page says it has started`, /steady <b>yield<\/b>/.test(pdf) && /Aave <i>/.test(pdf) && !/&lt;|&amp;/.test(pdf) && /written by a language model/i.test(pdf) && /saved .+\.pdf$/.test(pdf) && !/null|undefined/.test(pdf) && v.pdfStatus === "Your PDF download has started." && v.pdfError === null, [pdf.slice(0, 600), v.pdfStatus]);

    await page.locator("#chat-report-restart").focus();
    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, a new chat: back at the first step with focus on its title, nothing left over, the box unticked`, v.step && !v.panel && v.report === null && v.focus === "chat-consent-title" && !v.messages.length && !v.disabled && !(await page.locator("#chat-consent-checkbox").isChecked()), v);
    await page.locator("#chat-start").click();
    await write(page, "Again.");
    await page.waitForTimeout(150);
    ok(`${at}, a new chat: is a new conversation for the service too`, sent.at(-1).body.sessionId !== asked[0].sessionId && sent.filter((x) => x.path === "/api/chatbot/consent").length === 2, sent.at(-1));
    ok(`${at}, conversation: no page errors`, !errors.length, errors);
    await ctx.close();
  }
  if (kind !== "risk") return;

  { // the service fails in every way it can; the same script runs both advisors
    const { ctx, page, errors, sent } = await open(browser, base, vp, route, { api: chatApi([says("How long have you used DeFi?"), fails(502, "AI call failed"), fails(429, "Rate limit exceeded. Try again shortly."), "drop", [200, { success: true, reply: "" }], fails(403, "Request blocked."), says('{"riskProfile":"Wild","summary":'), says(JSON.stringify(REPORT), REPORT)]) });
    await page.locator("#chat-start").click();
    await write(page, "I want steady yield.");
    await answered(page, 4);
    await write(page, "Two years.");
    await idle(page);
    let v = await chatState(page);
    ok(`${at}, service fails: a sentence with Try again, and the answer is back in the field`, v.error === "The advisor did not answer. Try again in a moment. Your text is still in the field." && v.retry === "Try again" && v.field === "Two years." && v.messages.length === 4 && v.focus === "chat-input", v);
    ok(`${at}, service fails: the sentence is an alert and Try again is at least 44 px high`, (await page.locator("#chat-error").getAttribute("role")) === "alert" && !(await smallTargets(page, 44)).length, await smallTargets(page, 44));
    await narrow(page, "service fails");
    const again = async () => { await page.locator("#chat-retry").focus(); await page.keyboard.press("Enter"); await page.waitForTimeout(60); await idle(page); return chatState(page); };
    v = await again();
    ok(`${at}, too many messages: says so and how long to wait, and Try again sent the same answer`, v.error === "Too many messages were sent from your connection. Wait a minute, then try again. Your text is still in the field." && v.field === "Two years." && sent.at(-1).body.message === "Two years." && sent.length === 3 && v.focus === "chat-input", [v, sent.length]);
    v = await again();
    ok(`${at}, no connection: says that no answer arrived`, v.error === "No answer arrived. Check your connection, then try again. Your text is still in the field." && v.field === "Two years." && v.retry === "Try again", v);
    v = await again();
    ok(`${at}, an empty answer is a failure, not a message`, /^The advisor did not answer\./.test(v.error) && v.messages.length === 4, v);
    v = await again();
    ok(`${at}, answer refused: asks for a change and offers no pointless Try again`, v.error === "The advisor did not accept this answer. Change it, then send it again." && v.retry === null && v.invalid === "true" && v.field === "Two years.", v);
    const shown = words(await page.locator(".chat").innerText());
    ok(`${at}, failures: no code and no wording of the service is shown`, !/\b(4\d\d|5\d\d)\b|AI call failed|Rate limit|Request blocked|Error/i.test(shown), shown);
    await page.locator("#chat-input").fill("");
    await page.locator("#chat-finish").click();
    await filled(page, "chat-error");
    v = await chatState(page);
    ok(`${at}, a report that cannot be read: says so and never shows the raw data`, v.error === "The advisor wrote your report, but it could not be read." && v.retry === "Try again" && v.report === null && !v.messages.some((m) => /riskProfile/.test(m)), v);
    await page.locator("#chat-retry").click();
    await appears(page, "chat-report");
    ok(`${at}, a report that cannot be read: Try again asks for the report once more`, sent.at(-1).body.message === "finish" && (await chatState(page)).title === "Your risk profile: Moderate");
    ok(`${at}, failures: no page errors`, !errors.length, errors);
    await ctx.close();
  }

  { // an account that answers late, a service that never does, an idle hour
    let signIn;
    let store = "drop";
    const { ctx, page, errors, sent } = await open(browser, base, vp, route, { account: new Promise((r) => { signIn = r; }), api: chatApi([says("How long have you used DeFi?")], () => store) });
    await page.locator("#chat-consent-checkbox").check();
    const before = (await chatState(page)).email;
    signIn();
    const came = await until(page, () => document.getElementById("chat-email").value === "member@example.test");
    ok(`${at}, account answers after the box was ticked: the address is filled in then`, before === "" && came, before);
    await page.locator("#chat-start").click();
    await filled(page, "chat-start-error");
    let v = await chatState(page);
    ok(`${at}, no answer about the address: does not claim that it was not saved`, v.startError === "No answer arrived, so we do not know whether your email address was saved. Try again, or start the chat without updates.", v);
    await page.locator("#chat-start-without").focus();
    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, Start without updates: the chat starts, and the yes that may have been stored is taken back`, v.panel && v.focus === "chat-input" && sent.length === 2 && JSON.stringify(sent[1].body) === JSON.stringify({ email: "member@example.test", marketing: false }), [v, sent]);
    await write(page, "I want steady yield.");
    await answered(page, 4);
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 61 * 60 * 1000; });
    await write(page, "Two years.");
    v = await chatState(page);
    ok(`${at}, more than an hour later: says that the conversation was deleted, sends nothing, offers a new one`, /^This conversation was deleted because an hour passed without a message\./.test(v.error) && v.retry === "Start a new chat" && sent.length === 3 && v.messages.length === 4, [v, sent.length]);
    await page.locator("#chat-retry").focus();
    await page.keyboard.press("Enter");
    v = await chatState(page);
    ok(`${at}, more than an hour later: the button goes back to the first step`, v.step && !v.panel && v.focus === "chat-consent-title", v);
    ok(`${at}, late account: no page errors`, !errors.length, errors);
    await ctx.close();
  }
}

(async () => {
  for (const page of ["risk-profiler", "risk-chatbot", "rwa-chatbot"]) H.requireBuilt(`dashboard/${page}/index.html`);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    const jobs = SIZES.flatMap((vp) => [() => profiler(browser, base, vp), () => advisor(browser, base, vp, "risk"), () => advisor(browser, base, vp, "rwa"), () => late(browser, base, vp), () => twice(browser, base, vp)]);
    await Promise.all([0, 1].map(async () => { let job; while ((job = jobs.shift())) await job(); }));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
