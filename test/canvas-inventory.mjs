// Chart canvases have a text and table equivalent (#137).
//
// Every <canvas> in a template or a first-party script is in exactly one of
// three lists below. A new canvas that is in none of them fails this suite, so
// a chart can no longer be added as a picture only. The PENDING list is the
// #137 follow-up checklist; it may only shrink. When it is empty, delete it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Canvases drawn through assets/js/chart-table.js. `page` must load
// chart-table.js; `script` must call DefiChartTable.attach on the canvas id.
const WRAPPED = {
  "dashboard/index.html": { ids: ["score-trend"], script: "assets/js/dashboard-home.js" },
  "dashboard/risk-profiler.html": { ids: ["risk-target-chart", "risk-bars-chart"], script: "assets/js/dashboard-risk.js" },
};

// Not data: nothing to tabulate.
const NON_DATA = {
  "assets/js/onboarding.js": { count: 1, why: "confetti animation after onboarding" },
  "_includes/health-score.html": { count: 1, why: "include is not rendered by any page; wrap it before it is used" },
};

// Script-injected RWA research charts still to convert (#137 checklist).
const PENDING = {
  "assets/js/custody-por.js": 2,
  "assets/js/issuer-due-diligence.js": 1,
  "assets/js/legal-compliance.js": 2,
  "assets/js/liquidity-redemption.js": 2,
  "assets/js/oracle-integrity.js": 2,
  "assets/js/portfolio-rwa-exposure.js": 2,
  "assets/js/rwa-asset-score.js": 1,
  "assets/js/yield-risk-adjusted.js": 2,
};

// Source only: _site/ (Jekyll) and dist/ (npm run build) hold copies of assets/js.
const SKIP = new Set(["_site", "dist", "node_modules", "vendor", ".git", ".bundle", "test", "docs"]);
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(html|md|js)$/.test(e.name)) out.push(p);
  }
  return out;
}
const found = {};
for (const f of walk(root)) {
  const rel = path.relative(root, f).split(path.sep).join("/");
  if (rel === "assets/js/chart-table.js") continue;
  const s = fs.readFileSync(f, "utf8");
  const n = (s.match(/<canvas\b|createElement\(\s*["']canvas["']\s*\)/g) || []).length;
  if (n) found[rel] = n;
}

const known = new Set([...Object.keys(WRAPPED), ...Object.keys(NON_DATA), ...Object.keys(PENDING)]);
for (const [rel, n] of Object.entries(found)) {
  check(`${rel}: its ${n} canvas(es) are accounted for (wrapped, non-data or pending)`, known.has(rel),
    "add a table equivalent through DefiChartTable.attach and list it in WRAPPED");
}
for (const [rel, n] of Object.entries(PENDING)) {
  check(`pending ${rel} still has ${n} canvas(es) (update the checklist when one is converted)`, found[rel] === n, { found: found[rel] || 0 });
}
for (const [rel, v] of Object.entries(NON_DATA)) {
  check(`non-data ${rel} (${v.why}) has ${v.count} canvas`, found[rel] === v.count, { found: found[rel] || 0 });
}
for (const [rel, v] of Object.entries(WRAPPED)) {
  const page = fs.readFileSync(path.join(root, rel), "utf8");
  const script = fs.readFileSync(path.join(root, v.script), "utf8");
  check(`${rel} loads chart-table.js and state.js`, page.includes("/assets/js/chart-table.js") && page.includes("/assets/js/state.js"));
  check(`${rel} has exactly the wrapped canvases`, found[rel] === v.ids.length, { found: found[rel], ids: v.ids });
  for (const id of v.ids) {
    check(`#${id} is in ${rel}`, page.includes(`<canvas id="${id}"`));
    check(`${v.script} builds the table for #${id}`,
      script.includes("DefiChartTable") && script.includes(`"${id}"`), id);
  }
}
const pendingTotal = Object.values(PENDING).reduce((a, b) => a + b, 0);
console.log(`\n${pendingTotal} script-injected canvas(es) still pending under #137.`);
console.log(failed ? `${failed} check(s) failed` : "all canvas inventory checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
