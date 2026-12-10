// Keyboard flow over the real Worker in workerd: discover → inspect → compare → export.
//
// The built site (_site/, `bundle exec jekyll build`) is served by the real
// Worker and assets binding in workerd (scripts/workerd-harness.mjs), with
// migrated D1 and outbound fetch failing closed, at 1280×800 and 390×844.
// Every step is driven by keyboard (Tab / Enter / typing), never by click.
//
//   node test/workerd-flow.cjs [--site _site] [--json out.json]
//
// Implemented on main and exercised here:
//   discover  /audits/            Tab to an audit report link, Enter
//   inspect   /audits/<slug>/     the report page, its heading, no sideways scroll at 390
//   export    /dashboard/market-intel/  "Export CSV" (admin token; a synthetic local
//             value bound only in this harness) → a real CSV from D1
//   sign-in   test/account-login-ui.cjs, reused as is, against the workerd-served site
// Not implemented on main (reported, not failed):
//   compare   no comparison page exists (peer comparison is PR #323)
//   account export download needs a signed session; its API is covered by test/dsar.mjs
//
// The onboarding dialog is kept shut with the onboarding fixture's own state
// (defi_onboarding_state = skipped, as test/onboarding-a11y.cjs seeds it).
// On a failed step a screenshot and the URL are saved to $WORKERD_ARTIFACTS
// (default: a temp dir); nothing is written when every step passes.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const SITE = path.resolve(args.includes("--site") ? args[args.indexOf("--site") + 1] : path.join(ROOT, "_site"));
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const ADMIN = "local-fixture-admin-token"; // synthetic, bound only inside this harness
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

async function flow(browser, base, vp) {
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
    // compare: not on main
    unimplemented.push({ viewport: vp.name, flow: "compare", note: "no comparison page on main; peer comparison is PR #323" });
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
    if (!ok("export: Enter on Export CSV downloads a CSV from D1 with the seeded day", dl && /^date,chain,total_events/.test(csv) && /2026-12-0\d,ethereum,42,/.test(csv), csv.slice(0, 200))) await onFail(page, `${vp.width}-export-csv`);
    ok("no page errors along the flow", errors.length === 0, errors.slice(0, 3));
  } finally {
    steps.push({ name: `${vp.name} wall`, ms: Date.now() - t0 });
    await ctx.close();
  }
}

(async () => {
  if (!fs.existsSync(path.join(SITE, "audits", "index.html"))) {
    console.error(`No ${SITE}/audits/index.html — build the site first: bundle exec jekyll build`);
    process.exit(1);
  }
  const H = await import(path.join(ROOT, "scripts/workerd-harness.mjs"));
  const t = Date.now();
  const wd = H.workdir({ siteDir: SITE });
  const rt = await H.start(wd, { bundleFile: H.bundle(wd).file, vars: { ADMIN_TOKEN: ADMIN } });
  const db = await rt.d1();
  const m = await H.applyMigrations(db, H.migrationFiles());
  if (m.failedAt) { console.error(`migration ${m.failedAt} failed in workerd D1: ${m.error} (see PR #472)`); process.exit(1); }
  const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  await db.prepare("INSERT INTO intel_daily_aggregates (date, chain, total_events, unique_wallets, score_sum, score_count) VALUES (?, 'ethereum', 42, 7, 4200, 7)").bind(day).run();
  const base = new URL(await rt.mf.ready).origin;
  const startMs = Date.now() - t;
  const browser = await chromium.launch();
  try {
    for (const vp of VIEWPORTS) await flow(browser, base, vp);
    console.log("\naccount sign-in (test/account-login-ui.cjs, unchanged) against the workerd-served site");
    try { await require("./account-login-ui.cjs")(browser, base); passed++; steps.push({ name: "account-login-ui", ok: true }); }
    catch (e) { failed++; steps.push({ name: "account-login-ui", ok: false }); console.log(`  FAIL  account-login-ui: ${e.message}`); }
  } finally {
    await browser.close();
    await rt.dispose();
  }
  for (const u of unimplemented) console.log(`UNIMPLEMENTED  ${u.flow} (${u.viewport}): ${u.note}`);
  console.log("UNIMPLEMENTED  account export download by keyboard: needs a signed session; API covered by test/dsar.mjs");
  console.log(`\nworkerd-flow: ${passed}/${passed + failed} passed; runtime start ${startMs} ms; outbound attempts ${rt.outbound.length}`);
  if (artifacts) console.log(`artifacts: ${artifacts}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ steps, unimplemented, start_ms: startMs, outbound: rt.outbound.length }, null, 2));
  process.exit(failed ? 1 : 0);
})();
