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
  const open = async (q, width, height, opts = {}) => {
    const r = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, ...opts });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await r.page.goto(base + "/dashboard/usage/" + q);
    await r.page.waitForSelector("#pu-rights tbody tr", { state: "attached" });
    return r;
  };
  const shot = async (page, name, full = true) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + ".png"), fullPage: full }); } };

  try {
    // ── default at 390×844: plan rights, quote, explicit acceptance by keyboard ──
    {
      const { page, ctx, errors } = await open("", 390, 844);
      const P = page;
      c.check("labelled Sample and simulated; no page errors", /sample/i.test(await P.locator("#pu-h").innerText()) && /simulated data/.test(await P.locator("#pu-notice").innerText()) && errors.length === 0, errors);
      await P.locator("#pu-rights-details summary").click();
      const rights = await P.locator("#pu-rights").innerText();
      c.check("#856 plan: reports and exports use nothing metered; only the hosted review is metered",
        (rights.match(/Nothing metered/g) || []).length === 10 && (rights.match(/Hosted AI \(metered\)/g) || []).length === 1, rights.slice(0, 300));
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
      c.check("#860 the same acceptance cannot be pressed twice", (await P.locator("#pu-accept").getAttribute("aria-disabled")) === "true" && await P.locator("#pu-accept-tick").isDisabled());
      const st = await P.locator("#pu-stm").innerText();
      c.check("#860 statement: subscription, quota, held, runs, reversal, credits, invoice are separate", ["Subscription", "API data quota", "Held for running AI work", "Hosted AI run", "Reversal", "Credits", "Invoice INV-SIM-2026-12"].every((k) => st.includes(k)), st.slice(0, 400));
      c.check("#860 statement: exact total and once-rounded total; collection disabled; unknown invoice not zero", /USD 0\.0135125/.test(st) && /USD 0\.01\b/.test(st) && /No payment is collected/.test(st) && /amount unknown, not zero/.test(st));
      const [dl] = await Promise.all([P.waitForEvent("download"), P.locator("#pu-csv").click()]);
      const csv = fs.readFileSync(await dl.path(), "utf8");
      c.check("#860 statement CSV downloads locally with the exact total", dl.suggestedFilename() === "statement-2026-12-sample.csv" && /total_exact,,0\.0135125/.test(csv));
      c.check("phone: no horizontal scroll at 390", (await H.horizontalOverflow(P)) <= 0, await H.horizontalOverflow(P));
      await shot(P, "usage-390-after-accept");
      await ctx.close();
    }

    // ── ceiling and recurring controls ──
    {
      const { page: P, ctx } = await open("", 1440, 900);
      await P.fill("#pu-ceil-input", "1e3");
      await P.locator("#pu-ceil-form button[type=submit]").click();
      c.check("#860 ceiling: an invalid amount is refused, marked invalid and focused", /Enter an amount in USD/.test(await P.locator("#pu-ceil-msg").innerText()) && (await P.locator("#pu-ceil-input").getAttribute("aria-invalid")) === "true" && (await P.evaluate(() => document.activeElement.id)) === "pu-ceil-input");
      await P.fill("#pu-ceil-input", "0.01");
      await P.keyboard.press("Enter");
      c.check("#860 ceiling: lowering below use is allowed and says accepted runs are kept", /USD 0\.01 in this sample only/.test(await P.locator("#pu-ceil-msg").innerText()) && /no new AI run will start until next month/.test(await P.locator("#pu-ceil-msg").innerText()));
      c.check("#860 ceiling: a 0.031 run is refused before any spend", /would be exceeded\. Nothing was reserved/.test(await P.locator("#pu-ceil-sum").innerText()));
      const hist = await P.locator("#pu-rec-hist").innerText();
      c.check("#861 history: two reviews ran, the third skipped at its separate ceiling, not billable", (hist.match(/Ran within its maximum/g) || []).length === 2 && /Skipped: Your monthly AI ceiling would be exceeded/.test(hist) && /USD 0 \(not billable\)/.test(hist), hist);
      c.check("#861 next review previewed in local time", /2026-12-28 08:00 Europe\/Zurich/.test(await P.locator("#pu-rec-sum").innerText()));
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
      ["none", async (P) => /not enough for any hosted run/.test(await P.locator("#pu-quote-warn").innerText()) && await P.locator("#pu-included").isEnabled(), "#860 allowance used: included calculation only"],
      ["expired", async (P) => /expired/.test(await P.locator("#pu-quote-sum").innerText()) && /expired/.test(await P.locator("#pu-accept-why").innerText()) && await P.locator("#pu-requote").isVisible(), "#860 price expired: cannot accept; Get a new price shown"],
      ["viewer", async (P) => /Only the payer and finance can see charges/.test(await P.locator("#pu-stm").innerText()) && !/USD 0\.0135125/.test(await P.locator("#pu-root").innerText().then((t) => t.split("Statement for")[1] || "")), "#860 report viewer: statement and ceiling show no financial detail"],
      ["paused", async (P) => /Paused because the plan changed/.test(await P.locator("#pu-rec-status").innerText()) && (await P.locator("[data-act=reconfirm]").count()) === 1 && (await P.locator("[data-act=resume]").count()) === 0, "#861 paused by a plan change: reconfirm, not a silent resume"],
      ["unavailable", async (P) => /unknown, not zero/.test(await P.locator("#pu-stm").innerText()) && (await P.locator("#pu-stm [data-retry]").count()) === 1 && !/USD 0\.0135125/.test(await P.locator("#pu-stm").innerText()), "usage unavailable: unknown, not zero, with retry"],
    ];
    for (const [q, test, name] of states) {
      const { page: P, ctx, errors } = await open(`?scenario=${q}`, 390, 844);
      c.check(name, (await test(P)) && errors.length === 0, errors);
      const focusOf = { tight: "#pu-quote-h", none: "#pu-quote-h", expired: "#pu-quote-h", viewer: "#pu-stm-h", paused: "#pu-rec-h", unavailable: "#pu-stm-h" };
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
        c.check("#860 accepting the smaller price never shows the full run's receipt", await P.locator("#pu-rcpt").isHidden() && /up to USD 0\.01125 would be held/.test(await P.locator("#pu-quote-status").innerText()));
      }
      if (q === "paused") {
        await P.locator("[data-act=reconfirm]").click();
        const body = await P.locator("#pu-dlg-body").innerText();
        await P.locator("#pu-dlg-ok").click();
        c.check("#861 reconfirming restates schedule, per-review maximum and the separate ceiling, then resumes", /every Monday at 08:00/.test(body) && /USD 0\.02295/.test(body) && /separate monthly AI ceiling of USD 0\.05/.test(body) && /^Active$/.test((await P.locator("#pu-rec-status").innerText()).trim()), body);
      }
      await ctx.close();
    }

    // ── reflow: 320 to 1440 and 200% text ──
    const sizes = [[320, 568], [390, 844], [430, 932], [768, 1024], [1440, 900]];
    const over = [];
    for (const [w, h] of sizes) {
      const { page: P, ctx } = await open("", w, h);
      await P.locator("#pu-quote-lines").evaluate((t) => t.closest("details").open = true);
      const o = await H.horizontalOverflow(P);
      if (o > 0) over.push(`${w}: ${o}px`);
      if (w === 320) {
        await P.evaluate(() => { document.documentElement.style.fontSize = "200%"; document.body.style.fontSize = "200%"; });
        const z = await H.horizontalOverflow(P);
        if (z > 0) over.push(`320 at 200% text: ${z}px`);
        await shot(P, "usage-320-200pct", false);
      }
      await ctx.close();
    }
    c.check("no horizontal document scroll at 320, 390, 430, 768, 1440 or at 320 with 200% text", over.length === 0, over);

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
  } finally {
    server.close();
    await browser.close();
  }
  console.log(`\npro-usage browser: ${c.passed}/${c.passed + c.failed} passed`);
  process.exit(c.failed ? 1 : 0);
})();
