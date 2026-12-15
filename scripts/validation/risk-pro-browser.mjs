// Browser checks for the #783/#784 prototypes: layout at 390, 320 and 1440 px,
// keyboard-only use of the scenario, drill-down and report controls, the free
// and denied roles, and the export-retry path. Prints PASS/FAIL lines.
//   node scripts/build-prototype-risk-pro.mjs && node scripts/validation/risk-pro-browser.mjs [outdir]
import { chromium } from "playwright";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const url = (f, q = "") => "file://" + path.join(root, "prototype/risk-pro", f) + q;
const shots = process.argv[2] || null;
let failed = 0, n = 0;
const check = (name, ok, d) => { n++; if (!ok) failed++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(d))); };

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
for (const [w, h] of [[390, 844], [320, 568], [1440, 900]]) {
  for (const f of ["treasury.html", "performance.html", "mandate.html", "fx-calendar.html"]) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errors = []; page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url(f));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`${f} @${w}: no page-level horizontal scroll (reflow)`, overflow <= 0, overflow);
    check(`${f} @${w}: no script errors`, errors.length === 0, errors);
    if (f === "treasury.html") {
      const first = await page.locator("#bills summary").first().innerText();
      check(`treasury @${w}: the next uncovered bill (debt short 30,000) is first, before expanding`, /Debt service: Short 30,000/.test(first), first);
      check(`treasury @${w}: payroll covered is visible without expanding`, /Payroll: Covered/.test(await page.locator("#bills").innerText()));
    } else if (f === "mandate.html") {
      const t = await page.locator("main").innerText();
      check(`mandate @${w}: exact 80.00% clear, 80.04%/80.06% breach, unknown denominator indeterminate`, /80\.00%: clear/.test(t) && /80\.04%: breach/.test(t) && /80\.06%: breach/.test(t) && /indeterminate/.test(t), t.slice(0, 300));
    } else if (f === "fx-calendar.html") {
      const t = await page.locator("main").innerText();
      check(`fx @${w}: payroll short 2,000 USD; vendor not valued (missing FX route)`, /Payroll \(USD\): short 2,000 USD/.test(t) && /not valued \(missing FX route\)/.test(t), t.slice(0, 300));
    } else {
      const t = await page.locator("main").innerText();
      check(`performance @${w}: −82 and +8.0% shown with separate labels`, /Your money: -82 USD/.test(t) && /Strategy: \+8\.0% time-weighted/.test(t), t.slice(0, 200));
    }
    if (shots) await page.screenshot({ path: path.join(shots, `${f.replace(".html", "")}-${w}.png`), fullPage: true });
    await page.close();
  }
}
// Keyboard: scenario, reset, drill-down, report.
{
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(url("treasury.html"));
  let reached = false;
  for (let i = 0; i < 10 && !reached; i++) { await page.keyboard.press("Tab"); reached = await page.evaluate(() => document.activeElement?.id === "scen"); }
  check("keyboard: Tab reaches the scenario button", reached);
  await page.keyboard.press("Enter");
  check("keyboard: Enter applies the scenario; recorded schedule unchanged message announced", /Scenario applied/.test(await page.locator("#live").innerText()) && /Debt service: Covered/.test(await page.locator("#bills").innerText()));
  await page.keyboard.press("Tab"); await page.keyboard.press("Enter");
  check("keyboard: reset returns to the recorded shortfall", /Debt service: Short 30,000/.test(await page.locator("#bills").innerText()));
  await page.keyboard.press("Tab"); await page.keyboard.press("Enter");
  check("keyboard: a bill opens with Enter and shows due zone, policy and sources", await page.locator("#bills details").first().evaluate((d) => d.open) && /America\/New_York/.test(await page.locator("#bills details").first().innerText()));
  const focusVisible = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== "none");
  check("keyboard: focus is visible", focusVisible);
  await page.locator("#pdf").focus(); await page.keyboard.press("Enter");
  check("export failure is announced with a safe retry", /Export failed.*retry/i.test(await page.locator("#live").innerText()));
  await page.keyboard.press("Enter");
  check("retry succeeds", /PDF ready/.test(await page.locator("#live").innerText()));
  await page.close();
}
{
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(url("mandate.html"));
  await page.locator("#grp").focus(); await page.keyboard.press("ArrowDown");
  check("mandate keyboard: regrouping by custodian with the keyboard announces the change", /Grouped by custodian/.test(await page.locator("#live").innerText()) && /Custodian K/.test(await page.locator("#exp").innerText()));
  await page.goto(url("fx-calendar.html"));
  await page.locator("#agenda summary").first().focus(); await page.keyboard.press("Enter");
  check("fx keyboard: an obligation opens with Enter and shows rate and side", /buy base at ask|sell base at bid/.test(await page.locator("#agenda details").first().innerText()));
  await page.close();
}
for (const f of ["treasury.html", "performance.html", "mandate.html", "fx-calendar.html"]) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(url(f, "?role=free"));
  check(`${f} free: export locked, upgrade value stated`, await page.locator("#report button[disabled]").count() === 1 && /Pro feature/.test(await page.locator("#report").innerText()) && await page.locator("#pdf").count() === 0);
  await page.goto(url(f, "?role=denied"));
  check(`${f} denied: no controls and a way back`, await page.locator("#report button").count() === 0 && await page.locator("#report a").count() === 1);
  await page.close();
}
await browser.close();
console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
