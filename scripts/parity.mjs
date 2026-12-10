#!/usr/bin/env node
// Old-vs-new output parity: Jekyll's _site/ (the baseline) against dist/.
//
//   node scripts/parity.mjs [--old _site] [--new dist] [--json report.json]
//
// Every file is accounted for:
//   - static files must be byte-identical
//   - generated pages are normalised for the two things that legitimately
//     differ between any two builds (the build timestamp, and the ?v=<time>
//     cache-buster derived from it) and must then be identical
//   - files present on one side only must each be on an explicit, explained
//     list — anything else fails
// When a page differs, the report names the first differing line, so a
// difference is a finding rather than a percentage.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const OLD = arg("--old", "_site"), NEW = arg("--new", "dist");

// Removed on purpose: each was public only because Jekyll publishes any file
// without front matter.
export const INTENTIONALLY_DROPPED = [
  /^docs\//, /^SECRETS\.md$/, /^threat_model\.md$/, /^AUDIT\.md$/, /^CHANGELOG\.md$/,
  /^package(-lock)?\.json$/,
];
// New on purpose.
export const INTENTIONALLY_ADDED = [
  /^release\.json$/,          // identifies the build to the canary
  /^_worker\.js$/, /^_routes\.json$/, /^_headers$/, /^_redirects$/, // Pages platform files
];

function files(dir, rel = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...files(path.join(dir, e.name), r));
    else out.push(r);
  }
  return out;
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const GENERATED = /\.(html|xml|txt|json|webmanifest)$/;

// The only legitimate build-to-build differences.
export function normalise(s) {
  return s
    .replace(/([?&]v=)\d{9,}/g, "$1<T>")                                     // cache-buster from site.time
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(\+00:00|Z)/g, "<ISO>")  // build timestamps
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "<RENDERED>")                       // "Page rendered … UTC" footer
    .replace(/<generator[^>]*>[^<]*<\/generator>/g, "")                     // jekyll-feed's generator tag
    // Rouge's syntax-highlight token spans. No stylesheet targets them, so
    // they rendered as plain text; the new build emits the same wrappers
    // without the token spans. Only spans INSIDE a highlight <pre> are dropped.
    .replace(/(<pre class="highlight"><code>)([\s\S]*?)(<\/code><\/pre>)/g,
      (_, a, body, c) => a + body.replace(/<\/?span[^>]*>/g, "") + c)
    // Ruby keeps a YAML float through jsonify (0.0); JavaScript cannot (0).
    // Identical once parsed. Only applied inside <script> blocks.
    .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\b[^>]*>)/gi,
      (_, a, body, c) => a + body.replace(/(:\s*-?\d+)\.0\b(?!\d)/g, "$1") + c)
    // Formatting whitespace: kramdown indents output inside an HTML block and
    // keeps blank lines; markdown-it does neither. Outside <pre>, <textarea>
    // and <script>, a whitespace run that contains a newline renders exactly
    // like a single newline, so collapsing it changes nothing a reader sees.
    .split(/(<(pre|textarea|script)\b[\s\S]*?<\/\2>)/)
    .map((part, i) => (i % 3 === 0
      ? part.replace(/[ \t]*\n\s*/g, "\n")
        // Spaces right before a block-level closing tag are trailing
        // whitespace in that block, which CSS never renders.
        .replace(/>[ \t]+(<\/(?:div|pre|li|ul|ol|table|thead|tbody|tr|td|th|p|section|article|h[1-6])>)/g, ">$1")
        // Void elements: kramdown re-serialises author-written <br> as <br />.
        // An HTML parser reads both identically.
        .replace(/<(br|hr|img|input|meta|link|source|wbr)\b([^>]*?)\s*\/?>/g, "<$1$2>")
      : i % 3 === 1 ? part : ""))
    .join("");
}

// Jekyll orders site.pages by Dir.entries, which is filesystem order, so the
// baseline sitemap's order is not stable even between two Jekyll builds.
// Compared as a set of <url> entries.
function sitemapSet(s) {
  return (s.match(/<url>[\s\S]*?<\/url>/g) || []).map((u) => u.replace(/\s+/g, " ").trim()).sort().join("\n");
}

export function compare(oldDir = OLD, newDir = NEW) {
  const a = new Set(files(oldDir)), b = new Set(files(newDir));
  const report = { identical: 0, normalisedIdentical: 0, differing: [], onlyOld: [], onlyNew: [], droppedOk: [], addedOk: [] };
  for (const f of a) {
    if (!b.has(f)) {
      (INTENTIONALLY_DROPPED.some((r) => r.test(f)) ? report.droppedOk : report.onlyOld).push(f);
      continue;
    }
    const x = fs.readFileSync(path.join(oldDir, f)), y = fs.readFileSync(path.join(newDir, f));
    if (sha(x) === sha(y)) { report.identical++; continue; }
    if (GENERATED.test(f)) {
      let nx = normalise(x.toString("utf8")), ny = normalise(y.toString("utf8"));
      if (f === "sitemap.xml") { nx = sitemapSet(nx); ny = sitemapSet(ny); }
      if (nx === ny) { report.normalisedIdentical++; continue; }
      const lx = nx.split("\n"), ly = ny.split("\n");
      let i = 0; while (i < Math.max(lx.length, ly.length) && lx[i] === ly[i]) i++;
      report.differing.push({ file: f, line: i + 1, old: (lx[i] ?? "<EOF>").trim().slice(0, 160), new: (ly[i] ?? "<EOF>").trim().slice(0, 160) });
    } else {
      report.differing.push({ file: f, line: 0, old: `sha256 ${sha(x).slice(0, 12)}`, new: `sha256 ${sha(y).slice(0, 12)}` });
    }
  }
  for (const f of b) if (!a.has(f)) (INTENTIONALLY_ADDED.some((r) => r.test(f)) ? report.addedOk : report.onlyNew).push(f);
  report.ok = !report.differing.length && !report.onlyOld.length && !report.onlyNew.length;
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = compare();
  console.log(`byte-identical:            ${r.identical}`);
  console.log(`identical after normalise: ${r.normalisedIdentical}`);
  console.log(`differing:                 ${r.differing.length}`);
  console.log(`missing from new (unexplained): ${r.onlyOld.length}`);
  console.log(`extra in new (unexplained):     ${r.onlyNew.length}`);
  console.log(`dropped on purpose: ${r.droppedOk.join(", ") || "—"}`);
  console.log(`added on purpose:   ${r.addedOk.join(", ") || "—"}`);
  for (const d of r.differing.slice(0, 40)) console.log(`\nDIFF ${d.file}:${d.line}\n  old: ${d.old}\n  new: ${d.new}`);
  for (const f of r.onlyOld.slice(0, 40)) console.log(`MISSING ${f}`);
  for (const f of r.onlyNew.slice(0, 40)) console.log(`EXTRA   ${f}`);
  const out = arg("--json", "");
  if (out) fs.writeFileSync(out, JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
