#!/usr/bin/env node
// #713 prototype pages (prototype/713/, built from the design boards) in a real
// Chromium: the emulated part of the #742 audit and the "tested outcomes" of the
// shared #716–#742 acceptance item. This is emulation, not a device or
// assistive-technology test, and the evidence it writes says so; physical iOS
// Safari / Android Chrome runs and screen-reader passes stay with the owner.
//
// For every page, at 320×568, 360×740, 390×844, 430×932, 768×1024, 1440×900 and
// 1440 at 200% zoom (720×450 CSS px):
//   FAIL  the document scrolls sideways (a phone frame must reflow; a desktop
//         frame scrolls inside its own stage)
//   FAIL  a script error
//   FAIL  the research-prototype banner is missing or not visible
//   FAIL  a button, link or form control has no accessible name
//   FAIL  Tab reaches no control in <main>, or a focused control shows no
//         visible indicator, or sits under the sticky banner
// At 390 only, also with prefers-reduced-motion: reduce:
//   FAIL  an animation or transition still runs
// Every declared scenario state (?scenario=…, the values the board code
// compares against) loads without a script error or sideways scroll at 390 and
// 1440.
// Report only (recorded per page as findings, never failing): controls smaller
// than 44×44 CSS px, and text under 16px on phone frames.
//
//   node test/prototype-713-a11y.cjs            run; exit 1 on any FAIL
//   P713_PASSES="pass5" node test/prototype-713-a11y.cjs   run some passes only
//   node test/prototype-713-a11y.cjs --write    also write the evidence files
//                                               docs/design/issue-713/qa/emulation.{json,md}
//
// Not part of `npm test` (needs a browser). Serves prototype/713 itself: no
// site build is needed, and nothing leaves 127.0.0.1.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const PROTO = path.join(ROOT, "prototype/713");
const QA = path.join(ROOT, "docs/design/issue-713/qa");
const WRITE = process.argv.includes("--write");
if (WRITE && process.env.P713_PASSES) throw new Error("--write records every pass: unset P713_PASSES");

const PROFILES = [
  { name: "320", width: 320, height: 568 },
  { name: "360", width: 360, height: 740 },
  { name: "390", width: 390, height: 844 },
  { name: "430", width: 430, height: 932 },
  { name: "768", width: 768, height: 1024 },
  { name: "1440", width: 1440, height: 900 },
  { name: "1440 at 200%", width: 720, height: 450 },
];

const pages = [];
for (const pass of (process.env.P713_PASSES || "pass1 pass2 pass3 pass4 pass5").split(" "))
  for (const f of fs.readdirSync(path.join(PROTO, pass)).sort()) if (f.endsWith(".html")) pages.push(`${pass}/${f}`);

// The scenario values a board's code compares its scenario prop against.
function scenarios(rel) {
  const src = fs.readFileSync(path.join(PROTO, rel), "utf8");
  const def = (/"scenario":"([\w-]+)"/.exec(src) || [])[1];
  if (!def) return [];
  const vals = new Set();
  for (const m of src.matchAll(/\b(?:scenario|sc)\s*===?\s*["']([\w-]+)["']/g)) vals.add(m[1]);
  for (const m of src.matchAll(/["']([\w-]+)["']\s*===?\s*(?:this\.)?(?:state\.|props\.)?(?:scenario|sc)\b/g)) vals.add(m[1]);
  vals.delete(def);
  return [...vals].sort();
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript" };
function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/prototype\/713\//, "");
      const file = path.join(PROTO, p);
      if (!file.startsWith(PROTO) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(fs.readFileSync(file));
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

const probe = () => {
  const d = document.documentElement;
  const bar = document.querySelector(".p713-bar");
  const br = bar && bar.getBoundingClientRect();
  const name = (el) => (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") && [...el.getAttribute("aria-labelledby").split(/\s+/)].map((i) => document.getElementById(i)?.textContent || "").join(" ") ||
    (el.labels && [...el.labels].map((l) => l.textContent).join(" ")) || el.getAttribute("title") || el.getAttribute("placeholder") || el.textContent || el.value || el.getAttribute("alt") || "").trim();
  const controls = [...document.querySelectorAll("main a[href], main button, main input:not([type=hidden]), main select, main textarea, main [role=button], main [role=tab]")]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; });
  const unnamed = controls.filter((el) => !name(el) && !(el.querySelector("img[alt]:not([alt=''])"))).map((el) => el.outerHTML.slice(0, 80));
  const small = controls.filter((el) => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44; })
    .filter((el) => !(el.tagName === "INPUT" && /^(checkbox|radio)$/.test(el.type) && el.labels && [...el.labels].some((l) => { const r = l.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })));
  let smallText = 0;
  const walker = document.createTreeWalker(document.querySelector("main") || document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) {
    if (!n.textContent.trim() || !n.parentElement) continue;
    const cs = getComputedStyle(n.parentElement);
    if (cs.display !== "none" && parseFloat(cs.fontSize) < 16) smallText++;
  }
  return {
    scrollWidth: d.scrollWidth, clientWidth: d.clientWidth,
    banner: !!bar && br.height > 0 && /Research prototype/.test(bar.textContent) && /Simulated data/.test(bar.textContent),
    controls: controls.length, unnamed,
    small: small.length, smallExamples: small.slice(0, 3).map((el) => `${el.tagName.toLowerCase()} ${Math.round(el.getBoundingClientRect().width)}×${Math.round(el.getBoundingClientRect().height)} ${name(el).slice(0, 30)}`),
    smallText, phone: !!document.querySelector(".p713-phone"),
  };
};

async function keyboard(page, max = 50) {
  await page.evaluate(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.scrollTo(0, 0); });
  const order = [], problems = [];
  let inMain = false;
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const f = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      if (el.hasAttribute("data-p713-stop")) return { wrapped: true };
      el.setAttribute("data-p713-stop", "1");
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      const bar = document.querySelector(".p713-bar"), b = bar ? bar.getBoundingClientRect() : { bottom: 0 };
      const indicator = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow && cs.boxShadow !== "none");
      const label = (el.getAttribute("aria-label") || el.textContent || el.value || el.tagName).trim().replace(/\s+/g, " ").slice(0, 40);
      return { id: `${el.tagName.toLowerCase()} "${label}"`, main: !!el.closest("main"), indicator,
        // Hidden behind the sticky banner: what is visible below it is too thin to see.
        underBanner: !el.closest(".p713-bar") && r.top < b.bottom - 2 && r.bottom > 0 && Math.min(r.bottom, innerHeight) - Math.max(r.top, b.bottom) < Math.min(16, r.height / 2), offscreen: r.bottom <= 0 || r.right <= 0 || r.width === 0 };
    });
    if (!f) continue;
    if (f.wrapped) break;
    order.push(f.id);
    if (f.main) inMain = true;
    if (!f.indicator) problems.push(`no focus indicator: ${f.id}`);
    if (f.underBanner) problems.push(`focus under the banner: ${f.id}`);
    if (f.offscreen) problems.push(`focus off screen: ${f.id}`);
  }
  await page.evaluate(() => document.querySelectorAll("[data-p713-stop]").forEach((e) => e.removeAttribute("data-p713-stop")));
  return { order, inMain, problems };
}

(async () => {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}/prototype/713/`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const T = H.counter();
  const results = {};
  try {
    for (const prof of PROFILES) {
      console.log(`\n${prof.name}`);
      const ctx = await browser.newContext({ viewport: { width: prof.width, height: prof.height } });
      await ctx.route("**/*", (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()));
      const page = await ctx.newPage();
      let errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      for (const rel of pages) {
        errors = [];
        await page.goto(base + rel, { waitUntil: "load" });
        await page.waitForTimeout(30);
        const p = await page.evaluate(probe);
        const r = ((results[rel] ||= { profiles: {}, scenarios: {} }).profiles[prof.name] = {
          overflow: Math.max(0, p.scrollWidth - p.clientWidth), errors: [...errors], banner: p.banner, controls: p.controls,
          unnamed: p.unnamed, phone_frame: p.phone, small_targets: p.small, small_target_examples: p.smallExamples, text_under_16px: p.smallText });
        T.check(`${prof.name} ${rel}: no sideways document scroll`, r.overflow <= 1, `${p.scrollWidth} > ${p.clientWidth}`);
        T.check(`${prof.name} ${rel}: no script error`, !errors.length, errors[0]);
        T.check(`${prof.name} ${rel}: research-prototype banner shown`, p.banner);
        T.check(`${prof.name} ${rel}: every control has an accessible name`, !p.unnamed.length, p.unnamed[0]);
        if (prof.name === "390" || prof.name === "1440") {
          const k = await keyboard(page);
          r.keyboard_order = k.order; r.keyboard_problems = k.problems;
          T.check(`${prof.name} ${rel}: Tab reaches a control in <main>`, k.inMain || !p.controls, `${k.order.length} stops`);
          T.check(`${prof.name} ${rel}: every focus stop visible with an indicator`, !k.problems.length, k.problems[0]);
          for (const sc of scenarios(rel)) {
            errors = [];
            await page.goto(base + rel + "?scenario=" + encodeURIComponent(sc), { waitUntil: "load" });
            await page.waitForTimeout(30);
            const s = await page.evaluate(probe);
            const out = { overflow: Math.max(0, s.scrollWidth - s.clientWidth), errors: [...errors], unnamed: s.unnamed.length };
            (results[rel].scenarios[sc] ||= {})[prof.name] = out;
            T.check(`${prof.name} ${rel}?scenario=${sc}: loads, no script error, no sideways scroll, controls named`, !out.errors.length && out.overflow <= 1 && !out.unnamed, JSON.stringify(out));
          }
        }
      }
      await ctx.close();
    }
    // Reduced motion, at 390.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    await ctx.route("**/*", (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()));
    const page = await ctx.newPage();
    console.log("\n390, prefers-reduced-motion: reduce");
    for (const rel of pages) {
      await page.goto(base + rel, { waitUntil: "load" });
      const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && (a.effect?.getTiming().duration || 0) > 0).length);
      results[rel].reduced_motion_running_animations = running;
      T.check(`reduced motion ${rel}: no animation runs`, running === 0, `${running} running`);
    }
    await ctx.close();
  } finally {
    await browser.close();
    srv.close();
  }

  if (WRITE) writeEvidence(results, T);
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

function writeEvidence(results, T) {
  const cov = JSON.parse(fs.readFileSync(path.join(ROOT, "docs/design/issue-713/coverage.json"), "utf8"));
  const pw = require("playwright/package.json").version;
  const evidence = {
    $comment: "Written by node test/prototype-713-a11y.cjs --write. Emulated Chromium only: not a physical-device, assistive-technology or participant test. Report-only fields (small_targets, text_under_16px) are findings, not failures.",
    kind: "emulation", engine: "chromium", playwright: pw, profiles: PROFILES.map((p) => p.name),
    checks: { passed: T.passed, failed: T.failed }, pages: results,
  };
  fs.mkdirSync(QA, { recursive: true });
  fs.writeFileSync(path.join(QA, "emulation.json"), JSON.stringify(evidence, null, 1) + "\n");

  const rows = [];
  for (const [issue, v] of Object.entries(cov.issues)) {
    const boards = v.boards.map((b) => b + ".html").filter((b) => results[b]);
    const sum = (f) => boards.reduce((n, b) => n + f(results[b]), 0);
    const fails = sum((r) => Object.values(r.profiles).filter((x) => x.overflow > 1 || x.errors.length || !x.banner || x.unnamed.length || (x.keyboard_problems || []).length).length);
    const sc = sum((r) => Object.keys(r.scenarios).length);
    const small = sum((r) => r.profiles["390"].small_targets);
    const text = sum((r) => (r.profiles["390"].phone_frame ? r.profiles["390"].text_under_16px : 0));
    rows.push(`| #${issue} | ${v.prompt} | ${boards.map((b) => "`" + b.replace(/\.html$/, "") + "`").join(", ")} | ${fails ? `**${fails} failing**` : "all pass"} | ${sc} | ${small} | ${text} | ${v.no_phone.length} | ${v.no_desktop.length} | ${v.tested} of ${v.entries} |`);
  }
  const md = `# #713 prototype · emulated browser audit

Written by \`node test/prototype-713-a11y.cjs --write\` (Chromium through Playwright ${pw}). Raw results: [\`emulation.json\`](emulation.json).

**This is emulation.** It is evidence about the prototype pages in one desktop engine at emulated sizes. It is not a
physical iOS Safari or Android Chrome run, not a VoiceOver or TalkBack pass, and not a test with people. Every
coverage entry stays "Untested" in [\`coverage.json\`](../coverage.json) until the owner records those (#742, U093–U095).

## What ran

- Every page at ${PROFILES.map((p) => p.name).join(", ")}: no sideways document scroll, no script error, banner shown,
  every control named.
- At 390 and 1440: a Tab walk (order recorded per page), each stop visible with an indicator and not under the banner;
  every declared scenario state (\`?scenario=…\`) loads without an error or sideways scroll.
- At 390 with \`prefers-reduced-motion: reduce\`: no animation runs.
- Report only: controls under 44×44 CSS px (counted at 390) and text nodes under 16px on phone frames (frames 430 px
  wide or less), counted at 390. The prompt asks for 16px body and input text; captions and labels may be smaller, so
  these counts are leads for the designer, not failures.

Result: **${T.passed} of ${T.passed + T.failed} checks pass.**

## Per design issue

Boards come from each issue's coverage entries. "Scenario states" counts the extra states opened (each at 390 and 1440).
"No phone / no desktop" and "tested" come from the designers' Coverage3 table.

| Issue | Prompt | Boards | Emulated checks | Scenario states | Targets < 44 px (390) | Phone text < 16 px | No phone frame | No desktop frame | Tested with people or devices |
|---|---|---|---|---|---|---|---|---|---|
${rows.join("\n")}

## Not run here (owner or participant)

- Physical iOS Safari and Android Chrome, safe areas on a notched device, VoiceOver and TalkBack reading order (#742).
- The counterbalanced 6 borrower / 6 advisor / 4 engineer study (#742), first-click and five-second tests (#717),
  the one-handed quiet-hours rehearsal (#721).
- Flaky connectivity on a real network; the boards' offline scenarios are simulated states.
`;
  fs.writeFileSync(path.join(QA, "emulation.md"), md);
  console.log("wrote docs/design/issue-713/qa/emulation.{json,md}");
}
