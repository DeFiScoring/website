#!/usr/bin/env node
// Model and coverage history, and the validation page (#252), in a real
// Chromium at 1280px and 390px, signed out. The API answers are the real
// routes' answers for a synthetic registry (test/model-history.mjs writes
// test/fixtures/model-history/page-answers.json and keeps it equal to them).
//
// Not part of `npm test` (needs the built site and a browser). Locally:
//   npm run build && node test/model-history-a11y.cjs
// SHOTS_DIR=<dir> also writes a screenshot of each page and width.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const A = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/model-history/page-answers.json"), "utf8"));
const SHOTS = process.env.SHOTS_DIR || null;
const VPS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }];
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** Serves the recorded answers; `down` names a route that fails. */
const api = (seen, down) => (u, route) => {
  seen.push(u.pathname + u.search);
  if (down && u.pathname.includes(down)) return json(route, 503, { data: { error: { code: "registry_unavailable", message: "cannot be read" } }, status: "error" });
  if (u.pathname === "/api/v1/models/history") return json(route, 200, u.searchParams.get("family") === "wallet-credit" ? A.wallet : A.model);
  if (u.pathname === "/api/v1/coverage/history") return json(route, 200, u.searchParams.get("before") ? A.coverage : A.coverage_new);
  if (u.pathname === "/api/v1/revisions") return json(route, 200, u.searchParams.get("cohort") === "nft" ? A.none : A.revisions);
  return json(route, 404, {});
};
const settled = (page) => page.waitForFunction(() => !document.querySelector('#model-history [aria-busy="true"]'));
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); } };

async function history(browser, base, vp) {
  const seen = [], t = (s) => `${vp.name} history: ${s}`;
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, deviceScaleFactor: SHOTS ? 2 : 1, api: api(seen) });
  await page.goto(base + "/methodology/history/?family=stablecoin-risk&cohort=fungible");
  await settled(page);
  ok(t("opens signed out, with no wallet prompt"), !(await page.isVisible("text=Connect a wallet").catch(() => false)));
  ok(t("the address chooses the model and cohort"), seen.includes("/api/v1/models/history?family=stablecoin-risk") && (await page.inputValue("#mh-family")) === "stablecoin-risk", seen);
  ok(t("one table row per served record"), JSON.stringify(await page.evaluate(() => ["mh-models", "mh-trial", "mh-coverage", "mh-revisions"].map((id) => document.querySelectorAll(`#${id} tbody tr`).length))) ===
    JSON.stringify([A.model.data.model_history.length, A.model.data.versions_without_period.length, A.coverage_new.data.coverage_history.length, A.revisions.data.revisions.length]));
  ok(t("the rolled-back version is shown as such"), /Rolled back/.test(await page.innerText("#mh-models")));
  ok(t("tables have a caption, row headers and a labelled scroll region, reachable by keyboard exactly while it scrolls"), await page.evaluate(() => [...document.querySelectorAll("#model-history table")].every((x) =>
    x.caption && x.querySelector('tbody th[scope="row"]') && [x.closest('[role="region"]')].every((r) => r && (r.tabIndex === 0) === (r.scrollWidth > r.clientWidth || r.scrollHeight > r.clientHeight)))));
  ok(t("the page does not scroll sideways"), (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
  ok(t("phone tables have no empty sort bar"), (await H.emptySortBars(page)).length === 0);
  await shot(page, `history-${vp.name}`);

  // Keyboard: Tab to "Older", press Enter, and stay at that table.
  await page.focus("#mh-cohort");
  let at = null;
  for (let i = 0; i < 40 && at !== "Older: coverage history"; i++) { await page.keyboard.press("Tab"); at = await page.evaluate(() => document.activeElement.getAttribute("aria-label")); }
  ok(t("Tab reaches the older-page button"), at === "Older: coverage history", at);
  await page.keyboard.press("Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#mh-coverage tbody tr").length === n, A.coverage.data.coverage_history.length);
  const next = new URLSearchParams(A.coverage_new.links.next.split("?")[1]).get("before");
  ok(t("Older asks for the page the route named"), seen.some((u) => u.startsWith("/api/v1/coverage/history") && u.includes(`before=${next}`)), seen);
  ok(t("focus stays with the table that changed"), await page.evaluate(() => document.activeElement.id === "mh-coverage-body"));
  ok(t("a failed date reads Unknown, not 0"), /Unknown/.test(await page.innerText("#mh-coverage")));
  ok(t("the change is announced"), await H.heard(page, "model-history", /Coverage history loaded/));
  await page.click('button[aria-label="Newest: coverage history"]');
  await page.waitForFunction((n) => document.querySelectorAll("#mh-coverage tbody tr").length === n, A.coverage_new.data.coverage_history.length);
  ok(t("Newest returns to the first page"), true);

  await page.selectOption("#mh-family", "wallet-credit");
  await page.selectOption("#mh-cohort", "nft");
  await Promise.all([page.waitForURL("**family=wallet-credit&cohort=nft"), page.click("#mh-form button")]);
  await settled(page);
  ok(t("the wallet score shows its four documented versions, undated"), (await page.locator("#mh-documented tbody tr").count()) === 4 && /Not recorded/.test(await page.innerText("#mh-documented")));
  ok(t("a cohort with no revisions says so"), /No published snapshot of this cohort has been revised/.test(await page.innerText("#mh-revision-body")));
  ok(t("no page errors"), errors.length === 0, errors);
  await ctx.close();

  const down = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: api([], "coverage") });
  await down.page.goto(base + "/methodology/history/");
  await settled(down.page);
  const text = await down.page.innerText("#mh-coverage-body");
  ok(t("an unreadable route is unavailable, not empty, and the others still load"), /could not be read/.test(text) && !/No rating snapshot/.test(text) && (await down.page.locator("#mh-documented").count()) === 1, text);
  ok(t("the failure is announced"), await H.heard(down.page, "model-history", /Coverage history unavailable/));
  await down.ctx.close();
}

async function validation(browser, base, vp) {
  const t = (s) => `${vp.name} validation: ${s}`;
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, deviceScaleFactor: SHOTS ? 2 : 1 });
  await page.goto(base + "/methodology/models/");
  await Promise.all([page.waitForURL("**/methodology/validation/"), page.click('#methodology-hub a[href="/methodology/validation/"]')]);
  const s = await page.$$eval("#validation-dashboard section[data-class]", (els) => els.map((e) => ({ h: !!e.querySelector("h2"), report: !!e.querySelector("table"), none: /No validation report yet/.test(e.innerText) })));
  ok(t("reached from the model list; every class has a report or says it has none"), s.length === 6 && s.every((x) => x.h && x.report !== x.none), s);
  ok(t("the page does not scroll sideways"), (await H.horizontalOverflow(page)) <= 0);
  ok(t("no page errors"), errors.length === 0, errors);
  await shot(page, `validation-${vp.name}`);
  await ctx.close();
}

(async () => {
  H.requireBuilt("methodology/history/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VPS) { await history(browser, base, vp); await validation(browser, base, vp); }
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
