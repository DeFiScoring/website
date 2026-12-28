// Design tokens (#533): one source, separate semantic groups, contrast, ratchet.
//
// In test/run.mjs SUITES. Run it with
//   node test/design-tokens.mjs
// The browser half (charts and the light theme in a real page) is
// test/design-tokens-browser.cjs (deferred: it needs a built site and Chromium,
// and a .cjs file is not a runner suite).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import * as DT from "../scripts/design-tokens.mjs";
import { QUANTITIES } from "../worker/lib/quantity.js";
import { STATE as ALERT_STATE } from "../worker/lib/alert-state.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const section = (s) => console.log("\n" + s);

const T = DT.loadTokens(root);

section("1. one token file, generated and current");
check("assets/css/tokens.css matches docs/design/tokens.json", read(DT.TOKENS_CSS) === DT.renderCss(T), "run: node scripts/design-tokens.mjs build");
for (const f of ["assets/css/landing.css", "assets/css/dashboard.css"]) {
  const src = read(f).replace(/\/\*[\s\S]*?\*\//g, "").trim();
  check(`${f} imports tokens.css as its first rule`, /^@import url\("tokens\.css"\);/.test(src), src.slice(0, 60));
  const legacy = [...src.matchAll(/(--(?:ds|defi)-[\w-]+)\s*:/g)].map((m) => m[1]).filter((n) => T.aliases[n]);
  check(`${f} no longer declares an aliased colour or font name`, legacy.length === 0, legacy);
}
const css = read(DT.TOKENS_CSS);
check("every legacy --ds-*/--defi-* colour and font name is an alias in tokens.css", Object.keys(T.aliases).filter((k) => k.startsWith("--")).every((n) => css.includes(`${n}: var(--${T.prefix}-`)));
check("both themes define every colour token", DT.colourTokens(T).every((c) => T.themes.every((th) => typeof c[th] === "string" && c[th])));
check("light theme is opt-in on the root element and used for print", css.includes(':root[data-theme="light"]') && /@media print \{\s*:root \{/.test(css));
check("forced-colours mode maps every semantic token to a system colour", Object.entries(T.groups).every(([g, d]) => Object.keys(d.tokens).every((k) => new RegExp(`@media \\(forced-colors: active\\)[\\s\\S]*--${T.prefix}-${g}-${k}: CanvasText`).test(css))));
check("one text family, one mono family and one numeric style", ["font-sans", "font-mono", "numeric"].every((k) => typeof T.type[k] === "string") && T.type.numeric === "tabular-nums");
check("palette status is recorded and not yet 'approved' without an owner record", T.palette_status !== "approved" || /Approved by/.test(read("docs/design/tokens.md")), T.palette_status);

{
  // A legacy name used without a fallback must be declared somewhere, or the
  // property silently resolves to nothing (#533 migration guard).
  const decl = new Set(["assets/css/tokens.css", "assets/css/landing.css", "assets/css/dashboard.css"].flatMap((f) => [...read(f).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])));
  const loose = [];
  for (const f of fs.readdirSync(path.join(root, "assets/css")).filter((n) => n.endsWith(".css")).map((n) => "assets/css/" + n)) {
    const own = new Set([...read(f).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    for (const m of read(f).matchAll(/var\((--(?:ds|defi|tok)-[\w-]+)\)/g)) if (!decl.has(m[1]) && !own.has(m[1])) loose.push(`${f}: ${m[1]}`);
  }
  check("every --ds-/--defi-/--tok- name used without a fallback is declared", loose.length === 0, [...new Set(loose)].slice(0, 8));
}

section("2. four separate semantic groups");
const GROUPS = ["severity", "status", "alert", "direction"];
check("groups are exactly severity, status, alert, direction", JSON.stringify(Object.keys(T.groups)) === JSON.stringify(GROUPS), Object.keys(T.groups));
const names = DT.colourTokens(T).map((c) => c.name);
check("no token name is defined twice", new Set(names).size === names.length);
const owner = {};
for (const c of DT.colourTokens(T).filter((c) => c.group)) (owner[c.name] = owner[c.name] || new Set()).add(c.group);
check("no two groups resolve to the same token name", Object.values(owner).every((s) => s.size === 1));
check("group tokens are literal values, never references to another token", DT.colourTokens(T).filter((c) => c.group).every((c) => T.themes.every((th) => !/var\(/.test(c[th]))));
for (const th of T.themes) {
  const got = DT.groupCollisions(T, th).map((s) => s.join("|")).sort();
  const known = (T.known_value_collisions[th] || []).map((s) => [...s].sort().join("|")).sort();
  const extra = got.filter((x) => !known.includes(x));
  check(`${th}: no cross-group colour value shared beyond the recorded owner list`, extra.length === 0, extra);
  const stale = known.filter((x) => !got.includes(x));
  check(`${th}: recorded collisions are all still real (list only shrinks)`, stale.length === 0, stale);
}
for (const th of T.themes) check(`${th}: no colour value is shared between groups (palette B)`, DT.groupCollisions(T, th).length === 0, DT.groupCollisions(T, th));
{
  // Risk readings must not follow the data-status colours when those change.
  const dash = read("assets/css/dashboard.css"), audits = read("dashboard/audits.html");
  const last = (src, sel) => [...src.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim().endsWith(sel))).map((m) => (m[2].match(/(?:^|[\s;])color:\s*([^;]+)/) || [])[1]).filter(Boolean).pop();
  const want = [[dash, ".defi-band--Excellent", "low"], [dash, ".defi-band--Fair", "elevated"], [dash, ".defi-band--Poor", "severe"], [audits, ".sev-clean", "low"], [audits, ".sev-medium", "elevated"], [audits, ".sev-high", "severe"],
    [dash, ".defi-chip--risk-low", "low"], [dash, ".defi-chip--risk-medium", "elevated"], [dash, ".defi-chip--risk-high", "severe"]];
  const off = want.filter(([src, sel, k]) => last(src, sel) !== `var(--tok-severity-${k})`).map(([src, sel]) => `${sel}: ${last(src, sel)}`);
  check("score bands and audit severities use the severity colours, not data status", off.length === 0, off);
  // Where a script prints a risk level, its chip must be a risk chip.
  const statusChip = /defi-chip--(danger|warning|ok)\b[^\n]*\brisk\b|riskLevel[^\n]*"(danger|warning|ok)"/i;
  const jsDir = "assets/js/", mixed = fs.readdirSync(path.join(root, jsDir)).filter((f) => f.endsWith(".js")).filter((f) => statusChip.test(read(jsDir + f)));
  check("no script shows a risk level in a data-status chip", mixed.length === 0, mixed);
  check("control: the old approvals chip would be reported", statusChip.test('High: { cls: "defi-chip defi-chip--danger", label: "High risk" }'));
}

section("3. every band and status is distinguishable without colour");
const sev = T.groups.severity.tokens;
check("severity labels are the quantity contract's labels, lowest first", JSON.stringify(Object.values(sev).map((v) => v.label)) === JSON.stringify(QUANTITIES.risk_severity.labels), Object.values(sev).map((v) => v.label));
for (const f of ["assets/js/research-index.js", "assets/js/research-asset.js", "assets/js/research-compare.js"]) {
  const m = /var BAND_MARK = (\{[^}]*\});/.exec(read(f));
  const marks = m ? JSON.parse(m[1].replace(/(\w+):/g, '"$1":')) : {};
  check(`${f} band marks match the severity tokens`, Object.entries(sev).every(([k, v]) => marks[k] === v.mark), marks);
}
check("severity marks are distinct", new Set(Object.values(sev).map((v) => v.mark)).size === Object.keys(sev).length);
check("alert tokens cover worker/lib/alert-state.js STATE exactly", JSON.stringify(Object.keys(T.groups.alert.tokens).sort()) === JSON.stringify(Object.values(ALERT_STATE).sort()));
for (const g of ["alert", "direction"]) {
  const v = Object.values(T.groups[g].tokens);
  check(`${g}: every token has a distinct label and a distinct mark`, new Set(v.map((x) => x.label)).size === v.length && new Set(v.map((x) => x.mark)).size === v.length && v.every((x) => x.label && x.mark));
}
// Data status: every state in the vocabulary has a label and a symbol and names
// a tone that is a status token.
const vocab = read("docs/state-vocabulary.md").split("\n").filter((l) => /^\| `[\w-]+` \|/.test(l)).map((l) => l.split("|").map((c) => c.trim()));
const rows = vocab.filter((c) => c.length > 6 && ["neutral", "info", "warn", "bad"].includes(c[4]));
check("state vocabulary table parsed (>= 15 states)", rows.length >= 15, rows.length);
check("every state names a tone that is a status token", rows.every((c) => T.groups.status.tokens[c[4]]), rows.filter((c) => !T.groups.status.tokens[c[4]]).map((c) => c[1]));
check("every state has a label and a symbol", rows.every((c) => c[2] && c[3]));
check("state labels are distinct (the label tells states apart without colour)", new Set(rows.map((c) => c[2])).size === rows.length, rows.map((c) => c[2]));
// Symbols are distinct except one pair recorded for #138: `empty` and
// `no-holdings` both use ∅ (their labels differ). A new shared symbol fails.
const sym = {};
for (const c of rows) (sym[c[3]] = sym[c[3]] || []).push(c[1].replace(/`/g, ""));
const shared = Object.entries(sym).filter(([, v]) => v.length > 1).map(([k, v]) => k + " " + v.join("+"));
check("state symbols are distinct apart from the recorded ∅ pair", JSON.stringify(shared) === JSON.stringify(["∅ empty+no-holdings"]), shared);
check("research severity bands render a text label and a mark (data-mark)", /\.rs-band::before \{ content: attr\(data-mark\)/.test(read("assets/css/research.css")));
check("research severity bands use severity tokens only", ["low", "moderate", "elevated", "high", "severe"].every((k) => read("assets/css/research.css").includes(`.rs-band--${k} { color: var(--${T.prefix}-severity-${k}); }`)));
check("state blocks and badges use status tokens only", ["neutral", "info", "warn", "bad"].every((k) => read("assets/css/states.css").includes(`.defi-state-badge--${k} { color: var(--${T.prefix}-status-${k}); }`)));

section("4. contrast of token pairs used together (a check, not a conformance claim)");
const rep = DT.contrastReport(T);
check(`contrast pairs computed for both themes (${rep.length})`, rep.length >= 100 && T.themes.every((th) => rep.some((r) => r.theme === th)));
const bad = rep.filter((r) => !r.pass);
check("every pair meets its WCAG 2.2 AA ratio (text 4.5:1, non-text 3:1)", bad.length === 0, bad.slice(0, 5));
check("contrast math: white on black is 21:1", Math.abs(DT.ratio(DT.parseColour("#fff"), DT.parseColour("#000")) - 21) < 1e-9);
check("contrast math: #777 on white is about 4.48:1 (below AA)", Math.abs(DT.ratio(DT.parseColour("#777777"), DT.parseColour("#ffffff")) - 4.48) < 0.01);
check("translucent surfaces are composited over the page before measuring", DT.solid(T, "base.surface", "dark").r > 10 && DT.solid(T, "base.surface", "dark").a === 1);
{
  const bent = JSON.parse(JSON.stringify(T));
  bent.base["text-muted"].dark = "#5a5a6a";
  check("mutation: a hairline-grey text token fails the contrast check", DT.contrastReport(bent).some((r) => !r.pass && r.fg === "base.text-muted"));
}

section("5. charts read tokens; no colour literal in chart code");
const charts = read("assets/js/charts.js") + read("assets/js/charts-forms.js");
const chartCounts = DT.countLiterals(charts.replace(/function riskColor[\s\S]*?\n  \}\n/, ""), "assets/js/charts.js");
check("charts.js has no colour or font literal outside the heatmap scale", !chartCounts.colour && !chartCounts.font, chartCounts);
check("charts.js reads --tok-chart-* at draw time", /getComputedStyle\(document\.documentElement\)\.getPropertyValue\("--tok-" \+ name\)/.test(charts) && /function scoreTrend[\s\S]*?const T = theme\(\)/.test(charts));
check("every chart token charts.js reads exists", [...charts.matchAll(/tok\("([\w-]+)"\)/g)].map((m) => m[1]).every((n) => names.includes(`--${T.prefix}-${n}`) || ["font-sans"].includes(n)));

section("6. literal ratchet (baseline may only shrink)");
const baseline = JSON.parse(read(DT.BASELINE));
const cur = DT.scanLiterals(root);
const { grown, shrunk } = DT.compareLiterals(cur, baseline);
check("no file has more colour, font-family or numeric literals than the baseline", grown.length === 0, grown.slice(0, 5));
check("baseline is tight (run literals --shrink after removing literals)", shrunk.length === 0, shrunk.slice(0, 5));
check("tokens.css is not scanned (it is the one place values live)", !(DT.TOKENS_CSS in cur));
check("fixture: a new hex colour counts", DT.countLiterals(".x { color: #abcdef; }", "a.css").colour === 1);
check("fixture: rgba() and hsl() count", DT.countLiterals(".x { a: rgba(0,0,0,.5); b: hsl(1, 2%, 3%); }", "a.css").colour === 2);
check("fixture: a var() and an issue number in a comment do not count", !DT.countLiterals(".x { color: var(--tok-text); } /* #533 #abc */", "a.css").colour);
check("fixture: a font-family literal counts, var() does not", DT.countLiterals(".a{font-family: Arial}.b{font-family: var(--tok-font-sans)}", "a.css").font === 1);
check("fixture: a grown count is reported", DT.compareLiterals({ "a.css": { colour: 2 } }, { "a.css": { colour: 1 } }).grown.length === 1);
check("fixture: a new file with literals is reported", DT.compareLiterals({ "new.css": { colour: 1 } }, {}).grown.length === 1);

{
  // A stylesheet no page, script or other stylesheet names is published dead weight, and its literals are noise in the ratchet.
  const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => e.name === "node_modules" || e.name.startsWith(".") ? [] : e.isDirectory() ? walk(path.posix.join(d, e.name)) : [path.posix.join(d, e.name)]);
  const sheets = walk("assets/css").filter((f) => f.endsWith(".css"));
  const users = ["_layouts", "_includes", "assets/js", "assets/css", ...fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && /^(account|dashboard|research|pricing|methodology|trust|admin)$/.test(e.name)).map((e) => e.name)]
    .flatMap(walk).concat(fs.readdirSync(root).filter((f) => f.endsWith(".html"))).filter((f) => /\.(html|js|css)$/.test(f));
  const unused = (list, text) => list.filter((f) => !users.some((u) => u !== f && text(u).includes(path.posix.basename(f))));
  const cache = new Map(), text = (f) => cache.get(f) ?? cache.set(f, read(f)).get(f);
  check("every stylesheet is used by a page, a script or another stylesheet", unused(sheets, text).length === 0, unused(sheets, text));
  check("control: a stylesheet nothing names is reported", unused(["assets/css/never-linked.css"], text).length === 1);
}

section("7. palette record for the owner");
const doc = read("docs/design/tokens.md");
check("docs/design/tokens.md records the options and the approval state", /## Palette options/.test(doc) && /## Approval/.test(doc) && /owner/i.test(doc));
{
  const kinds = Object.entries(baseline).filter(([f]) => !f.startsWith("$")).map(([, k]) => Object.values(k).reduce((a, b) => a + b, 0));
  const says = `The baseline is ${kinds.reduce((a, b) => a + b, 0)} literals in ${kinds.length} files`;
  check("the document gives the number of literals the check allows", doc.includes(says), says);
}
check("the record does not claim approval while palette_status is proposed", T.palette_status !== "proposed" || !/^Approved by/m.test(doc));

suiteResult(passed, failed);
