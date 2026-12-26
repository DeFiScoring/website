#!/usr/bin/env node
// Asset watchlists (#226) in a real Chromium at 1280px, 390px and 200% zoom,
// against a stubbed /api/v1/watchlists/assets that keeps state in memory
// (synthetic user, test/fixtures/asset-watchlists/build.cjs). Every state in
// the issue: signed-out, unavailable, loading→loaded, no lists, empty list,
// item withheld / unranked / stale / coverage lost / tombstoned, quota
// reached, create / rename / delete / remove, save failed with retry, legacy
// browser list and import preview (nothing imported before confirming), and
// the Watch disclosure on the asset page, index and compare.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/asset-watchlist-a11y.cjs
"use strict";

const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { build } = require("./fixtures/asset-watchlists/build.cjs");

const T = H.counter();
const ok = T.check;
const F = build(path.join(H.SITE, "assets/fixtures/research"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

// A stateful stub of the #226 contract. fail: { "DELETE": 500 } makes the
// next request with that method fail once.
function stub(initial, opts) {
  opts = opts || {};
  const st = { data: initial == null ? null : clone(initial), calls: [], fail: Object.assign({}, opts.fail) };
  st.api = async (u, route) => {
    // lost: the request is done and its answer never arrives.
    const m = route.request().method(), route0 = route;
    if ((opts.lost || []).includes(m)) { opts.lost = opts.lost.filter((x) => x !== m); route = { request: () => route0.request(), fulfill: () => route0.abort("connectionreset") }; }
    const req = route.request(), method = req.method();
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ method, path: u.pathname, body });
    const json = (status, b) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    if (!u.pathname.startsWith("/api/v1/watchlists/assets")) return json(404, { error: "stubbed" });
    if (opts.status) return json(opts.status, opts.body || { error: "sign_in_required", sign_in_url: "/account/" });
    if (st.hold && method === "DELETE") await st.hold;
    if (st.fail[method]) { const s = st.fail[method]; delete st.fail[method]; return json(s, { error: "server_error" }); }
    const rest = u.pathname.slice("/api/v1/watchlists/assets".length).split("/").filter(Boolean).map(decodeURIComponent);
    const d = st.data;
    if (method === "GET" && !rest.length) return json(200, d);
    if ((method === "POST" && !rest.length || method === "PATCH") && d.lists.some((x) => x.name === body.name && x.list_id !== rest[0])) return json(409, { ok: false, error: "duplicate", field: "name" });
    if (method === "POST" && !rest.length) { d.lists.push({ list_id: "awl_new_" + d.lists.length, name: body.name, created_at: "2026-12-10T00:00:00Z", items: [] }); return json(201, {}); }
    if (rest[0] === "import") {
      if (body.dry_run) return json(200, F.importPreview);
      const l = d.lists.find((x) => x.list_id === body.list_id);
      const it = clone(F.full.lists[0].items[0]); it.note = null; l.items.push(it); d.quota.used++;
      return json(200, Object.assign({}, F.importPreview, { dry_run: false }));
    }
    const list = d.lists.find((x) => x.list_id === rest[0]);
    if (!list) return json(404, { error: "not_found" });
    if (rest.length === 1 && method === "PATCH") { list.name = body.name; return json(200, {}); }
    if (rest.length === 1 && method === "DELETE") { d.lists = d.lists.filter((x) => x !== list); return json(204, {}); }
    if (rest[1] === "items") {
      const id = rest[2];
      if (method === "DELETE") { list.items = list.items.filter((x) => x.asset_id !== id); d.quota.used--; return json(204, {}); }
      if (method === "PUT") {
        if (list.items.some((x) => x.asset_id === id)) return json(200, { ok: true, created: false });
        if (st.retired) return json(409, { ok: false, error: "asset_retired", asset_id: id, successor_id: st.retired.successor });
        if (d.quota.used >= d.quota.limit) return json(402, { error: "limit_reached", quota_key: d.quota.key, used: d.quota.used, limit: d.quota.limit });
        list.items.push({ asset_id: id, name: id, symbol: "", rating: null, rank_status: "unranked", lifecycle: { status: "active" } }); d.quota.used++; return json(200, {});
      }
    }
    return json(400, { error: "bad_request" });
  };
  return st;
}

const settled = (page, id) => page.waitForFunction((b) => {
  const el = document.getElementById(b);
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, id, { timeout: 10000 });
const writes = (st) => st.calls.filter((c) => c.method !== "GET");

async function open(browser, base, vp, url, st, legacy) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  if (legacy) await ctx.addInitScript((l) => localStorage.setItem(l.key, JSON.stringify(l.items)), F.legacyLocal);
  await page.goto(base + url);
  await settled(page, url.startsWith("/research/watchlists") ? "aw-body" : url.startsWith("/research/asset") ? "ra-body" : url.startsWith("/research/compare") ? "rc-body" : "rs-results");
  return { ctx, page, errors };
}

async function pageStates(browser, base, vp) {
  // Signed-out: explains, sign-in link, nothing created, legacy list untouched.
  let st = stub(null, { status: 401 });
  let { ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", st, true);
  ok(`${vp.name} signed-out: sign-in refusal with link, public index offered`, (await page.getAttribute('#aw-body [data-access-reason="sign_in_required"] a', "href")) === "/account/?next=%2Fresearch%2Fwatchlists%2F" &&
    !!(await page.$('#aw-body a[href="/research/"]')));
  ok(`${vp.name} signed-out: legacy banner says to sign in to import; browser list unchanged; no write`, /Sign in to import/.test(await page.$eval('[data-banner="legacy"]', (b) => b.innerText)) &&
    (await page.evaluate((k) => localStorage.getItem(k), F.legacyLocal.key)) === JSON.stringify(F.legacyLocal.items) && !writes(st).length);
  ok(`${vp.name} signed-out: announced`, await H.heard(page, "asset-watchlists", /Sign in/));
  await ctx.close();

  // N38: signed in but refused (403): says so, no outage wording, nothing that changes a list.
  st = stub(null, { status: 403, body: { success: false, error: "forbidden" } });
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", st, true));
  await page.waitForSelector('#aw-body [data-access-reason]', { timeout: 10000 }).catch(() => {});
  ok(`${vp.name} denied: "Not permitted", not "did not answer", no list controls, no write`,
    (await page.getAttribute("#aw-body [data-access-reason]", "data-access-reason")) === "not_permitted" && !/did not answer|Try again/.test(await page.textContent("#aw-body")) &&
    (await page.$$("#aw-body form, #aw-body button, #aw-body input, #aw-body select")).length === 0 && !writes(st).length, await page.textContent("#aw-body"));
  await ctx.close();

  // Unavailable (endpoint absent): no local fallback.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", null));
  ok(`${vp.name} unavailable: says so, nothing stored in the browser`, !!(await page.$('#aw-body [data-state="unavailable"]')) && /Nothing is stored in this browser/.test(await page.$eval("#aw-body", (b) => b.innerText)) &&
    (await page.evaluate(() => localStorage.length)) === 0);
  const ways = () => page.$$eval("#aw-body a", (l) => l.map((a) => a.textContent + " " + a.getAttribute("href")).join());
  ok(`${vp.name} not served yet (404): says so, not that the source did not answer, and leads to the index`, /Asset watchlists are not available yet\./.test(await page.textContent("#aw-body")) &&
    !/did not answer|Try again/.test(await page.textContent("#aw-body")) && await ways() === "Open the asset index /research/", await page.textContent("#aw-body"));
  await ctx.close();
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", stub(null, { status: 503, body: { error: "server_error" } })));
  ok(`${vp.name} service down (503): did not answer, never "not available yet", no status number, and can be tried again`, /The watchlist service did not answer\./.test(await page.textContent("#aw-body")) &&
    !/not available yet|503/.test(await page.textContent("#aw-body")) && /^Try again \S+\/research\/watchlists\/$/.test(await ways()), await page.textContent("#aw-body"));
  await ctx.close();

  // Loaded: two lists, every state of item.
  st = stub(F.full);
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", st));
  const lists = await page.$$eval(".aw-list h2", (h) => h.map((x) => x.textContent));
  ok(`${vp.name} loaded: two lists with counts and the quota line`, lists.length === 2 && /Core holdings\s*4 assets/.test(lists[0]) && /7 of 50 assets watched/.test(await page.textContent("[data-quota]")), lists);
  const rows = await page.$$eval(".aw-table tbody tr", (trs) => trs.map((tr) => ({ id: tr.dataset.item, text: tr.innerText,
    since: [...tr.querySelectorAll("[data-since]")].map((s) => s.innerText), cite: !!tr.querySelector("[data-citation] a.defi-cite__link"), succ: tr.querySelector("[data-successor] a")?.getAttribute("href") || null, rule: !!tr.querySelector("[data-rule]") })));
  const row = (id) => rows.find((r) => r.id === id) || {};
  ok(`${vp.name} loaded: 7 rows; every rated or unscored item carries the rating citation`, rows.length === 7 && rows.filter((r) => r.id !== F.ids.KELOLD).every((r) => r.cite), rows.map((r) => [r.id.slice(0, 8), r.cite]));
  ok(`${vp.name} item rated: change since added and since last visit, dated, said once when both are the same rating`,
    row(F.ids.AUR).since.length === 1 && /^\d+ → \d+ \(.+\) since added and last visit 2026-11-24/.test(row(F.ids.AUR).since[0]) && /Note: Reference asset/.test(row(F.ids.AUR).text), row(F.ids.AUR).since);
  ok(`${vp.name} item withheld: Not scored, no number`, /Not scored/.test(row(F.ids.FLX).text) && !/\d+\s*\/100/.test(row(F.ids.FLX).text), row(F.ids.FLX).text);
  ok(`${vp.name} item stale: Cap stale`, /Cap stale/.test(row(F.ids.TWC).text));
  ok(`${vp.name} a dated summary of the changes since the last visit comes before the lists`, await page.evaluate(() => {
    const p = document.querySelector("[data-changes]"), l = document.querySelector(".aw-list");
    return !!p && /^Since your last visit \(2026-11-26 18:00 UTC\): /.test(p.textContent) && !!(p.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING);
  }));
  ok(`${vp.name} item unranked: says why`, /Unranked/.test(row(F.ids.MIN).text));
  ok(`${vp.name} item coverage lost: dated`, /Coverage lost since 2026-12-02/.test(row(F.ids.CVO).text));
  ok(`${vp.name} item tombstoned: kept, successor linked, no alert-rule entry`, row(F.ids.KELOLD).succ === "/research/asset/?id=" + F.full.lists[0].items[3].lifecycle.successor_id && !row(F.ids.KELOLD).rule);
  ok(`${vp.name} loaded: threshold-rule entry point on live items (#227)`, rows.filter((r) => r.id !== F.ids.KELOLD).every((r) => r.rule));
  ok(`${vp.name} loaded: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  ok(`${vp.name} loaded: no "Sort by" bar on a table that cannot be sorted`, (await H.emptySortBars(page)).length === 0, await H.emptySortBars(page));
  // One formatter per quantity (#535): the same asset's cap reads the same on
  // the watchlist, the public index and the comparison.
  if (vp.name === VIEWPORTS[0].name) {
    const money = (t) => ((t || "").match(/\$\d{1,3}(?:,\d{3})*(?:\.\d+)?/) || [null])[0];
    const onList = money(row(F.ids.AUR).text);
    const p2 = await ctx.newPage();
    await p2.goto(base + "/research/");
    await settled(p2, "rs-results");
    const onIndex = money(await p2.evaluate((id) => {
      const a = [...document.querySelectorAll("#rs-results a[href*='" + id + "']")].map((x) => x.closest("tr, li, article")).find(Boolean);
      const cell = a && a.querySelector('[data-label="Circulating cap"]');
      return cell ? cell.textContent : (a ? a.textContent : "");
    }, F.ids.AUR));
    const other = F.ids.FLX; // same list: a real-world asset would make the row "Published value" (#171)
    await p2.goto(base + "/research/compare/?ids=" + F.ids.AUR + "," + other);
    await settled(p2, "rc-body");
    const onCompare = money(await p2.evaluate(() => {
      const tr = [...document.querySelectorAll("#rc-body tr")].find((r) => /Circulating cap/.test((r.querySelector("th") || {}).textContent || ""));
      const td = tr && tr.querySelector("td");
      return td ? td.textContent : "";
    }));
    ok(`${vp.name} cap reads identically on watchlist, index and comparison`, !!onList && onList === onIndex && onList === onCompare, { onList, onIndex, onCompare });
    await p2.close();
  }

  // Create a list with the keyboard.
  await page.focus("#aw-new");
  await page.keyboard.type("Stablecoins");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".aw-list").length === 3);
  ok(`${vp.name} create: POST with the name, list shown, focus back on the name field, announced`, writes(st).some((c) => c.method === "POST" && c.body.name === "Stablecoins") &&
    (await page.evaluate(() => document.activeElement.id)) === "aw-new" && await H.heard(page, "asset-watchlists", /done/));
  ok(`${vp.name} empty list: says so and links to the index`, !!(await page.$('[data-list-id="awl_new_2"] [data-state="empty"] a[href="/research/"]')));

  // Rename.
  await page.click('[data-list-id="awl_demo_watch"] .aw-list__tools summary');
  await page.fill("#rn-awl_demo_watch", "Watching closely");
  await page.press("#rn-awl_demo_watch", "Enter");
  await page.waitForFunction(() => /Watching closely/.test((document.querySelector('[data-list-id="awl_demo_watch"] h2') || {}).textContent));
  ok(`${vp.name} rename: PATCH and the heading updates`, writes(st).some((c) => c.method === "PATCH" && c.body.name === "Watching closely"));

  // Remove with a failure first: inline error, Retry repeats the request.
  st.fail.DELETE = 500;
  await page.click(`tr[data-item="${F.ids.TWC}"] .aw-menu summary`);
  await page.click(`tr[data-item="${F.ids.TWC}"] [data-remove]`);
  await page.waitForSelector(`tr[data-item="${F.ids.TWC}"] [data-retry]`);
  ok(`${vp.name} save failed: inline alert, nothing changed, Retry focused`, /Nothing was changed/.test(await page.textContent(`tr[data-item="${F.ids.TWC}"] [data-row-msg]`)) &&
    (await page.evaluate(() => document.activeElement.hasAttribute("data-retry"))));
  await page.keyboard.press("Enter");
  await page.waitForFunction((id) => !document.querySelector('tr[data-item="' + id + '"]'), F.ids.TWC);
  ok(`${vp.name} retry: the same DELETE succeeds and the row is gone`, writes(st).filter((c) => c.method === "DELETE" && c.path.endsWith("/items/" + F.ids.TWC)).length === 2);

  // A name that is taken: said about the name, with the focus on it, for a new list and a rename.
  await page.waitForSelector(".aw-list h2"); // the lists load again after a saved change
  const taken = await page.evaluate(() => document.querySelector(".aw-list h2").firstChild.textContent.trim());
  for (const [what, field, msg, open] of [["create", "#aw-new", "[data-create-msg]"], ["rename", "#rn-awl_demo_watch", '[data-list-id="awl_demo_watch"] [data-list-msg]', '[data-list-id="awl_demo_watch"] .aw-list__tools summary']]) {
    if (open) await page.click(open);
    await page.fill(field, taken);
    await page.press(field, "Enter");
    await page.waitForSelector(msg + " [role=alert]");
    ok(`${vp.name} ${what}, name taken: says that a list has this name, focus on the name`, (await page.textContent(msg)) === `You already have a list called “${taken}”. Nothing was changed. Choose another name.` && (await page.evaluate((s) => document.activeElement === document.querySelector(s), field)), await page.textContent(msg));
  }

  // Delete a list: two presses, no dialog.
  await page.click('[data-list-id="awl_new_2"] .aw-list__tools summary');
  await page.focus('[data-delete-list="awl_new_2"]');
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  ok(`${vp.name} delete list: a held Enter key only asks`, /Press again/.test(await page.textContent('[data-delete-list="awl_new_2"]')) && !writes(st).some((c) => c.method === "DELETE" && c.path.endsWith("awl_new_2")));
  await page.reload();
  await page.click('[data-list-id="awl_new_2"] .aw-list__tools summary');
  await page.click('[data-delete-list="awl_new_2"]');
  ok(`${vp.name} delete list: first press asks, nothing deleted`, /Press again/.test(await page.textContent('[data-delete-list="awl_new_2"]')) && !writes(st).some((c) => c.method === "DELETE" && c.path.endsWith("awl_new_2")));
  // The other half of a double-click is no answer, and more presses while it is deleted send nothing.
  const del = page.locator('[data-delete-list="awl_new_2"]'), dels = () => writes(st).filter((c) => c.method === "DELETE" && c.path.endsWith("/awl_new_2")).length;
  await del.evaluate((b) => b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })));
  ok(`${vp.name} delete list: the second half of a double-click deletes nothing`, dels() === 0 && /Press again/.test(await del.textContent()));
  let done;
  st.hold = new Promise((r) => { done = r; });
  await del.click();
  await page.keyboard.press("Enter");
  ok(`${vp.name} delete list: says that it is working, and keeps the focus`, (await del.textContent()) === "Deleting…" && (await del.getAttribute("aria-disabled")) === "true" && (await del.evaluate((b) => b === document.activeElement)));
  st.hold = null; done();
  await page.waitForFunction(() => !document.querySelector('[data-list-id="awl_new_2"]'));
  ok(`${vp.name} delete list: second press deletes, once`, dels() === 1, dels());
  // Deleted on another screen in the meantime: gone is what was asked for.
  await page.waitForSelector(".aw-list h2");
  const other = await page.evaluate(() => document.querySelector("[data-list-id]").getAttribute("data-list-id"));
  await page.click(`[data-list-id="${other}"] .aw-list__tools summary`);
  st.data.lists = st.data.lists.filter((l) => l.list_id !== other);
  for (let i = 0; i < 2; i++) await page.click(`[data-delete-list="${other}"]`);
  await page.waitForFunction((id) => !document.querySelector(`[data-list-id="${id}"]`), other);
  ok(`${vp.name} delete list, gone already: done, and no failure is shown`, !(await page.$("#aw-body [role=alert]")));
  await ctx.close();

  // No lists at all.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", stub(F.noLists)));
  ok(`${vp.name} no lists: empty state and the create form`, !!(await page.$('#aw-body [data-state="empty"]')) && !!(await page.$("#aw-new")));
  await ctx.close();

  // Quota reached.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", stub(F.atLimit)));
  ok(`${vp.name} quota reached: limit refusal with used/limit`, /7 of 7 assets on asset watchlists/.test(await page.textContent('#aw-body [data-access-reason="quota_exhausted"]')));
  await ctx.close();

  // S06-054: an unknown allowance is not shown as zero left and blocks nothing;
  // a plan without the feature (limit 0) is a plan refusal, not "limit reached".
  const noQuota = clone(F.full); delete noQuota.quota;
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", stub(noQuota)));
  const uq = await page.textContent('#aw-body [data-quota-state="unknown"]').catch(() => "");
  ok(`${vp.name} quota unknown: says not confirmed, no number, no refusal, create enabled`, /not confirmed/.test(uq) && !/\d|none left|undefined/.test(uq) &&
    !(await page.$("#aw-body [data-access-reason]")) && !(await page.$eval("#aw-new", (i) => i.disabled)), uq);
  await ctx.close();
  const zeroLimit = clone(F.noLists); zeroLimit.quota = { key: "asset_watchlist.size", used: 0, limit: 0 };
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", stub(zeroLimit)));
  ok(`${vp.name} quota limit 0: plan refusal, not a used/limit count`, !!(await page.$('#aw-body [data-quota-state="not_included"]')) &&
    !!(await page.$('#aw-body [data-access-reason="tier_required"]')) && !(await page.$('#aw-body [data-access-reason="quota_exhausted"]')) && !/0 of 0/.test(await page.textContent("#aw-body")));
  await ctx.close();

  // Legacy list + import preview; nothing imported until confirmed.
  st = stub(F.full);
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", st, true));
  await page.click("[data-import-preview]");
  await page.waitForSelector("[data-import]");
  const imp = await page.$$eval("[data-import] li", (l) => l.map((x) => x.dataset.importable !== undefined ? "ok" : "unmatched"));
  ok(`${vp.name} import preview: 1 importable, 2 unmatched with reasons, heading focused`, imp.filter((x) => x === "ok").length === 1 && imp.filter((x) => x === "unmatched").length === 2 &&
    /More than one asset matches/.test(await page.textContent("[data-import]")) && (await page.evaluate(() => document.activeElement.id)) === "aw-imp-h");
  ok(`${vp.name} import preview: only a dry run was sent`, writes(st).length === 1 && writes(st)[0].body.dry_run === true && writes(st)[0].body.items.length === 3, writes(st));
  await page.selectOption("#aw-imp-list", "awl_demo_watch");
  await page.click("[data-import-confirm]");
  await page.waitForFunction(() => /4 assets/.test((document.querySelector('[data-list-id="awl_demo_watch"] h2') || {}).textContent));
  ok(`${vp.name} import confirmed: one real import into the chosen list; browser list left as it was`, writes(st).filter((c) => c.body && c.body.dry_run === false && c.body.list_id === "awl_demo_watch").length === 1 &&
    (await page.evaluate((k) => localStorage.getItem(k), F.legacyLocal.key)) !== null);
  await ctx.close();
}

// A change that was made although its answer never arrived is not called "nothing was changed".
async function lostAnswers(browser, base, vp) {
  let st = stub(F.full, { lost: ["DELETE"] });
  let { ctx, page } = await open(browser, base, vp, "/research/watchlists/", st);
  await page.click(`tr[data-item="${F.ids.TWC}"] .aw-menu summary`);
  await page.click(`tr[data-item="${F.ids.TWC}"] [data-remove]`);
  await page.waitForSelector('[data-banner="unsure"], [data-retry]');
  const banner = await page.textContent("#aw-banners");
  ok(`${vp.name} remove, answer lost: the page shows what is stored and says no answer arrived`, /No answer arrived/.test(banner) && !(await page.$(`tr[data-item="${F.ids.TWC}"]`)) && !/Nothing was changed/.test(await page.textContent("#asset-watchlists")), banner);
  await ctx.close();

  st = stub(F.full, { lost: ["DELETE"] });
  ({ ctx, page } = await open(browser, base, vp, "/research/asset/?id=" + F.ids.AUR, st));
  await page.click(`.defi-watch[data-watch="${F.ids.AUR}"] > summary`);
  await page.waitForSelector('input[data-watch-list="awl_demo_core"]');
  await page.click('input[data-watch-list="awl_demo_core"]');
  await page.waitForSelector("[data-watch-msg] [role=status], [data-watch-msg] [role=alert]");
  ok(`${vp.name} Watch, answer lost: the lists were read again and the tick shows what is stored`, !(await page.isChecked('input[data-watch-list="awl_demo_core"]')) && /removed from Core holdings/.test(await page.textContent("[data-watch-msg]")), await page.textContent("[data-watch-msg]"));
  await ctx.close();
}

// Importing says how many items it adds, and only those that are ticked.
async function importRoom(browser, base, vp) {
  const st = stub(F.atLimit);
  const { ctx, page } = await open(browser, base, vp, "/research/watchlists/", st, true);
  await page.click("[data-import-preview]");
  await page.waitForSelector("[data-import]");
  await page.selectOption("#aw-imp-list", "awl_demo_watch");
  ok(`${vp.name} import, plan full: the button is off and the page says how many to untick`, (await page.isDisabled("[data-import-confirm]")) && /room for 0 more: untick 1/.test(await page.textContent("[data-import-note]")), await page.textContent("[data-import]"));
  await page.selectOption("#aw-imp-list", "awl_demo_core");
  ok(`${vp.name} import: an item already on the chosen list is not counted`, /Import 0 items/.test(await page.textContent("[data-import-confirm]")) && /1 is on this list already/.test(await page.textContent("[data-import-note]")), await page.textContent("[data-import]"));
  await ctx.close();
}

// The page against the answer of the real route over a synthetic database.
async function realAnswer(browser, base, vp) {
  const { db, w, L, sid } = real;
  const { handleAccountRiskV1 } = await import("../worker/handlers/account-risk-v1.js");
  const api = (broken) => async (u, route) => {
    const env = { HEALTH_DB: broken ? { prepare: (q) => { if (/risk_snapshots|rank_snapshots/.test(q)) throw new Error("synthetic outage"); return db.prepare(q); }, batch: (x) => db.batch(x) } : db, SESSION_HMAC_KEY: "test-session-key" };
    const r = await handleAccountRiskV1(new Request("https://defiscoring.test" + u.pathname + u.search, { headers: { cookie: sid } }), env, { now: () => L.NOW });
    return r ? route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() }) : route.fulfill({ status: 404, body: "{}" });
  };
  const rowsOf = (page) => page.$$eval(".aw-table tbody tr", (t) => Object.fromEntries(t.map((r) => [r.dataset.item, { name: r.querySelector("th a").textContent, text: r.innerText, cite: !!r.querySelector("[data-citation]") }])));
  let { ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", { api: api(false) });
  let rows = await rowsOf(page);
  ok(`${vp.name} real answer: every row has a name, and the rated one its rating, rank and cap`, rows[w.rated].name === "PL0" && rows[w.rated].cite && /\/100/.test(rows[w.rated].text) && /#1/.test(rows[w.rated].text) && /\$10,500,000/.test(rows[w.rated].text), rows);
  ok(`${vp.name} real answer: an unrated one says so and keeps its rank`, /No rating published/.test(rows[w.unrated].text) && /#3/.test(rows[w.unrated].text) && !/not loaded/.test(rows[w.unrated].text), rows[w.unrated]);
  ok(`${vp.name} real answer: no "undefined", "null" or empty name, no sideways scroll, no error`, Object.values(rows).every((r) => r.name.trim() && !/undefined|null|NaN/.test(r.text)) && (await H.horizontalOverflow(page)) <= 0 && !errors.length, [rows, errors]);
  await ctx.close();
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/watchlists/", { api: api(true) }));
  rows = await rowsOf(page);
  ok(`${vp.name} real answer, ratings and ranks unreadable: the lists stay and say so, never "no rating"`, Object.values(rows).length === 2 && Object.values(rows).every((r) => /could not be loaded/.test(r.text) && /Rank not loaded/.test(r.text) && !/No rating published|Unranked|No cap/.test(r.text)), rows);
  await ctx.close();
}
let real;
async function realWorld() {
  const L = await import("./lib/research-live-world.mjs"), { signSessionToken } = await import("../worker/lib/auth.js");
  const w = await L.buildLiveWorld(), db = w.db, list = "awl_" + "0".repeat(26);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_a', '0x1111111111111111111111111111111111111111', 1, 1);
    INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_a', 'pro', 'active', 1, 1);
    INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_a', 'usr_a', '0x1111111111111111111111111111111111111111', ${Date.now()}, ${Date.now() + 864e5}, ${Date.now()});
    INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at) VALUES ('${list}', 'usr_a', 'Synthetic', 1, 1);
    INSERT INTO asset_watchlist_items (list_id, asset_id, added_at) VALUES ('${list}', '${w.rated}', 1), ('${list}', '${w.unrated}', 2);`);
  return { db, w, L, sid: "ds_session=" + signSessionToken("ses_a", "test-session-key") };
}

async function watchAction(browser, base, vp) {
  // A service that is not there yet, and one that does not answer now.
  for (const [status, said] of [[404, "yet"], [503, "right now"]]) {
    const { ctx, page } = await open(browser, base, vp, "/research/asset/?id=" + F.ids.AUR, stub(F.full, { status, body: { error: "stubbed" } }));
    await page.click(`.defi-watch[data-watch="${F.ids.AUR}"] > summary`);
    await page.waitForSelector("[data-watch-state]");
    ok(`${vp.name} Watch, ${status}: not available ${said}`, (await page.textContent("[data-watch-state]")) === `Asset watchlists are not available ${said}. Nothing was saved.`, await page.textContent("[data-watch-state]"));
    await ctx.close();
  }
  // Asset page: open Watch, see both lists, tick one, untick, and a failed write.
  const st = stub(F.full);
  let { ctx, page, errors } = await open(browser, base, vp, "/research/asset/?id=" + F.ids.AUR, st);
  const sum = `.defi-watch[data-watch="${F.ids.AUR}"] > summary`;
  ok(`${vp.name} Watch: closed by default and nothing fetched`, !(await page.$eval(`.defi-watch[data-watch="${F.ids.AUR}"]`, (d) => d.open)) && !st.calls.length);
  await page.focus(sum);
  await page.keyboard.press("Enter");
  await page.waitForSelector(`.defi-watch[data-watch="${F.ids.AUR}"] input[data-watch-list]`);
  const boxes = await page.$$eval(`.defi-watch[data-watch="${F.ids.AUR}"] input[data-watch-list]`, (l) => l.map((i) => [i.dataset.watchList, i.checked]));
  ok(`${vp.name} Watch: one checkbox per list, checked where the asset already is`, JSON.stringify(boxes) === JSON.stringify([["awl_demo_core", true], ["awl_demo_watch", false]]), boxes);
  for (const successor of [F.ids.CVO, null]) {
    st.retired = { successor };
    await page.focus('input[data-watch-list="awl_demo_watch"]');
    await page.keyboard.press("Space");
    await page.waitForSelector("[data-watch-msg] [role=alert]");
    ok(`${vp.name} Watch, a retired asset ${successor ? "with" : "without"} a successor: not added, the tick is taken back, focus stays`, /^.+ was not added to Under review: it is retired, so it cannot be added to a list\./.test(await page.textContent("[data-watch-msg]")) &&
      !(await page.$eval('input[data-watch-list="awl_demo_watch"]', (i) => i.checked)) && (await page.evaluate(() => document.activeElement.dataset.watchList)) === "awl_demo_watch" &&
      (await page.$$eval("[data-watch-msg] a", (l) => l.map((a) => a.getAttribute("href")).join())) === (successor ? "/research/asset/?id=" + successor : ""), await page.innerHTML("[data-watch-msg]"));
  }
  st.retired = null;
  await page.focus('input[data-watch-list="awl_demo_watch"]');
  await page.keyboard.press("Space");
  await page.waitForSelector("[data-watch-msg] [role=status]");
  ok(`${vp.name} Watch: Space adds with PUT, confirmed in words`, writes(st).some((c) => c.method === "PUT" && c.path.endsWith("/awl_demo_watch/items/" + F.ids.AUR)) &&
    /added to Under review/.test(await page.textContent("[data-watch-msg]")));
  st.fail.DELETE = 500;
  await page.keyboard.press("Space");
  await page.waitForSelector("[data-watch-msg] [role=alert]");
  ok(`${vp.name} Watch: failed removal puts the tick back, says so, keeps focus`, (await page.$eval('input[data-watch-list="awl_demo_watch"]', (i) => i.checked)) &&
    /was not removed/.test(await page.textContent("[data-watch-msg]")) && (await page.evaluate(() => document.activeElement.dataset.watchList)) === "awl_demo_watch");
  ok(`${vp.name} Watch: no horizontal scroll, no console errors`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, [await H.horizontalOverflow(page), errors]);
  await ctx.close();

  // Signed-out: sign-in message, no write.
  const so = stub(null, { status: 401 });
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/asset/?id=" + F.ids.AUR, so));
  await page.click(sum);
  await page.waitForSelector(`.defi-watch [data-access-reason="sign_in_required"]`);
  ok(`${vp.name} Watch signed-out: explains and links to sign-in, nothing written`, !writes(so).length && (await page.getAttribute('.defi-watch [data-access-reason] a', "href")) === "/account/?next=" + encodeURIComponent("/research/asset/?id=" + F.ids.AUR));
  await ctx.close();

  // Index rows and compare columns carry Watch.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/", stub(F.full)));
  ok(`${vp.name} index: every row has a Watch control`, await page.$$eval("#rs-table tbody tr", (trs) => trs.length > 0 && trs.every((tr) => !!tr.querySelector(".defi-watch summary"))));
  await ctx.close();
  ({ ctx, page, errors } = await open(browser, base, vp, `/research/compare/?ids=${F.ids.AUR},${F.ids.CVO}`, stub(F.full)));
  ok(`${vp.name} compare: every column has a Watch control`, (await page.$$('th[data-subject] .defi-watch')).length === 2);
  await ctx.close();
}

(async () => {
  for (const f of ["research/watchlists/index.html", "assets/js/asset-watchlist.js", "assets/js/asset-watchlist-page.js", "assets/js/watch-action.js"]) H.requireBuilt(f);
  real = await realWorld();
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await pageStates(browser, base, vp);
      await watchAction(browser, base, vp);
      await lostAnswers(browser, base, vp);
      await importRoom(browser, base, vp);
      await realAnswer(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
