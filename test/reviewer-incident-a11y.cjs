#!/usr/bin/env node
// Reviewer incident view (#225) in a real Chromium at 1280px, 390px and 200%
// zoom, against a stateful stub of the proposed /api/v1/review routes built
// from session 11's real handler outputs (test/fixtures/reviewer-api/
// payloads.golden.json, PR #422). The stub applies #344's transition rules
// (If-Match version, code and reason required) so the page meets the same
// refusals the handlers give.
//
// States: no id, signed-out, not found (also "not yours"), service missing,
// loaded acknowledged incident. Flows: validation (summary focused, nothing
// sent), disposition recorded (If-Match sent, history grows, focus moves,
// announced), stale version (entries kept, reload), out of scope (refusal
// shown and recorded), replay (match, differs and no answer), reopen, broken
// chain, an action that failed or got no answer (said in words, entries kept,
// one request for two presses). Keyboard only; no horizontal overflow; no browser storage. Every figure of
// both attribution tables is on screen beside its cause; notes meet 4.5:1.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
// npm run build && node test/reviewer-incident-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { lowContrast, tableCells, touch, smallTargets } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/review/incident/index.html");
const T = H.counter();
const ok = T.check;
const P = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/reviewer-api/payloads.golden.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const INC = P.incident_dispositioned.body.incident;
const ID = INC.id;
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

// Start from the incident as it was after acknowledgement (version 2).
function acknowledged() {
  const i = clone(INC);
  i.status = "acknowledged"; i.version = 2; i.history = [i.history[0]]; i.dispositions = [];
  return i;
}
function stub(o) {
  o = o || {};
  const st = { inc: o.inc || acknowledged(), hist: clone(P.incident_history.body), calls: [], replay: o.replay || P.attribution_replay.body };
  st.hist.entries = st.hist.entries.slice(0, 1); st.hist.chain.length = 1;
  if (o.chain) st.hist.chain = o.chain;
  const rec = (e) => { st.hist.entries.push({ seq: st.hist.entries.length + 1, ref: "incident:" + ID, prev_hash: "sha256:x", entry: e, entry_hash: "sha256:y" }); if (st.hist.chain.ok) st.hist.chain.length = st.hist.entries.length; };
  st.api = async (u, route) => {
    const req = route.request(), method = req.method(), body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ method, path: u.pathname + u.search, body, ifMatch: req.headers()["if-match"] || null });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (!u.pathname.startsWith("/api/v1/review/")) return json(404, { error: "stubbed" });
    if (o.status) return json(o.status, o.body || {});
    if (u.pathname === "/api/v1/review/history") return json(200, st.hist);
    if (u.pathname === `/api/v1/review/incidents/${ID}` && method === "GET") return json(200, { incident: st.inc });
    if (u.pathname === `/api/v1/review/incidents/${ID}/attribution/replay`) return o.replayStatus ? json(o.replayStatus, {}) : json(200, st.replay);
    // One answer instead of the real one: { status, body }, "lost" (saved, but the answer never arrives) or "down".
    if (u.pathname === `/api/v1/review/incidents/${ID}/actions` && method === "POST" && o.next && o.next !== "lost") { const n = o.next; o.next = null; return n === "down" ? route.abort() : json(n.status, n.body || {}); }
    if (u.pathname === `/api/v1/review/incidents/${ID}/actions` && method === "POST") {
      const refuse = (s, err, extra) => { rec({ incident_id: ID, action: body.type, actor: "u_rev", at: 1796904000000, refused: err }); return json(s, Object.assign({ error: err }, extra || {})); };
      if (o.scope === false) return refuse(403, "out_of_scope", { subject: INC.subject });
      if (o.bumpOnce) { const change = o.bumpOnce; o.bumpOnce = false; st.inc.version += 1; if (typeof change === "function") change(st.inc); }
      if (Number(req.headers()["if-match"]) !== st.inc.version) return refuse(409, "stale_version", { current_version: st.inc.version, status: st.inc.status });
      if (body.type === "disposition") {
        if (!["market_movement", "model_revision", "evidence_loss", "data_error", "false_positive", "unresolved", "escalated"].includes(body.code)) return refuse(422, "code_required");
        if (!body.reason) return refuse(422, "reason_required");
      }
      if (body.type === "reopen" && !body.reason) return refuse(422, "reason_required");
      const to = { acknowledge: "acknowledged", disposition: "dispositioned", reopen: "reopened" }[body.type];
      const e = { incident_id: ID, action: body.type, actor: "u_rev", role: "reviewer", at: 1796904000001, before: { status: st.inc.status, version: st.inc.version },
        after: { status: to, version: st.inc.version + 1 }, reason: body.reason || null, code: body.code || null, follow_up_at: body.follow_up_at || null, links: [] };
      st.inc = Object.assign({}, st.inc, { status: to, version: st.inc.version + 1, history: st.inc.history.concat([e]), dispositions: body.type === "disposition" ? st.inc.dispositions.concat([e]) : st.inc.dispositions });
      rec(e);
      if (o.next === "lost") { o.next = null; return route.abort(); }
      if (o.slow) await new Promise((r) => setTimeout(r, o.slow));
      return json(200, { incident: st.inc, audit: e });
    }
    return json(404, { error: "not_found" });
  };
  return st;
}
const settled = (page) => page.waitForFunction(() => {
  const el = document.getElementById("ri-body");
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
const live = (page) => page.evaluate(() => (document.querySelector("#reviewer-incident [data-defi-live]") || {}).textContent || "");
async function open(browser, base, vp, st, id) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(`${base}/research/review/incident/${id === "" ? "" : "?id=" + (id || ID)}`);
  await settled(page);
  return { ctx, page, errors };
}
// The live region is set on the next animation frame (DefiStatus.announce).
const heard = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector("#reviewer-incident [data-defi-live]") || {}).textContent || ""), re.source, { timeout: 3000 }).then(() => true, () => false);
const posts = (st) => st.calls.filter((c) => c.method === "POST" && c.path.endsWith("/actions"));

async function states(browser, base, vp) {
  if (vp.width < 500) {
    const inc = acknowledged(); inc.status = "open"; inc.version = 1; inc.history = [];
    const t = await open(touch(browser), base, vp, stub({ inc }));
    const small = [...await smallTargets(t.page, "#ri-body button, #ri-body input[type=date]"), ...await smallTargets(t.page, "#ri-body input[type=checkbox], #ri-body input[type=radio], #ri-body dd a", 24)];
    ok(`${vp.name} touch screen: every action is at least 44px high, every choice and link 24px`, !small.length, small);
    await t.ctx.close();
  }
  let { ctx, page } = await open(browser, base, vp, stub(), "");
  ok(`${vp.name} no id: empty state, says how the page is opened, points to nothing that does not exist`, !!(await page.$('#ri-body [data-state="empty"]')) && /No incident chosen\. This page opens from a link to one incident\./.test(await page.textContent("#ri-body")) &&
    !/queue/i.test(await page.textContent("#ri-body")) && JSON.stringify(await page.$$eval("#ri-body a", (l) => l.map((a) => a.getAttribute("href")))) === '["/research/"]', await page.textContent("#ri-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  ok(`${vp.name} signed-out: sign-in refusal, no incident content`, !!(await page.$('[data-access-reason="sign_in_required"]')) && !(await page.$('[data-section="attribution"]')));
  ok(`${vp.name} signed-out: says a reviewer account is needed, never that a free one is enough`, /Only a signed-in reviewer/.test(await page.textContent("#ri-body")) && !/free account/i.test(await page.textContent("#ri-body")) &&
    /^\/account\/\?next=/.test(await page.getAttribute("#ri-body .defi-access__action a", "href")), await page.textContent("#ri-body"));
  await ctx.close();
  // N38: signed in without the reviewer role: no incident content and nothing that changes anything.
  ({ ctx, page } = await open(browser, base, vp, stub({ status: 403, body: { error: "role_required" } })));
  ok(`${vp.name} denied role: no incident content and no mutation controls`, !(await page.$('[data-section="attribution"]')) &&
    (await page.$$("#reviewer-incident form, #reviewer-incident textarea, #reviewer-incident select, #reviewer-incident button[type=submit]")).length === 0, await page.textContent("#ri-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ status: 404, body: P.report_read_not_permitted.body })));
  ok(`${vp.name} not found / not yours: one neutral message and a way on`, /Incident not found/.test(await page.textContent("#ri-body")) && !/scope/i.test(await page.textContent("#ri-body")) &&
    (await page.$$eval("#ri-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + a.pathname).join())) === "Back to the asset index /research/", await page.textContent("#ri-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, stub({ status: 503, body: { error: "store_unavailable" } })));
  ok(`${vp.name} service down: said in words, without its code`, /The review service did not answer\. Nothing was changed\./.test((await page.textContent("#ri-body")).replace(/\s+/g, " ")) && !/503|store/.test(await page.textContent("#ri-body")) && (await page.$$eval("#ri-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Try again this page", await page.textContent("#ri-body"));
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, null));
  ok(`${vp.name} service missing: not available yet, nothing changed, and a way on instead of a retry that cannot help`, !!(await page.$('#ri-body [data-state="unavailable"]')) && /not available yet\. Nothing was changed/.test(await page.textContent("#ri-body")) &&
    (await page.$$eval("#ri-body .defi-state__action a", (l) => l.map((a) => a.textContent + " " + (a.href === location.href ? "this page" : a.pathname)).join())) === "Back to the asset index /research/", await page.textContent("#ri-body"));
  await ctx.close();
}

async function flow(browser, base, vp) {
  const st = stub();
  const { ctx, page, errors } = await open(browser, base, vp, st);
  ok(`${vp.name} loaded: no page errors`, !errors.length, errors);
  ok(`${vp.name} loaded: status, attribution parts and their sum`, /Acknowledged \(version 2\)/.test(await page.textContent("[data-incident-status]")) &&
    (await page.$$('[data-part]')).length === 4 && !!(await page.$('[data-sum="ok"]')));
  ok(`${vp.name} loaded: announced with the change`, await heard(page, /Incident Acknowledged\. Rating change −40\./), await live(page));
  ok(`${vp.name} loaded: one h1, sections in order`, (await page.$$("h1")).length === 1 && (await page.$$eval("#ri-body h2", (l) => l.map((h) => h.id))).join() === "ri-attr-h,ri-act-h,ri-rep-h,ri-hist-h");
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));
  const cells = await tableCells(page, "#ri-body .pf-table");
  ok(`${vp.name} attribution tables: every figure on screen beside its cause; the five columns by dimension are cards on a small screen`, cells.tables === 2 && cells.stacked === (vp.width <= 760 ? 1 : 0) && cells.cells >= 8 && !cells.problems.length, cells);
  if (vp.width < 500) {
    // The longest names of the asset model, one of them without figures.
    const inc = acknowledged(), dims = inc.attribution.by_dimension;
    dims[0].dimension = "holder_concentration"; dims[1].dimension = "market_liquidity";
    dims[2] = { dimension: "contract_upgrade", status: "unavailable", reason: "dimension missing in one snapshot or re-run" };
    const n = await open(browser, base, { width: 320, height: 700 }, stub({ inc }));
    const narrow = await tableCells(n.page, "#ri-body .pf-table"), lines = await n.page.$$eval("#ri-dims tbody tr", (l) => l.map((tr) => new Set([...tr.querySelectorAll("td")].map((c) => Math.round(c.getBoundingClientRect().top))).size));
    ok("320px attribution: long names and every figure on screen, the figures of a dimension on one line, no sideways page scroll", narrow.tables === 2 && narrow.stacked === 1 && !narrow.problems.length && lines.join() === "1,1,1" && (await H.horizontalOverflow(n.page)) <= 0, [narrow, lines]);
    await n.ctx.close();
  }
  const pale = await lowContrast(page, ["#ri-body .ri-note", "#ri-body .ri-when", "#ri-body .pf-facts dt"]);
  ok(`${vp.name} text contrast: notes and dates at least 4.5:1`, !pale.length, pale);

  // Replay, by keyboard.
  await page.focus("[data-replay-btn]");
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-replay="match"]');
  ok(`${vp.name} replay: matches, announced`, await heard(page, /Replay matches/));

  // Validation: submit empty.
  await page.focus('#ri-form button[type="submit"]');
  await page.keyboard.press("Enter");
  await page.waitForSelector("#ri-errsum");
  ok(`${vp.name} validation: summary focused, two errors, nothing sent`, (await page.evaluate(() => document.activeElement.id)) === "ri-errsum" && (await page.$$("#ri-errsum li")).length === 2 && !posts(st).length);
  ok(`${vp.name} validation: links reach the fields`, (await page.$$eval("#ri-errsum a", (l) => l.map((a) => a.getAttribute("href")))).join() === "#ri-codes,#ri-reason");

  // Fill by keyboard and send.
  await page.check('input[name="code"][value="model_revision"]');
  await page.fill("#ri-reason", "m2 weights");
  await page.focus('#ri-form button[type="submit"]');
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-incident-status="dispositioned"]');
  const p = posts(st).pop();
  ok(`${vp.name} disposition: sent with If-Match of the shown version and the code and reason`, p && p.ifMatch === "2" && p.body.code === "model_revision" && p.body.reason === "m2 weights", p);
  ok(`${vp.name} disposition: focus on the decision heading, announced`, (await page.evaluate(() => document.activeElement.id)) === "ri-act-h" && await heard(page, /Dispositioned\. Incident is now Dispositioned, version 3\./));
  ok(`${vp.name} disposition: history shows the new entry, chain length grows`, /Model revision — “m2 weights”/.test(await page.textContent(".ri-history")) && /2 entries/.test(await page.textContent('[data-chain="ok"]')));
  ok(`${vp.name} dispositioned: decision shown, reopen offered`, /Dispositioned as Model revision/.test(await page.textContent('[data-section="action"]')) && !!(await page.$('#ri-form[data-type="reopen"]')));

  // Reopen without a reason → client refusal; with one → reopened.
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector("#ri-errsum");
  ok(`${vp.name} reopen: reason required before sending`, posts(st).length === 1);
  await page.fill("#ri-reason", "new evidence arrived");
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-incident-status="reopened"]');
  ok(`${vp.name} reopen: recorded, acknowledge offered again`, !!(await page.$("[data-ack]")));
  const store = await page.evaluate(() => localStorage.length + sessionStorage.length);
  ok(`${vp.name} no browser storage written`, store === 0);
  await ctx.close();
}

async function otherForm(browser, base, vp) {
  // Somebody else decided it meanwhile: what was written for that form is not put into the reopen form.
  const st = stub({ bumpOnce: (inc) => { inc.status = "dispositioned"; inc.dispositions = [{ code: "false_positive", reason: "their reason", at: 1796904000000, actor: "u_other" }]; } });
  let { ctx, page } = await open(browser, base, vp, st);
  await page.check('input[name="code"][value="data_error"]');
  await page.fill("#ri-reason", "feed glitch");
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector("[data-reload]");
  await page.click("[data-reload]");
  await page.waitForSelector('[data-incident-status="dispositioned"]');
  const said = await page.textContent("#reviewer-incident");
  ok(`${vp.name} reload into another form: my reason is shown as not saved, and the form is empty`, /Your entry was not saved/.test(said) && /You had written: “feed glitch”/.test(said) && (await page.inputValue("#ri-reason")) === "", await page.inputValue("#ri-reason"));
  await ctx.close();
  // An answer that is no answer is not "saved", and a history without entries is not an empty one.
  const odd = stub(), real = odd.api;
  odd.api = (u, route) => u.pathname === "/api/v1/review/history" ? route.fulfill({ status: 200, contentType: "application/json", body: "{}" }) : real(u, route);
  ({ ctx, page } = await open(browser, base, vp, odd));
  ok(`${vp.name} history answered without entries: could not be loaded`, !!(await page.$('[data-history="unavailable"]')));
  await ctx.close();
}

async function conflicts(browser, base, vp) {
  // Someone else changed it between load and send.
  let st = stub({ bumpOnce: true });
  let { ctx, page } = await open(browser, base, vp, st);
  await page.check('input[name="code"][value="data_error"]');
  await page.fill("#ri-reason", "feed glitch");
  await page.click("[data-replay-btn]");
  await page.waitForSelector("#ri-replay [data-replay]");
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-banner="stale"]');
  ok(`${vp.name} stale: banner names the new version, entries kept, focus on reload`, /now version 3/.test(await page.textContent('[data-banner="stale"]')) &&
    (await page.inputValue("#ri-reason")) === "feed glitch" && (await page.isChecked('input[name="code"][value="data_error"]')) && (await page.evaluate(() => document.activeElement.hasAttribute("data-reload"))));
  ok(`${vp.name} stale: refusal recorded in the history`, !!(await page.$('[data-refused="stale_version"]')));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /version 3/.test((document.querySelector("[data-incident-status]") || {}).textContent || ""));
  ok(`${vp.name} stale: reload shows their change and keeps my entries`, (await page.inputValue("#ri-reason")) === "feed glitch");
  ok(`${vp.name} stale: the replay of the same attribution stays`, !!(await page.$("#ri-replay [data-replay]")));
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-incident-status="dispositioned"]');
  ok(`${vp.name} stale: resend with the new version succeeds`, posts(st).pop().ifMatch === "3");
  await ctx.close();

  // The new version carries another attribution: a replay of the old one says nothing about it.
  ({ ctx, page } = await open(browser, base, vp, stub({ bumpOnce: (inc) => { inc.attribution = Object.assign({}, inc.attribution, { status: "unavailable", reason: "before snapshot has no recorded lineage" }); } })));
  await page.click("[data-replay-btn]");
  await page.waitForSelector("#ri-replay [data-replay]");
  await page.check('input[name="code"][value="data_error"]');
  await page.fill("#ri-reason", "feed glitch");
  await page.click('#ri-form button[type="submit"]');
  await page.click("[data-reload]");
  await page.waitForSelector('[data-attribution="unavailable"]');
  ok(`${vp.name} stale: a new attribution takes the replay of the old one with it, my entries stay`, !(await page.$("#ri-replay [data-replay]")) && (await page.inputValue("#ri-reason")) === "feed glitch", await page.textContent("#ri-replay"));
  await ctx.close();

  // Out of scope.
  const openInc = acknowledged(); openInc.status = "open"; openInc.version = 1; openInc.history = [];
  st = stub({ scope: false, inc: openInc });
  ({ ctx, page } = await open(browser, base, vp, st));
  await page.click("[data-ack]");
  await page.waitForSelector('[data-banner="out-of-scope"]');
  ok(`${vp.name} out of scope: refusal shown and recorded, status unchanged`, /outside your review scope/.test(await page.textContent("#ri-banners")) && !!(await page.$('[data-refused="out_of_scope"]')) &&
    /Open \(version 1\)/.test(await page.textContent("[data-incident-status]")));
  await ctx.close();

  // Replay differs; broken chain.
  const diff = clone(P.attribution_replay.body); diff.matches = false; diff.replayed.total_delta = -41;
  ({ ctx, page } = await open(browser, base, vp, stub({ replay: diff, chain: { ok: false, broken_at: 1 } })));
  ok(`${vp.name} broken chain: error naming the entry`, /broken at entry 1/.test(await page.textContent('[data-chain="broken"]')));
  await page.click("[data-replay-btn]");
  await page.waitForSelector('[data-replay="differs"]');
  ok(`${vp.name} replay differs: both totals shown`, /−40 stored, −41 replayed/.test(await page.textContent("#ri-replay")));
  const dim = await lowContrast(page, ["#ri-replay .ri-error"]);
  ok(`${vp.name} replay differs: the warning is readable (at least 4.5:1)`, !dim.length, dim);
  await ctx.close();
}

// An action that was refused or got no answer.
async function failures(browser, base, vp) {
  const flat = async (page, sel) => (await page.textContent(sel)).replace(/\s+/g, " ").trim();
  const inView = (page, sel) => page.waitForFunction((s) => { const b = document.querySelector(s).getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; }, sel, { timeout: 3000 }).then(() => true, () => false);
  const fill = async (page) => { await page.check('input[name="code"][value="data_error"]'); await page.fill("#ri-reason", "feed glitch"); };
  const kept = async (page) => (await page.inputValue("#ri-reason")) === "feed glitch" && (await page.isChecked('input[name="code"][value="data_error"]'));
  const cases = [
    { name: "the history could not be written", next: { status: 500, body: { error: "audit_write_failed" } }, says: /^Not saved\. It could not be written to the history, so nothing was changed\. Your entries are kept\./, heard: /Not saved\. Your entries are kept/ },
    { name: "a refusal this page has no words for", next: { status: 409, body: { error: "new_conflict" } }, says: /^Not saved\. The review service did not accept this action\. Your entries are kept\./, heard: /Not saved\. Your entries are kept/, logged: "new_conflict" },
    { name: "service down", next: { status: 503, body: { error: "store_unavailable" } }, says: /^We cannot tell whether this was saved\./, heard: /We cannot tell whether this was saved/ },
    { name: "no answer", next: "down", says: /^We cannot tell whether this was saved\./, heard: /We cannot tell whether this was saved/ },
  ];
  for (const c of cases) {
    const st = stub({ next: c.next });
    const { ctx, page } = await open(browser, base, vp, st);
    const logs = [];
    page.on("console", (m) => { if (m.type() === "warning") logs.push(m.text()); });
    await fill(page);
    await page.focus('#ri-form button[type="submit"]');
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-banner="failed"]');
    const t = await flat(page, '[data-banner="failed"]');
    ok(`${vp.name} not saved, ${c.name}: told in words, entries kept, announced`, c.says.test(t) && !/_|\d{3}/.test(t) && (await kept(page)) && (await heard(page, c.heard)) && (!c.logged || logs.some((l) => l.includes(c.logged))), [t, logs]);
    ok(`${vp.name} not saved, ${c.name}: the message is on screen, focus on the way out`, (await inView(page, '[data-banner="failed"]')) && (await page.evaluate(() => document.activeElement.hasAttribute("data-reload"))));
    await ctx.close();
  }

  // Saved, but the answer was lost: loading the incident shows it.
  let st = stub({ next: "lost" });
  let { ctx, page } = await open(browser, base, vp, st);
  await fill(page);
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-banner="failed"]');
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-incident-status="dispositioned"]');
  ok(`${vp.name} lost answer: the latest version shows it was saved, focus on the decision, announced`, /Dispositioned as Data error/.test(await flat(page, '[data-section="action"]')) && !(await page.$("[data-banner]")) &&
    (await page.evaluate(() => document.activeElement.id)) === "ri-act-h" && (await heard(page, /Incident is now Dispositioned, version 3\./)) && posts(st).length === 1);
  await ctx.close();

  // The latest version cannot be read either: nothing typed is lost.
  st = stub({ next: "down" });
  ({ ctx, page } = await open(browser, base, vp, st));
  await fill(page);
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-banner="failed"]');
  await page.route("**/api/v1/review/**", (r) => r.abort());
  await page.click("[data-reload]");
  await page.waitForFunction(() => /could not load/.test((document.querySelector("[data-banner]") || {}).textContent || ""));
  ok(`${vp.name} latest version not readable: said so, entries still kept`, /^We could not load the latest version\. The review service did not answer\. Your entries are kept\./.test(await flat(page, "[data-banner]")) && (await kept(page)), await flat(page, "[data-banner]"));
  await ctx.close();

  // Signed out while deciding.
  ({ ctx, page } = await open(browser, base, vp, stub({ next: { status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } } })));
  await fill(page);
  await page.click('#ri-form button[type="submit"]');
  await page.waitForSelector('[data-banner="refused"]');
  ok(`${vp.name} signed out while deciding: not saved, sign-in offered, entries kept`, /^Not saved\..*Only a signed-in reviewer/.test(await flat(page, "#ri-banners")) && !!(await page.$('#ri-banners [data-access-reason="sign_in_required"] a')) && (await kept(page)) && (await heard(page, /Not saved\. Sign in/)));
  await ctx.close();

  // Acknowledging does not cost the reviewer what is typed; two presses send one request.
  const openInc = acknowledged(); openInc.status = "open"; openInc.version = 1; openInc.history = [];
  st = stub({ inc: openInc, slow: 300 });
  ({ ctx, page } = await open(browser, base, vp, st));
  await fill(page);
  await page.evaluate(() => { const b = document.querySelector("[data-ack]"); b.click(); b.click(); });
  await page.waitForSelector('[data-incident-status="acknowledged"]');
  ok(`${vp.name} acknowledge: typed entries stay, only the action is sent, once`, (await kept(page)) && posts(st).length === 1 && Object.keys(posts(st)[0].body).join() === "type" && !(await page.$("[data-banner]")), posts(st));
  await ctx.close();

  // No answer to a replay is not a difference.
  ({ ctx, page } = await open(browser, base, vp, stub({ replayStatus: 503 })));
  await page.click("[data-replay-btn]");
  await page.waitForSelector('[data-replay="error"]');
  ok(`${vp.name} replay without an answer: said so, stored attribution unchanged`, (await flat(page, "#ri-replay")) === "There is no replay result: the review service did not answer. The stored attribution is unchanged." && (await heard(page, /There is no replay result/)));
  await ctx.close();
}

(async () => {
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) { await states(browser, base, vp); await flow(browser, base, vp); await conflicts(browser, base, vp); await otherForm(browser, base, vp); await failures(browser, base, vp); }
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
