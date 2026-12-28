#!/usr/bin/env node
// The alert inbox and quiet hours at /research/alerts/ (#721, #228) in a real
// Chromium at 1280px and 390px, against the real account routes over the
// node:sqlite D1 shim. Accounts, assets and figures are synthetic.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/alert-inbox-a11y.cjs
"use strict";
const path = require("path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("research/alerts/index.html");
const c = H.counter(), ok = c.check, DAY = 86400_000, T0 = Date.parse("2026-12-10T12:00:00Z"), MIN = 60_000;
const A1 = "ast_" + "1".repeat(26), RULE = "sar_" + "1".repeat(26);

async function world() {
  const [{ D1 }, { handleAccountRiskV1 }, { signSessionToken }] = await Promise.all([import("./d1.mjs"), import("../worker/handlers/account-risk-v1.js"), import("../worker/lib/auth.js")]);
  const db = new D1(path.join(__dirname, "../migrations")), run = (s, ...b) => db.db.prepare(s).run(...b), now = Date.now();
  for (const [u, n] of [["usr_a", "a1"], ["usr_b", "b2"]]) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, "0x" + n.repeat(20));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u, u, "0x" + n.repeat(20), now, now + DAY, now);
  }
  run("INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at, verified_at) VALUES ('ch_1', 'usr_a', 'email', 'x@example.invalid', 'Work', 1, 1, 2)");
  const w = { db, run, user: "usr_a", env: { HEALTH_DB: db, SESSION_HMAC_KEY: "k", ACCOUNT_RISK_API_ENABLED: "true" }, log: [] };
  w.rule = () => run("INSERT INTO subject_alert_rules (id, user_id, target_type, target_id, metric, metric_label, unit, comparator, trigger_level, clear_level, channels_json, status, version, coverage, gap_since, created_at, updated_at) VALUES (?, 'usr_a', 'asset', ?, 'coverage', 'Evidence coverage', '%', 'below', 80, 85, '[\"ch_1\"]', 'active', 1, 'lost', ?, 1, 1)", RULE, A1, T0 + 200 * MIN);
  const content = (type, value, extra = {}) => ({ metric: "coverage", metric_label: "Evidence coverage", unit: "%", comparator: "below", trigger: 80, clear: 85, subject_type: "asset", subject_id: A1, event: type, value, as_of: new Date(T0).toISOString(), ...extra });
  w.event = (id, type, at, value, { body = {}, extra = {}, delivery } = {}) => {
    run("INSERT INTO subject_alert_events (id, rule_id, type, at, event_json, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, RULE, type, at, JSON.stringify({ content: content(type, value, extra), ...body }), at);
    if (delivery) run("INSERT INTO subject_alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, event_id, reason, delivered_at) VALUES (?, ?, 'ch_1', 'usr_a', ?, ?, '{}', ?, ?, ?)", "dl_" + id, RULE, at, delivery.status, id, delivery.reason ?? null, delivery.at ?? null);
  };
  w.fill = () => {
    w.rule();
    w.event("ev:1", "breached", T0 + 5 * MIN, 60, { delivery: { status: "sent", at: T0 + 6 * MIN } });
    w.event("ev:2", "corrected", T0 + 90 * MIN, 75, { body: { previous_value: 60 }, extra: { correction: { corrects_event_id: "ev:1" } }, delivery: { status: "failed", reason: "outcome_unknown" } });
    w.event("ev:3", "coverage_lost", T0 + 215 * MIN, null, { body: { since: T0 + 200 * MIN } });
  };
  w.api = async (u, route) => {
    const q = route.request(), m = q.method();
    if (!u.pathname.startsWith("/api/v1/alerts")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    w.log.push({ m, p: u.pathname });
    if (w.lose === m) return route.abort();
    const h = { "content-type": "application/json", ...(w.user ? { cookie: "ds_session=" + signSessionToken("ses_" + w.user, "k") } : {}) };
    if (q.headers()["if-match"]) h["if-match"] = q.headers()["if-match"];
    const r = await handleAccountRiskV1(new Request("https://defiscoring.test" + u.pathname + u.search, { method: m, headers: h, body: q.postData() || undefined }), w.env);
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
  };
  return w;
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const heard = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector("#alert-inbox [data-defi-live]")?.textContent || ""), re.source, { timeout: 4000 }).then(() => true, () => false);
  const press = async (page, sel, k = "Enter") => { await page.focus(sel); await page.keyboard.press(k); };
  const msg = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById("ai-q-msg")?.textContent || ""), re.source, { timeout: 4000 }).then(() => true, () => false);
  const open = async (w, vp) => {
    const x = await H.newPage(browser, base, { width: vp, height: 844, api: w.api });
    await x.page.goto(base + "/research/alerts/");
    await x.page.waitForFunction(() => !document.getElementById("ai-body").hasAttribute("aria-busy"));
    return x;
  };
  try {
    H.runIdentity(browser);
    for (const vp of [1280, 390]) {
      const n = (s) => `${vp}px ${s}`;
      let w = await world(); w.user = null;
      let { ctx, page, errors } = await open(w, vp);
      ok(n("signed out: asks to sign in, shows no alert and no form"), !!(await page.$("[data-access-reason]")) && !(await page.$("[data-event], form#ai-q")));
      await ctx.close();
      w = await world(); w.lose = "GET";
      ({ ctx, page, errors } = await open(w, vp));
      ok(n("service down: does not say that there are none"), /does not mean that there are none/.test(await page.textContent("#ai-body")) && !/No alert/.test(await page.textContent("#ai-body")));
      await ctx.close();
      w = await world();
      ({ ctx, page, errors } = await open(w, vp));
      ok(n("nothing yet: says that no rule exists; no quiet hours are claimed"), /no threshold rule yet/.test(await page.textContent("#ai-body")) && /No quiet hours are set/.test(await page.textContent("#ai-q-now")));
      await ctx.close();

      w = await world(); w.fill();
      ({ ctx, page, errors } = await open(w, vp));
      const li = (id) => page.textContent(`[id="ev-${id}"]`), t = (id, k) => page.textContent(`[id="ev-${id}"] [data-t="${k}"]`);
      ok(n("four separate times on an alert"), /2026-12-10 12:00 UTC/.test(await t("ev:1", "observed")) && /12:05/.test(await t("ev:1", "detected")) && /12:06/.test(await t("ev:1", "sent")) && /Not yet/.test(await t("ev:1", "acknowledged")));
      ok(n("missing data is an interrupted check, never fine or cleared"), /Check interrupted/.test(await li("ev:3")) && /does not mean that the figure is fine/.test(await li("ev:3")) && !/within your level/.test(await li("ev:3")));
      ok(n("rules without data come first"), await page.$eval("#ai-body section", (s) => s.dataset.section) === "interrupted");
      ok(n("a delivery that is not confirmed is not called sent"), /Not confirmed.*may have arrived; not resent/s.test(await t("ev:2", "sent")) && !(await page.$('[id="ev-ev:2"] [data-delivery="sent"]')), await t("ev:2", "sent"));
      ok(n("the page promises no lead time"), /can arrive late or not at all/.test(await page.textContent(".rs-lede")));
      ok(n("no sideways scroll"), await H.horizontalOverflow(page) <= 0, await H.horizontalOverflow(page));
      const small = await page.$$eval("#ai-body button, #ai-body select, #ai-body input:not([type=checkbox]), #ai-body .ai-days label", (l) => l.filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.id || e.textContent.trim()));
      ok(n("controls are at least 44px high"), !small.length, small);
      ok(n("each acknowledge button has its own name"), await page.$$eval("[data-ack]", (l) => l.length === 3 && new Set(l.map((b) => b.getAttribute("aria-label"))).size === 3));
      ok(n("one h1, headings without a gap"), await page.$$eval("#alert-inbox h1, #alert-inbox h2, #alert-inbox h3", (l) => { const v = l.map((h) => +h.tagName[1]); return v.filter((x) => x === 1).length === 1 && v.every((x, i) => !i || x - v[i - 1] <= 1); }));
      await press(page, '[id="ev-ev:1"] [data-goto]');
      ok(n("from the corrected alert to its correction, by keyboard"), await page.evaluate(() => document.activeElement.id) === "ev-ev:2");
      await press(page, '[id="ev-ev:2"] [data-goto]');
      ok(n("and back"), await page.evaluate(() => document.activeElement.id) === "ev-ev:1");
      await press(page, '[data-ack="ev:1"]');
      ok(n("acknowledge: announced, focus kept on the alert, stored"), await heard(page, /Acknowledged/) && await page.evaluate(() => document.activeElement.id) === "ev-ev:1" && !/Not yet/.test(await t("ev:1", "acknowledged")) && w.db.db.prepare("SELECT COUNT(*) AS n FROM subject_alert_acks").get().n === 1);
      w.lose = "POST"; await press(page, '[data-ack="ev:2"]');
      ok(n("no answer: not shown as acknowledged"), await heard(page, /Not acknowledged/) && /Not yet/.test(await t("ev:2", "acknowledged")));
      w.lose = null;

      await page.fill("#ai-start", "22:00"); await page.fill("#ai-end", "22:00"); await page.fill("#ai-zone", "Mars/Base");
      await press(page, '#ai-q [type="submit"]'); await msg(page, /Not saved/);
      ok(n("wrong entries: named at the field, focus there, typed values kept"), await page.getAttribute("#ai-end", "aria-invalid") === "true" && /must differ/.test(await page.textContent("#ai-end-e")) && /time zone/.test(await page.textContent("#ai-zone-e")) && await page.evaluate(() => document.activeElement.id) === "ai-end" && await page.inputValue("#ai-zone") === "Mars/Base");
      await page.fill("#ai-end", "07:00"); await page.fill("#ai-zone", "Europe/Berlin");
      await press(page, '#ai-q [type="submit"]');
      ok(n("quiet hours: saved and read back"), await msg(page, /Saved/) && /between 22:00 and 07:00 \(Europe\/Berlin\)/.test(await page.textContent("#ai-q-now")) && JSON.parse(w.db.db.prepare("SELECT prefs_json AS p FROM alert_preferences").get().p).quiet_start === "22:00");
      w.run("UPDATE alert_preferences SET version = 9, prefs_json = json_set(prefs_json, '$.channels', json('{\"ch_1\":{\"quiet\":false}}'))");
      await page.fill("#ai-start", "23:00"); await press(page, '#ai-q [type="submit"]');
      ok(n("changed in another window: not overwritten"), await msg(page, /changed in another window/) && JSON.parse(w.db.db.prepare("SELECT prefs_json AS p FROM alert_preferences").get().p).quiet_start === "22:00");
      await ctx.close();
      ({ ctx, page, errors } = await open(w, vp));
      await press(page, "#ai-off");
      ok(n("turned off: said so, and a channel's own hours are kept"), await msg(page, /Saved/) && /No quiet hours are set.*1 channel has its own hours/.test(await page.textContent("#ai-q-now")) && (({ quiet_start, channels }) => !quiet_start && channels.ch_1.quiet === false)(JSON.parse(w.db.db.prepare("SELECT prefs_json AS p FROM alert_preferences").get().p)));
      w.run("DELETE FROM sessions"); await page.fill("#ai-start", "21:00"); await page.fill("#ai-end", "06:00"); await press(page, '#ai-q [type="submit"]');
      ok(n("session ended in the form: not saved, entry kept"), await msg(page, /session has ended/) && await page.inputValue("#ai-start") === "21:00");
      ok(n("no page error, no alert kept in the browser"), !errors.length && await page.evaluate(() => !/ev:|ast_|Evidence coverage/.test(JSON.stringify({ ...localStorage, ...sessionStorage }))), errors);
      await ctx.close();

      w = await world(); w.rule();
      for (let i = 0; i < 60; i++) w.event("ev:p" + String(i).padStart(2, "0"), "breached", T0 + i * MIN, 60, i === 59 ? { extra: { correction: { corrects_event_id: "ev:p00" } } } : {});
      ({ ctx, page, errors } = await open(w, vp));
      await press(page, '[id="ev-ev:p59"] [data-goto]');
      await page.waitForSelector('[id="ev-ev:p00"]');
      ok(n("a link to an alert on an older page loads that page"), (await page.$$("[data-event]")).length === 60 && await page.waitForFunction(() => document.activeElement.id === "ev-ev:p00", null, { timeout: 3000 }).then(() => true, () => false));
      await ctx.close();
      w = await world(); w.fill(); w.user = "usr_b";
      ({ ctx, page, errors } = await open(w, vp));
      ok(n("another account sees none of these alerts"), !(await page.$("[data-event]")) && !/Evidence coverage/.test(await page.textContent("#ai-body")));
      await ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
