#!/usr/bin/env node
// Trust page (#820) in a real Chromium at 320, 390, 768 and 1280px and at a
// 200% zoom viewport: what it says when the health check answers, is refused,
// is malformed, is cut or never answers, and that a keyboard user can retry.
// Emulated evidence only: no device, no screen reader.
// Also the signed-in score cards while a price feed is stopped.
//
// Needs a built site: npm run build && node test/trust-a11y.cjs
"use strict";
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter(), ok = T.check;
const VPS = [["320px", 320, 640], ["390px", 390, 844], ["768px", 768, 1024], ["1280px", 1280, 900], ["200% zoom", 640, 400]];
const GOOD = { status: 200, contentType: "application/json", body: '{"ok":true}' };

// GET /api/v1/status as worker/handlers/v1/status.js answers it (pinned to the
// real handler in test/lib/public-status-checks.mjs). Off by default: a 404.
const T0 = Date.now(), ago = (min) => new Date(T0 - min * 60e3).toISOString();
const part = (component, state, verified) => ({ component, state, last_verified_at: verified, checked_at: state === "unknown" ? null : ago(0), max_age_s: state === "unknown" ? null : 5400 });
const status = (...components) => ({ status: 200, contentType: "application/json", body: JSON.stringify({ data: { components } }) });
const STOPPED = status(part("price_feeds", "stopped", ago(120)), part("chain_reads", "ok", ago(20)), part("scoring", "ok", ago(20)));

async function open(browser, base, [, width, height], reply, parts = () => ({ status: 404, contentType: "application/json", body: "{}" })) {
  const o = await H.newPage(browser, base, { width, height });
  await o.ctx.route("**/api/v1/status", (route) => { const r = parts(); return r === "cut" ? route.abort("connectionreset") : route.fulfill(r); });
  await o.ctx.route("**/health", (route) => { const r = reply(); return r === "cut" ? route.abort("connectionreset") : r === "hang" ? undefined : route.fulfill(r); });
  await o.page.goto(base + "/trust/");
  return o;
}
const checked = (page) => page.waitForFunction(() => /^Checked\./.test(document.getElementById("tc-checked").textContent), null, { timeout: 12000 });
const row = (page, name) => page.$$eval("#tc-rows tr", (trs, n) => (trs.find((t) => t.innerText.startsWith(n)) || {}).innerText || "", name);

(async () => {
  H.requireBuilt("trust/index.html");
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    await Promise.all(VPS.map(async (vp) => {
      const n = vp[0];
      let o = await open(browser, base, vp, () => GOOD), p = o.page;
      await checked(p);
      ok(`${n} healthy: the website is operational, everything without evidence is unknown`, /Operational/.test(await row(p, "Website")) &&
        (await p.$$eval("#tc-rows .st--unknown", (e) => e.length)) === 5);
      const text = await p.innerText("main");
      ok(`${n} healthy: nothing is called paused, and the page says it cannot tell`, !/paused/i.test(text) && /cannot say whether current scores are up to date/.test(text));
      ok(`${n}: incident history is stated as not published, not as none`, /No incident history is published yet/.test(text));
      ok(`${n}: no sideways scroll, no script error`, await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth) && !o.errors.length, o.errors);
      // Linking to it from the site is the owner's decision (#541): not before the text is approved.
      ok(`${n}: no other page chrome links here before the owner publishes it`, !(await p.$('footer a[href$="/trust/"], header a[href$="/trust/"]')));
      const bad = await p.$$eval("main a", (as) => as.map((a) => a.getAttribute("href")));
      const codes = await Promise.all([...new Set(bad)].map(async (h) => [h, (await p.request.get(base + h)).status()]));
      ok(`${n}: every link on the page opens`, codes.every(([, c]) => c === 200), codes.filter(([, c]) => c !== 200));
      await o.ctx.close();

      for (const [what, reply] of [["denied", () => ({ status: 403, contentType: "application/json", body: "{}" })], ["malformed", () => ({ status: 200, contentType: "text/html", body: "<html>" })], ["not ok", () => ({ ...GOOD, body: '{"ok":false}' })]]) {
        o = await open(browser, base, vp, reply);
        await checked(o.page);
        ok(`${n} ${what}: the website is unknown, never operational`, /Unknown/.test(await row(o.page, "Website")) && !(await o.page.$(".st--operational")));
        await o.ctx.close();
      }

      // #820: the site is up and a feed has stopped.
      let parts = STOPPED;
      o = await open(browser, base, vp, () => GOOD, () => parts); p = o.page;
      await checked(p);
      ok(`${n} stopped feed: the website is operational and price feeds are interrupted, with the last verified time`, /Operational/.test(await row(p, "Website")) &&
        /Interrupted/.test(await row(p, "Price feeds")) && (await row(p, "Price feeds")).includes(new Date(ago(120)).toUTCString()), await row(p, "Price feeds"));
      ok(`${n} stopped feed: the banner says current scores are paused and since when they are unverified`, /Current scores are paused/.test(await p.innerText("#tc-banner")) && (await p.innerText("#tc-banner")).includes(ago(120)));
      ok(`${n} stopped feed: a feed polled every half hour is not called stale after 20 minutes`, /Operational/.test(await row(p, "Chain reads")) && /Operational/.test(await row(p, "Scoring")));
      ok(`${n} stopped feed: no sideways scroll`, await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      parts = status(part("price_feeds", "ok", ago(1)), part("chain_reads", "ok", ago(1)), part("scoring", "ok", ago(1)));
      await p.focus("#tc-retry"); await p.keyboard.press("Enter");
      await p.waitForFunction(() => !document.querySelector(".st--interrupted"), null, { timeout: 5000 }).catch(() => {});
      await checked(p);
      ok(`${n} feed back: Enter on "Check again" clears the pause and keeps focus`, (await p.innerText("#tc-banner")).trim() === "" && /Operational/.test(await row(p, "Price feeds")) && await p.evaluate(() => document.activeElement.id === "tc-retry"));
      for (const [what, bad] of [["cut", "cut"], ["malformed", { status: 200, contentType: "text/html", body: "<html>" }], ["old evidence", status({ ...part("price_feeds", "ok", ago(500)), checked_at: ago(500) }, part("scoring", "nonsense", ago(1)))]]) {
        parts = bad;
        await p.keyboard.press("Enter");
        await p.waitForFunction(() => /Unknown/.test(document.getElementById("tc-rows").innerText.split("Price feeds")[1].split("Chain reads")[0]), null, { timeout: 5000 }).catch(() => {});
        await checked(p);
        ok(`${n} status ${what}: price feeds and scoring are unknown, never operational and never paused`, /Unknown/.test(await row(p, "Price feeds")) && /Unknown/.test(await row(p, "Scoring")) && !/paused/i.test(await p.innerText("#tc-banner")));
      }
      await o.ctx.close();

      let cut = true;
      o = await open(browser, base, vp, () => cut ? "cut" : GOOD); p = o.page;
      await checked(p);
      ok(`${n} connection cut: unknown, and the page says the check did not answer`, /Unknown/.test(await row(p, "Website")) && /did not answer/.test(await p.innerText("#tc-checked")));
      cut = false;
      let on = "";
      for (let i = 0; i < 80 && on !== "tc-retry"; i++) { await p.keyboard.press("Tab"); on = await p.evaluate(() => document.activeElement.id); }
      ok(`${n} keyboard: Tab reaches "Check again"`, on === "tc-retry", on);
      // The site scrolls smoothly: measure once the page has stopped moving.
      await p.evaluate(() => new Promise((done) => { let y = -1, same = 0; const t = setInterval(() => { same = scrollY === y ? same + 1 : 0; y = scrollY; if (same >= 3) { clearInterval(t); done(); } }, 60); }));
      const seen = await p.evaluate(() => { const r = document.activeElement.getBoundingClientRect(), s = getComputedStyle(document.activeElement); return { out: s.outlineStyle, w: parseFloat(s.outlineWidth), inView: r.top >= 0 && r.bottom <= innerHeight, h: r.height }; });
      ok(`${n} keyboard: focus is visible, on screen, and the target is 44px high`, seen.out !== "none" && seen.w >= 2 && seen.inView && seen.h >= 44, seen);
      await p.keyboard.press("Enter");
      await p.waitForFunction(() => document.querySelector(".st--operational"), null, { timeout: 5000 }).catch(() => {});
      ok(`${n} keyboard: Enter checks again, recovers and keeps focus on the button`, /Operational/.test(await row(p, "Website")) && await p.evaluate(() => document.activeElement.id === "tc-retry"));
      await o.ctx.close();

      if (n === "390px") {
        o = await open(browser, base, vp, () => "hang");
        await checked(o.page).catch(() => {});
        ok(`${n} no answer at all: gives up after 8 seconds and says unknown`, /Unknown/.test(await row(o.page, "Website")));
        await o.ctx.close();
      }
    }));

    // #820: the signed-in score cards while a price feed is stopped. The answer
    // is GET /api/wallet-score with the hold worker/handlers/wallet-score.js adds.
    const W = "0x" + "ab".repeat(20), hold = { reason: "price_feed_stopped", last_verified_at: ago(120) };
    const scoreApi = (extra) => (u, route) => {
      const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (u.pathname === "/api/auth/me") return json({ success: true, user: { id: 1, primary_wallet: W }, subscription: { tier: "pro" } });
      if (u.pathname === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: W, is_primary: 1 }] });
      if (u.pathname === "/api/wallet-score") return json({ success: true, wallet: W, scored: true, score: 742, coverage: 1, pillars: {}, timestamp: ago(1), ...extra });
      if (u.pathname === "/api/portfolio") return json({ wallet: W, total_value_usd: 0, positions: [], chains: [] });
      if (u.pathname === "/api/alerts") return json({ wallet: W, items: [] });
      if (u.pathname.endsWith("/history")) return json({ success: true, history: [{ computed_at: T0 - 9e8, score: 655, model: "2026.11" }, { computed_at: T0 - 5e8, score: 661, model: "2026.11" }], tier: "pro", days_applied: 365 });
      return json({ success: false, error: "stubbed" }, 404);
    };
    const jobs = [];
    for (const url of ["/dashboard/", "/dashboard/score/"]) for (const [name, width, height] of [VPS[0], VPS[3]]) for (const stopped of [true, false]) jobs.push(async () => {
      const o = await H.newPage(browser, base, { width, height, api: scoreApi(stopped ? { current_score_hold: hold } : {}) });
      await o.ctx.addInitScript((w) => { localStorage.setItem("defi.wallet", w); localStorage.setItem("defi_onboarding_state", '{"status":"skipped","step":1}'); }, W);
      await o.page.goto(base + url);
      const want = stopped ? /Current scores are paused/ : /points (clear of|from)/;
      await o.page.waitForFunction((re) => new RegExp(re).test(document.getElementById("score-headline")?.textContent || ""), want.source, { timeout: 15000 }).catch(() => {});
      const card = await o.page.locator(".defi-cred").first().innerText(), all = await o.page.innerText("main, body");
      if (stopped) {
        ok(`${url} ${name} feed stopped: the card says paused, with no score, no zero and no "no score yet"`, want.test(card) && !/742|No score yet/.test(card) && !/742/.test(all), card.slice(0, 200));
        ok(`${url} ${name} feed stopped: it says when the feed was last verified`, all.includes(new Date(ago(120)).toUTCString()));
        ok(`${url} ${name} feed stopped: no sideways scroll`, await o.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      } else ok(`${url} ${name} control, no hold: the score is shown`, /742/.test(card) && !/paused/i.test(card), card.slice(0, 200));
      await o.ctx.close();
    });
    await Promise.all(jobs.map((j) => j()));
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
