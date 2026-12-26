#!/usr/bin/env node
// Shared data states (#138) in a real Chromium: the gallery page
// /dashboard/states-gallery/ and the wallet overview /dashboard/ with the four
// stubbed fixtures, at 390px and 1280px, and at 200% zoom, and the
// watched-wallets list (/dashboard/watchlist/), where a failed read must say
// "unavailable" and never "No watched wallets yet".
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in
// the site build job of .github/workflows/tests.yml. Locally:
//
//   npm run build
//   node test/states-a11y.cjs
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const URL_PATH = "/dashboard/states-gallery/";
const T = H.counter(); // single tally object
const ok = T.check;

async function gallery(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, vp);
  // Observe aria-busy on the slow fixture from the very first paint.
  await page.addInitScript(() => {
    window.__busySeen = [];
    new MutationObserver((ms) => {
      for (const m of ms) {
        const t = m.target;
        if (m.attributeName === "aria-busy" && t.getAttribute && t.getAttribute("data-fixture") === "slow") {
          window.__busySeen.push(t.getAttribute("aria-busy"));
        }
      }
    }).observe(document, { attributes: true, subtree: true, attributeFilter: ["aria-busy"] });
  });
  await page.goto(base + URL_PATH);
  const states = await page.evaluate(() => Object.keys(window.DefiStatus.STATES));
  ok(`${vp.name}: gallery loads the vocabulary`, states.length >= 11, states.length);

  // Each state's block carries its label in text.
  const labels = await page.evaluate(() => [...document.querySelectorAll("#gallery-blocks .defi-state")].map((el) => ({
    state: el.dataset.state, label: el.querySelector(".defi-state__label strong")?.textContent,
    want: window.DefiStatus.STATES[el.dataset.state].label,
  })));
  ok(`${vp.name}: one block per state`, labels.length === states.length, labels.length);
  ok(`${vp.name}: every block shows its label in text (not colour alone)`,
    labels.every((l) => l.label && l.label === l.want), labels.filter((l) => l.label !== l.want));

  // Badges in the table: visible text, and value column obeys the figure guard.
  const rows = await page.evaluate(() => [...document.querySelectorAll("#gallery-table tbody tr")].map((tr) => ({
    state: tr.dataset.stateRow, badge: tr.querySelector(".defi-state-badge")?.innerText.trim(),
    value: tr.querySelector("td.num")?.innerText.trim(),
  })));
  ok(`${vp.name}: badge row per state with visible text`, rows.length === states.length && rows.every((r) => r.badge && r.badge.length > 2));
  const noFig = ["unavailable", "insufficient", "withheld", "unpriced", "error", "loading"];
  ok(`${vp.name}: states that forbid figures print no digits in the value column`,
    rows.filter((r) => noFig.includes(r.state)).every((r) => !/\d/.test(r.value)), rows.filter((r) => noFig.includes(r.state)));

  // Slow response: busy, then settled.
  await page.waitForFunction(() => !document.querySelector('[data-fixture="slow"]').hasAttribute("aria-busy"), null, { timeout: 5000 });
  const busy = await page.evaluate(() => window.__busySeen);
  ok(`${vp.name}: slow fixture is aria-busy=true while loading, then cleared`,
    busy.includes("true") && (await page.$('[data-fixture="slow"][aria-busy]')) === null, busy);

  const scan = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-fixture]")].map((el) => [
    el.dataset.fixture, { state: el.querySelector(".defi-state")?.dataset.state || null, text: el.innerText },
  ])));
  ok(`${vp.name}: 2-of-5 provider failure reads Partial with '2 of 5 chains unavailable'`,
    scan.partial.state === "partial" && scan.partial.text.includes("2 of 5 chains unavailable"), scan.partial);
  ok(`${vp.name}: all chains failed reads Unavailable`, scan.unavailable.state === "unavailable", scan.unavailable);
  ok(`${vp.name}: unavailable fixture shows no $ amount and no score`,
    !/\$\s?\d/.test(scan.unavailable.text) && !/\b[3-8]\d\d\b/.test(scan.unavailable.text.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, "")),
    scan.unavailable.text);
  ok(`${vp.name}: verified empty wallet reads No holdings`, scan["empty-wallet"].state === "no-holdings", scan["empty-wallet"]);

  // One live region for the view, and it has spoken.
  const live = await page.evaluate(() => [...document.querySelectorAll('[aria-live], [role="status"]')].map((e) => e.textContent));
  ok(`${vp.name}: exactly one live region in the view`, live.length === 1, live);
  ok(`${vp.name}: the live region announced a status change`, live.length === 1 && live[0].length > 0, live);

  // Symbols are decorative; the label is the name.
  const iconsHidden = await page.evaluate(() => [...document.querySelectorAll(".defi-state__icon")].every((e) => e.getAttribute("aria-hidden") === "true"));
  ok(`${vp.name}: state symbols are hidden from assistive technology`, iconsHidden);

  const overflow = await H.horizontalOverflow(page);
  ok(`${vp.name}: no horizontal scrolling`, overflow <= 0, `${overflow}px`);

  // Keyboard: the replay control is reachable and re-runs loading.
  await page.focus("#gallery-replay");
  await page.keyboard.press("Enter");
  const busyAgain = await page.evaluate(() => document.querySelector('[data-fixture="slow"]').getAttribute("aria-busy"));
  ok(`${vp.name}: replay by keyboard sets aria-busy again`, busyAgain === "true", busyAgain);
  ok(`${vp.name}: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// Watched wallets (/dashboard/watchlist/): a failed list read is
// "unavailable", never "No watched wallets yet" (an outage is not an empty
// list); a real empty list, a never-scanned wallet and 401 keep their own
// states. The onboarding dialog is skipped as a returning visitor.
const WL_PATH = "/dashboard/watchlist/";
const WL_W = "0x1111111111111111111111111111111111111111";
const WL_CASES = [
  { name: "500", status: 500, body: { success: false, error: "internal_error" }, want: "unavailable" },
  { name: "503", status: 503, body: { success: false, error: "unavailable" }, want: "unavailable" },
  { name: "200 without entries", status: 200, body: "<html>", want: "unavailable" },
  { name: "network error", status: 0, want: "unavailable" },
  { name: "empty list", status: 200, body: { success: true, entries: [], count: 0 }, want: "empty" },
  { name: "never scanned", status: 200, body: { success: true, count: 1, entries: [{ id: 1, wallet: WL_W, label: "x", score: null, scored_at: null }] }, want: "no-scan-yet" },
  { name: "signed out", status: 401, body: { success: false, error: "unauthorized" }, want: "signin" },
];
async function watchedWallets(browser, base, vp) {
  for (const c of WL_CASES) {
    let calls = 0, back = false;
    const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: (u, route) => {
      if (u.pathname !== "/api/watched-wallets") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      calls++;
      if (back) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ success: true, count: 1, entries: [{ id: 1, wallet: WL_W, label: null, score: 700, scored_at: "2026-12-01T00:00:00Z" }] }) });
      if (c.status === 0) return route.abort();
      return route.fulfill({ status: c.status, contentType: "application/json", body: typeof c.body === "string" ? c.body : JSON.stringify(c.body) });
    } });
    await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
    await page.goto(base + WL_PATH);
    await page.waitForFunction(() => ["#wl-main", "#wl-unavailable", "#wl-signin-required"].some((s) => { const e = document.querySelector(s); return e && e.style.display !== "none"; }), null, { timeout: 5000 }).catch(() => {});
    const shown = await page.evaluate(() => Object.fromEntries(["#wl-main", "#wl-unavailable", "#wl-signin-required", "#wl-empty"].map((s) => { const e = document.querySelector(s); return [s, !!e && e.style.display !== "none" && (s !== "#wl-empty" || document.querySelector("#wl-main").style.display !== "none")]; })));
    const table = await page.textContent("#wl-table");
    const got = shown["#wl-unavailable"] ? "unavailable" : shown["#wl-signin-required"] ? "signin"
      : shown["#wl-empty"] ? "empty" : /no scan yet/.test(table) ? "no-scan-yet" : "other";
    ok(`${vp.name}: watched wallets, ${c.name} → ${c.want}`, got === c.want, { got, shown });
    if (c.want === "unavailable") {
      ok(`${vp.name}: watched wallets, ${c.name}: the unavailable block is an alert and says it is not an empty list`,
        await page.$eval("#wl-unavailable", (e) => e.getAttribute("role") === "alert" && /not an empty list/.test(e.textContent)).catch(() => false) && !shown["#wl-empty"]);
      if (c.name === "500") {
        const before = calls;
        const hasRetry = !!(await page.$("#wl-retry"));
        if (hasRetry) { await page.focus("#wl-retry"); await page.keyboard.press("Enter"); }
        await page.waitForTimeout(200);
        ok(`${vp.name}: watched wallets, Try again by keyboard reads the list again`, hasRetry && calls === before + 1, { hasRetry, before, after: calls });
        const see = () => page.evaluate(() => ({ focus: document.activeElement.id || document.activeElement.getAttribute("aria-label"), alert: document.querySelector(".defi-toast [role=alert]").textContent }));
        await page.waitForFunction(() => document.querySelector(".defi-toast [role=alert]").textContent, null, { timeout: 3000 }).catch(() => {});
        const again = await see();
        ok(`${vp.name}: watched wallets, a second failure is said and focus stays on Try again`, again.focus === "wl-retry" && again.alert === "Your watchlist still could not be loaded. Try again in a few minutes.", again);
        back = true;
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.activeElement.id !== "wl-retry" && document.activeElement !== document.body, null, { timeout: 3000 }).catch(() => {});
        ok(`${vp.name}: watched wallets, when the list loads, focus is on the first wallet`, /^0x1111\u20261111, open/.test((await see()).focus), await see());
      }
    }
    ok(`${vp.name}: watched wallets, ${c.name}: no page errors`, errors.length === 0, errors);
    await ctx.close();
  }
}

// #809: a watch the server rejects keeps the typed address and label, the
// route and its query, and returns focus to the address with a plain reason
// (never the raw error code). Watching is never described as ownership.
async function invalidWatch(browser, base, vp) {
  const typed = "0x0000000000000000000000000000000000000000";
  const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: (u, route) => {
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname !== "/api/watched-wallets") return json({}, 404);
    if (route.request().method() === "POST") return json({ success: false, error: "invalid_wallet_address" }, 400);
    return json({ success: true, entries: [], count: 0 });
  } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
  const route = WL_PATH + "?from=overview";
  await page.goto(base + route);
  await page.waitForFunction(() => document.querySelector("#wl-main").style.display !== "none", null, { timeout: 5000 }).catch(() => {});
  await page.fill("#wl-address", typed);
  await page.fill("#wl-label", "Treasury");
  await page.focus("#wl-label");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.getElementById("wl-error").textContent.length > 0, null, { timeout: 5000 }).catch(() => {});
  const r = await page.evaluate(() => ({
    focus: document.activeElement && document.activeElement.id,
    invalid: document.getElementById("wl-address").getAttribute("aria-invalid"),
    address: document.getElementById("wl-address").value,
    label: document.getElementById("wl-label").value,
    error: document.getElementById("wl-error").textContent,
    role: document.getElementById("wl-error").getAttribute("role"),
    url: location.pathname + location.search,
  }));
  ok(`${vp.name}: invalid watch keeps the route and its query`, r.url === route, r.url);
  ok(`${vp.name}: invalid watch keeps the typed address and label`, r.address === typed && r.label === "Treasury", r);
  ok(`${vp.name}: invalid watch returns focus to the address, marked invalid`, r.focus === "wl-address" && r.invalid === "true", r);
  ok(`${vp.name}: invalid watch reason is plain words in an alert, not the error code`,
    r.role === "alert" && /not a wallet address/.test(r.error) && !/invalid_wallet_address/.test(r.error) && /does not mean you own it/.test(r.error), r.error);
  ok(`${vp.name}: invalid watch: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// Adding and removing on a Free plan that is full: every refusal is said beside
// the form in plain words, the count follows, and Remove takes two steps in the
// row, all of it by keyboard. The routes answer as worker/handlers/watched-wallets.js
// and quota.js do.
async function watchlistChanges(browser, base, vp) {
  const A = (n) => "0x" + String(n).repeat(40), name = (n) => `0x${String(n).repeat(4)}\u2026${String(n).repeat(4)}`;
  let list = [1, 2, 3, 4, 5].map((n) => ({ id: "w" + n, wallet: A(n), label: n === 3 ? "A long label, as long as one can be, that somebody typed for a wallet they follow" : null, score: n === 4 ? null : 500 + n, scored_at: n === 4 ? null : "2026-12-01T00:00:00Z", coverage: 0.9 }));
  let next = null, quota = "known", asked = [];
  const held = {}; // "quota" or "DELETE": the next answer to it waits for this promise
  const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: async (u, route) => {
    const m = route.request().method(), p = u.pathname, what = p === "/api/quota" ? "quota" : m, wait = held[what];
    delete held[what];
    const json = async (body, status = 200) => { body = JSON.stringify(body); await wait; return route.fulfill({ status, contentType: "application/json", body }); };
    if (p === "/api/quota") return quota === 503 ? json({ success: false, error: "quota_unavailable" }, 503)
      : json({ success: true, tier: "free", quotas: { "watchlist.size": { kind: "cardinality", used: quota === "known" ? list.length : quota === "over" ? 7 : null, limit: 5, remaining: 0, reset_at: null, status: quota === "over" ? "known" : quota } } });
    if (!p.startsWith("/api/watched-wallets")) return json({}, 404);
    if (m !== "GET") asked.push(m + " " + p.split("/").pop());
    const lost = next === "lost"; // done, but nobody hears of it
    if (m !== "GET" && next) { const n = next; next = null; if (!lost) return n === "drop" ? route.abort() : json(...n); }
    if (m === "DELETE") { const id = p.split("/").pop(); list = list.filter((e) => e.id !== id); return json({ success: true, id }); }
    if (m === "POST") {
      const wallet = route.request().postDataJSON().wallet;
      if (list.some((e) => e.wallet === wallet)) return json({ success: false, error: "already_watching", wallet }, 409);
      if (list.length >= 5) return json({ success: false, error: "watchlist_limit_reached", current: list.length, limit: 5, current_tier: "free", upgrade_url: "/pricing/" }, 402);
      list = [{ id: "w9", wallet, label: null, score: null, scored_at: null }, ...list];
      return lost ? route.abort() : json({ success: true, id: "w9", wallet });
    }
    return json({ success: true, entries: list, count: list.length });
  } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
  const say = (n) => `${vp.name}: watched wallets: ${n}`;
  const see = () => page.evaluate(() => { const $ = (s) => document.querySelector(s), a = document.activeElement; return {
    error: $("#wl-error").textContent, invalid: $("#wl-address").getAttribute("aria-invalid"), address: $("#wl-address").value, count: $("#wl-quota").textContent,
    rows: document.querySelectorAll("#wl-table tbody tr").length, asking: document.querySelectorAll("#wl-table [role=group]").length,
    focus: a.id || a.getAttribute("aria-label") || a.textContent, group: a.closest("[role=group]") && a.closest("[role=group]").getAttribute("aria-label"),
    status: $(".defi-toast [role=status]").textContent, alert: $(".defi-toast [role=alert]").textContent }; });
  const until = async (test) => { let s; for (let i = 0; i < 200; i++) { s = await see(); if (test(s)) break; await page.waitForTimeout(50); } return s; };
  const add = async (address) => { await page.fill("#wl-address", address); await page.focus("#wl-address"); await page.keyboard.press("Enter"); };
  await page.goto(base + WL_PATH);
  let s = await until((v) => v.count);
  ok(say("the count beside the form"), s.count === "5 of 5 watched", s.count);

  // As a table or as cards: rows, headers, a link that says what it opens, and
  // nothing off the screen.
  const table = page.getByRole("table", { name: "Watched wallets" });
  const roles = { rows: await table.getByRole("row").count(), headers: await table.getByRole("columnheader").count(), cells: await table.getByRole("row").nth(1).getByRole("cell").count() };
  ok(say("the list has its rows, headers and cells for a screen reader"), roles.rows === 6 && roles.headers === 5 && roles.cells === 5, roles);
  ok(say("each address links to its score and says so"), await page.getByRole("link", { name: `${name(1)}, open this wallet's score` }).getAttribute("href") === `/dashboard/score/?wallet=${A(1)}`);
  const look = await page.evaluate(() => ({ box: document.querySelector("#wl-table").scrollWidth - document.querySelector("#wl-table").clientWidth,
    out: [...document.querySelectorAll("#wl-table a, #wl-table button")].filter((e) => { const r = e.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; }).length,
    row: getComputedStyle(document.querySelector("#wl-table tbody tr")).display,
    labels: [...document.querySelectorAll("#wl-table tbody tr:first-child td")].map((c) => getComputedStyle(c, "::before").content.replace(/"/g, "")).join() }));
  ok(say(vp.width <= 720 ? "one card for each wallet, a name beside each value" : "a table"), vp.width <= 720 ? look.row === "flex" && look.labels === "Wallet,Label,Latest score,Last scored,none" : look.row === "table-row", look);
  look.page = await H.horizontalOverflow(page);
  ok(say("nothing is off the screen"), look.page <= 0 && look.box <= 0 && look.out === 0, look);

  // Twice the text size: the name of a value must not lie over the value.
  if (vp.width === 390) {
    const over = await page.evaluate(() => {
      const style = document.createElement("style"), span = document.createElement("span"), out = [];
      style.textContent = "#wl-table td, #wl-table td * { font-size: 26px !important } #wl-table td::before { font-size: 26px !important }";
      document.head.append(style);
      for (const td of document.querySelectorAll("#wl-table tbody tr:first-child td[data-label]")) {
        if (!td.textContent) continue;
        const name = getComputedStyle(td, "::before"), value = document.createRange();
        span.textContent = td.dataset.label; span.style.cssText = "position:absolute;white-space:nowrap;font:" + name.font;
        document.body.append(span);
        value.selectNodeContents(td);
        const cell = td.getBoundingClientRect(), first = value.getClientRects()[0];
        if (first.left < cell.left + span.offsetWidth && first.top < cell.top + parseFloat(name.lineHeight)) out.push(td.dataset.label);
        span.remove();
      }
      style.remove();
      return out;
    });
    ok(say("with text twice as large no name lies over its value"), over.length === 0, over);
  }

  await add(A(6));
  s = await until((v) => v.error);
  ok(say("a full plan says what it includes, that nothing was added and where to see plans"), s.error === "Your Free plan includes 5 watched wallets and you have 5, so nothing was added. Remove one to make room, or choose a larger plan. See plans" &&
    await page.getAttribute("#wl-error a", "href") === "/pricing/" && s.address === A(6) && s.invalid === null, s);
  ok(say("the reason is an alert, tied to the field"), await page.evaluate(() => document.querySelector("#wl-error").getAttribute("role") === "alert" && document.querySelector("#wl-address").getAttribute("aria-describedby") === "wl-error"));
  await add(A(2));
  s = await until((v) => /already/.test(v.error));
  ok(say("a wallet that is on the list already says so and marks the field"), s.error === `You already watch ${name(2)}, so nothing was added.` && s.invalid === "true" && s.focus === "wl-address" && s.address === A(2), s);
  await page.keyboard.press("End"); await page.keyboard.type("0");
  s = await see();
  ok(say("typing takes the reason away"), s.error === "" && s.invalid === null, s);
  const before = asked.length;
  await add("0x123");
  s = await until((v) => v.error);
  ok(say("half an address is refused without asking the server"), asked.length === before && /^That is not a wallet address\./.test(s.error) && s.invalid === "true" && s.address === "0x123", s);
  for (const [n, answer, want] of [["no answer", "drop", /^No answer from DeFi Scoring, so we can't tell whether the wallet was added\. Check your connection/], ["a server error", [{ success: false, error: "internal_error" }, 500], /^The wallet was not added because of a problem on our side\. Try again/]]) {
    next = answer;
    await add(A(7));
    s = await until((v) => want.test(v.error));
    ok(say(`${n}: said beside the form, address kept, no code`), want.test(s.error) && !/internal_error/.test(s.error) && s.address === A(7) && s.invalid === null, s);
  }

  next = [{ success: false, error: "watchlist_limit_reached", current: 7, limit: 5, current_tier: "free", upgrade_url: "/pricing/" }, 402];
  await add(A(7));
  s = await until((v) => /7/.test(v.error));
  ok(say("more wallets than the plan includes: says how many have to go"), s.error === "Your Free plan includes 5 watched wallets and you have 7, so nothing was added. Remove 3 to make room, or choose a larger plan. See plans", s.error);

  // Remove, in two steps.
  asked = [];
  const button = (n) => page.getByRole("button", { name: `Remove ${name(n)}`, exact: true });
  await button(2).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(600); // a second press within half a second is a double click, not an answer
  s = await see();
  ok(say("Remove first asks, naming the wallet, with focus on Remove"), asked.length === 0 && s.rows === 5 && s.asking === 1 && s.group === `Remove ${name(2)}?` && s.focus === "Remove", s);
  await page.keyboard.press("Escape");
  s = await see();
  ok(say("Escape keeps the wallet and returns to its button"), asked.length === 0 && s.asking === 0 && s.focus === `Remove ${name(2)}`, s);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  ok(say("Keep comes next"), (await see()).focus === "Keep");
  await page.keyboard.press("Enter");
  ok(say("Keep keeps it"), asked.length === 0 && (await see()).focus === `Remove ${name(2)}`);
  await button(2).dblclick();
  await page.waitForTimeout(600);
  ok(say("a double click does not remove"), asked.length === 0 && (await see()).rows === 5);
  await page.keyboard.press("Escape");
  // Its second click can meet either answer, depending on the layout.
  for (const [n, nth] of [["Remove", 0], ["Keep", 1]]) {
    await button(2).evaluate((b, i) => { b.click(); document.querySelectorAll("#wl-table [role=group] button")[i].dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); }, nth);
    await page.waitForTimeout(100);
    s = await see();
    ok(say(`the second half of a double click on ${n} answers nothing`), asked.length === 0 && s.asking === 1 && s.rows === 5, { ...s, asked });
    await page.keyboard.press("Escape");
  }
  await page.keyboard.down("Enter"); await page.waitForTimeout(600); await page.keyboard.down("Enter"); await page.keyboard.up("Enter");
  await page.waitForTimeout(100);
  ok(say("a held Enter key only asks"), asked.length === 0 && (await see()).asking === 1, asked);
  await page.getByRole("button", { name: "Keep" }).click();
  ok(say("and Keep keeps it by pointer as well"), asked.length === 0 && (await see()).asking === 0);

  const remove = async (n) => { await button(n).focus(); await page.keyboard.press("Enter"); await page.waitForTimeout(600); await page.keyboard.press("Enter"); };
  next = [{ success: false, error: "internal_error" }, 500];
  await remove(2);
  s = await until((v) => v.alert);
  ok(say("a removal that failed is announced and the wallet stays"), s.alert === `${name(2)} was not removed because of a problem on our side. Try again in a few minutes.` && s.rows === 5 && s.asking === 0 && s.focus === `Remove ${name(2)}`, s);
  await remove(2);
  s = await until((v) => v.count === "4 of 5 watched");
  ok(say("a removal is announced, the count follows and focus goes to the next wallet"), s.status === `Stopped watching ${name(2)}.` && s.rows === 4 && s.focus === `Remove ${name(3)}` && s.count === "4 of 5 watched" && asked.join() === "DELETE w2,DELETE w2", { ...s, asked });

  await add(A(6));
  s = await until((v) => v.count === "5 of 5 watched");
  ok(say("a wallet that was added is announced and the form is empty again"), s.status === `Watching ${name(6)}. Its score is updated automatically.` && s.rows === 5 && s.address === "" && s.count === "5 of 5 watched", s);

  // What happened elsewhere, and answers that got lost or come late.
  list = list.filter((e) => e.wallet !== A(6));
  next = [{ success: false, error: "not_found" }, 404];
  await remove(6);
  s = await until((v) => /already removed/.test(v.status));
  ok(say("a wallet that was removed elsewhere leaves the list"), s.status === `${name(6)} was already removed.` && s.alert === "" && s.rows === 4, s);
  let late;
  held.quota = new Promise((r) => { late = r; });
  next = "lost";
  await add(A(6));
  s = await until((v) => v.rows === 5 && v.address === "");
  ok(say("a wallet that was added without an answer counts as added"), s.status === `Watching ${name(6)}. Its score is updated automatically.` && s.error === "" && s.rows === 5 && s.address === "", s);
  let removed;
  held.DELETE = new Promise((r) => { removed = r; });
  await remove(6);
  await page.focus("#wl-address"); await page.keyboard.type("0x7");
  removed();
  s = await until((v) => v.count === "4 of 5 watched" && v.rows === 4);
  ok(say("a removal that is done does not take the focus from the form"), s.rows === 4 && s.focus === "wl-address" && s.address === "0x7", s);
  late(); await page.waitForTimeout(200);
  s = await see();
  ok(say("an older count does not replace a newer one"), s.count === "4 of 5 watched", s.count);
  // A list that was asked for before a removal still holds the wallet that went.
  const four = list;
  for (const [when, start] of [["asked for before the removal", 0], ["asked for while the removal is on its way", 1]]) {
    list = four;
    await page.reload();
    await until((v) => v.rows === 4 && v.count);
    let answer, gone;
    if (start) held.DELETE = new Promise((r) => { gone = r; });
    if (start) await remove(3);
    if (!start) held.GET = new Promise((r) => { answer = r; });
    await add(A(1)); // refused, so the page reads the list again
    if (start) { await page.waitForTimeout(200); await page.locator("#wl-table [data-wl-confirm]").focus(); gone(); } else { await page.waitForTimeout(200); await remove(3); }
    list = list.filter((e) => e.id !== "w3").map((e) => (e.id === "w4" ? { ...e, label: "Renamed elsewhere" } : e));
    s = await until((v) => v.rows === 3 && /^Stopped watching/.test(v.status));
    ok(say(`a removed wallet leaves, with a list ${when}`), s.rows === 3 && s.focus === `Remove ${name(4)}`, s);
    if (answer) answer();
    const seen = new Set();
    for (let i = 0; i < 12; i++) { seen.add(await page.evaluate(() => document.querySelectorAll("#wl-table tbody tr").length)); await page.waitForTimeout(50); }
    s = await see();
    ok(say(`it does not come back, with a list ${when}`), [...seen].join() === "3", [...seen]);
    ok(say(`the list is asked for again, and the focus is where the last answer put it (${when})`), /Renamed elsewhere/.test(await page.textContent("#wl-table")) && s.focus === (start ? `Remove ${name(4)}` : "wl-address"), s);
  }
  list = four;
  await page.reload();
  await until((v) => v.rows === 4);
  list = [{ id: "w9", wallet: A(6), label: null, score: null, scored_at: null }, ...list];
  await add(A(6));
  s = await until((v) => v.rows === 5);
  ok(say("a wallet that was added elsewhere is on the list when the page says so"), /^You already watch/.test(s.error) && s.rows === 5, s);
  quota = "over";
  await page.reload();
  s = await until((v) => v.count);
  ok(say("more than the plan includes is said in words"), s.count === "7 watched. Your plan includes 5.", s.count);

  // A count that could not be read is left out, not guessed.
  for (const q of ["unknown", 503]) {
    quota = q;
    await page.reload();
    await until((v) => v.rows === 5);
    await page.waitForTimeout(200);
    ok(say(`no count when it could not be read (${q})`), (await see()).count === "");
  }
  list = list.slice(0, 1);
  await page.reload();
  await until((v) => v.rows === 1);
  await remove(6);
  s = await until((v) => v.rows === 0);
  ok(say("after the last wallet, focus is on the form"), s.focus === "wl-address" && await page.isVisible("#wl-empty"), s);
  ok(say("no page errors"), errors.length === 0, errors);
  await ctx.close();
}

// The page follows signing in and out, here or in another tab.
async function watchlistAccount(browser, base) {
  const A = (n) => "0x" + String(n).repeat(40);
  const entry = (n) => ({ id: "w" + n, wallet: A(n), label: null, score: 500 + n, scored_at: "2026-12-01T00:00:00Z", coverage: 1 });
  const lists = { u1: [entry(1), entry(2)], u2: [entry(3)] };
  let who = "u1", ended = false, held = null;
  const { ctx, page, errors } = await H.newPage(browser, base, { api: async (u, route) => {
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const p = u.pathname, no = () => json({ success: false, error: "unauthenticated" }, 401);
    if (p === "/api/auth/logout") { who = null; return json({ success: true }); }
    if (p === "/api/auth/me") return who ? json({ success: true, user: { id: who, primary_wallet: A(1) }, subscription: { tier: "free", status: "active" } }) : no();
    if (p === "/api/wallets") return who ? json({ success: true, wallets: [{ wallet_address: A(1), is_primary: 1 }] }) : no();
    if (p === "/api/quota") return who ? json({ success: true, tier: "free", quotas: { "watchlist.size": { kind: "cardinality", used: lists[who].length, limit: 5, status: "known" } } }) : no();
    if (p !== "/api/watched-wallets") return json({}, 404);
    const entries = !ended && lists[who], wait = held;
    held = null; await wait;
    return entries ? json({ success: true, entries, count: entries.length }) : no();
  } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
  const say = (n) => `watched wallets: ${n}`;
  const see = () => page.evaluate(() => { const on = (s) => document.querySelector(s).getClientRects().length > 0; return {
    rows: document.querySelectorAll("#wl-table tbody tr").length, first: (document.querySelector("#wl-table tbody a") || {}).textContent, list: on("#wl-main"), signIn: on("#wl-signin-required"),
    unavailable: on("#wl-unavailable"), count: document.querySelector("#wl-quota").textContent, typed: document.querySelector("#wl-address").value, asking: document.querySelectorAll("#wl-table [role=group]").length }; });
  const until = async (test) => { let s; for (let i = 0; i < 200; i++) { s = await see(); if (test(s)) break; await page.waitForTimeout(50); } return s; };
  const account = (what) => page.evaluate((f) => window.DefiAuth[f]().then(() => {}), what);
  await page.goto(base + WL_PATH);
  await until((v) => v.rows === 2 && v.count);
  await page.evaluate(() => window.DefiAuth.init().then(() => {}));
  await page.fill("#wl-address", "0x12");
  await page.locator("[data-wl-remove]").first().press("Enter");
  await account("listWallets");
  let s = await see();
  ok(say("other news about the account leaves the page as it is"), s.asking === 1 && s.rows === 2 && s.typed === "0x12", s);
  await account("signOut");
  s = await see();
  ok(say("signing out: the page asks to sign in"), s.signIn && !s.list && !s.unavailable && s.rows === 0 && s.count === "" && s.typed === "", s);
  who = "u2";
  await account("refresh");
  s = await until((v) => v.rows && v.count);
  ok(say("signing in: the list is read again"), s.list && !s.signIn && s.rows === 1 && s.first === "0x3333\u20263333" && s.count === "1 of 5 watched", s);
  ended = true;
  await page.reload();
  s = await until((v) => v.signIn);
  ended = false;
  await account("refresh");
  const again = await until((v) => v.rows);
  ok(say("a session that ended and was renewed: the list comes back"), s.signIn && !s.list && again.list && !again.signIn && again.rows === 1, { s, again });
  let late;
  held = new Promise((r) => { late = r; });
  await page.reload();
  await page.evaluate(() => window.DefiAuth.init().then(() => {}));
  await account("signOut");
  late(); await page.waitForTimeout(200);
  s = await see();
  ok(say("an answer that comes after signing out changes nothing"), s.signIn && !s.list && s.rows === 0, s);
  ok(say("signing in and out: no page errors"), errors.length === 0, errors);
  await ctx.close();
}

// The wallet overview itself (/dashboard/), with the four #138 fixtures served
// as stubbed API answers: slow, 2 of 5 chains failed, all chains failed, and a
// verified empty wallet. Each stat card ends on a figure or a state in words,
// never the placeholder dash, and an outage never prints $0 or a score.
const OV_WALLET = "0x2222222222222222222222222222222222222222";
const CHAINS = ["Ethereum", "Arbitrum", "Polygon", "Base", "Optimism"];
function overviewApi(fixture) {
  return async (u, route) => {
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const p = u.pathname;
    if (p === "/api/auth/me") return json({ success: true, user: { id: 1, primary_wallet: OV_WALLET }, subscription: { tier: "pro" } });
    if (p === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: OV_WALLET, is_primary: 1 }] });
    if (fixture === "session_ended") return json({ success: false, error: "unauthenticated" }, 401);
    if (fixture === "access_denied" && p === "/api/portfolio") return json({ success: false, error: "forbidden" }, 403);
    if (fixture === "history_ended" && p.includes("/history")) return json({ success: false, error: "unauthenticated" }, 401);
    if (p === "/api/quota") return json({ tier: "pro", quotas: { "watchlist.size": { used: 2, limit: 25 } } });
    if (p === "/api/wallet-score") {
      if (fixture === "unavailable" || fixture === "score_down") return json({ success: false, error: "upstream" }, 503);
      if (fixture === "empty") return json({ success: true, wallet: OV_WALLET, scored: false, score: null, factors: {} });
      return json({ success: true, wallet: OV_WALLET, scored: true, score: 701, factors: {}, coverage: 0.6 });
    }
    if (p === "/api/portfolio") {
      if (fixture === "slow") await new Promise((r) => setTimeout(r, 1500));
      const failed = fixture === "partial" ? 2 : fixture === "unavailable" ? 5 : 0;
      const chains = CHAINS.map((name, i) => (i < failed
        ? { chainName: name, error: "rpc timeout", tokens: [] }
        : { chainName: name, tokens: fixture === "empty" ? [] : [{}], total_value_usd: fixture === "empty" ? 0 : 500 }));
      const positions = fixture === "empty" || fixture === "unavailable" ? [] : [{ name: "Aave V3", chain: "ethereum", value_usd: 1500 }];
      return json({ wallet: OV_WALLET, fiat: "USD", portfolioFiat: fixture === "empty" || fixture === "unavailable" ? 0 : 1500,
        positions, chains });
    }
    // score_down: the chain reads succeed, so a browser formula would have had
    // everything it needed to print a number. It must not (S21).
    if (p === "/api/onchain/snapshot" && fixture === "score_down") {
      return json({ success: true, snapshots: [{ chain: "ethereum", chainName: "Ethereum", txCount: 240 }, { chain: "arbitrum", chainName: "Arbitrum", txCount: 35 }],
        positions: [{ name: "ETH", chain: "Ethereum", chainId: "ethereum", amount: "1.2", symbol: "ETH", price_usd: 1250, value_usd: 1500 }] });
    }
    if (p === "/api/alerts/deliveries") {
      if (fixture === "unavailable") return json({ success: false }, 503);
      return json({ success: true, deliveries: [] });
    }
    return json({ success: false, error: "stubbed" }, 404);
  };
}

// Another wallet chosen on the Overview: nothing of the first one stays under the
// new address, and the score does not wait for the balances or fail with them.
async function overviewWallets(browser, base) {
  const SECOND = "0x" + "33".repeat(20), rest = overviewApi("full");
  let hold = null, down = false;
  const scores = [];
  const { ctx, page, errors } = await H.newPage(browser, base, { width: 1280, height: 800, api: async (u, route) => {
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const second = u.href.toLowerCase().includes(SECOND);
    if (u.pathname === "/api/wallet-score") { scores.push(u.href); return json({ success: true, wallet: second ? SECOND : OV_WALLET, scored: true, score: second ? 642 : 701, factors: {}, coverage: 0.6 }); }
    if (u.pathname === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: OV_WALLET, is_primary: 1 }, { wallet_address: SECOND }] });
    if (u.pathname.endsWith("/history")) return json({ success: true, history: [{ score: second ? 611 : 688, computed_at: "2026-12-01T00:00:00Z" }, { score: second ? 642 : 701, computed_at: "2026-12-02T00:00:00Z" }] });
    if (u.pathname !== "/api/portfolio") return rest(u, route);
    if (hold) await hold;
    if (down) return json({ success: false, error: "upstream" }, 503);
    const value = second ? 90 : 1500;
    return json({ wallet: second ? SECOND : OV_WALLET, fiat: "USD", portfolioFiat: value, activeChains: 1, totalTokens: 1, chains: CHAINS.map((name) => ({ chainName: name, tokens: [{}], total_value_usd: value / 5 })),
      positions: [{ name: second ? "Second token" : "First token", symbol: second ? "TWO" : "ONE", chain: "ethereum", amount: 1, value_usd: value }] });
  } });
  await ctx.addInitScript((wallet) => {
    if (!localStorage.getItem("defi.wallet")) localStorage.setItem("defi.wallet", wallet);
    localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
  }, OV_WALLET);
  const shown = () => page.evaluate(() => ({ score: (document.querySelector("#score-mini-circle .defi-cred__score") || {}).textContent || "", all: ["defi-home-score", "defi-home-grid"].map((id) => document.getElementById(id).innerText).join(" ").replace(/\s+/g, " ") }));
  const until = async (test) => { let v; for (let i = 0; i < 50; i++) { v = await shown(); if (test(v)) return v; await page.waitForTimeout(100); } return v; };
  const settled = (v) => !/Loading/.test(v.all) && /snapshots?;|lowest/.test(v.all);
  await page.goto(base + "/dashboard/");
  let v = await until((x) => /First token|ONE/.test(x.all) && settled(x));
  ok("overview, one wallet: its score, balances, holdings and history", v.score === "701" && /\$1,500/.test(v.all) && /688/.test(v.all), v);

  let go; hold = new Promise((r) => { go = r; });
  await page.evaluate((w) => window.DefiState.setWallet(w), SECOND);
  v = await until((x) => x.score === "642");
  ok("overview, another wallet: its score is there before its balances are", v.score === "642" && /Loading/.test(v.all), v);
  ok("overview, another wallet: and nothing of the first one is left", !/701|688|1,500|First token|ONE/.test(v.all), v.all);
  go(); hold = null;
  v = await until((x) => /Second token|TWO/.test(x.all) && settled(x));
  ok("overview, another wallet: then its own balances, holdings and history", v.score === "642" && /\$90/.test(v.all) && /611/.test(v.all) && !/688|1,500|First token/.test(v.all), v.all);
  const before = scores.length;
  await page.click("#score-refresh-btn");
  await page.waitForTimeout(300);
  ok("overview, another wallet: Refresh still reads the score again", scores.length === before + 1 && scores[before].toLowerCase().includes(SECOND), scores.slice(before));

  await page.setViewportSize({ width: 768, height: 900 });
  const title = await page.evaluate(() => Math.round(document.querySelector(".defi-topbar__title").getBoundingClientRect().width));
  ok("overview at 768px: the page title keeps its room in the bar", title > 200, title);

  // No balances from us, and the script that would read them in the browser did not load.
  await page.setViewportSize({ width: 1280, height: 800 });
  await ctx.route("**/defi-onchain.js*", (route) => route.abort());
  down = true;
  await page.reload();
  v = await until((x) => x.score && !/Loading/.test(x.all));
  ok("overview, balances could not be read: the score stays, and the cards say Unavailable", v.score === "642" && /Unavailable/.test(v.all) && !/could not be loaded/.test(v.all), v);
  await ctx.addInitScript(() => { let api; Object.defineProperty(window, "DefiAPI", { get: () => api, set: (x) => { x.getScore = async () => { throw new Error("synthetic"); }; api = x; } }); });
  await page.reload();
  v = await until((x) => /could not be loaded/.test(x.all));
  ok("overview, the score itself could not be read: the card says so and what to do", v.score === "\u2014" && /The score could not be loaded\. Press Refresh to try again\./.test(v.all) && !/Loading/.test(v.all), v);
  ok("overview, two wallets: no page errors", errors.length === 0, errors);
  await ctx.close();
}

// The dashboard before it knows who is there, and for somebody signed out. The
// answer of the session check is held back, refused, or fails.
const GATED = [["/dashboard/", "#defi-home-empty"], ["/dashboard/score/", "#score-empty"], ["/dashboard/portfolio/", "#port-empty"], ["/dashboard/watchlist/", "#wl-signin-required"], ["/dashboard/alerts/", "#alerts-signin-required"]];
async function signedOutPages(browser, base, vp) {
  const NOBODY = [401, { success: false, error: "unauthenticated" }];
  const member = (wallet) => [200, { success: true, user: { id: 1, email: "member@example.test", primary_wallet: wallet }, subscription: { tier: "free" } }];
  const visit = async (path, session, { stored = null, late = null } = {}) => {
    const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: async (u, route) => {
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      const [status, body] = await session.me;
      const linked = status === 200 && body.user.primary_wallet;
      if (u.pathname === "/api/auth/me") return json(status, body);
      if (u.pathname === "/api/wallets") return json(200, { success: true, wallets: linked ? [{ wallet_address: linked, is_primary: 1 }] : [] });
      if (u.pathname === "/api/watched-wallets") return status === 200 ? json(200, { success: true, count: 0, entries: [] }) : json(status, body);
      return json(status === 200 ? 404 : status, { success: false, error: "stubbed" });
    } });
    if (late) await page.route(late, async (route) => { await page.waitForFunction(() => window.DefiAuth && window.DefiAuth.snapshot().ready); await route.fallback(); });
    await ctx.addInitScript((wallet) => {
      localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
      if (wallet) localStorage.setItem("defi.wallet", wallet);
      // Whether anything asked for a sign-in, at any time.
      window.__asked = false;
      const look = () => { if ([...document.querySelectorAll("[data-gate-signin]")].some((e) => e.getClientRects().length)) window.__asked = true; requestAnimationFrame(look); };
      look();
    }, stored);
    await page.goto(base + path, { waitUntil: "domcontentloaded" });
    return { ctx, page, errors };
  };
  const look = (page, block) => page.evaluate((sel) => {
    const on = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    const b = document.querySelector(sel), link = b.querySelector("[data-gate-signin]"), box = link.getBoundingClientRect();
    return { shown: on(b), text: on(b) ? b.innerText.replace(/\s+/g, " ").trim() : "", skeleton: on(b.querySelector(".defi-gate__skeleton")), href: on(link) ? link.getAttribute("href") : null, tall: box.height,
      status: document.querySelector("#defi-wallet-status").textContent, menu: on(document.querySelector("#defi-wallet-picker-toggle")) ? document.querySelector("#defi-wallet-picker-toggle").textContent : null, button: on(document.querySelector("#defi-connect-btn")) ? document.querySelector("#defi-connect-btn").textContent : null,
      scan: on(document.querySelector("#defi-scan-btn")), watchlist: on(document.querySelector("#defi-watchlist")), wallet: window.DefiState.wallet, asked: window.__asked,
      wide: document.documentElement.scrollWidth > innerWidth, main: document.querySelector("#defi-main").innerText };
  }, block);
  const until = (page, status) => page.waitForFunction((s) => document.querySelector("#defi-wallet-status").textContent === s, status, { timeout: 5000 }).catch(() => {});
  const n = (path, what) => `${vp.name} ${path}, ${what}`;

  for (const [path, block] of GATED) {
    // Nothing is known until the check answers; then nobody is signed in.
    let answer;
    const session = { me: new Promise((r) => { answer = r; }) };
    let { ctx, page, errors } = await visit(path, session);
    await page.waitForTimeout(400);
    let v = await look(page, block);
    ok(n(path, "session not known yet: a skeleton, no request to sign in"), v.shown && v.skeleton && !v.href && !v.button && !v.scan && /^Checking session/.test(v.status), v);
    answer(NOBODY);
    await until(page, "Not signed in");
    v = await look(page, block);
    ok(n(path, "signed out: what the page shows, and Sign in with the way back"), v.shown && !v.skeleton && v.href === "/account/?next=" + encodeURIComponent(path) && v.tall >= 44 && v.text.length > 80 && v.button === "Sign in", v);
    ok(n(path, "signed out: no Scan, no Watchlist card, and nothing says Connect"), !v.scan && !v.watchlist && !/connect/i.test(v.main) && !v.wide, v);
    if (path === "/dashboard/") ok(n(path, "signed out: the score on show is marked as a sample"), /742.*Sample\. Not the score of a real wallet\./.test(v.text) && /Check the score of any address/.test(v.text), v.text);
    ok(n(path, "signed out: no page errors"), errors.length === 0, errors);
    await ctx.close();

    // A failed check is not "signed out": the wallet stays, and Try again works.
    const failing = { me: [503, { success: false, error: "unavailable" }] };
    // On one page the check fails before the script that holds the wallet has run.
    ({ ctx, page, errors } = await visit(path, failing, { stored: OV_WALLET, late: path === "/dashboard/portfolio/" ? "**/assets/js/dashboard.js*" : null }));
    await until(page, "Sign-in not checked");
    v = await look(page, block);
    ok(n(path, "check failed: says so, offers it again and keeps the wallet"), v.status === "Sign-in not checked" && v.button === "Try again" && v.wallet === OV_WALLET && !v.asked && !v.scan, v);
    if (path === "/dashboard/alerts/") ok(n(path, "check failed: the page says so too"), /could not be checked/.test(v.text) && /Try again/.test(v.text) && !v.href, v);
    failing.me = member(OV_WALLET);
    await page.click(path === "/dashboard/alerts/" ? "[data-gate-retry]" : "#defi-connect-btn");
    await page.waitForFunction(() => document.querySelector("#defi-wallet-picker-toggle").textContent.startsWith("0x"), null, { timeout: 5000 }).catch(() => {});
    v = await look(page, block);
    ok(n(path, "check failed: Try again brings the session back"), v.button === null && /^0x2222/.test(v.menu) && v.wallet === OV_WALLET && !v.shown && !v.asked, v);
    await ctx.close();

    // Signed in: never a request to sign in, not even for a moment.
    ({ ctx, page, errors } = await visit(path, { me: member(null) }));
    await page.waitForFunction(() => document.querySelector("#defi-wallet-picker-toggle").textContent === "No wallet linked", null, { timeout: 5000 }).catch(() => {});
    v = await look(page, block);
    const needsWallet = !/watchlist|alerts/.test(path);
    ok(n(path, "signed in without a wallet: Link a wallet, never Sign in"), !v.asked && v.button === "Link a wallet" && v.shown === needsWallet && (!needsWallet || (/You are signed in, but no wallet is linked/.test(v.text) && await page.locator(block + " [data-link-wallet]").isVisible())), v);
    await ctx.close();
  }
}

// The Watchlist card of the Overview takes a pasted contract address and answers in place.
async function overviewWatchlist(browser, base) {
  const T = "0x" + "11".repeat(20), saved = [];
  let list = 200;
  const { ctx, page, errors } = await H.newPage(browser, base, { width: 390, height: 844, api: (u, route) => {
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname === "/api/auth/me") return json({ success: true, user: { id: 1, primary_wallet: OV_WALLET }, subscription: { tier: "free" } });
    if (u.pathname === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: OV_WALLET, is_primary: 1 }] });
    if (u.pathname.startsWith("/api/watchlist/")) {
      if (route.request().method() === "PUT") saved.push(route.request().postDataJSON().items);
      return list === 200 ? json({ success: true, items: saved[saved.length - 1] || [] }) : json({ success: false, error: "internal_error" }, list);
    }
    return json({ success: false, error: "stubbed" }, 404);
  } });
  await ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
  await page.goto(base + "/dashboard/");
  await page.waitForSelector("#defi-wl-token");
  const read = () => page.evaluate(() => ({ error: document.querySelector("#defi-wl-error").textContent, focus: document.activeElement.id, invalid: document.querySelector("#defi-wl-token").getAttribute("aria-invalid"), text: document.querySelector("#defi-watchlist").innerText.replace(/\s+/g, " ") }));
  await page.fill("#defi-wl-token", "0x1234");
  await page.click("#defi-watchlist button[type=submit]");
  let v = await read();
  ok("overview watchlist: a wrong address is refused beside the field, and nothing is saved", /not a contract address, so nothing was added/.test(v.error) && v.invalid === "true" && v.focus === "defi-wl-token" && !saved.length, v);
  await page.fill("#defi-wl-token", T);
  await page.press("#defi-wl-token", "Enter");
  await page.waitForTimeout(200);
  v = await read();
  ok("overview watchlist: a pasted address is a token on Ethereum", saved.length === 1 && saved[0][0].item === "ethereum:" + T && v.focus === "defi-wl-token" && /Saved to your account \u00b7 1 item\b/.test(v.text) && !v.error, { v, saved });
  await page.fill("#defi-wl-token", "ethereum:" + T);
  await page.press("#defi-wl-token", "Enter");
  v = await read();
  ok("overview watchlist: the same token is not added twice, and that is said", saved.length === 1 && /already on your list/.test(v.error), v);
  await page.click("[data-remove]");
  await page.waitForTimeout(200);
  v = await read();
  ok("overview watchlist: after Remove the focus stays in the card", saved.length === 2 && !saved[1].length && v.focus === "defi-wl-protocol", v);
  list = 503;
  await page.reload();
  await page.waitForSelector("#defi-wl-token");
  v = await read();
  ok("overview watchlist: without the account the list is said to be in this browser", /saved in this browser only/.test(v.text) && !/backend|DeFiLlama|slug/i.test(v.text), v.text);
  ok("overview watchlist: no page errors", errors.length === 0, errors);

  // The market figures come from other services: here none of them answers, then all do.
  const cards = () => page.locator("#data-aggregation-container").innerText().then((t) => t.replace(/\s+/g, " "));
  await page.waitForSelector("[data-dataagg-retry]");
  const failed = await cards();
  ok("overview market figures: no answer is said in words, with Try again on each card", (failed.match(/did not answer, so these figures could not be loaded/g) || []).length === 3 && !/failed to fetch|HTTP|TypeError/i.test(failed) && await page.locator("[data-dataagg-retry]").count() === 3, failed);
  const cors = { "access-control-allow-origin": "*" };
  await page.route("https://api.llama.fi/**", (route) => route.fulfill({ headers: cors, json: /protocols$/.test(route.request().url()) ? [{ name: "Example Lend", tvl: 5e9, category: "Lending" }] : { currentChainTvls: { Ethereum: 1e9 } } }));
  await page.route("https://api.coingecko.com/**", (route) => route.fulfill({ headers: cors, json: { bitcoin: { usd: 100 }, ethereum: { usd: 10 }, "usd-coin": { usd: 1 } } }));
  await page.locator("[data-dataagg-retry]").first().press("Enter");
  await page.waitForFunction(() => /Example Lend/.test(document.querySelector("#data-aggregation-container").innerText), null, { timeout: 5000 }).catch(() => {});
  ok("overview market figures: Try again reads them, and the focus stays there", /Example Lend/.test(await cards()) && await page.evaluate(() => document.activeElement.id === "data-aggregation-container"), await cards());
  await ctx.close();
}

// What the cards of the Overview count, and what the pillars do when pressed.
async function overviewCards(browser, base, vp) {
  const DAY = 86400000, now = Date.now(), T = "0x" + "11".repeat(20);
  const chain = (name, tokens, total, error) => ({ chain: name.toLowerCase(), chainName: name, tokens: Array(tokens).fill({}), totalFiat: total, errors: error ? [{ source: "erc20", message: "alchemy HTTP 429" }] : null });
  const token = (name, value) => ({ name, symbol: name, chain: "Ethereum", chainId: "ethereum", amount: 2, contract: T, price_usd: value && value / 2, value_usd: value });
  const PILLARS = { loan_reliability: [0.35, 85], portfolio_health: [0.25, 100], liquidity_provision: [0.15, 50], governance: [0.1, 55], account_age: [0.15, 80] };
  const score = { success: true, wallet: OV_WALLET, scored: true, score: 819, raw_h_s: 79.75, coverage: 1, model: "2026.11", timestamp: "2026-12-20T10:00:00.000Z", adjustments: [{ name: "aave_safe_lender", delta: 50, reason: "a" }, { name: "multichain_user", delta: 30, reason: "b" }],
    pillars: Object.fromEntries(Object.entries(PILLARS).map(([k, [weight, value]]) => [k, { weight, value, real: true, rationale: k }])) };
  const at = (days, rule, ms = 0) => ({ id: rule + days + ms, rule_id: rule, status: "sent", fired_at: now - days * DAY + ms });
  const full = { chains: [chain("Ethereum", 2, 90), chain("Base", 1, 10)], positions: [token("AAA", 90), token("BBB", null), token("CCC", 10)], portfolioFiat: 100, unpricedCount: 1 };
  const visit = async ({ tier = "pro", portfolio = full, deliveries = [], days = 30, history = true, scored = score, scoreStatus = 200 }) => {
    const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: (u, route) => {
      const json = (body, status = 200, headers = {}) => route.fulfill({ status, headers, contentType: "application/json", body: JSON.stringify(body) }), p = u.pathname;
      if (p === "/api/auth/me") return json({ success: true, user: { id: 1, primary_wallet: OV_WALLET }, subscription: { tier } });
      if (p === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: OV_WALLET, is_primary: 1 }] });
      if (p === "/api/wallet-score") return json(scoreStatus === 200 ? scored : { success: false, error: "Rate limit exceeded. Try again shortly." }, scoreStatus, { "Retry-After": "120" });
      if (p === "/api/portfolio") return json({ success: true, fiat: "USD", ...portfolio });
      if (p === "/api/alerts/deliveries") return deliveries ? json({ success: true, deliveries }) : json({ success: false, error: "internal_error" }, 500);
      if (p.endsWith("/history")) return history ? json({ success: true, tier, days_applied: days, tier_cap_days: days, history: [1, 2].map((d) => ({ score: 700 + d, computed_at: now - d * DAY })) }) : json({ success: false }, 503);
      return json({ success: false, error: "stubbed" }, 404);
    } });
    await ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
    await page.goto(base + "/dashboard/");
    await page.waitForFunction(() => document.getElementById("stat-value-meta") && document.getElementById("stat-value-meta").textContent && !document.getElementById("home-stats").hasAttribute("aria-busy"), null, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(300);
    const read = await page.evaluate(() => {
      const t = (id) => (document.getElementById(id).innerText || "").replace(/\s+/g, " ").trim();
      return Object.fromEntries(["stat-value", "stat-value-meta", "stat-positions", "stat-positions-meta", "stat-alerts", "stat-alerts-meta", "score-trend-title", "score-trend-note", "score-headline", "score-mini-meta", "score-contribs", "home-status", "defi-portfolio-status"].map((id) => [id, t(id)]));
    });
    return { ctx, page, errors, read };
  };
  const n = (s) => `${vp.name} overview cards, ${s}`;

  // Two channels of one alert are one alert; the one of last month does not count.
  let v = await visit({ deliveries: [at(1, "a"), at(1, "a", 900), at(2, "a"), at(3, "b"), at(30, "b")] });
  ok(n("Pro: alerts that fired in the last 7 days"), v.read["stat-alerts"] === "3" && v.read["stat-alerts-meta"] === "in the last 7 days", v.read);
  ok(n("tokens held, with what is not in the value"), v.read["stat-positions"] === "3" && /counted on each chain/.test(v.read["stat-positions-meta"]) && /^\$100/.test(v.read["stat-value"]) && v.read["stat-value-meta"] === "across 2 chains \u00b7 1 token without a price not counted", v.read);
  ok(n("the trend is titled with the days it covers"), /^score trend \u00b7 last 30 days$/i.test(v.read["score-trend-title"]), v.read["score-trend-title"]);
  ok(n("points stand beside their maximum, and one line leads to the score"), /29\.75 \/ 35 pts/.test(v.read["score-contribs"]) && /25 \/ 25 pts/.test(v.read["score-contribs"]) && v.read["score-contribs"].includes("79.75 / 100 maps to 739 on the 300\u2013850 scale; +80 in bonuses = 819. See every step on My Score"), v.read["score-contribs"]);
  const { page } = v;
  // Nothing of the top bar or the pillars may depend on the styles that come with a breakdown.
  const styled = await page.evaluate(() => { const css = (sel, k) => getComputedStyle(document.querySelector(sel))[k];
    return { late: [...document.styleSheets].some((x) => /score-breakdown/.test(x.href || "")), meter: css("#defi-quota-widget", "borderTopWidth"), pillar: css("#score-contribs [data-factor-name]", "cursor") }; });
  ok(n("the allowance meter and the pillars are styled before a breakdown opens"), !styled.late && styled.meter === "1px" && styled.pillar === "pointer", styled);
  const cut = await page.evaluate(() => { const card = document.querySelector(".defi-cred"), svg = card.querySelector("svg").getBoundingClientRect(), ring = [...card.querySelectorAll("svg text")].map((t) => t.getBoundingClientRect());
    return { top: Math.round(Math.min(...ring.map((r) => r.top)) - svg.top), under: Math.round(svg.bottom - Math.max(...ring.map((r) => r.bottom))) }; });
  ok(n("every label of the gauge is inside it, with no empty space below"), cut.top >= 0 && cut.under >= 0 && cut.under < 12, cut);
  // A pillar opens once per press: mouse, Enter and Space, also with the key held.
  const isOpen = () => page.evaluate(() => { const m = document.getElementById("defi-breakdown-modal"); return !!m && m.classList.contains("is-open"); });
  const row = page.locator("#score-contribs [data-factor-name]").nth(1);
  for (const [how, press] of [["a click", () => row.click()], ["Enter", async () => { await row.focus(); await page.keyboard.press("Enter"); }], ["Space", async () => { await row.focus(); await page.keyboard.press(" "); }],
    ["a held Enter", async () => { await row.focus(); for (let i = 0; i < 4; i++) await page.keyboard.down("Enter"); await page.keyboard.up("Enter"); }]]) {
    await press();
    await page.waitForFunction(() => document.querySelector("#defi-breakdown-modal.is-open"), null, { timeout: 5000 }).catch(() => {});
    const m = await page.evaluate(() => { const d = document.getElementById("defi-breakdown-modal"); return { text: d ? d.innerText : "", inside: !!d && d.contains(document.activeElement), label: d && document.getElementById(d.getAttribute("aria-labelledby")).textContent }; });
    ok(n(`a pillar opens its breakdown with ${how}`), await isOpen() && m.inside && /^Portfolio health/.test(m.label) && /Score as of 2026-12-20/.test(m.text) && /model 2026\.11/.test(m.text), m);
    await page.keyboard.press("Tab"); await page.keyboard.press("Tab"); await page.keyboard.press("Tab");
    ok(n(`${how}: Tab stays in it, and Escape gives the focus back`), await page.evaluate(() => document.getElementById("defi-breakdown-modal").contains(document.activeElement)) &&
      (await page.keyboard.press("Escape"), !(await isOpen())) && await row.evaluate((e) => e === document.activeElement));
  }
  ok(n("no page errors"), v.errors.length === 0, v.errors);
  await v.ctx.close();

  v = await visit({ tier: "free", days: 7 });
  const link = await v.page.locator("#stat-alerts a").getAttribute("href");
  ok(n("Free: alerts are part of Pro, with the way there"), v.read["stat-alerts"] === "Alerts are part of Pro" && link === "/dashboard/alerts/" && !/could not/.test(v.read["stat-alerts-meta"]), v.read);
  ok(n("Free: the trend says 7 days"), /last 7 days$/i.test(v.read["score-trend-title"]), v.read["score-trend-title"]);
  await v.ctx.close();

  v = await visit({ deliveries: null, history: false, portfolio: { chains: [chain("Ethereum", 2, 0), chain("Base", 0, 0)], positions: [token("AAA", null), token("BBB", null)], portfolioFiat: 0, unpricedCount: 2 } });
  ok(n("tokens without any price: no $0, and why"), !/\$/.test(v.read["stat-value"]) && v.read["stat-value-meta"] === "We found 2 tokens but no price, so there is no value to show" && v.read["stat-positions"] === "2", v.read);
  ok(n("alerts and history that were not read say so"), /Unavailable/.test(v.read["stat-alerts"]) && v.read["stat-alerts-meta"] === "Your alerts could not be read" && /could not be read just now/.test(v.read["score-trend-note"]) && !/No score history/.test(v.read["score-trend-note"]), v.read);
  await v.ctx.close();

  v = await visit({ portfolio: { chains: [chain("Ethereum", 0, 0, true), chain("Base", 0, 0)], positions: [], portfolioFiat: 0 }, scoreStatus: 429 });
  ok(n("nothing found while a chain is missing: neither $0 nor 0 tokens"), !/\$|\b0\b/.test(v.read["stat-value"] + v.read["stat-positions"]) && /not known/.test(v.read["stat-value-meta"]), v.read);
  ok(n("the scan card names the chain and no provider"), /Ethereum Could not be read/.test(v.read["defi-portfolio-status"]) && /1 chain could not be read in full/.test(v.read["defi-portfolio-status"]) && !/alchemy|HTTP|429|chain\(s\)/i.test(await v.page.locator("#defi-portfolio-status").innerHTML()), v.read["defi-portfolio-status"]);
  ok(n("too many requests: says so and how long to wait"), /^Too many requests for now/.test(v.read["score-headline"]) && /Wait 2 minutes, then try again/.test(v.read["score-mini-meta"]), v.read);
  await v.ctx.close();
}

async function overview(browser, base, vp) {
  // score_down (S21): only /api/wallet-score fails; the portfolio reads succeed.
  // The browser used to build a "Preliminary" 300–850 number from those reads;
  // since the owner decision of 2026-12-18 it shows the score as unavailable.
  for (const fixture of ["slow", "partial", "unavailable", "empty", "score_down", "session_ended", "access_denied", "history_ended"]) {
    const { ctx, page, errors } = await H.newPage(browser, base, { ...vp, api: overviewApi(fixture) });
    await ctx.addInitScript((wallet) => {
      localStorage.setItem("defi.wallet", wallet);
      localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
      window.__busy = [];
      new MutationObserver((ms) => {
        for (const m of ms) if (m.target.id === "home-stats") window.__busy.push(m.target.getAttribute("aria-busy"));
      }).observe(document, { attributes: true, attributeFilter: ["aria-busy"], subtree: true });
    }, OV_WALLET);
    await page.goto(base + "/dashboard/");
    await page.waitForFunction(() => {
      const g = document.getElementById("home-stats");
      return g && window.__busy.includes("true") && g.getAttribute("aria-busy") == null &&
        document.getElementById("stat-value").getAttribute("data-state") !== "loading";
    }, null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const card = (id) => { const el = document.getElementById(id); return { text: el.textContent.trim(), state: el.getAttribute("data-state") }; };
      const ids = ["stat-value", "stat-positions", "stat-alerts", "stat-watched"];
      return {
        busy: window.__busy.slice(), busyNow: document.getElementById("home-stats") ? document.getElementById("home-stats").getAttribute("aria-busy") : "missing",
        cards: Object.fromEntries(ids.map((id) => [id, card(id)])),
        grid: ["defi-home-score", "defi-home-grid"].map((id) => document.getElementById(id).innerText).join("\n"),
        head: (document.getElementById("score-headline") || {}).textContent || "",
        band: (document.getElementById("stat-band") || {}).textContent || "",
        gaugeValue: (document.querySelector("#score-mini-circle .defi-cred__score") || {}).textContent || "",
      };
    });
    const c = r.cards;
    const dash = Object.entries(c).filter(([, v]) => v.text === "—" || v.text === "");
    ok(`${vp.name} overview ${fixture}: stats region is aria-busy while loading, then cleared`,
      r.busy[0] === "true" && r.busyNow == null, r.busy);
    ok(`${vp.name} overview ${fixture}: no stat card is left on a bare dash`, dash.length === 0, c);
    if (fixture === "partial") {
      ok(`${vp.name} overview partial: value reads Partial with '2 of 5 chains unavailable'`,
        c["stat-value"].state === "partial" && /2 of 5 chains unavailable/.test(c["stat-value"].text), c["stat-value"]);
    }
    if (fixture === "unavailable") {
      ok(`${vp.name} overview unavailable: value, positions and alerts read Unavailable`,
        ["stat-value", "stat-positions", "stat-alerts"].every((k) => c[k].state === "unavailable" && /Unavailable/.test(c[k].text)), c);
      ok(`${vp.name} overview unavailable: no $ amount on the stat cards`,
        !/\$\s?\d/.test(Object.values(c).map((v) => v.text).join(" ")), c);
      ok(`${vp.name} overview unavailable: the credential says Unavailable, not 'no activity', and shows no score`,
        /Score unavailable/.test(r.head) && /Unavailable/.test(r.band) && !/no on-chain activity/i.test(r.grid) && !/\d/.test(r.gaugeValue),
        { head: r.head, band: r.band, gauge: r.gaugeValue });
    }
    if (fixture === "score_down") {
      ok(`${vp.name} overview score_down: the credential says Score unavailable and shows no number, band or 'preliminary'`,
        /Score unavailable/.test(r.head) && /Unavailable/.test(r.band) && !/preliminary/i.test(r.band) && !/\d/.test(r.gaugeValue) &&
        !/Excellent|Good|Fair|Poor/.test(r.band),
        { head: r.head, band: r.band, gauge: r.gaugeValue });
      ok(`${vp.name} overview score_down: holdings still show (only the score is unavailable)`,
        c["stat-value"].state !== "unavailable", c["stat-value"]);
    }
    if (["session_ended", "history_ended", "access_denied"].includes(fixture)) {
      const ended = fixture !== "access_denied";
      const label = ended ? /Session ended/i : /Access denied/i;
      ok(`${vp.name} overview ${fixture}: credential distinguishes refusal from upstream failure and contains no score`,
        label.test(r.head) && label.test(r.band) && !/\d/.test(r.gaugeValue), { head: r.head, band: r.band, gauge: r.gaugeValue });
      ok(`${vp.name} overview ${fixture}: all financial/count cards abstain, no stale numbers or empty-wallet claim`,
        Object.values(c).every((v) => v.state === (ended ? "signed-out" : "unavailable") && label.test(v.text) && !/\d/.test(v.text)) &&
        !/\$\s?\d|no score yet|No score snapshots yet|Aave V3/i.test(r.grid), c);
    }
    if (fixture === "empty") {
      ok(`${vp.name} overview verified empty: value reads No holdings`,
        c["stat-value"].state === "no-holdings" && /No holdings/.test(c["stat-value"].text), c["stat-value"]);
    }
    ok(`${vp.name} overview ${fixture}: no page errors`, errors.length === 0, errors);
    await ctx.close();
  }
}

(async () => {
  H.requireBuilt("dashboard/states-gallery/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);
  try {
    for (const vp of [
      { name: "390px", width: 390, height: 844 },
      { name: "1280px", width: 1280, height: 800 },
      // 200% zoom on a 1280px window lays out like a 640px viewport at 2x.
      { name: "200% zoom", width: 640, height: 400, deviceScaleFactor: 2 },
    ]) {
      console.log(`\n${vp.name}`);
      await gallery(browser, base, vp);
      await watchedWallets(browser, base, vp);
      await invalidWatch(browser, base, vp);
      await watchlistChanges(browser, base, vp);
      await overview(browser, base, vp);
      await overviewCards(browser, base, vp);
      await signedOutPages(browser, base, vp);
    }
    console.log("\nwatched wallets, signing in and out");
    await watchlistAccount(browser, base);
    console.log("\nother wallets");
    await overviewWallets(browser, base);
    await overviewWatchlist(browser, base);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
