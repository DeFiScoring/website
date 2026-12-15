#!/usr/bin/env node
// Claims lint (#540): every claim-class phrase in the published output needs
// a current row in the claims register (docs/claims/register.json).
//
// It reads the built site (dist/, from scripts/build-site.mjs), so it sees
// what is actually published: pages, layouts and includes after rendering,
// <meta> keywords and descriptions, JSON-LD blocks, _data rendered into pages,
// feed.xml, and every customer-facing script and data file under assets/.
// Admin pages and admin scripts are out of scope (#540: "non-admin scripts").
//
// Deterministic and offline. Policy: docs/claims/policy.md.
//
//   node scripts/claims-lint.mjs [dir=dist] [--today YYYY-MM-DD] [--json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTER_SCHEMA = "claims-register/1";

// One pattern per claim class (#540 scope). Each is deliberately narrow: a
// class phrase, not a topic. A hit with no current register row fails.
export const CLASSES = Object.freeze({
  immediacy: /\b(?:real[- ]?time|instant(?:ly)?|live (?:data|prices?|tvl|feeds?|monitoring|updates?))\b(?![-\w])/gi,
  probability: /\b(?:probability of (?:loss|default)|default probability|likelihood of (?:loss|default)|chance of default|probability of liquidation)\b/gi,
  credit_rating: /\b(?:FICO|credit[- ]ratings?|creditworth(?:y|iness))\b/gi,
  ai_quality: /\b(?:AI[- ](?:powered|driven|verified|audited|graded)|powered by AI)\b/gi,
  grade_audit: /\b(?:institutional[- ]grade|bank[- ]grade|audited)\b/gi,
  compliance: /\b(?:(?:MiCA|SEC|GDPR|regulatory)[- ]compliant|compliance (?:grade|score|rating|certified)|regulator[- ]approved|fully compliant)\b/gi,
  coverage: /\b(?:(?:supports?|covers?|across) (?:all|every) (?:chains?|protocols?|tokens?|assets?)|complete coverage|full coverage)\b/gi,
  customer_count: /\b\d{1,3}(?:,\d{3})*(?:\.\d+)?[kKmM]?\+? (?:customers|users|teams|clients|wallets scored)\b/g,
  uptime: /\b(?:uptime|99\.9+ ?%)/gi,
  // #545: until the wallet-name decision, no new lending, underwriting or
  // consumer-score use claim.
  lending_use: /\b(?:underwrit(?:e|es|ing)|lenders? pricing risk|credit decisions?|loan (?:eligibility|approval)|consumer credit score)\b/gi,
  certification: /\b(?:SOC ?2|ISO ?27001|penetration[- ]tested|certified)\b/gi,
});

const TEXT_EXT = /\.(?:html|js|json|xml|txt|md)$/;
// Admin surfaces are excluded by #540. _worker.js is the Pages router bundle
// (server code, never shown to a reader).
const SKIP = [/^admin\//, /^assets\/js\/admin-/, /^_worker\.js$/, /^release\.json$/];

/** Published text files under dir, derived from the tree (no fixed list). */
export function publishedFiles(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
    .filter((rel) => TEXT_EXT.test(rel) && !SKIP.some((re) => re.test(rel)))
    .sort();
}

/** Where in a file a hit sits: jsonld, meta, script, data or page. */
export function contextOf(text, index, rel) {
  if (rel.endsWith(".js")) return "script";
  if (rel.endsWith(".json")) return "data";
  const before = text.slice(0, index);
  const ld = before.lastIndexOf('application/ld+json');
  if (ld >= 0 && before.indexOf("</script>", ld) < 0) return "jsonld";
  const tag = before.lastIndexOf("<");
  if (tag >= 0 && before.indexOf(">", tag) < 0 && /^<meta\b/i.test(before.slice(tag))) return "meta";
  if (rel.endsWith(".xml")) return "feed";
  return "page";
}

export function scanText(text, rel) {
  const hits = [];
  for (const [cls, re] of Object.entries(CLASSES)) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const line = text.slice(0, m.index).split("\n").length;
      hits.push({ file: rel, line, class: cls, text: m[0], context: contextOf(text, m.index, rel) });
    }
  }
  return hits;
}

function globRe(g) {
  const s = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp("^" + s + "$");
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Problems with the register itself (shape, reasons, expiries). */
export function registerProblems(reg) {
  const p = [];
  if (!reg || reg.schema !== REGISTER_SCHEMA) return [`register schema must be ${REGISTER_SCHEMA}`];
  const ids = new Set();
  for (const r of reg.rows || []) {
    const w = `row ${r.id ?? "(no id)"}`;
    if (!r.id || ids.has(r.id)) p.push(`${w}: missing or duplicate id`);
    ids.add(r.id);
    if (!Object.hasOwn(CLASSES, r.class)) p.push(`${w}: unknown class ${r.class}`);
    try { new RegExp(r.phrase, "i"); } catch { p.push(`${w}: phrase is not a valid pattern`); }
    if (!Array.isArray(r.surfaces) || !r.surfaces.length) p.push(`${w}: no allowed surfaces`);
    if (!["registered", "exception", "retired"].includes(r.status)) p.push(`${w}: status ${r.status}`);
    if (!DATE.test(r.review_by || "")) p.push(`${w}: no review_by date`);
    if (!r.reason || !String(r.reason).trim()) p.push(`${w}: no reason`);
    if (r.status === "registered" && !(r.evidence && r.evidence.kind && r.evidence.ref)) p.push(`${w}: registered without an evidence link`);
    if (r.status === "exception" && !DATE.test(r.expires || "")) p.push(`${w}: exception without an expiry`);
  }
  return p;
}

/** The row that covers a hit on `today`, or why none does. */
export function coverOf(hit, reg, today) {
  let why = "unregistered", rank = 0;
  const note = (r, w) => { if (r >= rank) { rank = r; why = w; } };
  for (const r of reg.rows || []) {
    if (r.class !== hit.class || r.status === "retired") continue;
    if (!new RegExp(`^(?:${r.phrase})$`, "i").test(hit.text)) continue;
    if (!r.surfaces.some((g) => globRe(g).test(hit.file))) { note(1, `row ${r.id} does not allow ${hit.file}`); continue; }
    if (r.contexts && !r.contexts.includes(hit.context)) { note(1, `row ${r.id} does not allow context ${hit.context}`); continue; }
    if (r.review_by < today) { note(2, `row ${r.id} evidence past review date ${r.review_by}`); continue; }
    if (r.status === "exception" && r.expires < today) { note(2, `row ${r.id} exception expired ${r.expires}`); continue; }
    return { ok: true, row: r.id };
  }
  return { ok: false, why };
}

export function lint(files, reg, today) {
  const problems = registerProblems(reg);
  const hits = [];
  for (const [rel, text] of files) for (const h of scanText(text, rel)) hits.push({ ...h, ...coverOf(h, reg, today) });
  const used = new Set(hits.filter((h) => h.ok).map((h) => h.row));
  const unused = (reg?.rows || []).filter((r) => r.status !== "retired" && !used.has(r.id)).map((r) => r.id);
  return { problems, hits, failures: hits.filter((h) => !h.ok), unused };
}

export function lintTree(dir, reg, today) {
  const files = publishedFiles(dir).map((rel) => [rel, fs.readFileSync(path.join(dir, rel), "utf8")]);
  return { ...lint(files, reg, today), files: files.length };
}

export function loadRegister(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "docs/claims/register.json"), "utf8"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--today");
  const today = ti >= 0 ? args[ti + 1] : new Date().toISOString().slice(0, 10);
  const dir = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--today") || "dist";
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const r = lintTree(path.resolve(dir), loadRegister(root), today);
  if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    for (const p of r.problems) console.log("REGISTER  " + p);
    for (const h of r.failures) console.log(`FAIL  ${h.file}:${h.line} [${h.class}/${h.context}] "${h.text}": ${h.why}`);
    console.log(`${r.files} files, ${r.hits.length} hits, ${r.failures.length} failing, ${r.problems.length} register problems, unused rows: ${r.unused.join(", ") || "none"}`);
  }
  process.exitCode = r.failures.length || r.problems.length ? 1 : 0;
}
