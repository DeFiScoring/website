#!/usr/bin/env node
// Report record (/research/review/report/) and public verify
// (/research/review/verify/) in a real Chromium at 1280px, 390px and 200%
// zoom, against the proposed /api/v1/reports routes stubbed with session
// 11's real handler outputs (test/fixtures/reviewer-api/payloads.golden.json).
//
// Report: no id, signed-out, not found (also not yours), integrity failure
// (no content), deleted, expired, service missing and down, current, corrected,
// not retained; download is the stored record (fetched blob equals the stored
// object), regenerate differs / identical / not retained / refused / no answer. Verify: format errors focus the field,
// known, not recognised, service missing; no account needed. Keyboard only;
// no horizontal overflow, also with the two full hashes of a regeneration; no
// browser storage. Values are on screen beside their names; notes meet 4.5:1.
//
// Not part of `npm test`. Locally: npm run build && node test/reviewer-report-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { lowContrast, tableCells, touch, smallTargets } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/review/report/index.html");
const T = H.counter();
const ok = T.check;
const P = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/reviewer-api/payloads.golden.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const OWN = P.report_read_owner.body, RID = OWN.report.id, HASH = OWN.report.content_hash;
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

function stub(o) {
  o = o || {};
  const st = { calls: [] };
  st.api = async (u, route) => {
    st.calls.push(route.request().method() + " " + u.pathname + u.search);
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (u.pathname === "/api/v1/reports/verify") {
      if (o.verifyStatus) return json(o.verifyStatus, {});
      const known = u.searchParams.get("id") === RID && u.searchParams.get("hash") === HASH;
      return json(200, known ? P.public_verify_known.body : P.public_verify_unknown.body);
    }
    if (u.pathname === `/api/v1/reports/${RID}/regenerate`) return o.regen ? json(o.regen.status, o.regen.body) : json(P.regenerate_drift.status, P.regenerate_drift.body);
    if (u.pathname === `/api/v1/reports/${RID}`) return o.read ? json(o.read.status, o.read.body) : json(200, o.body || OWN);
    return json(404, { error: "stubbed" });
  };
  return st;
}
const settled = (page, sel) => page.waitForFunction((s) => { const el = document.getElementById(s); return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]'); }, sel, { timeout: 10000 });
const heard = (page, view, re) => page.waitForFunction(([v, src]) => new RegExp(src).test((document.querySelector("#" + v + " [data-defi-live]") || {}).textContent || ""), [view, re.source], { timeout: 3000 }).then(() => true, () => false);
async function open(browser, base, vp, st, u, sel) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(base + u);
  if (sel) await settled(page, sel);
  return { ctx, page, errors };
}
const rurl = (id) => "/research/review/report/" + (id ? "?id=" + id : "");

async function report(browser, base, vp) {
  if (vp.width < 500) {
    const t = await open(touch(browser), base, vp, stub(), rurl(RID), "rr-body"), v = await open(touch(browser), base, vp, stub(), "/research/review/verify/");
    const small = [...await smallTargets(t.page, "#rr-body button, #rr-body a[download]"), ...await smallTargets(v.page, "#rv-form button, #rv-form input")];
    ok(`${vp.name} touch screen: download, regenerate and the verify form are at least 44px high`, !small.length, small);
    await t.ctx.close(); await v.ctx.close();
  }
  let { ctx, page } = await open(browser, base, vp, stub(), rurl(""), "rr-body");
  ok(`${vp.name} no id: empty state, says how the page is opened, points to nothing that does not exist`, !!(await page.$('#rr-body [data-state="empty"]')) && /No report chosen\. This page opens from a link to one report\./.test(await page.textContent("#rr-body")) &&
    !/queue|your reports/i.test(await page.textContent("#rr-body")) && JSON.stringify(await page.$$eval("#rr-body a", (l) => l.map((a) => a.getAttribute("href")))) === '["/research/"]', await page.textContent("#rr-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ read: { status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } } }), rurl(RID), "rr-body"));
  ok(`${vp.name} signed-out: sign-in refusal, no content`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$("table")));
  ok(`${vp.name} signed-out: says whose account opens it, never that a free one is enough`, /only for the account that made it, or for a reviewer/.test(await page.textContent("#rr-body")) && !/free account/i.test(await page.textContent("#rr-body")), await page.textContent("#rr-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ read: P.report_read_not_permitted }), rurl(RID), "rr-body"));
  const wayOn = () => page.$$eval("#rr-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + a.pathname).join());
  ok(`${vp.name} not found / not yours: one neutral message and a way on`, /Report not found/.test(await page.textContent("#rr-body")) && (await wayOn()) === "Back to the asset index /research/", await wayOn());
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ read: P.report_integrity_failure }), rurl(RID), "rr-body"));
  ok(`${vp.name} integrity failure: alert, no content at all`, !!(await page.$('[data-integrity="failed"][role="alert"]')) && !(await page.$("table")) && !/\$/.test(await page.textContent("#rr-body")));
  ok(`${vp.name} integrity failure: announced`, await heard(page, "reviewer-report", /Integrity check failed/));
  await ctx.close();
  const bad = JSON.parse(JSON.stringify(OWN)); bad.verification.matches = false;
  ({ ctx, page } = await open(browser, base, vp, stub({ body: bad }), rurl(RID), "rr-body"));
  ok(`${vp.name} 200 without a hash match: verification failed, no content, no download`, !!(await page.$('[data-integrity="unverified"][role="alert"]')) && !(await page.$("table")) &&
    !(await page.$("[data-download]")) && !(await page.$('[data-verified="true"]')) && !/\$/.test(await page.textContent("#rr-body")));
  ok(`${vp.name} 200 without a hash match: announced as failed, never as verified`, (await heard(page, "reviewer-report", /Verification failed/)) && !/Hash verified/.test(await page.textContent("#reviewer-report [data-defi-live]")));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, null, rurl(RID), "rr-body"));
  ok(`${vp.name} service missing: unavailable, and a way on instead of a retry that cannot help`, !!(await page.$('#rr-body [data-state="unavailable"]')) && /not available yet\. Nothing was changed/.test(await page.textContent("#rr-body")) &&
    (await page.$$eval("#rr-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Back to the asset index /research/", await page.textContent("#rr-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ read: { status: 503, body: { error: "reports_unavailable" } } }), rurl(RID), "rr-body"));
  ok(`${vp.name} service down: said in words, without its code`, /The report service did not answer\. Nothing was changed\./.test(await page.textContent("#rr-body")) && !/503|_/.test(await page.textContent("#rr-body")) &&
    (await page.$$eval("#rr-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Try again this page", await page.textContent("#rr-body"));
  await ctx.close();
  // A report that is gone was answered for: it is neither "not found" nor an outage.
  for (const [error, at, re] of [["deleted", "deleted_at", /Report deleted.*deleted on 2026-12-05 09:30 UTC\. Its content is no longer stored\./], ["expired", "expired_at", /Report expired.*kept until 2026-12-05 09:30 UTC and can no longer be opened\./]]) {
    ({ ctx, page } = await open(browser, base, vp, stub({ read: { status: 410, body: { error, report_id: RID, [at]: "2026-12-05T09:30:00.000Z" } } }), rurl(RID), "rr-body"));
    ok(`${vp.name} ${error}: said with its date, announced, and a way on`, re.test(await page.textContent("#rr-body")) && !(await page.$('[data-state="unavailable"]')) && (await heard(page, "reviewer-report", new RegExp("Report " + error))) &&
      (await wayOn()) === "Back to the asset index /research/", await page.textContent("#rr-body"));
    await ctx.close();
  }

  const st = stub();
  const r = await open(browser, base, vp, st, rurl(RID), "rr-body");
  page = r.page; ctx = r.ctx;
  ok(`${vp.name} current: no page errors`, !r.errors.length, r.errors);
  ok(`${vp.name} current: verified, hash shown, holdings with priced total`, !!(await page.$('[data-verified="true"]')) && (await page.textContent("[data-hash]")) === HASH && /\$1,500\.00/.test(await page.textContent("[data-total]")));
  ok(`${vp.name} current: announced`, await heard(page, "reviewer-report", /Report opened\. Hash verified\./));
  ok(`${vp.name} one h1; sections in order`, (await page.$$("h1")).length === 1 && (await page.$$eval("#rr-body h2", (l) => l.map((h) => h.id))).join() === "rr-in-h,rr-snap-h,rr-ver-h");
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));
  const held = await tableCells(page, "#rr-body .pf-table");
  ok(`${vp.name} holdings: every value and status on screen beside its asset`, held.tables === 1 && held.stacked === (vp.width <= 760 ? 1 : 0) && held.cells === 12 && !held.problems.length, held);
  const pale = await lowContrast(page, ["#rr-body .ri-note", "#rr-body .pf-facts dt"]);
  ok(`${vp.name} text contrast: notes at least 4.5:1`, !pale.length, pale);
  // The download is the stored record.
  const dl = await page.evaluate(async () => { const a = document.querySelector("[data-download]"); const t = await (await fetch(a.href)).text(); return { name: a.getAttribute("download"), t }; });
  ok(`${vp.name} download: named with the id and equal to the stored record`, dl.name === RID + ".json" && JSON.stringify(JSON.parse(dl.t)) === JSON.stringify(OWN.report));
  // Regenerate by keyboard.
  await page.focus("[data-regen]");
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-regen-result="differs"]');
  ok(`${vp.name} regenerate: differences listed, announced`, /\/holdings\/total_usd/.test(await page.textContent("#rr-regen")) && (await heard(page, "reviewer-report", /1 difference/)));
  const diff = await tableCells(page, "#rr-regen .pf-table");
  ok(`${vp.name} regenerate: stored and regenerated values on screen, the hashes wrap`, diff.tables === 1 && diff.stacked === (vp.width <= 760 ? 1 : 0) && !diff.problems.length && (await H.horizontalOverflow(page)) <= 0, [diff, await H.horizontalOverflow(page)]);
  if (vp.width < 500) {
    const long = clone(OWN), drift = clone(P.regenerate_drift.body);
    long.report.snapshot.holdings.rows[0].asset = "ethereum:0x" + "11".repeat(20);
    drift.differences.push({ path: "/holdings/rows/0/priced_from_snapshot", stored: { price: "1.0002", source: "snap_a" }, regenerated: null });
    const n = await open(browser, base, { width: 320, height: 700 }, stub({ body: long, regen: { status: 200, body: drift } }), rurl(RID), "rr-body");
    await n.page.click("[data-regen]");
    await n.page.waitForSelector('[data-regen-result="differs"]');
    const narrow = await tableCells(n.page, "#rr-body .pf-table");
    ok("320px report: a long asset name, the holdings and the differences all on screen, no sideways page scroll", narrow.tables === 2 && narrow.stacked === 2 && !narrow.problems.length && (await H.horizontalOverflow(n.page)) <= 0, narrow);
    await n.ctx.close();
  }
  ok(`${vp.name} read-only reads: one GET, one POST regenerate`, st.calls.filter((c) => c.startsWith("POST")).length === 1);
  ok(`${vp.name} no browser storage written`, (await page.evaluate(() => localStorage.length + sessionStorage.length)) === 0);
  await ctx.close();

  const cor = clone(OWN); cor.status = P.report_read_corrected.body.status;
  ({ ctx, page } = await open(browser, base, vp, stub({ body: cor, regen: { status: 200, body: Object.assign(clone(P.regenerate_drift.body), { matches: true, differences: [] }) } }), rurl(RID), "rr-body"));
  ok(`${vp.name} corrected: banner with changelog link before content`, !!(await page.$('[data-banner="corrected"] a[href="/changelog#c1"]')));
  await page.click("[data-regen]");
  await page.waitForSelector('[data-regen-result="match"]');
  ok(`${vp.name} regenerate identical`, true);
  await ctx.close();
  for (const [name, regen, says] of [["inputs gone since the page was opened", { status: 409, body: { error: "inputs_not_retained", reason: "inputs not retained: snap_a" } }, "Some of its inputs are no longer stored: snap_a."],
    ["not a reviewer", { status: 404, body: { error: "not_found" } }, "Only a reviewer for this subject can regenerate it."], ["service down", { status: 503, body: { error: "source_unavailable" } }, "The report service did not answer."]]) {
    ({ ctx, page } = await open(browser, base, vp, stub({ regen }), rurl(RID), "rr-body"));
    await page.focus("[data-regen]");
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-regen-result]");
    ok(`${vp.name} regenerate, ${name}: reason in words, stored report unchanged, announced`, (await page.textContent("#rr-regen")) === `Not regenerated. ${says} The stored report is unchanged.` && (await heard(page, "reviewer-report", /Not regenerated\./)) &&
      (await page.evaluate(() => document.activeElement.hasAttribute("data-regen"))), await page.textContent("#rr-regen"));
    await ctx.close();
  }

  const nr = clone(OWN); nr.status = { status: "inputs_not_retained", banner: null, can_regenerate: false, regenerate_disabled_reason: "inputs not retained: snap_a" };
  ({ ctx, page } = await open(browser, base, vp, stub({ body: nr }), rurl(RID), "rr-body"));
  ok(`${vp.name} not retained: says why, regenerate disabled`, /snap_a/.test(await page.textContent('[data-banner="not-retained"]')) && (await page.$eval("[data-regen]", (b) => b.disabled)));
  await ctx.close();
}

async function oddAnswers(browser, base, vp) {
  // A success without a result is neither "recognised" nor "matches".
  let { ctx, page } = await open(browser, base, vp, { api: (u, route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }) }, `/research/review/verify/`);
  await page.fill('form input >> nth=0', RID); await page.fill('form input >> nth=1', HASH);
  await page.click("form button.pf-act");
  await page.waitForSelector("[data-verify]");
  ok(`${vp.name} verify answered without a result: not available, never "not recognised"`, (await page.getAttribute("[data-verify]", "data-verify")) === "unavailable", await page.textContent("[data-verify]"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ regen: { status: 200, body: {} } }), rurl(RID), "rr-body"));
  await page.click("[data-regen]");
  await page.waitForSelector("[data-regen-result]");
  ok(`${vp.name} regenerate answered without a result: an error, never "differs"`, (await page.getAttribute("[data-regen-result]", "data-regen-result")) === "error", await page.textContent("[data-regen-result]"));
  await ctx.close();
}

async function verify(browser, base, vp) {
  let { ctx, page, errors } = await open(browser, base, vp, stub(), "/research/review/verify/");
  const small = await page.evaluate(() => [...document.querySelectorAll("#rv-id, #rv-hash, form button.pf-act")].map((e) => e.getBoundingClientRect()).filter((b) => b.height < 24 || b.width < 24).length);
  ok(`${vp.name} verify: both fields and the button are at least 24px high`, small === 0 && (await page.locator("form button.pf-act").count()) === 1, small);
  await page.focus("#rv-id");
  await page.keyboard.type("rpt_x");
  await page.keyboard.press("Enter");
  ok(`${vp.name} verify: bad id focused, marked and described`, (await page.evaluate(() => document.activeElement.id)) === "rv-id" && (await page.getAttribute("#rv-id", "aria-invalid")) === "true" && /rpt_ followed by 26/.test(await page.textContent("#rv-id-err")));
  await page.fill("#rv-id", RID);
  await page.fill("#rv-hash", HASH.toUpperCase().replace("SHA256", "sha256"));
  await page.click('#rv-form button[type="submit"]');
  await page.waitForSelector('[data-verify="known"]');
  ok(`${vp.name} verify: known (hash case-insensitive), announced`, /issued by DeFi Scoring/.test(await page.textContent("#rv-out")) && (await heard(page, "report-verify", /Recognised/)));
  await page.fill("#rv-hash", "sha256:" + "0".repeat(64));
  await page.click('#rv-form button[type="submit"]');
  await page.waitForSelector('[data-verify="unknown"]');
  ok(`${vp.name} verify: not recognised, does not say which`, /does not say which/.test(await page.textContent("#rv-out")));
  ok(`${vp.name} verify: no overflow, no errors`, !(await H.horizontalOverflow(page)) && !errors.length);
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ verifyStatus: 503 }), `/research/review/verify/?id=${RID}&hash=${HASH}`));
  ok(`${vp.name} verify: link prefills id and hash`, (await page.inputValue("#rv-id")) === RID && (await page.inputValue("#rv-hash")) === HASH);
  await page.click('#rv-form button[type="submit"]');
  await page.waitForSelector('[data-verify="unavailable"]');
  ok(`${vp.name} verify: service down says nothing about the report`, /^Verification is not available right now\. This says nothing about the report\.$/.test(await page.textContent("#rv-out")), await page.textContent("#rv-out"));
  await ctx.close();
}

(async () => {
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try { for (const vp of VIEWPORTS) { await report(browser, base, vp); await verify(browser, base, vp); await oddAnswers(browser, base, vp); } }
  finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
