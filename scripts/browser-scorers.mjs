// #523: find every browser module that turns a score into a grade, tier,
// band or colour, so that docs/data-contracts/browser-scorers.json can list
// each one with its scale, direction, quantity and registered model.
//
// The scan is deliberately simple and conservative:
//   - a *scorer site* is a named function (or the nearest named function
//     above the line) that compares a score-like identifier with a numeric
//     literal: `score >= 750`, `e.score < 60`, `score.score >= 720`, or
//     measures a distance from one: `720 - data.score`, `score - 660`;
//   - a *severity label* is one of the risk_severity labels in
//     worker/lib/quantity.js, compared case-insensitively;
//   - a *wallet band class* is `defi-band--<label>` used outside
//     assets/js/score-bands.js;
//   - a *band table* is a file with `floor: <number>` rows, the shape of the
//     shared tables (score-bands.js, asset-bands.js, rwa-grade-bands.js). A
//     table-driven scorer compares a score with `row.floor`, which the
//     cut-off pattern cannot see, so the table itself must be listed (#523).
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
const FN_RES = [
  /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
];
const DIFF_RE = /\b(\d+(?:\.\d+)?)\s*-\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\b|\b(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*-\s*(\d+(?:\.\d+)?)\b/g;
const BAND_CLASS_RE = /defi-band--/g;
const FLOOR_RE = /\bfloor:\s*(\d+(?:\.\d+)?)\b/g;

function isComment(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

function enclosingFunction(lines, i) {
  for (let j = i; j >= 0; j--) {
    if (isComment(lines[j])) continue;
    for (const re of FN_RES) {
      const m = lines[j].match(re);
      if (m) return m[1];
    }
  }
  return "(top level)";
}

/** Scan one file's source. `file` is the repository-relative path. */
export function scanSource(file, text) {
  const lines = String(text).split("\n");
  const sites = new Map();
  const severity = [];
  const bandClass = [];
  const floors = new Set();
  lines.forEach((line, i) => {
    if (isComment(line)) return;
    for (const m of line.matchAll(FLOOR_RE)) floors.add(Number(m[1]));
    const hit = (n) => {
      const fn = enclosingFunction(lines, i);
      const key = `${file}#${fn}`;
      const site = sites.get(key) || { site: key, file, function: fn, cutoffs: new Set(), lines: new Set() };
      site.cutoffs.add(Number(n));
      site.lines.add(i + 1);
      sites.set(key, site);
    };
    for (const m of line.matchAll(CUTOFF_RE)) if (/score/i.test(m[2])) hit(m[4]);
    for (const m of line.matchAll(DIFF_RE)) {
      if (m[1] && /score/i.test(m[2])) hit(m[1]);
      else if (m[4] && /score/i.test(m[3])) hit(m[4]);
    }
    for (const m of line.matchAll(SEVERITY_RE)) severity.push({ file, line: i + 1, label: m[0] });
    if (!file.endsWith("score-bands.js")) for (const _ of line.matchAll(BAND_CLASS_RE)) bandClass.push({ file, line: i + 1, function: enclosingFunction(lines, i) });
  });
  return {
    sites: [...sites.values()].map((s) => ({
      site: s.site, file: s.file, function: s.function,
      cutoffs: [...s.cutoffs].sort((a, b) => b - a),
      lines: [...s.lines].sort((a, b) => a - b),
    })),
    severity,
    bandClass,
    tables: floors.size ? [{ file, floors: [...floors].sort((a, b) => b - a) }] : [],
  };
}

/** Scan every .js file directly under `dir` (repository-relative). */
export function scanTree(root, dir = "assets/js") {
  const out = { sites: [], severity: [], bandClass: [], tables: [] };
  for (const name of fs.readdirSync(path.join(root, dir)).sort()) {
    if (!name.endsWith(".js")) continue;
    const file = `${dir}/${name}`;
    const r = scanSource(file, fs.readFileSync(path.join(root, file), "utf8"));
    out.sites.push(...r.sites);
    out.severity.push(...r.severity);
    out.bandClass.push(...r.bandClass);
    out.tables.push(...r.tables);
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
