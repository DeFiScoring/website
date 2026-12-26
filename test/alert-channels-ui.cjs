#!/usr/bin/env node
// Confirming an alert channel on the Alerts page, in front of the real Worker:
// the code is read from the message that went out, typed on the page, and the
// next alert is found at that address. Done with the keyboard at three widths.
// Also the first-run tour, which can add the address that someone signs in with.
// Names, descriptions, states and announcements are read from Chromium's
// accessibility tree, so they are what assistive technology is given.
//
//   SITE_DIR=dist node test/alert-channels-ui.cjs     (after npm run build)
//
// Mail, Telegram and the receiving endpoint are stubbed at fetch. The messages
// themselves, the limits and parallel guesses: test/alert-channels.mjs.
// Emulated Chromium and synthetic people. Not a device or screen-reader run.
"use strict";

const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const ORIGIN = "https://defiscoring.com", HOOK = "https://hooks.example.com/defiscoring", MAIL = "reader@example.test", CHAT = "4242424242";
const WALLET = "0x" + "11".repeat(20);
const MIN = 60000;

// One account behind the real handlers. `proven`: an address it signs in with.
async function world({ proven = null, plan = "plus" } = {}) {
  const [{ D1, KV }, { default: worker }, { signSessionToken }, { scanAlertRules }, { MAIL_SETTINGS, mailFetch }] = await Promise.all([
    import("./d1.mjs"), import("../worker/index.js"), import("../worker/lib/auth.js"), import("../worker/handlers/cron.js"), import("./lib/mailbox.mjs")]);
  const db = new D1(path.join(__dirname, "../migrations")), now = Date.now();
  const run = (sql, ...a) => db.db.prepare(sql).run(...a);
  run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', ?, ?, ?)", WALLET, now, now);
  run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', ?, 'active', ?, ?)", plan, now, now);
  run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES ('u1', ?, 'x', 'x', 1, ?, ?)", WALLET, now, now);
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('s1', 'u1', ?, ?, ?, ?)", WALLET, now, now + 86400000, now);
  if (proven) run("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', ?, 'u1')", proven);
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, ...MAIL_SETTINGS, TELEGRAM_BOT_TOKEN: "fixture" };

  // Every message that went out, as { kind, to, text }, and what the receivers
  // answer: refuse[kind] is an HTTP status, or "throw" for no answer.
  const w = { env, run, all: (sql) => db.db.prepare(sql).all(), sent: [], refuse: {}, answer: null, scan: () => scanAlertRules(env, { waitUntil() {} }) };
  w.channel = (id, kind, destination, confirmed) => run("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES (?, 'u1', ?, ?, ?, 1)", id, kind, destination, confirmed);
  w.rule = (id, kind, params, channels, more = {}) => run(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, last_value, created_at, updated_at)
    VALUES (?, 'u1', ?, ?, ?, ?, ?, ?, 1, 1)`, id, WALLET, kind, JSON.stringify(params), JSON.stringify(channels), more.off ? 0 : 1, more.last ? JSON.stringify(more.last) : null);
  const take = (kind, to, text) => {
    if (w.refuse[kind] === "throw") throw new TypeError("connection reset");
    if (w.refuse[kind]) return new Response("{}", { status: w.refuse[kind], headers: { location: "https://hooks.example.com/other" } });
    w.sent.push({ kind, to, text });
    return Response.json({ ok: true, id: "m", result: { message_id: 1 } });
  };
  const inbox = { push: (mime) => w.sent.push({ kind: "email", to: /^To: (.*)$/m.exec(mime)[1].trim(), text: mime }) };
  const mail = mailFetch(inbox, async (raw, init = {}) => {
    const u = new URL(String(raw));
    if (u.hostname === "api.telegram.org") return u.pathname.endsWith("/getMe") ? Response.json({ ok: true, result: { id: 1, is_bot: true, username: "SyntheticAlertsBot" } }) : take("telegram", String(JSON.parse(init.body).chat_id), JSON.parse(init.body).text);
    if (u.hostname === new URL(HOOK).hostname) return take("webhook", u.href, init.body);
    throw new TypeError("no network in this suite: " + u.hostname);
  });
  globalThis.fetch = (raw, init) => (w.refuse.email && /^https:\/\/gmail/.test(String(raw)) ? Promise.resolve(new Response("{}", { status: w.refuse.email })) : mail(raw, init));
  w.code = () => { const m = w.sent[w.sent.length - 1]; return m && (m.kind === "webhook" ? JSON.parse(m.text).code : (/\b(\d{8})\b/.exec(m.text) || [])[1]); };
  w.api = async (u, route) => {
    const q = route.request(), a = w.answer && await w.answer(u, q.method());
    if (a === "drop") return route.abort();
    if (a && a !== "lose") return route.fulfill({ status: a[0], contentType: "application/json", body: JSON.stringify(a[1]) }).catch(() => {});
    if (!/^\/api\/(alerts\/|auth\/|wallets$|quota$)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: '{"success":false}' });
    const r = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), body: q.postData() || undefined,
      headers: { origin: ORIGIN, "cf-connecting-ip": "192.0.2.1", cookie: "ds_session=" + signSessionToken("s1", "k"), ...(q.postData() ? { "content-type": "application/json" } : {}) } }), env, { waitUntil() {} });
    if (a === "lose") return route.abort(); // it was done, and only the answer gets lost
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() }).catch(() => {});
  };
  return w;
}

// Reads until the answer is the expected one, for four seconds at most.
const until = async (read, right) => { let v; for (let i = 0; i < 80; i++) { v = await read(); if (right(v)) break; await new Promise((r) => setTimeout(r, 50)); } return v; };

(async () => {
  H.requireBuilt("dashboard/alerts/index.html");
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());

  // `tour`: a page to open with the third step of the first-run tour over it.
  // What its button does is in a file of its own: x.files counts the requests
  // for that one, and `file` can answer them in another way.
  const open = async (w, { width = 1440, height = 900, tour = null, file = (route) => route.continue() } = {}) => {
    const { ctx, page, errors } = await H.newPage(browser, base, { width, height, api: w.api });
    const x = { ctx, page, errors, windows: [], files: 0 };
    await page.route(/\/assets\/js\/onboarding-rule\.js\?v=\d+$/, (route) => { x.files++; return file(route); });
    page.on("dialog", (d) => { x.windows.push(d.message()); d.dismiss(); });
    // Only while nothing is stored: what the page writes itself has to last.
    await ctx.addInitScript((st) => { try { if (!localStorage.getItem("defi_onboarding_state")) localStorage.setItem("defi_onboarding_state", st); } catch (_) {} }, tour ? '{"status":"in_progress","step":3}' : '{"status":"skipped"}');
    const cdp = await ctx.newCDPSession(page);
    x.tree = async () => {
      const { nodes } = await cdp.send("Accessibility.getFullAXTree"), byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const text = (n) => (n.role && n.role.value === "StaticText" ? n.name.value : (n.childIds || []).map((i) => byId.get(i)).filter(Boolean).map(text).join(""));
      return nodes.filter((n) => !n.ignored).map((n) => ({ role: n.role && n.role.value, name: ((n.name && n.name.value) || "").trim(), description: (n.description && n.description.value) || "", text: text(n).trim(),
        ...Object.fromEntries((n.properties || []).map((p) => [p.name, p.value.value])) }));
    };
    x.focus = async () => (await x.tree()).find((n) => n.focused && n.role !== "RootWebArea") || {};
    x.find = async (role, name) => (await x.tree()).find((n) => n.role === role && (name instanceof RegExp ? name.test(n.name) : n.name === name));
    // Is this text in a live region that interrupts ("alert") or waits ("status")?
    x.says = async (role, want) => { const all = await until(async () => (await x.tree()).filter((n) => n.role === role && n.live === (role === "alert" ? "assertive" : "polite")).map((n) => n.text), (l) => l.some((t) => (want instanceof RegExp ? want.test(t) : t === want))); return all.some((t) => (want instanceof RegExp ? want.test(t) : t === want)) || (x.heard = all, false); };
    x.at = async (role, name) => { const f = await until(x.focus, (n) => n.role === role && (name instanceof RegExp ? name.test(n.name) : n.name === name)); x.now = f; return f.role === role && (name instanceof RegExp ? name.test(f.name) : f.name === name); };
    // Tab, or Shift+Tab, to a control by its name. Labels in capitals (CSS) are capitals in the tree.
    x.tab = async (name, key = "Tab") => {
      for (let i = 0; i < 40; i++) { await page.keyboard.press(key); if (((await x.focus()).name || "").toLowerCase() === name.toLowerCase()) return true; }
      throw new Error(`${key} does not reach "${name}"`);
    };
    x.type = async (text, key = "Enter") => { await page.keyboard.press("Control+a"); await page.keyboard.type(text); if (key) await page.keyboard.press(key); };
    x.idle = () => page.waitForFunction(() => !document.querySelector("#alerts-app [aria-disabled]"));
    // The other half of a double click whose first half did something already.
    x.halfClick = async (button) => { await button.hover(); await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 }); await page.waitForTimeout(300); };
    // An Enter key that is held down: after the first one, each is a repeat.
    // Two presses with nothing in between, faster than a person.
    // The requests wait until both presses are in: on a slow machine the first answer could come between them, and the second press would be a new try.
    x.enterTwice = async (sel) => {
      let go; const both = new Promise((r) => { go = r; }), hold = async (route) => { if (route.request().method() !== "GET") await both; await route.fallback(); };
      await page.route("**/api/alerts/**", hold);
      await page.focus(sel); await page.keyboard.press("Enter"); await page.keyboard.press("Enter"); go();
      await page.waitForTimeout(250); await x.idle(); await page.unroute("**/api/alerts/**", hold);
    };
    x.holdEnter = async () => { for (let i = 0; i < 6; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(80); } await page.keyboard.up("Enter"); await page.waitForTimeout(150); };
    x.add = async (kind, to) => { await page.click("#channel-new-btn"); await page.selectOption("#channel-kind", kind); await page.fill("#channel-destination", to); await page.keyboard.press("Enter"); await x.idle(); };
    // The session is checked again, as when the tab comes back, and every list with it.
    x.reread = async () => { const last = page.waitForResponse((r) => r.url().includes("/api/alerts/deliveries")); await page.evaluate(() => window.DefiAuth.refresh()); await (await last).finished(); await page.waitForTimeout(100); };
    x.fits = () => page.evaluate((card) => ({ side: document.documentElement.scrollWidth - innerWidth,
      out: [...document.querySelectorAll("#alerts-app :is(button, input, a)")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth); }).map((e) => e.textContent || e.id),
      small: [...document.querySelectorAll(".defi-code :is(button, input)")].filter((e) => e.offsetHeight < (card ? 40 : 24)).map((e) => e.textContent || e.id) }), width < 800);
    // The control with the focus, or another element, is in view and not behind a bar or the message box.
    x.clear = (at) => page.evaluate((sel) => { const a = sel ? document.querySelector(sel) : document.activeElement, r = a.getBoundingClientRect(); return [r.top + 2, r.top + r.height / 2, r.bottom - 2].every((y) => { const hit = document.elementFromPoint(r.left + r.width / 2, y); return !!hit && a.contains(hit); }); }, at);
    await page.goto(base + (tour || "/dashboard/alerts/"));
    if (tour) await page.waitForSelector(".defi-ob-backdrop.is-open #ob-create-rule");
    if (!page.url().endsWith("/alerts/")) return x;
    // The loading lines are hidden too while it is not known who is signed in.
    await page.waitForFunction(() => ["alerts-app", "alerts-paywall"].some((id) => document.getElementById(id).style.display !== "none"));
    await page.waitForSelector("#channels-loading", { state: "hidden" });
    await page.waitForSelector("#deliveries-loading", { state: "hidden" });
    return x;
  };

  /* ---------- from the empty page to the first alert, with the keyboard ---------- */

  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
    const w = await world(), x = await open(w, { width, height }), { page } = x, n = (s) => `@${width}: ${s}`;
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter"); // the skip link
    ok(n("+ Add channel is reached with Tab and opens the form"), await x.tab("+ Add channel") && (await page.keyboard.press("Enter"), await page.isVisible("#channel-form")));
    ok(n("the form says that a code comes, before anything is sent"), /We send an 8-digit code to the address, and you enter it here to confirm it\./.test(await page.innerText("#email-hint")) && w.sent.length === 0);
    await x.tab("Email address");
    await x.type(MAIL);
    ok(n("the channel is added, and the message says what to do"), await x.says("status", "Email channel added. Enter the code we sent to confirm it."), x.heard);
    ok(n("one mail with a code went to that address"), w.sent.length === 1 && w.sent[0].to === MAIL && /^\d{8}$/.test(w.code()), w.sent.length);
    ok(n("focus is in the field for it, whose description says where the code went and for how long it is valid"), await x.at("textbox", "Code") &&
      /^We sent an 8-digit code to r\u2026\u2060@example\.test\. Enter it here within 30 minutes, by \d{1,2}:\d\d/.test(x.now.description) && x.now.invalid === "false", x.now);
    ok(n("the field asks for digits and for a one-time code"), await page.evaluate(() => { const f = document.activeElement; return f.inputMode === "numeric" && f.autocomplete === "one-time-code" && f.type === "text"; }));
    ok(n("the field is not covered, nothing is off the screen and nothing is too small to touch"), await x.clear() && ((f) => f.side <= 0 && !f.out.length && !f.small.length)(await x.fits()), await x.fits());
    ok(n("the row is called not confirmed, in words"), /^Not confirmed/.test(await page.innerText('#channels-tbody td[data-label="Status"]')) && !!(await x.find("form", "Confirm " + MAIL)));

    // The rule form knows the channel, but cannot use it yet.
    await x.tab("+ Add rule");
    await page.keyboard.press("Enter");
    const box = () => until(() => x.find("checkbox", /reader@example\.test/), (c) => c);
    let c = await box();
    ok(n("the rule form names the channel as not confirmed and cannot choose it"), c.name === "Email: " + MAIL + " (not confirmed)" && c.disabled === true && c.checked === "false" && /Confirm a delivery channel above first\./.test(await page.innerText("#rule-channels")), c);
    await x.tab("Code", "Shift+Tab");

    const right = w.code(), wrong = right === "12345678" ? "12345679" : "12345678";
    await x.type(wrong);
    ok(n("a wrong code interrupts with what to do and how many tries are left"), await x.says("alert", "That code is not right. Check it and try again. You have 4 tries left."), x.heard);
    ok(n("the field is invalid, keeps the focus and is described by that sentence"), await x.at("textbox", "Code") && x.now.invalid === "true" && /You have 4 tries left\.$/.test(x.now.description) && await x.clear(), x.now);
    ok(n("the sentence is in view, and the message about the last step is gone"), await x.clear(".defi-code [role=alert]") && await page.locator(".defi-toast.is-show").count() === 0);
    await x.type(right.slice(0, 4) + " - " + right.slice(4), null);
    ok(n("spaces and dashes in the code are ignored, and typing takes the error away"), await page.inputValue(".defi-code input") === right && (await x.focus()).invalid === "false" && await page.locator(".defi-code [role=alert]").innerText() === "");
    await page.keyboard.press("Enter");
    ok(n("the right code confirms the channel, and that is announced"), await x.says("status", "Email channel confirmed. Add a rule to get alerts there."), x.heard);
    ok(n("focus is on the new status, and the code form is gone"), await x.at("generic", "Confirmed") && await page.locator(".defi-code").count() === 0, x.now);
    c = await box();
    ok(n("the open rule form offers the channel at once, already chosen"), c.name === "Email: " + MAIL && !c.disabled && c.checked === "true" && !/Confirm a delivery channel/.test(await page.innerText("#rule-channels")), c);

    await page.selectOption("#rule-kind", "score_change");
    await x.tab("Drop in points");
    await x.type("30");
    ok(n("the rule is added, and says nothing about a missing channel"), await x.says("status", /^Rule added/) && await until(() => page.locator('#rules-tbody td[data-label="Channels"]').allInnerTexts(), (t) => t.length === 1).then((t) => t.join() === "Email"), x.heard);
    // The next reading of the wallet, 60 points lower.
    w.run("UPDATE alert_rules SET last_value = '{\"score\":700}'");
    w.run("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 640, '{\"model\":\"2026.12\",\"coverage\":1}', ?)", WALLET, Date.now() - MIN);
    await w.scan();
    ok(n("the scheduled run sends the alert to the confirmed address"), w.sent.length === 2 && w.sent[1].to === MAIL && /score/i.test(w.sent[1].text), w.sent.map((m) => [m.kind, m.to]));
    await page.reload();
    ok(n("and the page lists it in plain words, with the address it went to"), await until(() => page.locator("#deliveries-list").innerText(), (t) => /Sent/.test(t)).then((t) => /^Score fell 60 points, from 700 to 640\n[^·\n]+ · 0x1111\u20261111 · Email reader@example\.test · Sent$/.test(t.trim())), await page.locator("#deliveries-list").innerText());
    ok(n("no page errors, and the browser never opened a window of its own"), x.errors.length === 0 && x.windows.length === 0, [x.errors, x.windows]);
    ok(n("a page view without the tour does not load what only the tour needs"), x.files === 0, x.files);
    await x.ctx.close();
  }

  /* ---------- Telegram: the person has to open the bot first ---------- */
  {
    const w = await world(), x = await open(w, { width: 390, height: 844 }), { page } = x;
    w.rule("r1", "score_change", { delta: 30, direction: "down" }, ["telegram"], { last: { score: 700 } });
    w.run("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 640, '{\"model\":\"2026.12\",\"coverage\":1}', ?)", WALLET, Date.now() - MIN);
    await page.reload();
    const silent = () => until(() => page.locator('#rules-tbody td[data-label="Channels"]').innerText().catch(() => ""), (t) => t);
    ok("telegram: a rule without any channel for it says that nothing is sent", /^Telegram\nNothing is sent, because you have no Telegram channel\.$/.test(await silent()), await silent());
    w.refuse.telegram = 400;
    await x.add("telegram", CHAT);
    const start = "Telegram does not let us write to this chat yet. Open @SyntheticAlertsBot in Telegram and press Start. Then send a new code. If that does not help, check the chat ID.";
    ok("telegram: the page says to open the bot and press Start", await x.says("alert", start), x.heard);
    const link = await page.locator(".defi-code [role=alert] a").evaluate((a) => [a.href, a.target, a.rel]);
    ok("telegram: with a link to the bot this server really uses", link.join() === "https://t.me/SyntheticAlertsBot,_blank,noopener", link);
    ok("telegram: focus is on the button for a new code, described by that sentence", await x.at("button", "Send a new code to " + CHAT) && x.now.description === start && await x.clear(), x.now);
    ok("telegram: no code is announced, because none is valid", (await page.innerText(".defi-code p >> nth=0")) === "To confirm this channel, send a new code and enter it here.");
    ok("telegram: the rule waits for this channel", /Nothing is sent until your Telegram channel is confirmed\./.test(await silent()), await silent());
    await w.scan();
    await page.reload();
    const lines = () => page.locator("#deliveries-list").innerText(), cools = () => page.locator('#rules-tbody td[data-label="Active"]').innerText();
    ok("telegram: a rule that fires now is listed as not sent, with the reason", /^Score fell 60 points, from 700 to 640\n[^·\n]+ · 0x1111\u20261111 · Not sent · no confirmed channel$/.test((await until(lines, (t) => t)).trim()) && w.sent.length === 0, await lines());
    ok("telegram: and it cools down", /Cooling down/.test(await cools()), await cools());
    w.refuse.telegram = 0;
    await page.locator("[data-channel-resend]").focus();
    await page.keyboard.press("Enter");
    ok("telegram: after Start a new code arrives, and focus goes to the field", await x.says("status", "New code sent.") && await x.at("textbox", "Code") && /^We sent a new 8-digit code to Telegram chat 4242424242\. .* Older codes no longer work\.$/.test(x.now.description) && w.sent.length === 1 && w.sent[0].to === CHAT, x.now);
    await x.type(w.code());
    ok("telegram: confirmed, and the rule can use it now", await x.says("status", "Telegram channel confirmed. Alerts can be sent there now.") && await silent() === "Telegram", [x.heard, await silent()]);
    ok("telegram: the rule does not wait for the end of its cooldown, and the list shows that", !/Cooling down/.test(await until(cools, (t) => !/Cooling down/.test(t))), await cools());
    await w.scan();
    await page.reload();
    ok("telegram: the next run sends what the rule fired for, and the list says where", /^Score fell 60 points, from 700 to 640\n[^·\n]+ · 0x1111\u20261111 · Telegram 4242424242 · Sent\n/.test(await until(lines, (t) => /Sent/.test(t))) && w.sent.length === 2 && w.sent[1].to === CHAT, await lines());
    await page.click("[data-channel-del]");
    await page.waitForTimeout(520);
    await page.keyboard.press("Enter");
    await page.waitForSelector("#channels-empty", { state: "visible" });
    await page.reload();
    w.run("UPDATE wallet_connections SET label = 'Vault <b>1</b>'");
    const unnamed = await until(lines, (t) => /Sent/.test(t));
    await page.reload();
    ok("a wallet with a name of its own is listed by it, as text", (await until(lines, (t) => /Sent/.test(t))).trim() === unnamed.trim().replace(/0x1111\u20261111/g, "Vault <b>1</b>"), await lines());
    w.run("UPDATE wallet_connections SET label = NULL");
    await page.reload();
    ok("telegram: once the channel is removed, the line says that", /^[^·]+ · 0x1111\u20261111 · Removed channel · Sent\n[^·]+ · 0x1111\u20261111 · Not sent · no confirmed channel$/.test((await until(lines, (t) => /Sent/.test(t))).trim()), await lines());
    await x.ctx.close();
  }
  {
    // A group: the bot is added to it, there is no Start button.
    const w = await world(), x = await open(w);
    w.refuse.telegram = 403;
    await x.add("telegram", "-1001234567890");
    ok("telegram, a group: the page says to add the bot to it", await x.says("alert", "Telegram does not let us write to this group yet. Add @SyntheticAlertsBot to the group. Then send a new code. If that does not help, check the chat ID."), x.heard);
    await x.ctx.close();
  }

  /* ---------- webhook: the code comes in a signed test event ---------- */
  {
    const w = await world(), x = await open(w, { width: 320, height: 568 }), { page } = x, OTHER = "https://hooks.example.com/other", box = (to) => page.getByRole("group", { name: "Signing secret of " + to, exact: true });
    await x.add("webhook", HOOK);
    const event = JSON.parse(w.sent[0].text), secret = await page.locator("#webhook-secret code").innerText();
    ok("webhook: the code came in an event of its own type", event.event === "channel.confirmation" && /^\d{8}$/.test(event.code) && !(await page.locator("body").innerText()).includes(event.code), event);
    ok("webhook: the signing secret is shown once, and the message says to copy it", secret.length > 20 && await x.says("status", "Webhook channel added. Copy its signing secret now, it is shown only once."), x.heard);
    ok("webhook: focus is on the secret, which names its endpoint and is in view", await x.at("group", "Signing secret of " + HOOK) && (await box(HOOK).innerText()).includes("For " + HOOK + ".") && await x.clear("#webhook-secret code"), x.now);
    await x.add("webhook", OTHER);
    ok("webhook: another one gets a box of its own, and the first secret stays", await x.at("group", "Signing secret of " + OTHER) && await box(HOOK).locator("code").innerText() === secret && await box(OTHER).locator("code").innerText() !== secret);
    await box(HOOK).getByRole("button", { name: "Done" }).focus();
    await page.keyboard.press("Enter");
    ok("webhook: Done takes that secret off the page and leads on to the code of its channel", await x.at("textbox", "Code") && !(await page.content()).includes(secret) && await box(OTHER).count() === 1 && await page.evaluate(() => document.activeElement.form.getAttribute("aria-label")) === "Confirm " + HOOK, x.now);
    ok("webhook: the field says that a test event was sent, and where", /^We sent a test event with an 8-digit code to hooks\.example\.com\. Enter the code here within 30 minutes, by /.test(x.now.description), x.now);
    await x.type(event.code);
    ok("webhook: confirmed", await x.says("status", "Webhook channel confirmed. Add a rule to get alerts there."), x.heard);
    await page.getByRole("button", { name: "Remove " + OTHER, exact: true }).click();
    await page.waitForTimeout(520);
    await page.keyboard.press("Enter");
    ok("webhook: removing a channel takes its secret along", await x.says("status", "Webhook channel removed.") && await page.locator("#webhook-secret").innerHTML() === "", x.heard);
    await x.ctx.close();
  }
  {
    // What the endpoint did, in words. Each one leaves no code valid.
    // The address is as long as those that carry a key of their own.
    const w = await world(), x = await open(w, { width: 320, height: 568 }), { page } = x, LONG = HOOK + "/" + "0123456789".repeat(14);
    const refused = "Your endpoint answered with status 403. It has to answer with 200 to 299. If it checks signatures, give it the signing secret first. Then send a new code.";
    w.refuse.webhook = 403;
    await x.add("webhook", LONG);
    ok("webhook that is refused: focus is on the secret, and the page does not scroll away from it", await x.says("alert", refused) && await x.at("group", "Signing secret of " + LONG) && await x.clear("#webhook-secret code"), [x.heard, x.now]);
    await page.locator("[data-webhook-secret-dismiss]").click();
    ok("webhook that is refused: Done leads to the button for a new code, because none was sent", await x.at("button", "Send a new code to " + LONG) && x.now.description === refused, x.now);
    for (const [refuse, says] of [
      // The secret cannot be shown again.
      [403, refused + " If you no longer have the secret, remove this channel and add it again."],
      [302, "Your endpoint answered with a redirect, and we do not follow those. Turn the redirect off and send a new code, or remove this channel and add the final address."],
      ["throw", "We could not reach your endpoint. Check that it is online and has a valid certificate. Then send a new code."],
    ]) {
      w.refuse.webhook = refuse;
      w.run("DELETE FROM auth_email_throttles");
      await page.locator("[data-channel-resend]").focus();
      await page.keyboard.press("Enter");
      await x.idle();
      ok(`webhook, ${refuse === "throw" ? "no answer" : "status " + refuse}: says what happened and what to do`, await x.says("alert", says) && await x.at("button", "Send a new code to " + LONG) && w.sent.length === 0, x.heard);
    }
    await x.ctx.close();
  }

  {
    // Both forms stand below a long list, and the top bar is higher in a window of the second size.
    const w = await world();
    for (let i = 0; i < 8; i++) w.channel("c" + i, "email", `reader${i}@example.test`, 1);
    const x = await open(w, { width: 1180, height: 700 }), { page } = x;
    const enter = async () => { await page.evaluate(() => scrollTo(0, document.body.scrollHeight)); await page.keyboard.press("Enter"); await x.idle(); };
    for (const [width, height, to] of [[1180, 700, HOOK], [1024, 768, HOOK + "/2"]]) {
      await page.setViewportSize({ width, height });
      await page.click("#channel-new-btn");
      await page.selectOption("#channel-kind", "webhook");
      await page.fill("#channel-destination", to);
      await enter();
      ok(`long list @${width}: the page leads back up to the secret, and the top bar does not cover it`, await x.at("group", "Signing secret of " + to) && await x.clear("#webhook-secret code"), x.now);
      await page.click("[data-webhook-secret-dismiss]");
      await page.click("#rule-new-btn");
      await page.fill("#rule-threshold", "abc");
      await enter();
      ok(`long list @${width}: so does what is wrong with a field`, await x.says("alert", "Enter a number above 0, such as 1.5.") && await x.clear("#rule-threshold-error") && await x.clear(), x.heard);
      await page.click("#rule-cancel");
    }
    await x.ctx.close();
  }

  /* ---------- everything else that can happen to a code ---------- */
  {
    const w = await world(), x = await open(w), { page } = x;
    const note = () => page.innerText(".defi-code p >> nth=0"), resend = async () => { await page.locator("[data-channel-resend]").focus(); await page.keyboard.press("Enter"); await x.idle(); };
    const NONE = "To confirm this channel, send a new code and enter it here.", AGAIN = "Send a new code to " + MAIL;
    await x.add("email", MAIL);
    const first = w.code(), wrong = first === "12345678" ? "12345679" : "12345678";
    await x.type("1234");
    ok("code: an incomplete one is not sent", await x.says("alert", "Enter all 8 digits of the code.") && await x.at("textbox", "Code") && x.now.invalid === "true", x.heard);
    await x.reread();
    ok("code: what is half typed, and the focus, stay when the lists are read again", await page.inputValue(".defi-code input") === "1234" && await x.at("textbox", "Code"));
    const left = [];
    for (let i = 0; i < 4; i++) { await x.type(wrong); await x.idle(); left.push((/You have (\d tr\w+) left/.exec(await page.innerText(".defi-code [role=alert]")) || [])[1]); }
    ok("code: the tries that are left are counted down, and the incomplete one did not cost any", left.join() === "4 tries,3 tries,2 tries,1 try", left);
    await x.type(wrong);
    ok("code: after the last try the page says to send a new one, and focus is there", await x.says("alert", "That code is not right, and it was the last try. Send a new code.") && await x.at("button", AGAIN) && await note() === NONE, x.heard);
    await page.locator(".defi-code input").focus();
    await x.type(first);
    ok("code: then not even the right code works", await x.says("alert", "There were too many wrong tries with that code. Send a new code.") && await x.at("button", AGAIN), x.heard);
    await page.evaluate(() => { const own = Date.prototype.toLocaleTimeString; Date.prototype.toLocaleTimeString = () => { Date.prototype.toLocaleTimeString = own; return "3:00 p.m."; }; });
    await resend();
    ok("code: a new one is sent, and the older one is said to be void", await x.says("status", "New code sent.") && / by 3:00 p\.m\. Older codes no longer work\.$/.test(await note()) && await page.inputValue(".defi-code input") === "" && w.sent.length === 2, await note());

    w.answer = (u) => (u.pathname.endsWith("/verify") ? "drop" : null);
    await x.type(w.code());
    ok("code: no answer: the page does not claim to know, and the code stays typed", await x.says("alert", "No answer from DeFi Scoring, so we can't tell whether the channel was confirmed. Check your connection and try again.") && await x.at("textbox", "Code") && x.now.invalid === "false" && await page.inputValue(".defi-code input") === w.code(), x.heard);
    w.answer = (u) => (u.pathname.endsWith("/verify") ? [500, { success: false, error: "internal_error" }] : null);
    await page.keyboard.press("Enter");
    ok("code: a problem on our side is called that", await x.says("alert", "The channel was not confirmed because of a problem on our side. Try again in a few minutes."), x.heard);
    w.answer = null;

    await page.reload();
    ok("code: after a reload the row still asks for it, with the time it ends", await until(note, (t) => /^We sent/.test(t)).then((t) => /^We sent an 8-digit code to r\u2026\u2060@example\.test\. Enter it here by \d{1,2}:\d\d[^.]*\.$/.test(t)), await note());
    const now = Date.now;
    Date.now = () => now() + 31 * MIN;
    await page.locator(".defi-code input").focus();
    await x.type(w.code());
    ok("code: too late: says so and leads to a new one", await x.says("alert", "That code is no longer valid. Send a new code.") && await x.at("button", AGAIN) && x.now.invalid !== "true" && await note() === NONE, x.heard);
    Date.now = now;

    await resend();
    await resend();
    ok("code: too many: when to try again, and that the last one still works", await x.says("alert", /^Too many codes in a short time, so no new code was sent\. Try again in \d+ minutes?\. The last code we sent still works\.$/) && await x.at("button", AGAIN) && w.sent.length === 3 && await page.locator(".defi-toast.is-show").count() === 0, x.heard);
    w.run("DELETE FROM auth_email_throttles");
    w.refuse.email = 500;
    await resend();
    ok("code: not delivered: says so, and that the address may be wrong", await x.says("alert", "The code could not be sent to r\u2026\u2060@example.test. Send a new code in a few minutes. If the address is wrong, remove this channel and add it again.") && await note() === NONE, x.heard);
    w.refuse.email = 0;
    w.answer = (u) => (u.pathname.endsWith("/verify") ? [401, { success: false, error: "unauthenticated" }] : null);
    await page.locator(".defi-code input").focus();
    await x.type("12345678");
    ok("code: a session that has ended is not a wrong code", await x.says("alert", "The channel was not confirmed because your session has ended. Sign in again first."), x.heard);
    w.answer = null;
    await x.reread();
    ok("code: once the person is signed in again, the page no longer asks for it", await page.locator(".defi-code [role=alert]").innerText() === "", await page.locator(".defi-code [role=alert]").innerText());
    w.run("DELETE FROM alert_channels");
    await page.locator(".defi-code input").focus();
    await x.type("12345678");
    ok("code: a channel that was removed in another tab: the row goes, and focus with it", await x.says("alert", "That channel was already removed, so there is nothing to confirm.") && await x.at("button", "+ Add channel") && await page.isVisible("#channels-empty"), x.heard);
    ok("code: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- one press is one try, and a channel that changes under an open question ---------- */
  {
    const w = await world(), x = await open(w), { page } = x, confirm = page.getByRole("button", { name: "Confirm " + MAIL, exact: true });
    w.rule("r1", "health_factor", { threshold: 1.3, direction: "below" }, ["email", "email"], { off: true });
    await page.reload();
    const cell = () => page.locator('#rules-tbody td[data-label="Channels"]').innerText(), left = async () => (/You have (\d) tr/.exec(await page.innerText(".defi-code [role=alert]")) || [])[1];
    await x.add("email", MAIL);
    let right = w.code();
    await page.fill(".defi-code input", right === "12345678" ? "12345679" : "12345678");
    await confirm.click();
    await x.says("alert", /You have 4 tries left/);
    await x.halfClick(confirm);
    ok("press: a double click on Confirm uses up one try", await left() === "4", await left());
    await page.locator(".defi-code input").focus();
    await x.holdEnter();
    ok("press: so does an Enter key that is held down, and it asks for no new code", await left() === "3" && w.sent.length === 1, [await left(), w.sent.length]);
    await x.enterTwice(".defi-code input");
    await x.idle();
    ok("press: and two quick presses of Enter", await left() === "2", await left());
    await x.enterTwice(".defi-code [data-channel-resend]");
    await x.idle();
    ok("press: on Send a new code they send one", w.sent.length === 2, w.sent.length);
    await x.enterTwice("[data-channel-del]");
    ok("press: on Remove they ask, and remove nothing", await page.locator("[data-remove-yes]").count() === 1 && w.all("SELECT id FROM alert_channels").length === 1);
    await page.keyboard.press("Escape");
    await page.fill(".defi-code input", "");

    ok("a rule that is off does not say what it waits for, and names a kind of channel once", await cell() === "Email", await cell());
    const knob = page.locator("[data-rule-toggle]");
    await knob.press("Space");
    ok("a rule that is turned on says that nothing is sent yet", await until(cell, (t) => /\n/.test(t)) === "Email\nNothing is sent until your email channel is confirmed." && await knob.evaluate((e) => e === document.activeElement), await cell());
    await knob.press("Space");
    await until(cell, (t) => !/\n/.test(t));
    await page.getByRole("button", { name: "Remove " + MAIL, exact: true }).click();
    await page.locator(".defi-code input").focus();
    await x.type(right = w.code());
    ok("confirmed while its row asks whether to remove it: the question goes, and the row says Confirmed", await x.at("generic", "Confirmed") && await page.locator("#channels-tbody [role=group], .defi-code").count() === 0 && await page.getByRole("button", { name: "Remove " + MAIL, exact: true }).isVisible(), x.now);
    ok("confirmed while every rule for it is off: the page says to turn one on", await x.says("status", "Email channel confirmed. Turn a rule on to get alerts there."), x.heard);
    const question = async () => { await page.getByRole("button", { name: "Remove " + MAIL, exact: true }).click(); const text = (await page.getByRole("group", { name: `Remove ${MAIL}?`, exact: true }).innerText()).split("\n")[0]; await page.keyboard.press("Escape"); return text; };
    ok("removing: a rule that is off is not counted as one that loses its channel", await question() === "Remove this channel? Alerts will no longer be sent there.", await question());
    ok("press: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- adding a channel when something goes wrong on the way ---------- */
  {
    const w = await world(), x = await open(w, { width: 390, height: 844 }), { page } = x, rows = () => page.locator("#channels-tbody tr").count();
    const post = (what) => { w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/channels" ? what : null); };
    await page.click("#channel-new-btn");
    await page.focus("#channel-kind");
    ok("adding: the arrow of a select stays one arrow while it has the focus", await page.evaluate(() => getComputedStyle(document.activeElement).backgroundRepeat) === "no-repeat");
    await page.focus("#channel-cancel");
    await page.keyboard.press("Enter");
    ok("adding: Cancel closes the form and gives the focus back", await x.at("button", "+ Add channel") && await page.isHidden("#channel-form"), x.now);
    const NAN = "A Telegram chat ID is a whole number, such as 123456789. Nothing was added.";
    await x.add("telegram", "@someone");
    ok("adding: what is wrong with a destination stands at its field, and nothing covers either", await x.says("alert", NAN) && await x.at("textbox", /^telegram chat id$/i) && x.now.invalid === "true" && x.now.description === NAN && await x.clear() && await x.clear("#channel-destination-error") && await page.locator(".defi-toast.is-show").count() === 0 && w.sent.length === 0, [x.heard, x.now]);
    await page.keyboard.type("1");
    ok("adding: typing takes it away", (await x.focus()).invalid === "false" && (await x.focus()).description === "", await x.focus());
    await page.click("#channel-cancel");

    post("drop");
    await x.add("email", MAIL);
    ok("adding, no answer: the page does not claim to know, and the address stays typed", await x.says("alert", "No answer from DeFi Scoring, so we can't tell whether the channel was added. Check your connection and try again.") && await x.at("button", "Add") && await page.inputValue("#channel-destination") === MAIL && await rows() === 0, [x.heard, x.now]);
    post("lose");
    await page.keyboard.press("Enter");
    ok("adding, only the answer got lost: the page finds the new channel and goes on with it", await x.says("status", "Email channel added. Enter the code we sent to confirm it.") && await x.at("textbox", "Code") && await page.isHidden("#channel-form") && await rows() === 1 && w.sent.length === 1, [x.heard, x.now, w.sent.length]);
    await x.add("webhook", HOOK);
    ok("adding a webhook, the answer got lost: the page says that the secret did", await x.says("alert", "Webhook channel added, but its signing secret did not arrive. If you need it, remove the channel and add it again.") && await x.at("textbox", "Code") && await rows() === 2, [x.heard, x.now]);
    w.answer = null;
    await x.add("email", "reader@EXAMPLE.test");
    ok("adding what is there already: the page says so, and no second code goes out", await x.says("status", "That email address is already in the list. Enter the code we sent to confirm it.") && await x.at("textbox", "Code") && await rows() === 2 && w.sent.length === 2, [x.heard, x.now]);
    await x.add("webhook", HOOK);
    ok("adding a webhook that is there: and what to do without its secret", await x.says("status", "That webhook is already in the list. Enter the code we sent to confirm it. If you no longer have its signing secret, remove it and add it again.") && await rows() === 2 && w.sent.length === 2, x.heard);

    // Another tab adds one of the same kind, and this request never arrives.
    w.channel("other", "email", "other@example.test", 1);
    post("drop");
    await x.add("email", "mine@example.test");
    ok("adding, no answer: a channel that another tab added is not taken for this one", await x.says("alert", /^No answer from DeFi Scoring, so we can't tell whether the channel was added\./) && await page.inputValue("#channel-destination") === "mine@example.test" && await x.at("button", "Add"), [x.heard, x.now]);
    // Half a minute, a hundred times as fast.
    await page.evaluate(() => { const wait = AbortSignal.timeout; AbortSignal.timeout = (ms) => { AbortSignal.timeout = wait; return wait.call(AbortSignal, ms / 100); }; });
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/channels" ? new Promise(() => {}) : null);
    await page.keyboard.press("Enter");
    ok("adding, an answer that never comes: the form can be used again", await until(() => page.getAttribute("#channel-form [type=submit]", "aria-disabled"), (v) => v === null) === null && await x.says("alert", /^No answer from DeFi Scoring/), x.heard);
    w.answer = null;
    await page.click("#channel-cancel");
    w.run("DELETE FROM alert_channels WHERE id = 'other'");

    // Someone goes on to the rule form while the channel is still being added.
    let go;
    const held = new Promise((r) => { go = r; });
    w.answer = async (u, method) => { if (method === "POST" && u.pathname === "/api/alerts/channels") await held; return null; };
    await page.click("#channel-new-btn");
    await page.selectOption("#channel-kind", "webhook");
    await page.fill("#channel-destination", HOOK + "/3");
    await page.keyboard.press("Enter");
    await page.click("#rule-new-btn");
    await page.waitForSelector("#rule-channels input");
    await page.focus("#rule-threshold");
    await page.keyboard.type("1.");
    go();
    await page.waitForSelector("[data-secret-of]");
    await x.idle();
    await page.keyboard.type("25");
    ok("adding takes long: what is typed elsewhere meanwhile stays there, and the secret is still shown", await page.inputValue("#rule-threshold") === "1.25" && await page.locator("[data-secret-of]").count() === 1 && await x.says("status", /^Webhook channel added\. Copy its signing secret now/), [await page.inputValue("#rule-threshold"), x.heard]);
    w.answer = null;
    await page.click("#rule-cancel");
    w.run("DELETE FROM alert_channels WHERE destination = ?", HOOK + "/3");
    w.run("DELETE FROM auth_email_throttles");
    await x.reread();

    w.answer = (u, method) => (method === "GET" && u.pathname === "/api/alerts/channels" ? [503, { success: false, error: "unavailable" }] : null);
    await x.add("email", "second@example.test");
    ok("added, but the list cannot be read: both sentences agree, and focus is on the way on", await x.says("status", "Email channel added.") && await page.innerText("#channels-error p") === "Your delivery channels could not be loaded just now. The new channel was added. Try again, then enter the code we sent to confirm it." && await x.at("button", "Try again"), [x.heard, x.now, await page.innerText("#channels-error")]);
    w.answer = null;
    await page.keyboard.press("Enter");
    ok("added, and the list is back: it has a field for the code", await until(() => page.getByRole("form", { name: "Confirm second@example.test" }).count(), (n) => n === 1) === 1);
    ok("adding: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- the rule form ---------- */
  {
    const w = await world(), TOKEN = "0x" + "22".repeat(20);
    w.channel("c1", "email", MAIL, 1);
    w.channel("c2", "email", "second@example.test", 1);
    w.channel("c3", "email", "third@example.test", 0);
    w.channel("c4", "telegram", CHAT, 0);
    w.channel("c5", "webhook", HOOK + "/" + "0123456789".repeat(14), 1);
    const x = await open(w, { width: 390, height: 844 }), { page } = x, made = () => w.all("SELECT kind, params_json, channels_json FROM alert_rules ORDER BY created_at").map((r) => Object.values(r).join(" "));
    // The channels are read again when the form opens. The rest of it does not wait.
    let go;
    const held = new Promise((r) => { go = r; });
    w.answer = async (u) => { if (u.pathname === "/api/alerts/channels") await held; return null; };
    await page.click("#rule-new-btn");
    ok("rule form: the number to enter is named before the channels are read", await page.innerText("#rule-threshold-label") === "HF THRESHOLD (ALERT IF BELOW)", await page.innerText("#rule-threshold-label"));
    go();
    w.answer = null;
    const boxes = await until(async () => (await x.tree()).filter((n) => n.role === "checkbox").map((n) => [n.name, n.checked, !!n.disabled].join(" | ")), (l) => l.length === 3);
    ok("rule form: one box for each kind of channel, with every address it stands for", boxes.join() === "Email: reader@example.test, second@example.test, third@example.test (not confirmed) | true | false,Telegram: 4242424242 (not confirmed) | false | true,Webhook: https://hooks.example.com/defiscoring/01\u20260123456789 | false | false", boxes);
    await page.click("#rule-cancel");
    await page.click("#rule-new-btn");
    const NOT_TOKEN = "Enter the token's contract address: 0x and then 40 letters and digits, such as 0x12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab.";
    await page.selectOption("#rule-kind", "price");
    await page.fill("#rule-threshold", "1");
    for (const typed of ["", "0x22", "USDC"]) {
      await page.fill("#rule-token", typed);
      await page.press("#rule-threshold", "Enter");
      ok(`rule form: "${typed}" is no token address, and that is said at its field`, await x.says("alert", NOT_TOKEN) && await x.at("textbox", /^token contract$/i) && x.now.invalid === "true" && x.now.description === NOT_TOKEN && await x.clear("#rule-token-error") && made().length === 0, [x.heard, x.now]);
      await page.keyboard.type("1");
      ok("rule form: typing takes that away", await page.innerText("#rule-token-error") === "" && (await x.focus()).invalid === "false");
    }
    await page.press("#rule-threshold", "Enter");
    await page.selectOption("#rule-kind", "health_factor");
    ok("rule form: and so does another trigger", await page.innerText("#rule-token-error") === "");
    await page.fill("#rule-threshold", "");
    await page.focus("#rule-cancel");
    await page.keyboard.press("Enter");
    ok("rule form: Cancel closes it and gives the focus back", await x.at("button", "+ Add rule") && await page.isHidden("#rule-form"), x.now);

    const HF = "Enter a number above 0, such as 1.5.", PRICE = "Enter a price above 0 without a thousands separator, such as 1800 or 0.95.", POINTS = "Enter a whole number of points above 0, such as 30.";
    const add = async (kind, typed) => {
      if (await page.isHidden("#rule-form")) await page.click("#rule-new-btn");
      await page.waitForSelector("#rule-channels input:enabled");
      await page.selectOption("#rule-kind", kind);
      if (kind === "price") await page.fill("#rule-token", TOKEN);
      await page.fill("#rule-threshold", typed);
      await page.press("#rule-threshold", "Enter");
    };
    for (const [kind, typed, want] of [["health_factor", "abc", HF], ["health_factor", "-1", HF], ["health_factor", "0", HF], ["score_change", "30.5", POINTS], ["price", "1,800", PRICE], ["price", "1.800,50", PRICE]]) {
      await add(kind, typed);
      ok(`rule form: "${typed}" for ${kind.replace("_", " ")} is not guessed at. The field says what to enter and keeps the focus`, await x.says("alert", want) && await x.at("textbox", /./) && x.now.invalid === "true" && x.now.description === want && await page.evaluate(() => document.activeElement.id) === "rule-threshold" && await page.inputValue("#rule-threshold") === typed && await x.clear() && await x.clear("#rule-threshold-error") && made().length === 0, [x.heard, x.now, made()]);
    }
    await page.selectOption("#rule-kind", "liquidation_risk");
    ok("rule form: another trigger takes that sentence away", await page.innerText("#rule-threshold-error") === "");
    for (const [kind, typed, params] of [["health_factor", "1,3", '{"threshold":1.3,"direction":"below"}'], ["liquidation_risk", "1.05", '{"threshold":1.05}'], ["score_change", "30", '{"delta":30,"direction":"down"}'], ["price", "0,95", `{"token":"${TOKEN}","chain":"ethereum","threshold":0.95,"direction":"below"}`]]) {
      const before = made().length;
      await add(kind, typed);
      const now = await until(made, (l) => l.length > before);
      ok(`rule form: "${typed}" for ${kind.replace("_", " ")} is stored as typed, and email once`, now.length === before + 1 && now.includes(`${kind} ${params} ["email"]`) && await x.at("button", "+ Add rule"), now);
    }
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/rules" ? "lose" : null);
    const before = made().length;
    await add("health_factor", "1.2");
    ok("rule form, only the answer got lost: the page finds the new rule, and there is one", await until(() => page.isHidden("#rule-form"), (v) => v) && await x.says("status", "Rule added and turned on: health factor below 1.2 for 0x1111\u20261111.") && made().length === before + 1, [x.heard, made()]);
    // Another tab adds a rule of that kind for that wallet, and this one never arrives.
    w.rule("other", "health_factor", { threshold: 1.05, direction: "below" }, ["email"]);
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/rules" ? "drop" : null);
    await add("health_factor", "1.6");
    ok("rule form, no answer: a rule that another tab added is not taken for this one", await x.says("alert", /^No answer from DeFi Scoring, so we can't tell whether the rule was added\./) && await page.isVisible("#rule-form"), x.heard);
    w.answer = null;
    ok("rule form: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- what a smaller plan, or none, means for what is there ---------- */
  {
    const w = await world({ plan: "pro" });
    w.channel("c1", "webhook", HOOK, 1);
    w.rule("r1", "health_factor", { threshold: 1.3, direction: "below" }, ["webhook"]);
    const x = await open(w, { width: 390, height: 844 }), { page } = x, NEEDS = "webhooks are part of the Plus plan.";
    const cell = (table, label) => page.locator(`#${table}-tbody td[data-label="${label}"]`).innerText();
    ok("Pro: a webhook that is confirmed, and a rule that only goes there, say that nothing is sent", /Confirmed\nNothing is sent there, because webhooks are part of the Plus plan\.$/.test(await cell("channels", "Status")) && await cell("rules", "Channels") === "Webhook\nNothing is sent, because " + NEEDS, [await cell("channels", "Status"), await cell("rules", "Channels")]);
    await page.click("#rule-new-btn");
    const c = await until(() => x.find("checkbox", /./), (n) => n);
    ok("Pro: the rule form cannot choose the webhook, and says to add another channel", c.name === `Webhook: ${HOOK} (part of the Plus plan)` && c.disabled === true && /Add a delivery channel above first\.$/.test(await page.innerText("#rule-channels")), [c, await page.innerText("#rule-channels")]);
    w.run("UPDATE subscriptions SET status = 'canceled'");
    await page.evaluate(() => window.DefiAuth.refresh());
    const paywall = page.locator("#alerts-paywall");
    ok("the plan ends while the rule form is open: the form closes, and what is kept is still there", await until(() => page.isVisible("#alerts-plan-ended"), (v) => v) && await page.isHidden("#rule-form") && await page.isVisible("#rules-table") && await page.isVisible("#channels-table"));
    w.run("UPDATE subscriptions SET status = 'active', tier = 'free'");
    await page.evaluate(() => window.DefiAuth.refresh());
    ok("someone who never had one is not told that, and sees no lists", await paywall.isVisible() && !(await paywall.innerText()).includes("has ended") && await page.isHidden("#alerts-app"), await paywall.innerText());
    ok("plans: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- after a paid plan has ended ---------- */
  {
    const w = await world(), more = 'button:visible:is(#channel-new-btn, #rule-new-btn, [type=submit], [data-channel-resend])';
    w.channel("c1", "webhook", HOOK, 1);
    w.channel("c2", "email", MAIL, 0);
    w.rule("r1", "health_factor", { threshold: 1.3, direction: "below" }, ["webhook", "email"]);
    w.rule("r2", "approval_change", {}, ["telegram"], { off: true });
    w.run("UPDATE subscriptions SET status = 'canceled'");
    const x = await open(w, { width: 390, height: 844 }), { page } = x, app = page.locator("#alerts-app"), ids = (table) => w.all(`SELECT id FROM ${table} ORDER BY id`).map((r) => r.id).join();
    await page.waitForSelector("#alerts-plan-ended");
    ok("a plan that ended: the page says what happens to the alerts", (await page.innerText("#alerts-paywall")).includes("Your paid plan has ended, so your alerts are paused. Your rules and channels are kept below. They start again when you have a paid plan, and you can remove them at any time."), await page.innerText("#alerts-paywall"));
    const text = await until(() => app.innerText(), (t) => /No alerts yet/.test(t));
    ok("a plan that ended: both lists are there, without a way to add or confirm something that would be refused", await page.locator("#channels-tbody tr").count() === 2 && await page.locator("#rules-tbody tr").count() === 2 && await app.locator(more).count() === 0 && !/Nothing is sent|\bAdd a|5-minute|you see it here/.test(text), text);
    const fits = await x.fits();
    ok("a plan that ended: it fits a phone", fits.side <= 0 && !fits.out.length, fits);
    await page.locator("[data-rule-toggle=r2]").focus();
    await page.keyboard.press("Space");
    ok("a plan that ended: a rule that is turned on says when it starts", await x.says("status", "Rule turned on: any new risky approval for 0x1111\u20261111. It starts when you have a paid plan again."), x.heard);
    await page.focus("[data-channel-del=c1]");
    await page.keyboard.press("Enter");
    ok("a plan that ended: the question before a channel is removed says nothing about alerts, as none are sent", await page.innerText("[role=group]:has(> div > [data-remove-yes])") === "Remove this channel?\nRemoveKeep", await page.innerText("#channels-tbody"));
    await page.waitForTimeout(600); // an answer in the first half second counts as a double press
    await page.keyboard.press("Enter");
    ok("a plan that ended: a channel can be removed", await x.says("status", "Webhook channel removed.") && ids("alert_channels") === "c2" && await x.at("button", "Remove " + MAIL), [ids("alert_channels"), x.now]);
    for (const [id, table, title] of [["c2", "alert_channels", "Delivery channels"], ["r1", "alert_rules"], ["r2", "alert_rules", "Alert rules"]]) {
      await page.focus(`[data-${table === "alert_rules" ? "rule" : "channel"}-del=${id}]`);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(600);
      await page.keyboard.press("Enter");
      const gone = await until(() => ids(table), (l) => !l.includes(id));
      await until(() => page.locator(`tr[data-id=${id}]`).count(), (n) => n === 0); // the page takes the next press once it has the answer
      if (title) ok(`a plan that ended: so can the last one, and the focus goes to the title "${title}"`, gone === "" && await until(() => page.evaluate(() => document.activeElement.textContent), (t) => t === title) === title && await x.clear(), [gone, await page.evaluate(() => document.activeElement.outerHTML)]);
    }
    await x.reread();
    ok("a plan that ended: the empty lists do not say to add anything", /No delivery channels yet\.\n[^]*No rules configured yet\.\n[^]*No alerts yet\.$/.test((await app.innerText()).trim()), await app.innerText());
    const read = page.waitForResponse((r) => r.url().includes("/api/alerts/deliveries"));
    await page.reload();
    await read;
    await page.waitForSelector("#alerts-paywall");
    ok("a plan that ended, and nothing stored: only the plans are offered", await page.isHidden("#alerts-app") && await page.isHidden("#alerts-plan-ended"), await page.innerText("#alerts-paywall"));

    // The other two ways a paid plan can be over.
    w.channel("c3", "email", MAIL, 0);
    const past = Date.now() - MIN, note = () => page.innerText("#alerts-plan-ended"), link = () => page.locator("#alerts-paywall a").innerText();
    w.run("UPDATE subscriptions SET status = 'active', cancel_at_period_end = 1, current_period_end = ?", past);
    await x.reread();
    ok("a plan that was ended for the end of the month: the same", /^Your paid plan has ended, /.test(await note()) && await page.isVisible("#channels-table") && await app.locator(more).count() === 0, await note());
    w.run("UPDATE subscriptions SET status = 'past_due', cancel_at_period_end = 0");
    await x.reread();
    ok("a payment that did not go through: the page says that, and where to update it", await note() === "Your last payment did not go through, so your alerts are paused. Your rules and channels are kept below. They start again once your payment is updated, and you can remove them at any time." && /^update payment$/i.test(await link()) && await page.isVisible("#channels-table") && await app.locator(more).count() === 0, [await note(), await link()]);
    w.run("UPDATE subscriptions SET status = 'canceled'");
    await x.reread();

    w.answer = (u) => (u.pathname === "/api/alerts/rules" ? [503, { success: false, error: "down" }] : null);
    await x.reread();
    ok("a plan that ended, and a list that cannot be read: it says so", await page.isVisible("#alerts-plan-ended") && /Your alert rules could not be loaded just now\./.test(await page.innerText("#rules-error")), await page.innerText("#alerts-app"));
    w.answer = null;
    await page.click("[data-channel-del=c3]");
    w.run("UPDATE subscriptions SET status = 'active'");
    await x.reread();
    ok("a paid plan again while a row asks whether to remove it: the question stays, and the code comes after it", await page.locator("[data-remove-yes]").count() === 1 && await page.isHidden("#alerts-paywall") && (await page.keyboard.press("Escape"), await page.locator(".defi-code").count()) === 1);
    ok("a paid plan again: channels and rules can be added and confirmed", await page.isHidden("#alerts-paywall") && await app.locator(more).count() === 4 && await page.isVisible("#channel-new-btn") && await page.isVisible("#rule-new-btn"), await app.locator(more).allInnerTexts());
    // The plan ends while a code is being typed. What the page shows does not blink.
    await page.focus(".defi-code input");
    await page.keyboard.type("1234");
    let hidden = 0;
    await page.exposeFunction("wasHidden", () => { hidden++; });
    await page.evaluate(() => { const el = document.getElementById("alerts-app"); new MutationObserver(() => { if (el.style.display === "none") window.wasHidden(); }).observe(el, { attributes: true }); });
    w.run("UPDATE subscriptions SET status = 'canceled'");
    await x.reread();
    ok("the plan ends while a code is being typed: the lists stay, and the focus goes to what happened", hidden === 0 && await page.evaluate(() => document.activeElement.id) === "alerts-plan-ended" && await x.clear() && await page.locator(".defi-code").count() === 0, [hidden, await page.evaluate(() => document.activeElement.outerHTML.slice(0, 80))]);
    w.run("UPDATE subscriptions SET status = 'active'");
    await x.reread();
    ok("a plan that ended, and a new one: the page offers plans no longer", await page.isHidden("#alerts-paywall") && await page.isHidden("#alerts-plan-ended"));
    await page.click("[data-channel-del=c3]");
    w.run("UPDATE subscriptions SET status = 'canceled'");
    await x.reread();
    ok("the plan ends while a row asks whether to remove it: the question stays, without the code", await page.locator("[data-remove-yes]").count() === 1 && await page.locator(".defi-code").count() === 0);
    ok("a plan that ended: no page errors", x.errors.filter((e) => !/503/.test(String(e))).length === 0, x.errors);
    await x.ctx.close();
  }

  /* ---------- the address someone signs in with, and servers that cannot send ---------- */
  {
    const w = await world({ proven: "me@example.test" }), x = await open(w), { page } = x;
    await page.click("#channel-new-btn");
    ok("own address: the form says that it needs no code", /me@example\.test needs no code, because you sign in with it\./.test(await page.innerText("#email-hint")), await page.innerText("#email-hint"));
    await page.click("#channel-new-btn");
    await x.add("email", "me@Example.Test");
    ok("own address: confirmed at once, without a message, and the page says why", await x.says("status", "Email channel added. It is confirmed, because you sign in with that address.") && /Confirmed/.test(await page.innerText('#channels-tbody td[data-label="Status"]')) && await page.locator(".defi-code").count() === 0 && w.sent.length === 0, x.heard);
    ok("own address: focus is back on + Add channel", await x.at("button", "+ Add channel"), x.now);
    delete w.env.GMAIL_SENDER;
    delete w.env.TELEGRAM_BOT_TOKEN;
    for (const [kind, to, what] of [["email", MAIL, "email"], ["telegram", CHAT, "Telegram messages"]]) {
      if (await page.isVisible("#channel-form")) await page.click("#channel-new-btn");
      await x.add(kind, to);
      ok(`${kind} is not set up: nothing is added, and the address stays in the form`, await x.says("alert", `We can't send ${what} at the moment, so the channel was not added. Try again later.`) && await page.inputValue("#channel-destination") === to && await page.locator("#channels-tbody tr").count() === 1, x.heard);
    }
    await x.ctx.close();
  }
  {
    // Removing and adding again does not get around the limit, and the page says when.
    const w = await world(), x = await open(w), { page } = x;
    for (let i = 0; i < 3; i++) {
      await x.add("email", MAIL);
      await page.click("[data-channel-del]");
      await page.waitForTimeout(520);
      await page.keyboard.press("Enter");
      await page.waitForSelector("#channels-empty", { state: "visible" });
    }
    await x.add("email", MAIL);
    ok("limit: a fourth code to one address is refused, nothing is added and the address stays typed", await x.says("alert", /^Too many codes in a short time, so the channel was not added\. Try again in \d+ minutes?\.$/) && w.sent.length === 3 && await page.isVisible("#channels-empty") && await page.inputValue("#channel-destination") === MAIL, x.heard);
    await x.ctx.close();
  }

  /* ---------- the first-run tour: the address someone signs in with, in one press ---------- */

  const NO_ADDRESS = "There is no email address for alerts yet, so no rule was made. ", CREATE = "Create rule \u2192";
  const stored = (w) => JSON.stringify([w.env.HEALTH_DB.db.prepare("SELECT kind, destination, is_verified FROM alert_channels ORDER BY created_at, destination").all(), w.env.HEALTH_DB.db.prepare("SELECT kind, params_json, channels_json FROM alert_rules").all()].map((l) => l.map((r) => Object.values(r).join(" "))));
  const RULE = 'health_factor {"threshold":1.3,"direction":"below"} ["email"]';
  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
    const OWN = "a-rather-long-name.with-parts@mail-of-a-company.example.test";
    const w = await world({ proven: OWN }), x = await open(w, { width, height, tour: "/dashboard/alerts/" }), { page } = x, n = (s) => `tour @${width}: ${s}`;
    const inside = () => page.evaluate(() => { const d = document.getElementById("defi-ob"), b = d.getBoundingClientRect(); return d.scrollWidth <= d.clientWidth && [...d.querySelectorAll("#defi-ob-body button")].every((e) => { const r = e.getBoundingClientRect(); return r.left >= b.left && r.right <= b.right && r.height >= (e.matches(".defi-btn") ? 44 : 24); }); });
    await x.tab(CREATE);
    await page.keyboard.press("Enter");
    ok(n("without an address for alerts no rule is made, and the reason is announced"), await x.says("status", NO_ADDRESS + "We can use the one you sign in with, or you can add another on the Alerts page.") && stored(w) === "[[],[]]", [x.heard, stored(w)]);
    ok(n("one button offers the address of the account. It has the focus, and it fits"), await x.at("button", "Send alerts to " + OWN) && await x.clear() && await inside() && await page.locator("#ob-create-rule").count() === 0, x.now);
    await page.keyboard.press("Enter");
    ok(n("one press adds it, confirmed and without a message, and makes the rule"), await x.says("status", `\u2713 Rule active. Rules are evaluated on a 5-minute schedule, and we'll email ${OWN} when this one sees a health factor below 1.3.`) && stored(w) === JSON.stringify([[`email ${OWN} 1`], [RULE]]) && w.sent.length === 0, [x.heard, stored(w)]);
    ok(n("the Alerts page behind it lists both"), await until(() => page.evaluate(() => [document.getElementById("channels-tbody").textContent, document.querySelectorAll("#rules-tbody tr").length]), ([t, r]) => t.includes(OWN) && r === 1).then(([t, r]) => t.includes(OWN) && r === 1));
    ok(n("Next has the focus, and leads to the last step"), await x.at("button", "Next \u2192") && await x.clear() && await inside() && (await page.keyboard.press("Enter"), await x.at("heading", "You're all set")), x.now);
    w.run("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 640, '{\"model\":\"2026.12\",\"coverage\":1,\"health_factor\":1.25}', ?)", WALLET, Date.now() - MIN);
    await w.scan();
    ok(n("the scheduled run sends the alert of that rule to that address"), w.sent.length === 1 && w.sent[0].to === OWN && /health factor/i.test(w.sent[0].text), w.sent.map((m) => [m.kind, m.to]));
    ok(n("no page errors, and what the button does was loaded once"), x.errors.length === 0 && x.files === 1, [x.errors, x.files]);
    await x.ctx.close();
  }
  {
    // What the button does is lost on the way, twice, and then slow.
    let go, asked = 0, file = (route) => route.abort();
    const held = new Promise((r) => { go = r; }), w = await world({ proven: "me@example.test" });
    w.answer = (u) => { if (u.pathname === "/api/alerts/channels") asked++; return null; };
    const x = await open(w, { width: 320, height: 568, tour: "/dashboard/", file: (route) => file(route) }), { page } = x;
    const height = () => page.evaluate(() => document.getElementById("defi-ob-body").getBoundingClientRect().height);
    await page.focus("#ob-create-rule");
    for (const time of ["", " again"]) {
      await page.keyboard.press("Enter");
      ok("tour: when a part of the page does not load it says so" + time + ", and the button keeps the focus and stays in view", await x.says("status", "Part of this page did not load, so no rule was made. Check your connection and try again.") && await x.at("button", CREATE) && !x.now.busy && await x.clear() && asked === 0, [x.heard, x.now, asked]);
    }
    file = async (route) => { await held; return route.continue(); };
    const before = await height();
    await page.keyboard.press("Enter");
    const waits = await x.at("button", "Creating\u2026") && x.now.busy && await height() === before;
    await page.keyboard.press("Enter");
    go();
    ok("tour: a press before that part is there waits for it without moving anything, and counts once", waits && await x.says("status", NO_ADDRESS + "We can use the one you sign in with, or you can add another on the Alerts page.") && await x.at("button", "Send alerts to me@example.test") && asked === 1, [waits, x.heard, x.now, asked]);
    ok("tour: no page errors when a part of the page is lost or slow", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }
  {
    // No address that is known to be theirs: what to do instead, and the tour is over when they go there.
    const w = await world(), x = await open(w, { width: 390, height: 844, tour: "/dashboard/" }), { page } = x;
    await page.focus("#ob-create-rule");
    await page.keyboard.press("Enter");
    ok("tour: without an address to offer it says what to do, and the focus stays", await x.says("status", NO_ADDRESS + "Add one on the Alerts page and confirm it with the code we send. Then make the rule there.") && await x.at("button", CREATE) && await page.locator(".defi-ob__offer").count() === 0, x.heard);
    await x.tab("Alerts page", "Shift+Tab");
    await page.keyboard.press("Enter");
    await page.waitForURL("**/dashboard/alerts/");
    await page.waitForSelector("#channels-empty", { state: "visible" });
    ok("tour: the link leads to the Alerts page, and the tour does not open over it", await page.locator(".defi-ob-backdrop.is-open").count() === 0 && await x.tab("+ Add channel") && stored(w) === "[[],[]]");
    await x.ctx.close();
  }
  {
    // An address that still waits for its code, and what can go wrong on the way.
    const w = await world({ proven: "me@example.test" });
    w.run("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c1', 'u1', 'email', ?, 0, 1)", MAIL);
    const x = await open(w, { width: 320, height: 568, tour: "/dashboard/" }), { page } = x, waiting = `[["email ${MAIL} 0"],[]]`, both = JSON.stringify([[`email ${MAIL} 0`, "email me@example.test 1"], [RULE]]);
    const offer = page.locator(".defi-ob__offer"), press = async (says) => { await page.keyboard.press("Enter"); return x.says("status", says); };
    await page.focus("#ob-create-rule");
    ok("tour: an address that is not confirmed is called that, and the other one is offered", await press("Your alert email address is not confirmed yet, so no rule was made. We can use the one you sign in with, or you can confirm yours on the Alerts page.") && await x.at("button", "Send alerts to me@example.test") && stored(w) === waiting, x.heard);
    await x.halfClick(offer);
    ok("tour: a double click does not accept the offer that it brought up", stored(w) === waiting && await offer.count() === 1, stored(w));
    const { GMAIL_SENDER } = w.env;
    delete w.env.GMAIL_SENDER;
    ok("tour: when we cannot send mail, nothing is stored and the page says so", await press("We can't send email right now, so no rule was made. Try again later.") && await x.at("button", "Send alerts to me@example.test") && stored(w) === waiting, x.heard);
    w.env.GMAIL_SENDER = GMAIL_SENDER;
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/rules" ? [402, { success: false, error: "alert_limit_reached", limit: 10, current: 10 }] : null);
    ok("tour: no room for another rule is said in words", await press("Your plan has no room for another alert rule, so none was made. Remove one on the Alerts page first."), x.heard);
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/rules" ? "drop" : null);
    const lost = "No answer from DeFi Scoring, so we can't tell whether the rule was made. Check your connection and try again.";
    ok("tour: no answer: it does not claim to know, and the button works again", await press(lost) && await x.at("button", "Send alerts to me@example.test") && !x.now.busy, [x.heard, x.now]);
    let go;
    const held = new Promise((r) => { go = r; }), height = () => page.evaluate(() => document.getElementById("defi-ob-body").getBoundingClientRect().height), before = await height();
    w.answer = async (u, method) => { if (method !== "POST" || u.pathname !== "/api/alerts/rules") return null; await held; return "drop"; };
    await page.keyboard.press("Enter");
    const again = [await x.at("button", "Creating\u2026"), !(await x.tree()).some((n) => n.role === "status" && n.text === lost), await height() === before];
    go();
    again.push(await x.says("status", lost));
    ok("tour: while it tries again the last answer is gone and nothing moves, and the same answer is announced anew", again.every(Boolean), [again, before, x.heard]);
    w.answer = null;
    ok("tour: another press makes the rule, and the address is not added a second time", await press(/^\u2713 Rule active\..* we'll email me@example\.test when/) && stored(w) === both && w.sent.length === 0, [x.heard, stored(w)]);
    await x.halfClick(page.getByRole("button", { name: "Next \u2192" }));
    ok("tour: nor does a double click take the result away unread", await x.at("button", "Next \u2192") && await page.locator("#defi-ob-title").innerText() === "Stay protected", x.now);
    ok("tour: no page errors", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  {
    // An Enter key that is held down, answers that get lost, and a page that is left before Next.
    const w = await world({ proven: "me@example.test" });
    w.channel("c1", "email", "me@example.test", 0); // added when it still needed a code
    const x = await open(w, { width: 390, height: 844, tour: "/dashboard/" }), { page } = x, one = JSON.stringify([["email me@example.test 1"], [RULE]]);
    await page.focus("#ob-create-rule");
    await x.holdEnter();
    ok("tour: an Enter key that is held down makes the offer, and does not accept it", await x.at("button", "Send alerts to me@example.test") && stored(w) === '[["email me@example.test 0"],[]]', [x.now, stored(w)]);
    w.answer = (u, method) => (method === "POST" && u.pathname === "/api/alerts/rules" ? "lose" : null);
    await x.holdEnter();
    ok("tour: an address that is there already is confirmed, not added again, and a rule whose answer got lost is found", await x.says("status", /^\u2713 Rule active\..* we'll email me@example\.test when/) && stored(w) === one, [x.heard, stored(w)]);
    ok("tour: nor does the held key take that result away unread", await x.at("button", "Next \u2192") && await page.locator("#defi-ob-title").innerText() === "Stay protected", x.now);
    w.answer = null;
    await page.reload();
    ok("tour: when the page is left before Next, it goes on after the rule", await x.at("heading", "You're all set"), x.now);
    await page.evaluate(() => localStorage.setItem("defi_onboarding_state", '{"status":"in_progress","step":3}'));
    await page.reload();
    await page.focus("#ob-create-rule");
    await page.keyboard.press("Enter");
    ok("tour: a rule that is there already is not made a second time", await x.says("status", /^\u2713 Rule active\./) && stored(w) === one, [x.heard, stored(w)]);
    ok("tour: no page errors when answers get lost", x.errors.length === 0, x.errors);
    await x.ctx.close();
  }

  {
    // Rules that are there already but do not do what the suggested one does.
    const w = await world();
    w.channel("c1", "email", MAIL, 1);
    const HF = { threshold: 1.3, direction: "below" };
    w.rule("off", "health_factor", HF, ["email"], { off: true });
    w.rule("wallet", "health_factor", HF, ["email"]);
    w.run("UPDATE alert_rules SET wallet_address = ? WHERE id = 'wallet'", "0x" + "22".repeat(20));
    w.rule("telegram", "health_factor", HF, ["telegram"]);
    w.rule("limit", "health_factor", { ...HF, threshold: 1.05 }, ["email"]);
    const x = await open(w, { tour: "/dashboard/" }), count = () => w.all("SELECT id FROM alert_rules").length;
    await x.enterTwice("#ob-create-rule");
    ok("tour: one that is off, for another wallet, for Telegram or with another limit is not taken for it, and two quick presses make one", await x.says("status", /^\u2713 Rule active\./) && count() === 5, [x.heard, count()]);
    await x.ctx.close();
  }

  /* ---------- what removing a channel means for the rules, and the loading lines ---------- */
  {
    const w = await world({ proven: "me@example.test" });
    for (const [id, channels] of [["r1", '["email"]'], ["r2", '["email","webhook"]']]) w.run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES (?, 'u1', ?, 'health_factor', '{\"threshold\":1.3,\"direction\":\"below\"}', ?, 1, 1)", id, WALLET, channels);
    let go;
    const held = new Promise((r) => { go = r; });
    w.answer = async (u, method) => { if (method === "GET" && u.pathname.startsWith("/api/alerts/")) await held; return null; };
    const later = open(w), page = await until(async () => browser.contexts().flatMap((c) => c.pages())[0], (p) => p);
    const loading = await until(() => page.evaluate(() => ["channels", "rules", "deliveries"].map((k) => { const e = document.getElementById(k + "-loading"); return e && e.offsetHeight ? e.getAttribute("role") + ": " + e.textContent : null; })).catch(() => []), (l) => l.length === 3 && l.every(Boolean));
    ok("loading: each list says that it is loading, and none says that it is empty", loading.join("|") === "status: Loading your delivery channels\u2026|status: Loading your alert rules\u2026|status: Loading your recent triggers\u2026" && await page.locator("#channels-empty:visible, #rules-empty:visible, #deliveries-empty:visible").count() === 0, loading);
    await page.click("#rule-new-btn");
    await page.getByLabel("HF threshold (alert if below)").fill("abc", { timeout: 2000 }).catch(() => {});
    await page.keyboard.press("Enter");
    const wrong = await until(() => page.innerText("#rule-threshold-error"), Boolean);
    ok("loading: the rule form already says what to enter", wrong === "Enter a number above 0, such as 1.5.", wrong);
    await page.click("#rule-cancel");
    go();
    const x = await later;
    w.answer = null;
    await x.add("email", "me@example.test");
    await x.add("webhook", HOOK);
    await page.locator("[data-webhook-secret-dismiss]").press("Enter");
    await x.type(w.code());
    await x.says("status", "Webhook channel confirmed. Alerts can be sent there now.");
    const question = async (to) => { await page.getByRole("button", { name: "Remove " + to, exact: true }).click(); const text = (await page.getByRole("group", { name: `Remove ${to}?`, exact: true }).innerText()).split("\n")[0]; const f = await x.focus(); await page.keyboard.press("Escape"); return [text, f.role, f.name, f.description]; };
    const only = "Alerts will no longer be sent there, and 1 rule will be sent nowhere.", other = "Alerts will no longer be sent there.";
    const [mail, hook] = [await question("me@example.test"), await question(HOOK)];
    ok("removing: the question says which rules lose their only channel, and the button is described by it", JSON.stringify([mail, hook]) === JSON.stringify([["Remove this channel? " + only, "button", "Remove", only], ["Remove this channel? " + other, "button", "Remove", other]]), [mail, hook]);
    ok("removing: no page errors", x.errors.length === 0 && x.windows.length === 0, [x.errors, x.windows]);
    await x.ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
