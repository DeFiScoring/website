#!/usr/bin/env node
// Reports page (/dashboard/reports/, #743, #774–#778, #809) in a real
// Chromium against stubbed /api/v2/reports/capabilities and /api/auth/me.
//   - 390×844: "Preview report" visible before scroll; exceptions-only preview
//     with HF 1.0625 and the $500 buffer; 320×568 keeps labels and units.
//   - 1440: split view (composer and preview side by side).
//   - widths 320/360/390/430/768/1440 and 200% text: no document overflow.
//   - keyboard reorder (Alt+↓) announced, figures unchanged.
//   - save, reload, resume; storage denied shows no false "saved".
//   - CSV/JSON download content; no report-bearing request.
//   - changes after a preview reach the open preview and every export; nothing
//     leaks from one report into the next; old data needs the dated mode or a
//     refresh into a linked new report; notes, logo space, personal templates.
//   - Free plan: creation disabled with the plan reason; capability route
//     unreachable: plan-unknown notice.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
//   bundle exec jekyll build && node test/pro-ui.cjs
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
H.requireBuilt("dashboard/reports/index.html");

(async () => {
  const caps = await import("../assets/js/pro/capabilities.js");
  const sample = await import("../assets/js/pro/sample.js");
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/pro-reports/ex-104.json"), "utf8"));
  delete fixture._comment;
  ok("sample.js equals the EX-104 fixture", JSON.stringify(sample.SAMPLE_INPUT) === JSON.stringify(fixture));

  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const calls = [];
  const api = (plan, { capsStatus = 200 } = {}) => (u, route) => {
    calls.push({ method: route.request().method(), path: u.pathname, body: route.request().postData() });
    const json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (u.pathname === "/api/v2/reports/capabilities") return capsStatus === 200 ? json(200, caps.resolveCapabilities({ account: { id: "u1", plan, plan_status: "active" }, flags: { pro_reports: true } })) : json(capsStatus, { error: "x" });
    if (u.pathname === "/api/auth/me") return json(200, { user: { id: "u1" } });
    return json(404, { error: "stubbed" });
  };
  const open = async (opts) => {
    const { ctx, page, errors } = await H.newPage(browser, base, opts);
    await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await page.goto(`${base}/dashboard/reports/`);
    await page.waitForSelector("#pro-library h2");
    return { ctx, page, errors };
  };
  const frameText = async (page) => {
    await page.waitForFunction(() => /Disclosures/.test(document.querySelector("#pr-doc")?.contentDocument?.body?.innerText || ""));
    return page.evaluate(() => document.querySelector("#pr-doc").contentDocument.body.innerText);
  };

  const shot = async (page, name) => { if (!process.env.SHOTS) return; await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(150); await page.screenshot({ path: path.join(process.env.SHOTS, name + ".png"), fullPage: true }); };

  // --- 390×844 phone journey ---
  {
    const { ctx, page, errors } = await open({ width: 390, height: 844, api: api("pro") });
    await page.getByRole("button", { name: "Lending stress" }).click();
    const btn = page.getByRole("button", { name: "Preview report" });
    const box = await btn.boundingBox();
    ok("390×844: Preview report visible before scrolling", box && box.y >= 0 && box.y + box.height <= 844, box);
    await btn.click();
    await page.waitForSelector("#pr-doc");
    const t = await frameText(page);
    ok("390×844: exceptions-only label in preview and document", /Exceptions-only report/.test(await page.locator("#pro-preview").innerText()) && /Exceptions-only/.test(t));
    ok("390×844: −15% HF 1.0625 and 500.00 USD buffer in the document", /1\.0625/.test(t) && /500\.00 USD/.test(t));
    ok("390×844: coverage stated beside the book total and each scenario row", /3 of 5 assessed/.test(t) && (t.match(/2 of 2 assessed/g) || []).length === 3);
    ok("390×844: no document overflow", (await H.horizontalOverflow(page)) <= 0);
    // keyboard reorder
    const li = page.locator('[data-sec="loans"]');
    await li.focus();
    const before = await frameText(page);
    await page.keyboard.press("Alt+ArrowDown");
    await page.waitForTimeout(500);
    ok("keyboard: Alt+↓ moves the section and keeps focus", (await page.evaluate(() => document.activeElement?.dataset?.sec)) === "loans" &&
      (await page.locator("[data-sec]").evaluateAll((els) => els.map((e) => e.dataset.sec))).indexOf("loans") === 2);
    await page.waitForTimeout(80);
    ok("keyboard: move announced in the live region", /moved to position/.test(await page.locator("#pro-live").textContent()));
    const after = await frameText(page);
    const nums = (s) => (s.match(/\d[\d,.]*\d/g) || []).sort().join();
    ok("reorder leaves every figure unchanged", nums(before) === nums(after));
    // save, reload, resume
    await page.getByRole("button", { name: "Save draft" }).click();
    ok("save confirmed only after write", /Saved on this device/.test(await page.locator("#pr-save-status").innerText()));
    await page.reload(); await page.waitForSelector("#pro-library h2");
    const saved = page.locator("[data-open]");
    ok("resume after refresh: draft listed with status", (await saved.count()) === 1 && /previewed/.test(await page.locator(".pr-list").innerText()));
    // downloads
    await saved.first().click();
    await page.waitForSelector("[data-export=csv]");
    calls.length = 0;
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-export=csv]")]);
    const csv = fs.readFileSync(await dl.path(), "utf8");
    ok("CSV download: safe filename and typed rows", /^defiscoring-exceptions-only-2026-12-01-[0-9a-f]{12}\.csv$/.test(dl.suggestedFilename()) && /record_type,section,id/.test(csv) && /\r\nscenario,shock_15,/.test(csv));
    // Lending stress has no Exposure section: the holdings the preview did not show are not in the file, and the file says so (S35).
    ok("CSV download: carries only what the preview showed and names what the layout left out", !/\r\nposition,/.test(csv) && /left_out_by_layout,.*positions \(exposure\)/.test(csv));
    const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("[data-export=json]")]);
    const j = JSON.parse(fs.readFileSync(await dl2.path(), "utf8"));
    ok("JSON download matches the preview revision", j.schema === "report-export/1" && j.output_mode === "exceptions_only" && j.coverage.label === "3 of 5 assessed");
    ok("no report-bearing network request during export", calls.length === 0, calls);
    ok("no page errors (phone)", errors.length === 0, errors);
    await ctx.close();
  }

  // --- Complete book selecting Exceptions only (#777, #778) ---
  for (const w of [320, 390, 1440]) {
    const { ctx, page, errors } = await H.newPage(browser, base, { width: w, height: 844, api: api("pro") });
    const input = { ...fixture, positions: fixture.positions.filter((p) => p.status === "assessed") };
    const handoff = { schema: "report-handoff/1", input, view: { book_id: input.book_id, cutoff: input.cutoff,
      selected: input.positions.map((p) => ({ id: p.id, kind: p.kind, label: p.id })), excluded: [] } };
    await ctx.addInitScript((h) => {
      if (location.search.includes("from=fixture")) sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(h));
      localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
    }, handoff);
    await page.clock.setFixedTime(Date.parse(input.cutoff) + 6 * 3600e3); // fresh book: old data is checked further down
    await page.goto(`${base}/dashboard/reports/?from=fixture&template=exceptions`);
    await page.getByRole("button", { name: "Preview report" }).click();
    const before = await frameText(page);
    ok(`${w}px: complete book selecting Exceptions only is labelled limited in preview and print`,
      /Exceptions-only report — not a complete book/.test(await page.locator("#pro-preview").innerText()) &&
      /Exceptions-only report — not a complete book/.test(before) && !/Complete report/.test(before));
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.reload();
    await page.locator("[data-open]").first().click();
    ok(`${w}px: resumed draft retains Exceptions-only selection`, /Exceptions-only report — not a complete book/.test(await frameText(page)));
    const stored = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("defiscoring.pro.reports.v1:")).sort().map((k) => [k, localStorage.getItem(k)]));
    const saved = await stored();
    calls.length = 0;
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-export=json]")]);
    const j = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
    await page.waitForFunction(() => /Download requested/.test(document.querySelector("#pr-export-status")?.textContent || ""));
    ok(`${w}px: JSON file carries the selected mode, no hidden holdings, and an honest download result`,
      j.output_mode === "exceptions_only" && j.positions.length === 0 && j.subtotals.length === 0 &&
      /not a complete book/.test(j.output_label) && /^defiscoring-exceptions-only-/.test(dl.suggestedFilename()) &&
      /confirm it was saved/.test(await page.locator("#pr-export-status").innerText()) && JSON.stringify(await stored()) === JSON.stringify(saved));
    // Simulate a platform where the click is accepted but no file is saved.
    await page.evaluate(() => { HTMLAnchorElement.prototype.click = function () {}; });
    await page.click("[data-export=csv]");
    await page.waitForFunction(() => /Download requested.*csv/.test(document.querySelector("#pr-export-status")?.textContent || ""));
    ok(`${w}px: an unconfirmed CSV request does not change the saved draft or make a report-bearing request`,
      /confirm it was saved/.test(await page.locator("#pr-export-status").innerText()) && JSON.stringify(await stored()) === JSON.stringify(saved) && calls.length === 0);
    ok(`${w}px: reflow and no page errors`, (await H.horizontalOverflow(page)) <= 0 && errors.length === 0, errors);
    // A stored draft that no longer fits is refused in words; the code is for the console.
    await page.evaluate(() => { for (const k of Object.keys(localStorage).filter((x) => x.startsWith("defiscoring.pro.reports.v1:"))) localStorage.setItem(k, localStorage.getItem(k).replace(/"scenarios":\[[^\]]*\]/g, '"scenarios":[{"id":"bad id"}]')); });
    await page.reload();
    await page.locator("[data-open]").first().click();
    const refused = await page.locator("#pr-freeze-error").innerText({ timeout: 5000 }).catch(() => "");
    ok(`${w}px: a report that cannot be built says so in words, without a code`, /^This report cannot be built from its data\. Nothing was changed\./.test(refused) && !/invalid|\(/.test(refused), refused);
    await ctx.close();
  }

  // --- phone Back, unsaved work, rename and discard (#776) ---
  {
    const { ctx, page, errors } = await open({ width: 390, height: 844, api: api("pro") });
    const press = (name) => page.getByRole("button", { name, exact: true }).click();
    const back = async (dir = "goBack") => { await page[dir](); await page.waitForTimeout(150); };
    const inLibrary = () => page.evaluate(() => !document.querySelector("#pro-reports").classList.contains("has-draft") && document.activeElement?.id === "pr-lib-h" && location.pathname === "/dashboard/reports/");
    await press("Lending stress"); await press("Preview report"); await page.waitForSelector("#pr-doc");
    await page.fill("#pr-title", "Quarter end"); await page.locator("#pr-title").blur();
    await back();
    ok("Back: returns to the library, not away from the page, and keeps the unsaved report", await inLibrary() && /not saved/.test(await page.locator("#pr-unsaved").innerText()));
    await press("Blank report");
    ok("another report cannot replace the unsaved one unasked", await page.evaluate(() => document.activeElement.id) === "pr-continue" && await page.locator("#pr-unsaved").count() === 1);
    await press("Continue");
    ok("Continue brings back the same edits", (await page.inputValue("#pr-title")) === "Quarter end");
    await press("Duplicate");
    ok("an unsaved report asks to be saved before it is duplicated", /Save this report first/.test(await page.locator("#pr-save-status").innerText()));
    await press("Save draft");
    await page.fill("#pr-name", "December loans"); await page.locator("#pr-name").blur();
    await page.waitForFunction(() => /Renamed/.test(document.querySelector("#pr-save-status").innerText));
    await back();
    ok("rename shows in the library, and a saved report leaves no unsaved notice", await inLibrary() && /December loans/.test(await page.locator("#pro-library").innerText()) && await page.locator("#pr-unsaved").count() === 0);
    await page.locator("#pr-search").pressSequentially("loans");
    ok("typing in the library search keeps the order of the letters and finds the report", (await page.inputValue("#pr-search")) === "loans" && (await page.locator("[data-open]").count()) === 1, await page.inputValue("#pr-search"));
    await page.locator("#pr-search").press("ControlOrMeta+a"); await page.keyboard.press("Delete");
    await back("goForward");
    ok("Forward opens the report again", (await page.inputValue("#pr-title")) === "Quarter end");
    await page.fill("#pr-name", "   "); await page.locator("#pr-name").blur();
    ok("an empty name is refused and the old one stays", (await page.inputValue("#pr-name")) === "December loans");
    await press("Duplicate");
    await press("Discard…"); await page.keyboard.press("Enter");
    ok("discard asks first, and Enter keeps the report", await page.locator("#pr-discard-yes").count() === 0 && /copy/.test(await page.inputValue("#pr-name")));
    await press("Discard…"); await press("Discard report"); await page.waitForTimeout(150);
    const left = await page.locator("[data-open]").allInnerTexts();
    ok("discard removes only the copy", await inLibrary() && left.join() === "December loans", left);
    await page.locator("[data-open]").click();
    await page.fill("#pr-title", "Changed"); await page.locator("#pr-title").blur();
    await press("Back to library"); await page.waitForSelector("#pr-unsaved");
    await press("Drop changes"); await page.locator("[data-open]").click();
    ok("dropped changes leave the saved report as it was", (await page.inputValue("#pr-title")) === "Quarter end");
    await back(); await back();
    ok("Back from the library leaves the page; no page errors", !page.url().includes("/dashboard/reports/") && errors.length === 0, [page.url(), errors]);
    await ctx.close();
  }

  // --- 320×568 ---
  {
    const { ctx, page } = await open({ width: 320, height: 568, api: api("pro") });
    const first = await page.getByRole("button", { name: "Blank report" }).boundingBox();
    ok("320×568: first action visible", first && first.y + first.height <= 568);
    await page.getByRole("button", { name: "Personal risk review" }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.waitForSelector("#pr-doc");
    ok("320px: labels and units retained", /USD/.test(await frameText(page)) && (await page.locator("label[for=pr-unit]").innerText()) === "Unit");
    ok("320px: no document overflow", (await H.horizontalOverflow(page)) <= 0);
    await ctx.close();
  }

  // --- widths and 200% text ---
  for (const w of [320, 360, 390, 430, 768, 1440]) {
    const { ctx, page } = await open({ width: w, height: 900, api: api("pro") });
    await page.getByRole("button", { name: "Lending stress" }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.waitForSelector("#pr-doc");
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    ok(`${w}px with 200% text: no document overflow`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    if (w === 1440) {
      const c = await page.locator("#pro-composer").boundingBox(), p = await page.locator("#pro-preview").boundingBox();
      ok("1440: split view, preview beside the active draft", p.x > c.x + c.width - 1);
    }
    await ctx.close();
  }

  // --- the document: whole words, tables that fit, as cards on a phone, everything on the page when printed ---
  // Words cut inside a table cell. A run marked .long (a hash, an address) is not a word.
  const cutWords = (frame) => frame.evaluate(() => {
    const cut = [], range = document.createRange(), walk = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) {
      if (!n.parentElement.closest("td,th") || n.parentElement.closest(".long")) continue;
      for (const m of n.data.matchAll(/[\p{L}\p{N}_.,]+/gu)) {
        range.setStart(n, m.index); range.setEnd(n, m.index + m[0].length);
        if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) cut.push(m[0]);
      }
    }
    return cut;
  });
  for (const [w, template] of [[320, "Personal risk review"], [390, "Personal risk review"], [390, "Lending stress"], [1440, "Personal risk review"], [1440, "Exceptions only"]]) {
    const { ctx, page, errors } = await open({ width: w, height: 900, api: api("pro") });
    await page.getByRole("button", { name: template }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.waitForFunction(() => /Verification/.test(document.querySelector("#pr-doc")?.contentDocument?.body?.innerText || ""));
    const frame = await (await page.$("#pr-doc")).contentFrame(), at = `${w}px ${template}`;
    const cut = await cutWords(frame);
    ok(`${at}: no word is broken inside a table cell`, cut.length === 0, cut);
    const fit = await frame.evaluate(() => ({ doc: document.documentElement.scrollWidth - innerWidth, over: [...document.querySelectorAll("table")].filter((t) => t.getBoundingClientRect().right > innerWidth + 1).map((t) => t.caption?.textContent) }));
    ok(`${at}: every table fits the page, and nothing scrolls sideways`, fit.doc <= 0 && fit.over.length === 0, fit);
    ok(`${at}: no stored date or code in the page or the document`, !/\d{4}-\d{2}-\d{2}T|\b(no_price|deployment_not_admitted|excluded_by_owner|positions_not_assessed)\b/.test(await page.locator("#pro-preview").innerText() + await page.locator("#pro-composer").innerText() + await frameText(page)));
    if (w === 1440) {
      // The same document on paper: the text width of an A4 and of a Letter page at the print margins.
      const html = await page.locator("#pr-doc").getAttribute("srcdoc"), paper = await ctx.newPage();
      await paper.emulateMedia({ media: "print" });
      for (const [size, mm] of [["A4", 210 - 28], ["Letter", 215.9 - 28]]) {
        await paper.setViewportSize({ width: Math.floor((mm / 25.4) * 96), height: 1000 });
        await paper.setContent(html);
        const over = await paper.evaluate(() => [...document.querySelectorAll("table")].filter((t) => t.getBoundingClientRect().right > innerWidth + 1 || getComputedStyle(t.parentElement).overflowX !== "visible").map((t) => t.caption?.textContent));
        ok(`${template} on ${size}: every table prints whole, with no word broken`, over.length === 0 && (await cutWords(paper)).length === 0, [over, await cutWords(paper)]);
      }
      await paper.close();
    }
    ok(`${at}: no console error`, errors.length === 0, errors);
    await ctx.close();
  }
  {
    const { ctx, page } = await open({ width: 390, height: 844, api: api("pro") });
    const caps = page.locator("#pro-caps"), fold = caps.locator("details");
    ok("what is switched off is folded under Not available yet, closed at first", /^Not available yet \(\d+\)$/.test((await fold.locator("summary").innerText()).trim()) && !(await fold.locator("li").first().isVisible()) && !/not enabled/i.test(await caps.innerText()));
    await fold.locator("summary").focus(); await page.keyboard.press("Enter");
    const n = Number(/\d+/.exec(await fold.locator("summary").innerText())[0]);
    ok("the fold opens by keyboard and lists each one; what works stays above", (await fold.locator("li").count()) === n && await fold.locator("li").first().isVisible() && /Personal PDF\s*✓ Included/.test(await caps.locator("table").innerText()), await caps.innerText());
    await ctx.close();
  }

  // --- storage denied ---
  {
    const { ctx, page } = await H.newPage(browser, base, { width: 390, height: 844, api: api("pro") });
    await ctx.addInitScript(() => { Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError"); } }); });
    await page.goto(`${base}/dashboard/reports/`);
    await page.waitForSelector("#pro-library h2");
    // Onboarding cannot remember a dismissal without storage; hide it for this check only.
    await page.addStyleTag({ content: "#defi-ob-backdrop,#defi-ob{display:none!important}" });
    ok("storage denied: explicit notice", /Local storage is unavailable/.test(await page.locator("#pro-library").innerText()));
    await page.getByRole("button", { name: "Blank report" }).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    ok("storage denied: no false saved badge, export offered", /Not saved/.test(await page.locator("#pr-save-status").innerText()) && /Export JSON/.test(await page.locator("#pr-save-status").innerText()));
    await ctx.close();
  }

  /* --- one report's settings, age, refresh, notes and templates (#777, #778) --- */
  const { portfolioHandoff } = await import("../assets/js/pro/handoff.js");
  const samples = await import("../assets/js/pro/screen-samples.js");
  const { comparisonDraft } = await import("../assets/js/pro/inbox.js");
  const { attachmentHandoff } = await import("../assets/js/pro/attachments.js");
  const { revisionFromDraft } = await import("../assets/js/pro/client-work.js");
  const DAY = 86400e3, ago = (ms) => new Date(Date.now() - ms).toISOString();
  const wallet = (n, at, value) => portfolioHandoff({ address: "0x" + String(n).repeat(40), fiat: "USD", updatedAt: at, positions: [{ chainId: "eth", symbol: "OWN", amount: 2, value_usd: value }] }).handoff;
  const press = (page, name) => page.getByRole("button", { name, exact: true }).click();
  const srcdoc = (page) => page.locator("#pr-doc").getAttribute("srcdoc");
  const file = async (page, kind) => { const [d] = await Promise.all([page.waitForEvent("download"), page.click(`[data-export=${kind}]`)]); return fs.readFileSync(await d.path(), "utf8"); };
  const arrive = async (page, h) => {
    await page.evaluate((v) => sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(v)), h);
    await page.goto(`${base}/dashboard/reports/?from=portfolio`); await page.waitForSelector("#pr-comp-h");
  };
  const preview = (page) => page.locator("#pro-preview").innerText();
  const drafts = (page) => page.evaluate(() => Object.entries(localStorage).filter(([k]) => /:draft:/.test(k)).map(([, v]) => JSON.parse(v)));
  const settled = async (label, fn) => { try { await fn(); } catch (e) { ok(label + ": completed", false, String(e).slice(0, 400)); } };

  const sized = async (width, height) => {
    const kind = width < 700 ? "phone" : "desktop";
    if (process.env.SHOTS) await settled(`${width}px pictures`, async () => {
      const { ctx, page } = await open({ width, height, api: api("pro") });
      await press(page, "Lending stress"); await shot(page, `${kind}-composer`);
      await press(page, "Preview report"); await frameText(page); await shot(page, `${kind}-preview`);
      await press(page, "Save draft"); await page.reload(); await page.waitForSelector("[data-open]"); await shot(page, `${kind}-library`);
      await ctx.close();
      const free = await open({ width, height, api: api("free") });
      await shot(free.page, `${kind}-free-denied`); await free.ctx.close();
    });
    await settled(`${width}px settings`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      await press(page, "Personal risk review"); await press(page, "Preview report"); await frameText(page);
      await page.fill("#pr-title", "Year <b>end"); await page.fill("#pr-period", "Q4 2026"); await page.selectOption("#pr-paper", "Letter");
      const html = await srcdoc(page), seen = await frameText(page);
      ok(`${width}px: title, period and paper reach the open preview`, /Year <b>end/.test(seen) && /Period Q4 2026/.test(seen) && /size:Letter/.test(html) && !/size:A4/.test(html), html.slice(0, 200));
      const pages = await (async () => { // the same document, printed by its own page rule
        const p = await ctx.newPage(); await p.setContent(html); const pdf = await p.pdf({ preferCSSPageSize: true }); await p.close(); return pdf.toString("latin1").match(/\/MediaBox\s*\[([^\]]*)\]/)[1].trim().split(/\s+/).map(Number);
      })();
      ok(`${width}px: the printed page is Letter`, Math.round(pages[2]) === 612 && Math.round(pages[3]) === 792, pages);
      // The export is pressed straight from the title field: the change must be in, and the press must not be lost.
      await page.fill("#pr-title", "Straight to file");
      const csv = await file(page, "csv"), j = JSON.parse(await file(page, "json"));
      ok(`${width}px: the CSV and JSON carry them too`, /\r\nmeta,,title,.*Straight to file/.test(csv) && /\r\nmeta,,period,.*Q4 2026/.test(csv) && j.title === "Straight to file" && j.period === "Q4 2026");
      ok(`${width}px: the sample is labelled as simulated at its own date, on screen and in every file`, /Simulated sample dated 2026-12-01/.test(await preview(page)) && /Simulated sample dated 2026-12-01/.test(html) && /simulated,.*Simulated sample/.test(csv) && /not current/.test(j.simulated));
      await page.click("#pr-logo");
      ok(`${width}px: the logo space shows in the preview, with no image`, /class="logo"/.test(await srcdoc(page)) && await page.frameLocator("#pr-doc").getByText("Logo space").isVisible() && await page.frameLocator("#pr-doc").locator("img").count() === 0);

      await shot(page, `${kind}-settings-letter`);

      // Printing: a closed dialog and a browser that cannot print. Neither is recorded as delivered.
      await press(page, "Save draft"); const [unprinted] = await drafts(page);
      const print = async (fn) => { await page.evaluate((f) => { document.querySelector("#pr-doc").contentWindow.print = f ? () => { window.printed = true; } : undefined; }, fn); await page.click("[data-export=pdf]"); await page.waitForFunction(() => document.querySelector("#pr-export-status").textContent); return page.innerText("#pr-export-status"); };
      const opened = await print(true), dialog = await page.evaluate(() => window.printed === true);
      await page.evaluate(() => { document.querySelector("#pr-export-status").textContent = ""; });
      const refused = await print(false);
      ok(`${width}px: a print dialog is never reported as a saved file`, dialog && /Print dialog opened/.test(opened) && !/saved\.|Downloaded/.test(opened), opened);
      ok(`${width}px: without print support the page says so and names what still works; the draft is unchanged`, /Printing is not available here/.test(refused) && /CSV or JSON/.test(refused) && /Straight to file/.test(await frameText(page)) && JSON.stringify((await drafts(page))[0]) === JSON.stringify(unprinted), refused);

      // Notes on a layout without a notes section.
      await press(page, "Back to library"); await press(page, "Blank report");
      ok(`${width}px: a layout without a notes section shows notes as off`, !(await page.isChecked("#pr-notes")) && !(await page.isVisible("#pr-note-own")));
      await page.click("#pr-notes");
      ok(`${width}px: turning notes on adds the section and the fields`, await page.locator('[data-sec="notes"]').count() === 1 && await page.isChecked("#pr-notes") && await page.isVisible("#pr-note-own"));
      const figures = async () => { const { positions, subtotals, scenarios, coverage, revision_digest } = JSON.parse(await file(page, "json")); return JSON.stringify({ positions, subtotals, scenarios, coverage, revision_digest }); };
      const before = await figures();
      await page.fill("#pr-note-own", "PRIVATE plan"); await page.fill("#pr-note-share", '=1+1 <img src=x onerror="parent.hit=1"> shared');
      const own = JSON.parse(await file(page, "json"));
      ok(`${width}px: notes change no figure; the private one is in the owner's file and not on paper`, await figures() === before && own.notes.some((n) => n.text === "PRIVATE plan" && n.kind === "commentary") && !/PRIVATE plan/.test(await srcdoc(page)));
      ok(`${width}px: a note is shown as commentary text, never run as markup`, /Commentary — not a computed figure/.test(await srcdoc(page)) && /=1\+1 <img/.test(await frameText(page)) && await page.evaluate(() => window.hit) === undefined);
      await shot(page, `${kind}-notes`);
      await page.click("#pr-recipient");
      const rcsv = await file(page, "csv"), rjson = await file(page, "json");
      ok(`${width}px: a recipient's copy has the shared note only, safe in a spreadsheet`, !/PRIVATE plan/.test(rcsv + rjson + await srcdoc(page)) && /\r\nnote,,note_recipient,commentary,.*"'=1\+1 /.test(rcsv));
      ok(`${width}px: no sideways scroll and no page errors`, (await H.horizontalOverflow(page)) <= 0 && errors.length === 0, errors);
      await ctx.close();
    });

    await settled(`${width}px templates`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      await press(page, "Lending stress"); await page.selectOption("#pr-paper", "Letter"); await page.click("#pr-logo"); await page.fill("#pr-title", "House style");
      await page.locator('[data-sec="loans"]').focus(); await page.keyboard.press("Alt+ArrowUp");
      await page.selectOption("#pr-ccy", "EUR");
      await press(page, "Save template"); ok(`${width}px: a template needs a name`, /name/.test(await page.innerText("#pr-tpl-status")));
      await page.fill("#pr-tpl-name", "House <i>"); await press(page, "Save template");
      ok(`${width}px: the template is saved and said so`, /Saved “House <i>”/.test(await page.innerText("#pr-tpl-status")));
      const raw = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.endsWith(":templates"))[0][1]);
      ok(`${width}px: it holds the layout only, no figure or note`, !/positions|12500|Owner-only|evidence/.test(raw), raw);
      await press(page, "Back to library"); await press(page, "Drop changes");
      await page.reload(); await page.waitForSelector("#pr-mine-h", { timeout: 5000 });
      await shot(page, `${kind}-templates`);
      await press(page, "House <i>");
      ok(`${width}px: a report starts from it after a reload`, await page.inputValue("#pr-title") === "House style" && await page.inputValue("#pr-paper") === "Letter" && await page.isChecked("#pr-logo") && await page.inputValue("#pr-ccy") === "EUR"
        && (await page.locator("[data-sec]").evaluateAll((e) => e.map((x) => x.dataset.sec))).slice(0, 2).join() === "loans,summary");
      await press(page, "Preview report"); ok(`${width}px: with the figures of its kind`, /1\.0625/.test(await frameText(page)));
      await press(page, "Back to library"); await press(page, "Drop changes");
      await press(page, "Rename template House <i>"); await page.fill("#pr-mine-name", "Office"); await page.keyboard.press("Enter");
      ok(`${width}px: rename`, await page.getByRole("button", { name: "Office", exact: true }).count() === 1 && await page.evaluate(() => document.activeElement.id) === "pr-mine-h");
      // On another open report.
      await press(page, "Blank report"); await press(page, "Use this template");
      ok(`${width}px: a template can be put on the open report`, await page.inputValue("#pr-title") === "House style" && await page.locator('[data-sec="loans"]').count() === 1);
      await press(page, "Back to library"); await press(page, "Drop changes");
      await press(page, "Delete template Office"); ok(`${width}px: deleting asks first`, await page.evaluate(() => document.activeElement.textContent) === "Keep it");
      await press(page, "Delete template"); await page.reload(); await page.waitForSelector("#pr-lib-h");
      ok(`${width}px: a deleted template is gone; no page errors`, await page.locator("[data-mine]").count() === 0 && (await H.horizontalOverflow(page)) <= 0 && errors.length === 0, errors);
      await ctx.close();
    });

    await settled(`${width}px age and refresh`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      await arrive(page, wallet(1, ago(3 * DAY), 111.25)); await press(page, "Preview report");
      ok(`${width}px: a real book past the limit is not shown as current`, await page.locator("#pr-doc").count() === 0 && await page.isVisible("#pr-hist") && await page.isVisible("#pr-refresh") && !/111\.25/.test(await preview(page)), await preview(page));
      await shot(page, `${kind}-old-data`);
      await page.click("#pr-refresh");
      ok(`${width}px: an unsaved report must be saved before a refresh`, /Save this report first/.test(await page.innerText("#pr-refresh-how")) && await page.evaluate(() => document.activeElement.id) === "pr-save");
      await page.click("#pr-hist");
      ok(`${width}px: the dated mode shows it, labelled historical, with the refresh beside it`, /Historical report/.test(await preview(page)) && /111\.25 USD/.test(await frameText(page)) && await page.isVisible("#pr-refresh"));
      await page.fill("#pr-title", "Kept title"); await page.fill("#pr-note-own", "copied words"); await press(page, "Save draft");
      const [was] = await drafts(page);
      await Promise.all([page.waitForURL(/\/dashboard\/portfolio\//), page.click("#pr-refresh")]);
      await arrive(page, wallet(1, ago(60e3), 222.5)); await press(page, "Preview report");
      const text = await frameText(page);
      ok(`${width}px: the refresh starts a new report with newer data and the same settings`, /222\.50 USD/.test(text) && !/111\.25/.test(text) && !/Historical/.test(text) && await page.inputValue("#pr-title") === "Kept title" && await page.inputValue("#pr-note-own") === "copied words" && /linked to the earlier report/.test(await page.innerText("#pr-refreshed")));
      ok(`${width}px: it names the earlier revision, on screen and in the file`, (await preview(page)).includes(was.revision_digest) && JSON.parse(await file(page, "json")).parent_revision === was.revision_digest);
      await shot(page, `${kind}-refreshed`);
      const now = await drafts(page);
      ok(`${width}px: the earlier report is unchanged`, now.length === 1 && JSON.stringify(now[0]) === JSON.stringify(was));
      await press(page, "Save draft"); ok(`${width}px: both are kept`, (await drafts(page)).length === 2);
      // Another wallet: a new report, not linked.
      await page.evaluate((r) => sessionStorage.setItem("defiscoring.pro.refresh", JSON.stringify(r)), { schema: "report-refresh/1", draft_id: was.id, book_id: was.book_id, parent_revision: was.revision_digest });
      await arrive(page, wallet(2, ago(60e3), 5)); await press(page, "Preview report"); await frameText(page);
      ok(`${width}px: another wallet's data is not linked to the earlier report, and the page says so`, /not linked/.test(await page.innerText("#pr-refresh-unlinked")) && JSON.parse(await file(page, "json")).parent_revision === null);
      // A book this page cannot read again.
      const other = wallet(3, ago(3 * DAY), 9); other.view.source = "inbox"; other.view.route = "/dashboard/inbox/";
      await arrive(page, other); await press(page, "Preview report");
      ok(`${width}px: where no newer data can be loaded, the page says what to do`, await page.locator("#pr-refresh").count() === 0 && /cannot load newer data/.test(await page.innerText("#pr-refresh-how")) && await page.getAttribute("#pr-refresh-how a", "href") === "/dashboard/inbox/");
      // A preview left open past the limit is not exported as current.
      await arrive(page, wallet(1, ago(60e3), 7)); await press(page, "Preview report"); await frameText(page);
      await page.clock.setFixedTime(Date.now() + 2 * DAY); await page.click("[data-export=csv]");
      ok(`${width}px: a preview that has gone old is not exported as current`, await page.isVisible("#pr-hist") && await page.locator("#pr-doc").count() === 0);
      ok(`${width}px: no sideways scroll and no page errors (age)`, (await H.horizontalOverflow(page)) <= 0 && errors.length === 0, errors);
      await ctx.close();
    });

    await settled(`${width}px one report's settings`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      const own = async () => ({ ccy: await page.inputValue("#pr-ccy"), recipient: await page.isChecked("#pr-recipient"), title: await page.inputValue("#pr-title"), note: await page.inputValue("#pr-note-own"), mode: await page.locator("#pr-hist").count() ? "asks" : /Historical/.test(await preview(page)) ? "historical" : "current" });
      const clean = { ccy: "USD", recipient: false, title: "", note: "", mode: "current" };
      // A: everything changed, historical, saved.
      await arrive(page, { ...wallet(1, ago(3 * DAY), 50), input: { ...wallet(1, ago(3 * DAY), 50).input, fx: { EUR: { rate: "0.5", as_of: ago(3 * DAY), evidence_id: "ev_fx" } } } });
      await press(page, "Preview report"); await page.click("#pr-hist"); await page.selectOption("#pr-ccy", "EUR"); await page.click("#pr-recipient"); await page.fill("#pr-title", "A title"); await page.fill("#pr-note-own", "A note");
      await press(page, "Save draft"); const [a] = await drafts(page);
      await page.click("#pr-close"); await page.locator("#pr-lib-h").waitFor();
      await press(page, "Personal risk review"); await press(page, "Preview report"); await frameText(page);
      ok(`${width}px: a new report starts from its own settings, not the last one's`, JSON.stringify(await own()) === JSON.stringify(clean), await own());
      await page.selectOption("#pr-ccy", "EUR"); await page.click("#pr-recipient");
      await press(page, "Back to library"); await press(page, "Continue");
      ok(`${width}px: an unsaved report comes back with its own settings`, await page.inputValue("#pr-ccy") === "EUR" && await page.isChecked("#pr-recipient"));
      await press(page, "Back to library"); await press(page, "Drop changes");
      await page.locator(`[data-open="${a.id}"]`).click(); await frameText(page);
      ok(`${width}px: a saved report opens with its own currency and dated mode, for its owner`, JSON.stringify(await own()) === JSON.stringify({ ccy: "EUR", recipient: false, title: "A title", note: "A note", mode: "historical" }) && /25\.00 EUR/.test(await frameText(page)), await own());
      // A book priced in another currency opens in it.
      const eur = wallet(4, ago(60e3), 30); eur.input.currency = "CHF"; eur.input.fx = { CHF: { rate: "0.8", as_of: ago(60e3), evidence_id: "ev_fx" } };
      await arrive(page, eur); await press(page, "Preview report");
      ok(`${width}px: a book opens in the currency it was priced in`, await page.inputValue("#pr-ccy") === "CHF" && /30\.00 CHF/.test(await frameText(page)));
      ok(`${width}px: no page errors (settings)`, errors.length === 0, errors);
      await ctx.close();
    });

    await settled(`${width}px sample books, saving and messages`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      const said = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector("#pro-live").textContent), re, { timeout: 3000 }).then(() => true, () => false);
      // The Risk inbox and Flows hand over invented books with a fixed date.
      const obs = samples.INBOX_OBSERVATIONS[0], book = samples.INBOX_BOOK;
      const inbox = { schema: "report-handoff/1", view: { source: "inbox", route: "/dashboard/inbox/", book_id: book.book_id, cutoff: book.cutoff, selected: [], excluded: [] }, input: comparisonDraft(obs, [{ id: "s_015", shock: "-0.15", label: "−15%" }], book) };
      const flows = attachmentHandoff({ source: "flows", route: "/dashboard/flows/", book_id: "bk_sample", cutoff: "2026-11-30", attachments: [{ id: "att_x", kind: "incident", book_id: "bk_sample", as_of: "2026-11-30T00:00:00Z", title: "Sample section", source_route: "/dashboard/flows/", rows: [{ label: "a", value: "b" }], notes: [] }] });
      for (const [name, h, day] of [["inbox", inbox, "2026-12-10"], ["flows", flows, "2026-11-30"]]) {
        await arrive(page, h); await press(page, "Preview report");
        const open = await page.locator("#pr-doc").count() === 1, label = new RegExp(`Simulated sample dated ${day}`);
        ok(`${width}px: the ${name} sample previews at once, labelled simulated at its own date everywhere`, open && label.test(await preview(page)) && label.test(await frameText(page)) && !/Mode current/.test(await frameText(page))
          && label.test(JSON.parse(await file(page, "json")).simulated) && label.test(await file(page, "csv")) && /simulated data/.test(await page.innerText("#pro-composer")), await preview(page));
      }

      // Saving a template keeps the wallet panel.
      const scoped = wallet(1, ago(60e3), 50), at = scoped.input.cutoff;
      const row = { section: "aave", market: "m1", account_id: "acct_1", account_label: "Main", chain: "eth", status: "assessed", evidence_ids: [scoped.input.evidence[0].id], observed_at: at, unit_scale: null };
      scoped.input.wallet_scope = [{ ref: "acct_1", label: "Main", state: "included" }, { ref: "acct_2", label: "Cold", state: "excluded" }];
      scoped.input.positions = [{ ...row, id: "c1", kind: "collateral", asset: "ETH", value: "1000", quantity: "1", liquidation_threshold: "0.8" }, { ...row, id: "d1", kind: "debt", asset: "USDC", value: "900", quantity: "900" }];
      await arrive(page, scoped); const panel = await page.innerText("#pr-wallet-summary");
      await page.fill("#pr-period", "Week 1"); await page.fill("#pr-tpl-name", "By Enter"); await page.keyboard.press("Enter");
      ok(`${width}px: Enter saves the template, and the wallet panel stays`, /Saved “By Enter”/.test(await page.innerText("#pr-tpl-status")) && /0\.8889/.test(panel) && await page.innerText("#pr-wallet-summary") === panel, panel);
      ok(`${width}px: a template does not keep a period label`, !/Week 1/.test(await page.evaluate(() => Object.entries(localStorage).find(([k]) => k.endsWith(":templates"))[1])));

      // Nothing is called updated when no document shows, and withheld notes are explained.
      await arrive(page, wallet(1, ago(60e3), 50)); await press(page, "Preview report"); await frameText(page);
      await page.fill("#pr-title", "a"); await page.locator("#pr-title").blur();
      ok(`${width}px: a change to an open preview is announced`, await said("^Preview updated$"));
      await page.selectOption("#pr-ccy", "EUR"); await said("No dated EUR rate");
      await page.fill("#pr-title", "b"); await page.locator("#pr-title").blur(); await page.selectOption("#pr-paper", "Letter"); await page.click("#pr-logo"); await page.waitForTimeout(100);
      ok(`${width}px: without a document no update is announced`, await page.locator("#pr-doc").count() === 0 && !/Preview updated/.test(await page.locator("#pro-live").textContent()));
      const rule = () => page.innerText("#pr-note-rule"); const usual = await rule();
      const pulled = wallet(1, ago(60e3), 50); pulled.input.evidence[0].status = "retracted";
      await arrive(page, pulled); await press(page, "Preview report"); await page.fill("#pr-note-own", "mine");
      ok(`${width}px: a withheld report says that notes are left out of its files`, /only in your own CSV and JSON/.test(usual) && /both notes are left out/.test(await rule()) && !/only in your own/.test(await rule()) && JSON.parse(await file(page, "json")).notes.length === 0, await rule());

      // A template with notes off says what happens to written notes.
      await arrive(page, wallet(1, ago(60e3), 50)); await page.click("#pr-notes"); await page.fill("#pr-tpl-name", "No notes"); await press(page, "Save template");
      await page.click("#pr-notes"); await page.fill("#pr-note-share", "HELLO"); await page.fill("#pr-period", "My week"); await press(page, "Use this template");
      ok(`${width}px: a template with notes off says the notes are hidden, not lost; the period label stays`, /your notes are not shown/.test(await page.innerText("#pr-tpl-status")) && !/HELLO/.test(await srcdoc(page)) && await page.inputValue("#pr-period") === "My week", await page.innerText("#pr-tpl-status"));
      await page.click("#pr-notes"); ok(`${width}px: turning notes on brings them back`, await page.inputValue("#pr-note-share") === "HELLO" && /HELLO/.test(await frameText(page)));
      await press(page, "Back to library"); await press(page, "Drop changes").catch(() => {});
      ok(`${width}px: no page errors (sample books)`, errors.length === 0, errors);
      await ctx.close();
    });

    await settled(`${width}px what a refresh carries over`, async () => {
      const { ctx, page, errors } = await open({ width, height, api: api("pro") });
      const old = wallet(1, ago(3 * DAY), 50); old.input.fx = { EUR: { rate: "0.5", as_of: ago(3 * DAY), evidence_id: "ev_fx" } };
      await arrive(page, old); await press(page, "Preview report"); await page.click("#pr-hist"); await page.selectOption("#pr-ccy", "EUR"); await page.fill("#pr-period", "Week of 1 December"); await press(page, "Save draft");
      await Promise.all([page.waitForURL(/\/dashboard\/portfolio\//), page.click("#pr-refresh")]);
      await arrive(page, wallet(1, ago(60e3), 60)); await press(page, "Preview report");
      const notice = await page.locator("#pr-changes").innerText({ timeout: 2000 }).catch(() => ""), text = await frameText(page);
      ok(`${width}px: a refresh does not print the old period label, and says so`, !/Week of 1 December/.test(text) && /“Week of 1 December” was not copied/.test(notice), notice);
      ok(`${width}px: a refresh that cannot keep the currency says so`, await page.inputValue("#pr-ccy") === "USD" && /Amounts are in USD, because this data has no dated EUR rate/.test(notice), notice);
      const asked = []; page.on("dialog", (d) => { asked.push(d.type()); d.dismiss().catch(() => {}); });
      await page.evaluate(() => { location.reload(); }); await page.waitForTimeout(500);
      ok(`${width}px: leaving an unsaved refresh asks first`, asked.join() === "beforeunload" && await page.locator("#pr-refreshed").count() === 1, asked);
      await press(page, "Save draft"); await page.reload(); await page.waitForSelector("#pro-library h2");
      ok(`${width}px: once saved it asks nothing; no page errors`, asked.length === 1 && (await drafts(page)).length === 2 && errors.length === 0, [asked, errors]);
      await ctx.close();
    });

    await settled(`${width}px saved while the data is old`, async () => {
      const { ctx, page } = await open({ width, height, api: api("pro") });
      await page.evaluate((v) => sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(v)), wallet(1, ago(60e3), 77));
      await page.goto(`${base}/dashboard/reports/?from=portfolio&template=multi_asset_exposure`); await press(page, "Preview report"); await frameText(page); await press(page, "Save draft");
      const [{ id }] = await drafts(page);
      await page.clock.setFixedTime(Date.now() + 3 * DAY);
      await page.goto(`${base}/dashboard/reports/?draft=${id}`); await page.waitForSelector("#pr-hist");
      await page.click("#pr-notes"); await page.fill("#pr-note-share", "my words"); await press(page, "Save draft");
      const [d] = await drafts(page);
      ok(`${width}px: a layout changed while the old-data question shows is saved with its own digest`, d.status === "previewed" && d.layout.sections.includes("notes") && revisionFromDraft(d).ok, revisionFromDraft(d).reason);
      await ctx.route("**/api/v2/reports/capabilities", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(caps.resolveCapabilities({ account: { id: "u1", plan: "pro", plan_status: "expired" }, flags: { pro_reports: true } })) }));
      await page.goto(`${base}/dashboard/reports/?draft=${id}`); await page.waitForSelector("#pro-preview [role=alert]");
      await page.click('[data-move="notes"][data-d="-1"]'); await page.click("#pr-hist", { timeout: 3000 }).catch(() => {});
      const shown = await page.locator("#pr-doc").count() === 1;
      ok(`${width}px: lapsed plan: that report still opens under its own date, also after another layout change`, shown && /77\.00 USD/.test(await frameText(page)) && /my words/.test(await frameText(page)), await preview(page));
      await ctx.close();
    });
  };
  await Promise.all([sized(390, 844), sized(1440, 900)]);

  await settled("lapsed plan, own book", async () => {
    const { ctx, page } = await open({ width: 390, height: 844, api: api("pro") });
    await arrive(page, wallet(1, ago(60e3), 77)); await press(page, "Preview report"); await frameText(page); await press(page, "Save draft");
    await arrive(page, wallet(2, ago(3 * DAY), 88)); await press(page, "Preview report"); await press(page, "Save draft");
    const saved = await drafts(page), seen = saved.find((d) => d.input.positions[0].value === "77"), unseen = saved.find((d) => d.input.positions[0].value === "88");
    ok("a report whose figures were never shown is not saved as previewed", seen.status === "previewed" && unseen.status === "draft" && !unseen.revision_digest, [seen.status, unseen.status]);
    await ctx.route("**/api/v2/reports/capabilities", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(caps.resolveCapabilities({ account: { id: "u1", plan: "pro", plan_status: "expired" }, flags: { pro_reports: true } })) }));
    await page.clock.setFixedTime(Date.now() + 5 * DAY);
    await page.goto(`${base}/dashboard/reports/?draft=${seen.id}`); await page.waitForSelector("#pr-hist");
    ok("lapsed plan: an old previewed report is not called current, and offers no new report", !/77\.00/.test(await preview(page)) && await page.locator("#pr-refresh").count() === 0 && /not available/.test(await page.innerText("#pr-refresh-how")));
    await page.click("#pr-hist");
    ok("lapsed plan: it still opens under its own date, with its files", /77\.00 USD/.test(await frameText(page)) && /Historical report/.test(await preview(page)) && await page.isEnabled("[data-export=csv]"));
    await press(page, "Save draft"); await page.goto(`${base}/dashboard/reports/?draft=${seen.id}`);
    ok("lapsed plan: and again after it is saved and reloaded", /77\.00 USD/.test(await frameText(page)));
    await page.goto(`${base}/dashboard/reports/?draft=${unseen.id}`); await page.waitForSelector('#pro-preview [role="alert"]');
    ok("lapsed plan: a report whose figures were never shown stays closed", await page.locator("#pr-hist, #pr-doc").count() === 0);
    await ctx.close();
  });

  // --- Free and unknown plan ---
  {
    const { ctx, page } = await open({ width: 390, height: 844, api: api("free") });
    ok("Free: creation disabled with the plan reason", await page.getByRole("button", { name: "Lending stress" }).isDisabled() && /included in Pro/.test(await page.locator("#pro-library").innerText()));
    await ctx.close();
    const u = await open({ width: 390, height: 844, api: api("pro", { capsStatus: 503 }) });
    ok("capabilities unreachable: plan-unknown notice, creation paused", /could not be confirmed/.test(await u.page.locator("#pro-caps").innerText()) && await u.page.getByRole("button", { name: "Blank report" }).isDisabled());
    await u.ctx.close();
  }

  // --- plan lapses after a preview: the saved, previewed draft still reopens locally (PR #907 review) ---
  {
    const { ctx, page, errors } = await open({ width: 1280, height: 900, api: api("pro") });
    await page.getByRole("button", { name: "Lending stress" }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.waitForSelector("#pr-doc");
    ok("a new draft's first preview makes no freshness claim (only a resumed draft does)", (await page.locator("#pr-freshness").count()) === 0);
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.getByRole("button", { name: "Blank report" }).click().catch(() => null);
    await ctx.route("**/api/v2/reports/capabilities", (r) => r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(caps.resolveCapabilities({ account: { id: "u1", plan: "pro", plan_status: "expired" }, flags: { pro_reports: true } })) }));
    await page.reload(); await page.waitForSelector("#pro-library h2");
    await page.locator("[data-open]").first().click();
    await page.waitForSelector("#pr-doc", { timeout: 5000 }).catch(() => null);
    ok("lapsed plan: a previewed draft reopens after reload with its preview", (await page.locator("#pr-doc").count()) === 1 && /1\.0625/.test(await frameText(page)));
    {
      const fr = page.locator("#pr-freshness");
      const age = (Date.now() - Date.parse(fixture.cutoff)) / 3600e3;
      const want = age > 24 ? "stale" : "current";
      ok(`resumed draft states whether its sources are stale (${want}), announced as a status`, (await fr.count()) === 1 && (await fr.getAttribute("data-freshness")) === want && (await fr.getAttribute("role")) === "status" && (want === "current" || /stale/.test(await fr.innerText())), await fr.count() ? await fr.innerText() : "absent");
    }
    ok("lapsed plan: its local exports stay available", (await page.locator("[data-export=csv]").count()) === 1 && await page.locator("[data-export=csv]").isEnabled());
    ok("no page errors (lapse reopen)", errors.length === 0, errors);
    await ctx.close();
  }
  {
    // Control: a draft that was never previewed gets no preview after the plan lapses.
    const { ctx, page } = await open({ width: 1280, height: 900, api: api("pro") });
    await page.getByRole("button", { name: "Lending stress" }).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await ctx.route("**/api/v2/reports/capabilities", (r) => r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(caps.resolveCapabilities({ account: { id: "u1", plan: "pro", plan_status: "expired" }, flags: { pro_reports: true } })) }));
    await page.reload(); await page.waitForSelector("#pro-library h2");
    await page.locator("[data-open]").first().click();
    await page.waitForTimeout(300);
    ok("lapsed plan: a never-previewed draft is not previewed", (await page.locator("#pr-doc").count()) === 0 && (await page.locator('#pro-preview [role="alert"]').count()) === 1);
    await ctx.close();
  }

  // --- offline packet (#870) ---
  {
    const { ctx, page, errors } = await open({ width: 390, height: 844, api: api("pro") });
    const { readPacket } = await import("../assets/js/pro/offline-reader.js");
    const pick = async (name, text) => { await page.setInputFiles("#pr-check-file", { name, mimeType: "application/json", buffer: Buffer.from(text) }); await page.waitForSelector("#pr-check-result [data-packet]"); return page.locator("#pr-check-result").innerText(); };
    await page.getByRole("button", { name: "Lending stress" }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.locator("#pr-packet summary").focus(); await page.keyboard.press("Enter");
    ok("offline packet: the warning is read before the download", /cannot be recalled/.test(await page.locator("#pr-packet").innerText()));
    await page.click("[data-export=packet]");
    ok("offline packet: a layout without the assets says why there is no file", /needs the Exposure and Loans sections/.test(await page.locator("#pr-export-status").innerText()));
    await page.click("#pr-close");
    await page.click("#pr-drop");
    await page.getByRole("button", { name: "Personal risk review" }).click();
    await page.getByRole("button", { name: "Preview report" }).click();
    await page.locator("#pr-packet summary").click();
    calls.length = 0;
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-export=packet]")]);
    const text = fs.readFileSync(await dl.path(), "utf8"), read = readPacket(text);
    ok("offline packet: the reader recomputes the report's figures", /^defiscoring-offline-2026-12-01-[0-9a-f]{12}\.json$/.test(dl.suggestedFilename()) && read.matches_published && read.recomputed.subtotal_usd === "13750.00" && read.recomputed.loans[0].health_factor === "1.2500", read);
    ok("offline packet: the sample is labelled as simulated", /imulated/.test(read.simulated || ""), read.simulated);
    await page.locator("#pr-check summary").focus(); await page.keyboard.press("Enter");
    const good = await pick("packet.json", text);
    ok("packet check: the figures of a good file, its date, and that it may not be current", /13750\.00 USD/.test(good) && /1\.2500/.test(good) && /2026-12-01/.test(good) && /cannot tell whether they are still current/.test(good), good);
    const bad = await pick("packet.json", text.replace('"12500"', '"12501"'));
    ok("packet check: a changed file shows no figure", /checksum does not match/.test(bad) && !/13750|12501|1\.25/.test(bad), bad);
    ok("offline packet: nothing is uploaded", calls.length === 0, calls);
    for (const width of [320, 390, 1440]) { await page.setViewportSize({ width, height: 844 }); ok(`offline packet: no overflow at ${width}px`, (await H.horizontalOverflow(page)) <= 0); }
    ok("offline packet: no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  {
    const { ctx, page } = await open({ width: 390, height: 844, api: api("free") });
    ok("packet check: works without a paid plan", await page.locator("#pr-check").count() === 1 && await page.locator("[data-export=packet]").count() === 0);
    await ctx.close();
  }

  // --- account change ---
  {
    const { ctx, page } = await open({ width: 1280, height: 900, api: api("pro") });
    await page.getByRole("button", { name: "Blank report" }).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await ctx.route("**/api/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"user":{"id":"u2"}}' }));
    await page.reload(); await page.waitForSelector("#pro-library h2");
    ok("account change: the previous user's drafts are not listed", (await page.locator("[data-open]").count()) === 0);
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\npro-ui: ${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
