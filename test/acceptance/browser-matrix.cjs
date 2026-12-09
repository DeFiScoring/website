#!/usr/bin/env node
// Standalone browser acceptance matrix for the public slice (#139; engine
// record for #140). Not part of `npm test` or any workflow: wiring it into
// the browser job belongs to the #139/#267 owners (session 06) and session 03.
//
//   bundle exec jekyll build            # _site/ (or SITE_DIR=dist after #86)
//   node test/acceptance/browser-matrix.cjs [--json report.json] [--engines chromium,firefox,webkit]
//
// For every present view in test/acceptance/views.json, per engine:
//   • reflow: no horizontal scroll at 390×844, at 640×400 (1280×800 at 200%
//     zoom, as #139 emulates it) and with 200% root text scale at 1280×800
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
// An engine whose browser is not installed is reported "not tested" with the
// reason, never as a pass (#140). Views with present:false are reported "not
// tested: view not on this build". Exit 1 on any failure not listed as a
// known deviation in views.json.
//
// Every /api/* call is answered locally and every other origin is aborted,
// so nothing leaves the machine; no real OAuth, email or wallet is used.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const pw = require("playwright");

const ROOT = path.resolve(__dirname, "..", "..");
const SITE = path.resolve(ROOT, process.env.SITE_DIR || "_site");
const TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, "views.json"), "utf8"));
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const ENGINES = (opt("--engines") || "chromium,firefox,webkit").split(",");

const VIEWPORTS = [
  { name: "390", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
  { name: "200%", width: 640, height: 400 },
];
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

async function newPage(browser, base, vp, mode = "signed-out") {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 })); } catch (_) {} });
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname.startsWith("/api/")) return API[mode](route);
    return route.continue();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

// ── in-page probes ───────────────────────────────────────────────────────
const overflow = (page) => page.evaluate(() => {
  const d = document.documentElement;
  return { scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, overflows: d.scrollWidth > d.clientWidth + 1 };
});
const heading = (page) => page.evaluate(() => {
  const h = document.querySelector("main h1, h1");
  return h ? h.textContent.trim().replace(/\s+/g, " ") : null;
});
const focusIsHeading = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return !!a && (/^H[1-2]$/.test(a.tagName) || (a.querySelector && a === document.querySelector("h1")));
});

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

// ── run ──────────────────────────────────────────────────────────────────
(async () => {
  if (!fs.existsSync(path.join(SITE, "index.html"))) {
    console.error(`No ${path.relative(ROOT, SITE)}/index.html: build the site first (bundle exec jekyll build).`);
    process.exit(2);
  }
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const report = { schema: "browser-matrix-report/1", site: path.relative(ROOT, SITE), not_found_handling: NFH,
    engines: [], views: [], unknown: [], failures: [], known: [], not_tested: [] };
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
          focusProblem: kb.problems.length > 0,
          chartMissingAlt: ch.some((c) => !c.ok && !c.hidden),
          badText: BAD_TEXT.test(text),
          noState: (await page.locator(STATE_SEL).count()) === 0,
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
        const { ctx, page, errors } = await newPage(browser, base, vp);
        const r = {};
        try {
          const resp = await page.goto(base + v.path, { waitUntil: "load" });
          await page.waitForTimeout(300);
          r.status = resp.status();
          r.heading = await heading(page);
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
            const afterReload = await heading(page);
            record(engine, v.path, vp.name, "reload restores the view", afterReload === r.heading, `${afterReload}`);
            await page.goto(base + (v.path === "/audits/" ? "/pricing/" : "/audits/"), { waitUntil: "load" });
            await page.goBack({ waitUntil: "load" });
            const afterBack = await heading(page);
            record(engine, v.path, vp.name, "back restores the view", afterBack === r.heading, `${afterBack}`);
            await page.goForward({ waitUntil: "load" }); await page.goBack({ waitUntil: "load" });
            r.focusHeading = await focusIsHeading(page);
            record(engine, v.path, vp.name, "focus lands on the heading after navigation", r.focusHeading, "focus not on h1", "focus_heading");
          }
          record(engine, v.path, vp.name, "no uncaught page errors (signed out)", errors.length === 0, errors[0]);
        } catch (e) {
          record(engine, v.path, vp.name, "evaluation", false, e.message.split("\n")[0]);
        }
        res.viewports[vp.name] = r;
        await ctx.close();
      }
      if (v.data) {
        res.data = {};
        for (const mode of ["hang", "http-500", "malformed"]) {
          const { ctx, page, errors } = await newPage(browser, base, VIEWPORTS[0], mode);
          try {
            await page.goto(base + v.path, { waitUntil: "domcontentloaded" });
            await page.waitForTimeout(mode === "hang" ? 2500 : 1200);
            const text = await page.evaluate(() => document.querySelector("main, [role=main]")?.innerText || document.body.innerText);
            const bad = BAD_TEXT.exec(text);
            const state = await page.locator(STATE_SEL).count();
            res.data[mode] = { badText: bad ? bad[0] : null, stateElements: state, pageErrors: errors.length };
            record(engine, v.path, `390 api=${mode}`, "no NaN/undefined/[object Object] in the page", !bad, bad && bad[0]);
            record(engine, v.path, `390 api=${mode}`, "no uncaught page errors", errors.length === 0, errors[0]);
            record(engine, v.path, `390 api=${mode}`, "shows a loading, empty or failed state", state > 0, "no state element found");
          } catch (e) { record(engine, v.path, `390 api=${mode}`, "evaluation", false, e.message.split("\n")[0]); }
          await ctx.close();
        }
      }
      report.views.push(res);
      const f = report.failures.filter((x) => x.engine === engine && x.view === v.path).length;
      console.log(`  ${f ? "FAIL" : "PASS"}  ${v.path}${f ? `  (${f} failure${f > 1 ? "s" : ""})` : ""}`);
    }

    for (const u of TABLE.unknown) {
      const { ctx, page } = await newPage(browser, base, VIEWPORTS[1]);
      const resp = await page.goto(base + u.path, { waitUntil: "load" });
      const st = resp.status(), h = await heading(page);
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

  // Evidence for the #246 "workflows" gate (PR #314): the analyst workflow
  // runs on research views; until those are on the build, no step is reached.
  const research = TABLE.views.filter((v) => v.path.startsWith("/research/"));
  report.workflows_evidence = { runs: ["desktop", "390"].map((vp) => ({
    viewport: vp, input: "keyboard", engine: report.engines.filter((e) => e.status === "tested").map((e) => e.engine).join("+") || "none",
    steps: ["discover", "inspect", "compare", "export"].map((name, i) => {
      const v = research[Math.min(i, research.length - 1)];
      return v && v.present ? { name, reached: !report.failures.some((f) => f.view === v.path) } : { name, reached: false, note: "research view not on this build" };
    }),
    states_covered: report.views.some((x) => x.data) ? ["loading", "degraded"] : [],
  })) };

  console.log(`\nengines: ${report.engines.map((e) => `${e.engine} ${e.status}${e.version ? " " + e.version : ""}${e.reason ? " (" + e.reason + ")" : ""}`).join("; ")}`);
  console.log(`not tested: ${report.not_tested.map((n) => n.view).join(", ") || "none"}`);
  if (report.known.length) {
    console.log(`known deviations (${report.known.length}, each linked):`);
    const g = {}; for (const k of report.known) (g[`${k.check} → ${k.issue}`] ??= []).push(`${k.engine}:${k.view}`);
    for (const [k, vs] of Object.entries(g)) console.log(`  – ${k}: ${vs.length} case(s)`);
  }
  console.log(`failures (${report.failures.length}):`);
  for (const f of report.failures) console.log(`  ✗ [${f.engine}] ${f.view} @${f.viewport}: ${f.check}${f.detail ? ` (${f.detail})` : ""}`);
  const out = opt("--json");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  process.exitCode = report.failures.length ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(2); });
