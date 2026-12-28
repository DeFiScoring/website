#!/usr/bin/env node
// Threshold-rule setup (#227) in a real Chromium at 1280px, 390px and 200%
// zoom, against a stubbed /api/v1/alerts contract (synthetic fixtures in
// test/fixtures/threshold-rules/build.cjs). States: no subject, signed-out,
// plan without alerts, unavailable, loaded with armed / breached / no data /
// paused / not-evaluated rules, no rules, no confirmed channel, metric
// unavailable for the subject, subject not scored, quota reached, validation
// errors (summary focused, fields marked), replay (labelled past data) and
// replay unavailable, save, save failed (entries kept), save with a lost
// answer, duplicate, pause, delete in two presses, and delivery: every confirmed
// channel starts chosen, and a rule that reaches nobody takes a second press.
// Also a plan without alert rules, a list that filled up or a session that
// ended before saving, a pause or delete that was refused, came too late or got
// no answer, and the wallet alerts, which this page lists but cannot change.
// The metric options must equal the catalogue.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/threshold-rule-a11y.cjs
"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { build } = require("./fixtures/threshold-rules/build.cjs");
const { touch, smallTargets } = require("./lib/rendered-text.cjs");

const T = H.counter();
const ok = T.check;
const F = build(path.join(H.SITE, "assets/fixtures/research"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const worker = (f) => import(pathToFileURL(path.join(__dirname, "../worker/lib", f)).href);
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
    // The one switch covers alerts and watchlists: both are there, or both answer 404.
    if (u.pathname === "/api/v1/watchlists/assets") return o.lists === "cut" ? route.abort("connectionreset") : json(o.lists || 200, o.lists ? { error: "stubbed" } : { lists: [] });
    if (!u.pathname.startsWith("/api/v1/alerts")) return json(404, { error: "stubbed" });
    if (o.status) return json(o.status, o.body);
    const key = method + " " + u.pathname, id = u.pathname.split("/").pop(), r = st.rules.rules.find((x) => x.id === id);
    const change = () => {
      if (method === "PUT") Object.assign(r, body);
      if (method === "DELETE") { st.rules.rules = st.rules.rules.filter((x) => x !== r); st.rules.quota.used--; }
    };
    if (st.fail[key]) {
      const f = st.fail[key];
      if (!f.always) delete st.fail[key];
      if (f.applied) change();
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
    if (!r) return json(404, { error: "not_found" });
    if (method !== "PUT" && method !== "DELETE") return json(400, { error: "bad_request" });
    change();
    return method === "PUT" ? json(200, {}) : json(204, {});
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
  // Signed out or without an answer the watchlists still are the way on. Where
  // they are not served yet they are not: the page says so and offers the index.
  for (const lists of [401, 503, "cut", 404]) {
    ({ ctx, page } = await open(browser, base, vp, "/research/alerts/rule/", stub({ lists })));
    const off = lists === 404, said = await page.textContent("#tr-body"), ways = await page.$$eval("#tr-body a", (l) => l.map((a) => a.getAttribute("href")).join());
    ok(`${vp.name} no subject, watchlists answer ${lists}: one way on, and it exists`, ways === (off ? "/research/" : "/research/watchlists/") && !!(await page.$('#tr-body [data-state="empty"]')) &&
      /asset watchlists are not available yet/.test(said) === off && /choose “Create a threshold alert”/.test(said) === !off && await announced(page, /^Nothing chosen to watch\.$/), [ways, said]);
    await ctx.close();
  }

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 503, body: { error: "server_error" } })));
  ok(`${vp.name} service error: says that it did not answer, never "not available yet", and prints no status number`, !!(await page.$('#tr-body [data-state="unavailable"]')) && /The alert service did not answer/.test(await page.textContent("#tr-body")) &&
    !/not available yet|\b503\b/.test(await page.textContent("#tr-body")) && !(await page.$("#tr-form")) && (await page.$$eval("#tr-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Try again this page", await page.textContent("#tr-body"));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  ok(`${vp.name} signed-out: sign-in refusal, public pages offered, no form`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$("#tr-form")) && !!(await page.$('#tr-body a[href="/research/"]')));
  const { TIERS } = await worker("tiers.js"), out = await page.textContent('[data-access-reason="sign_in_required"]');
  const ways = await page.$$eval('[data-access-reason="sign_in_required"] a', (l) => l.map((a) => [a.textContent, a.getAttribute("href")]));
  ok(`${vp.name} signed-out: says that a paid plan is needed, as the Free plan has no alert rules, and links to both`, TIERS.free.limits["alerts.rules"] === 0 && TIERS.pro.limits["alerts.rules"] > 0 &&
    /Threshold alerts need an account on a paid plan\./.test(out) && !/free account/i.test(out) && ways.length === 2 && ways[0][0] === "Sign in" && ways[0][1].startsWith("/account/?next=%2Fresearch%2Falerts%2Frule%2F") &&
    JSON.stringify(ways[1]) === '["Compare plans","/pricing/"]' && (await announced(page, /^Sign in to create threshold alerts\.$/)), [out, ways]);
  ok(`${vp.name} signed-out: the breadcrumb names the asset and leads back to it`, (await page.textContent('[data-crumb="parent"]')) === "Aurelia" && (await page.getAttribute('[data-crumb="parent"]', "href")) === "/research/asset/?id=" + F.ids.AUR, await page.textContent('[data-crumb="parent"]'));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 401, body: { error: "unauthorized", reason: "session_hmac_key_unset" } })));
  ok(`${vp.name} no session can be made: not available right now, and nothing is said about a plan`, /not available right now/.test(await page.textContent('[data-access-reason="unknown"]')) &&
    (await announced(page, /^Threshold alerts are not available right now\.$/)) && !/your plan|Sign in/.test(await page.textContent("#tr-body")), await page.textContent("#tr-body"));
  await ctx.close();

  const free = clone(F.rulesAnswer); free.rules = []; free.channels = []; free.quota = { key: "alerts.rules", used: 0, limit: TIERS.free.limits["alerts.rules"] };
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: free })));
  ok(`${vp.name} Free plan: not included, a link to the plans, no form, announced`, /Creating a threshold alert is not included on your plan\./.test(await page.textContent('[data-access-reason="tier_required"]')) && !!(await page.$('[data-access-reason="tier_required"] a[href="/pricing/"]')) &&
    !(await page.$("#tr-form")) && (await announced(page, /^Threshold alerts are not included on your plan\.$/)), await page.textContent("#tr-body"));
  ok(`${vp.name} Free plan: an empty list is not offered as a place where rules will appear`, !(await page.$('[data-section="rules"]')) && !/Rules you create/.test(await page.textContent("#tr-body")), await page.textContent("#tr-body"));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ status: 402, body: { success: false, error: "upgrade_required", current_tier: "free", required_tier: "pro", upgrade_url: "/pricing/" } })));
  ok(`${vp.name} plan without alerts: existing 402 reads as a Pro plan feature`, /Pro plan feature/.test(await page.textContent('[data-access-reason="tier_required"]')) && !(await page.$("#tr-form")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), null));
  ok(`${vp.name} unavailable: says so; wallet alerts unaffected; a way on instead of a retry that cannot help`, !!(await page.$('#tr-body [data-state="unavailable"]')) && /not available yet/.test(await page.textContent("#tr-body")) && /wallet alerts/.test(await page.textContent("#tr-body")) &&
    (await page.$$eval("#tr-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Back to the asset index /research/", await page.textContent("#tr-body"));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("portfolio", "pf_demo"), stub()));
  ok(`${vp.name} metric unavailable for subject: no form, says why, rules still listed`, !(await page.$("#tr-form")) && /No metric for a portfolio has a live source/.test(await page.textContent("#tr-body")) && !!(await page.$("[data-rule-id]")));
  await ctx.close();

  const lim = clone(F.rulesAnswer); lim.quota.limit = lim.quota.used;
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: lim })));
  ok(`${vp.name} quota reached: limit refusal, no form`, /5 of 5 alert rules/.test(await page.textContent('[data-access-reason="quota_exhausted"]')) && !(await page.$("#tr-form")));
  await page.click('[data-delete-rule="rule_armed"]');
  await page.click('[data-delete-rule="rule_armed"]');
  await page.waitForSelector("#tr-form");
  ok(`${vp.name} quota reached: deleting a rule makes room, and the form appears`, !(await page.$('[data-access-reason="quota_exhausted"]')) && /4 of 5 rules/.test(await page.textContent("[data-quota]")) && (await announced(page, /^Rule deleted\.$/)));
  await ctx.close();

  // A portfolio's link to all alerts leads to the list, which is drawn after the page has opened.
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR) + "#tr-list-h", stub()));
  const atList = await page.waitForFunction(() => { const h = document.activeElement, r = h.getBoundingClientRect(), top = document.elementFromPoint(r.left + 8, r.top + r.height / 2);
    return h.id === "tr-list-h" && r.top >= 0 && r.bottom <= innerHeight && h.contains(top); }, null, { timeout: 4000 }).then(() => true, () => false);
  ok(`${vp.name} opened at the list: its heading has the focus and is on screen, clear of the header`, atList, await page.evaluate(() => [document.activeElement.id, document.activeElement.getBoundingClientRect().top, innerHeight]));
  await ctx.close();

  // Wallet alerts count toward the plan's number of rules, so the service lists them, read-only.
  const { legacyRuleView } = await worker("alert-rules-v1.js"), W = "0x" + "11".repeat(20), mixed = clone(F.rulesAnswer);
  const kinds = [["health_factor", { threshold: 1.5, direction: "below" }], ["price", { threshold: 2000, direction: "above" }], ["score_change", { delta: 50, direction: "down" }, 0], ["approval_change", {}], ["liquidation_risk", { threshold: 1.1 }], ["protocol_event", { protocol: "x" }]];
  mixed.rules = [mixed.rules[0], ...kinds.map(([kind, params, on = 1]) => legacyRuleView({ id: "rul_" + kind, wallet_address: W, kind, params_json: JSON.stringify(params), channels_json: "[]", is_active: on }))];
  mixed.quota.used = 7;
  ({ ctx, page, errors } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: mixed })));
  const wallet = await page.$$eval("[data-wallet-rule]", (l) => l.map((li) => li.innerText.replace(/\s+/g, " ").trim()));
  const there = "Pause or delete it on the wallet alerts page.";
  ok(`${vp.name} wallet alerts: named in words, with the page that can pause and delete them; no rule kind, state or missing channel is claimed`, JSON.stringify(wallet) === JSON.stringify(["Health factor below 1.5 " + there, "Token price above $2000 " + there, "Score drop Paused. Resume or delete it on the wallet alerts page.",
    "Approval change " + there, "Liquidation risk " + there, "Protocol event " + there].map((t) => "Wallet 0x1111…1111 · " + t)), wallet);
  ok(`${vp.name} wallet alerts: a link to their page and no button that cannot work; the page's own rule keeps its two`, (await page.$$('[data-wallet-rule] a[href="/dashboard/alerts/"]')).length === 6 && !(await page.$("[data-wallet-rule] button")) && (await page.$$("[data-rule-id] button")).length === 2);
  ok(`${vp.name} wallet alerts: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();
  if (vp.width < 500) {
    ({ ctx, page } = await open(touch(browser), base, vp, url("asset", F.ids.AUR), stub({ rules: mixed })));
    const small = await smallTargets(page, "[data-wallet-rule] a", 24);
    ok(`${vp.name} touch screen: the links to the wallet alerts page are at least 24px high`, !small.length, small);
    await ctx.close();
  }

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
  ok(`${vp.name} channels without a label are named by their kind`, names.join() === "Email (1),Email (2),Telegram (not confirmed),Work", names);
  await ctx.close();
  plain.channels = [["a", "email", "a…@example.test"], ["b", "email", "b…@example.test"], ["c", "webhook", "https://hooks.example.test/…"], ["d", "webhook", "https://hooks.example.test/…"], ["e", "telegram", "…6789"]].map(([id, kind, destination_masked]) => ({ id, kind, label: null, destination_masked, verified: id !== "e" }));
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules: plain })));
  const full = ["Email a…\u2060@example.test", "Email b…\u2060@example.test", "Webhook hooks.example.test (1)", "Webhook hooks.example.test (2)", "Telegram …6789 (not confirmed)"];
  const seen = [];
  for (const name of full) seen.push(await page.getByRole("checkbox", { name, exact: true }).count());
  ok(`${vp.name} channels without a label: each box is named by its kind and its masked destination, two alike by a number`, seen.join() === "1,1,1,1,1", seen);
  ok(`${vp.name} channels without a label: the sentence names them the same way`, /Send to Email a…\u2060@example\.test, Email b…\u2060@example\.test and Webhook hooks\.example\.test \(1\)\.$/.test(await page.textContent("[data-preview]")), await page.textContent("[data-preview]"));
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
  ok(`${vp.name} rules: armed, breached, no data, paused, not evaluated; the first two carry no symbol of a figure's state, such as the 0 of a zero`, JSON.stringify(chips.map((c) => c[1])) ===
    JSON.stringify(["Armed", "Breached", "✕ No data since 2026-12-01 00:00 UTC", "⏸ Paused", "⊘ Not evaluated yet"]), chips);
  ok(`${vp.name} rules: the reason for no data is a visible sentence, only on that rule; no code on the page`, JSON.stringify(chips.map((c) => c[3])) === JSON.stringify([[], [], ["Withheld by a reviewer"], [], []]) &&
    !/override_withholding|_/.test(await page.$eval('[data-section="rules"]', (s) => s.innerText)), chips);
  const last = await page.$$eval("[data-rule-id]", (l) => l.map((li) => li.querySelector(".rs-sub").textContent));
  ok(`${vp.name} rules: the last value with its date, or that there is none yet`, last.length === 5 && /^Last value 18 \/100 at 2026-12-01 00:00 UTC; armed since/.test(last[0]) && last[4] === "No value yet", last);
  ok(`${vp.name} rules: every chip's tooltip speaks of the rule or its reason, never of a rating under review or a zero`, chips.every((c) => /rule|Withheld by a reviewer/.test(c[2]) && !/this rating|zero|Sources disagree/.test(c[2])), chips.map((c) => c[2]));
  ok(`${vp.name} form: defaults from the catalogue, units shown, preview sentence`, (await page.inputValue("#tr-trigger")) === "60" && (await page.inputValue("#tr-clear")) === "55" &&
    /\(\/100\)/.test(await page.textContent('label[for="tr-trigger"]')) && /goes above 60 \/100/.test(await page.textContent("[data-preview]")));
  ok(`${vp.name} form: coverage-loss notice on by default`, await page.isChecked("#tr-coverage"));
  ok(`${vp.name} form: the confirmed channel starts chosen and is named in the sentence, the other cannot be; no delivery warning`, (await page.isChecked('[name="channels"][value="ch_email"]')) && !(await page.isChecked('[name="channels"][value="ch_tg"]')) &&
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
  ok(`${vp.name} replay: labelled as past data, not a prediction; says how often the rule would have fired, and when`, /Replay of past data, not a prediction/.test(await page.textContent("[data-replay] h3")) && (await page.textContent("[data-replay] p")) === "From 2026-11-24 to 2026-12-01 (2 published snapshots), this rule would have fired once." &&
    (await page.$$eval("[data-replay] li", (l) => l.map((li) => li.textContent).join())) === "2026-12-01: fired at 64%" && (await announced(page, /^Replay finished: this rule would have fired once\.$/)), await page.textContent("[data-replay]"));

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
  ok(`${vp.name} pause: announced, focus on the button that takes it back`, (await announced(page, /^Rule paused\.$/)) && (await page.evaluate(() => document.activeElement.dataset.pause)) === "rule_armed");
  await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
  ok(`${vp.name} pause: Tab and back again reaches that button`, (await page.evaluate(() => document.activeElement.dataset.pause)) === "rule_armed", await page.evaluate(() => document.activeElement.outerHTML.slice(0, 200)));
  await page.click('[data-rule-id="rule_breached"] [data-delete-rule]');
  ok(`${vp.name} delete: first press asks`, /Press again/.test(await page.textContent('[data-rule-id="rule_breached"] [data-delete-rule]')) && !writes(st).some((c) => c.method === "DELETE"));
  // The other half of a double-click and a held Enter key are no answer.
  await page.$eval('[data-rule-id="rule_breached"] [data-delete-rule]', (b) => b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })));
  await page.focus('[data-delete-rule="rule_armed"]');
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  ok(`${vp.name} delete: a double-click and a held Enter key only ask`, /Press again/.test(await page.textContent('[data-delete-rule="rule_armed"]')) && !writes(st).some((c) => c.method === "DELETE"), writes(st).filter((c) => c.method === "DELETE"));
  await page.click('[data-rule-id="rule_breached"] [data-delete-rule]');
  await page.waitForFunction(() => !document.querySelector('[data-rule-id="rule_breached"]'));
  ok(`${vp.name} delete: second press deletes`, writes(st).some((c) => c.method === "DELETE" && c.path.endsWith("/rule_breached")));
  ok(`${vp.name} no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();

  await delivery(browser, base, vp);
  await answers(browser, base, vp);
  await changes(browser, base, vp);

  // Replay unavailable.
  const s2 = stub({ dry: { replay: true, available: false, reason: "insufficient_history" } });
  const o = await open(browser, base, vp, url("asset", F.ids.AUR), s2);
  await o.page.click("[data-dry-run]");
  await o.page.waitForSelector('#tr-dry [data-state="empty"]');
  ok(`${vp.name} replay unavailable: not enough history, can still save`, /Not enough published history/.test(await o.page.textContent("#tr-dry")) && /still save/.test(await o.page.textContent("#tr-dry")));
  ok(`${vp.name} replay unavailable: nothing is said about a withheld rating, and no replay is announced as finished`, !/rating/i.test(await o.page.textContent("#tr-dry")) && (await announced(o.page, /^Not enough published history to replay the rule\.$/)), await o.page.textContent("#tr-dry"));
  for (const [status, answer, shown, heard] of [
    [403, { success: false, error: "forbidden", reason: "origin_not_allowed" }, /^The service refused this replay, so it did not run\. Nothing was saved or sent\. If you think this is a mistake, report it\.$/, /^The replay did not run\. The service refused it\.$/],
    [403, { success: false, error: "Request blocked." }, /^The service refused this replay, so it did not run\./, /^The replay did not run\. The service refused it\.$/],
    [429, { success: false, error: "Rate limit exceeded. Try again shortly." }, /^Too many requests\s*Requests from this connection are paused for a moment\. Try again shortly\./, /^The replay did not run\. Too many requests\.$/],
    [422, { ok: false, error: "invalid_rule", fields: { channels: "unknown_channel" } }, /^The replay did not run: the service did not accept one of your entries\./, /^The replay did not run\. The service did not accept one of your entries\.$/],
  ]) {
    s2.fail["POST /api/v1/alerts/rules/dry-run"] = { status, body: answer };
    await o.page.click("[data-dry-run]");
    await o.page.waitForFunction(() => !/Replaying/.test(document.getElementById("tr-dry").textContent));
    const told = await announced(o.page, heard), box = (await o.page.innerText("#tr-dry")).trim();
    ok(`${vp.name} replay refused (${status} ${answer.error}): says which refusal it is, no code, and never "just now"`, told && shown.test(box) && !/just now|still save|forbidden|origin|blocked|\b4\d\d\b/i.test(box), box);
  }
  s2.fail["POST /api/v1/alerts/rules/dry-run"] = { status: 503 };
  await o.page.click("[data-dry-run]");
  await o.page.waitForSelector('#tr-dry [data-state="unavailable"]');
  ok(`${vp.name} replay not answered: could not run, never "not enough history"`, /The replay could not run just now\./.test(await o.page.textContent("#tr-dry")) && !/history/.test(await o.page.textContent("#tr-dry")) && (await announced(o.page, /^The replay did not run\.$/)));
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
  if (vp.width < 500) {
    await page.setViewportSize({ width: 320, height: 700 });
    const apart = await page.$eval("#tr-form .pf-acts", (p) => { const [a, b] = [...p.children].map((e) => e.getBoundingClientRect()); return b.top - a.bottom; });
    ok("320px no channel: the longer button takes its own line, 8px below the first, no sideways page scroll", apart >= 8 && (await H.horizontalOverflow(page)) <= 0, apart);
    await page.setViewportSize({ width: vp.width, height: vp.height });
  }
  await page.fill("#tr-trigger", "75");
  ok(`${vp.name} no channel: the question stays while other fields change`, (await page.textContent(saveBtn)) === "Save without delivery" && /Not saved yet/.test(await box(page)));
  await page.click(saveBtn, { delay: 20 });
  await page.waitForFunction(() => document.querySelectorAll("[data-rule-id]").length === 6);
  ok(`${vp.name} no channel: the second press saves it without one, and the list and the announcement say that nothing is sent`, posts(st).length === 1 && JSON.stringify(posts(st)[0].body.channels) === "[]" &&
    (await page.textContent('[data-rule-id="rule_5"] [data-silent]')) === "No channel chosen, so no alert is sent." && (await page.$$("[data-silent]")).length === 1 &&
    (await announced(page, /^Rule saved\. No alert will be sent, because it has no channel\.$/)), posts(st));
  ok(`${vp.name} no channel: the next rule starts with the confirmed channel again`, (await page.isChecked('[name="channels"][value="ch_email"]')) && !(await box(page)));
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
  ok(`${vp.name} no confirmed channel: says to confirm one first, and that this rule gets none later`, /confirm an email or Telegram channel in alert settings before you save it\. A channel you confirm later is not added/.test(await page.textContent('[data-banner="no-channel"]')));
  await page.click(saveBtn);
  ok(`${vp.name} no confirmed channel: the first press asks, without telling to choose one`, !posts(s2).length && /^Not saved yet: no channel chosen\. No alert will be sent to you\. Press “Save without delivery”/.test(await box(page)), await box(page));
  await ctx.close();

  // Four confirmed channels, some without a label: the service takes three.
  const four = clone(F.rulesAnswer);
  four.channels = [{ id: "c0", kind: "email", label: null, verified: false }, { id: "c1", kind: "email", label: "Desk", verified: true }, { id: "c2", kind: "telegram", label: null, verified: true }, { id: "c3", kind: "webhook", label: null, verified: true }, { id: "c4", kind: "email", label: "Night", verified: true }];
  const s4 = stub({ rules: four });
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), s4));
  const boxes = await page.$$eval('[name="channels"]', (l) => l.map((i) => [i.parentNode.innerText.trim(), i.checked, i.disabled]));
  ok(`${vp.name} four channels: the first three confirmed ones start chosen, each has a name`, JSON.stringify(boxes) === JSON.stringify([["Email (not confirmed)", false, true], ["Desk", true, false], ["Telegram", true, false], ["Webhook", true, false], ["Night", false, false]]) &&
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

  // The answers of create() and requireSession() in the Worker.
  const five = st.rules, ten = clone(five);
  ten.rules.push(...five.rules.map((x) => ({ ...x, id: x.id + "_other_tab" }))); ten.quota = { ...five.quota, used: 10, limit: 10 };
  st.rules = ten;
  st.fail[key] = { status: 402, body: { error: "quota_reached", quota: ten.quota } };
  await page.fill("#tr-trigger", "61");
  await page.click(saveBtn);
  await page.waitForSelector("[data-form-msg] [data-access-reason]");
  ok(`${vp.name} the list filled up before saving: not saved, the plan's limit is the reason, entries kept`, /^The rule was not saved\. Your entries are kept while this page stays open\./.test(await msg()) && /You are using 10 of 10 alert rules on your plan/.test(await msg()) &&
    !/not available/.test(await msg()) && (await page.inputValue("#tr-trigger")) === "61" && (await announced(page, /^Rule not saved\.$/)), await msg());
  ok(`${vp.name} the list filled up before saving: the list below shows the rules that take the places; the focus stays on the button`, (await page.$$("[data-rule-id]")).length === 10 && /10 of 10 rules/.test(await page.textContent("[data-quota]")) &&
    (await page.evaluate(() => document.activeElement.type)) === "submit", await page.textContent("[data-quota]"));
  st.rules = five;
  st.fail[key] = { status: 401, body: { error: "unauthorized", reason: "session_not_found_or_expired" } };
  await page.click(saveBtn);
  await page.waitForSelector('[data-form-msg] [data-access-reason="sign_in_required"]');
  ok(`${vp.name} the session ended before saving: not saved, a link to sign in, entries kept`, /^The rule was not saved\. Your entries are kept while this page stays open\./.test(await msg()) && !!(await page.$('[data-form-msg] a[href^="/account/"]')) && (await page.inputValue("#tr-trigger")) === "61", await msg());
  await page.fill("#tr-trigger", "60");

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
  ok(`${vp.name} lost answer, rule in the list: saved, that rule focused, sent once per press`, (await announced(page, /^Rule saved\.$/)) && (await page.evaluate(() => document.activeElement.dataset.ruleId)) === "rule_stored" && posts(st).length === 6);

  await page.click(saveBtn);
  await page.waitForSelector('[data-rule-id="rule_6"]');
  await page.waitForFunction(() => document.activeElement.hasAttribute("data-rule-id"));
  ok(`${vp.name} save: the new rule gets the focus, also when others are listed after it`, (await page.evaluate(() => document.activeElement.dataset.ruleId)) === "rule_6");
  await ctx.close();
}

// Pause and Delete when the service refuses, has lost the rule or does not
// answer. The list tells what became of the rule before the page says so.
async function changes(browser, base, vp) {
  const st = stub();
  const { ctx, page, errors } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  const at = (id) => "/api/v1/alerts/rules/" + id, msg = (id) => page.textContent(`[data-rule-id="${id}"] [data-rule-msg]`);
  const pause = (id) => page.click(`[data-pause="${id}"]`), del = async (id) => { await page.click(`[data-delete-rule="${id}"]`); await page.click(`[data-delete-rule="${id}"]`); };
  const says = (id, re) => page.waitForFunction(([i, s]) => new RegExp(s).test(document.querySelector(`[data-rule-id="${i}"] [data-rule-msg]`).textContent), [id, re.source], { timeout: 5000 }).then(() => true, () => false);

  st.fail["PUT " + at("rule_armed")] = { status: 503 };
  await pause("rule_armed");
  ok(`${vp.name} pause, no answer, rule unchanged: not paused, try again`, (await says("rule_armed", /^The rule was not paused\. Try again\.$/)) && (await announced(page, /^Rule not paused\.$/)), await msg("rule_armed"));
  st.fail["PUT " + at("rule_armed")] = {}; st.fail["GET /api/v1/alerts/rules"] = { status: 503 };
  await pause("rule_armed");
  ok(`${vp.name} pause, no answer, list not readable: cannot tell, never "not paused"`, (await says("rule_armed", /cannot tell whether the rule was paused\. Load this page again/)) && !/not paused/.test(await msg("rule_armed")) &&
    (await announced(page, /^We cannot tell whether the rule was paused\.$/)), await msg("rule_armed"));
  st.fail["PUT " + at("rule_armed")] = { status: 422, body: { ok: false, error: "invalid_rule", fields: { channels: "unknown_channel" } } };
  await pause("rule_armed");
  ok(`${vp.name} pause refused: says so, offers to delete, no code`, (await says("rule_armed", /^The rule was not paused: the service did not accept the change\. You can delete it instead\.$/)), await msg("rule_armed"));
  st.fail["PUT " + at("rule_armed")] = { applied: true };
  await pause("rule_armed");
  await page.waitForFunction(() => (document.querySelector('[data-pause="rule_armed"]') || {}).dataset?.paused === "1");
  ok(`${vp.name} pause done, answer lost: paused`, await announced(page, /^Rule paused\.$/));
  await pause("rule_armed");
  await page.waitForFunction(() => (document.querySelector('[data-pause="rule_armed"]') || {}).dataset?.paused === "0");
  ok(`${vp.name} resume: announced as such`, (await announced(page, /^Rule resumed\.$/)) && writes(st).pop().body.status === "active");

  st.fail["DELETE " + at("rule_armed")] = { status: 401, body: { error: "unauthorized", reason: "session_not_found_or_expired" } };
  await del("rule_armed");
  ok(`${vp.name} delete, session ended: not deleted, a link to sign in`, (await says("rule_armed", /^The rule was not deleted\.Sign in/)) && !!(await page.$('[data-rule-id="rule_armed"] a[href^="/account/"]')) && (await announced(page, /^Rule not deleted\.$/)), await msg("rule_armed"));
  st.fail["DELETE " + at("rule_armed")] = { applied: true };
  await page.click('[data-delete-rule="rule_armed"]');
  await page.waitForFunction(() => document.querySelector("[data-rule-id]") && !document.querySelector('[data-rule-id="rule_armed"]'));
  ok(`${vp.name} delete done, answer lost: deleted, focus on the list`, (await announced(page, /^Rule deleted\.$/)) && (await page.evaluate(() => document.activeElement.id)) === "tr-list-h");

  // Deleted in another tab.
  st.rules.rules = st.rules.rules.filter((x) => x.id !== "rule_breached" && x.id !== "rule_nodata");
  await pause("rule_breached");
  ok(`${vp.name} pause, rule gone: says that it no longer exists`, (await says("rule_breached", /^This rule no longer exists\. Load this page again to see your rules\.$/)), await msg("rule_breached"));
  await del("rule_nodata");
  await page.waitForFunction(() => document.querySelector("[data-rule-id]") && !document.querySelector('[data-rule-id="rule_nodata"]'));
  ok(`${vp.name} delete, rule gone already: deleted, the list is up to date`, (await announced(page, /^Rule deleted\.$/)) && !(await page.$('[data-rule-id="rule_breached"]')));
  ok(`${vp.name} changes: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();
}

async function truths(browser, base, vp) {
  const key = "POST /api/v1/alerts/rules", GET = "GET /api/v1/alerts/rules";
  const msg = (page) => page.textContent("[data-form-msg]"), said = (page) => page.waitForFunction(() => /not saved|cannot tell/.test(document.querySelector("[data-form-msg]")?.textContent || ""), null, { timeout: 5000 }).catch(() => {});
  // A rule like this one, made meanwhile on another asset or with other channels, is not this one.
  for (const [what, more] of [["another asset", { subject_id: F.ids.CVO || "ast_" + "9".repeat(26) }], ["another clear level", { clear: 1 }], ["other channels", { channels: ["ch_other"] }]]) {
    const st = stub({ fail: { [key]: { stored: true } } }), answer = st.api;
    st.api = async (u, route) => { const r = await answer(u, route); const m = st.rules.rules.find((x) => x.id === "rule_stored"); if (m) Object.assign(m, more); return r; };
    const { ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
    await page.click(saveBtn); await said(page);
    ok(`${vp.name} lost answer, a rule on ${what} is in the list: not called saved`, /was not saved/.test(await msg(page)), await msg(page));
    await ctx.close();
  }
  // Deleting without an answer, and a list that is no list: not known, never "deleted".
  const st = stub({ fail: { "DELETE /api/v1/alerts/rules/rule_armed": {} } });
  let { ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  st.fail[GET] = { status: 200, body: { ok: true } };
  await page.click('[data-delete-rule="rule_armed"]'); await page.click('[data-delete-rule="rule_armed"]');
  await page.waitForFunction(() => /cannot tell/.test(document.querySelector('[data-rule-id="rule_armed"] [data-rule-msg]')?.textContent || ""), null, { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} delete, no answer, list without rules in it: cannot tell, the rule stays`, /cannot tell whether the rule was deleted/.test(await page.textContent("#tr-body")), await page.textContent("#tr-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ fail: { [GET]: { status: 200, body: {} } } })));
  ok(`${vp.name} rules answered without a list: unavailable, never "no rules"`, !!(await page.$('#tr-body [data-state="unavailable"]')) && !(await page.$("#tr-form")));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ dry: { ok: true } })));
  await page.click("[data-dry-run]");
  await page.waitForSelector("#tr-dry [data-state]", { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} a replay answered without a result: could not run, never "no alert"`, /could not run just now/.test(await page.textContent("#tr-dry")), await page.textContent("#tr-dry"));
  await ctx.close();
  // A channel that was removed, and rules without a name from the service.
  const rules = clone(F.rulesAnswer);
  rules.rules.forEach((r) => { delete r.subject_name; });
  const mine = rules.rules.find((r) => r.subject_id === F.ids.AUR), other = rules.rules.find((r) => r.subject_id !== F.ids.AUR);
  mine.channels = ["ch_removed"];
  ({ ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), stub({ rules })));
  const row = await page.innerText(`[data-rule-id="${mine.id}"]`);
  ok(`${vp.name} a rule whose only channel was removed says that no alert is sent`, /Its channel was removed, so no alert is sent\./.test(row), row);
  ok(`${vp.name} a rule on this page's asset has the asset's name when the service sends none`, /^Aurelia/.test(row) && !row.includes(F.ids.AUR), row);
  if (other) ok(`${vp.name} a rule on another asset without a name keeps its identifier, never this asset's name`, (await page.innerText(`[data-rule-id="${other.id}"]`)).startsWith(other.subject_id));
  await ctx.close();
}

async function pressedTwice(browser, base, vp) {
  // Enter again while the first save is on its way: one rule, not two.
  const st = stub(), answer = st.api;
  st.api = async (u, route) => { if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 300)); return answer(u, route); };
  const { ctx, page } = await open(browser, base, vp, url("asset", F.ids.AUR), st);
  await page.press(saveBtn, "Enter");
  await page.press(saveBtn, "Enter");
  await page.waitForTimeout(800);
  ok(`${vp.name} Save pressed again while it saves: one rule`, posts(st).length === 1 && (await page.$$("[data-rule-id]")).length === 6, [posts(st).length, (await page.$$("[data-rule-id]")).length]);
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
      await pressedTwice(browser, base, vp);
      await truths(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
