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
// Contrast of the disclaimer, every position status and the grey notes; below
// 760px every table row is a card, so each name and value is on screen with
// its column name (also at 320px).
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
const { lowContrast, tableCells, touch, smallTargets, withPortfolios } = require("./lib/rendered-text.cjs");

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
    if (u.pathname === "/api/v1/alerts/rules") return o.rulesStatus ? json(o.rulesStatus, { error: "server_error" }) : json(200, o.rules || RULES);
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
  { // An answer without a list of rules is no answer: never "no alerts".
    const t = await open(browser, base, vp, url(ID), stub({ rules: { ok: true } }));
    ok(`${vp.name} alerts answered without a list: could not be loaded`, !!(await t.page.waitForSelector('#pf-rules [data-rules="unavailable"]', { timeout: 5000 }).catch(() => null)), await t.page.textContent("#pf-rules"));
    await t.ctx.close();
  }
  if (vp.width < 500) {
    const t = await open(touch(browser), base, vp, url(ID), stub()), small = await smallTargets(t.page, "#pf-import a, #pf-rules a");
    ok(`${vp.name} touch screen: the links to import and to alerts are at least 44px high`, !small.length, small);
    await t.ctx.close();
  }
  let ctx, page;
  // Without a portfolio: a way on that exists. The list of portfolios is there only with portfolios_page on.
  for (const [on, state, says, way] of [[false, "unavailable", "Portfolios are not available yet", ["Back to the asset index", "/research/"]], [true, "empty", "No portfolio chosen", ["Your portfolios", "/dashboard/portfolios/"]]]) {
    for (const [what, u] of [["no id", url("")], ["malformed id", url("not a valid id")]]) {
      const st = stub();
      ({ ctx, page } = await open(withPortfolios(browser, on), base, vp, u, st));
      const text = await page.textContent("#pf-body"), links = await page.$$eval("#pf-body a", (l) => l.map((a) => [a.textContent, a.getAttribute("href")]));
      ok(`${vp.name} ${what}, list of portfolios ${on ? "on" : "off"}: says "${says}", one link that leads on, no figure, no analysis asked for`, !!(await page.$(`#pf-body [data-state="${state}"]`)) && text.includes(says) &&
        text.includes("not available") === !on && JSON.stringify(links) === JSON.stringify([way]) && !/\$/.test(text) && !st.calls.some((c) => /\/portfolios\//.test(c.path)), { text, links, calls: st.calls });
      ok(`${vp.name} ${what}, list of portfolios ${on ? "on" : "off"}: announced`, await H.heard(page, "portfolio-analysis", new RegExp("^" + says + "\\.$")), await live(page));
      await ctx.close();
    }
  }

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
  ok(`${vp.name} plan refusal: announced`, await H.heard(page, "portfolio-analysis", /^Portfolio analysis is not available on your plan\.$/));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 404, body: { error: "not_found" } })));
  ok(`${vp.name} not found: says so`, /Portfolio not found/.test(await page.textContent("#pf-body")));
  await ctx.close();
  for (const [on, way] of [[false, "Back to the asset index /research/"], [true, "Your portfolios /dashboard/portfolios/"]]) {
    ({ ctx, page } = await open(withPortfolios(browser, on), base, vp, url(ID), stub({ status: 404, body: { error: "not_found" } })));
    const ways = await page.$$eval("#pf-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + a.pathname));
    ok(`${vp.name} not found, list of portfolios ${on ? "on" : "off"}: one way on that exists`, ways.join() === way, ways);
    await ctx.close();
  }

  const miss = { ok: false, error: "insufficient_inputs", http: 422, missing: [{ evidence: "depth", asset_id: "ast_stab1" }, { evidence: "value", position_id: "pos_addrfail", status: "unavailable" }] };
  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 422, body: miss })));
  const mt = await page.textContent("#pf-body");
  ok(`${vp.name} insufficient inputs: names each missing input`, /exit depth for ast_stab1/.test(mt) && /a value for position pos_addrfail/.test(mt) && (await page.$$("[data-missing] li")).length === 2, mt);
  ok(`${vp.name} insufficient inputs: no figure at all`, !/\$|\d+\.\d+%/.test(mt) && !(await page.$("table")));
  ok(`${vp.name} insufficient inputs: announced with the count`, await H.heard(page, "portfolio-analysis", /2 inputs missing/));
  ok(`${vp.name} insufficient inputs: the analysis is unavailable; nothing is said about a withheld rating`, (await page.textContent("#pf-body .defi-state__label")) === "Unavailable · Portfolio analysis" && /^There is not enough data for this analysis\./.test(await page.textContent("#pf-body .defi-state__sentence")) && !/rating/i.test(mt), mt);
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 403, body: { error: "forbidden" } })));
  ok(`${vp.name} not permitted: neither shown nor announced as a plan limit`, !!(await page.$('[data-access-reason="not_permitted"]')) && !/your plan/.test(await page.textContent("#pf-body")) && (await H.heard(page, "portfolio-analysis", /^Portfolio analysis is not available right now\.$/)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ status: 500, body: { error: "server_error" } })));
  ok(`${vp.name} service error: unavailable, nothing changed`, !!(await page.$('#pf-body [data-state="unavailable"]')) && /Nothing was changed/.test(await page.textContent("#pf-body")));
  ok(`${vp.name} service error: says that the service did not answer, never "not available yet", and prints no status number`, /The portfolio service did not answer\./.test(await page.textContent("#pf-body")) && !/not available yet|\b500\b/.test(await page.textContent("#pf-body")) &&
    (await page.$$eval("#pf-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Try again this page", await page.textContent("#pf-body"));
  await ctx.close();

  for (const [on, way] of [[false, "Back to the asset index /research/"], [true, "Your portfolios /dashboard/portfolios/"]]) {
    ({ ctx, page } = await open(withPortfolios(browser, on), base, vp, url(ID), null));
    ok(`${vp.name} no API yet, list of portfolios ${on ? "on" : "off"}: unavailable, and a way on instead of a retry that cannot help`, !!(await page.$('#pf-body [data-state="unavailable"]')) && /not available yet/.test(await page.textContent("#pf-body")) &&
      (await page.$$eval("#pf-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === way, await page.textContent("#pf-body"));
    await ctx.close();
  }

  const empty = clone(G); empty.inputs.position_count = 0; empty.lookthrough.legs = []; empty.totals.valued = "0";
  ({ ctx, page } = await open(browser, base, vp, url(ID), stub({ payload: empty })));
  ok(`${vp.name} empty portfolio: no rows, no sample figure`, !!(await page.$('#pf-body [data-state="empty"]')) && !(await page.$("table")) && !/\$/.test(await page.textContent("#pf-body")));
  await ctx.close();

  // An import is offered only for a portfolio the service has answered for.
  const into = "/research/portfolio/import/?id=" + ID;
  for (const [what, st, want] of [["signed out", stub({ status: 401, body: { error: "sign_in_required" } }), null], ["portfolio not found", stub({ status: 404, body: { error: "not_found" } }), null], ["no API yet", null, null],
    ["inputs missing", stub({ status: 422, body: miss }), into], ["no positions", stub({ payload: empty }), into], ["loaded", stub(), into]]) {
    ({ ctx, page } = await open(browser, base, vp, url(ID), st));
    const link = await page.$eval("#pf-import", (p) => (p.getClientRects().length ? p.querySelector("a").getAttribute("href") : null));
    ok(`${vp.name} ${what}: ${want ? "an import into this portfolio is offered" : "no import is offered"}`, link === want, link);
    await ctx.close();
  }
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

  const pale = await lowContrast(page, ["[data-disclaimer]", ".pf-st", ".pf-note", ".pf-src", ".pf-once", ".pf-basis", ".pf-facts dt"]);
  ok(`${vp.name} text contrast: disclaimer, statuses and notes at least 4.5:1`, !pale.length, pale);

  const cells = await tableCells(page, "#pf-body .pf-table");
  ok(`${vp.name} tables: every name and value on screen${vp.width <= 760 ? ", in cards that name each value's column" : " under a visible header row"}`,
    cells.tables === 7 && cells.cells > 60 && cells.stacked === (vp.width <= 760 ? 7 : 0) && !cells.problems.length, cells);
  if (vp.width === 390) {
    await page.setViewportSize({ width: 320, height: 700 });
    const small = await tableCells(page, "#pf-body .pf-table");
    ok("320px tables: every name and value on screen, no sideways page scroll", small.stacked === 7 && !small.problems.length && (await H.horizontalOverflow(page)) <= 0, [small, await H.horizontalOverflow(page)]);
    await page.setViewportSize({ width: vp.width, height: vp.height });
  }

  // Rule chips: only this portfolio's; coverage lost reads No data, not breached.
  await page.waitForSelector("[data-rule-id]", { timeout: 5000 });
  const chips = await page.$$eval("[data-rule-id]", (l) => l.map((li) => ({ id: li.dataset.ruleId, state: li.querySelector("[data-state]").dataset.state, text: li.querySelector("[data-state]").textContent.trim(), why: [...li.querySelectorAll("[data-why]")].map((w) => w.innerText).join() })));
  ok(`${vp.name} rules: only this portfolio's rules`, chips.map((c) => c.id).join() === "rule_pf_nodata,rule_pf_armed", chips);
  ok(`${vp.name} rules: coverage lost reads No data since…, not styled as breached`, /No data since 2026-06-01 12:00 UTC$/.test(chips[0].text) && chips[0].why === "The price feed is stale" && chips[0].state === "unavailable" && !/Breached/.test(chips[0].text), chips[0]);
  const levels = await page.$$eval("[data-rule-id] > span:first-child", (l) => l.map((s) => s.textContent));
  ok(`${vp.name} rules: each level has its unit; an armed rule says so without a 0 in front`, levels.join(" | ") === "Largest underlying share above 60% | Scenario value change below -100 USD" && chips[1].text === "Armed", { levels, chips });
  const all = await page.$eval("#pf-rules > p a:last-child", (a) => a.textContent + " " + a.getAttribute("href"));
  ok(`${vp.name} rules: the link to all alerts opens their list, not an alert page with nothing on it`, all === `All your threshold alerts /research/alerts/rule/?subject_type=portfolio&subject_id=${ID}#tr-list-h`, all);
  ok(`${vp.name} rules: create link carries the portfolio`, !!(await page.$(`#pf-rules a[href="/research/alerts/rule/?subject_type=portfolio&subject_id=${ID}"]`)));

  ok(`${vp.name} announcement: subtotal and left-out count`, await H.heard(page, "portfolio-analysis", /Portfolio analysis loaded\. Priced subtotal \$1,760\.25; 3 positions left out\./), await live(page));
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));
  ok(`${vp.name} wide tables scroll inside labelled regions, Tab stops exactly while they scroll`, await page.$$eval(".pf-scroll", (l) => l.length >= 7 && l.every((x) => x.getAttribute("role") === "region" && (x.tabIndex === 0) === (x.scrollWidth > x.clientWidth || x.scrollHeight > x.clientHeight) && x.getAttribute("aria-label"))));
  ok(`${vp.name} one h1; h2 for each section`, (await page.$$("h1")).length === 1 && (await page.$$eval("#pf-body h2", (l) => l.map((h) => h.id))).join() === "pf-sum-h,pf-unc-h,pf-pos-h,pf-conc-h,pf-scn-h");

  // Keyboard: Tab reaches a route disclosure; Enter opens it and lists the routes.
  // The table is no Tab stop of its own while it fits, so the start is set by hand.
  await page.$eval('[data-dimension="underlying"] .pf-scroll', (e) => { e.tabIndex = -1; e.focus(); });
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

  // Every status the vocabulary has, plus one it does not: all readable on the page's own background.
  const every = clone(G), words = ["observed", "observed_zero", "stale", "unpriced", "unknown_asset", "unavailable", "opaque", "maybe_priced"];
  every.lookthrough.legs = words.map((w, n) => ({ ...clone(G.lookthrough.legs[n % G.lookthrough.legs.length]), status: w }));
  const all = await open(browser, base, vp, url(ID), stub({ payload: every }));
  const tones = await all.page.$$eval("#pf-positions .pf-st", (l) => l.map((e) => e.dataset.status));
  const dim = await lowContrast(all.page, ["#pf-positions .pf-st"]);
  ok(`${vp.name} text contrast: every position status at least 4.5:1`, tones.join() === "observed,observed_zero,stale,insufficient,insufficient,unavailable,insufficient,error" && !dim.length, [tones, dim]);
  await all.ctx.close();

  const odd = clone(G); odd.lookthrough.legs[0].status = "maybe_priced";
  const st = stub({ payload: odd }), said = [];
  const { ctx: c2, page: p2 } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.api });
  p2.on("console", (m) => said.push(m.text()));
  await p2.goto(base + url(ID)); await settled(p2);
  const r = { ctx: c2, page: p2 };
  const cell = await r.page.$eval('[data-position="pos_5d95ea6f7304c8e7e15b58a4"] .pf-st', (e) => ({ t: e.textContent, tone: e.dataset.status, color: getComputedStyle(e).color }));
  ok(`${vp.name} unknown status: error state in words; only the console names the code`, cell.tone === "error" && cell.t === "Status not recognised" && !/maybe.priced/.test(await r.page.innerText("main")) && said.some((t) => /maybe_priced/.test(t)), [cell, said]);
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
