#!/usr/bin/env node
// Review queue page (#235), /admin/review-queue/, in a real Chromium at
// 1280px and 390px. The page talks to the real Worker over the node:sqlite D1
// shim with real sessions and roles, so a button that the server would refuse
// cannot pass here. Data is synthetic.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/review-queue-a11y.cjs
"use strict";
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("admin/review-queue/index.html");
const T = H.counter(), ok = T.check, HOUR = 3600_000, ORIGIN = "https://defiscoring.com";
const S = "ast_" + "1".repeat(26);

async function world() {
  const [{ D1 }, worker, { signSessionToken }, { createItem }, { d1QueueStore }] = await Promise.all([import("./d1.mjs"), import("../worker/index.js"),
    import("../worker/lib/auth.js"), import("../worker/lib/review-queue.js"), import("../worker/lib/review-queue-producers.js")]);
  const db = new D1(path.resolve(__dirname, "../migrations")), sql = (s) => db.db.exec(s), t = Date.now();
  const env = { HEALTH_DB: db, SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", REVIEW_QUEUE_API_ENABLED: "true" };
  let n = 0;
  for (const [id, role] of [["steward", "data_steward"], ["second", "data_steward"], ["analyst", "analyst"], ["member", null]]) {
    const wallet = "0x" + String(++n).repeat(40);
    sql(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('${id}', '${wallet}', 1, 1);
      INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_${id}', '${id}', '${wallet}', ${t}, ${t + HOUR}, ${t})`);
    if (role) sql(`INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES ('ra_${id}', '${id}', '${role}', 'active', 'owner', 1, 'fixture')`);
  }
  const item = async (type, links = {}, due = t + HOUR, reason = "fixture reason") => {
    const { item: i } = createItem([], { type, subject_id: S, cause_ref: `c${++n}`, reason, source: "fixture", links, due_at: due }, t - (40 - n) * HOUR);
    await d1QueueStore(db).insertWithEntry(i, { item_id: i.id, action: "create", actor: "producer:fixture", at: i.created_at });
    return i.id;
  };
  const call = (who, method, url, headers = {}, body) => worker.default.fetch(new Request(ORIGIN + url, { method, body, headers: { origin: ORIGIN, cookie: "ds_session=" + signSessionToken("ses_" + who, "k"), ...headers } }), env, { waitUntil() {} });
  const w = { db, sql, item, call, who: "steward", override: null, posts: [], row: (id) => db.db.prepare("SELECT * FROM review_queue_items WHERE id = ?").get(id) };
  w.api = async (u, route) => {
    const q = route.request(), h = q.headers();
    if (q.method() === "POST") w.posts.push({ path: u.pathname, ifMatch: h["if-match"], body: q.postData() });
    if (w.override) { const o = w.override(q, u); if (o === "abort") return route.abort(); if (o) return route.fulfill({ status: o, contentType: "application/json", body: "{}" }); }
    const r = await w.call(w.who, q.method(), u.pathname + u.search, { ...(h["content-type"] ? { "content-type": h["content-type"] } : {}), ...(h["if-match"] ? { "if-match": h["if-match"] } : {}) }, q.postData() ?? undefined);
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
  };
  return w;
}
const seed = async () => {
  const w = await world();
  w.sql(`INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by) VALUES ('dec_new', 'asset', '${S}', '1', 'included', '[]', '{}', 4, 'job', 'run')`);
  w.ids = { due: await w.item("evidence_review_due", { evidence_id: "dec_old" }, Date.now() - HOUR), ovr: await w.item("override_expiring", { override_id: "ovr_a" }), model: await w.item("model_card_review_due"),
    markup: await w.item("correction_request", {}, null, '<img src=x onerror="window.hacked=1">') };
  return w;
};
const focused = (page) => page.evaluate(() => document.activeElement.id);
const heard = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById("queue-live").textContent), re.source, { timeout: 3000 }).then(() => true, () => false);
const key = async (page, sel, k = "Enter") => { await page.focus(sel); await page.keyboard.press(k); };

// WCAG contrast of every visible text node against the nearest opaque background.
const lowContrast = (page) => page.evaluate(() => {
  const rgb = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { v: m.slice(0, 3), a: m[3] ?? 1 }; };
  const lum = (v) => { const [r, g, b] = v.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const bad = [], walk = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const p = n.parentElement;
    if (!n.textContent.trim() || !p.getClientRects().length || p.disabled) continue;
    let b = p; while (b && rgb(getComputedStyle(b).backgroundColor).a < 1) b = b.parentElement;
    const f = lum(rgb(getComputedStyle(p).color).v), g = lum(b ? rgb(getComputedStyle(b).backgroundColor).v : [10, 10, 10]);
    const ratio = (Math.max(f, g) + 0.05) / (Math.min(f, g) + 0.05);
    if (ratio < 4.5) bad.push([n.textContent.trim().slice(0, 30), ratio.toFixed(2)]);
  }
  return bad;
});
const smallTargets = (page) => page.evaluate(() => [...document.querySelectorAll("main button, main select, main input, main textarea")].filter((b) => { const r = b.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map((b) => b.id || b.name || b.textContent));
const unnamed = (page) => page.evaluate(() => [...document.querySelectorAll("main button, main select, main input, main textarea")].filter((b) => !(b.getAttribute("aria-label") || b.labels?.length || b.textContent.trim())).length);

async function run(browser, base, vp) {
  const open = async (w) => { const p = await H.newPage(browser, base, { width: vp, height: 844, api: w.api }); await p.page.goto(base + "/admin/review-queue/"); await p.page.waitForSelector("#queue-title"); return p; };
  const n = (s) => `${vp}px ${s}`;

  /* who sees what */
  let w = await seed();
  for (const [who, setup, gate, re] of [["member", "", "403", /nothing here for this account/], ["steward", "UPDATE sessions SET expires_at = 1", "401", /Sign in again/], ["steward", "DROP TABLE review_queue_items", "503", /does not mean that it is empty/]]) {
    const x = await seed(); x.who = who; if (setup) x.sql(setup);
    const { ctx, page } = await open(x);
    const t = await page.textContent("main");
    ok(n(`${gate}: says so, with no item and no control that changes anything`), await page.getAttribute("[data-gate]", "data-gate") === gate && re.test(t) && !/ast_/.test(t) && !(await page.$("table, main form")), t);
    ok(n(`${gate}: contrast`), !(await lowContrast(page)).length, await lowContrast(page));
    await ctx.close();
  }
  w.who = "analyst";
  let { ctx, page, errors } = await open(w);
  ok(n("analyst: sees the items, is offered no action, and is told why"), (await page.$$("tr[data-item]")).length === 4 && (await page.$$('button[id^="claim-"], button[id^="resolve-"], button[id^="dismiss-"]')).length === 0 && /Your role cannot act/.test(await page.textContent("tbody")));
  await ctx.close();
  w.who = "steward";

  /* the list */
  ({ ctx, page, errors } = await open(w));
  ok(n("steward: actions only on the types the role may act on"), !!(await page.$(`#claim-${w.ids.due}`)) && !(await page.$(`#claim-${w.ids.model}`)) && !!(await page.$(`#history-${w.ids.model}`)));
  ok(n("overdue is said in words"), /Overdue/.test(await page.textContent(`tr[data-item="${w.ids.due}"]`)));
  ok(n("text from data is never markup"), (await page.$$("main img")).length === 0 && !(await page.evaluate(() => window.hacked)) && (await page.textContent(`tr[data-item="${w.ids.markup}"]`)).includes("<img"));
  ok(n("one h1, a caption, scoped headers"), (await page.$$("h1")).length === 1 && /4 items/.test(await page.textContent("caption")) && (await page.$$('tbody th[scope="row"]')).length === 4 && (await page.$$('thead th[scope="col"]')).length === 6);
  ok(n("no sideways scroll"), await H.horizontalOverflow(page) <= 0, await H.horizontalOverflow(page));
  ok(n("targets are at least 44px, and every control has a name"), !(await smallTargets(page)).length && await unnamed(page) === 0, await smallTargets(page));
  ok(n("contrast is at least 4.5:1"), !(await lowContrast(page)).length, await lowContrast(page));
  if (vp < 760) ok(n("stacked rows carry their column names"), await page.evaluate(() => getComputedStyle(document.querySelector('td[data-label="Due"]'), "::before").content) === '"Due"');
  await key(page, 'main form [name="overdue"]', "Space");
  await page.waitForFunction(() => /^1 item/.test(document.querySelector("caption")?.textContent));
  ok(n("a filter keeps the focus, shows that it is on, and announces the count"), await page.evaluate(() => document.activeElement.name === "overdue" && document.activeElement.getAttribute("aria-pressed") === "true") && await heard(page, /^1 item\./));
  await page.keyboard.press("Space");
  await page.waitForFunction(() => /^4 items/.test(document.querySelector("caption")?.textContent));
  await page.selectOption('main form [name="state"]', "resolved");
  await page.waitForSelector("[data-empty]");
  ok(n("no match is not the same as an empty queue"), /No item matches these filters/.test(await page.textContent("[data-empty]")));
  await page.selectOption('main form [name="state"]', "");
  await page.waitForSelector("table");

  /* claim, history, resolve */
  await key(page, `#claim-${w.ids.due}`);
  await page.waitForSelector(`#release-${w.ids.due}`);
  ok(n("claim by keyboard: saved, shown as yours, focus on the item, announced"), w.row(w.ids.due).state === "claimed" && /by you/.test(await page.textContent(`tr[data-item="${w.ids.due}"]`)) && await focused(page) === `item-${w.ids.due}` && await heard(page, /Claimed/));
  ok(n("the version shown is the version sent"), w.posts.at(-1).ifMatch === "1");
  await key(page, `#history-${w.ids.due}`);
  await page.waitForSelector('[data-panel="history"] ol');
  ok(n("history: who did what, focus stays on its button"), /claim, by steward \(data_steward\)/.test(await page.textContent("[data-panel] ol")) && await focused(page) === `history-${w.ids.due}`);
  await key(page, `#resolve-${w.ids.due}`);
  ok(n("resolve: the form opens on its first field"), await focused(page) === "f-kind");
  const sent = w.posts.length;
  await key(page, '[data-panel] button[type="submit"]');
  ok(n("resolve without a record: said in words, focus on the field, nothing sent"), /Choose the kind of record/.test(await page.textContent("#f-error")) && await focused(page) === "f-kind" && w.posts.length === sent);
  await page.selectOption("#f-kind", "inclusion_decision");
  await page.fill("#f-id", "dec_missing"); await page.fill("#f-reason", "checked the filing");
  await key(page, "#f-id");
  await page.waitForFunction(() => /No such record/.test(document.getElementById("f-error")?.textContent || ""));
  ok(n("a record that does not exist: refused by the server, and what was typed is kept"), await page.inputValue("#f-id") === "dec_missing" && await page.inputValue("#f-reason") === "checked the filing" && w.row(w.ids.due).state === "claimed" && await focused(page) === "f-id");
  ok(n("form: targets, contrast, no sideways scroll"), !(await smallTargets(page)).length && !(await lowContrast(page)).length && await H.horizontalOverflow(page) <= 0, [await smallTargets(page), await lowContrast(page)]);
  await page.fill("#f-id", "dec_new"); await key(page, "#f-id");
  await page.waitForFunction((id) => !document.querySelector(`tr[data-item="${id}"]`), w.ids.due);
  ok(n("with the new record: resolved, leaves the active list, focus on the heading, announced"), w.row(w.ids.due).state === "resolved" && await focused(page) === "queue-title" && await heard(page, /Resolved/));

  /* races, refusals and lost answers */
  await w.call("second", "POST", `/api/v1/review/items/${w.ids.ovr}/actions`, { "content-type": "application/json", "if-match": "1" }, '{"type":"claim"}');
  await key(page, `#claim-${w.ids.ovr}`);
  await page.waitForSelector("#queue-error");
  ok(n("someone else was first: said so, their name shown, focus on the message"), /changed this item first/.test(await page.textContent("#queue-error")) && /by second/.test(await page.textContent(`tr[data-item="${w.ids.ovr}"]`)) && await focused(page) === "queue-error" && !(await page.$(`#claim-${w.ids.ovr}`)));
  w.override = (q) => (q.method() === "POST" ? "abort" : null);
  await key(page, `#claim-${w.ids.markup}`);
  await page.waitForFunction(() => /not known whether/.test(document.getElementById("queue-error")?.textContent || ""));
  ok(n("no answer: it is not called a failure or a success"), /not known whether/.test(await page.textContent("#queue-error")));
  w.override = null;
  w.sql("UPDATE role_assignments SET status = 'revoked' WHERE principal_id = 'steward'");
  await key(page, `#claim-${w.ids.markup}`);
  await page.waitForSelector('[data-gate="403"]');
  ok(n("role revoked while the page was open: nothing is saved and the items are gone"), w.row(w.ids.markup).state === "open" && !/ast_/.test(await page.textContent("main")));
  await ctx.close();

  /* session ends in the middle of a form */
  w = await seed();
  ({ ctx, page, errors } = await open(w));
  await key(page, `#dismiss-${w.ids.ovr}`);
  await page.keyboard.type("duplicate");
  w.sql("DELETE FROM sessions");
  await key(page, '[data-panel] button[type="submit"]');
  await page.waitForSelector('[data-gate="401"]');
  ok(n("session ended in a form: not saved, and says so"), w.row(w.ids.ovr).state === "open" && /Nothing was changed/.test(await page.textContent("main")));
  ok(n("no page error, and nothing stored in the browser"), !errors.length && await page.evaluate(() => localStorage.length + sessionStorage.length) === 0, errors);
  await ctx.close();
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try { H.runIdentity(browser); for (const vp of [1280, 390]) await run(browser, base, vp); }
  finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
