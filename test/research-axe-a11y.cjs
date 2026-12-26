#!/usr/bin/env node
// Automated accessibility checks for the public research pages (#217
// acceptance: "automated accessibility checks ... report no new violations").
//
// axe-core (rule-based, no AI) runs in a real Chromium on each signed-out
// research route at 1280px and 390px, with the WCAG 2.0/2.1/2.2 A and AA rule
// tags. Today's violations are recorded in test/fixtures/a11y/axe-baseline.json
// (route, width, rule, node count and example selectors). The suite fails when:
//   - a rule flags more nodes on a route than the baseline records (new violation);
//   - fewer nodes are flagged than recorded (fixed: lower the count, so the
//     baseline only shrinks and a fixed violation cannot quietly come back).
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
//   bundle exec jekyll build && node test/research-axe-a11y.cjs
//   node test/research-axe-a11y.cjs --write-baseline   # after a reviewed change only
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const AXE = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const AXE_VERSION = require("axe-core/package.json").version;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const BASELINE = path.join(__dirname, "fixtures/a11y/axe-baseline.json");
const WRITE = process.argv.includes("--write-baseline");
const VPS = [{ name: "1280", width: 1280, height: 900 }, { name: "390", width: 390, height: 844 }];

// Fixture ids come from the served demo fixtures, as in the other research suites.
const FIX = path.join(H.SITE, "assets/fixtures/research");
const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
const id = (sym) => rows.find((r) => r.symbol === sym && !/Bridged/.test(r.name)).asset_id;

/** The signed-out research journey (#216): index, detail, compare, rating, changelog, methodology. */
const ROUTES = [
  ["index", "/research/"],
  ["asset-rated", `/research/asset/?id=${id("AUR")}`],
  ["asset-withheld", `/research/asset/?id=${id("FLX")}`],
  ["compare", `/research/compare/?ids=${encodeURIComponent([id("AUR"), id("HLC")].join(","))}`],
  ["rating-withheld", `/research/rating/?id=${id("FLX")}`],
  ["changelog", "/research/changelog/"],
  ["methodology-hub", "/methodology/models/"],
  ["methodology-history", "/methodology/history/"],
  ["methodology-validation", "/methodology/validation/"],
  ["methodology-card", "/methodology/models/protocol-token/"],
];

async function audit(browser, base, vp, url) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await page.goto(base + url, { waitUntil: "networkidle" });
  // The research pages render from fixtures after load: wait until nothing is busy.
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"], [data-state="loading"]'), null, { timeout: 10000 }).catch(() => {});
  await page.addScriptTag({ content: AXE });
  const res = await page.evaluate(async (tags) => {
    const r = await window.axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, targets: v.nodes.map((n) => n.target.join(" ")).sort() }));
  }, TAGS);
  await ctx.close();
  return { violations: res, errors };
}

(async () => {
  H.requireBuilt("research/index.html");
  const baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, "utf8")) : null;
  if (!WRITE) ok("baseline file exists", !!baseline, BASELINE);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const found = {};
  try {
    for (const vp of VPS) {
      console.log(`\n${vp.name}px`);
      for (const [name, url] of ROUTES) {
        const key = `${name}@${vp.name}`;
        const { violations, errors } = await audit(browser, base, vp, url);
        found[key] = Object.fromEntries(violations.map((v) => [v.id, { impact: v.impact, help: v.help, nodes: v.targets.length, examples: [...new Set(v.targets)].slice(0, 5) }]));
        if (WRITE) { console.log(`  ${key}: ${violations.length} rule(s), ${violations.reduce((n, v) => n + v.targets.length, 0)} node(s)`); continue; }
        ok(`${key}: page renders without script errors`, errors.length === 0, errors);
        // Compared per rule by node count: several nodes share a selector (one
        // citation per row), so a selector list cannot tell rows apart.
        const known = (baseline && baseline.routes[key]) || {};
        const added = violations.filter((v) => v.targets.length > (known[v.id] ? known[v.id].nodes : 0))
          .map((v) => `${v.id} (${v.impact}): ${v.targets.length} node(s), baseline ${known[v.id] ? known[v.id].nodes : 0}; e.g. ${v.targets[0]}`);
        ok(`${key}: no new axe violations (WCAG A/AA)`, added.length === 0, added);
        const gone = Object.entries(known).filter(([rule, k]) => (found[key][rule] ? found[key][rule].nodes : 0) < k.nodes)
          .map(([rule, k]) => `${rule}: baseline ${k.nodes}, now ${found[key][rule] ? found[key][rule].nodes : 0}`);
        ok(`${key}: no baseline count is above today's (lower it when fixed)`, gone.length === 0, gone);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (WRITE) {
    fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
    const doc = {
      $comment: "Known axe-core violations on the public research pages (test/research-axe-a11y.cjs). More nodes than recorded fail the suite; when a violation is fixed, lower its count here (the suite fails until you do). Regenerate only with --write-baseline after review.",
      axe_version: AXE_VERSION, tags: TAGS, routes: found,
    };
    fs.writeFileSync(BASELINE, JSON.stringify(doc, null, 2) + "\n");
    console.log(`\nwrote ${path.relative(process.cwd(), BASELINE)}`);
    return;
  }
  ok("baseline was recorded with the installed axe-core version", baseline && baseline.axe_version === AXE_VERSION, { baseline: baseline && baseline.axe_version, installed: AXE_VERSION });
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
