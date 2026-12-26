// #833 rehearsal on the actual Reports route and renderer, with fixture APIs.
// Build the site first and set SITE_DIR to the built directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import harness from "../../test/browser-harness.cjs";
import { reportFixture } from "../../test/fixtures/pro-acceptance/report.mjs";
import { buildRevision } from "../../assets/js/pro/revision.js";
import { resolveCapabilities } from "../../assets/js/pro/capabilities.js";
import { parseCSV } from "../../assets/js/pro/export.js";
import axe from "axe-core";

const source = new URL("../../test/fixtures/pro-acceptance/two-wallet.json", import.meta.url);
const data = JSON.parse(await readFile(source, "utf8"));
const { input, CUT } = reportFixture(data);
const revision = buildRevision(input).revision;
const corrected = { ...input, parent_revision: revision.digest,
  evidence: input.evidence.map((e, i) => i === 0 ? { ...e, status: "retracted" } : e) };
const accepted = {
  id: data.commentary.id, text: data.commentary.text, method: data.commentary.method, authorized: true,
  evidence_ids: revision.evidence.filter((e) => e.id.startsWith("ev_market_")).map((e) => e.id),
  accepted_receipt: data.commentary.accepted_receipt, revision_digest: revision.digest,
};
const researchEntry = "/fixture/portfolio-review/";
const reportRoute = "/dashboard/reports/";
const evidence = new URL("../../docs/design/issue-713/multi-wallet-reports/evidence/", import.meta.url);
const write = process.argv.includes("--write");
const checks = [], frames = [], apiTraffic = [];
const check = (description, value) => { assert.ok(value, description); checks.push(description); console.log("✓ " + description); };
const role = (page, name) => page.getByRole("button", { name, exact: true });
const currentDocument = (p) => p.frameLocator("#pr-doc");
const visibleScope = (p) => p.getByRole("heading", { name: "Frozen wallet scope" });
const buttonIsOnScreen = (button) => button.evaluate((el) => {
  const bounds = el.getBoundingClientRect();
  return bounds.top >= 0 && bounds.bottom <= innerHeight;
});
harness.requireBuilt("dashboard/reports/index.html");
const server = await harness.serve();
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch(harness.chromiumLaunchOptions());
  if (write) await mkdir(evidence, { recursive: true });

  async function open(width, height, { plan = "pro", report = input, ai = false, note = accepted } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    let commentaryAllowed = ai;
    const errors = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== base) {
        // The shared dashboard shell references its ordinary fonts/icons. The
        // rehearsal blocks those and the report iframe uses local assets only.
        return route.abort();
      }
      if (url.pathname === researchEntry) {
        return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="en"><meta charset="utf-8"><title>Portfolio fixture</title>'
          + '<h1>Two-wallet portfolio fixture</h1><a href="/dashboard/reports/?from=portfolio">Build personal report</a></html>' });
      }
      if (url.pathname.startsWith("/api/")) {
        apiTraffic.push({ path: url.pathname, method: request.method(), posted: request.postData() !== null });
        if (url.pathname === "/api/auth/me") return route.fulfill({ json: {
          success: true, user: { id: "solo-fixture" }, subscription: { tier: plan, status: "active" },
        } });
        if (url.pathname === "/api/wallets") return route.fulfill({ json: { success: true, wallets: [] } });
        if (url.pathname === "/api/quota") return route.fulfill({ json: {
          success: true, tier: plan, status: "active", complete: true, quotas: {},
        } });
        if (url.pathname === "/api/v2/reports/capabilities") return route.fulfill({ json: {
          ...resolveCapabilities({ account: { id: "solo-fixture", plan, plan_status: "active" }, flags: { pro_reports: true } }),
          account_ref: "acct_fixture_solo", commentary_available: ai,
          ...(commentaryAllowed && url.searchParams.get("revision") === revision.digest ? { accepted_commentary: note } : {}),
        } });
        return route.fulfill({ status: 404 });
      }
      return route.continue();
    });

    const page = await context.newPage();
    page.on("pageerror", (event) => errors.push(event.message));
    await page.clock.setFixedTime(new Date(CUT + 3600_000));
    await page.goto(base + researchEntry);
    await page.evaluate((reportInput) => {
      localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}');
      sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify({
        schema: "report-handoff/1", input: reportInput,
        view: { source: "portfolio", route: "/dashboard/portfolio/", book_id: reportInput.book_id, cutoff: reportInput.cutoff,
          selected: reportInput.wallet_scope.map((w) => ({ id: w.ref, label: w.label, kind: "wallet" })) },
      }));
    }, report);
    await page.getByRole("link", { name: "Build personal report" }).click();
    await page.waitForSelector("#pro-library h2", { state: "attached" });
    await page.getByText("Signed in · no linked wallet", { exact: true }).waitFor();
    if (plan === "pro") await visibleScope(page).waitFor();
    return { page, context, errors, commentaryAllowed: (allowed) => { commentaryAllowed = allowed; } };
  }

  async function frame(page, name) {
    frames.push({ file: name + ".png", viewport: page.viewportSize(), route: reportRoute });
    if (write) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: fileURLToPath(new URL(name + ".png", evidence)), animations: "disabled" });
    }
  }

  async function download(page, name) {
    const saving = page.waitForEvent("download");
    await role(page, name).click();
    const stream = await (await saving).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  }

  const phone = await open(390, 844);
  const p = phone.page;
  check("At 390×844 the first mobile viewport shows Preview, frozen wallet scope and the excluded position",
    await buttonIsOnScreen(role(p, "Preview report")) && await buttonIsOnScreen(visibleScope(p))
    && await buttonIsOnScreen(p.getByText("1 excluded position", { exact: true })));
  await frame(p, "phone-preview-390");
  await role(p, "Preview report").focus();
  await p.keyboard.press("Enter");
  check("Keyboard opens the report preview and moves focus to it",
    await p.evaluate(() => document.activeElement.id === "pro-preview"));
  await role(p, "Back to library").click();
  check("Back to library returns to the report list", await p.getByRole("heading", { name: "Reports library" }).isVisible());
  await phone.context.close();

  const desktop = await open(1440, 900, { ai: true });
  const page = desktop.page;
  const doc = currentDocument(page);
  await doc.getByText(/Consolidated assessed holdings/).waitFor();
  check("Desktop preview shows the two wallet aliases, excluded asset, and Cold storage below threshold",
    await page.getByText("2 included · 0 excluded · 0 unread", { exact: true }).isVisible()
    && await page.getByText(/Cold storage below threshold · health factor 0.8000/).isVisible()
    && await doc.getByText(/excluded_by_owner/).first().isVisible());
  await frame(page, "desktop-preview-1440");
  check("The optional commentary starts unchecked", !(await page.getByRole("checkbox", { name: "Include prior AI commentary" }).isChecked()));

  await role(page, "Save draft").click();
  await page.getByText(/Saved on this device at/).waitFor();
  await role(page, "Back to library").click();
  await page.getByRole("button", { name: /Personal risk review · 2026-12-01/ }).click();
  await doc.getByText(/Consolidated assessed holdings/).waitFor();
  const report = JSON.parse(await download(page, "JSON"));
  const csv = parseCSV(await download(page, "CSV"));
  check("Save and reopen preserve the exact frozen revision in local JSON and CSV",
    report.revision_digest === revision.digest && csv.every((row) => row.revision_digest === revision.digest));
  check("JSON and CSV agree on scoped wallet counts, known debt, and wallet flow attribution",
    report.wallet_scope.counts.included === 2 && csv.some((row) => row.record_type === "wallet_scope" && row.id === "included" && row.value === "2")
    && csv.some((row) => row.record_type === "consolidated_exposure" && row.kind === "debt" && row.value === report.consolidated_exposure.debt.value)
    && report.flows.economic[0].accounts.gave === "Main wallet");
  await doc.locator("html").evaluate((html) => {
    window.print = () => { html.dataset.printRequested = "true"; };
  });
  await role(page, "PDF").click();
  await page.getByText(/Print dialog opened/).waitFor();
  check("The PDF action prints the loaded frozen preview", await doc.locator("html").getAttribute("data-print-requested") === "true");

  const ai = page.getByRole("checkbox", { name: "Include prior AI commentary" });
  await ai.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  check("Keyboard can reach the commentary checkbox with visible focus",
    await ai.evaluate((el) => document.activeElement === el && el.matches(":focus-visible") && getComputedStyle(el).outlineWidth === "3px"));
  await page.keyboard.press("Space");
  await doc.getByText(data.commentary.text, { exact: true }).waitFor();
  const explained = JSON.parse(await download(page, "JSON"));
  check("The previously accepted commentary includes named method and revision evidence",
    explained.commentary?.method === accepted.method && explained.commentary.revision_digest === revision.digest
    && explained.commentary.evidence_ids.join() === accepted.evidence_ids.sort().join());
  check("The preview and the JSON name the explanation as AI text, apart from the owner's notes",
    await doc.getByText(/^AI-generated text, not written by the author of this report/).isVisible() && explained.commentary.origin === "ai_generated"
    && explained.notes.every((n) => n.kind === "commentary" && !n.origin));
  await doc.getByText(data.commentary.text, { exact: true }).evaluate((note) => note.scrollIntoView({ block: "center" }));
  await frame(page, "desktop-commentary-1440");
  // The Chromium print producer uses the same HTML passed to the iframe's
  // print dialog, with its authored @page and break rules.
  const printMarkup = await doc.locator("html").evaluate((html) => html.outerHTML);
  const print = await desktop.context.newPage();
  await print.setContent("<!doctype html>" + printMarkup);
  const pdf = await print.pdf({ printBackground: true, preferCSSPageSize: true });
  const pdfText = execFileSync("pdftotext", ["-raw", "-", "-"], { input: pdf, encoding: "utf8" });
  const printWords = pdfText.replace(/\s+/g, " ");
  check("A real Chromium PDF preserves the revision, scoped breach and labelled trade attribution",
    pdfText.includes(revision.digest) && /Cold storage [^\n]{0,80}0\.8000 -400\.00 USD Breach/.test(printWords) && printWords.includes("Main wallet")
    && printWords.includes("pool-leg inputs 399.5") && printWords.includes("not member volume") && !/\b1\.16\b/.test(pdfText));
  check("The PDF labels the explanation as AI text", printWords.includes("AI-generated text, not written by the author of this report"));
  check("The rendered PDF carries accepted evidence and omits private notes, wallet addresses, and grant details",
    pdfText.includes(accepted.method) && !pdfText.includes(data.notes[0].text) && !pdfText.includes(data.commentary.grant_id)
    && !pdfText.includes(data.commentary.ai_spend_usd) && Object.values(data.accounts).every((address) => !pdfText.toLowerCase().includes(address.slice(2).toLowerCase())));
  await print.close();

  await page.getByRole("checkbox", { name: "Include prior AI commentary" }).uncheck();
  await doc.getByText(data.commentary.text, { exact: true }).waitFor({ state: "hidden" });
  const without = JSON.parse(await download(page, "JSON"));
  function facts(output) {
    const { commentary, integrity, ...frozen } = output;
    return JSON.stringify(frozen);
  }
  check("Removing commentary leaves all frozen figures, metadata, and revision digest identical", facts(without) === facts(explained));
  await page.getByRole("checkbox", { name: "Include prior AI commentary" }).check();
  await doc.getByText(data.commentary.text, { exact: true }).waitFor();
  desktop.commentaryAllowed(false);
  const revoked = JSON.parse(await download(page, "JSON"));
  check("A revoked commentary authorization is rechecked before export while the frozen report remains usable",
    !revoked.commentary && facts(revoked) === facts(without));

  await page.evaluate(() => {
    window.fixtureOriginalBlobURL = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error("fixture download interruption"); };
  });
  await role(page, "CSV").click();
  await page.getByText(/The download did not start/).waitFor();
  await frame(page, "desktop-download-interrupted-1440");
  await page.evaluate(() => { URL.createObjectURL = window.fixtureOriginalBlobURL; });
  await desktop.context.setOffline(true);
  const retried = await download(page, "CSV");
  check("A previously previewed report downloads locally on retry while offline", parseCSV(retried).length === csv.length);
  await desktop.context.setOffline(false);

  await page.evaluate(axe.source);
  const findings = await page.evaluate(async () => (await window.axe.run("#pro-reports", { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] })).violations.map((v) => v.id));
  check("The desktop Reports panel has no automated WCAG A/AA findings " + JSON.stringify(findings), findings.length === 0);
  check("Reports run without uncaught page errors", desktop.errors.length === 0);
  await desktop.context.close();

  for (const [width, height] of [[320, 568], [360, 800], [375, 812], [430, 932], [768, 1024], [1440, 900]]) {
    const shot = await open(width, height);
    const reflow = () => shot.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    check(`The wallet summary and page reflow without overflow at ${width}px`, await reflow() && await visibleScope(shot.page).isVisible());
    if (width === 320) {
      await frame(shot.page, "phone-reflow-320");
      await shot.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      check("320px at 200% text size still reflows", await reflow());
    }
    await shot.context.close();
  }

  const address = Object.values(data.accounts)[0];
  const named = await open(1440, 900, { ai: true, note: { ...accepted, text: `Wallet ${address} is below its threshold.` } });
  const beforeRefusal = JSON.parse(await download(named.page, "JSON"));
  await named.page.getByRole("checkbox", { name: "Include prior AI commentary" }).check();
  const refusal = "The AI explanation was left out because its text or details contain what looks like a wallet address. The figures are unchanged.";
  await currentDocument(named.page).getByText(refusal, { exact: true }).waitFor();
  await named.page.locator("#pro-live").getByText(refusal, { exact: true }).waitFor({ state: "attached" });
  const { commentary_omitted, ...refused } = JSON.parse(await download(named.page, "JSON"));
  check("An explanation that names a wallet address is refused with its reason on screen, and the figures stay the same",
    commentary_omitted === "wallet_address" && !JSON.stringify(refused).includes(address) && facts(refused) === facts(beforeRefusal));
  await named.context.close();

  for (const [width, height] of [[320, 568], [390, 844], [1440, 900]]) {
    const { page: q, context, commentaryAllowed } = await open(width, height, { ai: true, note: { ...accepted, text: `Wallet _${"4".repeat(44)}_ is low.` } });
    const box = q.getByRole("checkbox", { name: "Include prior AI commentary" });
    await box.focus();
    await q.keyboard.press("Space");
    const why = q.locator("#pr-wallet-summary").getByText(refusal, { exact: true });
    await why.waitFor({ timeout: 5000 });
    check(`At ${width}px the reason for a refused explanation is on screen beside its checkbox, without overflow`,
      await buttonIsOnScreen(why) && await box.evaluate((el) => document.activeElement === el && document.getElementById(el.getAttribute("aria-describedby"))?.textContent) === refusal
      && await q.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    const status = q.locator("#pr-export-status");
    const kept = JSON.parse(await download(q, "JSON"));
    await status.getByText(/Download requested/).waitFor();
    check(`At ${width}px the export status says that the explanation was left out, and focus stays on the button`,
      kept.commentary_omitted === "wallet_address" && (await status.textContent()).includes(refusal) && await role(q, "JSON").evaluate((el) => document.activeElement === el));
    commentaryAllowed(false);
    const withdrawn = JSON.parse(await download(q, "JSON"));
    await status.getByText(/Download requested/).waitFor();
    check(`At ${width}px a refusal is not exported after the authorization is withdrawn`,
      !("commentary_omitted" in withdrawn) && /authorization could not be confirmed/.test(await status.textContent()) && !await why.count() && !await box.isChecked());
    await context.close();
  }

  const denied = await open(1440, 900, { plan: "free" });
  check("Free plan denial leaves no preview or export of the handed-off data", !(await visibleScope(denied.page).count())
    && await denied.page.getByRole("button", { name: "Personal risk review" }).isDisabled());
  await frame(denied.page, "desktop-denied-1440");
  await denied.context.close();

  const update = await open(1440, 900, { report: corrected });
  await currentDocument(update.page).getByText(/No figures are printed/).waitFor();
  const newRevision = JSON.parse(await download(update.page, "JSON"));
  check("A retracted observation produces a distinct withheld revision with previous revision reference and no wallet figures",
    newRevision.revision_digest !== revision.digest && newRevision.parent_revision === revision.digest && newRevision.output_mode === "withheld"
    && !newRevision.flows && newRevision.positions.every((row) => row.value === null));
  await frame(update.page, "desktop-withheld-1440");
  await update.context.close();

  const requestTypes = [...new Set(apiTraffic.map((call) => `${call.method} ${call.path}`))];
  check(`The report sends no content or inference request (${requestTypes.join(", ")})`, apiTraffic.every((call) => call.method === "GET" && !call.posted
    && ["/api/auth/me", "/api/wallets", "/api/quota", "/api/v2/reports/capabilities", "/api/gas"].includes(call.path)));
  if (write) await writeFile(new URL("results.json", evidence), JSON.stringify({
    issue: 871, release_gate: 833, coverage: ["U069", "U070", "U071", "U072", "U073", "U074", "U076"],
    engine: "Chromium " + browser.version(), tested_on: new Date().toISOString().slice(0, 10),
    route: reportRoute, entry: researchEntry, return: "Reports library", entitlement: "synthetic solo Pro and denied Free plan",
    fixture: "test/fixtures/pro-acceptance/two-wallet.json", revision_digest: revision.digest, frames, checks,
    reviewer: null, released: false, unrun: ["Real iOS and Android devices", "Assistive technology", "Native print dialog and physical printing", "Live authorization and commentary provider", "Human sign-off"],
  }, null, 2) + "\n");
  console.log(`\n${checks.length} browser and PDF checks passed.`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
