// Browser checks for the #783/#784/#805–#808/#822/#827/#829 prototypes: layout at 390, 320 and 1440 px,
// keyboard-only use of the scenario, drill-down and report controls, the free
// and denied roles, and the export-retry path. Prints PASS/FAIL lines.
//   node scripts/build-prototype-risk-pro.mjs && node scripts/validation/risk-pro-browser.mjs [outdir]
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const shots = process.argv[2] || null;
let failed = 0, n = 0;
const check = (name, ok, d) => { n++; if (!ok) failed++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(d))); };

const NEW = ["mobile-review.html", "assistant.html", "parity.html", "annex.html", "assurance.html"];
const fixtures = ["treasury.html", "performance.html", "mandate.html", "fx-calendar.html", ...NEW];
const server = createServer(async (request, response) => {
  const file = new URL(request.url, "http://localhost").pathname.slice(1);
  if (!fixtures.includes(file)) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(await readFile(path.join(root, "prototype/risk-pro", file)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = (f, q = "") => `http://127.0.0.1:${server.address().port}/${f}${q}`;
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
for (const [w, h] of [[390, 844], [320, 568], [1440, 900]]) {
  for (const f of fixtures) {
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
    } else if (f === "mobile-review.html") {
      const t = await page.locator("main").innerText();
      check(`mobile-review @${w}: “9 of 10 positions priced” and “Monetary coverage unknown” shown together`, /9 of 10 positions priced · Monetary coverage unknown/.test(t), t.slice(0, 200));
      check(`mobile-review @${w}: stale, unread debt and unpriced are labelled in text`, /Stale price/.test(t) && /Debt not read \(not zero\)/.test(t) && /No price \(value unknown\)/.test(t));
    } else if (f === "assistant.html") {
      const t = await page.locator("main").innerText();
      check(`assistant @${w}: approved facts and draft narrative are separate`, /Approved facts/.test(t) && /Draft narrative \(not approved\)/.test(t));
    } else if (f === "parity.html") {
      check(`parity @${w}: fresh state has zero discrepancies across three surfaces`, /discrepancies: 0/.test(await page.locator("#summary").innerText()) && await page.locator("#cmp thead th").count() === 4);
    } else if (f === "assurance.html") {
      const t = await page.locator("main").innerText();
      check(`assurance @${w}: as-of and coverage shown; separation, rotation, restore and export visible as text`, /As of/.test(t) && /coverage:/.test(t) && (t.match(/not found \(nothing leaked\)/g) || []).length === 5 && /re-sealed/.test(t) && /Excluded: restricted record/.test(t), t.slice(0, 300));
      check(`assurance @${w}: SSO, regional processing and customer keys shown disabled`, /Enterprise SSO: disabled/.test(t) && /Regional processing: disabled/.test(t) && /Customer-managed keys: disabled/.test(t));
    } else if (f === "annex.html") {
      check(`annex @${w}: appendix off by default; external use disabled`, await page.locator("#annex").isHidden() && /External use disabled/.test(await page.locator("main").innerText()));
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
  const limit = page.getByRole("textbox", { name: "Limit (%)" });
  await limit.fill("80 bps");
  check("mandate draft: editing disables exports until the comparison is current", await page.locator("#decision-pair").isDisabled());
  await limit.press("Enter");
  check("mandate draft: a limit with units is refused and focus returns to the field", await limit.getAttribute("aria-invalid") === "true"
    && await limit.evaluate((input) => input === document.activeElement));
  await limit.fill("80.04");
  await page.getByLabel("Comparison").selectOption("gt");
  await limit.press("Enter");
  check("mandate draft: exact limit clears the draft while the original breach stays visible",
    /Issuer A: clear/.test(await page.locator("#next").innerText()) && /Issuer A: breach/.test(await page.locator("#prior").innerText()));
  await page.getByRole("button", { name: "Keep revision for review" }).press("Enter");
  const save = page.waitForEvent("download");
  await page.locator("#decision-pair").press("Enter");
  const file = await save;
  const pair = JSON.parse(await readFile(await file.path(), "utf8"));
  check("mandate download: comparison keeps the two versions, evidence and original exception trace",
    file.suggestedFilename() === "mandate-decision-comparison.json" && pair.review_state === "pending_review"
    && pair.original.policy_version === "v3" && pair.revised.policy_version === "v4 (proposed)"
    && pair.rows.some((r) => r.original_exception?.assigned_to === "Reviewer R-4" && r.revised_state === "clear")
    && pair.evidence_ids.includes("EV-X7-EXPOSURE"));
  await page.getByRole("button", { name: "Add to Pro report" }).press("Enter");
  const attached = await page.locator("#attached-report").innerText();
  await limit.fill("79");
  await limit.press("Enter");
  check("mandate report: changes to the draft leave the attached evidence and paired decisions frozen",
    attached.includes("EV-X7-EXPOSURE") && attached === await page.locator("#attached-report").innerText()
    && /Issuer A: breach/.test(await page.locator("#next").innerText()));
  await page.locator("#import-review summary").press("Enter");
  await page.getByRole("textbox", { name: "Quantity" }).fill("2");
  await page.getByRole("button", { name: "Add row to CSV" }).press("Enter");
  await page.locator("#review-csv").press("Enter");
  check("mandate CSV: manual entry identifies a duplicate and requires confirmation", await page.locator("#use-csv").isDisabled()
    && /Duplicate asset/.test(await page.locator("#import-notes").innerText()));
  await page.locator("#undo-csv").press("Enter");
  check("mandate CSV: undo restores the prior rows without changing the frozen positions", (await page.locator("#csv").inputValue()).split("\n").length === 3
    && /2 of 2/.test(await page.locator("#coverage").innerText()));
  await page.locator("#csv").fill("asset_id,quantity\nast_aaa,9 USD\n");
  await page.locator("#review-csv").press("Enter");
  check("mandate CSV: invalid quantity reports the row and leaves the frozen comparison intact", await page.locator("#use-csv").isDisabled()
    && /Row 1, quantity: not decimal/.test(await page.locator("#import-notes").innerText()) && /2 of 2/.test(await page.locator("#coverage").innerText()));
  await page.locator("#cancel-csv").press("Enter");
  check("mandate CSV: cancel restores reviewed input and focuses it", await page.locator("#csv").evaluate((input) => input === document.activeElement)
    && /positions are unchanged/.test(await page.locator("#live").innerText()));
  await page.locator("#csv").fill("asset_id,quantity\nast_aaa,1\nast_aaa,2\nast_zzz,1\n");
  await page.locator("#review-csv").press("Enter");
  await page.locator("#keep-duplicates").press("Space");
  await page.locator("#use-csv").press("Enter");
  check("mandate CSV: confirmed duplicate lots and unknown identifiers remain visible, with indeterminate limits",
    /2 of 3/.test(await page.locator("#coverage").innerText()) && /ast_zzz/.test(await page.locator("#exp").innerText())
    && /Issuer A: indeterminate/.test(await page.locator("#next").innerText()));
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
// #805–#808: working path, denied or incomplete case, keyboard and recovery.
{
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(url("mobile-review.html"));
  await page.locator("#merge").focus(); await page.keyboard.press("Enter");
  check("mobile-review keyboard: reconciling the duplicate is announced", /counted once/i.test(await page.locator("#live").innerText()));
  await page.locator("#save").focus(); await page.keyboard.press("Enter");
  check("mobile-review: saving without a disposition is refused and focus moves to the disposition", /Choose a disposition/.test(await page.locator("#live").innerText()) && await page.evaluate(() => document.activeElement.id === "disp"));
  await page.keyboard.press("ArrowDown");
  await page.locator("#save").focus(); await page.keyboard.press("Enter");
  check("mobile-review: working path saves an exceptions-only report", /Saved exceptions-only report/.test(await page.locator("#live").innerText()));
  for (const st of ["changed_book", "missing_evidence", "blocked_sharing"]) {
    await page.goto(url("mobile-review.html", "?state=" + st));
    check(`mobile-review ${st}: failure shown with a retry path`, await page.locator("#statebox").isVisible() && await page.locator("#statebox a").count() === 1);
  }
  await page.goto(url("mobile-review.html", "?view=handoff"));
  const ho = await page.locator("main").innerText();
  check("mobile-review handoff: read-only, original snapshot, correction, restriction and return path", /Original snapshot/.test(ho) && /Later correction/.test(ho) && /Restriction/.test(ho) && await page.locator("main a").count() === 1 && await page.locator("main button").count() === 0);
  await page.goto(url("assistant.html"));
  await page.locator("#revoke").focus(); await page.keyboard.press("Enter");
  check("assistant keyboard: revoking consent hides the draft and keeps approved facts", await page.locator("#draftsec").isHidden() && await page.locator("#facts li").count() === 1);
  await page.goto(url("assistant.html", "?state=unavailable"));
  check("assistant unavailable: draft hidden, facts intact", await page.locator("#draftsec").isHidden() && await page.locator("#facts li").count() === 1);
  await page.goto(url("parity.html"));
  await page.locator('[data-s="revoked"]').focus(); await page.keyboard.press("Enter");
  check("parity keyboard: revoked shows no private content on any surface", /Access revoked/.test(await page.locator("#cmp").innerText()) && !/1\.4/.test(await page.locator("#cmp").innerText()));
  await page.locator('[data-s="delayed"]').focus(); await page.keyboard.press("Enter");
  check("parity: delayed state suppresses live values", (await page.locator("#cmp").innerText()).match(/source_stalled/g)?.length === 9);
  await page.locator('[data-s="corrected"]').focus(); await page.keyboard.press("Enter");
  check("parity: corrected state shows 1.40 everywhere and a correction chain link", (await page.locator("#cmp").innerText()).match(/1\.40/g)?.length === 3 && await page.locator("#chain a").count() >= 1);
  await page.goto(url("annex.html"));
  await page.locator("#toggle").focus(); await page.keyboard.press("Space");
  const at = await page.locator("#annex").textContent();
  check("annex keyboard: Space includes the appendix with missing, unverified, suppressed and withheld rows", /missing/.test(at) && /unverified/.test(at) && /stale rule mapping/.test(at) && /raw extract withheld/.test(at));
  check("annex: no approval badge or compliance conclusion", !/approved for|compliant|capital treatment|tax treatment/i.test(at));
  await page.goto(url("annex.html", "?state=unavailable"));
  check("annex unavailable: toggle disabled, core report intact", await page.locator("#toggle").isDisabled() && /core report is complete/.test(await page.locator("#live").innerText()));
  await page.goto(url("assurance.html"));
  await page.locator("#export").focus(); await page.keyboard.press("Enter");
  check("assurance keyboard: a failed verification is announced, nothing released, and focus moves to Retry", /failed verification/.test(await page.locator("#live").innerText()) && await page.evaluate(() => document.activeElement?.id === "retry"));
  await page.keyboard.press("Enter");
  check("assurance: retry rebuilds the export and shows progress with a return path", /in progress/.test(await page.locator("#statebox").innerText()) && await page.locator("#statebox a").count() === 1);
  await page.locator("#revoke").focus(); await page.keyboard.press("Enter");
  check("assurance keyboard: revocation is announced as complete on every channel", /revoked on every channel/.test(await page.locator("#live").innerText()));
  check("assurance: focus is visible", await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== "none"));
  for (const st of ["retention_hold", "empty", "verification_failed"]) {
    await page.goto(url("assurance.html", "?state=" + st));
    check(`assurance ${st}: state shown in text with a return path`, await page.locator("#statebox").isVisible() && await page.locator("#statebox a").count() === 1);
  }
  for (const f of NEW) {
    await page.goto(url(f, "?role=denied"));
    check(`${f} denied: no private content, no controls, a way back`, /No access/.test(await page.locator("main").innerText()) && await page.locator("main button").count() === 0 && await page.locator("main a").count() === 1);
  }
  await page.close();
}
await browser.close();
server.close();
console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
