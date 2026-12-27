// /dashboard/usage/ in headless Chromium on a flag-on build (#856, #860, #861).
//   SITE_DIR=<dir built with pro_shell: true> node test/pro-usage.cjs [--shots <dir>]
// Build one without touching the default output:
//   set pro_shell: true in a copy of _config.yml, then
//   SITE_OUT=/tmp/site-on node scripts/build-site.mjs
//
// Emulated widths and zoom only. Not a real device and not a screen reader:
// roles, names, focus order and live regions are checked by script.
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (!fs.existsSync(path.join(H.SITE, "dashboard/usage/index.html"))) { console.error(`No dashboard/usage/ in ${H.SITE}. Build a flag-on site and set SITE_DIR (see header).`); process.exit(2); }

(async () => {
  const c = H.counter();
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const forbiddenCalls = [];
  const api = (url, route) => {
    if (/checkout|billing|inference|specialist|workers-ai|top-up/i.test(url.pathname)) forbiddenCalls.push(url.pathname);
    const body = {
      "/api/auth/me": { success: true, user: { id: "u_usage_fixture" }, subscription: { tier: "pro" } },
      "/api/wallets": { success: true, wallets: [] },
    }[url.pathname] || {};
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  };
  const open = async (q, width, height, opts = {}) => {
    const r = await H.newPage(browser, base, { width, height, api, ...opts });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await r.page.goto(base + "/dashboard/usage/" + q);
    await r.page.waitForSelector("#pu-rights tbody tr", { state: "attached" });
    return r;
  };
  const shot = async (page, name, full = true) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + ".png"), fullPage: full, animations: "disabled" }); } };

  try {
    // ── default at 390×844: plan rights, quote, explicit acceptance by keyboard ──
    {
      const { page, ctx, errors } = await open("", 390, 844);
      const P = page;
      c.check("labelled Sample and simulated; no page errors", /sample/i.test(await P.locator("#pu-h").innerText()) && /simulated data/.test(await P.locator("#pu-notice").innerText()) && errors.length === 0, errors);
      await P.locator("#pu-rights-details summary").click();
      const rights = await P.locator("#pu-rights").innerText();
      const count = (text) => ["Nothing metered", "Unavailable", "Hosted AI (metered)"].map((use) => text.split("\n").filter((line) => line.trim() === use).length).join();
      // The report switch is written into the page at build time; the other position is served to a second page.
      const on = await P.locator("#pu-root").getAttribute("data-report-preview") === "true";
      const flipped = await H.newPage(browser, base, { width: 390, height: 844, api });
      await flipped.page.route("**/dashboard/usage/", async (route) => {
        const response = await route.fetch();
        return route.fulfill({ response, body: (await response.text()).replace(/data-report-preview="(true|false)"/, `data-report-preview="${!on}"`) });
      });
      await flipped.page.goto(base + "/dashboard/usage/");
      await flipped.page.waitForSelector("#pu-rights tbody tr", { state: "attached" });
      await flipped.page.evaluate(() => { document.querySelector("#pu-rights-details").open = true; });
      const other = await flipped.page.locator("#pu-rights").innerText();
      const [withReports, withoutReports] = on ? [rights, other] : [other, rights];
      c.check("#856 plan, reports on: ten actions use nothing metered; only the hosted review is metered", count(withReports) === "10,0,1", withReports);
      c.check("#856 plan, reports off: the four report actions are unavailable; nothing else changes", count(withoutReports) === "6,4,1", withoutReports);
      await flipped.ctx.close();
      c.check("#856 assistants you bring: billed by their provider, never on this statement", /billed by its provider, not by DeFi Scoring/.test(await P.locator("#pu-ext").innerText()));
      const sum = await P.locator("#pu-quote-sum").innerText();
      c.check("#860 quote: estimate, hard maximum, validity, allowance, price book", /USD 0\.0145125/.test(sum) && /USD 0\.02295/.test(sum) && /10 min 00 s/.test(sum) && /USD 0\.04/.test(sum) && /synthetic-2026-12-15/.test(sum), sum);
      c.check("#856 accept is unavailable until separate opt-in", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "true" && /Turn on hosted AI first/.test(await P.locator("#pu-accept-why").innerText()));
      await P.locator("#pu-accept").click({ force: true });
      c.check("#856 pressing accept before opt-in moves focus to the opt-in", (await P.evaluate(() => document.activeElement.id)) === "pu-hosted-opt-in" && await P.locator("#pu-accept-tick").isDisabled());
      await P.keyboard.press("Space");
      c.check("#860 opt-in alone cannot accept the charge", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "true" && /Tick the box/.test(await P.locator("#pu-accept-why").innerText()));
      // aria-disabled keeps the button focusable and pressable (it explains why); force the press a person can make.
      await P.locator("#pu-accept").click({ force: true });
      c.check("#860 pressing accept unticked starts nothing and moves focus to the tick box", await P.locator("#pu-rcpt").isHidden() && (await P.evaluate(() => document.activeElement.id)) === "pu-accept-tick");
      c.check("#860 the tick box has an accessible name stating the maximum", /accept a charge of up to USD 0\.02295/.test(await P.locator("#pu-accept-tick").evaluate((e) => e.labels[0].innerText)));
      await P.keyboard.press("Space");
      c.check("#860 ticking enables accept and says nothing is reserved yet", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "false" && /Nothing has been reserved yet/.test(await P.locator("#pu-accept-why").innerText()));
      await shot(P, "usage-390-quote-ticked", false);
      await P.keyboard.press("Tab");
      c.check("keyboard order: tick box → accept", (await P.evaluate(() => document.activeElement.id)) === "pu-accept");
      await P.keyboard.press("Enter");
      await P.waitForSelector("#pu-rcpt:not([hidden])");
      c.check("#860 after acceptance: hold, charge and release are stated; focus moves to the receipt", /up to USD 0\.02295 was held/.test(await P.locator("#pu-quote-status").innerText()) && /USD 0\.0145125 charged, USD 0\.0084375 released/.test(await P.locator("#pu-quote-status").innerText()) && (await P.evaluate(() => document.activeElement.id)) === "pu-rcpt-h");
      const rc = await P.locator("#pu-rcpt").innerText();
      c.check("#860 receipt: specialists, shared editor, waived retry, price book", /Portfolio specialist/.test(rc) && /Shared editor/.test(rc) && /Not charged: superseded internal retry/.test(rc) && /synthetic-2026-12-15/.test(rc), rc.slice(0, 300));
      const specialist = P.locator("#pu-rcpt-lines tbody tr").filter({ hasText: "Portfolio specialist" });
      const editor = P.locator("#pu-rcpt-lines tbody tr").filter({ hasText: "Shared editor" });
      c.check("#860 receipt reports input and output counts by task", await specialist.locator('[data-label="Input tokens"]').innerText() === "2,000" && await specialist.locator('[data-label="Output tokens"]').innerText() === "350" && /3,000[\s\S]*450/.test(await editor.innerText()));
      await shot(P, "usage-390-receipt", false);
      c.check("#860 the same acceptance cannot be pressed twice", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "true" && await P.locator("#pu-accept-tick").isDisabled());
      const st = await P.locator("#pu-stm").innerText();
      c.check("#860 statement: subscription, quota, held, runs, reversal, credits, invoice are separate", ["Subscription", "API data quota", "Held for running AI work", "Hosted AI run", "Reversal", "Credits", "Invoice INV-SIM-2026-12"].every((k) => st.includes(k)), st.slice(0, 400));
      c.check("#860 statement: exact total and once-rounded total; collection disabled; unknown invoice not zero", /USD 0\.0135125/.test(st) && /USD 0\.01\b/.test(st) && /No payment is collected/.test(st) && /amount unknown, not zero/.test(st));
      const [dl] = await Promise.all([P.waitForEvent("download"), P.locator("#pu-csv").click()]);
      const csv = fs.readFileSync(await dl.path(), "utf8");
      c.check("#860 statement CSV downloads locally with the exact total and dispute reference", dl.suggestedFilename() === "statement-2026-12-sample.csv" && /total_exact,,0\.0135125/.test(csv) && /DSP-SAMPLE-01/.test(csv) && /Disputed \(DSP-SAMPLE-01 · open\)/.test(st));
      const usage = await P.locator("#pu-history").innerText();
      c.check("#860 history shows canceled with zero billed, pending with hold, and settled with reversal", /Canceled before dispatch[\s\S]*USD 0\.0 billed/.test(usage) && /Pending reconciliation[\s\S]*USD 0\.006 held/.test(usage) && /Settled with reversal/.test(usage));
      await P.locator("#pu-duplicate").click();
      c.check("#860 repeating a request returns its original run without a second charge", /The original run.*No new run or charge/.test(await P.locator("#pu-duplicate-status").innerText()) && await P.locator("#pu-history tbody tr").count() === 3);
      c.check("phone: no horizontal scroll at 390", (await H.horizontalOverflow(P)) <= 0, await H.horizontalOverflow(P));
      await shot(P, "usage-390-after-accept");
      await ctx.close();
    }

    // ── ceiling and recurring controls ──
    {
      const { page: P, ctx } = await open("", 1440, 900);
      await P.locator("#pu-quote-link").click();
      await P.getByText("Show models, rates and tokens", { exact: true }).click();
      await P.locator("#pu-hosted").evaluate((h) => h.scrollIntoView({ block: "start" }));
      await shot(P, "usage-1440-quote", false);
      await P.locator("#pu-statement").evaluate((h) => h.scrollIntoView({ block: "start" }));
      await shot(P, "usage-1440-statement", false);
      c.check("#860 ceiling: a 0.031 run is refused before any spend", /would be exceeded\. Nothing was reserved/.test(await P.locator("#pu-ceil-sum").innerText()));
      await P.fill("#pu-ceil-input", "1e3");
      await P.locator("#pu-ceil-form button[type=submit]").click();
      c.check("#860 ceiling: an invalid amount is refused, marked invalid and focused", /Enter an amount in USD/.test(await P.locator("#pu-ceil-msg").innerText()) && (await P.locator("#pu-ceil-input").getAttribute("aria-invalid")) === "true" && (await P.evaluate(() => document.activeElement.id)) === "pu-ceil-input");
      await P.fill("#pu-ceil-input", "0.01");
      await P.keyboard.press("Enter");
      c.check("#860 ceiling: lowering below use is allowed and says accepted runs are kept", /USD 0\.01 in this sample only/.test(await P.locator("#pu-ceil-msg").innerText()) && /no new AI run will start until next month/.test(await P.locator("#pu-ceil-msg").innerText()));
      c.check("#860 lowering the ceiling blocks the quote without changing past holds", /Ceiling[\s\S]*USD 0\.01[\s\S]*USD 0\.0195125/.test(await P.locator("#pu-ceil-sum").innerText()) && await P.locator("#pu-accept-tick").isDisabled() && /USD 0\.0 of AI allowance/.test(await P.locator("#pu-quote-warn").innerText()));
      const hist = await P.locator("#pu-rec-hist").innerText();
      c.check("#861 history: two holds, a third nonbillable skip, and drafts left unissued and unsent", (hist.match(/Hold reserved/g) || []).length === 2 && /Skipped: Your monthly AI ceiling would be exceeded/.test(hist) && /USD 0 \(not billable\)/.test(hist) && (hist.match(/Unissued · unsent/g) || []).length === 3, hist);
      const recSum = await P.locator("#pu-rec-sum").innerText();
      c.check("#861 local schedule separates the next check from the next affordable review", /2026-12-28 08:00 Europe\/Zurich/.test(recSum) && /2027-01-04 08:00 Europe\/Zurich/.test(recSum) && /Book North · Book North owner/.test(recSum));
      await P.locator("#pu-recurring summary").focus();
      await P.keyboard.press("Enter");
      c.check("#861 keyboard preview shows timezone, end date, maximum occurrences, and allowed models and data", /2027-03-31[\s\S]*Scheduled occurrences in December[\s\S]*4[\s\S]*gpt-oss-20b[\s\S]*positions, flows/.test(await P.locator("#pu-rec-preview").innerText()));
      await P.locator("#pu-recurring").evaluate((node) => node.scrollIntoView({ block: "start" }));
      await shot(P, "recurring-1440-preview", false);
      await P.locator("[data-act=pause]").click();
      c.check("#861 pause: no next review; focus on Resume", /None while not active/.test(await P.locator("#pu-rec-sum").innerText()) && (await P.evaluate(() => document.activeElement.dataset.act)) === "resume");
      await P.keyboard.press("Enter");
      c.check("#861 resume after your own pause needs no reconfirmation", /^Active$/.test((await P.locator("#pu-rec-status").innerText()).trim()));
      await P.locator("[data-act=cancel]").click();
      c.check("#861 cancel asks first; focus starts on the safe choice", await P.locator("#pu-dlg").evaluate((d) => d.open) && (await P.evaluate(() => document.activeElement.id)) === "pu-dlg-cancel");
      await P.keyboard.press("Escape");
      c.check("#861 Escape keeps it and returns focus to Cancel", !(await P.locator("#pu-dlg").evaluate((d) => d.open)) && /^Active$/.test((await P.locator("#pu-rec-status").innerText()).trim()) && (await P.evaluate(() => document.activeElement.dataset.act)) === "cancel");
      await P.locator("[data-act=cancel]").click();
      await P.locator("#pu-dlg-ok").click();
      c.check("#861 cancelled: no actions left, status says nothing more is charged, focus on the status", /No further reviews will run or be charged/.test(await P.locator("#pu-rec-status").innerText()) && (await P.locator("#pu-rec-actions button").count()) === 0 && (await P.evaluate(() => document.activeElement.id)) === "pu-rec-status");
      c.check("desktop: no horizontal scroll at 1440", (await H.horizontalOverflow(P)) <= 0);
      await shot(P, "usage-1440");
      await ctx.close();
    }

    // ── each sample state ──
    const states = [
      ["tight", async (P) => /smaller run without the shared editor fits: up to USD 0\.01125/.test(await P.locator("#pu-quote-warn").innerText()) && await P.locator("#pu-accept-tick").isDisabled(), "#860 allowance short: smaller price and the included calculation offered; accept unavailable"],
      ["none", async (P) => /included calculation still works and costs nothing/.test(await P.locator("#pu-quote-warn").innerText()) && await P.locator("#pu-included").isEnabled() && await P.locator("#pu-smaller").isHidden(), "#860 allowance used: included calculation only"],
      ["expired", async (P) => /expired/.test(await P.locator("#pu-quote-sum").innerText()) && /expired/.test(await P.locator("#pu-accept-why").innerText()) && await P.locator("#pu-requote").isVisible(), "#860 price expired: cannot accept; Get a new price shown"],
      ["viewer", async (P) => /Only the payer and finance can see charges/.test(await P.locator("#pu-stm").innerText()) && !/USD 0\.0135125/.test(await P.locator("#pu-root").innerText().then((t) => t.split("Statement for")[1] || "")), "#860 report viewer: statement and ceiling show no financial detail"],
      ["revoked", async (P) => /Billing access.*withdrawn/.test(await P.locator("#pu-stm").innerText()) && await P.locator("#pu-quote-sum dt").count() === 0 && await P.locator("#pu-history").isHidden() && await P.locator("#pu-csv").count() === 0 && await P.locator("#pu-back").isVisible(), "#860 revoked grant removes quote, history and export and offers a return"],
      ["paused", async (P) => /Paused because the plan changed/.test(await P.locator("#pu-rec-status").innerText()) && (await P.locator("[data-act=reconfirm]").count()) === 1 && (await P.locator("[data-act=resume]").count()) === 0, "#861 paused by a plan change: reconfirm, not a silent resume"],
      ["review-denied", async (P) => /Paused because permission was withdrawn/.test(await P.locator("#pu-rec-status").innerText()) && await P.locator("[data-act=resume], [data-act=reconfirm]").count() === 0 && /None while not active/.test(await P.locator("#pu-rec-sum").innerText()), "#861 withdrawn authorization removes both resume and the next eligible review"],
      ["review-evidence", async (P) => /Paused because billing evidence is missing/.test(await P.locator("#pu-rec-status").innerText()) && await P.locator("[data-act=resume], [data-act=reconfirm]").count() === 0, "#861 missing billing evidence leaves recurring review paused"],
      ["review-price", async (P) => /Paused because the price changed/.test(await P.locator("#pu-rec-status").innerText()) && await P.locator("[data-act=reconfirm]").count() === 1, "#861 changed price pauses the schedule until its new terms are confirmed"],
      ["unavailable", async (P) => /unknown, not zero/.test(await P.locator("#pu-stm").innerText()) && (await P.locator("#pu-stm [data-retry]").count()) === 1 && !/USD 0\.0135125/.test(await P.locator("#pu-stm").innerText()), "usage unavailable: unknown, not zero, with retry"],
    ];
    for (const [q, test, name] of states) {
      const { page: P, ctx, errors } = await open(`?scenario=${q}`, 390, 844);
      c.check(name, (await test(P)) && errors.length === 0, errors);
      const focusOf = { tight: "#pu-hosted", none: "#pu-hosted", expired: "#pu-hosted", viewer: "#pu-root", revoked: "#pu-root", paused: "#pu-recurring", "review-denied": "#pu-recurring", "review-evidence": "#pu-recurring", "review-price": "#pu-recurring", unavailable: "#pu-statement" };
      await P.locator(focusOf[q]).evaluate((e) => e.scrollIntoView({ block: "start" }));
      await P.evaluate(() => window.scrollBy(0, -80));
      await shot(P, `usage-390-${q}`, false);
      if (q === "tight") {
        await P.locator("#pu-smaller").click();
        const sum = await P.locator("#pu-quote-sum").innerText();
        c.check("#860 taking the smaller price shows it, not yet accepted, focus on opt-in", /USD 0\.01125/.test(sum) && !(await P.locator("#pu-accept-tick").isChecked()) && (await P.evaluate(() => document.activeElement.id)) === "pu-hosted-opt-in" && await P.locator("#pu-smaller").isHidden(), sum);
        await P.locator("#pu-hosted-opt-in").check();
        await P.locator("#pu-accept-tick").press("Space");
        c.check("#860 the smaller price can be accepted explicitly", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "false" && /up to USD 0\.01125/.test(await P.locator("#pu-accept-label").innerText()));
        await P.locator("#pu-accept").click();
        const smaller = await P.locator("#pu-rcpt").innerText();
        c.check("#860 the smaller receipt is distinct, sub-cent and has no editor", /USD 0\.007575 \(less than one cent\)/.test(smaller) && /USD 0\.003675/.test(smaller) && !/Shared editor/.test(smaller));
        await shot(P, "usage-390-smaller-receipt", false);
      }
      if (q === "expired") {
        await P.locator("#pu-requote").click();
        c.check("#860 expired quote is replaced with a fresh review and explicit confirmation", /10 min 00 s/.test(await P.locator("#pu-quote-sum").innerText()) && !await P.locator("#pu-accept-tick").isChecked() && await P.locator("#pu-requote").isHidden());
      }
      if (q === "none") {
        await P.locator("#pu-included").click();
        c.check("#860 the included calculation returns to personal work without a hosted receipt", await P.locator("#pu-rcpt").isHidden() && await P.locator("#pu-included-report").isVisible() && /no model call and no charge/.test(await P.locator("#pu-quote-status").innerText()));
      }
      if (q === "revoked") {
        await P.locator("#pu-back").focus();
        await P.keyboard.press("Enter");
        await P.waitForURL(/\/dashboard\/(reports\/)?$/);
        c.check("#860 keyboard recovery returns from a revoked grant to the reports or portfolio route", /\/dashboard\/(reports\/)?$/.test(new URL(P.url()).pathname));
      }
      if (q === "unavailable") {
        await Promise.all([P.waitForURL(/scenario=loading/), P.locator("#pu-stm [data-retry]").click()]);
        await P.locator("#pu-load-cancel").waitFor();
        c.check("#860 retry has an interruptible loading state without placeholder amounts", /Loading the sample statement/.test(await P.locator("#pu-stm").innerText()) && await P.locator("#pu-csv").count() === 0);
        await Promise.all([P.waitForURL(/scenario=unavailable/), P.locator("#pu-load-cancel").click()]);
        await P.locator("#pu-stm [data-retry]").waitFor();
        await Promise.all([P.waitForURL(/scenario=loading/), P.locator("#pu-stm [data-retry]").click()]);
        await P.locator("#pu-load-complete").click();
        await P.locator("#pu-csv").waitFor();
        c.check("#860 retry can recover the sample statement after interruption", /USD 0\.0135125/.test(await P.locator("#pu-stm").innerText()));
      }
      if (q === "paused") {
        await P.locator("[data-act=reconfirm]").click();
        const body = await P.locator("#pu-dlg-body").innerText();
        await P.locator("#pu-dlg-ok").click();
        c.check("#861 reconfirming restates schedule, per-review maximum and the separate ceiling, then resumes", /every Monday at 08:00/.test(body) && /USD 0\.02295/.test(body) && /separate monthly AI ceiling of USD 0\.05/.test(body) && /^Active$/.test((await P.locator("#pu-rec-status").innerText()).trim()), body);
      }
      if (q === "review-price") {
        await P.locator("[data-act=reconfirm]").focus();
        await P.keyboard.press("Enter");
        c.check("#861 new terms show the new rate revision and two caps before acceptance", /USD 0\.025 a review[\s\S]*USD 0\.055[\s\S]*synthetic-2027-01-01/.test(await P.locator("#pu-dlg-body").innerText()) && await P.evaluate(() => document.activeElement.id) === "pu-dlg-cancel");
        await shot(P, "recurring-390-price-confirmation", false);
        await P.keyboard.press("Escape");
        c.check("#861 dismissing a changed price keeps the schedule paused", /Paused because the price changed/.test(await P.locator("#pu-rec-status").innerText()) && await P.locator("#pu-dlg").isHidden());
        // Dismissed and reopened before the browser sends the late "close" event.
        const kept = await P.evaluate(async () => {
          const dlg = document.querySelector("#pu-dlg"), open = () => document.querySelector("[data-act=reconfirm]").click();
          open(); dlg.close(); open();
          await new Promise((res) => dlg.addEventListener("close", () => setTimeout(res, 0), { once: true }));
          return dlg.open;
        });
        await P.locator("#pu-dlg-ok").click();
        c.check("#861 a dialog reopened at once still accepts the new price", kept && /^Active$/.test((await P.locator("#pu-rec-status").innerText()).trim()));
        await P.reload();
        await P.waitForSelector("#pu-rights tbody tr", { state: "attached" });
        await P.locator("[data-act=reconfirm]").focus();
        await P.keyboard.press("Enter");
        await P.locator("#pu-dlg-ok").press("Enter");
        c.check("#861 explicit acceptance shows the new limits and resumes the sample", /USD 0\.025[\s\S]*USD 0\.055/.test(await P.locator("#pu-rec-sum").innerText()) && /Active/.test(await P.locator("#pu-rec-status").innerText()));
      }
      await ctx.close();
    }

    // ── reflow: 320 to 1440 and 200% text ──
    {
      const { page: P, ctx } = await open("", 390, 844);
      await P.emulateMedia({ reducedMotion: "reduce" });
      await P.locator("#pu-hosted-opt-in").check();
      await P.locator("#pu-accept-tick").check();
      await Promise.all([P.waitForURL(/book=archive/), P.locator("#pu-book-choice").selectOption("archive")]);
      await P.locator("#pu-history:not([hidden])").waitFor();
      c.check("#860 changing to an empty book clears the previous quote and receipt", /No hosted AI runs/.test(await P.locator("#pu-history").innerText()) && await P.locator("#pu-hosted").isHidden() && await P.locator("#pu-rcpt").isHidden() && await P.locator("#pu-csv").count() === 0);
      await Promise.all([P.waitForURL(/payer=studio/), P.locator("#pu-payer").selectOption("studio")]);
      await P.locator("#pu-book").waitFor();
      c.check("#860 another payer is denied even with its book selected", /Shared Studio book.*report viewer/.test(await P.locator("#pu-book").innerText()) && /Only the payer and finance/.test(await P.locator("#pu-stm").innerText()) && await P.locator("#pu-rec-sum dd").count() === 0 && await P.locator("#pu-csv").count() === 0);
      await Promise.all([P.waitForURL(/payer=north/), P.locator("#pu-payer").selectOption("north")]);
      await P.locator("#pu-hosted").waitFor();
      c.check("#860 returning to the original payer requires fresh confirmation", !await P.locator("#pu-hosted-opt-in").isChecked() && !await P.locator("#pu-accept-tick").isChecked());
      await ctx.close();
    }

    const sizes = [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]];
    const over = [], rows = [];
    for (const [w, h] of sizes) {
      const { page: P, ctx } = await open("", w, h);
      rows.push(await P.locator("#pu-rights tbody tr").first().evaluate((r) => { const cell = r.querySelector("td[data-label]"); return `${getComputedStyle(r).display}, ${getComputedStyle(cell, "::before").content === JSON.stringify(cell.dataset.label) ? "named" : "plain"} values`; }));
      await P.locator("#pu-quote-lines").evaluate((t) => t.closest("details").open = true);
      const o = await H.horizontalOverflow(P);
      if (o > 0) over.push(`${w}: ${o}px`);
      if (w === 320) {
        await P.locator("#pu-hosted, #pu-history, #pu-statement, #pu-recurring").evaluateAll((sections) => {
          const text = sections.flatMap((section) => [...section.querySelectorAll("p, a, button, label, summary, h3, dt, dd, th, td, span")]);
          const sizes = text.map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
          text.forEach((element, i) => { element.style.fontSize = `${2 * sizes[i]}px`; });
        });
        const z = await H.horizontalOverflow(P);
        if (z > 0) over.push(`320 at 200% text: ${z}px`);
        await P.locator("#pu-quote-h").evaluate((h) => h.scrollIntoView({ block: "start" }));
        await shot(P, "usage-320-200pct", false);
        await P.locator("#pu-recurring").evaluate((section) => section.scrollIntoView({ block: "start" }));
        await shot(P, "recurring-320-200pct", false);
      }
      if (w === 390) {
        await P.locator("#pu-recurring").evaluate((section) => section.scrollIntoView({ block: "start" }));
        await shot(P, "recurring-390-preview", false);
        await P.locator("#pu-rec-hist tbody tr").last().evaluate((row) => row.scrollIntoView({ block: "center" }));
        await shot(P, "recurring-390-skipped", false);
      }
      await ctx.close();
    }
    c.check("no horizontal document scroll at 320, 360, 375, 390, 430, 768, 1440 or at 320 with 200% text", over.length === 0, over);
    c.check("a table row is a card with named values on a phone, and a table row from 768 up", rows.every((r, i) => r === (sizes[i][0] <= 640 ? "block, named values" : "table-row, plain values")), rows);

    // ── accessibility basics by script ──
    {
      const { page: P, ctx } = await open("", 390, 844);
      await P.locator("#pu-rights-details summary").click();
      const a11y = await P.evaluate(() => {
        const out = { unnamed: [], small: [], lowContrast: [] };
        const name = (e) => (e.getAttribute("aria-label") || e.innerText || (e.labels && e.labels[0] && e.labels[0].innerText) || "").trim();
        for (const e of document.querySelectorAll("#pu-root button, #pu-root input, #pu-root select, #pu-root summary")) {
          if (e.offsetParent === null) continue;
          if (!name(e)) out.unnamed.push(e.id || e.outerHTML.slice(0, 60));
          const r = e.getBoundingClientRect();
          const min = e.type === "checkbox" ? 24 : 44;
          if (r.height < min - 0.5) out.small.push(`${e.id || e.tagName}:${Math.round(r.height)}`);
        }
        const lum = (c) => { const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const bgOf = (e) => { for (let n = e; n; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; if (!/rgba\(\s*0,\s*0,\s*0,\s*0\)|transparent/.test(c) && !/rgba\([^)]*,\s*0\.\d+\)/.test(c)) return c; } return "rgb(10,10,10)"; };
        for (const e of document.querySelectorAll("#pu-root p, #pu-root td, #pu-root th, #pu-root dt, #pu-root dd, #pu-root label, #pu-root button")) {
          if (e.offsetParent === null || !e.innerText.trim()) continue;
          const L1 = lum(getComputedStyle(e).color), L2 = lum(bgOf(e));
          const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
          if (ratio < 4.5) out.lowContrast.push(`${e.tagName}#${e.id}:${ratio.toFixed(2)}`);
        }
        out.live = !!document.querySelector("#pro-live[aria-live=polite]") && document.querySelectorAll("#pu-root [role=status]").length >= 3;
        out.captions = [...document.querySelectorAll("#pu-root table")].every((t) => t.querySelector("caption"));
        out.headers = [...document.querySelectorAll("#pu-root th[scope]")].length > 20;
        return out;
      });
      c.check("every visible control has an accessible name", a11y.unnamed.length === 0, a11y.unnamed);
      c.check("primary hit areas at least 44 px tall (tick box 24 px)", a11y.small.length === 0, a11y.small);
      c.check("text contrast at least 4.5:1 against the opaque background behind it", a11y.lowContrast.length === 0, a11y.lowContrast.slice(0, 8));
      c.check("a polite live region and status regions; every table has a caption and scoped headers", a11y.live && a11y.captions && a11y.headers, a11y);
      await ctx.close();
    }
    c.check("usage interactions made no billing, checkout or inference requests", forbiddenCalls.length === 0, forbiddenCalls);
  } finally {
    server.close();
    await browser.close();
  }
  console.log(`\npro-usage browser: ${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})();
