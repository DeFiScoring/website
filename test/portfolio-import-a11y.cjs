#!/usr/bin/env node
// Portfolio import preview (/research/portfolio/import/) in a real Chromium at
// 1280px, 390px and 200% zoom. The preview route (#847) answers with the
// real validateImport output recorded from PR #426 for the pasted text
// (test/fixtures/portfolio-import/recorded.json).
//
// Flows: nothing pasted (field marked), mixed file → preview (focus on the
// summary, announced), confirm blocked with links to each decision, choices
// and merge by keyboard, confirm sends choices and the merge once, to the run that was previewed;
// refusals (invalid rows, unsupported chain, unknown columns, too large
// without any upload), signed-out, service missing, no portfolio chosen.
// No horizontal overflow; no browser storage. Below 760px each previewed row
// and each row to fix is a card: every name and value on screen with its
// column name, the row's marker beside it (also at 320px).
//
// Not part of `npm test`. Locally: npm run build && node test/portfolio-import-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { lowContrast, tableCells, touch, smallTargets, withPortfolios } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/portfolio/import/index.html");
const T = H.counter();
const ok = T.check;
const F = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/portfolio-import/recorded.json"), "utf8"));
const C = F.cases;
const ID = "prt_fixture1";
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

function stub(o) {
  o = o || {};
  const st = { calls: [] };
  st.api = async (u, route) => {
    const req = route.request(), body = req.postData() ? JSON.parse(req.postData()) : null;
    st.calls.push({ path: u.pathname, body });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (o.status) return json(o.status, o.body || {});
    if (u.pathname === `/api/v1/portfolios/${ID}/imports`) {
      const c = Object.values(C).find((x) => x.input === body.text);
      if (!c) return json(400, { ok: false, error: "invalid_format", reason: "unknown" });
      return c.result.ok ? json(201, { ok: true, run_id: "pir_1", source_id: "src_" + st.calls.length, preview: c.result }) : json(c.result.http, c.result);
    }
    if (req.method() === "DELETE" && o.closed) return json(o.closed.status, o.closed.body || {});
    if (/\/confirm$/.test(u.pathname) && (o.confirm || []).length) { const f = o.confirm.shift(); return f.status ? json(f.status, f.body) : route.abort(); }
    if (u.pathname === `/api/v1/portfolios/${ID}/imports/pir_1/confirm`) return json(200, { ok: true, run_id: "pir_1", written: ["a", "b", "c"] });
    if (u.pathname === `/api/v1/portfolios/${ID}/imports/pir_1`) return json(200, { ok: true });
    return json(404, { error: "stubbed" });
  };
  return st;
}
const heard = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector("#portfolio-import [data-defi-live]") || {}).textContent || ""), re.source, { timeout: 3000 }).then(() => true, () => false);
async function open(browser, base, vp, st, id = ID) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st ? st.api : undefined });
  await page.goto(`${base}/research/portfolio/import/${id ? "?id=" + id : ""}`);
  await page.waitForLoadState("load");
  return { ctx, page, errors };
}
async function check(page, text) {
  await page.fill("#pi-paste", text);
  await page.focus('#pi-form button[type="submit"]');
  await page.keyboard.press("Enter");
}

async function second(browser, base, vp) {
  // An import whose answer was lost, then another file: the second one never takes the first one's place.
  for (const [name, closed, re] of [["was imported after all", { status: 409, body: { ok: false, error: "invalid_transition", status: "confirmed" } }, /was imported after all/],
    ["cannot be found out", { status: 503 }, /could not find out whether the file before this one was imported/]]) {
    const st = stub({ confirm: [{ status: 0 }], closed }), { ctx, page } = await open(browser, base, vp, st);
    await check(page, C.clean.input);
    await page.waitForSelector("[data-confirm]");
    await page.click("[data-confirm]");
    await page.waitForSelector('[data-banner="not-imported"]');
    await check(page, C.mixed.input);
    await page.waitForSelector('[data-banner="earlier"], [data-needs-choice]');
    const sent = st.calls.filter((c) => c.path.endsWith("/imports"));
    ok(`${vp.name} answer lost, then another file, first ${name}: sent as a new source, and the page says so`, sent.length === 2 && !("source_id" in sent[1].body) && re.test(await page.textContent("#pi-out")), [sent[1] && sent[1].body, await page.innerText("#pi-out")]);
    await ctx.close();
  }
  // Checked and not imported: the next file replaces it.
  let st = stub(), { ctx, page } = await open(browser, base, vp, st);
  await check(page, C.clean.input);
  await page.waitForSelector("[data-confirm]");
  await check(page, C.mixed.input);
  await page.waitForSelector("[data-needs-choice]");
  ok(`${vp.name} checked, then another file: the same source, no note`, st.calls.filter((c) => c.path.endsWith("/imports"))[1].body.source_id === "src_1" && !(await page.$('[data-banner="earlier"]')));
  ok(`${vp.name} choices are named, with chain and identifier after the name`, /Stable One \(bridged\)\s*\(arbitrum, ast_stabb1\)/.test(await page.innerText('[data-needs-choice="3"]')), await page.innerText('[data-needs-choice="3"]'));
  await ctx.close();
  // Refused at the last step: the account's own words, not "did not answer".
  for (const [status, body, reason] of [[401, { error: "sign_in_required", sign_in_url: "/account/" }, "sign_in_required"], [429, { error: "Too many requests" }, "rate_limited"]]) {
    ({ ctx, page } = await open(browser, base, vp, stub({ confirm: [{ status, body }] })));
    await check(page, C.clean.input);
    await page.waitForSelector("[data-confirm]");
    await page.click("[data-confirm]");
    await page.waitForSelector("#pi-msg [data-banner]");
    ok(`${vp.name} confirm answered ${status}: says why, decisions kept, focus on the button`, !!(await page.$(`#pi-msg [data-access-reason="${reason}"]`)) && /Not imported\./.test(await page.innerText("#pi-msg")) &&
      (await page.evaluate(() => document.activeElement.hasAttribute("data-confirm"))), await page.innerText("#pi-msg"));
    await ctx.close();
  }
  // JSON written as one object over many lines is not counted as rows here.
  st = stub(); ({ ctx, page } = await open(browser, base, vp, st));
  await check(page, '{ "rows": [\n' + "{},\n".repeat(400) + "{} ] }");
  await page.waitForSelector("[data-refusal]");
  ok(`${vp.name} a JSON object over many lines: sent as JSON, its rows are counted by the service`, st.calls.length === 1 && st.calls[0].body.format === "json");
  await ctx.close();
  // The file changed after it was chosen: the browser refuses to read it.
  st = stub(); ({ ctx, page } = await open(browser, base, vp, st));
  await page.setInputFiles("#pi-file", { name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("quantity\n1\n") });
  await page.evaluate(() => { File.prototype.text = () => Promise.reject(new DOMException("x", "NotReadableError")); });
  await page.click('#pi-form button[type="submit"]');
  await page.waitForSelector("#pi-src-err:not([hidden])");
  ok(`${vp.name} file changed after it was chosen: says to choose it again, nothing sent`, /Choose it again/.test(await page.textContent("#pi-src-err")) && !st.calls.length && (await page.evaluate(() => document.activeElement.id)) === "pi-file");
  await ctx.close();
  // A success without a usable answer is no preview and no import.
  ({ ctx, page } = await open(browser, base, vp, { api: (u, route) => route.fulfill({ status: 200, contentType: "text/html", body: "<p>captive portal</p>" }) }));
  await check(page, C.clean.input);
  await page.waitForSelector('#pi-out [data-state="unavailable"]');
  ok(`${vp.name} an answer that is no answer: "did not answer", nothing imported`, /did not answer\. Nothing was imported/.test(await page.textContent("#pi-out")));
  await ctx.close();
}

async function run(browser, base, vp) {
  if (vp.width < 500) {
    const t = await open(touch(browser), base, vp, stub());
    await check(t.page, C.mixed.input);
    await t.page.waitForSelector('[data-section="confirm"]');
    const small = [...await smallTargets(t.page, "#portfolio-import button, #pi-file"), ...await smallTargets(t.page, "#pi-out input", 24)];
    ok(`${vp.name} touch screen: file, check and import are at least 44px high, every choice 24px`, !small.length, small);
    await t.ctx.close();
  }
  let ctx, page;
  // Without a portfolio: a way on that exists. The list of portfolios is there only with portfolios_page on.
  for (const [on, state, says, way] of [[false, "unavailable", "Portfolios are not available yet", ["Back to the asset index", "/research/"]], [true, "empty", "No portfolio chosen", ["Your portfolios", "/dashboard/portfolios/"]]]) {
    ({ ctx, page } = await open(withPortfolios(browser, on), base, vp, stub(), ""));
    const text = await page.textContent("#pi-out"), links = await page.$$eval("#pi-out a", (l) => l.map((a) => [a.textContent, a.getAttribute("href")]));
    ok(`${vp.name} no portfolio, list of portfolios ${on ? "on" : "off"}: says "${says}", one link that leads on, no form`, !!(await page.$(`#pi-out [data-state="${state}"]`)) && text.includes(says) &&
      text.includes("not available") === !on && JSON.stringify(links) === JSON.stringify([way]) && !(await page.isVisible("#pi-form")), { text, links });
    ok(`${vp.name} no portfolio, list of portfolios ${on ? "on" : "off"}: announced`, await heard(page, new RegExp("^" + says + "\\.$")));
    await ctx.close();
  }

  const st = stub();
  const r = await open(browser, base, vp, st);
  page = r.page; ctx = r.ctx;
  ok(`${vp.name} back link carries the portfolio`, (await page.getAttribute("#pi-back", "href")) === `/research/portfolio/?id=${ID}`);
  await page.focus('#pi-form button[type="submit"]');
  await page.keyboard.press("Enter");
  ok(`${vp.name} nothing pasted: field marked and focused, nothing sent`, (await page.evaluate(() => document.activeElement.id)) === "pi-paste" && (await page.getAttribute("#pi-paste", "aria-invalid")) === "true" && !st.calls.length);

  await check(page, C.mixed.input);
  await page.waitForSelector('[data-section="summary"]');
  ok(`${vp.name} preview: focus on the summary, announced with decisions needed`, (await page.evaluate(() => document.activeElement.id)) === "pi-sum-h" && (await heard(page, /Preview ready\. 4 positions; 2 decisions needed\./)));
  ok(`${vp.name} preview: sent once with format and the exact text`, st.calls.length === 1 && st.calls[0].body.format === "csv" && st.calls[0].body.text === C.mixed.input);
  ok(`${vp.name} preview: unknown kept, duplicates flagged, quantities exact`, !!(await page.$('tr[data-row="4"][data-unknown]')) && (await page.$$("tr[data-duplicate]")).length === 2 && (await page.textContent('tr[data-row="2"] [data-quantity]')) === "0.25");
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));

  const phone = vp.width <= 760;
  // The edge that marks a card: drawn in the status colour on phones, absent in the wide table.
  const marked = (sel) => page.$$eval(sel, (l) => l.map((r) => parseFloat(getComputedStyle(r).borderLeftWidth) >= 3));
  const checkTable = async (what, name, sel, cells, columns) => {
    const t = await tableCells(page, "#pi-out .pf-table");
    ok(`${name} ${what}: every name and value on screen${phone ? ", in cards that name each value's column" : " under a visible header row"}`,
      t.tables === 1 && t.cells === cells && t.stacked === (phone ? 1 : 0) && !t.problems.length, t);
    ok(`${name} ${what}: rows that need attention are marked${phone ? " at the card's edge and" : ""} in words`, (await marked(sel)).every((m) => m === phone) &&
      (await page.$$eval(sel, (l, re) => l.length > 0 && l.every((r) => new RegExp(re).test(r.textContent)), columns)));
  };
  const at320 = async (fn) => {
    if (vp.width !== 390) return;
    await page.setViewportSize({ width: 320, height: 700 });
    await fn();
    ok("320px import: no horizontal page overflow", (await H.horizontalOverflow(page)) <= 0);
    await page.setViewportSize({ width: vp.width, height: vp.height });
  };
  // 4 rows of 6 cells; the last row has no note, and a card leaves an empty field out.
  const previewed = (name) => checkTable("preview", name, "tr[data-unknown], tr[data-duplicate]", 24 - (phone ? 1 : 0), "Unrecognised contract: kept|Same asset as row");
  await previewed(vp.name);
  await at320(() => previewed("320px"));
  const pale = await lowContrast(page, ["#pi-out .pi-note", "#pi-out .pf-src", "#pi-paste-hint"]);
  ok(`${vp.name} text contrast: hints, labels and the file fingerprint at least 4.5:1`, !pale.length, pale);
  const line = await page.$eval("[data-merged]", (m) => { const a = m.getBoundingClientRect(), s = m.parentElement.getBoundingClientRect(); return m.parentElement.tagName === "SPAN" && a.left >= s.left && a.right <= s.right + 1; });
  ok(`${vp.name} merge: the merged quantity reads as part of its sentence`, line);

  // Confirm while blocked: list of decisions, focus on it, nothing sent.
  const button = () => page.innerText("[data-confirm]");
  ok(`${vp.name} blocked confirm: the button names no number while a row is undecided`, (await button()) === "Import", await button());
  await page.focus("[data-confirm]");
  await page.keyboard.press("Enter");
  ok(`${vp.name} blocked confirm: decisions listed with links, focused, nothing sent`, (await page.evaluate(() => document.activeElement.id)) === "pi-blockers" &&
    (await page.$$eval("#pi-blockers a", (l) => l.map((a) => a.getAttribute("href")))).join() === "#pi-choice-3,#pi-merge-ast_stab1" && st.calls.length === 1);

  // Decide by keyboard: choose the bridged asset, then tick merge.
  await page.focus('input[name="choice-3"][value="ast_stab1"]');
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.activeElement && document.activeElement.name === "choice-3");
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => document.activeElement && document.activeElement.value === "ast_stabb1" && document.activeElement.checked);
  ok(`${vp.name} choice: keyboard selection kept across redraw with focus`, await page.isChecked('input[name="choice-3"][value="ast_stabb1"]'));
  await page.focus('input[name="merge"]');
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.activeElement && document.activeElement.name === "merge" && document.activeElement.checked);
  ok(`${vp.name} merge: exact merged lot shown`, (await page.getAttribute("[data-merged]", "data-merged")) === "1000.25");
  ok(`${vp.name} nothing left to decide`, !(await page.$("#pi-blockers")) && !(await page.$('[data-confirm][aria-disabled="true"]')));
  ok(`${vp.name} the button counts the rows that go in, the chosen one too`, (await button()) === "Import 5 rows", await button());
  await page.click("[data-confirm]");
  await page.waitForSelector('[data-banner="imported"]');
  const conf = st.calls.find((c) => c.path.endsWith("/confirm"));
  ok(`${vp.name} confirm: choice and merge sent once`, st.calls.filter((c) => c.path.endsWith("/confirm")).length === 1 &&
    JSON.stringify(conf.body) === '{"choices":{"3":"ast_stabb1"},"accept_duplicates":true}', conf && conf.body);
  ok(`${vp.name} imported: focus on the result, link to exposure`, (await page.evaluate(() => document.activeElement.id)) === "pi-done" && !!(await page.$(`#pi-done a[href="/research/portfolio/?id=${ID}"]`)));
  ok(`${vp.name} no browser storage written`, (await page.evaluate(() => localStorage.length + sessionStorage.length)) === 0);
  await ctx.close();

  // Refusals.
  for (const [k, re] of [["invalid_row", /4 rows need fixing/], ["unsupported_chain", /not supported yet/], ["invalid_format", /Unknown column: ticker/]]) {
    const s2 = stub();
    ({ ctx, page } = await open(browser, base, vp, s2));
    await check(page, C[k].input);
    await page.waitForSelector(`[data-refusal="${k}"]`);
    ok(`${vp.name} ${k}: nothing imported, problem named, focus on it`, /Nothing was imported/.test(await page.textContent("#pi-out")) && re.test(await page.textContent("#pi-out")) &&
      (await page.evaluate(() => document.activeElement.hasAttribute("data-refusal"))) && !s2.calls.some((c) => c.path.endsWith("/confirm")));
    const dim = await lowContrast(page, ["#pi-out .pi-error"]);
    ok(`${vp.name} ${k}: the message is readable (at least 4.5:1)`, !dim.length, dim);
    if (k === "invalid_row") {
      const fixes = (name) => checkTable("rows to fix", name, "tr[data-row-error]", 12, "quantity|asset_id|contract");
      await fixes(vp.name);
      await at320(() => fixes("320px"));
    }
    await ctx.close();
  }
  const s3 = stub();
  ({ ctx, page } = await open(browser, base, vp, s3));
  // Over 128 KB in few lines: many short ones freeze Chromium 161 for a minute.
  await page.evaluate(() => { document.getElementById("pi-paste").value = "quantity\n" + ("1".repeat(1999) + "\n").repeat(270); });
  await page.click('#pi-form button[type="submit"]');
  await page.waitForSelector('[data-refusal="file_too_large"]');
  ok(`${vp.name} too large: refused before any upload`, !s3.calls.length && /The limit is 128 KB or 200 rows\./.test(await page.textContent("#pi-out")));
  await ctx.close();

  // A paste over either limit never reaches the box. True when the page stopped it.
  const s4 = stub();
  ({ ctx, page } = await open(browser, base, vp, s4));
  const stopped = (head, line, n) => page.evaluate(([h, l, k]) => {
    const d = new DataTransfer(); d.setData("text/plain", h + l.repeat(k));
    document.getElementById("pi-out").innerHTML = "";
    return !document.getElementById("pi-paste").dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
  }, [head, line, n]);
  ok(`${vp.name} paste of 200 rows: allowed`, !(await stopped("quantity\n", "1\n", 200)) && !(await page.$("[data-refusal]")));
  ok(`${vp.name} paste of 200 rows with empty lines, or with breaks inside quotes: allowed, they are no rows`, !(await stopped("quantity\n", "1\n\n", 200)) && !(await stopped("quantity,label\n", '1,"a\nb"\n', 200)) && !(await page.$("[data-refusal]")));
  ok(`${vp.name} paste of 201 rows: refused, both limits named, and what to do`, (await stopped("quantity\n", "1\n", 201)) && /128 KB or 200 rows\. Nothing was imported\. Split it into smaller files/.test(await page.textContent('[data-refusal="file_too_large"]')));
  ok(`${vp.name} paste over 128 KB, few rows: refused`, await stopped("quantity\n", "1".repeat(1999) + "\n", 70));
  ok(`${vp.name} paste of tens of thousands of lines: refused, announced, box still empty, nothing sent`, (await stopped("quantity\n", "1\n", 270000)) && !!(await page.$('[data-refusal="file_too_large"]')) &&
    (await heard(page, /File too large/)) && (await page.inputValue("#pi-paste")) === "" && !s4.calls.length);
  ok(`${vp.name} paste of JSON over many lines: allowed, the service counts its rows`, !(await stopped("[\n", "{},\n", 6000)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, stub({ status: 401, body: { error: "sign_in_required", sign_in_url: "/account/" } })));
  await check(page, C.clean.input);
  await page.waitForSelector('[data-access-reason="sign_in_required"]');
  ok(`${vp.name} signed-out: sign-in refusal`, true);
  await ctx.close();
  ({ ctx, page } = await open(browser, base, vp, null));
  await check(page, C.clean.input);
  await page.waitForSelector('#pi-out [data-state="unavailable"]');
  ok(`${vp.name} service missing: unavailable, nothing imported`, /not available yet\. Nothing was imported/.test(await page.textContent("#pi-out")));
  await ctx.close();

  // The service refuses or fails: words for the reason, no code on the page.
  const codeless = async (sel = "#pi-out") => !/\w_\w|\b(4|5)\d\d\b/.test(await page.innerText(sel));
  for (const [name, status, body, re, sel] of [
    ["too many open previews", 409, { ok: false, error: "too_many_open_previews" }, /Too many files are waiting/, '[data-refusal="too_many_open_previews"]'],
    ["a pasted recovery phrase", 400, { ok: false, error: "secret_material_refused" }, /refused and not stored/, '[data-refusal="secret_material_refused"]'],
    ["a refusal without words", 409, { ok: false, error: "brand_new_refusal" }, /could not use this request/, "[data-refusal]"],
    ["service down", 503, { ok: false, error: "store_unavailable" }, /did not answer\. Nothing was imported\. Your rows are still in the form/, '[data-state="unavailable"]'],
    ["too many requests", 429, { error: "Too many requests" }, /Too many requests/, '[data-access-reason="rate_limited"]'],
  ]) {
    ({ ctx, page } = await open(browser, base, vp, stub({ status, body })));
    await check(page, C.clean.input);
    await page.waitForSelector("#pi-out " + sel);
    ok(`${vp.name} ${name}: said in words, announced, entries kept`, re.test(await page.innerText("#pi-out")) && (await codeless()) && (await heard(page, /Nothing was imported/)) &&
      (await page.inputValue("#pi-paste")) === C.clean.input, await page.innerText("#pi-out"));
    await ctx.close();
  }

  // Confirming fails: said beside the button, focus stays, a retry works.
  const s5 = stub({ confirm: [{ status: 0 }, { status: 409, body: { ok: false, error: "invalid_transition", status: "discarded" } }] });
  ({ ctx, page } = await open(browser, base, vp, s5));
  await check(page, C.clean.input);
  await page.waitForSelector("[data-confirm]");
  const press = async (re) => {
    await page.focus("[data-confirm]");
    await page.keyboard.press("Enter");
    await page.waitForFunction((src) => { const b = document.querySelector('[data-section="confirm"] [data-banner="not-imported"]'); return b && new RegExp(src).test(b.textContent); }, re.source, { timeout: 5000 });
    const seen = await page.waitForFunction(() => { const r = document.querySelector('[data-banner="not-imported"]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, null, { timeout: 3000 }).then(() => true, () => false);
    return page.evaluate((s) => ({ role: document.querySelector('[data-banner="not-imported"]').getAttribute("role"), seen: s, focus: document.activeElement.hasAttribute("data-confirm") }), seen);
  };
  const lost = await press(/We cannot tell whether this was imported/);
  ok(`${vp.name} confirm without an answer: not called a failure, beside the button and in view, focus kept`, lost.role === "status" && lost.seen && lost.focus && (await codeless("#pi-msg")), lost);
  const gone = await press(/Not imported\. This preview is no longer open\. Check the file again/);
  ok(`${vp.name} confirm refused: the reason in words, no code`, gone.role === "status" && gone.seen && (await codeless("#pi-msg")), [gone, await page.innerText("#pi-msg")]);
  await page.click("[data-confirm]");
  await page.waitForSelector('[data-banner="imported"]');
  ok(`${vp.name} confirm again: imported`, /3 positions added/.test(await page.innerText("#pi-done")) && !(await H.horizontalOverflow(page)));
  await ctx.close();
}

(async () => {
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try { for (const vp of VIEWPORTS) { await run(browser, base, vp); await second(browser, base, vp); } }
  finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
