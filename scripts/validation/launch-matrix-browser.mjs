// #873 #833 rehearsal: loopback-only portfolio specimen and built Reports route.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import H from "../../test/browser-harness.cjs";
import { esc, verifyExport } from "../../assets/js/pro/export.js";
import { resolveCapabilities } from "../../assets/js/pro/capabilities.js";
import { ENTRY, REPORT, REPORT_LINK, fixture, launchDemo } from "../../test/fixtures/pro-acceptance/launch-demo.mjs";

const dir = new URL("../../docs/design/issue-713/launch-review/evidence/", import.meta.url);
const frame = (name) => fileURLToPath(new URL(name + ".png", dir));
const capture = process.argv.includes("--write");
const complete = launchDemo(), missing = launchDemo({ missingMarket: true });
const allowedShell = new Set(["/api/auth/me", "/api/wallets", "/api/quota", "/api/gas", "/api/v2/reports/capabilities"]);
const checks = [], frames = [];
const check = (name, value) => { assert.ok(value, name); checks.push(name); console.log("✓ " + name); };
const iso = (s) => esc(s.replace(".000Z", "Z"));
const fixtureHTML = (demo, plan) => {
  const partial = demo.read.status === "partial";
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Portfolio launch rehearsal</title>
<style>
  :root{color-scheme:dark;font:100% system-ui;background:#0c111b;color:#eef3fa}
  *{box-sizing:border-box}
  body{margin:0}
  header,main{width:min(100%,72rem);margin-inline:auto;padding:1rem}
  header{border-bottom:1px solid #304154;padding-block:1.1rem}
  h1{font-size:1.65rem;margin:.5rem 0}
  h2{font-size:1.18rem;margin:0 0 .65rem}
  p{margin:.5rem 0;color:#c9d5e4}
  ul{padding-inline-start:1.2rem;margin:.6rem 0}
  li+li{margin-block-start:.55rem}
  .content{display:grid;gap:1rem;grid-template-columns:1fr}
  section{border:1px solid #34475f;background:#141e2d;padding:1rem;border-radius:.65rem;min-width:0;overflow-wrap:anywhere}
  @media(min-width:54rem){.content{grid-template-columns:1fr 1fr}}
  .status{border-inline-start:3px solid #ffc77c;background:#302820;padding:.55rem .65rem;color:#ffe5bb}
  a{color:#80e9ed}.button{display:inline-flex;align-items:center;min-height:44px;border-radius:.45rem;
    padding:.45rem .75rem;background:#87e1e5;color:#071c23;font-weight:700;text-decoration:none}
  :focus-visible{outline:3px solid #ffc77c;outline-offset:4px}
  .actions{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin-top:1rem}
  [role=status]:empty{display:none}
</style>
<header>DeFi Scoring · synthetic release rehearsal</header>
<main>
  <h1>Two-wallet portfolio</h1>
  <p>Observation cutoff <time datetime="${iso(demo.revision.cutoff)}">${iso(demo.revision.cutoff)}</time> · USD</p>
  <div class="content">
    <section aria-labelledby="loan-review">
      <h2 id="loan-review">Loan review</h2>
      <p class="status">${partial ? "Market evidence unavailable. Live risk is unverified." : "Cold storage is below its liquidation threshold."}</p>
      <ul>${demo.loans.map((loan) => `<li><strong>${esc(loan.alias)}</strong><br>${loan.hf === null
        ? "Health factor unavailable" : `Health factor ${esc(loan.hf)} · buffer ${esc(loan.usd_buffer)} USD`}</li>`).join("")}</ul>
      <p>${esc(demo.revision.coverage.label)} · one excluded position</p>
      <div class="actions"><a id="report" class="button" href="${REPORT_LINK}">Open local report</a>
        <a href="${partial ? ENTRY : ENTRY + "?source=missing"}">${partial ? "Restore the fixture market receipt" : "Show missing market receipt"}</a>
      </div>
      <p role="status" id="handoff-status"></p>
    </section>
    <section aria-labelledby="market-comparison">
      <h2 id="market-comparison">Disputed market report</h2>
      <ul>${demo.dispute.rows.map((row) => `<li><strong>${esc(row.who)} · ${esc(row.value)} USD</strong><br>${esc(row.label)} · ${esc(row.window)}<br>${iso(row.at)}</li>`).join("")}</ul>
      <p>${esc(demo.dispute.notes[0])} Portfolio figures use the sealed portfolio receipts.</p>
    </section>
  </div>
  <p>${plan === "pro" ? "Role · synthetic solo Pro owner. Included reports use no AI budget." : "Role · synthetic Free viewer. This plan cannot create a report."}
    Hosted analysis and connected assistants are disabled.</p>
</main>
<script type="application/json" id="report-input">${JSON.stringify(demo.handoff).replaceAll("<", "\\u003c")}</script>
<script type="module">
  import { writeHandoff } from "/assets/js/pro/handoff.js";
  document.getElementById("report").addEventListener("click", (e) => {
    const handoff = JSON.parse(document.getElementById("report-input").textContent);
    if (!writeHandoff(sessionStorage, handoff)) {
      e.preventDefault();
      document.getElementById("handoff-status").textContent = "The browser blocked the handoff. Nothing was saved. Retry or return to the loan review.";
    }
  });
</script>
</html>`;
};

H.requireBuilt("dashboard/reports/index.html");
const server = await H.serve();
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
const requests = [];
try {
  browser = await chromium.launch(H.chromiumLaunchOptions());
  if (capture) await mkdir(dir, { recursive: true });

  async function open(width, height, plan = "pro") {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.route("**/*", (route) => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== base) return route.abort();
      if (url.pathname === ENTRY) return route.fulfill({ contentType: "text/html",
        body: fixtureHTML(url.searchParams.has("source") ? missing : complete, plan) });
      if (!url.pathname.startsWith("/api/")) return route.continue();
      requests.push({ path: url.pathname, method: req.method(), body: req.postData() !== null, query: url.search !== "" });
      if (url.pathname === "/api/auth/me") return route.fulfill({ json: { success: true,
        user: { id: "fixture-owner" }, subscription: { tier: plan, status: "active" } } });
      if (url.pathname === "/api/wallets") return route.fulfill({ json: { success: true, wallets: [] } });
      if (url.pathname === "/api/quota") return route.fulfill({ json: { success: true, quotas: {} } });
      if (url.pathname === "/api/v2/reports/capabilities") return route.fulfill({ json:
        resolveCapabilities({ account: { id: "fixture-owner", plan, plan_status: "active" }, flags: { pro_reports: true } }) });
      return route.fulfill({ status: 404 });
    });
    await context.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(new Date(complete.revision.cutoff));
    await page.goto(base + ENTRY);
    return { page, context, errors };
  }

  async function shot(page, name) {
    const route = new URL(page.url()).pathname;
    frames.push({ file: name + ".png", route, viewport: page.viewportSize() });
    if (capture) await page.screenshot({ path: frame(name), animations: "disabled" });
  }

  const mobile = await open(390, 844);
  const page = mobile.page;
  await page.getByText("Cold storage is below its liquidation threshold.", { exact: true }).waitFor();
  const loan = await page.getByRole("heading", { name: "Loan review" }).boundingBox();
  const action = await page.locator("#report").boundingBox();
  check("390px first viewport presents the loan breach and local report action",
    loan && loan.y < 844 && action && action.y + action.height <= 844 && await page.getByText(/Health factor 0\.8000 · buffer -400\.00 USD/).isVisible()
    && await page.getByText(/Health factor 1\.2500 · buffer 2000\.00 USD/).isVisible());
  check("disputed market values remain separate and carry observation times", await page.getByText(/Different time windows/).isVisible()
    && await page.getByText("Issuer statement · 1.00 USD").isVisible() && await page.getByText("Independent observation · 0.87 USD").isVisible());
  await shot(page, "phone-core-390");
  await page.keyboard.press("Tab");
  check("keyboard enters the local report with visible focus", await page.locator("#report").evaluate((button) =>
    document.activeElement === button && button.matches(":focus-visible")));
  await Promise.all([page.waitForURL(base + REPORT), page.keyboard.press("Enter")]);
  const preview = page.getByRole("button", { name: "Preview report", exact: true });
  await preview.waitFor();
  if (await page.locator("#pr-notes").isChecked()) await page.locator("#pr-notes").uncheck();
  await preview.click();
  const doc = page.frameLocator("#pr-doc");
  await doc.getByText(/Cold storage/).first().waitFor();
  check("built Reports renders the frozen exception-only scope", await doc.getByText(/0\.8000/).first().isVisible()
    && await doc.getByText(/excluded_by_owner/).first().isVisible());
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "JSON", exact: true }).click()]);
  const content = await readFile(await download.path(), "utf8");
  const report = JSON.parse(content);
  check("local JSON verifies and agrees with the preview and sealed view without private notes",
    verifyExport(content).ok && await doc.getByText(new RegExp(report.revision_digest)).first().count() > 0
    && report.cutoff === complete.revision.cutoff && report.sources.view_hash === complete.read.view_hash
    && report.exclusions.length === 1 && !content.includes(fixture.notes[0].text));
  await page.getByRole("button", { name: "Back to library" }).click();
  check("Back to library returns to Reports", await page.getByRole("heading", { name: "Reports library" }).isVisible());
  await page.goBack();
  check("browser Back returns to the synthetic portfolio entry", new URL(page.url()).pathname === ENTRY);
  check("phone journey completed without script errors", mobile.errors.length === 0);
  await mobile.context.close();

  const wide = await open(1440, 900);
  await shot(wide.page, "desktop-core-1440");
  await wide.page.getByRole("link", { name: "Show missing market receipt" }).click();
  await wide.page.getByText("Market evidence unavailable. Live risk is unverified.").waitFor();
  check("missing market shows an interruption and withholds both scoped health factors",
    await wide.page.getByText("Market evidence unavailable. Live risk is unverified.").isVisible()
    && await wide.page.getByRole("region", { name: "Loan review" }).getByRole("listitem").filter({ hasText: "Health factor unavailable" }).count() === 2
    && !await wide.page.getByText(/Health factor 0\.8000/).count());
  await shot(wide.page, "desktop-missing-1440");
  await wide.page.getByRole("link", { name: "Restore the fixture market receipt" }).click();
  await wide.page.getByText(/Health factor 0\.8000/).waitFor();
  check("recovering the fixture restores the dated breach", await wide.page.getByText(/Health factor 0\.8000/).isVisible());
  await wide.page.evaluate(() => {
    const store = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, data) {
      if (this === sessionStorage) throw new Error("fixture storage unavailable");
      return store.call(this, key, data);
    };
  });
  await wide.page.locator("#report").click();
  await wide.page.getByRole("status").getByText(/browser blocked the handoff/).waitFor();
  check("an interrupted handoff stays on the loan review without creating a draft", new URL(wide.page.url()).pathname === ENTRY
    && !await wide.page.evaluate(() => sessionStorage.getItem("defiscoring.pro.handoff")));
  await shot(wide.page, "desktop-interrupted-1440");
  await wide.context.close();

  const denied = await open(390, 844, "free");
  await denied.page.locator("#report").click();
  await denied.page.getByRole("button", { name: "Personal risk review" }).waitFor();
  check("Free can inspect the synthetic core but cannot preview or export the report", await denied.page
    .getByRole("button", { name: "Personal risk review" }).isDisabled() && !await denied.page.locator("#pr-doc").count());
  await shot(denied.page, "phone-free-denied-390");
  await denied.context.close();

  for (const width of [320, 360, 375, 390, 430, 768, 1440]) {
    const view = await open(width, width === 320 ? 568 : 844);
    const overflow = () => view.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    check(`synthetic entry reflows at ${width}px`, !(await overflow()));
    if (width === 320) {
      await view.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      check("320px still reflows at 200% text", !(await overflow()));
      await shot(view.page, "phone-reflow-320");
    }
    await view.context.close();
  }
  check("only local mocked shell and capability reads; no inference, billing or report-body request",
    requests.length > 0 && requests.every((req) => allowedShell.has(req.path) && req.method === "GET" && !req.body && !req.query));
  if (capture) await writeFile(new URL("browser-results.json", dir), JSON.stringify({
    issue: 873, gate: 833, engine: "Chromium " + browser.version(), synthetic: true, fixture_digest: fixture.fixture_digest,
    sealed_view: complete.read.view_hash, report_revision: report.revision_digest, frames, checks,
    entry: ENTRY, report_route: REPORT, return: ["Reports library", "Browser Back to fixture entry"],
    entitlement: ["solo Pro owner with zero AI budget", "Free viewer denied report creation"],
    unrun: ["physical iOS Safari", "physical Android Chrome", "other browser engines", "assistive technology",
      "real portfolio source and consent", "live inference and payment", "human usability studies"],
  }, null, 2) + "\n");
  console.log(`\n${checks.length} browser checks passed.`);
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
