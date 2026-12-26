// #523: find every browser module that turns a score into a grade, tier,
// band or colour, so that docs/data-contracts/browser-scorers.json can list
// each one with its scale, direction, quantity and registered model.
//
// The scan is deliberately simple and conservative:
//   - a *scorer site* is a named function (or the nearest named function
//     above the line) that compares a score-like identifier with a numeric
//     literal: `score >= 750`, `e.score < 60`, `score.score >= 720`, or
//     measures a distance from one: `720 - data.score`, `score - 660`. Either
//     order counts (`750 <= score`), and in a function named for a grade, band,
//     tier or rating (`gradeFor`) any compared identifier counts;
//   - a *severity label* is one of the risk_severity labels in
//     worker/lib/quantity.js, compared case-insensitively;
//   - a *wallet band class* is `defi-band--<label>` used outside
//     assets/js/score-bands.js;
//   - a *band table* is a file with `floor: <number>` rows, or two or more
//     rows such as `[750, 'Low']` or `{ min: 750, grade: 'A' }`, the shape of the
//     shared tables (score-bands.js, asset-bands.js, rwa-grade-bands.js). A
//     table-driven scorer compares a score with `row.floor`, which the
//     cut-off pattern cannot see, so the table itself must be listed (#523);
//   - a *scale map* is linear arithmetic that moves a number from one scale
//     onto another: `300 + (x / 100) * 550` (0–100 onto 300–850), or the
//     inverse `(score - 300) / 550` on a score-like identifier. A map is a
//     transformation between scoring scales and must be authorised by a
//     registered parameter document (S21, test/model-inventory.mjs);
//   - a *composite* is one expression that sums three or more `x * 0.nn`
//     terms: an inline weighted model whose weights no registry entry holds.
//     The cut-off pattern cannot see it, which is how
//     defi-onchain.js#preliminaryScore stayed unlisted (S21).
// Comment lines are skipped. The scan reports; the inventory decides.
//
// Usage: node scripts/browser-scorers.mjs            prints the scan as JSON
//        node scripts/browser-scorers.mjs --check    exits 1 on any difference
//                                                    from the inventory
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SEVERITY_WORDS = ["low", "moderate", "elevated", "high", "severe"];
const SEVERITY_RE = new RegExp(`\\b(${SEVERITY_WORDS.join("|")}) risk\\b`, "gi");
const CUTOFF_RE = /\b((?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*))\s*(>=|>|<=|<)\s*(\d+(?:\.\d+)?)\b/g;
// The same comparison written the other way round: `750 <= score`.
const CUTOFF_REV_RE = /(?<![\w$.])(\d+(?:\.\d+)?)\s*(?:>=|>|<=|<)\s*((?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*))/g;
// A function named for what it returns (gradeFor, bandOf, riskTier) is a scorer whatever it calls its argument.
const SCORER_NAME_RE = /(?:^|[a-z_$])(?:[Gg]rade|[Bb]and|[Tt]ier|[Rr]ating)(?:For|Of|From|Label|Class|Colou?r)?$/;
// Rows of a cut-off table: `[750, 'Low']`, `{ min: 750, grade: 'A' }`. Two or more make a table. A pair counts only
// with a grade, a band word or a traffic-light colour, so a list of chain ids is not one.
const PAIR_ROW_RE = /\[\s*(\d+(?:\.\d+)?)\s*,\s*["'](?:[A-F]{1,3}[+-]?|[^"']*\b(?:low|moderate|medium|elevated|high|severe|critical|poor|fair|good|strong|excellent|weak|safe|risky?|green|yellow|amber|orange|red)\b[^"']*)["']/gi;
const MIN_ROW_RE = /\{[^{}]*\b(?:min|from|gte|at_least|threshold|cutoff)\s*:\s*(\d+(?:\.\d+)?)\b[^{}]*\b(?:grade|band|tier|rating|label|name|g)\s*:/g;
const FN_RES = [
  /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
];
const DIFF_RE = /\b(\d+(?:\.\d+)?)\s*-\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\b|\b(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*-\s*(\d+(?:\.\d+)?)\b/g;
const BAND_CLASS_RE = /defi-band--/g;
const FLOOR_RE = /\bfloor:\s*(\d+(?:\.\d+)?)\b/g;
const IDENT = "(?:[A-Za-z_$][\\w$]*\\.)*([A-Za-z_$][\\w$]*)";
const NUM = "(\\d+(?:\\.\\d+)?)";
// base + (x / divisor) * span  →  [0, divisor] onto [base, base + span]
const MAP_FWD_RE = new RegExp(`\\b${NUM}\\s*\\+\\s*\\(?\\s*\\(?\\s*${IDENT}\\s*\\/\\s*${NUM}\\s*\\)?\\s*\\*\\s*${NUM}`, "g");
// (x - base) / span  →  [base, base + span] onto [0, 1], score-like x only
const MAP_INV_RE = new RegExp(`\\(\\s*${IDENT}\\s*-\\s*${NUM}\\s*\\)\\s*\\/\\s*${NUM}\\b`, "g");
const SCORE_LIKE = /score|composite|^hs$|_h_s$/i;
const WEIGHT_RE = /[A-Za-z_$][\w$]*\s*\*\s*(0?\.\d+)\b/g;

// The code on each line with comments removed. Block comments are removed
// wherever they sit, across lines, so code before or after one on the same
// line is still scanned (`/* why */ return score >= 700`). A line comment is
// removed only when it starts the line: a "//" later in a line may be inside
// a string, such as a URL.
export function codeLines(lines) {
  let inBlock = false;
  return lines.map((line) => {
    let out = "";
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf("*/", i);
        if (end < 0) { i = line.length; break; }
        inBlock = false;
        i = end + 2;
        out += " ";
        continue;
      }
      const start = line.indexOf("/*", i);
      if (start < 0) { out += line.slice(i); break; }
      out += line.slice(i, start);
      inBlock = true;
      i = start + 2;
    }
    return out.trim().startsWith("//") ? "" : out;
  });
}

function enclosingFunction(lines, i) {
  for (let j = i; j >= 0; j--) {
    for (const re of FN_RES) {
      const m = lines[j].match(re);
      if (m) return m[1];
    }
  }
  return "(top level)";
}

/** Scan one file's source. `file` is the repository-relative path. */
export function scanSource(file, text) {
  const lines = codeLines(String(text).split("\n"));
  const sites = new Map();
  const severity = [];
  const bandClass = [];
  const floors = new Set();
  const rows = [];
  const maps = new Map();
  const composites = new Map();
  const siteOf = (store, i, init) => {
    const fn = enclosingFunction(lines, i);
    const key = `${file}#${fn}`;
    if (!store.has(key)) store.set(key, { site: key, file, function: fn, lines: new Set(), ...init() });
    const s = store.get(key);
    s.lines.add(i + 1);
    return s;
  };
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    for (const m of line.matchAll(FLOOR_RE)) floors.add(Number(m[1]));
    const hit = (n) => {
      const fn = enclosingFunction(lines, i);
      const key = `${file}#${fn}`;
      const site = sites.get(key) || { site: key, file, function: fn, cutoffs: new Set(), lines: new Set() };
      site.cutoffs.add(Number(n));
      site.lines.add(i + 1);
      sites.set(key, site);
    };
    const named = SCORER_NAME_RE.test(enclosingFunction(lines, i));
    for (const m of line.matchAll(CUTOFF_RE)) if (/score/i.test(m[2]) || (named && m[2] !== "length")) hit(m[4]);
    for (const m of line.matchAll(CUTOFF_REV_RE)) if (/score/i.test(m[3]) || (named && m[3] !== "length")) hit(m[1]);
    for (const re of [PAIR_ROW_RE, MIN_ROW_RE]) for (const m of line.matchAll(re)) rows.push(Number(m[1]));
    for (const m of line.matchAll(DIFF_RE)) {
      if (m[1] && /score/i.test(m[2])) hit(m[1]);
      else if (m[4] && /score/i.test(m[3])) hit(m[4]);
    }
    for (const m of line.matchAll(MAP_FWD_RE)) {
      const base = Number(m[1]), div = Number(m[3]), span = Number(m[4]);
      siteOf(maps, i, () => ({ maps: new Set() })).maps.add(`${0}-${div}>${base}-${base + span}`);
    }
    for (const m of line.matchAll(MAP_INV_RE)) {
      if (!SCORE_LIKE.test(m[1])) continue;
      const base = Number(m[2]), span = Number(m[3]);
      siteOf(maps, i, () => ({ maps: new Set() })).maps.add(`${base}-${base + span}>0-1`);
    }
    const w = [...line.matchAll(WEIGHT_RE)];
    if (w.length >= 3 && line.includes("+")) siteOf(composites, i, () => ({ weights: [] })).weights.push(w.map((x) => Number(x[1])));
    for (const m of line.matchAll(SEVERITY_RE)) severity.push({ file, line: i + 1, label: m[0] });
    if (!file.endsWith("score-bands.js")) for (const _ of line.matchAll(BAND_CLASS_RE)) bandClass.push({ file, line: i + 1, function: enclosingFunction(lines, i) });
  });
  if (rows.length > 1) for (const r of rows) floors.add(r);
  return {
    sites: [...sites.values()].map((s) => ({
      site: s.site, file: s.file, function: s.function,
      cutoffs: [...s.cutoffs].sort((a, b) => b - a),
      lines: [...s.lines].sort((a, b) => a - b),
    })),
    severity,
    bandClass,
    tables: floors.size ? [{ file, floors: [...floors].sort((a, b) => b - a) }] : [],
    scaleMaps: [...maps.values()].map((s) => ({
      site: s.site, file: s.file, function: s.function,
      maps: [...s.maps].sort().map(parseMap),
      lines: [...s.lines].sort((a, b) => a - b),
    })),
    composites: [...composites.values()].map((s) => ({
      site: s.site, file: s.file, function: s.function,
      weights: s.weights,
      lines: [...s.lines].sort((a, b) => a - b),
    })),
  };
}

/** "0-100>300-850" → { from: [0, 100], to: [300, 850] } */
function parseMap(k) {
  const [a, b] = k.split(">");
  const [f0, f1] = a.split("-").map(Number);
  const [t0, t1] = b.split("-").map(Number);
  return { from: [f0, f1], to: [t0, t1] };
}

const mapKey = (m) => `${m.from.join("-")}>${m.to.join("-")}`;

/** Every .js file under `dir`, folders included, in a fixed order. */
function jsFiles(root, dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? jsFiles(root, `${dir}/${e.name}`) : e.name.endsWith(".js") ? [`${dir}/${e.name}`] : []));
}

/** Scan every .js file under `dir` (repository-relative), folders included. */
export function scanTree(root, dir = "assets/js") {
  const out = { sites: [], severity: [], bandClass: [], tables: [], scaleMaps: [], composites: [] };
  for (const file of jsFiles(root, dir)) {
    const r = scanSource(file, fs.readFileSync(path.join(root, file), "utf8"));
    out.sites.push(...r.sites);
    out.severity.push(...r.severity);
    out.bandClass.push(...r.bandClass);
    out.tables.push(...r.tables);
    out.scaleMaps.push(...r.scaleMaps);
    out.composites.push(...r.composites);
  }
  return out;
}

/**
 * Compare a scan with the inventory. Returns a list of problems, each a
 * short string; an empty list means the inventory and the code agree.
 */
export function inventoryProblems(scan, inventory) {
  const problems = [];
  const listed = new Map((inventory.scorers || []).map((s) => [s.site, s]));
  const found = new Map(scan.sites.map((s) => [s.site, s]));
  for (const [key, s] of found) {
    const entry = listed.get(key);
    if (!entry) { problems.push(`unlisted scorer ${key} (cut-offs ${s.cutoffs.join(", ")})`); continue; }
    const want = [...entry.cutoffs].sort((a, b) => b - a);
    if (JSON.stringify(want) !== JSON.stringify(s.cutoffs)) problems.push(`cut-offs differ for ${key}: inventory ${want.join(", ")}, code ${s.cutoffs.join(", ")}`);
  }
  for (const key of listed.keys()) if (!found.has(key)) problems.push(`stale inventory entry ${key}: the scan no longer finds it`);

  const sevFiles = new Set(scan.severity.map((h) => h.file));
  const sevListed = inventory.severity_label_files || {};
  for (const f of sevFiles) if (!(f in sevListed)) problems.push(`unlisted severity label use in ${f}`);
  for (const f of Object.keys(sevListed)) if (!sevFiles.has(f)) problems.push(`stale severity_label_files entry ${f}`);

  const bandFiles = new Set(scan.bandClass.map((h) => h.file));
  const bandListed = inventory.wallet_band_class_files || {};
  for (const f of bandFiles) if (!(f in bandListed)) problems.push(`unlisted wallet band class use in ${f}`);
  for (const f of Object.keys(bandListed)) if (!bandFiles.has(f)) problems.push(`stale wallet_band_class_files entry ${f}`);

  const tables = new Map((scan.tables || []).map((t) => [t.file, t]));
  const tablesListed = inventory.shared_tables || {};
  for (const [f, t] of tables) {
    const entry = tablesListed[f];
    if (!entry) { problems.push(`unlisted band table in ${f} (floors ${t.floors.join(", ")})`); continue; }
    const want = [...entry.floors].sort((a, b) => b - a);
    if (JSON.stringify(want) !== JSON.stringify(t.floors)) problems.push(`floors differ for table ${f}: inventory ${want.join(", ")}, code ${t.floors.join(", ")}`);
  }
  for (const f of Object.keys(tablesListed)) if (!tables.has(f)) problems.push(`stale shared_tables entry ${f}`);

  // Scale maps and composites (S21). A scan without these keys (an older
  // caller) is compared as empty, so a listed entry then reads as stale.
  const mapsFound = new Map((scan.scaleMaps || []).map((m) => [m.site, m]));
  const mapsListed = new Map((inventory.scale_maps || []).map((m) => [m.site, m]));
  for (const [key, m] of mapsFound) {
    const entry = mapsListed.get(key);
    const got = m.maps.map(mapKey).sort();
    if (!entry) { problems.push(`unlisted scale map ${key} (${got.join(", ")})`); continue; }
    const want = (entry.maps || []).map(mapKey).sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) problems.push(`scale maps differ for ${key}: inventory ${want.join(", ")}, code ${got.join(", ")}`);
  }
  for (const key of mapsListed.keys()) if (!mapsFound.has(key)) problems.push(`stale scale_maps entry ${key}`);

  const compFound = new Map((scan.composites || []).map((c) => [c.site, c]));
  const compListed = new Map((inventory.composites || []).map((c) => [c.site, c]));
  const wkey = (ws) => ws.map((w) => w.join(",")).sort();
  for (const [key, c] of compFound) {
    const entry = compListed.get(key);
    if (!entry) { problems.push(`unlisted composite ${key} (weights ${c.weights.map((w) => `[${w.join(", ")}]`).join(" ")})`); continue; }
    if (JSON.stringify(wkey(entry.weights || [])) !== JSON.stringify(wkey(c.weights))) problems.push(`composite weights differ for ${key}`);
  }
  for (const key of compListed.keys()) if (!compFound.has(key)) problems.push(`stale composites entry ${key}`);
  return problems;
}

/**
 * Extract a named function declaration's source by brace matching. Returns
 * null when the function is not a plain `function NAME(...) { ... }`.
 */
export function functionSource(text, name) {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(text);
  if (!m) return null;
  const open = text.indexOf("{", m.index);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(m.index, i + 1);
  }
  return null;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const scan = scanTree(root);
  if (process.argv.includes("--check")) {
    const inv = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/browser-scorers.json"), "utf8"));
    const problems = inventoryProblems(scan, inv);
    for (const p of problems) console.log(p);
    console.log(problems.length ? `${problems.length} difference(s)` : "inventory matches the scan");
    process.exit(problems.length ? 1 : 0);
  }
  console.log(JSON.stringify(scan, null, 2));
}
