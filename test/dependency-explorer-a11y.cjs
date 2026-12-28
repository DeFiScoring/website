#!/usr/bin/env node
// Dependency explorer (#518) in a real Chromium at 1280px and 390px, against a
// stubbed API answering with the library's own answers
// (test/fixtures/dependency-view/answers.golden.json, written by
// test/dependency-explorer.mjs from worker/lib/dependency-view.js).
//
// The two routes are PENDING in assets/js/api-client.js until S03 wires them,
// so with the real client the page says so, whatever the address asks, shows
// no form and sends no request (checked below). For
// every other state the test serves a copy of api-client.js with those two
// routes moved from PENDING to ROUTES: the production file is not changed.
//
// States: not served yet (real client), no subject, malformed subject (no API call), loading, computed,
// depth limit hit, partial (disputed edge), both directions, cycle shown and
// broken, none recorded, subject unknown (404), bad request (400), historical
// as-of, stale, unavailable (503 and route missing), shared and shared-none.
// Each: the fixed copy, a nested list and a table (the full record, with
// source and as-of on every row), no horizontal page overflow, the
// announcement, signed-out read (no credentials sent), no browser storage.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
//   npm run build && node test/dependency-explorer-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { touch, smallTargets } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/dependencies/index.html");
const T = H.counter();
const ok = T.check;
const A = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/dependency-view/answers.golden.json"), "utf8"));
const VIEWPORTS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }];
const COPY = "Dependencies recorded as of 2026-12-01. Absence of an edge means none is recorded, not that none exists.";

// subject id + query → answer key
const ROUTES = {
  "ast_c1|depth=3&as_of=2026-12-01": "computed",
  "ast_c1|depth=1&as_of=2026-12-01": "depth_limit",
  "ast_c1|depth=9": "bad_depth",
  "ast_a2|depth=1&as_of=2026-12-01": "partial",
  "ast_c2|direction=both&depth=2&as_of=2026-12-01": "both",
  "prt_y1|depth=4&as_of=2026-12-01": "cycle",
  "dep_feed1|direction=up&as_of=2026-12-01": "dependents",
  "ast_n0n3|direction=both&as_of=2026-12-01": "none",
  "ast_zz9|": "unknown",
  "ast_brdgd1|": "stale",
};
const sorted = (p) => [...new URLSearchParams(p)].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
const SORTED = Object.fromEntries(Object.entries(ROUTES).map(([k, v]) => { const [id, q] = k.split("|"); return [`${id}|${sorted(q)}`, v]; }));
function stub(o = {}) {
  const st = { calls: [] };
  st.api = async (u, route) => {
    const req = route.request();
    st.calls.push({ method: req.method(), path: u.pathname + u.search, cookie: (await req.allHeaders()).cookie || null });
    const send = (a) => route.fulfill({ status: a.http, contentType: "application/json", body: JSON.stringify(a.body) });
    if (o.delay) await new Promise((r) => setTimeout(r, o.delay));
    if (o.status) return route.fulfill({ status: o.status, contentType: "application/json", body: JSON.stringify(o.body || {}) });
    const m = u.pathname.match(/^\/api\/v1\/subjects\/[a-z]+\/([a-z0-9_]+)\/dependencies$/);
    const key = m && `${m[1]}|${sorted(u.searchParams)}`;
    if (m && SORTED[key]) return send(A[SORTED[key]]);
    if (u.pathname === "/api/v1/dependencies/shared") return send(u.searchParams.get("subjects") === "ast_a1,ast_a2" ? A.shared : A.shared_none);
    return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"stubbed"}' });
  };
  return st;
}
// The announcement is written one animation frame after the page stops being busy
// (announce() in assets/js/state.js), so wait for it too. If it never comes, this
// times out and the run fails.
const settled = (page) => page.waitForFunction(() => {
  const el = document.getElementById("dx-body");
  const live = document.querySelector("#dependency-explorer [data-defi-live]");
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]') && !!live && live.textContent.trim() !== "";
}, null, { timeout: 10000 });
// The page writes its announcement one frame after the answer is drawn (announce
// in state.js), so wait for it. Without one this is "" and the check fails.
const LIVE = "#dependency-explorer [data-defi-live]";
const live = async (page) => {
  await page.waitForFunction((q) => (document.querySelector(q) || {}).textContent, LIVE, { timeout: 2000 }).catch(() => {});
  return page.evaluate((q) => (document.querySelector(q) || {}).textContent || "", LIVE);
};

const CLIENT = fs.readFileSync(path.join(H.SITE, "assets/js/api-client.js"), "utf8");
const DEP_ROUTES = ["/api/v1/subjects/{type}/{id}/dependencies", "/api/v1/dependencies/shared"];
function servedClient() {
  let src = CLIENT;
  for (const r of DEP_ROUTES) {
    const line = src.match(new RegExp(`\\n\\s*"${r.replace(/[{}/]/g, (c) => "\\" + c)}": "[^"]*",`));
    if (!line) throw new Error("api-client.js no longer lists " + r + " as PENDING: update this test");
    src = src.replace(line[0], "").replace('var ROUTES = [', `var ROUTES = [\n    "${r}",`);
  }
  return src;
}
async function open(browser, base, vp, q, st, wait = true, realClient = false) {
  const r = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.api });
  if (!realClient) await r.ctx.route("**/assets/js/api-client.js*", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: servedClient() }));
  await r.ctx.addCookies([{ name: "defi_session", value: "fixture", url: base }]);
  await r.page.goto(base + "/research/dependencies/" + q);
  if (wait) await settled(r.page);
  return r;
}

async function common(page, vp, name, errors) {
  ok(`${vp.name} ${name}: no horizontal page overflow`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
  const store = await page.evaluate(() => ({ l: localStorage.length, s: sessionStorage.length }));
  ok(`${vp.name} ${name}: no browser storage, no page errors`, store.l === 0 && store.s === 0 && errors.length === 0, { store, errors });
}

async function run(browser, base, vp) {
  // the real client: routes PENDING → not available yet, no request
  let st, r;
  for (const q of ["?subject=ast_c1&depth=3", "", "?subject=Aurelia&as_of=yesterday", "?subjects=ast_a1,ast_a2"]) {
    const at = q || "no query";
    st = stub(); r = await open(browser, base, vp, q, st, true, true);
    ok(`${vp.name} not served yet (real api-client), ${at}: unavailable "not available yet", no request made`,
      !!(await r.page.$('#dx-body [data-state="unavailable"]')) && /not available yet/.test(await r.page.textContent("#dx-body")) && st.calls.length === 0 &&
      /not available yet/.test(await live(r.page)), st.calls);
    ok(`${vp.name} not served yet, ${at}: the form is in the page and not shown; the one way on is the asset index`,
      !!(await r.page.$("#dx-form")) && !(await r.page.isVisible("#dx-form")) && !(await r.page.isVisible("#dx-subject")) &&
      (await r.page.$$eval("#dx-body a", (l) => l.map((a) => a.textContent + " " + a.getAttribute("href")).join())) === "Back to the asset index /research/");
    ok(`${vp.name} not served yet, ${at}: says that nothing was looked up, not that nothing was found`,
      /so no dependencies were looked up\./.test(await r.page.textContent("#dx-body")) && !/did not answer|went wrong|not a zero|Missing:/.test(await r.page.textContent("#dx-body")));
    await common(r.page, vp, "not served yet, " + at, r.errors); await r.ctx.close();
  }

  if (vp.width < 500) {
    r = await open(touch(browser), base, vp, "", stub(), true, true);
    const small = await smallTargets(r.page, "#dx-body a");
    ok(`${vp.name} not served yet, touch screen: the way back is at least 44px high`, !small.length, small);
    await r.ctx.close();
  }

  // no subject
  st = stub(); r = await open(browser, base, vp, "", st);
  ok(`${vp.name} served: the form is shown`, await r.page.isVisible("#dx-form"));
  ok(`${vp.name} no subject: empty state, no sample graph, no API call`, !!(await r.page.$('#dx-body [data-state="empty"]')) && !(await r.page.$("#dx-body table")) && st.calls.length === 0);
  ok(`${vp.name} form: labelled controls`, await r.page.$$eval("#dx-form input, #dx-form select", (l) => l.every((x) => document.querySelector(`label[for="${x.id}"]`))));
  await common(r.page, vp, "no subject", r.errors); await r.ctx.close();

  // malformed
  st = stub(); r = await open(browser, base, vp, "?subject=not-an-id", st);
  ok(`${vp.name} malformed subject: request error, no API call`, !!(await r.page.$('#dx-body [data-state="error"]')) && st.calls.length === 0);
  await r.ctx.close();

  // loading
  st = stub({ delay: 1500 }); r = await open(browser, base, vp, "?subject=ast_c1&depth=3&as_of=2026-12-01", st, false);
  await r.page.waitForSelector('#dx-body [data-state="loading"]', { timeout: 5000 });
  ok(`${vp.name} loading: loading state while the answer is pending, aria-busy set`, await r.page.$eval("#dx-body", (e) => e.getAttribute("aria-busy") === "true"));
  await settled(r.page); await r.ctx.close();

  // computed
  st = stub(); r = await open(browser, base, vp, "?subject=ast_c1&depth=3&as_of=2026-12-01", st);
  const P = r.page;
  ok(`${vp.name} computed: fixed copy shown first, visible without interaction`,
    (await P.$eval('#dx-body [data-copy="recorded"]', (e) => { const b = e.getBoundingClientRect(); return e.textContent.trim() + "|" + (b.width > 0 && b.height > 0 && b.right <= innerWidth + 1); })) === COPY + "|true");
  ok(`${vp.name} computed: nested list and table both present`, !!(await P.$('[data-view="list"]')) && !!(await P.$('[data-view="table"] table')));
  const tableRows = await P.$$eval('[data-view="table"] table tbody tr', (l) => l.map((tr) => [...tr.cells].map((c) => c.textContent.trim())));
  ok(`${vp.name} computed: table lists the three hand-listed edges with source and as-of on each`,
    tableRows.length === 3 && tableRows.every((c) => /^src:fixture-\d+$/.test(c[8]) && /^2026-11-01$/.test(c[9])), tableRows);
  ok(`${vp.name} computed: list has the same edges as the table`,
    (await P.$$eval('[data-view="list"] li[data-edge]', (l) => l.map((x) => x.dataset.edge).sort().join())) ===
    (await P.$$eval('[data-view="table"] table tbody tr', (l) => l.map((x) => x.dataset.edge).sort().join())));
  ok(`${vp.name} computed: table scrolls inside a labelled region, a Tab stop exactly while it scrolls`, await P.$eval('[data-view="table"] [role="region"]', (x) => x.getAttribute("role") === "region" && (x.tabIndex === 0) === (x.scrollWidth > x.clientWidth || x.scrollHeight > x.clientHeight) && !!(x.getAttribute("aria-label") || (document.getElementById(x.getAttribute("aria-labelledby")) || {}).textContent || "").trim()));
  ok(`${vp.name} computed: one h1, sections headed`, (await P.$$("h1")).length === 1 && (await P.$$eval("#dx-body h2", (l) => l.map((h) => h.id).join())) === "dx-list-h,dx-table-h,dx-counts-h");
  ok(`${vp.name} computed: Counts section says it is not a rating`, /not a rating, a probability or a loss/.test(await P.textContent(".dx-counts")));
  ok(`${vp.name} computed: historical as-of noted`, !!(await P.$('[data-note="historical"]')));
  ok(`${vp.name} computed: announced`, /3 edges recorded\./.test(await live(P)), await live(P));
  ok(`${vp.name} signed-out read: no credentials sent, GET only`, st.calls.length === 1 && st.calls[0].cookie === null && st.calls[0].method === "GET", st.calls);
  ok(`${vp.name} computed: form reflects the query`, (await P.$eval("#dx-subject", (e) => e.value)) === "ast_c1" && (await P.$eval("#dx-depth", (e) => e.value)) === "3");
  const stacked = await P.evaluate(() => {
    const t = document.querySelector('[data-view="table"] table');
    const headVisible = getComputedStyle(t.tHead).display !== "none";
    const labels = [...t.tBodies[0].rows[0].cells].map((c) => getComputedStyle(c, "::before").content);
    return { headVisible, labels, narrow: innerWidth <= 760 };
  });
  ok(`${vp.name} computed: ${vp.width <= 760 ? "stacked rows label every cell, no empty sort bar" : "column headers shown"}`,
    stacked.narrow ? !stacked.headVisible && stacked.labels.every((x) => /^"[A-Za-z ]+"$/.test(x)) : stacked.headVisible, stacked);
  // A narrower table frame than the table needs: the region scrolls, and takes the focus.
  await P.addStyleTag({ content: '[data-view="table"] [role="region"] { width: 120px; overflow-x: auto; } [data-view="table"] table { min-width: 400px; }' });
  await P.waitForSelector('[data-view="table"] [role="region"][tabindex="0"]', { timeout: 5000 }).catch(() => {});
  await P.focus('[data-view="table"] [role="region"]');
  ok(`${vp.name} keyboard: the table region takes focus while it scrolls`, await P.evaluate(() => document.activeElement.matches('[data-view="table"] [role="region"]')));
  await common(P, vp, "computed", r.errors); await r.ctx.close();

  const states = [
    ["?subject=ast_c1&depth=1&as_of=2026-12-01", "depth limit", async (p) => /Raise the depth \(up to 4\)/.test(await p.textContent('[data-note="depth-limit"]'))],
    ["?subject=ast_a2&depth=1&as_of=2026-12-01", "partial", async (p) => !!(await p.$('[data-dx-state="partial"] [data-reason="disputed_edges"]')) && /^Disputed$/.test((await p.textContent('tr[data-state="disputed"] td[data-label="State"]')).trim()) && !!(await p.$('[data-view="list"] [data-flag="disputed"]')) && /partial/.test(await live(p))],
    ["?subject=ast_c2&direction=both&depth=2&as_of=2026-12-01", "both directions", async (p) => !!(await p.$('[data-view="list"][data-direction="down"]')) && !!(await p.$('[data-view="list"][data-direction="up"]'))],
    ["?subject=prt_y1&depth=4&as_of=2026-12-01", "cycle", async (p) => /prt_y1 → prt_y2 → prt_y1/.test(await p.textContent('[data-note="cycle"]')) && !!(await p.$('tr [data-flag="cycle"]'))],
    ["?subject=dep_feed1&direction=up&as_of=2026-12-01", "dependents", async (p) => (await p.textContent('[data-count="direct_dependents"]')).trim() === "2"],
    ["?subject=ast_n0n3&direction=both&as_of=2026-12-01", "none recorded", async (p) => !!(await p.$('[data-empty="none-recorded"]')) && !(await p.$("#dx-body table")) && /No dependencies recorded/.test(await live(p))],
    ["?subject=ast_zz9", "subject unknown", async (p) => /Subject not found/.test(await p.textContent("#dx-body")) && !(await p.$("#dx-body table"))],
    ["?subject=ast_c1&depth=9", "bad request", async (p) => !!(await p.$('#dx-body [data-state="error"]')) && /depth is not valid \(maximum 4\)/.test(await p.textContent("#dx-body"))],
    ["?subject=ast_brdgd1", "stale", async (p) => !!(await p.$('[data-note="stale"]'))],
    ["?subjects=ast_a1,ast_a2&as_of=2026-12-01", "shared", async (p) => (await p.$$eval("tr[data-shared]", (l) => l.map((x) => x.dataset.shared).join())) === "dep_feed1" && /1 shared dependency recorded/.test(await live(p))],
    ["?subjects=ast_brdgd1,ast_n0n3&as_of=2026-12-01", "shared none", async (p) => !!(await p.$('[data-empty="none-recorded"]'))],
  ];
  for (const [q, name, test] of states) {
    r = await open(browser, base, vp, q, stub());
    ok(`${vp.name} ${name}`, await test(r.page));
    if (!["subject unknown", "bad request"].includes(name)) ok(`${vp.name} ${name}: fixed copy present`, /^Dependencies recorded as of \d{4}-\d{2}-\d{2}\. Absence of an edge means none is recorded, not that none exists\.$/.test((await r.page.textContent('[data-copy="recorded"]')).trim()));
    await common(r.page, vp, name, r.errors); await r.ctx.close();
  }

  for (const [o, name] of [[{ status: 503, body: { state: "unavailable" } }, "unavailable (503)"], [{ status: 404, body: { error: "stubbed" } }, "route not wired yet (404)"]]) {
    r = await open(browser, base, vp, "?subject=ast_c1&depth=3&as_of=2026-12-01", stub(o));
    ok(`${vp.name} ${name}: unavailable state, nothing drawn as empty`, !!(await r.page.$('#dx-body [data-state="unavailable"]')) && !(await r.page.$('[data-empty]')) && /unavailable/.test(await live(r.page)));
    const said = await r.page.textContent("#dx-body");
    ok(`${vp.name} ${name}: says that the service did not answer, without its status number`, /The dependency service did not answer, so no dependencies can be shown\./.test(said) && !/\b(503|404)\b|unserved/.test(said), said);
    await r.ctx.close();
  }
}

(async () => {
  const srv = await H.serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try { for (const vp of VIEWPORTS) await run(browser, base, vp); }
  finally { await browser.close(); srv.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
