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

  // --- the document: whole words, tables in their own frame on screen, everything on the page when printed ---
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
    const fit = await frame.evaluate(() => ({ doc: document.documentElement.scrollWidth - innerWidth, frames: [...document.querySelectorAll(".wide")].every((d) => d.scrollWidth <= d.clientWidth || getComputedStyle(d).overflowX === "auto"), named: [...document.querySelectorAll(".wide")].every((d) => d.tabIndex === 0 && d.getAttribute("aria-label").length > 7), tables: document.querySelectorAll("table").length === document.querySelectorAll(".wide > table").length }));
    ok(`${at}: a wide table scrolls in its own frame, the document does not`, fit.doc <= 0 && fit.frames && fit.named && fit.tables, fit);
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
