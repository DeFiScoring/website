#!/usr/bin/env node
// Reviewer incident pages (#232): the list /admin/review-incidents/ and one
// incident at /research/review/incident/, in a real Chromium at 1280px and
// 390px. Both talk to the real Worker over the node:sqlite D1 shim, with
// incidents raised by the real scan from synthetic published snapshots.
//
// Not part of `npm test` (needs a built site and a browser). Locally:
// npm run build && node test/review-incidents-a11y.cjs
"use strict";
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { focused, heard, key, lowContrast, smallTargets, unnamed } = require("./lib/staff-page-checks.cjs");
H.requireBuilt("admin/review-incidents/index.html");
H.requireBuilt("research/review/incident/index.html");
const c = H.counter(), ok = c.check, ORIGIN = "https://defiscoring.com", DAY = 86400_000;
const [A, B, C] = ["1", "2", "3"].map((x) => "ast_" + x.repeat(26));

async function world() {
  const [{ publishedCohort, T }, worker, { signSessionToken }, { scanReviewIncidents }, { D1IncidentStore }, { handleV1 }] = await Promise.all([import("./lib/published-cohort.mjs"), import("../worker/index.js"),
    import("../worker/lib/auth.js"), import("../worker/lib/review-incident-scan.js"), import("../worker/lib/review-incidents-d1.js"), import("../worker/handlers/v1/index.js")]);
  const w = await publishedCohort([A, B, C]), t = Date.now(), sql = (s) => w.db.db.exec(s);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.75" }, [B]: { price: null }, [C]: { share: "0.25" } });
  w.env = { HEALTH_DB: w.db, SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", REVIEW_INCIDENTS_ENABLED: "true" };
  await scanReviewIncidents(w.env, { now: Date.parse(T(2, 15)), evaluators: w.evaluators });
  ["ana", "ben", "member"].forEach((id, i) => {
    const wallet = "0x" + String(i + 1).repeat(40);
    sql(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('${id}', '${wallet}', 1, 1);
      INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_${id}', '${id}', '${wallet}', ${t}, ${t + DAY}, ${t})`);
    if (id !== "member") sql(`INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES ('ra_${id}', '${id}', 'analyst', 'active', 'owner', 1, 'fixture')`);
  });
  w.who = "ana"; w.sql = sql; w.posts = [];
  const store = new D1IncidentStore(w.db);
  w.ids = Object.fromEntries((await store.scanIncidents()).map((i) => [i.subject, i.id]));
  w.get = (s) => store.getIncident(w.ids[s]);
  // Reports re-run the model, so they get the fixture's evaluators, as the scan does.
  w.call = (who, method, p, version, body) => {
    const request = new Request(ORIGIN + p, { method, body: body && JSON.stringify(body), headers: { origin: ORIGIN, cookie: "ds_session=" + signSessionToken("ses_" + who, "k"), "content-type": "application/json", ...(version ? { "if-match": String(version) } : {}) } });
    return /\/reports$/.test(p) ? handleV1(request, w.env, { evaluators: w.evaluators }) : worker.default.fetch(request, w.env, { waitUntil() {} });
  };
  w.api = async (u, route) => {
    const q = route.request(), h = q.headers();
    if (!u.pathname.startsWith("/api/v1/review/")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    if (q.method() === "POST") w.posts.push({ path: u.pathname, body: JSON.parse(q.postData() || "null") });
    if (w.lose && q.method() === "POST") return route.abort();
    const r = await w.call(w.who, q.method(), u.pathname + u.search, h["if-match"], q.postData() ? JSON.parse(q.postData()) : undefined);
    return route.fulfill({ status: r.status, contentType: "application/json", body: await r.text() });
  };
  return w;
}

async function list(browser, base, vp) {
  const n = (s) => `${vp}px list: ${s}`;
  const open = async (w) => { const p = await H.newPage(browser, base, { width: vp, height: 844, api: w.api }); await p.page.goto(base + "/admin/review-incidents/"); await p.page.waitForSelector("#queue-title"); return p; };
  for (const [who, setup, gate, re] of [["member", "", "403", /nothing here for this account/], ["ana", "UPDATE sessions SET expires_at = 1", "401", /Sign in again/], ["ana", "DROP TABLE review_incident_events; DROP TABLE review_incidents", "503", /does not mean that it is empty/]]) {
    const x = await world(); x.who = who; if (setup) x.sql(setup);
    const { ctx, page } = await open(x), t = await page.textContent("main");
    ok(n(`${gate}: says so and shows no incident`), await page.getAttribute("[data-gate]", "data-gate") === gate && re.test(t) && !/ast_/.test(t) && !(await page.$("table, main form")), t);
    await ctx.close();
  }
  const w = await world();
  const { ctx, page, errors } = await open(w);
  const text = (s) => page.textContent(`tr[data-incident="${w.ids[s]}"]`);
  ok(n("every incident with severity and attribution in words"), (await page.$$("tr[data-incident]")).length === 3 && /Critical/.test(await text(A)) && /Data missing/.test(await text(B)) && /Not a rating change/.test(await text(B)), await text(B));
  ok(n("no sideways scroll, targets at least 44px, every control named"), await H.horizontalOverflow(page) <= 0 && !(await smallTargets(page)).filter((x) => !x.startsWith("pick-")).length && await unnamed(page) === 0, await smallTargets(page));
  ok(n("the area to tick is at least 44px"), await page.$$eval(".ds-queue__pick", (l) => l.every((b) => b.getBoundingClientRect().width >= 44 && b.getBoundingClientRect().height >= 44)));
  ok(n("contrast is at least 4.5:1"), !(await lowContrast(page)).length, await lowContrast(page));
  await page.selectOption('[name="severity"]', "critical");
  await page.waitForFunction(() => /^1 incident/.test(document.querySelector("caption")?.textContent));
  ok(n("a filter keeps the focus and announces the count"), await page.evaluate(() => document.activeElement.name === "severity") && await heard(page, /^1 incident\./));
  await page.selectOption('[name="attribution"]', "none");
  await page.waitForSelector("[data-empty]");
  ok(n("no match is not the same as nothing waiting"), /No incident matches/.test(await page.textContent("[data-empty]")));
  await page.selectOption('[name="attribution"]', ""); await page.waitForSelector("table");
  await page.selectOption('[name="severity"]', ""); await page.waitForFunction(() => /^3 incidents/.test(document.querySelector("caption")?.textContent));
  await key(page, "#ack");
  ok(n("nothing selected: says so, sends nothing"), await heard(page, /Select an incident first/) && !w.posts.length);
  await key(page, `#pick-${w.ids[A]}`, "Space"); await key(page, `#pick-${w.ids[B]}`, "Space");
  await w.call("ben", "POST", `/api/v1/review/incidents/${w.ids[B]}/actions`, 1, { type: "acknowledge" });
  await key(page, "#ack");
  await page.waitForSelector("#queue-error");
  const said = await page.textContent("#queue-error");
  ok(n("bulk acknowledge: one applied, the one someone else changed is named"), /1 acknowledged\. 1 not changed/.test(said) && said.includes(B) && /in the meantime/.test(said) && (await w.get(A)).status === "acknowledged" && await focused(page) === "queue-error", said);
  await key(page, `#pick-${w.ids[C]}`, "Space"); w.lose = true; await key(page, "#ack");
  await page.waitForFunction(() => /not known whether/.test(document.getElementById("queue-error")?.textContent || ""));
  ok(n("no answer: neither a success nor a failure"), true);
  w.lose = false;
  ok(n("an incident opens on its own page"), (await page.getAttribute(`#open-${w.ids[A]}`, "href")) === `/research/review/incident/?id=${w.ids[A]}`);
  ok(n("no page error, nothing stored in the browser"), !errors.length && await page.evaluate(() => localStorage.length + sessionStorage.length) === 0, errors);
  await ctx.close();
}

async function detail(browser, base, vp) {
  const n = (s) => `${vp}px incident: ${s}`, w = await world();
  const open = async (s) => { const p = await H.newPage(browser, base, { width: vp, height: 844, api: w.api }); await p.page.goto(`${base}/research/review/incident/?id=${w.ids[s]}`); await p.page.waitForFunction(() => !document.getElementById("ri-body").hasAttribute("aria-busy")); return p; };
  const status = (page, re) => page.waitForFunction((x) => new RegExp(x).test(document.querySelector("[data-incident-status]")?.textContent || ""), re.source, { timeout: 5000 }).then(() => true, () => false);
  let { ctx, page, errors } = await open(B);
  let t = await page.textContent("#ri-body");
  ok(n("missing data: why, and no claim about the rating"), !!(await page.$('[data-attribution="not-asserted"]')) && /data is missing \(a required dimension could not be assessed\)/.test(t) && !(await page.$("[data-part], [data-replay-btn]")) && !/rating changed,|, rating changed/.test(t), t);
  await ctx.close();
  ({ ctx, page, errors } = await open(A));
  t = await page.textContent("#ri-body");
  ok(n("rating change: parts, event and changed evidence"), !!(await page.$('[data-sum="ok"]')) && !!(await page.$('[data-event="rating_changed"]')) && /top10_share\/indexer_a/.test(await page.textContent('[data-evidence-kind="changed"]')), t);
  ok(n("no sideways scroll"), !(await H.horizontalOverflow(page)));
  await key(page, "[data-assign]");
  ok(n("assign to me: stored and shown"), await status(page, /Assigned to\s*ana/) && (await w.get(A)).assignee === "ana");
  await key(page, "[data-ack]");
  ok(n("acknowledge: stored and shown"), await status(page, /Acknowledged \(version 3\)/) && (await w.get(A)).status === "acknowledged");
  await page.check('[name="code"][value="market_movement"]'); await page.fill("#ri-reason", "supply moved to one holder");
  await key(page, '#ri-form button[type="submit"]');
  await page.waitForSelector("[data-disposition]");
  ok(n("disposition: stored with its reason, in the history, chain verified"), (await w.get(A)).dispositions[0].reason === "supply moved to one holder" && /supply moved to one holder/.test(await page.textContent(".ri-history")) && !!(await page.$('[data-chain="ok"]')));
  await page.fill("#ri-reason", "new filing");
  w.sql("DELETE FROM sessions");
  await key(page, '#ri-form button[type="submit"]');
  await page.waitForFunction(() => document.getElementById("ri-banners").textContent.trim());
  ok(n("session ended in the form: not saved, the entry is kept"), (await w.get(A)).status === "dispositioned" && await page.inputValue("#ri-reason") === "new filing");
  ok(n("no page error"), !errors.length, errors);
  await ctx.close();
  await corrected(browser, base, vp);
  await reported(browser, base, vp);
}

// A figure that was restated says so before the attribution, with the published reason as text.
async function corrected(browser, base, vp) {
  const n = (s) => `${vp}px correction: ${s}`, w = await world();
  const [{ T }, { scanReviewIncidents }] = await Promise.all([import("./lib/published-cohort.mjs"), import("../worker/lib/review-incident-scan.js")]);
  const cur = w.db.db.prepare("SELECT snapshot_id FROM risk_snapshot_pointer_events ORDER BY event_id DESC").get().snapshot_id;
  await w.publish(2, { [A]: { share: "0.10" } }, { coverage: {}, revision_of: cur, revision_reason: "indexer <b>restated</b> its count", published_at: T(2, 16) });
  await scanReviewIncidents(w.env, { now: Date.parse(T(2, 17)), evaluators: w.evaluators });
  const id = w.db.db.prepare("SELECT id FROM review_incidents WHERE subject_id = ? ORDER BY opened_at DESC").get(A).id;
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp, height: 844, api: w.api });
  await page.goto(`${base}/research/review/incident/?id=${id}`);
  await page.waitForSelector('[data-published-as="restated"]');
  const t = await page.textContent('[data-published-as="restated"]');
  ok(n("said in words, with the reason shown as text"), /^Correction\./.test(t) && t.includes("indexer <b>restated</b> its count") && /not a new observation/.test(t), t);
  ok(n("it stands before the attribution"), await page.evaluate(() => !!(document.querySelector("[data-published-as]").compareDocumentPosition(document.querySelector("[data-attribution]")) & Node.DOCUMENT_POSITION_FOLLOWING)));
  // A second correction within half an hour joins the incident: both reasons are shown, each with its time.
  const next = w.db.db.prepare("SELECT snapshot_id FROM risk_snapshot_pointer_events ORDER BY event_id DESC").get().snapshot_id;
  await w.publish(2, { [A]: { share: "0.45" } }, { coverage: {}, revision_of: next, revision_reason: "count restored", published_at: T(2, 16.25) });
  await scanReviewIncidents(w.env, { now: Date.parse(T(2, 17.25)), evaluators: w.evaluators });
  await page.reload();
  await page.waitForSelector('[data-published-as="restated"] li');
  const both = await page.locator('[data-published-as="restated"] li').allTextContents();
  ok(n("two corrections in one incident: both reasons, each with its time"), both.length === 2 && both.some((x) => x.includes("<b>restated</b>")) && both.some((x) => x.includes("count restored")) && both.every((x) => /2026/.test(x)), both);
  ok(n("no sideways scroll, no page error"), !(await H.horizontalOverflow(page)) && !errors.length, errors);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/incident-correction-${vp}.png`, fullPage: true });
  await ctx.close();
}

// A report made from the incident: when it cannot be made, made by keyboard, a lost answer, and a refusal.
async function reported(browser, base, vp) {
  const n = (s) => `${vp}px report: ${s}`, w = await world();
  const open = async (s) => { const p = await H.newPage(browser, base, { width: vp, height: 844, api: w.api }); await p.page.goto(`${base}/research/review/incident/?id=${w.ids[s]}`); await p.page.waitForSelector("[data-reports]"); return p; };
  let { ctx, page, errors } = await open(A);
  ok(n("switched off: says so and offers no button"), !!(await page.$('[data-cannot="reports_off"]')) && !(await page.$("[data-make-report]")));
  await ctx.close();
  w.env.REPORT_RECORDS_ENABLED = "true"; w.env.REPORT_RETENTION_DAYS = "30";
  ({ ctx, page, errors } = await open(A));
  ok(n("none made yet"), /No report has been made/.test(await page.textContent('[data-section="reports"]')));
  await page.fill("#ri-reason", "half written");
  w.lose = true; await key(page, "[data-make-report]");
  await page.waitForSelector("[data-report-failed]");
  ok(n("no answer: says it is not known, keeps the focus"), /cannot tell whether the report was made/.test(await page.textContent("[data-report-failed]")) && await page.evaluate(() => document.activeElement.hasAttribute("data-make-report")));
  w.lose = false; await key(page, "[data-make-report]");
  await page.waitForSelector('[data-report-status="verified"]');
  const keys = w.posts.filter((p) => /reports$/.test(p.path)).map((p) => p.body.request_key);
  ok(n("made and attached: focus on the list, announced, same key as the lost request"), await focused(page) === "ri-rep-h" && await page.waitForFunction(() => /Report made and attached/.test(document.querySelector('#reviewer-incident [aria-live="polite"]')?.textContent || ""), null, { timeout: 3000 }).then(() => true, () => false) && keys.length === 2 && keys[0] === keys[1] && (await w.get(A)).reports.length === 1, keys);
  ok(n("the entry in the form is kept, and the history has the report"), await page.inputValue("#ri-reason") === "half written" && /Report rpt_\w+ attached/.test(await page.textContent(".ri-history")));
  ok(n("four downloads, named, at least 44px"), (await page.$$eval(".ri-dl", (l) => l.map((a) => { const b = a.getBoundingClientRect(); return a.textContent + (b.width >= 44 && b.height >= 44) + /\/api\/v1\/reports\/rpt_\w+\/download\?format=/.test(a.getAttribute("href")); }).join())) === "HTMLtruetrue,PDFtruetrue,CSVtruetrue,JSONtruetrue");
  ok(n("contrast is at least 4.5:1, no sideways scroll"), !(await lowContrast(page)).length && !(await H.horizontalOverflow(page)), await lowContrast(page));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/incident-report-${vp}.png`, fullPage: true });
  await w.call("ben", "POST", `/api/v1/review/incidents/${w.ids[A]}/actions`, 2, { type: "acknowledge" });
  await key(page, "[data-make-report]");
  await page.waitForSelector("[data-report-failed]");
  ok(n("someone else changed the incident: no report, why, and a way to the latest version"), !!(await page.$("[data-report-reload]")) && /This incident has changed since you opened it/.test(await page.textContent("[data-report-failed]")) && (await w.get(A)).reports.length === 1);
  w.who = "ben"; await page.reload(); await page.waitForSelector('[data-report-status="verified"]');
  ok(n("another reviewer sees it, without a download"), /by ana/.test(await page.textContent("[data-report]")) && !(await page.$(".ri-dl")));
  ok(n("no page error"), !errors.length, errors);
  await ctx.close();
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try { H.runIdentity(browser); for (const vp of [1280, 390]) { await list(browser, base, vp); await detail(browser, base, vp); } }
  finally { await browser.close(); server.close(); }
  console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
