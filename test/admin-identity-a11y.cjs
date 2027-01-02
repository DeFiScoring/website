#!/usr/bin/env node
// The console's Identity section (#238) in a real Chromium at 1280px and 390px,
// keyboard only: /admin/ against the real Worker, with Chromium's own virtual
// passkey device. Two owners verify each other's place: the candidate registers,
// the verifier proposes and activates with a wallet signature, the candidate
// uses the passkey. Keys, wallets and accounts are synthetic.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/admin-identity-a11y.cjs
"use strict";
const path = require("path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("admin/index.html");
const c = H.counter(), ok = c.check, ORIGIN = "https://defiscoring.com", DAY = 86400_000;

async function world(extra = {}) {
  const [{ D1, KV }, { default: worker }, { signSessionToken, eip191Digest }, { secp256k1 }, { keccak_256 }] = await Promise.all([
    import("./d1.mjs"), import("../worker/index.js"), import("../worker/lib/auth.js"), import("@noble/curves/secp256k1"), import("@noble/hashes/sha3.js")]);
  const db = new D1(path.join(__dirname, "../migrations")), run = (s, ...b) => db.db.prepare(s).run(...b), get = (s, ...b) => db.db.prepare(s).get(...b), now = Date.now();
  const key = (n) => new Uint8Array(32).fill(n);
  const address = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key(n), false).slice(1))).toString("hex").slice(-40);
  const people = { usr_verifier: 0x21, usr_candidate: 0x22, usr_third: 0x23 };   // the database refuses to remove the last owner
  for (const [id, n] of Object.entries(people)) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at, is_admin) VALUES (?, ?, 1, 1, 1)", id, address(n));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + id, id, address(n), now, now + DAY, now);
    run("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, 'owner', 'active', 'fixture', 1, NULL, 'fixture')", "ra_" + id, id);
  }
  run("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason) VALUES ('ra_support', 'usr_candidate', 'support', 'active', 'fixture', 1, NULL, 'fixture')");
  const w = { db, run, get, fail: null,
    env: { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", ADMIN_ROLES_API_ENABLED: "true",
      STEP_UP_FRESHNESS_MS: "300000", PASSKEY_RP_ID: "defiscoring.com", IDENTITY_LINK_OPTION: "passkey", IDENTITY_LINK_LIFETIME_MS: String(DAY), ...extra } };  // a fixture lifetime: the real one is an owner decision
  w.eth = (id) => async ({ method, params }) => {
    if (method === "eth_requestAccounts") return [address(people[id])];
    const s = secp256k1.sign(eip191Digest(params[0]), key(people[id]));
    return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0");
  };
  w.api = (id) => async (u, route) => {
    const q = route.request();
    if (w.fail && w.fail.re.test(q.method() + " " + u.pathname)) return w.fail.status ? route.fulfill({ status: w.fail.status, contentType: "application/json", body: '{"success":false,"error":"unavailable"}' }) : route.abort();
    const r = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), body: q.postData() || undefined,
      headers: { origin: ORIGIN, cookie: "ds_session=" + signSessionToken("ses_" + id, "k"), ...(q.postData() ? { "content-type": "application/json" } : {}) } }), w.env, { waitUntil() {} });
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
  };
  return w;
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  // Nothing here may reach the real host: no proxy, and no name resolves.
  const browser = await chromium.launch({ ...H.chromiumLaunchOptions(), args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  const press = async (page, sel) => { await page.waitForSelector(sel); await page.focus(sel); await page.keyboard.press("Enter"); };
  const says = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById("identity-status")?.textContent || ""), re.source, { timeout: 6000 }).then(() => true, () => false);
  const status = (page) => page.textContent("#identity-status");
  const body = (page) => page.textContent("#identity-body");
  // The page is opened on the site's own origin, because a passkey belongs to it.
  const open = async (w, id, vp, { device = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: vp, height: 844 }, serviceWorkers: "block" });
    const api = w.api(id);
    await ctx.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      if (u.origin !== ORIGIN) return route.abort();
      if (u.pathname.startsWith("/api/")) return api(u, route);
      const r = await fetch(base + u.pathname);
      return route.fulfill({ status: r.status, contentType: r.headers.get("content-type") || "text/plain", body: Buffer.from(await r.arrayBuffer()) });
    });
    const page = await ctx.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("dialog", (d) => d.accept("checked in person"));
    await page.exposeFunction("__eth", w.eth(id));
    await page.addInitScript(() => { window.ethereum = { request: (a) => window.__eth(a) }; });
    let cdp = null, authenticatorId = null;
    if (device) {
      cdp = await ctx.newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } }));
    }
    await page.goto(ORIGIN + "/admin/");
    await press(page, '[data-tab="identity"]');
    return { ctx, page, errors, cdp, authenticatorId };
  };
  const fill = async (page, print) => {
    await page.fill("#identity-who", "usr_candidate"); await page.fill("#identity-print", print);
    await page.fill("#identity-ref", "test-record-a1"); await page.fill("#identity-reason", "enrolment");
    await press(page, '#identity-propose [type="submit"]');
  };
  const inRow = (to) => `tr[data-principal="usr_candidate"] [aria-label="${to} usr_candidate"]`;
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) {
      const n = (s) => `${vp}px ${s}`;
      const w = await world();
      const a = await open(w, "usr_candidate", vp), v = await open(w, "usr_verifier", vp);
      ok(n("an owner without the support role: Users says so, and the console stays open (#239)"), /Your role does not include this/.test(await v.page.textContent("#users-table tbody")) && await v.page.isHidden("#admin-gate"));
      await a.page.waitForSelector("#identity-register");
      ok(n("nothing registered yet: says so; no way to use a passkey"), /Not verified/.test(await body(a.page)) && /No passkey yet/.test(await body(a.page)) && !(await a.page.$("#identity-use")));
      await press(a.page, "#identity-register");
      ok(n("registered on a real browser passkey: stored, and told it gives no access"), await says(a.page, /gives no access yet/) && w.get("SELECT status AS s FROM principal_passkeys").s === "registered", await status(a.page));
      const print = w.get("SELECT fingerprint AS f FROM principal_passkeys").f, shown = await a.page.textContent(".ds-identity__keys code");
      ok(n("the fingerprint is on the screen, in groups of four"), shown.replace(/ /g, "") === print && shown.split(" ").length === 4, shown);
      ok(n("focus is on the outcome"), await a.page.evaluate(() => document.activeElement.id) === "identity-status");

      await v.page.waitForSelector("#identity-propose");
      await fill(v.page, "0000 0000 0000 0000");
      ok(n("a wrong fingerprint: refused, the form keeps what was typed"), await says(v.page, /not a waiting passkey/) && await v.page.inputValue("#identity-ref") === "test-record-a1" && !w.get("SELECT 1 AS x FROM verified_identity"));
      await fill(v.page, shown.toUpperCase());
      ok(n("the right one, as it is read from the screen: proposed"), await says(v.page, /Proposed/) && w.get("SELECT status AS s FROM verified_identity").s === "pending", await status(v.page));
      await press(v.page, inRow("Activate"));
      await v.page.waitForSelector("dialog.ds-stepup[open]");
      await v.page.waitForFunction(() => /sign it in your wallet/.test(document.getElementById("su-status").textContent));
      ok(n("activating always asks for the wallet, and names the account"), /usr_candidate/.test(await v.page.textContent("dialog.ds-stepup")) && w.get("SELECT status AS s FROM verified_identity").s === "pending");
      await v.page.keyboard.press("Escape");
      ok(n("cancelled: nothing changed, and said"), await says(v.page, /Nothing was changed/) && w.get("SELECT status AS s FROM verified_identity").s === "pending");
      await press(v.page, inRow("Activate"));
      await v.page.waitForFunction(() => /sign it in your wallet/.test(document.getElementById("su-status")?.textContent || ""));
      await press(v.page, "#su-sign");
      ok(n("signed: active"), await says(v.page, /now “Verified”/) && w.get("SELECT status AS s FROM verified_identity").s === "active", await status(v.page));
      const row = w.get("SELECT reason, step_up_json AS s FROM admin_audit_log WHERE action = 'identity.link_activate'");
      ok(n("the audit row has the reason and the method"), row?.reason === "checked in person" && JSON.parse(row.s).method_class === "wallet_signature", row);
      ok(n("the private reference is not on the page"), !/test-record/.test(await v.page.textContent("body")));

      // Enforced from here on. The console must lead to the passkey, not shut the person out.
      w.env.IDENTITY_LINK_MODE = "enforce";
      await a.page.click("#identity-refresh"); await a.page.waitForSelector("#identity-use");
      await press(a.page, '[data-tab="users"]'); await press(a.page, 'tr[data-user-id="usr_verifier"] [data-act="user-detail"]'); await a.page.fill("#modal-reason", "test reason"); await press(a.page, "#user-suspend");
      ok(n("a change before the passkey is used: refused, with the way on; the console stays open"),
        await a.page.waitForFunction(() => { const t = document.getElementById("modal-msg"); return t.checkVisibility() && /Use your passkey first.*Nothing was changed/.test(t.textContent); }, null, { timeout: 5000 }).then(() => true, () => false)
        && await a.page.isHidden("#admin-gate") && w.get("SELECT COUNT(*) AS c FROM users WHERE id = 'usr_verifier' AND suspended_at IS NOT NULL").c === 0, await a.page.textContent("#modal-msg"));
      await a.page.click("#admin-modal header [data-close]"); await press(a.page, '[data-tab="identity"]');
      await a.cdp.send("WebAuthn.setUserVerified", { authenticatorId: a.authenticatorId, isUserVerified: false });
      await press(a.page, "#identity-use");
      ok(n("the device did not check the person: refused, and said"), await says(a.page, /cancelled or ran out of time|did not check/) && !w.get("SELECT 1 AS x FROM passkey_sessions"), await a.page.textContent("#identity-status"));
      {
        // The section is loading again, slowly, while the person uses the passkey.
        let free; const held = new Promise((r) => { free = r; }), slow = async (route) => { await held; await route.fallback(); }, match = (u) => u.pathname === "/api/admin/identity";
        await a.page.route(match, slow);
        await a.page.click("#identity-refresh"); await press(a.page, "#identity-use");
        const spoke = await says(a.page, /cancelled or ran out of time|did not check/), done = a.page.waitForResponse((r) => match(new URL(r.url())));
        free(); await done; await a.page.waitForTimeout(300);
        ok(n("a slow load that ends later does not erase what the passkey step said"), spoke && await says(a.page, /cancelled or ran out of time|did not check/));
        await a.page.unroute(match, slow);
        await a.page.focus("#identity-use");
        await a.page.evaluate(() => { document.getElementById("identity-refresh").click(); window.__old = document.getElementById("identity-use"); });
        await a.page.waitForFunction(() => !window.__old.isConnected);
        ok(n("after a refresh the keyboard is still on the same button"), await a.page.evaluate(() => document.activeElement?.id) === "identity-use");
      }
      await a.cdp.send("WebAuthn.setUserVerified", { authenticatorId: a.authenticatorId, isUserVerified: true });
      await press(a.page, "#identity-use");
      ok(n("passkey used: accepted for this session"), await says(a.page, /accepted for this session/) && !!w.get("SELECT 1 AS x FROM passkey_sessions"), await status(a.page));
      ok(n("your own row offers no actions"), await a.page.textContent('tr[data-principal="usr_candidate"] td:last-child') === "This is you");

      ok(n("no sideways scroll; buttons and fields at least 44px high"), await H.horizontalOverflow(v.page) <= 0 && await H.horizontalOverflow(a.page) <= 0
        && await a.page.$$eval("#identity-body button, #identity-body input, #identity-body select", (l) => l.length > 5 && l.every((b) => b.getBoundingClientRect().height >= 44)));
      ok(n("every field has a label; status is announced"), await a.page.$$eval("#identity-body input, #identity-body select", (l) => l.every((i) => i.labels.length === 1)) && await a.page.getAttribute("#identity-status", "role") === "status");

      if (process.env.SHOTS) for (const [k, x] of [["own", a], ["verifier", v]]) await x.page.screenshot({ path: `${process.env.SHOTS}/${k}-${vp}.png`, fullPage: true });
      w.fail = { re: /GET .*identity\/links$/, status: 503 }; await a.page.click("#identity-refresh");
      ok(n("other people cannot be loaded: said so, not shown as nobody; your own part stays"), await a.page.waitForFunction(() => /could not be loaded/.test(document.getElementById("identity-body").textContent)).then(() => true, () => false) && !/Nobody has/.test(await body(a.page)) && /Verified/.test(await body(a.page)));
      w.fail = { re: /GET .*identity$/, status: 0 }; await a.page.click("#identity-refresh");
      ok(n("your status cannot be loaded: said so, and nothing stale is left"), await says(a.page, /could not be loaded/) && (await body(a.page)) === "");
      w.fail = null;
      w.run("DELETE FROM role_assignments WHERE id = 'ra_usr_candidate'"); await a.page.click("#identity-refresh");
      ok(n("a role that may not see others: told so; the console stays open"), await a.page.waitForFunction(() => /Your role cannot see/.test(document.getElementById("identity-body").textContent)).then(() => true, () => false) && await a.page.isHidden("#admin-gate"));
      w.env.ADMIN_ROLES_API_ENABLED = "false"; await a.page.click("#identity-refresh");
      ok(n("switched off: said so"), await says(a.page, /not switched on/));
      w.env.ADMIN_ROLES_API_ENABLED = "true"; await a.page.click("#identity-refresh"); await a.page.waitForSelector("#identity-use");
      w.run("DELETE FROM role_assignments WHERE principal_id = 'usr_verifier'"); await v.page.click("#identity-refresh"); await press(v.page, '[data-tab="users"]');
      ok(n("no role left: that is still shown as lost access, with nothing left on screen"), await v.page.waitForFunction(() => /no longer has access/.test(document.getElementById("admin-gate-msg").textContent)).then(() => true, () => false) && (await body(v.page)) === "");
      w.run("DELETE FROM sessions WHERE id = 'ses_usr_candidate'"); await a.page.click("#identity-refresh");
      ok(n("session ended: the sign-in card, and no identity data left"), await a.page.waitForSelector("#admin-gate:not([hidden])").then(() => true) && (await body(a.page)) === "");
      ok(n("no page error; nothing kept in the browser"), !a.errors.length && !v.errors.length && await v.page.evaluate(() => localStorage.length + sessionStorage.length) === 0, [a.errors, v.errors]);
      await a.ctx.close(); await v.ctx.close();

      const w2 = await world({ PASSKEY_RP_ID: "" }), b = await open(w2, "usr_candidate", vp);
      await press(b.page, "#identity-register");
      ok(n("passkey host not set: says who has to act"), await says(b.page, /owner has not set the passkey host/), await status(b.page));
      await b.ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
