#!/usr/bin/env node
// Saved views (#233) in a real Chromium at 1280px, 390px and 200% zoom,
// against a stubbed /api/v1/views (test/fixtures/saved-views/build.cjs).
//   - Views menu on the index and compare: signed-out (copy link still
//     works), save live and pinned, name conflict, quota reached, open a
//     view (same URL and same rows as the direct link), modified marker,
//     pinned banner with "see latest", migrated parameters with notice,
//     pinned snapshot not kept (no silent substitute), default on entry.
//   - /research/views/: list, modes, changes badge, set default, rename,
//     duplicate, delete in two presses, signed-out, empty, unavailable.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/saved-views-a11y.cjs
"use strict";

const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { build } = require("./fixtures/saved-views/build.cjs");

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
  const st = { data: clone(o.answer || F.answer), calls: [], fail: Object.assign({}, o.fail) };
  st.api = async (u, route) => {
    const req = route.request(), method = req.method(), body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ method, path: u.pathname + u.search, body });
    // lost: the request is done and its answer never arrives; "all" loses every later one too.
    const gone = o.lost === method || o.lost === "all " + method || st.dead;
    if (gone) { st.dead = /^all/.test(o.lost); o.lost = null; }
    const json = (s, b) => gone ? route.abort("connectionreset") : route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (!u.pathname.startsWith("/api/v1/views")) return json(404, { error: "stubbed" });
    if (o.status) return json(o.status, o.body || { error: "sign_in_required", sign_in_url: "/account/" });
    const key = method + " " + u.pathname;
    if (st.hold && method === "DELETE") await st.hold;
    if (st.fail[key]) { const f = st.fail[key]; delete st.fail[key]; return json(f.status, f.body || { error: "server_error" }); }
    const d = st.data, rest = u.pathname.split("/").slice(4);
    if (method === "GET" && !rest.length) { const k = u.searchParams.get("kind"); return json(200, Object.assign({}, d, { views: k ? d.views.filter((v) => v.kind === k) : d.views })); }
    if (method === "GET" && rest[1] === "changes") return json(200, F.changes);
    if (method === "POST" && !rest.length) {
      if (d.views.some((v) => v.kind === body.kind && v.name === body.name)) return json(409, { error: "name_taken" });
      const id = "vw_new" + d.views.length;
      d.views.push({ id, kind: body.kind, name: body.name, params: body.params, params_schema_version: body.params_schema_version, pin_mode: body.pin_mode, pinned_as_of: body.as_of, retained: true, is_default: false });
      d.quota.used++;
      return json(201, { id });
    }
    const v = d.views.find((x) => x.id === rest[0]);
    if (!v) return json(404, { error: "not_found" });
    if (method === "PATCH") { if (body.is_default) d.views.forEach((x) => { if (x.kind === v.kind) x.is_default = false; }); Object.assign(v, body); return json(200, {}); }
    if (method === "DELETE") { d.views = d.views.filter((x) => x !== v); d.quota.used--; return json(204, {}); }
    return json(400, {});
  };
  return st;
}
const settledIndex = (page) => page.waitForFunction(() => { const r = document.getElementById("rs-results"); return r && !r.hasAttribute("aria-busy") && r.querySelector("table, [data-state]"); }, null, { timeout: 10000 });
const settledList = (page) => page.waitForFunction(() => { const b = document.getElementById("sv-body"); return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]'); }, null, { timeout: 10000 });
// DefiStatus.announce clears the view's live region and writes the message on
// the next animation frame (so a repeated message is spoken again), so the text
// is waited for, not read in the same frame as the action. False if it never
// arrives.
const announced = (page, v, re) => page.waitForFunction(([x, src]) => new RegExp(src).test((document.querySelector("#" + x + " [data-defi-live]") || {}).textContent || ""), [v, re.source], { timeout: 5000 }).then(() => true, () => false);
const rowIds = (page) => page.$$eval("#rs-table tbody tr", (t) => t.map((r) => r.dataset.asset));
const writes = (st) => st.calls.filter((c) => c.method !== "GET");

async function open(browser, base, vp, url, st) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(base + url);
  return { ctx, page, errors };
}
async function openMenu(page) {
  await page.focus(".vw-menu > summary");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => { const b = document.querySelector(".vw-menu__body"); return b && !/Loading/.test(b.textContent) && b.textContent.trim(); });
}

// A change that was made although its answer never arrived is not called failed.
async function lostAnswers(browser, base, vp) {
  for (const lost of ["POST", "all POST"]) {
    const st = stub({ lost }), { ctx, page } = await open(browser, base, vp, "/research/?band=low", st);
    await settledIndex(page); await openMenu(page);
    await page.fill("[data-vw-save] input[name=name]", "Kept anyway");
    await page.click("[data-vw-save] button[type=submit]");
    await page.waitForFunction(() => { const e = document.querySelector(".vw-menu [role=alert]"); return /view=vw_/.test(location.search) || (e && e.textContent); }, null, { timeout: 8000 }).catch(() => {});
    const said = await page.$$eval(".vw-menu [role=alert]", (l) => l.map((e) => e.textContent).join(" "));
    ok(`${vp.name} save, answer lost${lost === "POST" ? "" : " and the list too"}: ${lost === "POST" ? "found in the list, so it counts as saved" : "says it cannot tell"}`,
      lost === "POST" ? !said && st.data.views.some((v) => v.name === "Kept anyway") : /cannot tell whether the view was saved/.test(said), said);
    await ctx.close();
  }
  const { ctx, page } = await open(browser, base, vp, "/research/views/", stub({ lost: "PATCH" }));
  await settledList(page);
  await page.click('[data-view-id="vw_cmp"] summary');
  await page.fill("#sv-rn-vw_cmp", "Renamed anyway");
  await page.press("#sv-rn-vw_cmp", "Enter");
  await page.waitForSelector('[data-banner="unsure"], [role=alert]', { timeout: 8000 }).catch(() => {});
  ok(`${vp.name} rename, answer lost: the page shows what is stored and does not say nothing was changed`, /No answer arrived/.test(await page.textContent("#sv-body")) && /Renamed anyway/.test(await page.textContent('[data-view-id="vw_cmp"] th')) && !/Nothing was changed/.test(await page.textContent("#sv-body")));
  await ctx.close();
}

async function menu(browser, base, vp) {
  // Signed-out: sign-in to save, copy link still works.
  // A service that is not there yet, and one that does not answer now.
  for (const [status, said] of [[404, "yet"], [503, "right now"]]) {
    const { ctx, page } = await open(browser, base, vp, "/research/", stub({ status, body: { error: "stubbed" } }));
    await settledIndex(page);
    await openMenu(page);
    ok(`${vp.name} views menu, ${status}: not available ${said}`, (await page.textContent("[data-vw-state]")).startsWith(`Saved views are not available ${said}.`), await page.textContent("[data-vw-state]"));
    await ctx.close();
  }
  let st = stub({ status: 401 });
  let { ctx, page, errors } = await open(browser, base, vp, "/research/?band=low", st);
  await settledIndex(page);
  await openMenu(page);
  ok(`${vp.name} signed-out: sign in to save views, no save form`, /Sign in to save views/.test(await page.textContent(".vw-menu__body")) && !(await page.$("[data-vw-save]")));
  await page.click("[data-vw-copy]");
  await page.waitForFunction(() => /Link copied/.test(document.querySelector("[data-vw-copied]").textContent) || document.querySelector("[data-vw-url]"));
  const copied = await page.evaluate(() => (document.querySelector("[data-vw-url]") || {}).value || "clipboard");
  ok(`${vp.name} signed-out: copy link works (clipboard or selected address)`, copied === "clipboard" || /\/research\/\?band=low$/.test(copied), copied);
  ok(`${vp.name} signed-out: nothing written`, !writes(st).length);
  // N37: the sign-in link returns to this exact filtered page.
  ok(`${vp.name} signed-out: sign-in link returns to this filtered page`, (await page.getAttribute(".vw-menu__body [data-access-reason] a", "href")) === "/account/?next=" + encodeURIComponent("/research/?band=low"),
    await page.getAttribute(".vw-menu__body [data-access-reason] a", "href"));
  await ctx.close();

  // Save live and pinned; name conflict.
  st = stub();
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/?sort=name&band=low&page=1", st));
  await settledIndex(page);
  await openMenu(page);
  const listed = await page.$$eval("[data-vw-open]", (b) => b.map((x) => x.textContent));
  ok(`${vp.name} menu: lists the index views only, with modes`, listed.length === 4 && /Pinned to 2026-11-24/.test(await page.textContent(".vw-list")) && /no longer kept/.test(await page.textContent(".vw-list")), listed);
  await page.fill('input[name="name"]', "Low risk A–Z");
  await page.press('input[name="name"]', "Enter");
  await page.waitForSelector('[data-vw-open="vw_new5"]');
  const saved = writes(st).find((c) => c.method === "POST");
  ok(`${vp.name} save live: canonical params only (no page, no as_of), schema version, focus on the new view`, JSON.stringify(saved.body.params) === JSON.stringify({ band: "low", sort: "name" }) &&
    saved.body.pin_mode === "live" && saved.body.as_of === null && saved.body.params_schema_version === 2 && (await page.evaluate(() => document.activeElement.dataset.vwOpen)) === "vw_new5", saved.body);
  ok(`${vp.name} save: announced`, await announced(page, "research-index", /saved/));
  await page.fill('input[name="name"]', "Low risk pinned");
  await page.check('input[name="pin"][value="pinned"]');
  await page.click("[data-vw-save] button[type=submit]");
  await page.waitForSelector('[data-vw-open="vw_new6"]');
  ok(`${vp.name} save pinned: as_of is the snapshot on screen`, writes(st).filter((c) => c.method === "POST")[1].body.as_of === "2026-12-01");
  const prevView = JSON.stringify(st.data.views.find((v) => v.kind === "index" && v.name === "Low risk by name"));
  const count = st.data.views.length, urlBefore = page.url(), listBefore = await page.$$eval("[data-vw-open]", (b) => b.map((x) => x.textContent));
  await page.fill('input[name="name"]', "Low risk by name");
  await page.click("[data-vw-save] button[type=submit]");
  await page.waitForSelector("[data-vw-msg] [role=alert]");
  ok(`${vp.name} name conflict: said, focus back on the name`, /already have a view called/.test(await page.textContent("[data-vw-msg]")) && (await page.evaluate(() => document.activeElement.name)) === "name");
  // N26: a duplicate name never overwrites or adds: the earlier view, the list and the screen stay as they were.
  ok(`${vp.name} name conflict: earlier view unchanged, nothing added or patched`, prevView && JSON.stringify(st.data.views.find((v) => v.kind === "index" && v.name === "Low risk by name")) === prevView &&
    st.data.views.length === count && !writes(st).some((c) => c.method === "PATCH"), { prevView, count, now: st.data.views.length });
  ok(`${vp.name} name conflict: list, filters and typed name kept`, JSON.stringify(await page.$$eval("[data-vw-open]", (b) => b.map((x) => x.textContent))) === JSON.stringify(listBefore) &&
    page.url() === urlBefore && (await page.inputValue('input[name="name"]')) === "Low risk by name");
  await ctx.close();

  // Opening a live view gives the same URL and rows as the direct link.
  ({ ctx, page } = await open(browser, base, vp, "/research/?band=low&sort=name", stub()));
  await settledIndex(page);
  const direct = await rowIds(page);
  await ctx.close();
  st = stub();
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/?q=a", st));
  await settledIndex(page);
  await openMenu(page);
  await Promise.all([page.waitForNavigation(), page.click('[data-vw-open="vw_low"]')]);
  await settledIndex(page);
  ok(`${vp.name} open live view: URL is the canonical link plus the view marker; same rows as the direct link`, new URL(page.url()).search === "?band=low&sort=name&view=vw_low" && JSON.stringify(await rowIds(page)) === JSON.stringify(direct), page.url());
  await page.waitForSelector("[data-vw-name]");
  ok(`${vp.name} applied: name in the menu, announced`, (await page.textContent("[data-vw-name]")) === "Low risk by name" && await page.waitForFunction(() => /View Low risk by name applied\. \S/.test(document.querySelector("#research-index [data-defi-live]").textContent)).then(() => true, () => false));
  const opens = () => writes(st).filter((c) => c.method === "PATCH");
  ok(`${vp.name} open live view: the server is told once, for this view only`, opens().length === 1 && opens()[0].path === "/api/v1/views/vw_low" && JSON.stringify(opens()[0].body) === '{"opened":true}', opens());
  if (await page.isVisible("#rs-fold")) await page.click("#rs-fold"); // the lists are folded on a narrow screen
  await page.selectOption("#rs-band", "moderate");
  await page.waitForSelector("[data-vw-modified]");
  ok(`${vp.name} modified: marker appears when filters differ; view marker kept in the URL`, /modified/.test(await page.textContent("[data-vw-modified]")) && new URL(page.url()).searchParams.get("view") === "vw_low");
  ok(`${vp.name} menu: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();

  // Pinned view: banner and see latest; rows equal the direct pinned link.
  ({ ctx, page } = await open(browser, base, vp, "/research/?as_of=2026-11-24&band=moderate", stub()));
  await settledIndex(page);
  const pinnedRows = await rowIds(page);
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, "/research/?as_of=2026-11-24&band=moderate&view=vw_pinned", stub()));
  await settledIndex(page);
  await page.waitForSelector('[data-banner="pinned"]');
  ok(`${vp.name} pinned: banner names the snapshot; same rows as the direct link`, /snapshot of 2026-11-24/.test(await page.textContent('[data-banner="pinned"]')) && JSON.stringify(await rowIds(page)) === JSON.stringify(pinnedRows));
  ok(`${vp.name} pinned: "see latest" drops only the date`, (await page.getAttribute("[data-vw-latest]", "href")) === "/research/?band=moderate&view=vw_pinned");
  await ctx.close();

  // Migrated view: notice before navigating; not-retained: explicit, no substitute.
  ({ ctx, page } = await open(browser, base, vp, "/research/", stub()));
  await settledIndex(page);
  await openMenu(page);
  await page.click('[data-vw-open="vw_old"]');
  await page.waitForSelector('[data-banner="migrated"]');
  const mig = await page.textContent('[data-banner="migrated"]');
  ok(`${vp.name} migrated: lists renamed filters and the dropped one; link goes to the migrated URL; focus on it`, /rating_band/.test(mig) && /severity_desc/.test(mig) && /“network” is no longer a filter/.test(mig) &&
    (await page.getAttribute("[data-vw-go]", "href")) === "/research/?band=elevated&sort=-severity&view=vw_old" && (await page.evaluate(() => document.activeElement.hasAttribute("data-vw-go"))));
  const before = page.url();
  await page.click('[data-vw-open="vw_gone"]');
  await page.waitForSelector('[data-banner="not-retained"]');
  ok(`${vp.name} not retained: says so, offers the nearest kept snapshot, stays on the page`, /no longer kept/.test(await page.textContent('[data-banner="not-retained"]')) &&
    (await page.getAttribute("[data-vw-nearest]", "href")) === "/research/?as_of=2026-11-24&band=high&view=vw_gone" && page.url() === before);
  ok(`${vp.name} not retained: focus moves to the nearest-snapshot link`, await page.evaluate(() => document.activeElement.hasAttribute("data-vw-nearest")));
  await ctx.close();
  // S06-22: no kept snapshot named → the same filters on the latest snapshot, focused.
  const noNear = clone(F.answer); noNear.views.find((v) => v.id === "vw_gone").nearest_retained_as_of = null;
  ({ ctx, page } = await open(browser, base, vp, "/research/", stub({ answer: noNear })));
  await settledIndex(page);
  await openMenu(page);
  await page.click('[data-vw-open="vw_gone"]');
  await page.waitForSelector('[data-banner="not-retained"]');
  const nnHref = await page.getAttribute('[data-banner="not-retained"] [data-vw-latest]', "href").catch(() => null);
  const nnFocus = await page.evaluate(() => document.activeElement.outerHTML.slice(0, 160));
  ok(`${vp.name} not retained, no nearest: offers the latest snapshot with the same filters, focused`, nnHref === "/research/?band=high&view=vw_gone" && /data-vw-latest/.test(nnFocus), [nnHref, nnFocus]);
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ answer: noNear })));
  await settledList(page);
  ok(`${vp.name} list, not retained, no nearest: latest-snapshot link instead of nothing`, (await page.getAttribute('[data-view-id="vw_gone"] [data-latest]', "href")) === "/research/?band=high&view=vw_gone");
  await ctx.close();

  // Default view on entry.
  const withDefault = clone(F.answer); withDefault.views.find((v) => v.id === "vw_low").is_default = true;
  ({ ctx, page } = await open(browser, base, vp, "/research/", stub({ answer: withDefault })));
  await page.waitForURL(/view=vw_low/);
  await settledIndex(page);
  await page.waitForSelector("[data-vw-name]");
  ok(`${vp.name} default view: applied on a bare entry and announced`, new URL(page.url()).search === "?band=low&sort=name&view=vw_low" && await page.waitForFunction(() => /Default view Low risk by name applied/.test(document.querySelector("#research-index [data-defi-live]").textContent)).then(() => true, () => false));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, "/research/?band=severe", stub({ answer: withDefault })));
  await settledIndex(page);
  ok(`${vp.name} default view: not applied when the URL already has filters`, new URL(page.url()).search === "?band=severe");
  await ctx.close();

  // Quota reached.
  const full = clone(F.answer); full.quota.limit = full.quota.used;
  ({ ctx, page } = await open(browser, base, vp, "/research/", stub({ answer: full })));
  await settledIndex(page);
  await openMenu(page);
  ok(`${vp.name} quota reached: limit refusal instead of the save form`, /5 of 5 saved views/.test(await page.textContent('.vw-menu__body [data-access-reason="quota_exhausted"]')) && !(await page.$("[data-vw-save]")));
  await ctx.close();

  // Compare: saving keeps the pick order.
  st = stub();
  const [a1, a2] = F.ids;
  ({ ctx, page } = await open(browser, base, vp, `/research/compare/?ids=${a2},${a1}`, st));
  await page.waitForSelector("#rc-table");
  await openMenu(page);
  await page.fill('input[name="name"]', "Pair");
  await page.press('input[name="name"]', "Enter");
  await page.waitForFunction(() => document.querySelectorAll("[data-vw-open]").length === 2);
  ok(`${vp.name} compare: saved with ids in pick order`, JSON.stringify(writes(st)[0].body.params.ids) === JSON.stringify([a2, a1]) && writes(st)[0].body.kind === "compare", writes(st)[0].body);
  await ctx.close();
}

async function listPage(browser, base, vp) {
  const st = stub();
  let { ctx, page, errors } = await open(browser, base, vp, "/research/views/", st);
  await settledList(page);
  const rows = await page.$$eval(".sv-table tbody tr", (t) => t.map((r) => ({ id: r.dataset.viewId, text: r.innerText, href: r.querySelector("th a")?.getAttribute("href") || null })));
  ok(`${vp.name} list: every view with screen and mode`, rows.length === 5 && /Pinned to 2026-11-24/.test(rows.find((r) => r.id === "vw_pinned").text) && /Comparison/.test(rows.find((r) => r.id === "vw_cmp").text), rows.map((r) => r.id));
  ok(`${vp.name} list: not-retained view has no open link, offers the nearest kept snapshot`, rows.find((r) => r.id === "vw_gone").href === null && !!(await page.$('[data-view-id="vw_gone"] [data-nearest]')));
  ok(`${vp.name} list: open links are canonical screen URLs`, rows.find((r) => r.id === "vw_low").href === "/research/?band=low&sort=name&view=vw_low" && rows.find((r) => r.id === "vw_old").href === "/research/?band=elevated&sort=-severity&view=vw_old");
  await page.waitForSelector('[data-view-id="vw_low"] [data-changed]');
  ok(`${vp.name} list: live views show the server's change count (${F.changedRows}); pinned say they do not change`,
    (await page.getAttribute('[data-view-id="vw_low"] [data-changed]', "data-changed")) === String(F.changedRows) && /does not change/.test(await page.textContent('[data-view-id="vw_pinned"] [data-changes]')));
  await page.click('[data-set-default="vw_low"]');
  await page.waitForSelector('[data-view-id="vw_low"] [data-default]');
  ok(`${vp.name} set default: PATCH is_default, shown, focus on it`, writes(st).some((c) => c.method === "PATCH" && c.body.is_default) && (await page.evaluate(() => document.activeElement.hasAttribute("data-default"))));
  await page.click('[data-view-id="vw_cmp"] summary');
  await page.fill("#sv-rn-vw_cmp", "Top three, renamed");
  await page.press("#sv-rn-vw_cmp", "Enter");
  await page.waitForFunction(() => /renamed/.test((document.querySelector('[data-view-id="vw_cmp"] th') || {}).textContent));
  ok(`${vp.name} rename: PATCH name`, writes(st).some((c) => c.method === "PATCH" && c.body.name === "Top three, renamed"));
  await page.click('[data-view-id="vw_pinned"] summary');
  await page.click('[data-duplicate="vw_pinned"]');
  await page.waitForFunction(() => document.querySelectorAll(".sv-table tbody tr").length === 6);
  const dup = writes(st).find((c) => c.method === "POST");
  ok(`${vp.name} duplicate: same kind, params and pin, new name`, dup.body.name === "Moderate, 24 Nov (copy)" && dup.body.pin_mode === "pinned" && dup.body.as_of === "2026-11-24");
  await page.click('[data-view-id="vw_old"] summary');
  await page.focus('[data-delete-view="vw_old"]');
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  ok(`${vp.name} delete: a held Enter key only asks`, /Press again/.test(await page.textContent('[data-delete-view="vw_old"]')) && !writes(st).some((c) => c.method === "DELETE"));
  await page.reload();
  await page.click('[data-view-id="vw_old"] summary');
  await page.click('[data-delete-view="vw_old"]');
  ok(`${vp.name} delete: first press asks`, /Press again/.test(await page.textContent('[data-delete-view="vw_old"]')) && !writes(st).some((c) => c.method === "DELETE"));
  const del = page.locator('[data-delete-view="vw_old"]'), dels = () => writes(st).filter((c) => c.method === "DELETE").length;
  await del.evaluate((b) => b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })));
  ok(`${vp.name} delete: the second half of a double-click deletes nothing`, dels() === 0 && /Press again/.test(await del.textContent()));
  st.fail["DELETE /api/v1/views/vw_old"] = { status: 429 };
  await del.click();
  await page.waitForSelector('[data-view-id="vw_old"] [data-row-msg] [data-access-reason="rate_limited"]');
  ok(`${vp.name} delete: refused, the button asks again before it deletes`, (await del.textContent()) === "Delete" && !(await del.getAttribute("aria-disabled")));
  let done;
  st.hold = new Promise((r) => { done = r; });
  await del.click();
  await del.click();
  await page.keyboard.press("Enter");
  ok(`${vp.name} delete: says that it is working, and keeps the focus`, (await del.textContent()) === "Deleting…" && (await del.getAttribute("aria-disabled")) === "true" && (await del.evaluate((b) => b === document.activeElement)));
  st.hold = null; done();
  await page.waitForFunction(() => !document.querySelector('[data-view-id="vw_old"]'));
  ok(`${vp.name} delete: second press deletes, once`, dels() === 2, dels());
  // Deleted on another screen in the meantime: gone is what was asked for.
  await page.click('[data-view-id="vw_cmp"] summary');
  st.fail["DELETE /api/v1/views/vw_cmp"] = { status: 404 };
  st.data.views = st.data.views.filter((v) => v.id !== "vw_cmp");
  const gone = page.locator('[data-delete-view="vw_cmp"]');
  await gone.click(); await gone.click();
  await page.waitForFunction(() => !document.querySelector('[data-view-id="vw_cmp"]'));
  ok(`${vp.name} delete, gone already: done, and no failure is shown`, !(await page.$("#sv-body [role=alert]")));
  ok(`${vp.name} list: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  ok(`${vp.name} list: no "Sort by" bar on a table that cannot be sorted`, (await H.emptySortBars(page)).length === 0, await H.emptySortBars(page));
  await ctx.close();

  // A portfolio is pinned to a stored run: the copy must name that run and send no date.
  const LKT = "lkt_" + "a".repeat(32), withBook = clone(F.answer);
  withBook.views.push({ ...withBook.views.find((v) => v.id === "vw_pinned"), id: "vw_book", kind: "portfolio", name: "Book", params: { id: "prt_demo_1" }, params_schema_version: 1, pinned_as_of: "2026-05-01", pinned_snapshot_id: LKT });
  const book = stub({ answer: withBook });
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", book));
  await page.waitForSelector('[data-view-id="vw_book"]');
  ok(`${vp.name} list: a pinned portfolio links to its stored run`, await page.getAttribute('[data-view-id="vw_book"] th a', "href") === `/research/portfolio/?id=prt_demo_1&run=${LKT}&view=vw_book`);
  await page.click('[data-view-id="vw_book"] summary');
  await page.click('[data-duplicate="vw_book"]');
  await page.waitForFunction(() => document.querySelectorAll(".sv-table tbody tr").length === 7);
  const copy = writes(book).find((c) => c.method === "POST").body;
  ok(`${vp.name} duplicate: a pinned portfolio keeps its run and sends no date`, copy.params.run === LKT && copy.params.id === "prt_demo_1" && copy.as_of === null && copy.pin_mode === "pinned", copy);
  await ctx.close();

  const brokenPin = clone(F.answer);
  const broken = brokenPin.views.find((v) => v.id === "vw_pinned");
  broken.pinned_as_of = "invalid";
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/views/", stub({ answer: brokenPin })));
  await settledList(page);
  const brokenRow = page.locator('[data-view-id="vw_pinned"]');
  ok(`${vp.name} invalid pin: the list renders other views without a live substitute`,
    /no valid snapshot date/.test(await brokenRow.innerText()) &&
    await brokenRow.locator("th a").count() === 0 &&
    await page.locator('[data-view-id="vw_low"] th a').count() === 1 && !errors.length);
  await ctx.close();

  // N38: signed in but refused (403): "Not permitted", no outage wording, no rename/delete/duplicate controls.
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ status: 403, body: { error: "forbidden" } })));
  await settledList(page);
  ok(`${vp.name} list denied: not permitted, no outage wording, no view controls`, (await page.getAttribute("#sv-body [data-access-reason]", "data-access-reason")) === "not_permitted" &&
    !/did not answer|not available right now|Try again/i.test(await page.textContent("#sv-body")) && (await page.$$("#sv-body button, #sv-body form, #sv-body input")).length === 0, await page.textContent("#sv-body"));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ status: 401 })));
  await settledList(page);
  ok(`${vp.name} list signed-out: sign in, and says public links already share filters`, /Sign in to save views/.test(await page.textContent("#sv-body")) && /shareable/.test(await page.textContent("#sv-body")));
  ok(`${vp.name} list signed-out: sign-in link returns to the views list`, (await page.getAttribute("#sv-body [data-access-reason] a", "href")) === "/account/?next=%2Fresearch%2Fviews%2F");
  await ctx.close();
  // N37: a server-given sign-in URL that already names a destination is kept as given.
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/?next=%2Fdashboard%2F" } })));
  await settledList(page);
  ok(`${vp.name} list signed-out: a sign-in URL with its own next is used as given`, (await page.getAttribute("#sv-body [data-access-reason] a", "href")) === "/account/?next=%2Fdashboard%2F");
  await ctx.close();
  const empty = clone(F.answer); empty.views = []; empty.quota.used = 0;
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ answer: empty })));
  await settledList(page);
  ok(`${vp.name} list empty: says how to save one`, !!(await page.$('#sv-body [data-state="empty"] a[href="/research/"]')));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", null));
  await settledList(page);
  ok(`${vp.name} list unavailable: says screen links still work`, !!(await page.$('#sv-body [data-state="unavailable"]')) && /Screen links still open/.test(await page.textContent("#sv-body")));
  const ways = () => page.$$eval("#sv-body a", (l) => l.map((a) => a.textContent + " " + a.getAttribute("href")).join());
  ok(`${vp.name} list not served yet (404): says so, not that the source did not answer, and leads to the index`, /Saved views are not available yet\./.test(await page.textContent("#sv-body")) &&
    !/did not answer|Try again/.test(await page.textContent("#sv-body")) && await ways() === "Open the asset index /research/", await page.textContent("#sv-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, "/research/views/", stub({ status: 503, body: { error: "server_error" } })));
  await settledList(page);
  ok(`${vp.name} list, service down (503): did not answer, never "not available yet", and can be tried again`, /The source did not answer/.test(await page.textContent("#sv-body")) &&
    !/not available yet|503/.test(await page.textContent("#sv-body")) && /^Try again \S+\/research\/views\/$/.test(await ways()), await page.textContent("#sv-body"));
  await ctx.close();
}

(async () => {
  for (const f of ["research/views/index.html", "assets/js/view-state.js", "assets/js/views-menu.js"]) H.requireBuilt(f);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await menu(browser, base, vp);
      await listPage(browser, base, vp);
      await lostAnswers(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
