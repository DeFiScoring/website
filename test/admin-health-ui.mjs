/* Health tab: the job-queue section (#148).
 *
 * Loads the real admin/index.html, assets/css/admin.css and assets/js/admin.js
 * in the preinstalled Chromium. Every request is answered in-process: an admin
 * session, an empty users list, and a synthetic /api/admin/health payload with
 * one row per job state. Checks that the Health tab renders one row per job
 * with its state, depth and ages, escapes server text, keeps the page inside a
 * 390px viewport (the table scrolls in its own wrapper), and says so plainly
 * when the job tables are missing. No network; synthetic data only.
 *
 * Standalone: `node test/admin-health-ui.mjs`. It needs Playwright, so it is
 * not in test/run.mjs; tests.yml runs it as its own browser step
 * (test/manifest.json lane workflow-step).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

let chromium;
try { ({ chromium } = require("playwright")); } catch {
  console.log("SKIP  playwright is not installed here");
  process.exit(0);
}

const ORIGIN = "http://admin.test";
const page0 = fs.readFileSync(path.join(root, "admin/index.html"), "utf8")
  .replace(/^---[\s\S]*?---\n/, "")
  .replace(/\{\{ '([^']+)' \| relative_url \}\}\?v=\{\{[^}]*\}\}/g, "$1");
const asset = (p) => fs.readFileSync(path.join(root, p), "utf8");

const NOW = Date.parse("2026-12-10T01:00:00Z");
const MIN = 60_000, HOUR = 60 * MIN;
const row = (job, state, extra = {}) => ({
  job, available: true, state, warning: null, depth: 0, oldest_due_age_ms: null, in_progress: 0, parked: 0,
  last_invocation_at: NOW - 5 * MIN, last_success_at: NOW - 5 * MIN, recent_runs: [{ status: "ok" }, { status: "ok" }], ...extra,
});
const HEALTHY = {
  success: true, checked_at: NOW,
  warnings: ["ingest: firing and succeeding but the backlog is growing — 1 due, oldest 31 h overdue.", "<img src=x onerror=window.__xss=1>"],
  channels: [], sanctions: {}, jobs: { scores_last_24h: 3, active_alert_rules: 1, deliveries_last_24h: 0 },
  review_queue: { correction_request: { open: 1, claimed: 2, resolved: 3, dismissed: 0, overdue: 1, oldest_active_age_ms: 40 * MIN } },
  feed_monitor: { enabled: true, last_run_at: "2026-12-10T00:58:00Z", sources: [{ source_id: "synthetic_feed", state: "failing", reasons: ["consecutive_failures:3:timeout"] }, { source_id: "<b>x</b>", state: "ok", reasons: [] }] },
  job_queues: [
    row("retention-prune", "idle", { slots: { counts: { satisfied: 1, open: 1 } } }),
    row("sanctions-refresh", "not_firing", { last_invocation_at: NOW - 80 * HOUR, last_success_at: NOW - 80 * HOUR }),
    row("alert-scan", "failing", { slots: { counts: { satisfied: 20, missing: 1, failed: 3 } }, recent_runs: [{ status: "failed" }, { status: "failed" }, { status: "failed" }] }),
    row("rescore", "capped", { never_attempted: 0, retrying: 0, depth: 12, oldest_due_age_ms: 40 * MIN, in_progress: 1, recent_runs: [{ status: "aborted" }] }),
    row("ingest", "lagging", { slots: null, depth: 1, parked: 1, never_attempted: 2, retrying: 1, oldest_due_age_ms: 31 * HOUR, queue_detail: { by_state: { exhausted: 1 } } }),
    row("report-drafts", "disabled", { disabled: { reason: "<img src=x onerror=window.__xss=3>" } }),
    row("<b>evil</b>", "<i>x</i>", { recent_runs: [{ status: "<script>window.__xss=2</script>" }] }),
  ],
};

// #753: one overdue slot, one job that is off, one job whose monitoring is out of date, one without any record.
const UNCERTAIN = { state: "uncertain", last_good_at: "2026-12-10T00:25:00.000Z", age_ms: 35 * MIN, reasons: ["no_recent_good_evaluation"] };
const MEASURED = { state: "measured", last_good_at: "2026-12-10T00:55:00.000Z", age_ms: 5 * MIN, reasons: [] };
const INCOMPLETE = {
  ...HEALTHY, warnings: ["rescore: no completed run for two scheduled intervals — its state is not confirmed since 2026-12-10 00:25Z."],
  job_queues: [
    row("alert-scan", "healthy", { monitoring: MEASURED, slots: { counts: { satisfied: 286, missing: 1, failed: 1 } } }),
    row("rescore", "healthy", { monitoring: UNCERTAIN, last_invocation_at: NOW - 35 * MIN, last_success_at: NOW - 35 * MIN, slots: { counts: { satisfied: 94, missing: 2 } } }),
    row("ingest", "disabled", { monitoring: null, disabled: { reason: "INGEST_ENABLED is not 1" }, slots: null, last_invocation_at: null, last_success_at: null, recent_runs: [] }),
    row("build-snapshot", "unknown", { monitoring: { state: "uncertain", last_good_at: null, age_ms: null, reasons: ["never_evaluated"] }, slots: null, last_invocation_at: null, last_success_at: null, recent_runs: [] }),
    row("control-events", "failing", { monitoring: UNCERTAIN, last_success_at: NOW - 35 * MIN, recent_runs: [{ status: "failed" }, { status: "failed" }] }),
  ],
};
// FRAMES_DIR=<folder> also writes the frames that docs/design/issue-713/operator-health/README.md links.
const FRAMES = process.env.FRAMES_DIR;
const frame = async (page, name) => { if (FRAMES) await page.screenshot({ path: path.join(FRAMES, name) }); };

async function open(browser, health, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: FRAMES ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== ORIGIN) return route.abort(); // fail closed: fonts, CDNs, anything else
    const json = (o) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(o) });
    if (u.pathname === "/admin/") return route.fulfill({ status: 200, contentType: "text/html", body: page0 });
    if (u.pathname === "/assets/css/admin.css") return route.fulfill({ status: 200, contentType: "text/css", body: asset("assets/css/admin.css") });
    if (u.pathname === "/assets/js/data-table.js") return route.fulfill({ status: 200, contentType: "application/javascript", body: asset("assets/js/data-table.js") });
    if (u.pathname === "/assets/js/admin.js") return route.fulfill({ status: 200, contentType: "application/javascript", body: asset("assets/js/admin.js") });
    if (u.pathname === "/api/auth/me") return json({ success: true, user: { id: "u1", is_admin: true, primary_wallet: "0x" + "0".repeat(39) + "1" } });
    if (u.pathname === "/api/admin/health") return json(typeof health === "function" ? health() : health);
    if (u.pathname.startsWith("/api/admin/")) return json({ success: true, users: [], items: [], rows: [], total: 0 });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(ORIGIN + "/admin/");
  await page.click('[data-tab="health"]');
  await page.waitForFunction(() => /Job queues/.test(document.getElementById("health-body")?.textContent || ""), null, { timeout: 5000 });
  return { ctx, page, errors };
}

// PLAYWRIGHT_CHROMIUM_EXECUTABLE points at a preinstalled browser when the
// installed playwright version has not downloaded its own.
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
try {
  {
    const { ctx, page, errors } = await open(browser, HEALTHY, { width: 1280, height: 900 });
    check("staff health shows research counts and age in a labelled table",
      (await page.locator("#review-queue-metrics tbody tr").innerText()).trim().split(/\s*\t\s*/).join("|") ===
        "correction request|1|2|3|0|1|40 min");
    const feed = await page.$$eval("#feed-monitor tbody tr", (trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent.trim()).join("|")));
    check("the source monitor lists each source with its state and reason (#201)", feed.join() === "synthetic_feed|failing|consecutive_failures:3:timeout,<b>x</b>|ok|—", feed);
    const rows = await page.$$eval("#job-queues-table tbody tr", (trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent.trim())));
    const byJob = Object.fromEntries(rows.map((r) => [r[0], r]));
    check("one row per job in job_queues", rows.length === HEALTHY.job_queues.length, rows.map((r) => r[0]));
    check("each case reads differently: not firing, failing, lagging, capped, idle",
      byJob["sanctions-refresh"]?.[1] === "NOT FIRING" && byJob["alert-scan"]?.[1] === "FAILING"
        && byJob["ingest"]?.[1] === "LAGGING" && byJob["rescore"]?.[1] === "CAPPED" && byJob["retention-prune"]?.[1] === "IDLE", byJob);
    check("depth, oldest due age, in progress and parked are shown (ingest: 1 due, 31 h, 1 parked; rescore: 12 due, 40 min, 1 in progress)",
      byJob["ingest"]?.[2] === "1" && byJob["ingest"]?.[3] === "31 h" && byJob["ingest"]?.[5] === "1"
        && byJob["rescore"]?.[2] === "12" && byJob["rescore"]?.[3] === "40 min" && byJob["rescore"]?.[4] === "1", { ingest: byJob["ingest"], rescore: byJob["rescore"] });
    check("never started and retrying are their own columns, apart from parked (ingest: 1 parked, 2 never started, 1 retrying) (S07-N45)",
      byJob["ingest"]?.[5] === "1" && byJob["ingest"]?.[6] === "2" && byJob["ingest"]?.[7] === "1"
        && byJob["rescore"]?.[6] === "0" && byJob["rescore"]?.[7] === "0", { ingest: byJob["ingest"], rescore: byJob["rescore"] });
    check("a response without those fields (older API) shows — rather than a made-up 0",
      byJob["alert-scan"]?.[6] === "—" && byJob["alert-scan"]?.[7] === "—", byJob["alert-scan"]);
    check("last run, last success and recent outcomes are shown",
      byJob["alert-scan"]?.[10] === "failed · failed · failed" && /2026-12-10 00:55Z/.test(byJob["retention-prune"]?.[8] || ""), byJob["alert-scan"]);
    check("missed and failed slots of the last 24 h are shown; the open slot is not counted; no slot data shows — (#753)",
      byJob["alert-scan"]?.[11] === "1 / 3 of 24" && byJob["retention-prune"]?.[11] === "0 / 0 of 1"
        && byJob["ingest"]?.[11] === "—" && byJob["rescore"]?.[11] === "—", rows.map((r) => [r[0], r[11]]));
    const xss = await page.evaluate(() => window.__xss ?? null);
    const injected = await page.$$eval("#health-body b, #health-body i, #health-body script, #health-body img", (n) => n.length);
    check("server text is escaped: no element or script is created from job names, states, outcomes or warnings",
      xss === null && injected === 0 && rows.some((r) => r[0] === "<b>evil</b>"), { xss, injected });
    check("the existing health sections still render", /Delivery channels/.test(await page.textContent("#health-body")) && /Scheduled jobs/.test(await page.textContent("#health-body")));
    check("no page errors", errors.length === 0, errors);
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, HEALTHY, { width: 390, height: 844 });
    const m = await page.evaluate(() => {
      const wrap = document.querySelector("#job-queues-table").closest(".ds-admin__table-wrap");
      return {
        docW: document.documentElement.scrollWidth, vw: window.innerWidth,
        wrapW: wrap.getBoundingClientRect().width, wrapRight: wrap.getBoundingClientRect().right,
        tableW: document.querySelector("#job-queues-table").scrollWidth, wrapScroll: getComputedStyle(wrap).overflowX,
      };
    });
    check("at 390px the page does not overflow; the job table scrolls inside its own wrapper",
      m.docW <= m.vw && m.wrapRight <= m.vw && (m.tableW <= m.wrapW || m.wrapScroll === "auto" || m.wrapScroll === "scroll"), m);
    check("no page errors at 390px", errors.length === 0, errors);
    await ctx.close();
  }
  {
    const { ctx, page } = await open(browser, { ...HEALTHY, job_queues: null, review_queue: null }, { width: 1280, height: 900 });
    const text = await page.textContent("#health-body");
    check("when job tables are missing (job_queues null) the section says so instead of showing an empty table",
      /Queue state is unavailable/.test(text) && !(await page.$("#job-queues-table")), text.slice(-200));
    check("an unavailable review queue shows an explicit message",
      /Review queue metrics are unavailable/.test(text) && !(await page.$("#review-queue-metrics")));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, { ...HEALTHY, channels: [{ channel: "telegram", configured: true, status: "unknown", detail: "Configured, but the delivery history could not be read.", last_7d: null }] }, { width: 1280, height: 900 });
    const text = await page.textContent("#health-body");
    check("a channel whose history could not be read shows as unknown, with no counts", /telegramUNKNOWNConfigured, but the delivery history could not be read\.——/.test(text) && errors.length === 0, [text.slice(0, 400), errors]);
    await ctx.close();
  }
  const cells = (page) => page.$$eval("#job-queues-table tbody tr", (trs) => Object.fromEntries(trs.map((tr) => [tr.children[0].textContent, { pill: tr.querySelector(".ds-admin__pill").textContent, why: tr.querySelector(".ds-admin__why")?.textContent ?? null, slots: tr.children[11].textContent }])));
  {
    let served = INCOMPLETE;
    const { ctx, page, errors } = await open(browser, () => served, { width: 1440, height: 900 });
    const c = await cells(page);
    check("a healthy state with no completed run for two intervals reads NOT CONFIRMED, with the last completed run in UTC (#753)",
      c.rescore.pill === "NOT CONFIRMED" && c.rescore.why === "Last completed run 2026-12-10 00:25Z", c.rescore);
    check("a job that is off shows its reason as text, and no slot figures (#753)", c.ingest.pill === "DISABLED" && c.ingest.why === "INGEST_ENABLED is not 1" && c.ingest.slots === "—", c.ingest);
    check("a job without any record says so and shows no time (#753)", c["build-snapshot"].pill === "NO RUNS YET" && c["build-snapshot"].why === "No completed run recorded", c["build-snapshot"]);
    check("an alarm keeps its own name while the monitoring is uncertain (#753)", c["control-events"].pill === "FAILING" && /00:25Z/.test(c["control-events"].why), c["control-events"]);
    check("a measured job has no extra line; its overdue slot is counted (#753)", c["alert-scan"].pill === "HEALTHY" && c["alert-scan"].why === null && c["alert-scan"].slots === "1 / 1 of 288", c["alert-scan"]);
    await page.$eval("#job-queues-title", (n) => n.scrollIntoView());
    await page.evaluate(() => window.scrollBy(0, -80)); // clear the sticky bar
    await frame(page, "desktop-1440.png");
    served = { ...INCOMPLETE, job_queues: [row("sanctions-refresh", "idle", { monitoring: { state: "uncertain", last_good_at: null, age_ms: null, reasons: ["evaluation_failed"] } }), row("review-queue", "idle", { monitoring: MEASURED })] };
    await page.click('[data-tab="users"]');
    await page.click('[data-tab="health"]');
    await page.waitForFunction(() => document.querySelectorAll("#job-queues-table tbody tr").length === 2, null, { timeout: 5000 });
    const idle = await cells(page);
    check("an idle job that is not confirmed does not read IDLE; a confirmed one does (#753)",
      idle["sanctions-refresh"].pill === "NOT CONFIRMED" && idle["sanctions-refresh"].why === "No completed run recorded" && idle["review-queue"].pill === "IDLE", idle);
    served = { ...INCOMPLETE, warnings: [], job_queues: [row("rescore", "healthy", { monitoring: MEASURED, slots: { counts: { satisfied: 95, missing: 1 } } })] };
    await page.click('[data-tab="users"]');
    await page.click('[data-tab="health"]');
    await page.waitForFunction(() => document.querySelectorAll("#job-queues-table tbody tr").length === 1, null, { timeout: 5000 });
    const back = (await cells(page)).rescore;
    check("after one completed run it reads HEALTHY again, and the missed slot stays counted (#753)", back.pill === "HEALTHY" && back.why === null && back.slots === "1 / 0 of 96", back);
    await page.$eval("#job-queues-title", (n) => n.scrollIntoView());
    await page.evaluate(() => window.scrollBy(0, -80));
    await frame(page, "recovered-1440.png");
    check("no page errors in the incomplete and recovered states", errors.length === 0, errors);
    await ctx.close();
  }
  for (const [width, height] of [[390, 844], [320, 568]]) {
    const { ctx, page, errors } = await open(browser, INCOMPLETE, { width, height });
    const region = page.locator('[aria-labelledby="job-queues-title"]');
    // By keyboard only: Tab from the Health button, then the arrow keys scroll to the last column.
    await page.focus('[data-tab="health"]');
    let focused = false;
    for (let i = 0; i < 12 && !focused; i++) { await page.keyboard.press("Tab"); focused = await region.evaluate((n) => n === document.activeElement); }
    const ring = await region.evaluate((n) => getComputedStyle(n).outlineStyle !== "none");
    await frame(page, `phone-${width}.png`);
    for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(400);
    const m = await region.evaluate((n) => ({ left: n.scrollLeft, max: n.scrollWidth - n.clientWidth, doc: document.documentElement.scrollWidth, vw: window.innerWidth }));
    await frame(page, `phone-${width}-slots.png`);
    check(`at ${width}px the page reflows, and the job table is reached and scrolled to its last column by keyboard (#753)`,
      focused && ring && m.doc <= m.vw && m.max > 0 && m.left >= m.max - 1 && errors.length === 0, { focused, ring, ...m, errors });
    await ctx.close();
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} admin-health-ui checks passed`);
process.exit(failed.length ? 1 : 0);
