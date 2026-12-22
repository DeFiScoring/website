// Charts have a text and table equivalent (#137) and a catalogue entry (#534).
//
// docs/chart-catalogue.md lists every chart drawn today. This suite fails when
//   - a <canvas> in a template or script has no catalogue row and is not NON_DATA;
//   - a chart names no catalogue entry, or not the one its row lists;
//   - Chart.js is constructed anywhere but assets/js/charts.js;
//   - a page draws charts without loading the helpers and the library.
import fs from "node:fs";
import { sourceFiles } from "./lib/source-files.mjs";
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

const NON_DATA = {
  "assets/js/onboarding.js": { count: 1, why: "confetti animation after onboarding" },
};
const ONLY_CONSTRUCTOR = "assets/js/charts.js";
const CATALOGUE = "docs/chart-catalogue.md";

const section = (md, title) => (md.split(/^## /m).find((x) => x.startsWith(title + "\n")) || "");
const rows = (text) => text.split("\n").filter((l) => /^\| *`/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
const code = (cell) => (/`([^`]+)`/.exec(cell) || [])[1];

export function readCatalogue(md) {
  return {
    entries: rows(section(md, "Entries")).map((r) => ({ entry: code(r[0]), cells: r })),
    charts: rows(section(md, "Charts drawn today")).map((r) => ({ id: code(r[0]), script: code(r[1]), entry: code(r[2]), decision: r[3] })),
  };
}
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const CANVAS = /<canvas\b[^>]*>|createElement\(\s*["']canvas["']\s*\)/g;

/** files: { relative path: source }. Returns a list of problems. */
export function problems(files, cat) {
  const out = [];
  const names = new Set(cat.entries.map((e) => e.entry));
  const ids = new Set(cat.charts.map((c) => c.id));
  for (const [rel, raw] of Object.entries(files)) {
    const src = rel.endsWith(".js") ? stripComments(raw) : raw;
    if (rel !== ONLY_CONSTRUCTOR && /new\s+(?:(?:window|self|globalThis)\s*\.\s*)?Chart\s*\(/.test(src)) out.push(`${rel}: constructs Chart outside ${ONLY_CONSTRUCTOR}`);
    if (rel !== "assets/js/chart-table.js" && !NON_DATA[rel]) {
      for (const tag of src.match(CANVAS) || []) {
        const id = (/\bid="([^"]+)"/.exec(tag) || [])[1];
        if (!id || !ids.has(id)) out.push(`${rel}: canvas ${id ? "#" + id : "without an id"} has no catalogue row`);
      }
    }
    if (!rel.endsWith(".js")) continue;
    for (const m of src.matchAll(/\bentry:\s*"([^"]*)"|\bconstruct\(\s*\w+\s*,\s*"([^"]*)"/g)) {
      const e = m[1] ?? m[2];
      if (!names.has(e)) out.push(`${rel}: unknown catalogue entry "${e}"`);
    }
    // The first thing given to a DefiCharts drawing call is its entry.
    for (const m of src.matchAll(/DefiCharts\.(series|draw|construct)\(/g)) {
      if (!/\bentry:\s*"|^DefiCharts\.construct\(\s*\w+\s*,\s*"/.test(src.slice(m.index, m.index + 160))) out.push(`${rel}: DefiCharts.${m[1]} call names no entry`);
    }
  }
  for (const c of cat.charts) {
    if (!names.has(c.entry)) out.push(`catalogue: #${c.id} uses unknown entry "${c.entry}"`);
    if (!c.decision) out.push(`catalogue: #${c.id} has no decision`);
    const src = files[c.script] && stripComments(files[c.script]);
    const at = src ? src.search(new RegExp(`(?:getElementById|\\$|\\bel)\\("${c.id}"\\)`)) : -1;
    if (at < 0) { out.push(`catalogue: ${c.script} does not draw #${c.id}`); continue; }
    const m = /\bentry:\s*"([^"]*)"|\bconstruct\(\s*\w+\s*,\s*"([^"]*)"/.exec(src.slice(at));
    if (!m || (m[1] ?? m[2]) !== c.entry) out.push(`${c.script}: #${c.id} is drawn as "${m ? m[1] ?? m[2] : "nothing"}", catalogue says "${c.entry}"`);
  }
  return out;
}

const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const files = Object.fromEntries(sourceFiles(root, [".html", ".md", ".js"], ["test", "docs"]).map((f) => [f.split(path.sep).join("/"), read(f)]));
const cat = readCatalogue(read(CATALOGUE));

check("catalogue: 12 entries, each with question, form and table equivalent", cat.entries.length === 12 && cat.entries.every((e) => e.cells.length === 4 && e.cells.every(Boolean)), cat.entries.length);
check("catalogue: lists the charts drawn today", cat.charts.length === 20, cat.charts.length);
const live = problems(files, cat);
check("every chart is catalogued, names its entry and is constructed in charts.js", live.length === 0, live);
for (const [rel, v] of Object.entries(NON_DATA)) {
  const n = (files[rel].match(CANVAS) || []).length;
  check(`non-data ${rel} (${v.why}) has ${v.count} canvas`, n === v.count, { found: n });
}

// Specialist views are specifications: named owner issue, "not built".
const specialist = section(read(CATALOGUE), "Specialist views").split("\n").filter((l) => /^\| (?!View|-)/.test(l) && !l.startsWith("|---"));
check("specialist views: each names its data owner issue and says not built",
  specialist.length === 7 && specialist.every((l) => /\| #\d+ \|/.test(l) && /not built/.test(l)), specialist);

// Pages. A drawing script needs its helpers before it, and Chart.js needs the
// page's section in the layout list; a missing section shows an empty chart.
const layout = files["_layouts/dashboard.html"];
const sections = (/assign chart_sections = "([^"]+)"/.exec(layout) || [, ""])[1].split(",");
const drawing = new Set(cat.charts.map((c) => c.script));
let pages = 0;
for (const [rel, src] of Object.entries(files)) {
  if (!/^dashboard\/.*\.html$/.test(rel)) continue;
  const sec = (/^dashboard_section:\s*(\S+)/m.exec(src) || [])[1];
  const viaLayout = [...layout.matchAll(/page\.dashboard_section == '([\w-]+)' %\}<script src="\{\{ '\/(assets\/js\/[\w-]+\.js)'/g)].filter((m) => m[1] === sec).map((m) => m[2]);
  const own = [...src.matchAll(/<script src="\{\{ '\/(assets\/js\/[\w-]+\.js)'/g)].map((m) => m[1]);
  const order = [...own, ...viaLayout];
  const used = order.filter((s) => drawing.has(s));
  if (!used.length) continue;
  pages++;
  const svgOnly = used.every((s) => s === "assets/js/dashboard-score.js");
  // Forms used by any script on the page, beyond the core's construct/draw/theme.
  const forms = order.some((s) => files[s] && s !== "assets/js/charts-forms.js" && /DefiCharts\.(?!construct\b|draw\b|theme\b)\w+/.test(stripComments(files[s])));
  const need = ["assets/js/state.js", "assets/js/chart-table.js", ...(svgOnly ? [] : ["assets/js/charts.js"]), ...(forms ? ["assets/js/charts-forms.js"] : [])];
  if (!forms) check(`${rel}: does not load the chart forms it never uses`, !order.includes("assets/js/charts-forms.js"));
  const first = Math.min(...used.map((s) => order.indexOf(s)));
  check(`${rel}: helpers load before the chart scripts`, need.every((n) => order.includes(n) && order.indexOf(n) < first) &&
    (!forms || order.indexOf("assets/js/charts.js") < order.indexOf("assets/js/charts-forms.js")), order);
  check(`${rel}: loads the table styles`, src.includes("/assets/css/states.css"));
  if (!svgOnly) check(`${rel}: section "${sec}" loads the chart library`, sections.includes(sec), sections);
}
check("pages that draw charts were found", pages >= 13, pages);

// Negative controls: each kind of drift is caught.
const bad = (name, extra, re) => { const p = problems({ ...files, ...extra }, cat); check(`control: ${name}`, p.some((x) => re.test(x)), p); };
bad("a second constructor", { "assets/js/x.js": "const c = new window.Chart(a, {});" }, /x\.js: constructs Chart/);
bad("an uncatalogued canvas", { "assets/js/x.js": 'el.innerHTML = `<canvas id="new-chart"></canvas>`;' }, /#new-chart has no catalogue row/);
bad("a canvas with no id", { "dashboard/x.html": "<canvas></canvas>" }, /without an id/);
bad("an unknown entry", { "assets/js/x.js": 'DefiCharts.series(c, { entry: "pie3d" });' }, /unknown catalogue entry "pie3d"/);
bad("a call with no entry", { "assets/js/x.js": "DefiCharts.series(c, { form: \"bar\" });" }, /names no entry/);
bad("an entry that differs from the catalogue", { "assets/js/issuer-due-diligence.js": files["assets/js/issuer-due-diligence.js"].replace('entry: "trend"', 'entry: "ranking"') }, /drawn as "ranking", catalogue says "trend"/);
check("control: a comment naming the constructor is not a constructor", problems({ ...files, "assets/js/x.js": "// new Chart(a)\n/* new Chart(b) */" }, cat).length === live.length);

console.log(failed ? `${failed} check(s) failed` : "all canvas inventory checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
