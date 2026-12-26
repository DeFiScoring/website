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
    if (w.hold && q.method() !== "GET") await w.hold;
    if (w.refund && u.pathname.endsWith("/refund")) return route.fulfill({ status: 200, contentType: "application/json", body: '{"success":true}' });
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
  const toast = (page, re) => page.waitForFunction((s) => { const t = document.getElementById("admin-toast"), d = document.getElementById("admin-modal"); return new RegExp(s).test(d.open ? document.getElementById("modal-msg").textContent : t.hidden ? "" : t.textContent); }, re.source, { timeout: 5000 }).then(() => true, () => false);
  const closed = (page) => page.waitForSelector("dialog.ds-stepup", { state: "detached", timeout: 5000 }).then(() => true, () => false);
  const open = async (w, vp, { extension = true, reason = true } = {}) => {
    const x = await H.newPage(browser, base, { width: vp, height: 844, api: w.api });
    x.prompts = [];
    x.page.on("dialog", (d) => { x.prompts.push(d.message()); if (w.yes) d.accept(); else d.dismiss(); });
    if (extension) { await x.page.exposeFunction("__eth", w.eth); await x.page.addInitScript(() => { window.ethereum = { request: (a) => window.__eth(a) }; }); }
    await x.page.goto(base + "/admin/");
    await press(x.page, 'tr[data-user-id="usr_x"] [data-act="user-detail"]').catch(async () => { await x.page.waitForSelector('tr[data-user-id="usr_x"]'); await press(x.page, 'tr[data-user-id="usr_x"] [data-act="user-detail"]'); });
    await x.page.waitForSelector("#admin-modal[open] #user-promote");
    x.focusAtOpen = await active(x.page);
    if (reason) await x.page.fill("#modal-reason", "on-call change");
    return x;
  };
  const ask = async (page) => { await press(page, "#user-promote"); await page.waitForSelector("dialog.ds-stepup[open]"); };
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) {
      const n = (s) => `${vp}px ${s}`;
      let w = await world(), { ctx, page, errors, prompts, focusAtOpen } = await open(w, vp, { reason: false });
      ok(n("the account opens in a dialog that is named and takes the focus"), focusAtOpen === "modal-title" && await page.getAttribute("#admin-modal", "aria-labelledby") === "modal-title" && /^User · 0x/.test(await page.textContent("#modal-title")) && await page.$eval("#admin-modal", (d) => d.matches(":modal")));
      ok(n("Suspend and Promote are in a group of their own with the reason, apart from Close"), await page.$$eval("fieldset.ds-admin__critical button", (l) => l.map((b) => b.id).join()) === "user-suspend,user-promote" && !(await page.$("fieldset [data-close]")) && !!(await page.$("fieldset #modal-reason[required]")));
      ok(n("no sideways scroll in it, buttons at least 44px high"), await H.horizontalOverflow(page) <= 0 && await page.$eval("#modal-body", (d) => d.scrollWidth <= d.clientWidth) && await page.$$eval("#admin-modal button", (l) => l.every((b) => b.getBoundingClientRect().height >= 44)));
      for (const id of ["user-suspend", "user-promote"]) {
        await page.fill("#modal-reason", "  "); await press(page, "#" + id);
        ok(n(`${id} without a reason: said at the field, which has the focus; nothing is sent`), await page.textContent("#modal-reason-error") === "Enter a reason. Nothing was changed." && await active(page) === "modal-reason" && await page.getAttribute("#modal-reason", "aria-invalid") === "true" && !w.log.some((l) => /PATCH|step-up/.test(l)), w.log);
      }
      await page.keyboard.press("Escape");
      ok(n("Escape closes it, leaves nothing of the account in it, and the focus is back on Open"), await page.waitForFunction(() => { const d = document.getElementById("admin-modal"); return !d.open && !d.querySelector("#modal-body").innerHTML; }, null, { timeout: 5000 }).then(() => true, () => false) && await page.evaluate(() => document.activeElement.dataset.act) === "user-detail");
      await page.keyboard.press("Enter"); await page.waitForSelector("#admin-modal[open] #user-promote"); await page.fill("#modal-reason", "on-call change");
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
      ok(n("the reason is still there, and the browser's own box never asks"), await page.inputValue("#modal-reason") === "on-call change" && !prompts.length, prompts);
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
      ok(n("saved: the dialog is closed and the focus is on the same account"), await page.$eval("#admin-modal", (d) => !d.open) && await page.waitForFunction(() => document.activeElement.closest('tr[data-user-id="usr_x"]'), null, { timeout: 5000 }).then(() => true, () => false));
      const row = w.get("SELECT reason, step_up_json AS s FROM admin_audit_log WHERE action = 'user.patch' ORDER BY rowid DESC LIMIT 1");
      ok(n("the audit row has the method, and neither the signature nor the text"), row.reason === "on-call change" && JSON.parse(row.s).method_class === "wallet_signature" && !/0x[0-9a-f]{100}|I approve/.test(row.s), row);
      ok(n("no page error; nothing kept in the browser"), !errors.length && await page.evaluate(() => !/su_|0x/.test(JSON.stringify({ ...localStorage, ...sessionStorage }))), errors);
      await ctx.close();

      w = await world(); ({ ctx, page } = await open(w, vp));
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

      // The subscription dialog asks for its reason in the same way.
      w = await world(); w.run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_x', 'pro', 'active', 1, 1)");
      ({ ctx, page, prompts } = await open(w, vp));
      await page.keyboard.press("Escape"); await press(page, '[data-tab="subscriptions"]');
      await page.waitForSelector('[data-act="sub-actions"]'); await press(page, '[data-act="sub-actions"]'); await page.waitForSelector("#admin-modal[open] #sub-tier");
      await page.selectOption("#sub-tier", "plus");
      for (const id of ["sub-tier-save", "sub-refund", "sub-cancel-end", "sub-cancel-now"]) await press(page, "#" + id);
      ok(n("subscription: no change without a reason, and none is asked to be confirmed"), await active(page) === "modal-reason" && !prompts.length && !w.log.some((l) => /^(PATCH|POST) \/api\/admin/.test(l)), [prompts, w.log]);
      await page.fill("#modal-reason", "agreed by mail"); await press(page, "#sub-cancel-end");
      ok(n("subscription: a refusal is said in words inside the dialog, the reason stays"), await toast(page, /Billing is not set up on this server. Nothing was changed/) && await page.inputValue("#modal-reason") === "agreed by mail", await page.textContent("#modal-msg"));
      await press(page, "#sub-tier-save");
      ok(n("subscription: with a reason it is saved and recorded"), await toast(page, /Tier override applied/) && w.get("SELECT tier FROM subscriptions WHERE user_id = 'usr_x'").tier === "plus" && w.get("SELECT reason FROM admin_audit_log WHERE action = 'sub.tier_override'").reason === "agreed by mail");
      await ctx.close();

      // A change on its way: one refund only, and its answer stays with its own account.
      const held = () => { let go; w.hold = new Promise((r) => { go = r; }); return () => { w.hold = null; go(); }; };
      const changes = () => w.log.filter((l) => /^(PATCH|POST) \/api\/admin/.test(l)).length;
      w = await world(); w.yes = w.refund = true; w.run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_x', 'pro', 'active', 1, 1)");
      ({ ctx, page, prompts } = await open(w, vp));
      await page.keyboard.press("Escape"); await press(page, '[data-tab="subscriptions"]');
      await page.waitForSelector('[data-act="sub-actions"]'); await press(page, '[data-act="sub-actions"]'); await page.waitForSelector("#admin-modal[open] #sub-refund");
      await page.fill("#sub-refund-amount", "500"); await page.fill("#modal-reason", "agreed by mail");
      let go = held(); await press(page, "#sub-refund");
      const waiting = await toast(page, /^Sending…$/), off = await page.getAttribute("#sub-refund", "aria-disabled");
      await press(page, "#sub-refund"); await press(page, "#sub-cancel-now");
      ok(n("a refund on its way: the dialog says so, and pressing again asks and sends nothing"), waiting && off === "true" && prompts.length === 1 && changes() === 1, [waiting, off, prompts, w.log]);
      go(); ok(n("and then says that it is done"), await toast(page, /^Refund applied$/));
      await ctx.close();
      for (const [name, lose, re] of [["refused", true, /^0x[0-9a-f]{4}…[0-9a-f]{4}: No answer\. Reload to see whether it was saved\.$/], ["saved", false, /^$/]]) {
        w = await world(); ({ ctx, page } = await open(w, vp));
        go = held(); await press(page, "#user-suspend"); await toast(page, /^Sending…$/);
        await page.keyboard.press("Escape"); await page.waitForFunction(() => !document.getElementById("admin-modal").open);
        await press(page, 'tr[data-user-id="usr_op"] [data-act="user-detail"]'); await page.waitForSelector("#admin-modal[open] #user-demote");
        await page.fill("#modal-reason", "typed here"); await press(page, "#user-suspend");
        const early = await toast(page, /has no answer yet/);
        if (lose) w.lose = /PATCH/;
        go();
        await page.waitForFunction(() => !/no answer yet/.test(document.getElementById("modal-msg").textContent), null, { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(200);
        const now = await page.evaluate(() => ({ open: document.getElementById("admin-modal").open, msg: document.getElementById("modal-msg").textContent, reason: (document.getElementById("modal-reason") || {}).value }));
        ok(n(`the answer to a change on another account (${name}): this dialog stays with what was typed, and the message names the account`), early && now.open && now.reason === "typed here" && re.test(now.msg) && changes() === 1, [early, now, w.log]);
        await ctx.close();
      }
      // Suspending the own account ends the session, after the change was saved.
      w = await world(); ({ ctx, page } = await open(w, vp));
      await page.keyboard.press("Escape"); await press(page, 'tr[data-user-id="usr_op"] [data-act="user-detail"]'); await page.waitForSelector("#admin-modal[open] #user-demote");
      await page.fill("#modal-reason", "leaving"); await press(page, "#user-suspend");
      await page.waitForSelector("#admin-gate:not([hidden])");
      ok(n("own account suspended: the sign-in card does not claim that nothing changed"), w.get("SELECT suspended_at AS s FROM users WHERE id = 'usr_op'").s > 0 && !/nothing has changed/i.test(await page.textContent("#admin-gate-msg")), await page.textContent("#admin-gate-msg"));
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
