#!/usr/bin/env node
// Which wallet a page speaks about, in a browser: the RWA exposure page, the
// RWA export and the community votes describe the signed-in account's wallet
// from the first load on. Their scripts come before the session scripts in the
// page, which is how they once missed it. The rule itself: test/page-wallet.mjs.
//
//   SITE_DIR=dist node test/page-wallet-browser.cjs     (after npm run build)
//
// Emulated Chromium with /api/* stubbed. Not a device or screen-reader run.
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const WALLET = "0x" + "a1".repeat(20);
const MEMBER = { success: true, user: { id: "m", primary_wallet: WALLET, email: "m@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } };
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

(async () => {
  H.requireBuilt("dashboard/portfolio-rwa-exposure/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);

  const NOBODY = { ...MEMBER, user: { ...MEMBER.user, primary_wallet: null } };
  const HELD = { success: true, wallet: WALLET, fiat: "USD", updatedAt: "2026-12-01T00:00:00Z", chains: [{ chain: "ethereum", chainName: "Ethereum", tokens: [], sources: ["erc20"], errors: null }],
    positions: [{ name: "USDY", symbol: "USDY", chain: "Ethereum", chainId: "ethereum", amount: 100, price_usd: 1.1, value_usd: 110, price_status: "priced", contract: "0x96f6ef951840721adbf46ac996b59e0235cb985c", source: "erc20" }] }; // identity-hygiene: public-contract
  const counts = (mine) => ({ success: true, up: mine === 1 ? 10 : 9, down: 3, total: mine === 1 ? 13 : 12, score: 75, quorum: 25, verified: false, mine: mine ? { vote: mine } : null });
  const see = async (route, { session, answer, wallets = [], width = 390, stored = null, clock = false }) => {
    const calls = [];
    const { ctx, page } = await H.newPage(browser, base, { width, height: 844, api: (u, r) => {
      const method = r.request().method();
      calls.push(method + " " + u.pathname + u.search);
      if (u.pathname === "/api/auth/me") return typeof session === "function" ? session(r) : session === 503 ? json(r, 503, { success: false }) : session ? json(r, 200, session) : json(r, 401, { success: false });
      if (u.pathname === "/api/wallets") return json(r, 200, { success: true, wallets });
      return (answer && answer(u, r, method)) || json(r, 404, { success: false, error: "stubbed" });
    } });
    await ctx.addInitScript((w) => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); if (w && !sessionStorage.seen) localStorage.setItem("defi.wallet", w); sessionStorage.seen = 1; } catch (_) {} }, stored);
    if (clock) await page.clock.install();
    await page.goto(base + route);
    await page.waitForTimeout(1500);
    return { ctx, page, calls, reads: (path) => calls.filter((c) => c.includes(path)) };
  };
  const EXPOSURE = "/dashboard/portfolio-rwa-exposure/", BOX = "#portfolio-rwa-exposure-container";
  const holds = (body, status = 200) => (u, r) => (u.pathname === "/api/portfolio" ? (json(r, status, body), true) : null);
  const jobs = [];
  for (const [label, session, answer, want, never, reads] of [
    ["signed in", MEMBER, holds(HELD), /\$110[\s\S]*Your wallet · 0xa1a1…a1a1/, /sample|sign in/i, 1],
    ["signed in, no tracked token", MEMBER, holds({ ...HELD, positions: [] }), /None of the tracked RWA tokens is in this wallet/, /sample|sign in|\$0|risk score \d/i, 1],
    ["signed in, scan failed", MEMBER, holds({ success: false, error: "stubbed" }, 500), /did not answer\. That does not mean the wallet is empty\./, /sample|sign in|stubbed|None of the tracked/i, 1],
    ["signed in, no linked wallet", NOBODY, null, /Link a wallet to your account/, /sample|sign in/i, 0],
    ["session check failed", 503, null, /We could not check your account/, /sample|sign in|None of the tracked/i, 0],
    ["signed out", null, null, /You are not signed in, so this page shows an example/, /Your wallet ·/, 0],
  ]) jobs.push(async () => {
    const { ctx, page, reads: of } = await see(EXPOSURE, { session, answer });
    const t = await page.locator(BOX).innerText();
    ok(`RWA exposure, ${label}: says so on the first load`, want.test(t) && !never.test(t), t.slice(0, 400));
    const asked = of("/api/portfolio");
    ok(`RWA exposure, ${label}: ${reads ? "one read, for the account's wallet" : "no wallet is read"}`, asked.length === reads && asked.every((c) => c.toLowerCase().includes("wallet=" + WALLET)), asked);
    ok(`RWA exposure, ${label}: no horizontal overflow at 390`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await ctx.close();
  });
  jobs.push(async () => {
    // Try again: read again, focus kept, result spoken.
    let up = false;
    const { ctx, page, reads: of } = await see(EXPOSURE, { session: MEMBER, answer: (u, r) => holds(up ? HELD : { success: false }, up ? 200 : 500)(u, r) });
    up = true;
    await page.locator(`${BOX} button`, { hasText: "Try again" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(600);
    const after = await page.evaluate((b) => ({ text: document.querySelector(b).innerText, focus: !!document.activeElement.closest(b), said: [...document.querySelectorAll('[role="status"]')].map((e) => e.textContent).join(" ") }), BOX);
    ok("RWA exposure, Try again: reads again and shows the wallet", of("/api/portfolio").length === 2 && /Your wallet · 0xa1a1/.test(after.text), after);
    ok("RWA exposure, Try again: focus stays in the card and the result is announced", after.focus && /Page refreshed\. Tracked tokens found: 1/.test(after.said), after);
    await ctx.close();
  });

  jobs.push(async () => {
    // Scanner: the scan of one address is still running when another is entered.
    const A = "0x" + "11".repeat(20), B = "0x" + "22".repeat(20);
    let release; const late = new Promise((r) => { release = r; });
    const { ctx, page } = await see("/dashboard/scanner/", { session: null, answer: (u, r) => {
      if (u.pathname !== "/api/exposure") return null;
      const wallet = r.request().postDataJSON().wallet, no = () => json(r, wallet === A ? 500 : 429, { success: false, error: "stubbed" });
      return wallet === A ? late.then(no) : no();
    } });
    for (const w of [A, B]) { await page.fill("#defi-scanner-address", w); await page.press("#defi-scanner-address", "Enter"); }
    const seen = () => page.evaluate(() => document.getElementById("defi-scanner-wallet").textContent + " " + document.getElementById("defi-scanner-notice").textContent);
    await page.waitForFunction(() => /Too many scans/.test(document.getElementById("defi-scanner-notice").textContent));
    const before = await seen();
    release(); await page.waitForTimeout(300);
    ok("scanner: a late answer about the wallet before does not replace the one on the page", before.includes(B) && (await seen()) === before, [before, await seen()]);
    await ctx.close();
  });

  // The export page ends its loading by itself, shows what the files hold above the
  // buttons, and offers them as the main action only when they hold something.
  for (const [label, session, answer, title, button, primary, never] of [
    ["signed in", MEMBER, holds(HELD), "Ready to export", "Download PDF, CSV and JSON", true, /sample|waiting/i],
    ["signed in, no tracked token", MEMBER, holds({ ...HELD, positions: [] }), "Nothing to export yet", "Download files without results", false, /sample|waiting/i],
    ["signed out", null, null, "Sample export", "Download sample files", false, /0xa1a1|waiting/i],
  ]) jobs.push(async () => {
    const { ctx, page } = await see("/dashboard/audit-toolkit/", { session, answer });
    await page.waitForFunction(() => document.getElementById("audit-toolkit-title").textContent !== "Getting the export ready", null, { timeout: 12000 }).catch(() => {});
    const v = await page.evaluate(() => { const at = (id) => document.getElementById(id), b = at("audit-btn-all");
      return { title: at("audit-toolkit-title").textContent, button: b.textContent, on: !b.disabled, primary: b.classList.contains("defi-btn--primary"),
        above: at("audit-toolkit-summary").getBoundingClientRect().bottom <= b.getBoundingClientRect().top, text: at("audit-toolkit-container").innerText }; });
    ok(`RWA export, ${label}: '${title}', and what the files hold stands above the buttons`, v.title === title && v.above && /What the files hold/.test(v.text) && !never.test(v.text), v);
    ok(`RWA export, ${label}: the button says what it gives${primary ? " and is the main action" : " and is not the main action"}`, v.on && v.button === button && v.primary === primary, v);
    ok(`RWA export, ${label}: no horizontal overflow at 390`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await ctx.close();
  });

  const VOTES = "/dashboard/risk-profiler/";
  const tally = (mine = null) => (u, r, method) => (u.pathname.startsWith("/api/votes/") && method === "GET" ? (json(r, 200, counts(mine)), true) : null);
  const widget = (page) => page.evaluate(() => { const w = [...document.querySelectorAll("[data-defi-votes]")];
    return { widgets: w.length, open: document.querySelectorAll("[data-vote]:not(:disabled)").length, first: w[0].innerText, href: (w[0].querySelector("a") || { getAttribute() {} }).getAttribute("href") }; });
  for (const [label, session, want, open] of [
    ["signed in", MEMBER, /Awaiting quorum \(12\/25\)/i, 2],
    ["signed out", null, /Sign in to cast a vote\./, 0],
    ["no linked wallet", NOBODY, /Link a wallet to cast a vote\./, 0],
    ["session check failed", 503, /could not check your account, so you cannot vote right now/, 0],
  ]) jobs.push(async () => {
    const { ctx, page, reads: of } = await see(VOTES, { session, answer: tally() });
    const w = await widget(page), asked = of("/api/votes/");
    ok(`votes, ${label}: right on the first load`, want.test(w.first) && !/Connect a wallet/.test(w.first) && w.open === open * w.widgets, w);
    ok(`votes, ${label}: each count is read once${open ? ", with this wallet's own vote" : ""}`, asked.length === w.widgets && asked.every((c) => c.toLowerCase().includes("wallet=" + WALLET) === !!open), asked.slice(0, 3));
    if (label === "signed in") for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const hidden = await page.evaluate(() => { document.querySelector("#defi-risk-grid").style.display = "";
        return [...document.querySelectorAll(".defi-votes__head")].flatMap((head) => {
          const b = head.querySelector(".defi-votes__badge").getBoundingClientRect();
          return [...head.querySelectorAll(".defi-votes__name, .defi-votes__cat")].filter((t) => { const r = document.createRange(); r.selectNodeContents(t);
            return [...r.getClientRects()].some((c) => Math.min(c.right, b.right) - Math.max(c.left, b.left) > 1 && Math.min(c.bottom, b.bottom) - Math.max(c.top, b.top) > 2); }).map((t) => t.textContent); }); });
      ok(`votes at ${width}px: the badge covers no name and no category`, hidden.length === 0 && (await H.horizontalOverflow(page)) <= 0, hidden);
    }
    if (label === "signed out") ok("votes, signed out: Sign in comes back to this page", w.href === "/account/?next=" + encodeURIComponent(VOTES), w.href);
    if (label === "no linked wallet") {
      await page.evaluate(() => { const g = document.querySelector("#defi-risk-grid"); if (g) g.style.display = ""; });
      await page.locator("[data-link-wallet]").first().click();
      ok("votes, no linked wallet: the link opens the wallet dialog", await page.locator(".defi-wm__title").waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false));
    }
    await ctx.close();
  });
  for (const [label, saved, want, never] of [
    ["refused", false, /Your vote was not saved\. Try again\./, /DB write failed|recorded/],
    ["answer lost, but saved", true, /vote recorded\./, /not saved|DB write failed/],
  ]) jobs.push(async () => {
    let mine = null;
    const { ctx, page } = await see(VOTES, { session: MEMBER, answer: (u, r, method) => {
      if (!u.pathname.startsWith("/api/votes/")) return null;
      if (method === "GET") return tally(mine)(u, r, method);
      if (saved) mine = 1;
      json(r, 500, { success: false, error: "DB write failed" });
      return true;
    } });
    await page.evaluate(() => { const g = document.querySelector("#defi-risk-grid"); if (g) g.style.display = ""; });
    const w = page.locator("[data-defi-votes]").first();
    await w.locator('[data-vote="1"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const t = await w.innerText();
    ok(`votes, ${label}: says what happened to the vote`, want.test(t) && !never.test(t), t);
    ok(`votes, ${label}: the pressed button keeps the focus and the result is announced`, await page.evaluate(() => document.activeElement.dataset.vote === "1") &&
      want.test(await page.evaluate(() => [...document.querySelectorAll('[role="status"]')].map((e) => e.textContent).join(" "))));
    await ctx.close();
  });
  // A second linked wallet, whose answers are slow.
  const OTHER = "0x" + "b2".repeat(20), BOTH = [WALLET, OTHER].map((wallet_address, i) => ({ wallet_address, is_primary: i ? 0 : 1 }));
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  const change = (page, w) => page.evaluate((x) => window.DefiState.setWallet(x), w);
  jobs.push(async () => {
    let ms = 0;
    const { ctx, page } = await see("/dashboard/rwa-asset-score/", { session: MEMBER, wallets: BOTH, answer: async (u, r) => { if (u.pathname !== "/api/portfolio") return json(r, 404, {}); const other = u.searchParams.get("wallet").toLowerCase() === OTHER; await later(ms);
      return json(r, 200, { ...HELD, wallet: other ? OTHER : WALLET, positions: [{ ...HELD.positions[0], value_usd: other ? 40 : 91234, amount: other ? 40 : 91234, price_usd: 1 }] }); } });
    const shown = () => page.locator("#rwa-score-container").innerText();
    const first = await shown();
    ms = 700;
    await change(page, OTHER);
    await page.waitForTimeout(150);
    const reading = await shown();
    await change(page, WALLET);
    await page.waitForTimeout(800);   // the answer for the wallet that was left is here, the next one is not
    const between = await shown();
    await page.waitForTimeout(800);
    ok("RWA score, wallet changed: the amounts of the one that was left are gone at once", /91,234/.test(first) && !/91,234/.test(reading), [first.match(/.{0,60}(Tracked|\$\d).{0,80}/gs), reading.match(/.{0,60}(Tracked|\$\d|Loading).{0,80}/gs)]);
    ok("RWA score, wallet changed back: a late answer about the other wallet is not shown", !/\$40\b/.test(between) && /91,234/.test(await shown()), between.slice(0, 300));
    await ctx.close();
  });
  jobs.push(async () => {
    let ms = 0;
    const { ctx, page } = await see(VOTES, { session: MEMBER, wallets: BOTH, answer: async (u, r, method) => { if (!u.pathname.startsWith("/api/votes/")) return json(r, 404, {}); if (method === "GET") await later(ms); return json(r, 200, counts(method === "GET" ? null : 1)); } });
    await page.evaluate(() => { const g = document.querySelector("#defi-risk-grid"); if (g) g.style.display = ""; });
    const w = page.locator("[data-defi-votes]").first();
    ms = 700;
    await change(page, OTHER);   // the counts are read again
    await page.waitForTimeout(100);
    await w.locator('[data-vote="1"]').click();
    await page.waitForTimeout(1000);
    const v = await w.evaluate((e) => [e.querySelector(".is-active") && e.querySelector(".is-active").dataset.vote, e.querySelectorAll(".defi-votes__stat")[1].textContent, e.innerText]);
    ok("votes, cast while the counts were read: the older counts do not take the vote away", v[0] === "1" && v[1] === "13votes" && /vote recorded/.test(v[2]), v);
    await ctx.close();
  });
  // The sign-in check failed, but the wallet of the last visit is known.
  for (const [label, answer, want] of [
    ["the session is fine", holds(HELD), /\S/],
    ["the session is over", (u, r) => (u.pathname === "/api/portfolio" ? (json(r, 401, { success: false, error: "unauthorized" }), true) : null), /Session ended/],
  ]) jobs.push(async () => {
    const { ctx, page, reads: of } = await see(VOTES, { session: 503, stored: WALLET, answer });
    const t = await page.locator("#risk-state").innerText();
    ok(`risk profiler, session check failed, ${label}: the balances are asked for, and only their answer ends the session`,
      of("/api/portfolio").length === 1 && /Session ended/.test(t) === /over/.test(label) && want.test(await page.locator("main").innerText()), t);
    await ctx.close();
  });
  // A wallet that is being linked is not the wallet in use.
  jobs.push(async () => {
    const third = "0x" + "c3".repeat(20);
    const { ctx, page, calls } = await see("/dashboard/score/", { session: MEMBER, wallets: BOTH });
    await change(page, OTHER);
    await page.evaluate((w) => window.DefiWallet.connectWith({ on() {}, request: async ({ method }) => { if (/ccounts$/.test(method)) return [w]; throw Object.assign(new Error("declined"), { code: 4001 }); } }), third);
    const kept = await page.evaluate(() => [window.DefiWallet.address, localStorage.getItem("defi.wallet")]);
    calls.length = 0;
    await page.reload();
    await page.waitForTimeout(1200);
    ok("a wallet connected but not linked: the picked wallet stays, and the next page asks only about it",
      kept[0] === third && kept[1] === OTHER && calls.some((c) => c.toLowerCase().includes(OTHER)) && !calls.some((c) => c.toLowerCase().includes(third)), { kept, calls });
    await ctx.close();
  });
  jobs.push(async () => {
    let answerNow;
    const { ctx, page } = await see("/dashboard/alerts/", { clock: true, session: (r) => { answerNow = () => json(r, 401, { success: false, error: "unauthorized" }); } });
    const bar = () => page.evaluate(() => { const s = document.getElementById("defi-wallet-status"); return [s.textContent, s.title]; });
    await page.clock.fastForward(11000);
    const waiting = await bar();
    await answerNow();
    await page.waitForFunction(() => document.getElementById("defi-wallet-status").textContent === "Not signed in", null, { timeout: 5000 }).catch(() => {});
    const after = await bar();
    ok("a late 'signed out': the bar and its tooltip say the same", waiting[1] !== "" && after[0] === "Not signed in" && after[1] === "", { waiting, after });
    await ctx.close();
  });
  await Promise.all([0, 1, 2, 3].map(async () => { let j; while ((j = jobs.shift())) await j(); }));

  await browser.close();
  server.close();
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
