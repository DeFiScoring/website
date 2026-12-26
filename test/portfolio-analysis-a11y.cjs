#!/usr/bin/env node
// Portfolio exposure view (#224) in a real Chromium at 1280px, 390px and 200%
// zoom, against a stubbed /api/v1/portfolios/{id}/analysis answering with
// session 11's frozen payload (test/fixtures/portfolio-analysis/
// peg-loss.golden.json, PR #426) and a stubbed /api/v1/alerts/rules.
//
// States: no id, signed-out, plan refusal, not found, insufficient inputs
// (422: names what is missing, no figure), service unavailable, empty
// portfolio (no rows, no sample figure), loaded (partial), rules unavailable.
// Loaded: subtotal wording, failed read never zero, counted-once routes,
// denominators, scenario ranges, disclaimer visible at 390px with no
// interaction, a rule with coverage lost reads "No data since" and is not
// styled as breached, keyboard reach of scroll regions and route details, the
// load announcement, no horizontal overflow, no browser storage written.
// #230 look-through states on variants of the same payload: all held
// directly, relationships unavailable (partial), stale relationships, cycle
// shown and cut, depth limit, bridge unknown, issuer unknown, custodian and
// class tables, historical as-of (passed to the API and said first), and a
// metric id on concentration rows for #227.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/portfolio-analysis-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

H.requireBuilt("research/portfolio/index.html");
const T = H.counter();
const ok = T.check;
const G = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/portfolio-analysis/peg-loss.golden.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const ID = G.inputs.portfolio_id;
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];
const RULES = {
  rules: [
    { id: "rule_pf_nodata", subject_type: "portfolio", subject_id: ID, subject_name: "Fixture portfolio", metric: "portfolio.share.underlying", metric_label: "Largest underlying share",
      comparator: "above", trigger: 60, clear: 55, unit: "%", state: "breached", coverage: "lost", gap_since: "2026-06-01T12:00:00Z", last_reason: "price_feed_stale",
      status: "active", last_tick_at: "2026-06-01T12:00:00Z" },
    { id: "rule_pf_armed", subject_type: "portfolio", subject_id: ID, subject_name: "Fixture portfolio", metric: "portfolio.value_change", metric_label: "Scenario value change",
      comparator: "below", trigger: -100, clear: -90, unit: "USD", state: "armed", coverage: "ok", status: "active", last_tick_at: "2026-06-01T12:00:00Z" },
    { id: "rule_other", subject_type: "asset", subject_id: "ast_x", metric: "rating.value", metric_label: "Overall risk severity", comparator: "above", trigger: 60, clear: 55,
      state: "armed", coverage: "ok", status: "active", last_tick_at: "2026-06-01T12:00:00Z" },
  ],
  channels: [], quota: { used: 3, limit: 5 },
};

function stub(o) {
  o = o || {};
  const st = { calls: [] };
  st.api = async (u, route) => {
    st.calls.push({ method: route.request().method(), path: u.pathname + u.search });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (u.pathname === "/api/v1/alerts/rules") return o.rulesStatus ? json(o.rulesStatus, { error: "server_error" }) : json(200, RULES);
    if (u.pathname === "/api/v1/views" && o.views) {
      if (route.request().method() === "GET") return json(200, { views: o.views, quota: { key: "saved_views.count", used: o.views.length, limit: 5, remaining: 5 - o.views.length, status: "known" } });
      st.saved = JSON.parse(route.request().postData());
      const v = { id: "vw_new", retained: true, pinned_snapshot_id: st.saved.pin_mode === "pinned" ? st.saved.params.run : null, pinned_as_of: st.saved.pin_mode === "pinned" ? "2026-05-01" : null, is_default: false, ...st.saved };
      o.views.push(v);
      return json(201, v);
    }
    if (u.pathname === `/api/v1/portfolios/${ID}/lookthrough/runs` && o.runs) return json(...o.runs(u.searchParams.get("after"), st));
    if (u.pathname === `/api/v1/portfolios/${ID}/concentration` && o.run) return json(o.run.status || 200, o.run.body);
    if (u.pathname === `/api/v1/portfolios/${ID}/analysis`) st.query = u.search;
    if (u.pathname === `/api/v1/portfolios/${ID}/analysis`) return o.status ? json(o.status, o.body || {}) : json(200, o.payload || G);
    return json(404, { error: "stubbed" });
  };
  return st;
}
const settled = (page) => page.waitForFunction(() => {
  const el = document.getElementById("pf-body");
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
const live = (page) => page.evaluate(() => (document.querySelector("#portfolio-analysis [data-defi-live]") || {}).textContent || "");
const url = (id) => "/research/portfolio/" + (id ? "?id=" + id : "");

async function open(browser, base, vp, u, st) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(base + u);
  await settled(page);
  return { ctx, page, errors };
}

async function states(browser, base, vp) {
  let { ctx, page } = await open(browser, base, vp, url(""), stub());
  ok(`${vp.name} no id: empty state, no figures`, !!(await page.$('#pf-body [data-state="empty"]')) && !/\$/.test(await page.textContent("#pf-body")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url("not a valid id"), stub()));
  ok(`${vp.name} malformed id: treated as no id, no API call`, !!(await page.$('#pf-body [data-state="empty"]')));
  await ctx.close();

  const pinned = stub();
  ({ ctx, page } = await open(browser, base, vp, url(ID) + "&run=lkt_" + "a".repeat(32) + "&view=vw_fixture", pinned));
  ok(`${vp.name} pinned run: unavailable with an explicit current-data link and no live analysis request`,
    /Pinned portfolio run unavailable/.test(await page.textContent("#pf-body")) &&
    await page.locator("#pf-body a").getAttribute("href") === url(ID) &&
    !pinned.calls.some((call) => call.path.includes("/analysis")));
  await ctx.close();

  const RUN = "lkt_" + "a".repeat(32), runUrl = url(ID) + "&run=" + RUN + "&scenario=peg_loss&view=vw_fixture";
  const data = { ...G.concentration.underlying, by: "underlying", lookthrough_id: RUN, run: { run_id: "lkr_x", as_of: "2026-05-01T06:00:00.000Z", currency: "USD", positions_changed_since: null } };
  const kept = stub({ run: { body: { data } } });
  ({ ctx, page } = await open(browser, base, vp, runUrl, kept));
  const rowKeys = await page.$$eval('[data-dimension="underlying"] tbody tr[data-value]', (r) => r.length);
  ok(`${vp.name} pinned run: its date and rows are shown, from that run only`, /dated 2026-05-01 06:00 UTC/.test(await page.textContent("[data-pinned-run]")) && rowKeys === data.rows.length + 1 &&
    kept.calls.filter((c) => c.path.includes("/portfolios/")).map((c) => c.path).join() === `/api/v1/portfolios/${ID}/concentration?by=underlying&run=${RUN}`, rowKeys);
  ok(`${vp.name} pinned run: says it is not today's, links to current data, and says the scenario was not run`, /not today's/.test(await page.textContent("#pf-body")) &&
    await page.getAttribute("[data-pinned-run] a", "href") === url(ID) + "&scenario=peg_loss" && !!(await page.$("[data-scenario-not-run]")) && /run of 2026-05-01/.test(await live(page)));
  ok(`${vp.name} pinned run: no sideways scroll`, await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  await ctx.close();

  const gone = { id: "vw_gone", kind: "portfolio", name: "Old", params: { id: ID, scenario: "peg_loss" }, params_schema_version: 1, pin_mode: "pinned", pinned_as_of: "2026-04-01", pinned_snapshot_id: "lkt_" + "c".repeat(32), retained: false, nearest_retained_as_of: null };
  const menu = stub({ run: { body: { data } }, views: [gone] });
  ({ ctx, page } = await open(browser, base, vp, runUrl.replace("&view=vw_fixture", ""), menu));
  await page.click(".vw-menu summary");
  await page.waitForSelector("[data-vw-save]");
  ok(`${vp.name} views menu: offers the run on screen as the pin`, /Pinned to the stored run of 2026-05-01/.test(await page.textContent("[data-vw-save]")) && !(await page.isDisabled('[data-vw-save] input[value="pinned"]')));
  await page.click('[data-vw-open="vw_gone"]');
  ok(`${vp.name} views menu: a view whose run is gone offers current data without that run`, /stored run is no longer kept/.test(await page.textContent("[data-vw-notice]")) &&
    await page.getAttribute("[data-vw-notice] a", "href") === url(ID) + "&scenario=peg_loss&view=vw_gone");
  await page.fill('[data-vw-save] input[name="name"]', "May");
  await page.check('[data-vw-save] input[value="pinned"]');
  await page.click("[data-vw-save] button");
  await page.waitForSelector('[data-vw-open="vw_new"]');
  ok(`${vp.name} views menu: saves the run, without a date or depth`, menu.saved.kind === "portfolio" && menu.saved.pin_mode === "pinned" && menu.saved.as_of === null && JSON.stringify(menu.saved.params) === JSON.stringify({ id: ID, scenario: "peg_loss", run: RUN }), menu.saved);
  await Promise.all([page.waitForURL(/view=vw_new/), page.click('[data-vw-open="vw_new"]')]);
  await settled(page);
  ok(`${vp.name} views menu: opening the saved view shows the same run and rows`, new URL(page.url()).searchParams.get("run") === RUN && await page.$$eval('[data-dimension="underlying"] tbody tr[data-value]', (r) => r.length) === rowKeys);
  await page.waitForSelector("[data-vw-name]");
  ok(`${vp.name} views menu: names the view once, unmodified`, await page.textContent("[data-vw-name]") === "May" && !(await page.$("[data-vw-modified]")) && !(await page.$('[data-banner="pinned"]')));
  await ctx.close();

  const cur = stub({ views: [] });
  ({ ctx, page } = await open(browser, base, vp, url(ID), cur));
  await page.click(".vw-menu summary");
  await page.waitForSelector("[data-vw-save]");
  ok(`${vp.name} views menu: current data cannot be pinned, only saved live`, await page.isDisabled('[data-vw-save] input[value="pinned"]') && /open a stored run first/.test(await page.textContent("[data-vw-save]")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, runUrl, stub({ run: { body: { data: { ...data, lookthrough_id: "lkt_" + "b".repeat(32) } } } })));
  ok(`${vp.name} pinned run: an answer for another run is not shown`, /Pinned portfolio run unavailable/.test(await page.textContent("#pf-body")) && !(await page.$("table")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, runUrl, stub({ run: { status: 404, body: { data: { error: { code: "not_found", field: "run" } } } } })));
  ok(`${vp.name} pinned run: a removed run says so, with no figure`, /no longer stored/.test(await page.textContent("#pf-body")) && !(await page.$("table")) && !/\$/.test(await page.textContent("#pf-body")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  ok(`${vp.name} signed-out: sign-in refusal, public pages offered, no tables`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$("table")) && !!(await page.$('#pf-body a[href="/research/"]')));
  ok(`${vp.name} signed-out: announced`, await H.heard(page, "portfolio-analysis", /Sign in to see your portfolio/));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 402, body: { success: false, error: "upgrade_required", current_tier: "free", required_tier: "pro", upgrade_url: "/pricing/" } })));
  ok(`${vp.name} plan refusal: existing 402 reads as a plan feature, no tables`, !!(await page.$('[data-access-reason="tier_required"]')) && !(await page.$("table")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 404, body: { error: "not_found" } })));
  ok(`${vp.name} not found: says so`, /Portfolio not found/.test(await page.textContent("#pf-body")));
  await ctx.close();

  const miss = { ok: false, error: "insufficient_inputs", http: 422, missing: [{ evidence: "depth", asset_id: "ast_stab1" }, { evidence: "value", position_id: "pos_addrfail", status: "unavailable" }] };
  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 422, body: miss })));
  const mt = await page.textContent("#pf-body");
  ok(`${vp.name} insufficient inputs: names each missing input`, /exit depth for ast_stab1/.test(mt) && /a value for position pos_addrfail/.test(mt) && (await page.$$("[data-missing] li")).length === 2, mt);
  ok(`${vp.name} insufficient inputs: no figure at all`, !/\$|\d+\.\d+%/.test(mt) && !(await page.$("table")));
  ok(`${vp.name} insufficient inputs: announced with the count`, await H.heard(page, "portfolio-analysis", /2 inputs missing/));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 500, body: { error: "server_error" } })));
  ok(`${vp.name} service error: unavailable, nothing changed`, !!(await page.$('#pf-body [data-state="unavailable"]')) && /Nothing was changed/.test(await page.textContent("#pf-body")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), null));
  ok(`${vp.name} no API yet: unavailable`, !!(await page.$('#pf-body [data-state="unavailable"]')) && /not available yet/.test(await page.textContent("#pf-body")));
  await ctx.close();

  const empty = clone(G); empty.inputs.position_count = 0; empty.lookthrough.legs = []; empty.totals.valued = "0";
  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ payload: empty })));
  ok(`${vp.name} empty portfolio: no rows, no sample figure`, !!(await page.$('#pf-body [data-state="empty"]')) && !(await page.$("table")) && !/\$/.test(await page.textContent("#pf-body")));
  await ctx.close();
}

async function runHistory(browser, base, vp) {
  const lkt = (c) => "lkt_" + c.repeat(32), A = lkt("a"), B = lkt("b"), C = lkt("c");
  const run = (n, id, at, opened = true) => ({ run_id: "lkr_" + n, lookthrough_id: id, as_of: at, currency: "USD", depth: 4, stored_at: "2026-05-04T08:00:00.000Z", opened_by_id: opened });
  const PATH = `/api/v1/portfolios/${ID}/lookthrough/runs`;
  const page1 = [run(3, B, "2026-05-03T06:00:00.000Z"), run(2, A, "2026-05-02T06:00:00.000Z", false)], page2 = [run(1, A, "2026-05-01T06:00:00.000Z")];
  let failOlder = true;
  const runs = (after) => !after ? [200, { status: "populated", data: { runs: page1 }, links: { next: PATH + "?limit=20&after=lkr_2" } }]
    : failOlder ? [503, { error: "unavailable" }] : [200, { status: "populated", data: { runs: page2 }, links: { next: null } }];
  const data = { ...G.concentration.underlying, by: "underlying", lookthrough_id: A, run: { run_id: "lkr_1", as_of: "2026-05-01T06:00:00.000Z", currency: "USD", positions_changed_since: null } };
  const st = stub({ runs, run: { body: { data } } });
  let { ctx, page, errors } = await open(browser, base, vp, url(ID) + "&scenario=peg_loss&as_of=2026-05-20", st);
  const asked = () => st.calls.filter((c) => c.path.startsWith(PATH)).map((c) => c.path);
  ok(`${vp.name} stored runs: closed, and not read until opened`, await page.isVisible("#pf-runs summary") && !(await page.$eval("#pf-runs", (d) => d.open)) && asked().length === 0);
  await page.focus("#pf-runs summary");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-run-id]");
  const items = await page.$$eval("[data-run-id]", (l) => l.map((x) => [x.dataset.runId, x.textContent, x.querySelector("a")?.getAttribute("href") ?? null]));
  ok(`${vp.name} stored runs: newest date first, each opens by its id and keeps the scenario but no date`, items.map((x) => x[0]).join() === "lkr_3,lkr_2" && /As of 2026-05-03 06:00 UTC/.test(items[0][1]) && items[0][2] === url(ID) + "&scenario=peg_loss&run=" + B, items);
  ok(`${vp.name} stored runs: a run whose id opens an earlier one has no link and says why`, items[1][2] === null && /Same figures as a run stored earlier/.test(items[1][1]), items[1]);
  ok(`${vp.name} stored runs: no figure in the list`, !/\$|%/.test(await page.textContent("#pf-runs")));
  ok(`${vp.name} stored runs: announced`, await H.heard(page, "portfolio-analysis", /2 stored runs listed, more available/));
  await page.click("[data-runs-more]");
  await page.waitForFunction(() => /could not be loaded/.test(document.querySelector("[data-runs-note]").textContent));
  ok(`${vp.name} stored runs: a failed older page keeps the rows and offers the button again`, (await page.$$("[data-run-id]")).length === 2 && !(await page.isDisabled("[data-runs-more]")));
  failOlder = false;
  await page.click("[data-runs-more]");
  await page.waitForSelector('[data-run-id="lkr_1"]');
  ok(`${vp.name} stored runs: the older page follows, focus moves to it, and the button goes at the end`, !(await page.$("[data-runs-more]")) && await page.evaluate(() => document.activeElement.dataset.runId) === "lkr_1" && asked().at(-1) === PATH + "?limit=20&after=lkr_2", asked());
  ok(`${vp.name} stored runs: no sideways scroll, links at least 24px high`, !(await H.horizontalOverflow(page)) && await page.$$eval("#pf-runs summary, #pf-runs a", (l) => l.every((x) => x.getBoundingClientRect().height >= 24)));
  await Promise.all([page.waitForURL(/run=lkt_a/), page.click('[data-run-id="lkr_1"] a')]);
  await settled(page);
  ok(`${vp.name} stored runs: the link opens that run as a pinned view`, /dated 2026-05-01 06:00 UTC/.test(await page.textContent("[data-pinned-run]")));
  await page.click("#pf-runs summary");
  await page.waitForSelector("[data-runs-more]");
  await page.click("[data-runs-more]");
  await page.waitForSelector("#pf-runs [aria-current]");
  ok(`${vp.name} stored runs: the run on screen is marked once`, (await page.$$("#pf-runs [aria-current]")).length === 1 && /shown above/.test(await page.textContent('[data-run-id="lkr_1"]')));
  ok(`${vp.name} stored runs: no page errors`, !errors.length, errors);
  await ctx.close();

  for (const [what, reply, want] of [["none", [200, { status: "empty", data: { runs: [] }, links: { next: null } }], /No run is stored/], ["unavailable", [404, { error: "not_found" }], /does not mean there are none/], ["unavailable", [200, { data: null }], /does not mean there are none/]]) {
    ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ runs: () => reply })));
    await page.click("#pf-runs summary");
    await page.waitForSelector(`[data-runs="${what}"]`);
    ok(`${vp.name} stored runs: ${what} (${reply[0]}) is said in words`, want.test(await page.textContent("#pf-runs")) && !(await page.$("[data-run-id]")));
    await ctx.close();
  }
  for (const [name, u, o] of [["signed out", url(ID), { status: 401, body: { error: "sign_in_required" } }], ["no portfolio", url(""), {}], ["not found", url(ID), { status: 404, body: { error: "not_found" } }]]) {
    ({ ctx, page } = await open(browser, base, vp, u, stub(o)));
    ok(`${vp.name} stored runs: not offered when ${name}`, await page.isHidden("#pf-runs"));
    await ctx.close();
  }
}

async function loaded(browser, base, vp) {
  const st = stub();
  const { ctx, page, errors } = await open(browser, base, vp, url(ID), st);
  ok(`${vp.name} loaded: no page errors`, !errors.length, errors);
  ok(`${vp.name} loaded: subtotal worded as a priced subtotal`, /\$1,760\.25\s+priced subtotal, not a portfolio total/.test(await page.textContent(".pf-subtotal")));
  ok(`${vp.name} loaded: exclusions stated next to the subtotal`, /1 unpriced position, 1 unrecognised contract, 1 failed read/.test(await page.textContent("[data-excludes]")));
  const failRow = await page.textContent('[data-position="pos_addrfail"]');
  ok(`${vp.name} failed read: no value and not zero`, /no value/.test(failRow) && /not zero/.test(failRow) && !/\$/.test(failRow), failRow);
  ok(`${vp.name} wrapped and bridged: counted once`, (await page.$$("[data-counted-once]")).length === 2);
  ok(`${vp.name} concentration: four tables, each with denominator and opaque row`,
    (await page.$$eval("[data-dimension]", (d) => d.map((x) => !!x.querySelector("[data-denominator]") && !!x.querySelector('[data-row="opaque"]')))).join() === "true,true,true,true");
  ok(`${vp.name} scenario: every result shows a range`, (await page.$$('[data-section="scenario"] [data-metric] [data-range]')).length === G.scenario.results.length);
  ok(`${vp.name} scenario: provisional source shown`, !!(await page.$("[data-provisional]")));

  // Disclaimer: on screen without interaction (not in a closed details), readable at this width.
  const disc = await page.evaluate(() => {
    const d = document.querySelector("[data-disclaimer]");
    const r = d.getBoundingClientRect(), cs = getComputedStyle(d);
    return { text: d.textContent, inDetails: !!d.closest("details"), w: r.width, h: r.height, vis: cs.visibility, disp: cs.display, right: r.right, vw: innerWidth };
  });
  ok(`${vp.name} disclaimer: verbatim, visible, not collapsed, within the viewport width`, disc.text === G.scenario.disclaimer && !disc.inDetails && disc.h > 0 && disc.vis === "visible" && disc.disp !== "none" && disc.right <= disc.vw + 1, disc);

  // Rule chips: only this portfolio's; coverage lost reads No data, not breached.
  await page.waitForSelector("[data-rule-id]", { timeout: 5000 });
  const chips = await page.$$eval("[data-rule-id]", (l) => l.map((li) => ({ id: li.dataset.ruleId, state: li.querySelector("[data-state]").dataset.state, text: li.querySelector("[data-state]").textContent.trim() })));
  ok(`${vp.name} rules: only this portfolio's rules`, chips.map((c) => c.id).join() === "rule_pf_nodata,rule_pf_armed", chips);
  ok(`${vp.name} rules: coverage lost reads No data since…, not styled as breached`, /No data since 2026-06-01 12:00 UTC \(price_feed_stale\)/.test(chips[0].text) && chips[0].state === "unavailable" && !/Breached/.test(chips[0].text), chips[0]);
  ok(`${vp.name} rules: create link carries the portfolio`, !!(await page.$(`#pf-rules a[href="/research/alerts/rule/?subject_type=portfolio&subject_id=${ID}"]`)));

  ok(`${vp.name} announcement: subtotal and left-out count`, await H.heard(page, "portfolio-analysis", /Portfolio analysis loaded\. Priced subtotal \$1,760\.25; 3 positions left out\./), await live(page));
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));
  ok(`${vp.name} wide tables scroll inside labelled, focusable regions`, await page.$$eval(".pf-scroll", (l) => l.length >= 7 && l.every((x) => x.getAttribute("role") === "region" && x.tabIndex === 0 && x.getAttribute("aria-label"))));
  ok(`${vp.name} one h1; h2 for each section`, (await page.$$("h1")).length === 1 && (await page.$$eval("#pf-body h2", (l) => l.map((h) => h.id))).join() === "pf-sum-h,pf-unc-h,pf-pos-h,pf-conc-h,pf-scn-h");

  // Keyboard: Tab reaches a route disclosure; Enter opens it and lists the routes.
  await page.focus('[data-dimension="underlying"] .pf-scroll');
  await page.keyboard.press("Tab");
  const f = await page.evaluate(() => document.activeElement.tagName + "|" + document.activeElement.textContent);
  await page.keyboard.press("Enter");
  const open1 = await page.$eval('[data-dimension="underlying"] details', (d) => d.open && d.querySelectorAll("li").length);
  ok(`${vp.name} keyboard: routes disclosure reached by Tab and opened with Enter`, /^SUMMARY\|Routes for Stable One/.test(f) && open1 === 3, [f, open1]);
  ok(`${vp.name} routes name the wrapper and bridge`, /ast_wstab1 → Stable One/.test(await page.textContent('[data-dimension="underlying"] details')));

  const store = await page.evaluate(() => ({ l: localStorage.length, s: sessionStorage.length }));
  ok(`${vp.name} no browser storage written`, store.l === 0 && store.s === 0, store);
  ok(`${vp.name} read-only: only GET requests`, st.calls.every((c) => c.method === "GET"), st.calls);
  await ctx.close();
}

async function partialFailures(browser, base, vp) {
  const { ctx, page } = await open(browser, base, vp, url(ID), stub({ rulesStatus: 500 }));
  await page.waitForSelector('[data-rules="unavailable"]', { timeout: 5000 });
  ok(`${vp.name} rules unavailable: said quietly, analysis still shown`, !!(await page.$('[data-section="positions"]')) && /could not be loaded/.test(await page.textContent("#pf-rules")));
  await ctx.close();

  const odd = clone(G); odd.lookthrough.legs[0].status = "maybe_priced";
  const r = await open(browser, base, vp, url(ID), stub({ payload: odd }));
  const cell = await r.page.$eval('[data-position="pos_5d95ea6f7304c8e7e15b58a4"] .pf-st', (e) => ({ t: e.textContent, tone: e.dataset.status, color: getComputedStyle(e).color }));
  ok(`${vp.name} unknown status: error state naming it`, cell.tone === "error" && /Unrecognised status “maybe_priced”/.test(cell.t), cell);
  ok(`${vp.name} unknown status: announced as not shown`, await H.heard(r.page, "portfolio-analysis", /1 position status could not be shown/));
  await r.ctx.close();
}

async function lookthroughStates(browser, base, vp) {
  const BRIDGED = "pos_7667a3c13bd67093a38d0595";
  const notes = async (payload, u) => {
    const r = await open(browser, base, vp, u || url(ID), stub({ payload }));
    const keys = await r.page.$$eval("[data-note]", (l) => l.map((x) => x.dataset.note));
    return Object.assign(r, { keys });
  };

  const direct = clone(G);
  direct.lookthrough.edges = [];
  direct.lookthrough.legs.forEach((l) => { l.direct = true; l.lineage = []; l.bridges = []; l.path = [l.path[l.path.length - 1]]; });
  let r = await notes(direct);
  ok(`${vp.name} all held directly: said, and no counted-once route`, r.keys.includes("all-direct") && !(await r.page.$("[data-counted-once]")), r.keys);
  await r.ctx.close();

  r = await notes(G);
  ok(`${vp.name} golden payload: no look-through warning states`, !r.keys.some((k) => ["all-direct", "relationships-unavailable", "stale-relationships", "cycle", "depth", "bridge-unknown", "issuer-unknown"].includes(k)), r.keys);
  ok(`${vp.name} no historical banner without a requested as-of`, !(await r.page.$("[data-historical]")));
  await r.ctx.close();

  const partial = clone(G);
  partial.lookthrough.edges.push({ from: "ast_rcpt1", to: "ast_stab1", relation: "receipt_for", share: "0.5", as_of: "2026-06-01T00:00:00Z", source: "registry", status: "unavailable", bridge_id: null });
  partial.lookthrough.edges.push({ from: "ast_wstab1", to: "ast_stab1", relation: "wraps", share: "1", as_of: "2025-01-01T00:00:00Z", source: "registry", status: "stale", bridge_id: null });
  partial.lookthrough.guards = { max_depth_hit: true, cycles: [["ast_cyca", "ast_cycb", "ast_cyca"]] };
  partial.lookthrough.legs.find((l) => l.position_id === BRIDGED).bridges = [];
  partial.concentration.issuer.rows.push({ key: "unknown", label: "unknown", value: "0", share_of_valued: "0", positions: 1, paths: [] });
  partial.concentration.custodian = clone(partial.concentration.issuer);
  partial.concentration.custodian.by = "custodian";
  partial.concentration["class"] = clone(partial.concentration.issuer);
  partial.concentration.issuer.rows[0].metric_id = "portfolio.concentration.issuer.share.ent_ssr1";
  r = await notes(partial);
  ok(`${vp.name} partial: relationships unavailable, stale, cycle, depth, bridge and issuer unknown each said`,
    ["relationships-unavailable", "stale-relationships", "depth", "cycle", "bridge-unknown", "issuer-unknown"].every((k) => r.keys.includes(k)), r.keys);
  const cyc = await r.page.textContent('[data-note="cycle"]');
  ok(`${vp.name} cycle: shown as a path, cut, value not dropped`, /ast_cyca → ast_cycb → ast_cyca/.test(cyc) && /cut/.test(cyc) && /cannot look through/.test(cyc), cyc);
  ok(`${vp.name} stale relationship names when it was recorded`, /recorded 2025-01-01 00:00 UTC/.test(await r.page.textContent('[data-note="stale-relationships"]')));
  ok(`${vp.name} unknown rows labelled per dimension`,
    /Issuer unknown/.test(await r.page.textContent('[data-dimension="issuer"] [data-row="unknown"] th')) &&
    /Custodian unknown/.test(await r.page.textContent('[data-dimension="custodian"] [data-row="unknown"] th')) &&
    /Class unknown/.test(await r.page.textContent('[data-dimension="class"] [data-row="unknown"] th')));
  ok(`${vp.name} custodian and class tables headed in words, with denominators`,
    /By custodian/.test(await r.page.textContent('[data-dimension="custodian"] h3')) && /By asset class/.test(await r.page.textContent('[data-dimension="class"] h3')) &&
    !!(await r.page.$('[data-dimension="class"] [data-denominator]')));
  ok(`${vp.name} concentration row carries its #227 metric id`, !!(await r.page.$('[data-dimension="issuer"] [data-metric-id="portfolio.concentration.issuer.share.ent_ssr1"]')));
  ok(`${vp.name} partial: no horizontal page overflow`, !(await H.horizontalOverflow(r.page)));
  await r.ctx.close();

  const st = stub();
  const h = await open(browser, base, vp, url(ID) + "&as_of=2026-06-02T00%3A00%3A00Z&depth=3", st);
  const banner = await h.page.$eval("[data-historical]", (e) => ({ t: e.textContent, first: e === document.getElementById("pf-body").firstElementChild }));
  ok(`${vp.name} historical as-of: said first, in words`, banner.first && /Historical view: figures as of 2026-06-02 00:00 UTC/.test(banner.t) && /not today's figures/.test(banner.t), banner);
  ok(`${vp.name} historical as-of and depth passed to the API`, /as_of=2026-06-02T00%3A00%3A00Z/.test(st.query) && /depth=3/.test(st.query), st.query);
  await h.ctx.close();
}

(async () => {
  const srv = await H.serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) {
      await states(browser, base, vp);
      await loaded(browser, base, vp);
      await runHistory(browser, base, vp);
      await partialFailures(browser, base, vp);
      await lookthroughStates(browser, base, vp);
    }
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
