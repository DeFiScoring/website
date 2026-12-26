#!/usr/bin/env node
// Standalone browser acceptance matrix for the public slice (#139; engine
// record for #140). Not part of `npm test`; CI runs it on Chromium in the
// browser job of .github/workflows/tests.yml, on _site/ and with
// views-research.json on the research_entry rehearsal copy.
//
//   npm run build                       # dist/ (or SITE_DIR=<dir>; test/lib/site-dir.cjs)
//   node test/acceptance/browser-matrix.cjs [--json report.json] [--views table.json]
//        [--engines chromium,firefox,webkit] [--require-engines chromium]
//
// For every present view in test/acceptance/views.json, per engine:
//   • reflow: no horizontal scroll at 390×844, at 640×400 (1280×800 at 200%
//     zoom, as #139 emulates it) and with 200% root text scale at 1280×800
//     and, layout only, at 320 and 768 wide: the heading shows, nothing
//     scrolls sideways and no link, button or badge covers another
//   • keyboard: Tab reaches a control inside <main>; every focused control is
//     visible, not covered (e.g. by the fixed top bar) and shows an indicator
//   • deep link: cold load, reload and back/forward land on the stated
//     heading; focus-on-heading is checked and listed as a known deviation
//     where #136 has not landed
//   • data views: /api/* hanging, 500 and malformed. The page must not throw,
//     must not print NaN/undefined/[object Object], and must show some state
//   • charts: each <canvas>/chart <svg> has a text alternative or a table
//     inside the same figure/section
//   • unknown paths: the HTTP status the configured asset handling gives
//     (wrangler.jsonc not_found_handling); 200 is a known deviation (#80)
//
//   • analyst workflow (#246 gate 5), at 1280×800 and 390×844, by keyboard:
//     discover (Tab reaches the asset's link on the index), inspect (Enter
//     opens that asset), compare (Space picks the assets, Enter on the tray
//     link opens the compare route with each of them), export (Tab and Enter
//     on each export control give a download that parses). Each step is bound
//     to its view by "workflow_steps" in the view table, never by position.
//   • states, at the same two sizes: loading and degraded from the data
//     modes, empty from the view's "empty_state" path. A view that carries a
//     workflow step must show its loading and failed states visibly, or the
//     run fails
//
// An engine whose browser is not installed is reported "not tested" with the
// reason, never as a pass (#140). Views with present:false are reported "not
// tested: view not on this build". Exit 1 on any failure not listed as a
// known deviation in views.json, and (#564) when no engine was tested, when
// an engine named by --require-engines was not tested, or when a tested
// engine opened no view. Exit 2 on an unknown engine name or a view table
// that does not name every workflow step. The rules and the evidence for the
// gate are in lib/matrix-evidence.cjs (offline: test/matrix-evidence.mjs).
//
// Every /api/* call is answered locally and every other origin is aborted,
// so nothing leaves the machine; no real OAuth, email or wallet is used.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const E = require("./lib/matrix-evidence.cjs");
let pw = null;
try { pw = require("playwright"); } catch { /* every engine is then "not tested", which fails the run */ }

const ROOT = path.resolve(__dirname, "..", "..");
const SITE = require("../lib/site-dir.cjs").siteDir();
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
// --views selects another table, e.g. views-research.json for a research build.
const TABLE = JSON.parse(fs.readFileSync(path.resolve(opt("--views") || path.join(__dirname, "views.json")), "utf8"));
// A flag given without a value is an empty name, not the default.
const flag = (k) => (args.includes(k) ? opt(k) ?? "" : undefined);
const RUN = E.parseEngines(flag("--engines"), flag("--require-engines"));
const BIND = E.bindWorkflow(TABLE);
if (RUN.problems.length || BIND.problems.length) {
  for (const p of RUN.problems) console.error(`usage: ${p}`);
  for (const p of BIND.problems) console.error(`view table: ${p}`);
  process.exit(2);
}
const ENGINES = RUN.engines;
// The views that carry a workflow step: their states are evidence for the gate.
const WF_VIEWS = new Set(Object.values(BIND.steps));

const VIEWPORTS = [
  { name: "390", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
  { name: "200%", width: 640, height: 400 },
];
// Sizes checked for layout only: the narrowest reflow width and a tablet.
const LAYOUT_VIEWPORTS = [{ name: "320", width: 320, height: 640 }, { name: "768", width: 768, height: 1024 }];
// The two sizes the workflow gate reads: steps and states are exercised at both.
const WF_VIEWPORTS = VIEWPORTS.filter((v) => E.WORKFLOW_VIEWPORTS.includes(v.name));
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json",
  ".csv": "text/csv; charset=utf-8", ".woff2": "font/woff2", ".webp": "image/webp",
};

// Serve _site/ the way the configured asset handling would: with
// single-page-application fallback, an unknown path answers index.html 200.
function notFoundHandling() {
  try {
    const src = fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
    const m = /"not_found_handling"\s*:\s*"([^"]+)"/.exec(src);
    return m ? m[1] : "none";
  } catch { return "none"; }
}
const NFH = process.env.NOT_FOUND_HANDLING || notFoundHandling();

function serve() {
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const FIX = path.join(__dirname, "fixtures");
    let file = p.startsWith("/__fixtures__/") ? path.join(FIX, p.slice(14)) : path.join(SITE, p);
    if (!file.startsWith(SITE) && !file.startsWith(FIX)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    else if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    if (!fs.existsSync(file)) {
      if (NFH === "single-page-application") { file = path.join(SITE, "index.html"); }
      else if (NFH === "404-page" && fs.existsSync(path.join(SITE, "404.html"))) {
        res.writeHead(404, { "content-type": TYPES[".html"] }); return fs.createReadStream(path.join(SITE, "404.html")).pipe(res);
      } else { res.writeHead(404); return res.end("not found"); }
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// API modes. "signed-out" is the default every view must render in.
const API = {
  "signed-out": (route) => route.fulfill({ status: 401, contentType: "application/json", body: '{"success":false,"error":"unauthenticated"}' }),
  "hang": () => { /* never answered: the unloaded state */ },
  "http-500": (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"success":false,"error":"stub 500"}' }),
  "malformed": (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"success":true,"data":' }),
};

function launchOptions(engine) {
  if (engine === "chromium") {
    if (process.env.CHROMIUM_PATH) return { executablePath: process.env.CHROMIUM_PATH };
    if (fs.existsSync("/opt/pw-browsers/chromium")) return { executablePath: "/opt/pw-browsers/chromium" };
  }
  return {};
}
async function launch(engine) {
  if (!pw) return { reason: "playwright is not installed (npm ci)" };
  const type = pw[engine];
  if (!type) return { reason: `unknown engine ${engine}` };
  const lo = launchOptions(engine);
  if (!lo.executablePath) {
    let exe; try { exe = type.executablePath(); } catch (e) { exe = null; }
    if (!exe || !fs.existsSync(exe)) return { reason: `${engine} browser not installed (npx playwright install ${engine})` };
  }
  try { return { browser: await type.launch(lo) }; }
  catch (e) { return { reason: `${engine} failed to launch: ${e.message.split("\n")[0]}` }; }
}

// view.data_routes: path prefixes the data modes apply to (default /api/;
// the research pages read /assets/fixtures/research/ in fixture mode).
// view.init: window globals set before any page script (e.g. the live flag).
async function newPage(browser, base, vp, mode = "signed-out", view = {}) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, acceptDownloads: true });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 })); } catch (_) {} });
  if (view.init) await ctx.addInitScript((g) => { Object.assign(window, g); }, view.init);
  const dataRoutes = view.data_routes || ["/api/"];
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (mode !== "signed-out" && dataRoutes.some((r) => u.pathname.startsWith(r))) return API[mode](route);
    if (u.pathname.startsWith("/api/")) return API[mode](route);
    return route.continue();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

// ── in-page probes ───────────────────────────────────────────────────────
// Pages that render from fetched data settle after "load": poll a probe until
// it holds (or time runs out) instead of reading once after a fixed wait.
async function settle(probe, ok, ms = 2500) {
  const end = Date.now() + ms; let v = await probe();
  while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 100)); v = await probe(); }
  return v;
}
// <body> clips on a phone, so a page that is too wide shows it in the body's
// width and not in the document's: take the larger one.
const overflow = (page) => page.evaluate(() => {
  const d = document.documentElement, scrollWidth = Math.max(d.scrollWidth, document.body.scrollWidth);
  return { scrollWidth, clientWidth: d.clientWidth, overflows: scrollWidth > d.clientWidth + 1 };
});
// Links, controls and badges in <main> that cover one another. Only near
// neighbours in the document are compared; fixed and sticky ones are meant to.
const overlaps = (page) => page.evaluate(() => {
  const els = [...document.querySelectorAll("main a, main button, main input, main select, main summary, main .defi-state-badge")].filter((e) => {
    const c = getComputedStyle(e), r = e.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1 || c.visibility === "hidden" || !e.checkVisibility()) return false; // not in a closed <details>
    for (let p = e; p && p.tagName !== "MAIN"; p = p.parentElement) if (["fixed", "sticky"].includes(getComputedStyle(p).position)) return false;
    return true;
  });
  const rects = els.map((e) => [...e.getClientRects()]), name = (e) => (e.textContent || e.id || e.tagName).trim().replace(/\s+/g, " ").slice(0, 24);
  const out = [];
  for (let i = 0; i < els.length; i++) for (let k = i + 1; k < Math.min(els.length, i + 12); k++) {
    if (els[i].contains(els[k]) || els[k].contains(els[i])) continue;
    if (rects[i].some((p) => rects[k].some((q) => Math.min(p.right, q.right) - Math.max(p.left, q.left) > 3 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 5))) out.push(`${name(els[i])} / ${name(els[k])}`);
  }
  return out;
});
const heading = (page) => page.evaluate(() => {
  const h = document.querySelector("main h1, h1");
  return h ? h.textContent.trim().replace(/\s+/g, " ") : null;
});
const focusIsHeading = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return !!a && (/^H[1-2]$/.test(a.tagName) || (a.querySelector && a === document.querySelector("h1")));
});
// The states visible inside <main>, by the shared vocabulary (assets/js/state.js
// writes data-state on every block and badge). STATE_SEL below also matches a
// live region that is always there, so it cannot say which state is shown;
// the workflow evidence reads this instead.
const shownStates = (page) => page.evaluate(() => [...document.querySelectorAll("main [data-state], [role=main] [data-state]")]
  .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
  .map((e) => ({ state: e.getAttribute("data-state"), text: e.innerText.trim().replace(/\s+/g, " ") })));
// The words of the visible empty state, or null when none is shown.
const emptyState = async (page) => (await shownStates(page)).find((x) => x.state === "empty")?.text || null;
// What a failed source may be shown as (docs/state-vocabulary.md).
const FAILED_STATES = ["unavailable", "error"];

// Press Tab until the focused element matches `sel`. Returns the number of
// presses, or 0 when `max` presses never got there.
async function tabTo(page, sel, max = 400) {
  for (let i = 1; i <= max; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((s) => { const a = document.activeElement; return !!a && a !== document.body && a.matches(s); }, sel)) return i;
  }
  return 0;
}

async function keyboardWalk(page, max = 40) {
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto"; // measure where the browser put focus, not mid-animation
    document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.scrollTo(0, 0);
    document.querySelectorAll("[data-bm-stop]").forEach((e) => e.removeAttribute("data-bm-stop"));
  });
  const seen = [], problems = [];
  let reachedMain = false;
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(30);
    const f = await page.evaluate((n) => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      if (el.hasAttribute("data-bm-stop")) return { wrapped: true };
      el.setAttribute("data-bm-stop", String(n));
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const id = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
        (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
      const cx = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
      const cy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
      const top = document.elementFromPoint(cx, cy);
      const covered = !!top && top !== el && !el.contains(top) && !top.contains(el);
      const indicator = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) ||
        (cs.boxShadow && cs.boxShadow !== "none") || el.matches(":focus-visible") && cs.outlineStyle !== "none";
      return {
        id, inMain: !!el.closest("main, [role=main]"),
        visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
        covered, coveredBy: covered ? top.tagName.toLowerCase() + (top.className && typeof top.className === "string" ? "." + top.className.trim().split(/\s+/)[0] : "") : null,
        indicator: !!indicator,
      };
    }, i);
    if (f && !f.wrapped && (!f.visible || f.covered)) {
      // A skip link or sticky header may still be animating in: measure once
      // more after the transition before calling it hidden.
      await page.waitForTimeout(400);
      Object.assign(f, await page.evaluate(() => {
        const el = document.activeElement, r = el.getBoundingClientRect();
        const cx = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1), cy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
        const top = document.elementFromPoint(cx, cy);
        return { visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
                 covered: !!top && top !== el && !el.contains(top) && !top.contains(el) };
      }));
    }
    if (!f) continue;
    if (f.wrapped) break; // back to a control already visited
    seen.push(f);
    if (f.inMain) reachedMain = true;
    if (!f.visible) problems.push(`${f.id} focused but not visible`);
    else if (f.covered) problems.push(`${f.id} focused under ${f.coveredBy}`);
    if (!f.indicator) problems.push(`${f.id} has no focus indicator`);
  }
  return { count: seen.length, reachedMain, problems: [...new Set(problems)] };
}

const chartAlternatives = (page) => page.evaluate(() => {
  const out = [];
  const charts = [...document.querySelectorAll("canvas, svg[role=img], svg.chart, svg[class*=chart]")]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 40 && r.height > 40; });
  for (const el of charts) {
    const name = el.getAttribute("aria-label") || (el.getAttribute("aria-labelledby") && document.getElementById(el.getAttribute("aria-labelledby"))?.textContent) ||
      el.querySelector?.("title")?.textContent || (el.tagName === "CANVAS" ? el.textContent.trim() : "");
    const box = el.closest("figure, section, .defi-card, [data-chart]") || el.parentElement;
    const table = !!box && !!box.querySelector("table");
    const caption = !!box && !!box.querySelector("figcaption");
    out.push({ el: el.tagName.toLowerCase() + (el.id ? "#" + el.id : ""), hidden: el.getAttribute("aria-hidden") === "true",
      ok: !!(name && name.trim()) || table || caption });
  }
  return out;
});

const BAD_TEXT = /\bNaN\b|\bundefined\b|\[object Object\]|\bInfinity\b/;
const STATE_SEL = "[role=status], [role=alert], [aria-live], [aria-busy=true], .state-block, [data-state], .defi-empty, .skeleton, [class*=loading], [class*=empty]";

// ── analyst workflow ─────────────────────────────────────────────────────
// discover → inspect and discover → compare at one viewport, by keyboard only
// (export runs with its view's export block). `done(step, view, completed,
// detail)` is called once per step, whatever happens.
async function workflowRun(browser, base, vp, steps, done) {
  const { discover, inspect, compare } = steps;
  const here = (page) => page.url().slice(base.length);
  const pending = new Set(["discover", "inspect", "compare"]);
  const mark = (name, ok, detail) => { pending.delete(name); done(name, steps[name], ok, detail); };
  const giveUp = (names, e) => { for (const n of names) if (pending.has(n)) mark(n, false, e.message.split("\n")[0]); };
  {
    const { ctx, page } = await newPage(browser, base, vp, "signed-out", discover);
    try {
      await page.goto(base + discover.path, { waitUntil: "load" });
      const link = `main a[href*="${E.STEP_ROUTES.inspect}"][href*="id=${new URL(inspect.path, base).searchParams.get("id")}"]`;
      const listed = await settle(() => page.locator(link).count(), (n) => n > 0, 5000);
      const tabs = listed ? await tabTo(page, link) : 0;
      mark("discover", tabs > 0, !listed ? "the index did not list the asset" : tabs ? `Tab reached the asset's link in ${tabs} stops` : "Tab never reached the asset's link");
      if (!tabs) mark("inspect", false, "the asset's link was not reached");
      else {
        await page.keyboard.press("Enter");
        const at = await settle(() => here(page), (u) => E.sameRoute(u, inspect.path), 5000);
        let h = null;
        if (E.sameRoute(at, inspect.path)) {
          await page.waitForLoadState("load");
          h = await settle(() => heading(page), (x) => !!x && new RegExp(inspect.heading, "i").test(x), 5000);
        }
        mark("inspect", !!h && new RegExp(inspect.heading, "i").test(h), `Enter on the link gave ${at} h1=${JSON.stringify(h)}`);
      }
    } catch (e) { giveUp(["discover", "inspect"], e); }
    await ctx.close();
  }
  {
    const ids = new URL(compare.path, base).searchParams.get("ids").split(",");
    const { ctx, page } = await newPage(browser, base, vp, "signed-out", discover);
    try {
      await page.goto(base + discover.path, { waitUntil: "load" });
      const box = (id) => `main input[type=checkbox][data-compare="${id}"]`;
      const listed = await settle(() => page.evaluate((sels) => sels.every((x) => !!document.querySelector(x)), ids.map(box)), (x) => x === true, 5000);
      let picked = 0;
      while (listed && picked < ids.length && await tabTo(page, ids.map((id) => `${box(id)}:not(:checked)`).join(", "))) {
        await page.keyboard.press("Space");
        picked++;
      }
      const tabs = picked === ids.length ? await tabTo(page, `main a[href*="${E.STEP_ROUTES.compare}?ids="]`) : 0;
      if (!tabs) mark("compare", false, !listed ? "the index did not offer the assets for comparison" : picked < ids.length ? `Tab and Space picked ${picked} of ${ids.length} assets` : "Tab never reached the compare link");
      else {
        await page.keyboard.press("Enter");
        const at = await settle(() => here(page), (u) => E.sameRoute(u, compare.path), 5000);
        let shown = [];
        if (E.sameRoute(at, compare.path)) {
          await page.waitForLoadState("load");
          shown = await settle(() => page.evaluate(() => [...document.querySelectorAll("main [data-subject]")].map((x) => x.getAttribute("data-subject"))), (x) => ids.every((id) => x.includes(id)), 5000);
        }
        const n = ids.filter((id) => shown.includes(id)).length;
        mark("compare", n === ids.length, `Enter on the compare link gave ${at} showing ${n} of ${ids.length} assets`);
      }
    } catch (e) { giveUp(["compare"], e); }
    await ctx.close();
  }
}

// ── run ──────────────────────────────────────────────────────────────────
(async () => {
  if (!fs.existsSync(path.join(SITE, "index.html"))) {
    console.error(`No ${path.relative(ROOT, SITE)}/index.html: build the site first (npm run build).`);
    process.exit(2);
  }
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const report = { schema: "browser-matrix-report/2", site: path.relative(ROOT, SITE), not_found_handling: NFH,
    required_engines: RUN.required, engines: [], views: [], unknown: [], failures: [], known: [], not_tested: [],
    workflow: { steps: [], states: [] } };
  const kd = TABLE.known_deviations || {};
  const known = (kind, view) => (kd[kind]?.views || []).includes(view) ? kd[kind].issue : null;
  const knownFailure = (view, check, detail) => (TABLE.known_failures || []).find((k) =>
    k.views.includes(view) && check.includes(k.check) && String(detail || "").includes(k.detail))?.issue;
  const record = (engine, view, vp, check, ok, detail, kind) => {
    const row = { engine, view, viewport: vp, check, ok, detail };
    if (ok) return;
    const issue = (kind && known(kind, view)) || knownFailure(view, check, detail);
    if (issue) report.known.push({ ...row, issue }); else report.failures.push(row);
  };
  // What the workflow evidence is built from: a step is an action that ran
  // (and a check, so one that does not complete fails the run); a state is
  // listed with whether it was seen.
  const step = (engine, vp, name, view, completed, detail) => {
    report.workflow.steps.push({ engine, viewport: vp, step: name, view: view.path, completed: completed === true, detail });
    record(engine, view.path, `${vp} workflow`, `step ${name} completes by keyboard`, completed === true, detail);
  };
  const observe = (engine, vp, view, state, observed) =>
    report.workflow.states.push({ engine, viewport: vp, view: view.path, state, observed: observed === true });

  for (const engine of ENGINES) {
    const { browser, reason } = await launch(engine);
    if (!browser) { report.engines.push({ engine, status: "not tested", reason }); console.log(`\n── ${engine}: NOT TESTED (${reason})`); continue; }
    report.engines.push({ engine, status: "tested", version: browser.version() });
    console.log(`\n── ${engine} ${browser.version()}`);

    // Probe self-test: each probe must fail on negative.html and pass on
    // positive.html, or its passes on real views mean nothing.
    {
      const st = {};
      for (const which of ["negative", "positive"]) {
        const { ctx, page } = await newPage(browser, base, VIEWPORTS[0]);
        await page.goto(`${base}/__fixtures__/${which}.html`, { waitUntil: "load" });
        const kb = await keyboardWalk(page);
        const ch = await chartAlternatives(page);
        const text = await page.evaluate(() => document.querySelector("main").innerText);
        st[which] = {
          overflow: (await overflow(page)).overflows,
          overlap: (await overlaps(page)).length > 0,
          focusProblem: kb.problems.length > 0,
          chartMissingAlt: ch.some((c) => !c.ok && !c.hidden),
          badText: BAD_TEXT.test(text),
          noState: (await page.locator(STATE_SEL).count()) === 0,
          noEmptyState: !(await emptyState(page)),
        };
        await ctx.close();
      }
      for (const k of Object.keys(st.negative)) {
        const good = st.negative[k] === true && st.positive[k] === false;
        if (!good) report.failures.push({ engine, view: "(probe self-test)", viewport: "390", check: `probe ${k} distinguishes the fixtures`, ok: false, detail: `negative=${st.negative[k]} positive=${st.positive[k]}` });
      }
      report.self_test = { ...(report.self_test || {}), [engine]: st };
      console.log(`  ${report.failures.some((f) => f.view === "(probe self-test)" && f.engine === engine) ? "FAIL" : "PASS"}  probe self-test (each probe fails the negative page, passes the positive one)`);
    }

    for (const v of TABLE.views) {
      if (!v.present) { if (engine === ENGINES[0]) report.not_tested.push({ view: v.path, reason: `view not on this build (${v.owner})` }); continue; }
      const res = { engine, view: v.path, viewports: {} };
      for (const vp of VIEWPORTS) {
        const { ctx, page, errors } = await newPage(browser, base, vp, "signed-out", v);
        const r = {};
        try {
          const resp = await page.goto(base + v.path, { waitUntil: "load" });
          await page.waitForTimeout(300);
          r.status = resp.status();
          r.heading = await settle(() => heading(page), (h) => !!h && new RegExp(v.heading, "i").test(h));
          record(engine, v.path, vp.name, "loads with its heading", r.status === 200 && !!r.heading && new RegExp(v.heading, "i").test(r.heading), `${r.status} h1=${JSON.stringify(r.heading)}`);
          r.overflow = await overflow(page);
          record(engine, v.path, vp.name, "no horizontal scroll", !r.overflow.overflows, `${r.overflow.scrollWidth} > ${r.overflow.clientWidth}`);
          if (vp.name === "desktop") {
            await page.addStyleTag({ content: "html{font-size:200% !important}" });
            await page.waitForTimeout(100);
            r.textScale = await overflow(page);
            record(engine, v.path, "desktop text 200%", "no horizontal scroll", !r.textScale.overflows, `${r.textScale.scrollWidth} > ${r.textScale.clientWidth}`);
            await page.reload({ waitUntil: "load" });
          }
          r.keyboard = await keyboardWalk(page);
          record(engine, v.path, vp.name, "Tab reaches a control in <main>", r.keyboard.reachedMain, `${r.keyboard.count} stops, none in main`);
          for (const p of r.keyboard.problems) record(engine, v.path, vp.name, "focused control visible with indicator", false, p);
          r.charts = await chartAlternatives(page);
          for (const c of r.charts) record(engine, v.path, vp.name, "chart has a text alternative or table", c.ok || c.hidden, c.el);
          if (vp.name === "390") {
            // Deep link: reload and back/forward restore the view.
            await page.reload({ waitUntil: "load" });
            const afterReload = await settle(() => heading(page), (h) => h === r.heading);
            record(engine, v.path, vp.name, "reload restores the view", afterReload === r.heading, `${afterReload}`);
            await page.goto(base + (v.path.startsWith("/audits/") ? "/pricing/" : "/audits/"), { waitUntil: "load" });
            await page.goBack({ waitUntil: "load" });
            const afterBack = await settle(() => heading(page), (h) => h === r.heading);
            record(engine, v.path, vp.name, "back restores the view", afterBack === r.heading, `${afterBack}`);
            await page.goForward({ waitUntil: "load" }); await page.goBack({ waitUntil: "load" });
            // The view renders after its data loads, as the heading checks above
            // allow for; focus moves once it has rendered (#136).
            r.focusHeading = await settle(() => focusIsHeading(page), (x) => x === true, 5000);
            record(engine, v.path, vp.name, "focus lands on the heading after navigation", r.focusHeading, "focus not on h1", "focus_heading");
          }
          if (v.demo_label && vp.name === "390") {
            const t = await settle(() => page.evaluate(() => document.querySelector("main, [role=main]")?.innerText || ""), (x) => new RegExp(v.demo_label, "i").test(x));
            record(engine, v.path, vp.name, "fixture data is labelled as demo", new RegExp(v.demo_label, "i").test(t), `no /${v.demo_label}/i in main`);
          }
          if (v.empty_state) r.emptyShown = !!(await emptyState(page));
          record(engine, v.path, vp.name, "no uncaught page errors (signed out)", errors.length === 0, errors[0]);
        } catch (e) {
          record(engine, v.path, vp.name, "evaluation", false, e.message.split("\n")[0]);
        }
        res.viewports[vp.name] = r;
        await ctx.close();
      }
      for (const vp of LAYOUT_VIEWPORTS) {
        const { ctx, page } = await newPage(browser, base, vp, "signed-out", v);
        try {
          await page.goto(base + v.path, { waitUntil: "load" });
          const shown = await settle(() => heading(page), (h) => !!h && new RegExp(v.heading, "i").test(h));
          // Rows arrive after the heading: measure once nothing is loading.
          await settle(() => page.evaluate(() => !document.querySelector('main [aria-busy="true"], main [data-state="loading"]')), (x) => x);
          const o = await overflow(page), hit = await overlaps(page);
          res.viewports[vp.name] = { heading: shown, overflow: o, overlaps: hit };
          record(engine, v.path, vp.name, "loads with its heading", !!shown && new RegExp(v.heading, "i").test(shown), `h1=${JSON.stringify(shown)}`);
          record(engine, v.path, vp.name, "no horizontal scroll", !o.overflows, `${o.scrollWidth} > ${o.clientWidth}`);
          record(engine, v.path, vp.name, "no link, control or badge covers another", hit.length === 0, `${hit.length}: ${hit.slice(0, 3).join("; ")}`);
        } catch (e) {
          record(engine, v.path, vp.name, "evaluation", false, e.message.split("\n")[0]);
        }
        await ctx.close();
      }
      if (v.data) {
        res.data = {};
        for (const dvp of WF_VIEWPORTS) {
          const clean = {};
          res.data[dvp.name] = {};
          for (const mode of ["hang", "http-500", "malformed"]) {
            const where = `${dvp.name} api=${mode}`;
            const { ctx, page, errors } = await newPage(browser, base, dvp, mode, v);
            try {
              await page.goto(base + v.path, { waitUntil: "domcontentloaded" });
              await page.waitForTimeout(mode === "hang" ? 2500 : 1200);
              const text = await page.evaluate(() => document.querySelector("main, [role=main]")?.innerText || document.body.innerText);
              const bad = BAD_TEXT.exec(text);
              const state = await page.locator(STATE_SEL).count();
              const shown = [...new Set((await shownStates(page)).map((x) => x.state))];
              res.data[dvp.name][mode] = { badText: bad ? bad[0] : null, stateElements: state, states: shown, pageErrors: errors.length };
              const visible = shown.some((x) => (mode === "hang" ? x === "loading" : FAILED_STATES.includes(x)));
              clean[mode] = !bad && errors.length === 0 && visible;
              record(engine, v.path, where, "no NaN/undefined/[object Object] in the page", !bad, bad && bad[0]);
              record(engine, v.path, where, "no uncaught page errors", errors.length === 0, errors[0]);
              record(engine, v.path, where, "shows a loading, empty or failed state", state > 0, "no state element found");
              // The check above counts elements, hidden ones included. On a
              // workflow view the state is evidence for the gate, so there it
              // has to be the right one and visible.
              if (WF_VIEWS.has(v)) record(engine, v.path, where, mode === "hang" ? "the loading state is visible" : "a failed state is visible", visible, `visible states: ${shown.join(", ") || "none"}`);
            } catch (e) { record(engine, v.path, where, "evaluation", false, e.message.split("\n")[0]); }
            await ctx.close();
          }
          // Seen at this size: the loading state while the data never
          // answers, a failed state when it fails both ways.
          observe(engine, dvp.name, v, "loading", clean.hang === true);
          observe(engine, dvp.name, v, "degraded", clean["http-500"] === true && clean.malformed === true);
        }
      }
      // Empty: the view's own no-result answer (view.empty_state.path), at
      // both sizes. It counts only when it is absent from the normal load.
      if (v.empty_state) {
        res.empty = {};
        for (const evp of WF_VIEWPORTS) {
          const where = `${evp.name} empty`;
          const { ctx, page, errors } = await newPage(browser, base, evp, "signed-out", v);
          let seen = false;
          try {
            await page.goto(base + v.empty_state.path, { waitUntil: "load" });
            const text = await settle(() => emptyState(page), (t) => !!t, 4000);
            const main = await page.evaluate(() => document.querySelector("main, [role=main]")?.innerText || "");
            const bad = BAD_TEXT.exec(main);
            const said = !!text && (!v.empty_state.text || new RegExp(v.empty_state.text, "i").test(text));
            const normal = res.viewports[evp.name]?.emptyShown;
            res.empty[evp.name] = { text, shownOnNormalLoad: normal, badText: bad ? bad[0] : null, pageErrors: errors.length };
            record(engine, v.path, where, "shows the empty state", said, text ? text.slice(0, 80) : "no visible data-state=empty in main");
            record(engine, v.path, where, "the empty state is absent when there are results", normal === false, `normal load: ${normal}`);
            record(engine, v.path, where, "no NaN/undefined/[object Object] in the page", !bad, bad && bad[0]);
            record(engine, v.path, where, "no uncaught page errors", errors.length === 0, errors[0]);
            seen = said && normal === false && !bad && errors.length === 0;
          } catch (e) { record(engine, v.path, where, "evaluation", false, e.message.split("\n")[0]); }
          await ctx.close();
          observe(engine, evp.name, v, "empty", seen);
        }
      }
      // Published vs fixture: with the live flag on and the API unavailable,
      // the page must say so and must not show fixture rows as published.
      if (v.live_unavailable) {
        const lv = { ...v, init: { ...(v.init || {}), ...v.live_unavailable.init } };
        const { ctx, page, errors } = await newPage(browser, base, VIEWPORTS[1], "http-500", lv);
        try {
          await page.goto(base + v.path, { waitUntil: "load" });
          await page.waitForTimeout(1200);
          const text = await page.evaluate(() => document.querySelector("main, [role=main]")?.innerText || "");
          const leaked = (v.live_unavailable.must_not_contain || []).filter((w) => text.includes(w));
          res.live_unavailable = { leaked, stateElements: await page.locator(STATE_SEL).count(), pageErrors: errors.length };
          record(engine, v.path, "desktop live api=http-500", "no fixture value shown as published", leaked.length === 0, leaked.join(", "));
          record(engine, v.path, "desktop live api=http-500", "shows a failed state", res.live_unavailable.stateElements > 0, "no state element found");
          record(engine, v.path, "desktop live api=http-500", "no uncaught page errors", errors.length === 0, errors[0]);
          if (v.live_unavailable.must_contain) record(engine, v.path, "desktop live api=http-500", "says the data is unavailable",
            new RegExp(v.live_unavailable.must_contain, "i").test(text), `no /${v.live_unavailable.must_contain}/i`);
        } catch (e) { record(engine, v.path, "desktop live api=http-500", "evaluation", false, e.message.split("\n")[0]); }
        await ctx.close();
      }
      // Export content: the real download, both formats, at both sizes. Tab
      // reaches each control and Enter activates it.
      if (v.export) {
        res.export = {};
        for (const xvp of WF_VIEWPORTS) {
          const where = `${xvp.name} export`;
          const { ctx, page, errors } = await newPage(browser, base, xvp, "signed-out", v);
          const got = {}, parsed = {};
          res.export[xvp.name] = got;
          try {
            await page.goto(base + v.path, { waitUntil: "load" });
            await page.waitForTimeout(800);
            for (const fmt of ["json", "csv"]) {
              const btn = page.locator(`[data-export="${fmt}"]`).first();
              if (!(await btn.count())) { record(engine, v.path, where, `${fmt} export control present`, false, "not found"); continue; }
              const tabs = await tabTo(page, `[data-export="${fmt}"]`);
              record(engine, v.path, where, `Tab reaches the ${fmt} export control`, tabs > 0, "not reached");
              if (!tabs) continue;
              const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }), page.keyboard.press("Enter")]);
              const file = await dl.path();
              const body = fs.readFileSync(file, "utf8");
              const name = dl.suggestedFilename();
              const e = { name, bytes: body.length };
              record(engine, v.path, where, `${fmt} file name names the snapshot`, name.includes(v.export.snapshot_id), name);
              record(engine, v.path, where, `${fmt} has no NaN/undefined/[object Object]`, !BAD_TEXT.test(body), (BAD_TEXT.exec(body) || [])[0]);
              if (fmt === "json") {
                let x = null; try { x = JSON.parse(body); } catch {}
                e.rows = x ? undefined : null;
                record(engine, v.path, where, "json parses", !!x, "unparseable");
                if (x) {
                  record(engine, v.path, where, "json carries the snapshot id and model version", x.snapshot?.snapshot_id === v.export.snapshot_id && !!x.snapshot?.model_version, `${x.snapshot?.snapshot_id} / ${x.snapshot?.model_version}`);
                  if (v.export.demo !== undefined) record(engine, v.path, where, "json says whether it is demo data", x.demo === v.export.demo && (!x.demo || !!x.notice), `demo=${x.demo}`);
                  if (v.export.superseded) record(engine, v.path, where, "an older snapshot is exported marked superseded", !!x.snapshot?.superseded_by, `superseded_by=${JSON.stringify(x.snapshot?.superseded_by)}`);
                  e.snapshot_id = x.snapshot?.snapshot_id;
                }
                parsed.json = !!x && x.snapshot?.snapshot_id === v.export.snapshot_id;
              } else {
                const lines = body.trim().split(/\r?\n/);
                const head = lines[0].split(",").map((c) => c.replace(/^"|"$/g, ""));
                const si = head.indexOf("snapshot_id");
                record(engine, v.path, where, "csv has a snapshot_id column", si >= 0, lines[0].slice(0, 80));
                const off = si >= 0 ? lines.slice(1).filter((l) => !l.includes(`"${v.export.snapshot_id}"`)).length : -1;
                record(engine, v.path, where, "every csv row names the snapshot", off === 0, `${off} row(s) without it`);
                e.rows = lines.length - 1;
                parsed.csv = si >= 0 && off === 0 && e.rows > 0;
              }
              got[fmt] = e;
            }
            const ann = await settle(() => page.evaluate(() => [...document.querySelectorAll("[aria-live], [role=status]")].map((n) => n.textContent.trim()).filter(Boolean).join(" | ")), (x) => /export/i.test(x), 2000);
            record(engine, v.path, where, "the export is announced", /export/i.test(ann), ann.slice(0, 80) || "nothing announced");
            record(engine, v.path, where, "no uncaught page errors", errors.length === 0, errors[0]);
          } catch (e) { record(engine, v.path, where, "evaluation", false, e.message.split("\n")[0]); }
          await ctx.close();
          // The workflow's export step: a download event and parsed content, per format.
          if (BIND.steps.export === v) {
            step(engine, xvp.name, "export", v, parsed.json === true && parsed.csv === true,
              ["json", "csv"].map((f) => `${f}: ${parsed[f] === true ? `downloaded ${got[f].name}, ${f === "json" ? `parsed, snapshot ${got[f].snapshot_id}` : `parsed, ${got[f].rows} row(s) naming the snapshot`}` : got[f] ? "downloaded, content not accepted" : "no download"}`).join("; "));
          }
        }
      }
      report.views.push(res);
      const f = report.failures.filter((x) => x.engine === engine && x.view === v.path).length;
      console.log(`  ${f ? "FAIL" : "PASS"}  ${v.path}${f ? `  (${f} failure${f > 1 ? "s" : ""})` : ""}`);
    }

    // The other three steps, once every step's view is on the build.
    if (E.WORKFLOW_STEPS.every((n) => BIND.steps[n].present)) {
      for (const wvp of WF_VIEWPORTS) {
        await workflowRun(browser, base, wvp, BIND.steps, (name, view, completed, detail) => step(engine, wvp.name, name, view, completed, detail));
        const rows = report.workflow.steps.filter((x) => x.engine === engine && x.viewport === wvp.name);
        const reached = (n) => rows.some((x) => x.step === n && x.completed);
        console.log(`  ${E.WORKFLOW_STEPS.every(reached) ? "PASS" : "FAIL"}  workflow by keyboard @${wvp.name}: ${E.WORKFLOW_STEPS.map((n) => `${n} ${reached(n) ? "done" : "NOT DONE"}`).join(", ")}`);
      }
    }

    for (const u of TABLE.unknown) {
      const { ctx, page } = await newPage(browser, base, VIEWPORTS[1]);
      const resp = await page.goto(base + u.path, { waitUntil: "load" });
      const st = resp.status();
      // An unknown identifier on a real route is answered by the page itself
      // (#139): the static page loads (200 until the #86 cutover), then the
      // page must say plainly that the record does not exist.
      let h = await heading(page);
      if (u.expect_heading) {
        const re = new RegExp(u.expect_heading, "i");
        for (let i = 0; i < 25 && !re.test(h || ""); i++) { await page.waitForTimeout(200); h = await heading(page); }
        const said = re.test(h || "");
        const row = { engine, view: u.path, viewport: VIEWPORTS[1].name, check: `unknown identifier says "${u.expect_heading}"`, ok: said, detail: `h1 ${JSON.stringify(h)}` };
        if (!said) { if (u.known_deviation) report.known.push({ ...row, issue: u.known_deviation }); else report.failures.push(row); }
        console.log(`  ${said ? "PASS" : u.known_deviation ? "KNOWN" : "FAIL"}  ${u.path}: ${said ? "says" : "does not say"} ${JSON.stringify(u.expect_heading)} (status ${st}, h1 ${JSON.stringify(h)})${!said && u.known_deviation ? ` → ${u.known_deviation}` : ""}`);
      }
      report.unknown.push({ engine, path: u.path, status: st, heading: h });
      if (st !== u.expect_status) {
        const row = { engine, view: u.path, viewport: "desktop", check: `unknown path answers ${u.expect_status}`, ok: false, detail: `${st} with h1 ${JSON.stringify(h)} (not_found_handling=${NFH})` };
        if (u.known_deviation) report.known.push({ ...row, issue: u.known_deviation }); else report.failures.push(row);
      }
      await ctx.close();
    }
    await browser.close();
  }
  server.close();

  // A run that tested nothing is a failure, not an empty pass (#564).
  report.failures.push(...E.runProblems(report, { required: RUN.required }));
  // Every engine asked for and not tested is in the skip register (#140).
  const SKIPS = JSON.parse(fs.readFileSync(path.resolve(opt("--skips") || path.join(__dirname, "engine-skips.json")), "utf8"));
  report.failures.push(...E.skipProblems(report, SKIPS));
  report.skips = (report.engines || []).filter((e) => e.status !== "tested").map((e) => ({ engine: e.engine, reason: e.reason, issue: ((SKIPS.skips || []).find((x) => x.engine === e.engine) || {}).issue || null }));
  report.support_statement = E.supportStatement(report, { date: new Date().toISOString().slice(0, 10) });
  // Evidence for the #246 "workflows" gate (PR #314), from recorded actions only.
  report.workflows_evidence = E.buildWorkflowsEvidence(report, TABLE);

  console.log(`\nengines: ${report.engines.map((e) => `${e.engine} ${e.status}${e.version ? " " + e.version : ""}${e.reason ? " (" + e.reason + ")" : ""}`).join("; ")}`);
  console.log(`not tested: ${report.not_tested.map((n) => n.view).join(", ") || "none"}`);
  console.log(`support statement: ${report.support_statement}`);
  if (report.known.length) {
    console.log(`known deviations (${report.known.length}, each linked):`);
    const g = {}; for (const k of report.known) (g[`${k.check} → ${k.issue}`] ??= []).push(`${k.engine}:${k.view}`);
    for (const [k, vs] of Object.entries(g)) console.log(`  – ${k}: ${vs.length} case(s)`);
  }
  for (const run of report.workflows_evidence.runs) {
    console.log(`workflow evidence @${run.viewport} (engine ${run.engine}): ${run.steps.map((x) => `${x.name} ${x.reached ? "reached" : "not reached"}`).join(", ")}; states ${run.states_covered.join(", ") || "none"}`);
  }
  console.log(`failures (${report.failures.length}):`);
  for (const f of report.failures) console.log(`  ✗ [${f.engine}] ${f.view} @${f.viewport}: ${f.check}${f.detail ? ` (${f.detail})` : ""}`);
  const out = opt("--json");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  process.exitCode = E.exitCodeFor(report);
})().catch((e) => { console.error(e); process.exit(2); });
