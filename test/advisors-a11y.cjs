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
const within = (page, sel) => page.evaluate((s) => { const box = document.querySelector(s); return !!box && box.contains(document.activeElement); }, sel);

// me: null signs the visitor out. api(path, request) answers what is left:
// [status, body], "drop" for a request that never gets an answer, or nothing.
async function open(browser, base, vp, route, { me = {}, api = () => null, ai } = {}) {
  const sent = [];
  const user = me && { id: "m", primary_wallet: WALLET, email: "member@example.test", is_admin: false, ...me };
  const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: async (u, r) => {
    const body = r.request().postDataJSON();
    if (u.pathname === "/api/auth/me") return user ? json(r, 200, { success: true, user, subscription: { tier: "pro", status: "active" } }) : json(r, 401, { success: false, error: "unauthenticated" });
    if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets: user && user.primary_wallet ? [{ wallet_address: WALLET, is_primary: 1 }] : [] });
    if (r.request().method() === "POST" && u.pathname.startsWith("/api/chatbot/")) sent.push({ path: u.pathname, body });
    const a = await api(u.pathname, body, sent);
    if (a === "drop") return r.abort();
    return a ? json(r, a[0], a[1]) : json(r, 404, { success: false, error: "stubbed" });
  } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
  // The profiler asks for its summary on the site root.
  await page.route(base + "/", (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    sent.push({ path: "/", body: r.request().postDataJSON() });
    return ai ? json(r, 200, ai) : json(r, 502, { success: false, error: "AI call failed" });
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
    ok(`${at}, held as tokens: one sentence says why`, /^\S+ Rating withheld · Alignment with Balanced The target profiles are defined for lending, liquidity and perps positions, and all of this wallet's priced value is held as tokens\.$/.test(v.state), v.state);
    ok(`${at}, held as tokens: what it holds is still shown, by its own name and in plain groups`, /largest holding native eth 44\.8% of priced value, on Ethereum and Arbitrum One/i.test(v.shares) && /native coins 44\.8%/i.test(v.shares) && /other tokens 33%/i.test(v.shares) && /liquid staking tokens 22\.2%/i.test(v.shares), v.shares);
    ok(`${at}, held as tokens: every tile says "not rated" and the title does not promise risk`, v.tiles.length === 4 && v.tiles.every((t) => / not rated$/.test(t)) && /^holdings by value$/i.test(v.holdings), [v.holdings, v.tiles]);
    ok(`${at}: a selected card says so in words and to a screen reader`, v.cards.map((c) => c.pressed).join() === "false,true,false,false" && v.cards.filter((c) => /Selected/.test(c.text)).length === 1 && /^Balanced Selected/.test(v.cards[1].text), v.cards);
    ok(`${at}: cards are cards: left aligned, not pills`, v.cards.every((c) => c.align === "left" && c.radius <= 16), v.cards.map((c) => [c.align, c.radius]));
    ok(`${at}: the result is announced`, await heard(page, /no score\. The target profiles are defined/));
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
    ok(`${at}, one unpriced token: it is named, the rest is described, and nothing is scored`, /1 token has no price: MYSTERY \(Ethereum\)\. Without it your full allocation is not known/.test(v.state) && /blue-chip lending 90%/i.test(v.shares) && v.score === null && !sent.length && v.tiles.some((t) => /MYSTERY Ethereum · unpriced not rated/.test(t)), [v.state, v.shares, v.tiles]);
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

(async () => {
  H.requireBuilt("dashboard/risk-profiler/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    const jobs = SIZES.map((vp) => () => profiler(browser, base, vp));
    await Promise.all([0, 1].map(async () => { let job; while ((job = jobs.shift())) await job(); }));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
