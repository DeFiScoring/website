// Keyboard flow over the real Worker in workerd: discover → inspect → compare → export.
//
// The built site (dist/ from `npm run build`, or --site/SITE_DIR) is served by the real
// Worker and assets binding in workerd (scripts/workerd-harness.mjs), with
// migrated D1 and outbound fetch failing closed, at 1280×800 and 390×844.
// Every step is driven by keyboard (Tab / Enter / typing), never by click.
//
//   node test/workerd-flow.cjs [--site dist] [--json out.json] [--now 2027-01-01T00:00:00Z]
//
// Implemented on main and exercised here:
//   discover  /audits/            Tab to an audit report link, Enter
//   inspect   /audits/<slug>/     the report page, its heading, no sideways scroll at 390
//   compare   /research/          Tab and Space pick two assets, Tab to the tray's
//             "Compare 2 assets", Enter → /research/compare/ with both, in pick order
//   export    /dashboard/market-intel/  "Export CSV" (admin token; a synthetic local
//             value bound only in this harness) → a real CSV from D1
//   sign-in   test/account-login-ui.cjs, reused as is, against the workerd-served site
// Not implemented (reported, not failed):
//   account export download by keyboard needs a signed session in the browser;
//   the local browser session is #566. Its API is covered by test/dsar.mjs
//
// The export step seeds one aggregate row two days before "now" and checks the
// downloaded CSV against that day: header, exactly one row for the day and
// chain, its totals (test/lib/workerd-flow-util.cjs; boundaries in
// test/workerd-flow-util.mjs). "Now" is read once. --now replaces it for the
// seed and the check only: the Worker cuts the export window from its own
// clock, so the seeded day must stay inside the page's 30-day window.
//
// Browser: CHROMIUM_PATH if set, else as test/browser-harness.cjs finds it.
//
// The onboarding dialog is kept shut with the onboarding fixture's own state
// (defi_onboarding_state = skipped, as test/onboarding-a11y.cjs seeds it).
// On a failed step a screenshot and the URL are saved to $WORKERD_ARTIFACTS
// (default: a temp dir); nothing is written when every step passes.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const BH = require("./browser-harness.cjs");
const U = require("./lib/workerd-flow-util.cjs");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
// --site, else SITE_DIR, else dist/ (npm run build) or _site/: test/lib/site-dir.cjs.
const SITE = require("./lib/site-dir.cjs").siteDir({ explicit: args.includes("--site") ? args[args.indexOf("--site") + 1] : undefined });
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const ADMIN = "local-fixture-admin-token"; // synthetic, bound only inside this harness
const EXPORT_WINDOW_DAYS = 30; // the selected option of #intel-window on the page
const VIEWPORTS = [{ name: "desktop 1280×800", width: 1280, height: 800 }, { name: "mobile 390×844", width: 390, height: 844 }];

let passed = 0, failed = 0;
const steps = [];
const unimplemented = [];
let artifacts = null;
function ok(name, cond, detail) {
  steps.push({ name, ok: !!cond });
  if (cond) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `  (${JSON.stringify(detail)})` : ""}`); }
  return !!cond;
}
async function onFail(page, label) {
  artifacts ||= process.env.WORKERD_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), "workerd-flow-"));
  fs.mkdirSync(artifacts, { recursive: true });
  const f = path.join(artifacts, label.replace(/[^\w.-]+/g, "_"));
  await page.screenshot({ path: f + ".png", fullPage: false }).catch(() => {});
  fs.writeFileSync(f + ".url.txt", page.url() + "\n");
  console.log(`        captured: ${f}.png`);
}

// Press Tab until `match(activeElementInfo)` or `max` presses. Returns presses used, or -1.
async function tabTo(page, match, max = 150, key = "Tab") {
  for (let i = 1; i <= max; i++) {
    await page.keyboard.press(key);
    const info = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, id: el.id, href: el.getAttribute("href"), text: (el.innerText || el.value || "").trim().slice(0, 80),
        cls: String(el.className || ""), compare: el.getAttribute("data-compare"), checked: el.checked === true,
        visible: r.width > 0 && r.height > 0 };
    });
    if (info && match(info)) return i;
  }
  return -1;
}

async function newPage(browser, base, vp) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, acceptDownloads: true });
  await ctx.addInitScript(() => {
    if (!sessionStorage.getItem("__seeded")) {
      localStorage.clear();
      localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
      sessionStorage.setItem("__seeded", "1");
    }
  });
  // Same origin only: the Worker answers everything; third-party scripts and fonts are aborted.
  await ctx.route("**/*", (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

async function flow(browser, base, vp, day) {
  console.log(`\n${vp.name}`);
  const { ctx, page, errors } = await newPage(browser, base, vp);
  const t0 = Date.now();
  try {
    // discover
    await page.goto(base + "/audits/");
    const n = await tabTo(page, (i) => i.tag === "A" && /^\/audits\/[a-z0-9-]+\/$/.test(i.href || "") && i.visible);
    if (!ok(`discover: Tab reaches an audit report link on /audits/ (${n} presses)`, n > 0)) await onFail(page, `${vp.width}-discover`);
    const target = await page.evaluate(() => document.activeElement.getAttribute("href"));
    // inspect
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.pathname === target, { timeout: 10_000 }).catch(() => {});
    const h1 = await page.locator("h1").first().innerText().catch(() => "");
    if (!ok(`inspect: Enter opens ${target} with its report heading`, new URL(page.url()).pathname === target && /audit/i.test(h1), { url: page.url(), h1 })) await onFail(page, `${vp.width}-inspect`);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (!ok(`inspect: no horizontal scroll (${sideways}px over)`, sideways <= 1, sideways)) await onFail(page, `${vp.width}-inspect-overflow`);
    const back = await tabTo(page, (i) => i.tag === "A" && i.href === "/audits/" && i.visible);
    ok(`inspect: Tab reaches the link back to the directory (${back} presses)`, back > 0);
    // compare: pick two assets on the research index, follow the tray to the comparison
    await page.goto(base + "/research/");
    await page.waitForSelector("input[data-compare]", { timeout: 10_000 }).catch(() => {});
    const picks = [], presses = [];
    for (let k = 0; k < 2; k++) {
      const p = await tabTo(page, (i) => i.tag === "INPUT" && !!i.compare && !i.checked && i.visible);
      presses.push(p);
      if (p < 0) break;
      await page.keyboard.press("Space");
      picks.push(await page.evaluate(() => {
        const el = document.activeElement, name = el.closest("label") && el.closest("label").querySelector(".defi-sr-only");
        return { id: el.getAttribute("data-compare"), checked: el.checked === true, name: name ? name.textContent.trim() : "" };
      }));
    }
    const tray = await page.$$eval("#rs-tray li[data-picked]", (l) => l.map((x) => x.getAttribute("data-picked"))).catch(() => []);
    const two = picks.length === 2 && picks.every((x) => x.id && x.checked && x.name) && picks[0].id !== picks[1].id;
    if (!ok(`compare: Tab and Space pick two assets on /research/ (${presses.join(" + ")} presses)`, two && tray.join() === picks.map((x) => x.id).join(), { picks, tray })) await onFail(page, `${vp.width}-compare-pick`);
    // The tray follows the table and the pager, so the way there is through every remaining row.
    const go = await tabTo(page, (i) => i.tag === "A" && /\brs-tray-go\b/.test(i.cls) && i.visible, 400);
    if (!ok(`compare: Tab reaches "Compare 2 assets" in the tray (${go} presses)`, go > 0)) await onFail(page, `${vp.width}-compare-tray`);
    if (go > 0) { // Enter only on the tray link, never on whatever else has focus
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/research/compare/", { timeout: 10_000 }).catch(() => {});
      await page.waitForFunction(() => {
        const b = document.getElementById("rc-body");
        return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]');
      }, null, { timeout: 10_000 }).catch(() => {});
    }
    const cmp = {
      path: new URL(page.url()).pathname, ids: new URL(page.url()).searchParams.get("ids"),
      h1: await page.locator("h1").first().innerText().catch(() => ""),
      cols: await page.$$eval("#rc-table thead th[data-subject]", (ths) => ths.map((th) => ({ id: th.dataset.subject, name: (th.querySelector("a") || th).textContent.trim() }))).catch(() => []),
    };
    if (!ok("compare: Enter opens /research/compare/ with both assets side by side, in the order picked",
      two && cmp.path === "/research/compare/" && cmp.ids === picks.map((x) => x.id).join(",") && /compare assets/i.test(cmp.h1) &&
      cmp.cols.length === 2 && cmp.cols.every((c, i) => c.id === picks[i].id && c.name === picks[i].name), { picks, cmp })) await onFail(page, `${vp.width}-compare`);
    const sidewaysCmp = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (!ok(`compare: no horizontal scroll (${sidewaysCmp}px over)`, sidewaysCmp <= 1, sidewaysCmp)) await onFail(page, `${vp.width}-compare-overflow`);
    // export
    await page.goto(base + "/dashboard/market-intel/");
    const tok = await tabTo(page, (i) => i.id === "intel-admin-token");
    if (!ok(`export: Tab reaches the admin token field (${tok} presses)`, tok > 0)) await onFail(page, `${vp.width}-export-token`);
    await page.keyboard.type("wrong-token-of-equal-len-xx");
    const exp1 = await tabTo(page, (i) => i.id === "intel-export", 10);
    await page.keyboard.press("Enter");
    const status = page.locator("#intel-status");
    await status.filter({ hasText: /Export failed: Unauthorized/ }).waitFor({ timeout: 10_000 }).catch(() => {});
    if (!ok("export: a wrong token is refused with a visible, announced status (aria-live)", exp1 > 0 && /Export failed: Unauthorized/.test(await status.innerText()) && (await status.getAttribute("aria-live")) === "polite",
      await status.innerText())) await onFail(page, `${vp.width}-export-refused`);
    // Back to the field with Shift+Tab and replace the value.
    const back2 = await tabTo(page, (i) => i.id === "intel-admin-token", 10, "Shift+Tab");
    ok(`export: Shift+Tab returns to the token field (${back2} presses)`, back2 > 0);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(ADMIN);
    const exp2 = await tabTo(page, (i) => i.id === "intel-export", 10);
    if (exp2 < 0) await onFail(page, `${vp.width}-export-focus`);
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }).catch(() => null), page.keyboard.press("Enter")]);
    let csv = "";
    if (dl) csv = fs.readFileSync(await dl.path(), "utf8");
    const problems = dl ? U.checkIntelCsv(csv, day) : ["no download"];
    if (!ok(`export: Enter on Export CSV downloads a CSV from D1 whose one ${day} ${U.SEED.exported.chain} row has the seeded totals`, problems.length === 0, { problems, csv: csv.slice(0, 300) })) await onFail(page, `${vp.width}-export-csv`);
    ok("no page errors along the flow", errors.length === 0, errors.slice(0, 3));
  } finally {
    steps.push({ name: `${vp.name} wall`, ms: Date.now() - t0 });
    await ctx.close();
  }
}

const firstLine = (e) => String((e && e.message) || e).split("\n")[0];

async function main() {
  // One clock read for the whole run; --now replaces it for the seed and its check.
  let now = Date.now();
  if (args.includes("--now")) {
    try { now = U.parseUtcInstant(args[args.indexOf("--now") + 1]); }
    catch (e) { console.error(`--now: ${e.message}`); return 2; }
  }
  const day = U.seedDay(now);
  const oldest = U.seedDay(Date.now(), EXPORT_WINDOW_DAYS - 1);
  if (day < oldest) {
    console.error(`--now: the seeded day ${day} is before ${oldest}, outside the export page's ${EXPORT_WINDOW_DAYS}-day window, which the Worker cuts from its own clock. Boundary dates are covered offline by test/workerd-flow-util.mjs.`);
    return 2;
  }
  if (!fs.existsSync(path.join(SITE, "audits", "index.html"))) {
    console.error(`No ${SITE}/audits/index.html — build the site first: npm run build (or SITE_TARGET=worker SITE_OUT=_site node scripts/build-site.mjs)`);
    return 1;
  }
  let browser;
  try { browser = await chromium.launch(BH.chromiumLaunchOptions()); }
  catch (e) {
    console.error(`No Chromium to run the flow in: ${firstLine(e)}. Set CHROMIUM_PATH to a Chromium binary, or install the lockfile's: npx playwright install chromium`);
    return 1;
  }
  let rt = null, startMs = 0;
  // A Pages build (dist/) carries the Pages router at _worker.js, which the
  // Worker's dry-run bundle refuses in its assets directory: serve a copy
  // without it, as the worker target (SITE_TARGET=worker) builds it.
  let site = SITE, siteCopy = null;
  if (fs.existsSync(path.join(SITE, "_worker.js"))) {
    site = siteCopy = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-flow-site-"));
    fs.cpSync(SITE, site, { recursive: true, filter: (f) => f !== path.join(SITE, "_worker.js") });
  }
  try {
    const H = await import(path.join(ROOT, "scripts/workerd-harness.mjs"));
    const t = Date.now();
    const wd = H.workdir({ siteDir: site });
    rt = await H.start(wd, { bundleFile: H.bundle(wd).file, vars: { ADMIN_TOKEN: ADMIN } });
    const db = await rt.d1();
    const m = await H.applyMigrations(db, H.migrationFiles());
    if (m.failedAt) throw new Error(`migration ${m.failedAt} failed in workerd D1: ${m.error} (see PR #472)`);
    const seed = U.SEED.stored;
    await db.prepare("INSERT INTO intel_daily_aggregates (date, chain, total_events, unique_wallets, score_sum, score_count) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(day, seed.chain, seed.total_events, seed.unique_wallets, seed.score_sum, seed.score_count).run();
    const base = new URL(await rt.mf.ready).origin;
    startMs = Date.now() - t;
    console.log(`seeded day ${day} (two days before ${new Date(now).toISOString()})`);
    for (const vp of VIEWPORTS) await flow(browser, base, vp, day);
    console.log("\naccount sign-in (test/account-login-ui.cjs, unchanged) against the workerd-served site");
    try { await require("./account-login-ui.cjs")(browser, base); passed++; steps.push({ name: "account-login-ui", ok: true }); }
    catch (e) { failed++; steps.push({ name: "account-login-ui", ok: false }); console.log(`  FAIL  account-login-ui: ${e.message}`); }
  } finally {
    await browser.close().catch(() => {});
    if (rt) await rt.dispose().catch(() => {});
    if (siteCopy) fs.rmSync(siteCopy, { recursive: true, force: true });
  }
  unimplemented.push({ flow: "account export download by keyboard", issue: 566, note: "needs a signed session in the browser (local browser session: #566); API covered by test/dsar.mjs" });
  for (const u of unimplemented) console.log(`UNIMPLEMENTED  ${u.flow}: ${u.note}`);
  console.log(`\nworkerd-flow: ${passed}/${passed + failed} passed; runtime start ${startMs} ms; outbound attempts ${rt.outbound.length}`);
  if (artifacts) console.log(`artifacts: ${artifacts}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ now: new Date(now).toISOString(), seeded_day: day, steps, unimplemented, start_ms: startMs, outbound: rt.outbound.length }, null, 2));
  return failed ? 1 : 0;
}

// A throw outside a step (runtime start, migrations, a lost page) is one line
// and exit 1, after the browser and the runtime have been shut down.
main().then((code) => process.exit(code), (e) => {
  console.error(`workerd-flow: stopped before the summary (${passed} passed, ${failed} failed so far): ${firstLine(e)}`);
  process.exit(1);
});
