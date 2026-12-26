#!/usr/bin/env node
// Threshold-rule setup (#227) in a real Chromium at 1280px, 390px and 200%
// zoom, against a stubbed /api/v1/alerts contract (synthetic fixtures in
// test/fixtures/threshold-rules/build.cjs). States: no subject, signed-out,
// plan without alerts, unavailable, loaded with armed / breached / no data /
// paused / not-evaluated rules, no rules, no confirmed channel, metric
// unavailable for the subject, subject not scored, quota reached, validation
// errors (summary focused, fields marked), replay (labelled past data) and
// replay unavailable, save, save failed (entries kept), duplicate, pause,
// delete in two presses. The metric options must equal the catalogue.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/threshold-rule-a11y.cjs
"use strict";

const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { build } = require("./fixtures/threshold-rules/build.cjs");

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
    if (st.fail[key]) { const f = st.fail[key]; delete st.fail[key]; return json(f.status, f.body || { error: "server_error" }); }
    if (u.pathname === "/api/v1/alerts/metrics") return json(200, { metrics: F.metrics[u.searchParams.get("subject_type")] || [] });
    if (u.pathname === "/api/v1/alerts/rules" && method === "GET") return json(200, st.rules);
    if (u.pathname === "/api/v1/alerts/rules/dry-run") return json(200, o.dry || F.dryRun);
    if (u.pathname === "/api/v1/alerts/rules" && method === "POST") {
      st.rules.rules.push(Object.assign({ id: "rule_" + st.rules.rules.length, subject_name: "Aurelia", metric_label: body.metric, unit: "/100", state: "armed", coverage: "ok", status: "active", last_tick_at: null }, body));
      st.rules.quota.used++;
      return json(201, {});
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
  ok(`${vp.name} no subject: says how to start, links to watchlists`, !!(await page.$('#tr-body [data-state="empty"] a[href="/research/watchlists/"]')));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  ok(`${vp.name} signed-out: sign-in refusal, public pages offered, no form`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$("#tr-form")) && !!(await page.$('#tr-body a[href="/research/"]')));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 402, body: { success: false, error: "upgrade_required", current_tier: "free", required_tier: "pro", upgrade_url: "/pricing/" } })));
  ok(`${vp.name} plan without alerts: existing 402 reads as a Pro plan feature`, /Pro plan feature/.test(await page.textContent('[data-access-reason="tier_required"]')) && !(await page.$("#tr-form")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), null));
  ok(`${vp.name} unavailable: says so; wallet alerts unaffected`, !!(await page.$('#tr-body [data-state="unavailable"]')) && /wallet alerts/.test(await page.textContent("#tr-body")));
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
  ok(`${vp.name} no confirmed channel: banner, and the channel is shown as not confirmed and is not selectable`, /^No confirmed channel\. /.test(await page.innerText('[data-banner="no-channel"]')) && (await page.$eval('input[name="channels"][value="ch_tg"]', (i) => i.disabled && i.parentNode.textContent.trim().endsWith(" (not confirmed)"))));
  await ctx.close();

  // A label is optional, and the service never sends the destination.
  const plain = clone(F.rulesAnswer);
  plain.channels = [["a", "email", null, true], ["b", "email", null, true], ["c", "telegram", null, false], ["d", "email", "Work", true]].map(([id, kind, label, verified]) => ({ id, kind, label, verified }));
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: plain })));
  await page.check('input[name="channels"][value="b"]');
  const names = await page.$$eval('input[name="channels"]', (l) => l.map((i) => i.parentNode.textContent.trim()));
  ok(`${vp.name} channels without a label are named by their kind`, names.join() === "Email 1,Email 2,Telegram (not confirmed),Work", names);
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
  const chips = await page.$$eval("[data-rule-id]", (l) => l.map((li) => [li.dataset.ruleId, li.querySelector("[data-state]").textContent.trim()]));
  ok(`${vp.name} rules: armed, breached, no data, paused, not evaluated`, JSON.stringify(chips.map((c) => c[1].replace(/^\S+\s/, ""))) === JSON.stringify(["Armed", "Breached", "No data since 2026-12-01 00:00 UTC (override_withholding)", "Paused", "Not evaluated yet"]), chips);
  ok(`${vp.name} form: defaults from the catalogue, units shown, preview sentence`, (await page.inputValue("#tr-trigger")) === "60" && (await page.inputValue("#tr-clear")) === "55" &&
    /\(\/100\)/.test(await page.textContent('label[for="tr-trigger"]')) && /goes above 60 \/100/.test(await page.textContent("[data-preview]")));
  ok(`${vp.name} form: coverage-loss notice on by default`, await page.isChecked("#tr-coverage"));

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
  ok(`${vp.name} validation announced`, await announced(page, /not saved/));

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
    post.body.comparator === "below" && post.body.trigger === 80 && post.body.clear === 85 && post.body.notify_coverage_loss === true, post.body);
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

  // Replay unavailable.
  const s2 = stub({ dry: { replay: true, available: false, reason: "insufficient_history" } });
  const o = await open(browser, base, vp, url("asset", F.ids.AUR), s2);
  await o.page.click("[data-dry-run]");
  await o.page.waitForSelector('#tr-dry [data-state="insufficient"]');
  ok(`${vp.name} replay unavailable: not enough history, can still save`, /Not enough published history/.test(await o.page.textContent("#tr-dry")) && /still save/.test(await o.page.textContent("#tr-dry")));
  await o.ctx.close();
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
