#!/usr/bin/env node
// Threshold-rule setup (#227) in a real Chromium at 1280px, 390px and 200%
// zoom, against a stubbed /api/v1/alerts contract (synthetic fixtures in
// test/fixtures/threshold-rules/build.cjs). States: no subject, signed-out,
// plan without alerts, unavailable, loaded with armed / breached / no data /
// paused / not-evaluated rules, no rules, no verified channel, metric
// unavailable for the subject, subject not scored, quota reached, validation
// errors (summary focused, fields marked), replay (labelled past data) and
// replay unavailable, save, save failed (entries kept), save with a lost
// answer, duplicate, pause, delete in two presses, and delivery: every verified
// channel starts chosen, and a rule that reaches nobody takes a second press.
// The metric options must equal the catalogue.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/threshold-rule-a11y.cjs
"use strict";

const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { build } = require("./fixtures/threshold-rules/build.cjs");
const { touch, smallTargets } = require("./lib/rendered-text.cjs");

const T = H.counter();
const ok = T.check;
const F = build(path.join(H.SITE, "assets/fixtures/research"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

function stub(o) {
  o = o || {};
  const st = { rules: clone(o.rules || F.rulesAnswer), calls: [], fail: Object.assign({}, o.fail) };
  st.api = async (u, route) => {
    const req = route.request(), method = req.method(), body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ method, path: u.pathname + u.search, body });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (!u.pathname.startsWith("/api/v1/alerts")) return json(404, { error: "stubbed" });
    if (o.status) return json(o.status, o.body);
    const key = method + " " + u.pathname;
    if (st.fail[key]) {
      const f = st.fail[key];
      if (!f.always) delete st.fail[key];
      if (f.stored) st.rules.rules.unshift(Object.assign({ id: "rule_stored", subject_name: "Aurelia", metric_label: body.metric, unit: "/100", state: "armed", coverage: "ok", status: "active", last_tick_at: null }, body));
      return f.status ? json(f.status, f.body || { error: "server_error" }) : route.abort("connectionreset");
    }
    if (u.pathname === "/api/v1/alerts/metrics") return json(200, { metrics: F.metrics[u.searchParams.get("subject_type")] || [] });
    if (u.pathname === "/api/v1/alerts/rules" && method === "GET") return json(200, st.rules);
    if (u.pathname === "/api/v1/alerts/rules/dry-run") return json(200, o.dry || F.dryRun);
    if (u.pathname === "/api/v1/alerts/rules" && method === "POST") {
      const made = Object.assign({ id: "rule_" + st.rules.rules.length, subject_name: "Aurelia", metric_label: body.metric, unit: "/100", state: "armed", coverage: "ok", status: "active", last_tick_at: null }, body);
      // The service lists its own rules first and the wallet rules after them.
      if (o.wallet) st.rules.rules.unshift(made); else st.rules.rules.push(made);
      st.rules.quota.used++;
      return json(201, { rule: made });
    }
    const id = u.pathname.split("/").pop(), r = st.rules.rules.find((x) => x.id === id);
    if (!r) return json(404, { error: "not_found" });
    if (method === "PUT") { Object.assign(r, body); return json(200, {}); }
    if (method === "DELETE") { st.rules.rules = st.rules.rules.filter((x) => x !== r); st.rules.quota.used--; return json(204, {}); }
    return json(400, { error: "bad_request" });
  };
  return st;
}
const settled = (page) => page.waitForFunction(() => {
  const el = document.getElementById("tr-body");
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
// DefiStatus.announce clears the live region and writes the message on the
// next animation frame (so a repeated message is spoken again), so the text
// is waited for, not read in the same frame as the action. False if it never
// arrives.
const announced = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector("#threshold-rule [data-defi-live]") || {}).textContent || ""), re.source, { timeout: 5000 }).then(() => true, () => false);
const writes = (st) => st.calls.filter((c) => c.method !== "GET");
const url = (type, id) => `/research/alerts/rule/?subject_type=${type}&subject_id=${id}`;

async function open(browser, base, vp, u, st) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(base + u);
  await settled(page);
  return { ctx, page, errors };
}

async function states(browser, base, vp) {
  let { ctx, page, errors } = await open(browser, base, vp, "/research/alerts/rule/", stub());
  ok(`${vp.name} no subject: says how to start, links to watchlists`, !!(await page.$('#tr-body [data-state="empty"] a[href="/research/watchlists/"]')) &&
    /one of your asset watchlists and choose “Create a threshold alert”/.test(await page.textContent("#tr-body")), await page.textContent("#tr-body"));
  ok(`${vp.name} no subject: announced`, await announced(page, /^Nothing chosen to watch\.$/));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 503, body: { error: "server_error" } })));
  ok(`${vp.name} service error: says that it did not answer, never "not available yet", and prints no status number`, !!(await page.$('#tr-body [data-state="unavailable"]')) && /The alert service did not answer/.test(await page.textContent("#tr-body")) &&
    !/not available yet|\b503\b/.test(await page.textContent("#tr-body")) && !(await page.$("#tr-form")), await page.textContent("#tr-body"));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  ok(`${vp.name} signed-out: sign-in refusal, public pages offered, no form`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$("#tr-form")) && !!(await page.$('#tr-body a[href="/research/"]')));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 402, body: { success: false, error: "upgrade_required", current_tier: "free", required_tier: "pro", upgrade_url: "/pricing/" } })));
  ok(`${vp.name} plan without alerts: existing 402 reads as a Pro plan feature`, /Pro plan feature/.test(await page.textContent('[data-access-reason="tier_required"]')) && !(await page.$("#tr-form")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), null));
  ok(`${vp.name} unavailable: says so; wallet alerts unaffected`, !!(await page.$('#tr-body [data-state="unavailable"]')) && /not available yet/.test(await page.textContent("#tr-body")) && /wallet alerts/.test(await page.textContent("#tr-body")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("portfolio", "pf_demo"), stub()));
  ok(`${vp.name} metric unavailable for subject: no form, says why, rules still listed`, !(await page.$("#tr-form")) && /No metric for a portfolio has a live source/.test(await page.textContent("#tr-body")) && !!(await page.$("[data-rule-id]")));
  await ctx.close();

  const lim = clone(F.rulesAnswer); lim.quota.limit = lim.quota.used;
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: lim })));
  ok(`${vp.name} quota reached: limit refusal, no form`, /5 of 5 alert rules/.test(await page.textContent('[data-access-reason="quota_exhausted"]')) && !(await page.$("#tr-form")));
  await ctx.close();

  const none = clone(F.rulesAnswer); none.rules = []; none.channels = [F.channels[1]]; none.quota.used = 0;
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: none })));
  ok(`${vp.name} no rules: empty state`, !!(await page.$('[data-section="rules"] [data-state="empty"]')));
  ok(`${vp.name} no verified channel: banner, unverified channel shown but not selectable`, !!(await page.$('[data-banner="no-channel"]')) && (await page.$eval('input[name="channels"][value="ch_tg"]', (i) => i.disabled)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.FLX), stub()));
  ok(`${vp.name} subject not scored: banner says the rule shows No data until rated`, /No data/.test(await page.textContent('[data-banner="withheld"]')));
  await ctx.close();
}

async function formFlow(browser, base, vp) {
  const st = stub();
  const { ctx, page, errors } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  ok(`${vp.name} loaded: heading names the subject from the research data`, /Asset: Aurelia/.test(await page.textContent("#tr-form-h")));
  const opts = await page.$$eval("#tr-metric option", (o) => o.map((x) => x.value).filter(Boolean));
  ok(`${vp.name} form: metric options equal the catalogue exactly`, JSON.stringify(opts) === JSON.stringify(F.metrics.asset.map((m) => m.key)), opts);
  const chips = await page.$$eval("[data-rule-id]", (l) => l.map((li) => [li.dataset.ruleId, li.querySelector("[data-state]").textContent.trim(), li.querySelector("[data-state]").title, [...li.querySelectorAll("[data-why]")].map((w) => w.innerText)]));
  ok(`${vp.name} rules: armed, breached, no data, paused, not evaluated`, JSON.stringify(chips.map((c) => c[1].replace(/^\S+\s/, ""))) === JSON.stringify(["Armed", "Breached", "No data since 2026-12-01 00:00 UTC", "Paused", "Not evaluated yet"]), chips);
  ok(`${vp.name} rules: the reason for no data is a visible sentence, only on that rule; no code on the page`, JSON.stringify(chips.map((c) => c[3])) === JSON.stringify([[], [], ["Withheld by a reviewer"], [], []]) &&
    !/override_withholding|_/.test(await page.$eval('[data-section="rules"]', (s) => s.innerText)), chips);
  const last = await page.$$eval("[data-rule-id]", (l) => l.map((li) => li.querySelector(".rs-sub").textContent));
  ok(`${vp.name} rules: the last value with its date, or that there is none yet`, last.length === 5 && /^Last value 18 \/100 at 2026-12-01 00:00 UTC; armed since/.test(last[0]) && last[4] === "No value yet", last);
  ok(`${vp.name} rules: every chip's tooltip speaks of the rule or its reason, never of a rating under review or a zero`, chips.every((c) => /rule|Withheld by a reviewer/.test(c[2]) && !/this rating|zero|Sources disagree/.test(c[2])), chips.map((c) => c[2]));
  ok(`${vp.name} form: defaults from the catalogue, units shown, preview sentence`, (await page.inputValue("#tr-trigger")) === "60" && (await page.inputValue("#tr-clear")) === "55" &&
    /\(\/100\)/.test(await page.textContent('label[for="tr-trigger"]')) && /goes above 60 \/100/.test(await page.textContent("[data-preview]")));
  ok(`${vp.name} form: coverage-loss notice on by default`, await page.isChecked("#tr-coverage"));
  ok(`${vp.name} form: the verified channel starts chosen and is named in the sentence, the other cannot be; no delivery warning`, (await page.isChecked('[name="channels"][value="ch_email"]')) && !(await page.isChecked('[name="channels"][value="ch_tg"]')) &&
    / Send to Email \(verified\)\.$/.test(await page.textContent("[data-preview]")) && !(await page.isVisible("#tr-delivery")) && !(await page.$("[data-silent]")));
  ok(`${vp.name} breadcrumb: names the asset, same link`, (await page.textContent('[data-crumb="parent"]')) === "Aurelia" && (await page.getAttribute('[data-crumb="parent"]', "href")) === "/research/asset/?id=" + F.ids.AUR);
  const filled = await page.$$eval("#tr-body button", (l) => l.filter((b) => getComputedStyle(b).backgroundColor !== "rgba(0, 0, 0, 0)").map((b) => b.textContent.trim()));
  ok(`${vp.name} form: saving is the one filled button`, JSON.stringify(filled) === JSON.stringify(["Save rule"]), filled);

  // Changing metric with the keyboard resets to its defaults and keeps focus.
  await page.focus("#tr-metric");
  await page.selectOption("#tr-metric", "coverage");
  await page.waitForFunction(() => document.getElementById("tr-trigger") && document.getElementById("tr-trigger").value === "80");
  ok(`${vp.name} metric change: below comparator, 80/85 defaults, focus kept`, (await page.isChecked('input[name="comparator"][value="below"]')) && (await page.inputValue("#tr-clear")) === "85" &&
    (await page.evaluate(() => document.activeElement.id)) === "tr-metric");

  // Validation: clear on the wrong side.
  await page.fill("#tr-clear", "70");
  await page.click('#tr-form button[type="submit"]');
  await page.waitForSelector("#tr-errsum:not([hidden])");
  ok(`${vp.name} validation: summary focused, links to the field, field marked invalid, nothing sent`, (await page.evaluate(() => document.activeElement.id)) === "tr-errsum" &&
    (await page.getAttribute("#tr-errsum a", "href")) === "#tr-clear" && (await page.getAttribute("#tr-clear", "aria-invalid")) === "true" && !writes(st).length);
  ok(`${vp.name} validation: the clear field is described by its hint and its error`, (await page.getAttribute("#tr-clear", "aria-describedby")) === "tr-clear-hint tr-clear-err");
  ok(`${vp.name} validation: entries kept`, (await page.inputValue("#tr-clear")) === "70" && (await page.inputValue("#tr-trigger")) === "80");
  ok(`${vp.name} validation announced`, await announced(page, /^Rule not saved: 1 field needs attention\.$/));

  // Replay.
  await page.fill("#tr-clear", "85");
  await page.click("[data-dry-run]");
  await page.waitForSelector("[data-replay]");
  ok(`${vp.name} replay: labelled as past data, not a prediction; counts changes`, /Replay of past data, not a prediction/.test(await page.textContent("[data-replay] h3")) && /changed state\s*1\s*time/.test(await page.textContent("[data-replay]")));

  // Save fails once, entries kept; then saves.
  st.fail["POST /api/v1/alerts/rules"] = { status: 500 };
  await page.click('#tr-form button[type="submit"]');
  await page.waitForSelector("[data-form-msg] [role=alert]");
  ok(`${vp.name} save failed: says so, entries kept`, /not saved/.test(await page.textContent("[data-form-msg]")) && (await page.inputValue("#tr-trigger")) === "80");
  await page.click('#tr-form button[type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll("[data-rule-id]").length === 6);
  const post = writes(st).filter((c) => c.method === "POST" && c.path === "/api/v1/alerts/rules").pop();
  ok(`${vp.name} save: payload is subject-typed with numbers, channels and coverage flag`, post.body.subject_type === "asset" && post.body.subject_id === F.ids.AUR && post.body.metric === "coverage" &&
    post.body.comparator === "below" && post.body.trigger === 80 && post.body.clear === 85 && post.body.notify_coverage_loss === true && JSON.stringify(post.body.channels) === '["ch_email"]', post.body);
  ok(`${vp.name} save: new rule focused and announced`, (await page.evaluate(() => document.activeElement.dataset.ruleId)) === "rule_5" && (await announced(page, /Rule saved/)));

  // Duplicate.
  st.fail["POST /api/v1/alerts/rules"] = { status: 409, body: { error: "duplicate_rule" } };
  await page.click('#tr-form button[type="submit"]');
  await page.waitForSelector("[data-form-msg] [role=alert]");
  ok(`${vp.name} duplicate: named`, /already have the same rule/.test(await page.textContent("[data-form-msg]")));

  // Pause and delete.
  await page.click('[data-rule-id="rule_armed"] [data-pause]');
  // The list is redrawn after the PUT (loading block in between), so the row is briefly absent.
  await page.waitForFunction(() => { const li = document.querySelector('[data-rule-id="rule_armed"]'); return !!li && /Paused/.test(li.textContent); });
  ok(`${vp.name} pause: PUT status paused, button now Resume`, writes(st).some((c) => c.method === "PUT" && c.body.status === "paused") && /Resume/.test(await page.textContent('[data-rule-id="rule_armed"] [data-pause]')));
  await page.click('[data-rule-id="rule_breached"] [data-delete-rule]');
  ok(`${vp.name} delete: first press asks`, /Press again/.test(await page.textContent('[data-rule-id="rule_breached"] [data-delete-rule]')) && !writes(st).some((c) => c.method === "DELETE"));
  await page.click('[data-rule-id="rule_breached"] [data-delete-rule]');
  await page.waitForFunction(() => !document.querySelector('[data-rule-id="rule_breached"]'));
  ok(`${vp.name} delete: second press deletes`, writes(st).some((c) => c.method === "DELETE" && c.path.endsWith("/rule_breached")));
  ok(`${vp.name} no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();

  await delivery(browser, base, vp);
  await answers(browser, base, vp);

  // Replay unavailable.
  const s2 = stub({ dry: { replay: true, available: false, reason: "insufficient_history" } });
  const o = await open(browser, base, vp, url("asset", F.ids.AUR), s2);
  await o.page.click("[data-dry-run]");
  await o.page.waitForSelector('#tr-dry [data-state="insufficient"]');
  ok(`${vp.name} replay unavailable: not enough history, can still save`, /Not enough published history/.test(await o.page.textContent("#tr-dry")) && /still save/.test(await o.page.textContent("#tr-dry")));
  await o.ctx.close();
}

const saveBtn = '#tr-form button[type="submit"]';
const posts = (st) => writes(st).filter((c) => c.method === "POST" && c.path === "/api/v1/alerts/rules");
const box = (page) => page.$eval("#tr-delivery", (e) => (e.hidden ? "" : e.innerText));

// Who gets told: the choice, its warning, and the second press a silent rule takes.
async function delivery(browser, base, vp) {
  const st = stub();
  let { ctx, page, errors } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  await page.selectOption("#tr-metric", "coverage");
  await page.waitForFunction(() => (document.getElementById("tr-trigger") || {}).value === "80");
  await page.selectOption("#tr-metric", "");
  await page.waitForFunction(() => !document.getElementById("tr-trigger"));
  await page.selectOption("#tr-metric", "coverage");
  await page.waitForFunction(() => (document.getElementById("tr-trigger") || {}).value === "80");
  ok(`${vp.name} delivery: the choices survive a change of metric, and one that shows no form`, (await page.isChecked('[name="channels"][value="ch_email"]')) && (await page.isChecked("#tr-coverage")));

  await page.uncheck('[name="channels"][value="ch_email"]');
  const at = await page.evaluate(() => { const w = document.getElementById("tr-delivery"), s = document.querySelector('#tr-form [type="submit"]'); return { above: w.getBoundingClientRect().bottom <= s.getBoundingClientRect().top, cls: w.className, by: s.getAttribute("aria-describedby") }; });
  ok(`${vp.name} no channel: a warning above the buttons, tied to Save`, (await box(page)) === "No channel chosen. The rule will be recorded, but no alert will be sent to you." && at.above && /rs-historical/.test(at.cls) && at.by === "tr-delivery", [await box(page), at]);
  ok(`${vp.name} no channel: the sentence no longer names one`, !/send to|email/i.test(await page.textContent("[data-preview]")));
  await page.focus(saveBtn);
  await page.keyboard.press("Enter");
  ok(`${vp.name} no channel: the first press saves nothing, says so, and names the second`, !posts(st).length && (await page.textContent(saveBtn)) === "Save without delivery" &&
    /^Not saved yet: no channel chosen\. No alert will be sent to you\. Choose a channel above, or press “Save without delivery”/.test(await box(page)) && (await announced(page, /^Not saved yet: no channel chosen/)), await box(page));
  ok(`${vp.name} no channel: focus stays on the button`, await page.evaluate((s) => document.activeElement === document.querySelector(s), saveBtn));
  await page.check('[name="channels"][value="ch_email"]');
  ok(`${vp.name} no channel: choosing one takes the question back`, (await page.textContent(saveBtn)) === "Save rule" && !(await box(page)));
  await page.uncheck('[name="channels"][value="ch_email"]');
  await page.dblclick(saveBtn);
  ok(`${vp.name} no channel: a double-click is one press`, !posts(st).length && (await page.textContent(saveBtn)) === "Save without delivery");
  await page.fill("#tr-trigger", "75");
  ok(`${vp.name} no channel: the question stays while other fields change`, (await page.textContent(saveBtn)) === "Save without delivery" && /Not saved yet/.test(await box(page)));
  await page.click(saveBtn, { delay: 20 });
  await page.waitForFunction(() => document.querySelectorAll("[data-rule-id]").length === 6);
  ok(`${vp.name} no channel: the second press saves it without one, and the list and the announcement say that nothing is sent`, posts(st).length === 1 && JSON.stringify(posts(st)[0].body.channels) === "[]" &&
    (await page.textContent('[data-rule-id="rule_5"] [data-silent]')) === "No channel chosen, so no alert is sent." && (await page.$$("[data-silent]")).length === 1 &&
    (await announced(page, /^Rule saved\. No alert will be sent, because it has no channel\.$/)), posts(st));
  ok(`${vp.name} no channel: the next rule starts with the verified channel again`, (await page.isChecked('[name="channels"][value="ch_email"]')) && !(await box(page)));
  ok(`${vp.name} delivery: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();

  if (vp.width < 500) {
    const t = await open(touch(browser), base, vp, url("asset", F.ids.AUR), stub());
    const small = [...await smallTargets(t.page, "#tr-body button, #tr-form select, #tr-form input:not([type=checkbox]):not([type=radio])"), ...await smallTargets(t.page, "#tr-form input", 24)];
    ok(`${vp.name} touch screen: every field and button is at least 44px high, every choice 24px`, !small.length, small);
    await t.ctx.close();
  }

  // Nothing to choose: the same second press, and no advice to choose a channel.
  const none = clone(F.rulesAnswer); none.channels = [];
  const s2 = stub({ rules: none });
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), s2));
  ok(`${vp.name} no verified channel: says to verify one first, and that this rule gets none later`, /verify an email or Telegram channel in alert settings before you save it\. A channel you verify later is not added/.test(await page.textContent('[data-banner="no-channel"]')));
  await page.click(saveBtn);
  ok(`${vp.name} no verified channel: the first press asks, without telling to choose one`, !posts(s2).length && /^Not saved yet: no channel chosen\. No alert will be sent to you\. Press “Save without delivery”/.test(await box(page)), await box(page));
  await ctx.close();

  // Four verified channels, some without a label: the service takes three.
  const four = clone(F.rulesAnswer);
  four.channels = [{ id: "c0", kind: "email", label: null, verified: false }, { id: "c1", kind: "email", label: "Desk", verified: true }, { id: "c2", kind: "telegram", label: null, verified: true }, { id: "c3", kind: "webhook", label: null, verified: true }, { id: "c4", kind: "email", label: "Night", verified: true }];
  const s4 = stub({ rules: four });
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), s4));
  const boxes = await page.$$eval('[name="channels"]', (l) => l.map((i) => [i.parentNode.innerText.trim(), i.checked, i.disabled]));
  ok(`${vp.name} four channels: the first three verified ones start chosen, each has a name`, JSON.stringify(boxes) === JSON.stringify([["Email (not verified)", false, true], ["Desk", true, false], ["Telegram", true, false], ["Webhook", true, false], ["Night", false, false]]) &&
    / Send to Desk, Telegram and Webhook\.$/.test(await page.textContent("[data-preview]")), boxes);
  await page.check('[name="channels"][value="c4"]');
  await page.click(saveBtn);
  await page.waitForSelector("#tr-errsum:not([hidden])");
  await page.click("#tr-errsum a");
  ok(`${vp.name} four channels: a fourth is refused before sending, with a link to the field`, !posts(s4).length && (await page.textContent("#tr-channels-err")) === "Choose at most 3 channels." &&
    (await page.evaluate(() => document.activeElement.value)) === "c1" && (await page.$$('[name="channels"]:checked')).length === 4);
  await ctx.close();
}

// What a refusal, a crash and a lost answer say. The list tells whether the rule is there.
async function answers(browser, base, vp) {
  const st = stub({ wallet: true });
  const { ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  const msg = () => page.textContent("[data-form-msg]"), key = "POST /api/v1/alerts/rules";
  st.fail[key] = { status: 422, body: { ok: false, error: "invalid_rule", fields: { channels: "unknown_channel" } } };
  await page.click(saveBtn);
  await page.waitForSelector("[data-form-msg] [role=alert]");
  ok(`${vp.name} refused entries: says so and what to check, no code`, /^The rule was not saved: the service did not accept one of your entries\./.test(await msg()) && !/_|invalid|422/.test(await msg()), await msg());

  st.fail[key] = {}; st.fail["GET /api/v1/alerts/rules"] = { status: 503 };
  await page.click(saveBtn);
  await page.waitForFunction(() => /cannot tell/.test(document.querySelector("[data-form-msg]").textContent));
  ok(`${vp.name} lost answer, list not readable: cannot tell, never "not saved"; entries kept`, !/not saved/i.test(await msg()) && (await page.inputValue("#tr-trigger")) === "60" && (await announced(page, /cannot tell whether the rule was saved/)), await msg());

  st.fail[key] = {};
  await page.click(saveBtn);
  await page.waitForFunction(() => /was not saved/.test(document.querySelector("[data-form-msg]").textContent));
  ok(`${vp.name} lost answer, rule not in the list: not saved, entries kept`, (await msg()) === "The rule was not saved. Your entries are kept; try again.");

  st.fail[key] = { stored: true };
  await page.click(saveBtn);
  await page.waitForSelector('[data-rule-id="rule_stored"]');
  ok(`${vp.name} lost answer, rule in the list: saved, that rule focused, sent once per press`, (await announced(page, /^Rule saved\.$/)) && (await page.evaluate(() => document.activeElement.dataset.ruleId)) === "rule_stored" && posts(st).length === 4);

  await page.click(saveBtn);
  await page.waitForSelector('[data-rule-id="rule_6"]');
  await page.waitForFunction(() => document.activeElement.hasAttribute("data-rule-id"));
  ok(`${vp.name} save: the new rule gets the focus, also when others are listed after it`, (await page.evaluate(() => document.activeElement.dataset.ruleId)) === "rule_6");
  await ctx.close();
}

(async () => {
  for (const f of ["research/alerts/rule/index.html", "assets/js/threshold-rule.js"]) H.requireBuilt(f);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await states(browser, base, vp);
      await formFlow(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
