#!/usr/bin/env node
// Output parity of two site builds: the Worker's _site/ against the Pages
// dist/. The baseline was Jekyll's output until Jekyll was retired (#79);
// tests.yml now compares the two targets of scripts/build-site.mjs.
//
//   node scripts/parity.mjs [--old _site] [--new dist] [--json report.json]
//
// Every file is accounted for:
//   - both trees must exist, hold files, share files, and each carry the
//     routes in REQUIRED_ROUTES — two empty trees are not "equal"
//   - static files must be byte-identical. That includes copied JSON and the
//     web manifest: a timestamp in published data (as_of, observed_at, …) is
//     content, never build noise. They are decoded only to name the line
//   - a file that is not valid UTF-8 is never normalised: its bytes differ
//   - rendered pages are normalised only at the places a build writes its own
//     time (listed at BUILD-TIME PLACES below) and must then be identical
//   - files present on one side only must each be on an explicit, explained
//     list — anything else fails
// When a file differs, the report names the first differing line, so a
// difference is a finding rather than a percentage.
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import crypto from "node:crypto";
import { isUtf8 } from "node:buffer";
import { MANIFEST } from "./publish-manifest.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const OLD = arg("--old", "_site"), NEW = arg("--new", "dist");

// The reviewed differences between the two file lists, and nothing else
// (#555). Both builds publish exactly what scripts/publish-manifest.json
// allows: the builds exclude docs/, SECRETS.md, threat_model.md,
// AUDIT.md, CHANGELOG.md and package(-lock).json in _config.yml, so none of
// them is "dropped on purpose" any more, and one reappearing in _site fails
// here as unexplained. A top-level entry only one build may publish is listed
// in the manifest's only_worker / only_pages.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const entry = (t) => new RegExp(`^${escape(t)}(/|$)`);
export const INTENTIONALLY_DROPPED = (MANIFEST.only_worker || []).map(entry);
export const INTENTIONALLY_ADDED = [
  /^release\.json$/,          // identifies the build to the canary; a baseline without a stamp is accepted
  ...(MANIFEST.only_pages || []).map(entry), // _worker.js, the Pages router
  /^_routes\.json$/, /^_headers$/, /^_redirects$/, // Pages platform files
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
const RENDERED = /\.(html|xml|txt)$/;              // written by both builds from templates
const TEXT = /\.(html|xml|txt|json|webmanifest)$/; // a difference is reported by line

// Present, and not empty, on both sides. A short list of routes and files
// both builds publish: without them a comparison says nothing about the site.
export const REQUIRED_ROUTES = [
  "index.html", "dashboard/index.html", "methodology/index.html", "pricing/index.html", "404.html",
  "robots.txt", "sitemap.xml", "feed.xml", "assets/favicon/site.webmanifest", "assets/data/protocols.json",
];

// ---- BUILD-TIME PLACES --------------------------------------------------
// Every template that writes site.time, and nothing else. A timestamp
// anywhere else (an evidence or release time in a page, any field of a copied
// JSON file) is compared as written.
//   1. the "Page rendered … UTC" footer and the ?v=<seconds> cache-buster,
//      in pages: normalise() below
//   2. <updated> in feed.xml and <lastmod> in sitemap.xml, only where the
//      value equals that tree's own build time (an audit's <lastmod> is its
//      publication date and is compared)
//   3. JSON rendered from a template: the named top-level fields of the named
//      files; every other byte of those files is compared
export const BUILD_TIME_ELEMENTS = { "feed.xml": ["updated"], "sitemap.xml": ["lastmod"] };
export const GENERATED_JSON_FIELDS = { "assets/data/protocols.json": ["generated_at"], "release.json": ["built_at"] };

const ISO = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:[+-]\d\d:\d\d|Z)`;

// A tree's build time is what its feed says: the feed's own <updated> (not an
// entry's) is site.time in both builds. No feed, no build time, nothing masked.
function buildTime(dir) {
  let feed;
  try { feed = fs.readFileSync(path.join(dir, "feed.xml"), "utf8"); } catch { return null; }
  const m = feed.replace(/<entry\b[\s\S]*?<\/entry>/g, "").match(new RegExp(`<updated>(${ISO})</updated>`));
  return m ? m[1] : null;
}

// Replaces the value of each named top-level field, when it is a timestamp,
// in the text as written (the first place that key holds that value), so
// formatting and every other field stay comparable.
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function maskJsonFields(s, fields) {
  let doc;
  try { doc = JSON.parse(s); } catch { return s; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return s;
  for (const k of fields) {
    const v = doc[k];
    if (typeof v !== "string" || !new RegExp(`^${ISO}$`).test(v)) continue;
    const m = new RegExp(`(${esc(JSON.stringify(k))}\\s*:\\s*)${esc(JSON.stringify(v))}`).exec(s);
    if (m) s = s.slice(0, m.index) + m[1] + `"<${k}>"` + s.slice(m.index + m[0].length);
  }
  return s;
}

// A build writes its own time into rendered files and the named JSON. Every
// other file is a copy: compared as bytes, never as decoded text.
const normalisable = (f) => RENDERED.test(f) || !!GENERATED_JSON_FIELDS[f];

// What is compared for a normalisable file that is not byte-identical.
function comparable(f, s, built) {
  if (GENERATED_JSON_FIELDS[f]) return maskJsonFields(s, GENERATED_JSON_FIELDS[f]);
  if (built) for (const el of BUILD_TIME_ELEMENTS[f] || []) s = s.split(`<${el}>${built}</${el}>`).join(`<${el}><BUILD></${el}>`);
  s = normalise(s);
  return f === "sitemap.xml" ? sitemapSet(s) : s;
}

// The only legitimate build-to-build differences in a rendered file.
export function normalise(s) {
  return s
    .replace(/([?&]v=)\d{9,}/g, "$1<T>")                                     // cache-buster from site.time
    .replace(/(Page rendered )\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "$1<RENDERED>")   // the footer's build time, nothing else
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

// Where two buffers first differ: the line, and that line on each side. Where
// both sides read the same (bytes that are not UTF-8, trimmed whitespace) the
// byte is named as well.
function byteDifference(file, x, y) {
  let at = 0;
  while (at < x.length && at < y.length && x[at] === y[at]) at++;
  const show = (buf) => {
    const start = at ? buf.lastIndexOf(10, at - 1) + 1 : 0, nl = buf.indexOf(10, at);
    return buf.subarray(start, nl < 0 ? buf.length : nl).toString("utf8").trim().slice(0, 160);
  };
  const hex = (buf) => (at < buf.length ? `0x${buf[at].toString(16).padStart(2, "0")}` : "<EOF>");
  let o = show(x), n = show(y);
  if (o === n) { o += ` (byte ${at}: ${hex(x)})`; n += ` (byte ${at}: ${hex(y)})`; }
  return { file, line: x.subarray(0, at).filter((c) => c === 10).length + 1, old: o, new: n };
}

export function compare(oldDir = OLD, newDir = NEW) {
  const a = new Set(files(oldDir)), b = new Set(files(newDir));
  const report = { problems: [], compared: 0, identical: 0, normalisedIdentical: 0, differing: [], onlyOld: [], onlyNew: [], droppedOk: [], addedOk: [] };
  const sides = [["old", oldDir, a], ["new", newDir, b]];
  for (const [side, dir, set] of sides) {
    if (!fs.existsSync(dir)) report.problems.push(`the ${side} tree ${dir} does not exist`);
    else if (!set.size) report.problems.push(`the ${side} tree ${dir} is empty`);
  }
  const builtOld = buildTime(oldDir), builtNew = buildTime(newDir);
  for (const f of a) {
    if (!b.has(f)) {
      (INTENTIONALLY_DROPPED.some((r) => r.test(f)) ? report.droppedOk : report.onlyOld).push(f);
      continue;
    }
    report.compared++;
    const x = fs.readFileSync(path.join(oldDir, f)), y = fs.readFileSync(path.join(newDir, f));
    if (sha(x) === sha(y)) { report.identical++; continue; }
    // Decoding turns every byte that is not UTF-8 into U+FFFD, so two
    // different files can decode to one string: only valid UTF-8 is normalised.
    if (TEXT.test(f) && !(normalisable(f) && isUtf8(x) && isUtf8(y))) {
      const d = byteDifference(f, x, y);
      if (normalisable(f)) d.note = "not valid UTF-8, so compared as bytes: nothing is normalised";
      report.differing.push(d);
    } else if (TEXT.test(f)) {
      const nx = comparable(f, x.toString("utf8"), builtOld), ny = comparable(f, y.toString("utf8"), builtNew);
      if (nx === ny) { report.normalisedIdentical++; continue; }
      const lx = nx.split("\n"), ly = ny.split("\n");
      let i = 0; while (i < Math.max(lx.length, ly.length) && lx[i] === ly[i]) i++;
      report.differing.push({ file: f, line: i + 1, old: (lx[i] ?? "<EOF>").trim().slice(0, 160), new: (ly[i] ?? "<EOF>").trim().slice(0, 160) });
    } else {
      report.differing.push({ file: f, line: 0, old: `sha256 ${sha(x).slice(0, 12)}`, new: `sha256 ${sha(y).slice(0, 12)}` });
    }
  }
  for (const f of b) if (!a.has(f)) (INTENTIONALLY_ADDED.some((r) => r.test(f)) ? report.addedOk : report.onlyNew).push(f);
  if (a.size && b.size) {
    if (!report.compared) report.problems.push("the two trees have no file in common");
    for (const f of REQUIRED_ROUTES) for (const [side, dir, set] of sides) {
      if (!set.has(f)) report.problems.push(`required route ${f} is missing from the ${side} tree`);
      else if (!fs.statSync(path.join(dir, f)).size) report.problems.push(`required route ${f} is empty in the ${side} tree`);
    }
  }
  report.ok = !report.problems.length && !report.differing.length && !report.onlyOld.length && !report.onlyNew.length;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const r = compare();
  console.log(`files compared:            ${r.compared}`);
  console.log(`byte-identical:            ${r.identical}`);
  console.log(`identical after normalise: ${r.normalisedIdentical}`);
  console.log(`differing:                 ${r.differing.length}`);
  console.log(`missing from new (unexplained): ${r.onlyOld.length}`);
  console.log(`extra in new (unexplained):     ${r.onlyNew.length}`);
  console.log(`dropped on purpose: ${r.droppedOk.join(", ") || "—"}`);
  console.log(`added on purpose:   ${r.addedOk.join(", ") || "—"}`);
  for (const p of r.problems) console.log(`PROBLEM ${p}`);
  for (const d of r.differing.slice(0, 40)) console.log(`\nDIFF ${d.file}:${d.line}${d.note ? ` (${d.note})` : ""}\n  old: ${d.old}\n  new: ${d.new}`);
  for (const f of r.onlyOld.slice(0, 40)) console.log(`MISSING ${f}`);
  for (const f of r.onlyNew.slice(0, 40)) console.log(`EXTRA   ${f}`);
  const out = arg("--json", "");
  if (out) fs.writeFileSync(out, JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
