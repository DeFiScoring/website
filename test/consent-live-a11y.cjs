#!/usr/bin/env node
// The member's own consents on the workspace page (#816) in a real Chromium at
// 1280px and 390px, against the real Worker over the node:sqlite D1 shim:
// give, withdraw, changed wording, lost answers, another member's receipts,
// signed out, switched off, and storage that cannot be read. Synthetic users.
//
// Not part of `npm test` (needs a site built with pro_shell on, and a browser):
// node test/consent-live-a11y.cjs   (SITE_DIR=<that build>)
"use strict";
const { chromium } = require("playwright");
const fs = require("node:fs"), path = require("node:path");
const H = require("./browser-harness.cjs");
H.requireBuilt("dashboard/workspace/index.html");
if (!/id="pc-live"/.test(fs.readFileSync(path.join(H.SITE, "dashboard/workspace/index.html"), "utf8"))) { console.error("This build has pro_shell off."); process.exit(2); }
const c = H.counter(), ok = c.check;

(async () => {
  const [{ D1, KV }, B, { default: worker }, { createSession, signSessionToken }, L] = await Promise.all([import("./d1.mjs"), import("../worker/lib/pro/books.js"),
    import("../worker/index.js"), import("../worker/lib/auth.js"), import("../assets/js/pro/consent-live.js")]);
  const ORIGIN = "https://defiscoring.com", NOW = Date.now(), T = new Date(NOW).toISOString();
  const world = async () => {
    const db = new D1("./migrations"), env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, PRO_REPORT_FLAGS: '{"consent_center":true,"client_books":true}' };
    const cookie = {};
    for (const u of ["ann", "bob"]) {
      db.db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").run(u, NOW, NOW);
      cookie[u] = "ds_session=" + signSessionToken((await createSession(env, { userId: u, walletAddress: null, request: new Request(ORIGIN + "/") })).id, "k");
      await B.createBook(db, { book_id: "bk_" + u, org_id: u, owner_user_id: u, kind: "client", client_alias: "Client", purpose: "client_review", now: T });
    }
    const w = { db, env, who: "ann", sent: [], hook: null };
    w.api = async (u, route) => {
      const q = route.request(), body = q.postData();
      if (!/^\/api\/v2\/reports\/(consents|books)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      w.sent.push(q.method() + " " + u.pathname.slice(15) + u.search);
      const h = w.hook && await w.hook(q);
      if (h === "before") return route.abort();
      const r = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), ...(body ? { body } : {}), headers: { origin: ORIGIN, "content-type": "application/json", ...(w.who ? { cookie: cookie[w.who] } : {}) } }), env, { waitUntil() {}, passThroughOnException() {} });
      return h === "after" ? route.abort() : route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
    };
    w.open = () => db.db.prepare("SELECT user_id, scope, book_id FROM pro_consent_receipts WHERE revoked_at IS NULL ORDER BY 1, 2").all().map((r) => [r.user_id, r.scope, r.book_id].join(":")).join();
    return w;
  };
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const P = "#pc-live", btn = (k) => `${P} button[data-key="${k}"]`;
  const open = async (w, width = 1280) => {
    const x = await H.newPage(browser, base, { width, height: 844, api: w.api });
    await x.ctx.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
    await x.page.goto(`${base}/dashboard/workspace/`);
    await x.page.waitForFunction(() => document.querySelector("#pc-live").dataset.state);
    x.state = () => x.page.getAttribute(P, "data-state");
    x.text = () => x.page.innerText(P);
    x.act = async (k) => { await x.page.focus(btn(k)); await x.page.keyboard.press("Enter"); await x.page.waitForFunction((s) => { const m = document.querySelector("#pc-live-msg"); return m && !m.hidden && !document.querySelector(s + " [aria-disabled]"); }, P); return x.page.innerText("#pc-live-msg"); };
    x.focus = () => x.page.evaluate(() => document.activeElement.dataset.key || document.activeElement.id || document.activeElement.tagName);
    return x;
  };
  try {
    H.runIdentity(browser);
    for (const width of [1280, 390]) {
      const w = await world(), n = (s) => `${width}px: ${s}`;
      await B.recordConsent(w.db, { receipt_id: "cr_ai", user_id: "ann", book_id: "bk_ann", scope: "ai", now: T });
      await B.recordConsent(w.db, { receipt_id: "cr_bob", user_id: "bob", book_id: "bk_bob", scope: "ai", now: T });
      const x = await open(w, width), t = await x.text();
      ok(n("all four permissions with the exact wording, on only where a receipt is open"), Object.values(B.CONSENT_TEXT).every((s) => t.includes(s)) && (t.match(/: On/g) || []).length === 1 && /book bk_ann \(Client\): On/.test(t), t);
      ok(n("another member's receipt is not shown"), !/bk_bob|cr_bob/.test(await x.page.content()));
      ok(n("one read of each list, no change sent by opening the page"), w.sent.join() === "GET /consents,GET /books", w.sent);
      ok(n("every permission can be given for the member's own book"), await x.page.$$eval(P + ' [data-key$="|bk_ann"]', (l) => l.map((b) => b.dataset.key + ":" + b.dataset.act).join()) === "sync|bk_ann:give,client_share|bk_ann:give,ai|bk_ann:withdraw,archive|bk_ann:give", await x.page.$$eval(P + " [data-key]", (l) => l.map((b) => b.dataset.key)));
      let m = await x.act("sync|");
      ok(n("give: recorded once, the receipt is named, focus stays on that permission"), /permission given\. Receipt cr_/.test(m) && w.open() === "ann:ai:bk_ann,ann:sync:,bob:ai:bk_bob" && await x.focus() === "sync|", [m, w.open(), await x.focus()]);
      m = await x.act("ai|bk_ann");
      ok(n("withdraw one: the others stay on, and the effect is said"), /withdrawn\. Requests that need it are refused/.test(m) && w.open() === "ann:sync:,bob:ai:bk_bob" && await x.focus() === "ai|bk_ann" && /Receipt cr_ai, given .* withdrawn /.test(await x.text()), [m, w.open(), await x.text()]);
      ok(n("announced"), await x.page.waitForFunction(() => /withdrawn\./.test(document.querySelector("#pro-live").textContent)).then(() => true));
      ok(n("no sideways scroll, targets at least 44px high, no page error"), await H.horizontalOverflow(x.page) <= 0 && !x.errors.length && await x.page.$$eval(P + " button", (l) => l.every((b) => b.getBoundingClientRect().height >= 44)), [await H.horizontalOverflow(x.page), x.errors, await x.page.$$eval(P + " button", (l) => l.map((b) => b.getBoundingClientRect().height))]);
      const names = await x.page.$$eval(P + " button", (l) => l.map((b) => b.getAttribute("aria-label")));
      ok(n("each button has its own name"), new Set(names).size === names.length && names.every(Boolean), names);
      await x.ctx.close();
    }
    {
      const w = await world(), x = await open(w);
      w.hook = (q) => (q.method() === "POST" ? "after" : null);
      let m = await x.act("sync|");
      ok("the answer is lost after the server recorded it: shown as given, from the server's list", /permission given/.test(m) && w.open() === "ann:sync:", [m, w.open()]);
      w.hook = (q) => (q.method() === "DELETE" ? "before" : null);
      m = await x.act("sync|");
      ok("a withdrawal that never arrived is not called withdrawn", /nothing was changed/.test(m) && /drafts to your account: On/.test(await x.text()), m);
      w.hook = () => "before";
      m = await x.act("sync|");
      ok("offline: not confirmed, and no permission is shown as off", /not confirmed/.test(m) && await x.state() === "unavailable" && !/: Off/.test(await x.text()), await x.text());
      w.hook = null;
      await x.page.click(P + ' [data-act="reload"]'); await x.page.waitForFunction(() => document.querySelector("#pc-live").dataset.state === "list");
      ok("try again reads the list", /: On/.test(await x.text()));
      await x.page.evaluate(() => { for (const b of document.querySelectorAll('#pc-live [data-key="archive|"]')) { b.click(); b.click(); } });
      await x.page.waitForFunction(() => /permission given/.test(document.querySelector("#pc-live-msg")?.textContent || ""));
      ok("a double click sends one change", w.sent.filter((s) => s.startsWith("POST")).length === 2 && w.open() === "ann:archive:,ann:sync:", [w.sent, w.open()]);
      w.who = null;
      m = await x.act("sync|");
      ok("session ended in between: asks to sign in and shows no receipt", await x.state() === "signed_out" && /not confirmed/.test(m) && !/cr_/.test(await x.text()) && w.open() === "ann:archive:,ann:sync:", await x.text());
      await x.ctx.close();
    }
    {
      const w = await world(), x = await open(w);
      w.hook = async (q) => { if (q.method() === "POST") w.changed = JSON.parse(q.postData()).text_digest; return null; };
      await x.page.evaluate(() => { const f = window.fetch; window.fetch = (u, i) => f(u, i?.body ? { ...i, body: i.body.replace(/"text_digest":"[^"]*"/, '"text_digest":"old"') } : i); });
      const m = await x.act("sync|");
      ok("wording that changed since the page was read is refused, with the reason", /wording has changed/.test(m) && w.open() === "", [m, w.changed]);
      await x.ctx.close();
    }
    {
      // Client books: giving for one's own, never for another person's, and a role or a list that changes meanwhile.
      const w = await world();
      const grant = (book, role) => B.grantMandate(w.db, { mandate_id: `m_${book}_${role}`, book_id: book, user_id: "ann", role, purpose: "client_review", expires_at: new Date(NOW + 864e5).toISOString(), now: T });
      await grant("bk_bob", "reviewer");
      const x = await open(w);
      ok("a book where the member is only a reviewer is not offered", !/bk_bob/.test(await x.page.content()));
      let m = await x.act("client_share|bk_ann");
      ok("sharing is given for one book, by its owner, and only for that book", /for book bk_ann \(Client\): permission given\. Receipt cr_/.test(m) && w.open() === "ann:client_share:bk_ann" && await x.focus() === "client_share|bk_ann", [m, w.open()]);
      m = await x.act("archive|bk_ann");
      ok("a permission for a book leaves the account-wide one off", w.open() === "ann:archive:bk_ann,ann:client_share:bk_ann" && await x.page.getAttribute(btn("archive|"), "data-act") === "give", [m, w.open()]);
      await x.page.evaluate(() => { const f = window.fetch; window.fetch = (u, i) => f(u, i?.body ? { ...i, body: i.body.replace("bk_ann", "bk_bob") } : i); });
      m = await x.act("ai|bk_ann");
      ok("a request altered to name another person's book is refused by the server", /Only the owner/.test(m) && w.open() === "ann:archive:bk_ann,ann:client_share:bk_ann", [m, w.open()]);
      w.hook = (q) => (/\/books/.test(q.url()) ? "before" : null);
      await x.page.reload(); await x.page.waitForFunction(() => document.querySelector("#pc-live").dataset.state);
      ok("the list of books cannot be read: said so, and permissions already given can still be withdrawn", /client books could not be read/.test(await x.text()) && await x.page.getAttribute(btn("client_share|bk_ann"), "data-act") === "withdraw", await x.text());
      w.hook = null;
      await x.ctx.close();
      const v = await world(); v.env.PRO_REPORT_FLAGS = '{"consent_center":true}';
      const y = await open(v);
      ok("client books switched off: the account's own permissions still work, without a warning", await y.state() === "list" && !/could not be read|bk_ann/.test(await y.text()), await y.text());
      await y.ctx.close();
    }
    ok("an unreadable list of books is unknown, never empty", [{ status: 200, body: {} }, { status: 200, body: { books: [{ role: "owner" }] } }, { status: 503 }, { status: 0 }, undefined].every((a) => L.readBooks(a) === null) && L.readBooks({ status: 404 }).length === 0);
    {
      const w = await world(); w.env.PRO_REPORT_FLAGS = undefined;
      const x = await open(w);
      ok("switched off: the section is hidden and empty", await x.state() === "off" && !(await x.page.isVisible(P)) && (await x.page.innerHTML(P)) === "");
      await x.ctx.close();
      const v = await world(); v.db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE pro_consent_receipts");
      const y = await open(v);
      ok("storage that cannot be read is not shown as off", await y.state() === "unavailable" && /does not mean that they are off/.test(await y.text()), await y.text());
      await y.ctx.close();
    }
    ok("answers that are not a complete list are unavailable, never a list", [{ status: 200, body: {} }, { status: 200, body: { scopes: [], receipts: [] } }, { status: 200, body: { scopes: [{ scope: "sync", text: "x", text_digest: "d" }] } }, { status: 200, body: null }, { status: 0 }, { status: 500, body: { scopes: [], receipts: [] } }, undefined].every((a) => L.readAnswer(a).state === "unavailable")
      && L.readAnswer({ status: 401 }).state === "signed_out" && L.readAnswer({ status: 403 }).state === "refused");
    const old = L.rowsOf({ scopes: [{ scope: "sync", text: "new", text_digest: "2" }], receipts: [{ receipt_id: "a", scope: "sync", book_id: null, text_digest: "1", granted_at: T, revoked_at: null }] });
    ok("a receipt for earlier wording stays on and is marked", old.length === 1 && old[0].on && old[0].outdated);
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
