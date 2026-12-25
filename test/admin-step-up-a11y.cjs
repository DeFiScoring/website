#!/usr/bin/env node
// Confirming an admin change with a wallet signature (#242) in a real Chromium
// at 1280px and 390px, keyboard only: /admin/ against the real Worker with
// step-up enforced for role changes. Keys, wallets and accounts are synthetic.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/admin-step-up-a11y.cjs
"use strict";
const path = require("path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("admin/index.html");
const c = H.counter(), ok = c.check, ORIGIN = "https://defiscoring.com", DAY = 86400_000;

async function world() {
  const [{ D1, KV }, { default: worker }, { signSessionToken, eip191Digest }, { secp256k1 }, { keccak_256 }] = await Promise.all([
    import("./d1.mjs"), import("../worker/index.js"), import("../worker/lib/auth.js"), import("@noble/curves/secp256k1"), import("@noble/hashes/sha3.js")]);
  const db = new D1(path.join(__dirname, "../migrations")), run = (s, ...b) => db.db.prepare(s).run(...b), get = (s, ...b) => db.db.prepare(s).get(...b), now = Date.now();
  const key = (n) => new Uint8Array(32).fill(n);
  const address = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key(n), false).slice(1))).toString("hex").slice(-40);
  const account = (id, n, admin) => {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at, is_admin) VALUES (?, ?, 1, 1, ?)", id, address(n), admin);
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + id, id, address(n), now, now + DAY, now);
  };
  account("usr_op", 0x21, 1); account("usr_x", 0x22, 0);
  const w = { db, run, get, address, wallet: 0x21, decline: false, asked: [], log: [],
    env: { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", STEP_UP_ENFORCE: "roles", STEP_UP_FRESHNESS_MS: "300000" } };
  w.flag = () => get("SELECT is_admin AS a FROM users WHERE id = 'usr_x'").a;
  w.eth = async ({ method, params }) => {
    if (method === "eth_requestAccounts") return [address(w.wallet)];
    w.asked.push(params[0]);
    if (w.decline) throw new Error("rejected");
    if (w.meanwhile) w.meanwhile();
    const s = secp256k1.sign(eip191Digest(params[0]), key(w.wallet));
    return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0");
  };
  w.api = async (u, route) => {
    const q = route.request();
    w.log.push(q.method() + " " + u.pathname);
    if (w.lose && w.lose.test(q.method() + " " + u.pathname + " " + (q.postData() || ""))) return route.abort();
    const r = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), body: q.postData() || undefined,
      headers: { origin: ORIGIN, cookie: "ds_session=" + signSessionToken("ses_usr_op", "k"), ...(q.postData() ? { "content-type": "application/json" } : {}) } }), w.env, { waitUntil() {} });
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
  };
  return w;
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const press = async (page, sel, k = "Enter") => { await page.focus(sel); await page.keyboard.press(k); };
  const active = (page) => page.evaluate(() => document.activeElement.id);
  const says = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById("su-status")?.textContent || ""), re.source, { timeout: 5000 }).then(() => true, () => false);
  const toast = (page, re) => page.waitForFunction((s) => { const t = document.getElementById("admin-toast"); return t && !t.hidden && new RegExp(s).test(t.textContent); }, re.source, { timeout: 5000 }).then(() => true, () => false);
  const closed = (page) => page.waitForSelector("dialog.ds-stepup", { state: "detached", timeout: 5000 }).then(() => true, () => false);
  const open = async (w, vp, { extension = true } = {}) => {
    const x = await H.newPage(browser, base, { width: vp, height: 844, api: w.api });
    x.prompts = [];
    x.page.on("dialog", (d) => { x.prompts.push(d.defaultValue()); d.accept(d.defaultValue() || "on-call change"); });
    if (extension) { await x.page.exposeFunction("__eth", w.eth); await x.page.addInitScript(() => { window.ethereum = { request: (a) => window.__eth(a) }; }); }
    await x.page.goto(base + "/admin/");
    await press(x.page, 'tr[data-user-id="usr_x"] [data-act="user-detail"]').catch(async () => { await x.page.waitForSelector('tr[data-user-id="usr_x"]'); await press(x.page, 'tr[data-user-id="usr_x"] [data-act="user-detail"]'); });
    await x.page.waitForSelector("#user-promote");
    return x;
  };
  const ask = async (page) => { await press(page, "#user-promote"); await page.waitForSelector("dialog.ds-stepup[open]"); };
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) {
      const n = (s) => `${vp}px ${s}`;
      let w = await world(), { ctx, page, errors, prompts } = await open(w, vp);
      await page.fill("#user-note", "seen with the owner");
      await ask(page); await says(page, /sign it in your wallet/);
      const text = await page.textContent("dialog.ds-stepup");
      ok(n("shows the change, before and after, the reason, and the text to sign"), /Admin access of 0x/.test(text) && /Now\s*No/.test(text) && /After\s*Yes/.test(text) && /on-call change/.test(text) && /Change: Give admin access to account usr_x/.test(text), text);
      ok(n("nothing is changed yet, and the console is not closed"), w.flag() === 0 && await page.isHidden("#admin-gate"));
      ok(n("focus is on the sign button; the page behind cannot be reached"), await active(page) === "su-sign" && await page.evaluate(() => { const e = document.getElementById("users-q"); e.focus(); return document.activeElement !== e; }));
      ok(n("no sideways scroll; buttons at least 44px high"), await H.horizontalOverflow(page) <= 0 && await page.$$eval("dialog.ds-stepup button", (l) => l.every((b) => b.getBoundingClientRect().height >= 44)) && await page.$eval("dialog.ds-stepup", (d) => d.scrollWidth <= d.clientWidth));
      await page.keyboard.press("Escape");
      ok(n("Escape: closed, said so, focus back, note kept, the request cancelled"), await closed(page) && await toast(page, /Nothing was changed/) && await active(page) === "user-promote" && await page.inputValue("#user-note") === "seen with the owner" && w.get("SELECT status AS s FROM step_up_grants").s === "cancelled" && w.flag() === 0);

      await ask(page); await says(page, /sign it in your wallet/);
      ok(n("the reason is offered again"), prompts[1] === "on-call change", prompts);
      w.decline = true; await press(page, "#su-sign");
      ok(n("declined in the wallet: said so, can sign again"), await says(page, /did not sign/) && w.flag() === 0 && await page.textContent("#su-sign") === "Sign with wallet");
      w.decline = false; w.wallet = 0x22; await press(page, "#su-sign");
      ok(n("another wallet is active: names the one needed, asks for no signature"), await says(page, new RegExp("Switch your wallet to " + w.address(0x21))) && w.asked.length === 1);
      w.wallet = 0x21;
      w.meanwhile = () => { w.db.db.exec("UPDATE step_up_grants SET challenge_expires_at = 1 WHERE status = 'challenged'"); };
      await press(page, "#su-sign");
      ok(n("the request ran out of time: said so, a new one can be asked for"), await says(page, /ran out of time/) && w.flag() === 0 && await page.textContent("#su-sign") === "Ask again", await page.textContent("#su-status"));
      w.meanwhile = null;
      await press(page, "#su-sign"); await says(page, /sign it in your wallet/);
      await press(page, "#su-sign");
      ok(n("signed: the change is saved once, with note and reason"), await toast(page, /Admin grant saved/) && w.flag() === 1 && w.get("SELECT body FROM admin_notes").body === "seen with the owner");
      const row = w.get("SELECT reason, step_up_json AS s FROM admin_audit_log WHERE action = 'user.patch' ORDER BY rowid DESC LIMIT 1");
      ok(n("the audit row has the method, and neither the signature nor the text"), row.reason === "on-call change" && JSON.parse(row.s).method_class === "wallet_signature" && !/0x[0-9a-f]{100}|I approve/.test(row.s), row);
      ok(n("no page error; nothing kept in the browser"), !errors.length && await page.evaluate(() => !/su_|0x/.test(JSON.stringify({ ...localStorage, ...sessionStorage }))), errors);
      await ctx.close();

      w = await world(); ({ ctx, page, errors, prompts } = await open(w, vp));
      let sent = 0;
      const grantExpires = () => { if (!sent++) w.db.db.exec("UPDATE step_up_grants SET grant_expires_at = 1 WHERE status = 'verified'"); };
      const real = w.api;
      await ctx.unroute("**/*");
      await ctx.route("**/api/**", async (route) => { const u = new URL(route.request().url()); if (route.request().method() === "PATCH" && /step_up_grant/.test(route.request().postData() || "")) grantExpires(); return real(u, route); });
      await ask(page); await says(page, /sign it in your wallet/); await press(page, "#su-sign");
      ok(n("the confirmation ran out before it was used: asks again, nothing changed"), await says(page, /confirmation ran out of time/) && w.flag() === 0, await page.textContent("#su-status").catch(() => null));
      await press(page, "#su-sign"); await says(page, /sign it in your wallet/); await press(page, "#su-sign");
      ok(n("and then works"), await toast(page, /saved/) && w.flag() === 1);
      await ctx.close();

      w = await world(); ({ ctx, page } = await open(w, vp));
      w.lose = /step-up\/challenge/; await ask(page);
      ok(n("no answer to the request: said so, can ask again"), await says(page, /No usable answer/) && await page.textContent("#su-sign") === "Ask again");
      w.lose = /PATCH .*step_up_grant/; await press(page, "#su-sign"); await says(page, /sign it in your wallet/); await press(page, "#su-sign");
      ok(n("no answer to the change itself: does not claim that nothing changed"), await closed(page) && await toast(page, /Reload to see whether it was saved/));
      w.lose = null; w.run("DELETE FROM sessions WHERE id = 'ses_usr_op'"); await press(page, "#user-promote");
      ok(n("session ended: the sign-in card, no dialog, no account data left"), await page.waitForSelector("#admin-gate:not([hidden])").then(() => true) && !(await page.$("dialog.ds-stepup")) && !/usr_x/.test(await page.textContent("body")));
      await ctx.close();

      w = await world(); ({ ctx, page } = await open(w, vp, { extension: false }));
      await ask(page); await says(page, /sign it in your wallet/); await press(page, "#su-sign");
      ok(n("no wallet in this browser: said so"), await says(page, /No wallet was found/) && w.flag() === 0);
      w.run("UPDATE users SET is_admin = 0 WHERE id = 'usr_op'"); await page.keyboard.press("Escape"); await closed(page);
      await press(page, "#user-promote");
      ok(n("access removed meanwhile: that is still shown as lost access"), await page.waitForFunction(() => /no longer has access/.test(document.getElementById("admin-gate-msg").textContent), null, { timeout: 5000 }).then(() => true, () => false));
      await ctx.close();

      w = await world(); delete w.env.STEP_UP_FRESHNESS_MS; ({ ctx, page } = await open(w, vp));
      await press(page, "#user-promote");
      ok(n("step-up not set up: says why; the console stays open; other work goes on"), await toast(page, /not set up/) && await page.isHidden("#admin-gate") && w.flag() === 0);
      await ctx.close();
      w = await world(); delete w.env.STEP_UP_ENFORCE; ({ ctx, page } = await open(w, vp));
      await press(page, "#user-promote");
      ok(n("not enforced: saved as before, without a dialog"), await toast(page, /saved/) && w.flag() === 1 && !w.log.some((l) => /step-up/.test(l)));
      await ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
