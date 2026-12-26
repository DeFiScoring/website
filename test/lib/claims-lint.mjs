// test/lib/claims-lint.mjs: the claims register lint (#540). PROPOSED, pending
// owner approval of docs/claims-policy.md.
//
//   publishedFiles(root)               → derived list of files the site publishes
//   findHits(text, classes)            → [{ class, match, line }]
//   lintRegister(register, files, read, { today }) → { problems, hits, coverage }
//
// A hit is one match of a class pattern. Every hit must be covered by a
// register entry with the same class, file and matched text (case-insensitive),
// and each entry's `count` must equal the hits it covers, so that the count
// can only be lowered on purpose. Entries past `review_by` fail. Exemptions
// (pending_decision, reword_proposed) need a reason, a decision issue and an
// expiry no more than 120 days after `added`.
import fs from "node:fs";
import path from "node:path";

export const DISPOSITIONS = Object.freeze({
  evidenced: "the claim is true and an evidence record (test, measurement or decision) proves it",
  descriptive: "not a claim about the service: a data-status label, a negation, a code comment, a third party's own name or terms",
  pending_decision: "exemption: an owner decision is open (named issue); expires",
  reword_proposed: "exemption: the text should change; the proposed wording is recorded; expires",
});
const EXEMPT = new Set(["pending_decision", "reword_proposed"]);
const MAX_EXEMPTION_DAYS = 120;
const DAY = 86400_000;

/** _config.yml `exclude:` entries, read line by line (comments inside the block are skipped). */
export function configExcludes(root) {
  const lines = fs.readFileSync(path.join(root, "_config.yml"), "utf8").split("\n");
  const start = lines.indexOf("exclude:");
  const out = new Set();
  if (start < 0) return out;
  for (let i = start + 1; i < lines.length && /^(\s|$)/.test(lines[i]); i++) {
    const m = /^\s+-\s*["']?([^"'#]+?)["']?\s*$/.exec(lines[i]);
    if (m) out.add(m[1].replace(/\/$/, ""));
  }
  return out;
}

// Not customer-facing, or not text: the admin console, vendored and
// minified code, and binary-ish asset data (icon font maps, images). Changelog
// notes are the parts of CHANGELOG.md, which the site build leaves out.
const NOT_COPY = [/^_changelog\//, /^admin\//, /^assets\/js\/admin[^/]*\.js$/, /^assets\/vendor\//, /\.min\.js$/, /^assets\/type\//];
const TEXT = /\.(md|html|yml|yaml|js|json|xml|txt)$/;

/** Every published page, layout, include, data file and non-admin script. */
export function publishedFiles(root) {
  const ex = configExcludes(root);
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      // test-dist-*: another suite's build, which can appear and vanish during this walk.
      if (e.name.startsWith(".") || e.name === "_site" || e.name === "node_modules" || /^test-dist-/.test(e.name)) continue;
      const rel = dir === "." ? e.name : `${dir}/${e.name}`;
      if ([...ex].some((x) => rel === x || rel.startsWith(x + "/"))) continue;
      if (e.isDirectory()) walk(rel);
      else if (TEXT.test(e.name) && !NOT_COPY.some((re) => re.test(rel))) files.push(rel);
    }
  };
  walk(".");
  return files.sort();
}

export function compileClasses(classes) {
  return Object.fromEntries(Object.entries(classes).map(([k, c]) => [k, new RegExp(c.pattern, c.flags ?? "gi")]));
}

export function findHits(text, compiled) {
  const hits = [];
  const lines = text.split("\n");
  lines.forEach((l, i) => {
    // The tail of the previous line is lookbehind context only, so a negation
    // wrapped onto the line before ("It does not\nstate a probability of
    // default") is seen. A match must start on this line to count.
    const prefix = i > 0 ? lines[i - 1].trim().slice(-60) + " " : "";
    const s = prefix + l;
    for (const [cls, re] of Object.entries(compiled)) {
      re.lastIndex = 0;
      for (const m of s.matchAll(re)) if (m.index >= prefix.length) hits.push({ class: cls, match: m[0], line: i + 1 });
    }
  });
  return hits;
}

/**
 * register: docs/claims-register.json. files: relative paths. read(file) → text.
 * today: "YYYY-MM-DD". Returns problems as strings, so a failing check prints them.
 */
export function lintRegister(register, files, read, { today }) {
  const problems = [];
  const classes = register.classes || {};
  const compiled = compileClasses(classes);
  const t = Date.parse(today + "T00:00:00Z");
  const ids = new Set();

  for (const e of register.entries || []) {
    const where = `${e.id ?? "?"} (${e.file}: "${e.match}")`;
    if (!e.id || ids.has(e.id)) problems.push(`entry id missing or repeated: ${where}`);
    ids.add(e.id);
    if (!classes[e.class]) problems.push(`unknown class "${e.class}": ${where}`);
    if (!DISPOSITIONS[e.disposition]) problems.push(`unknown disposition "${e.disposition}": ${where}`);
    if (!Number.isInteger(e.count) || e.count < 1) problems.push(`count must be a positive integer: ${where}`);
    if (typeof e.reason !== "string" || e.reason.trim().length < 10) problems.push(`reason missing: ${where}`);
    const due = Date.parse(e.review_by + "T00:00:00Z");
    if (!Number.isFinite(due)) problems.push(`review_by missing: ${where}`);
    else if (due < t) problems.push(`review date passed (${e.review_by}): ${where}`);
    if (e.disposition === "evidenced" && !(typeof e.evidence === "string" && e.evidence)) problems.push(`evidenced entry has no evidence link: ${where}`);
    if (EXEMPT.has(e.disposition)) {
      if (!/^#\d+$/.test(e.decision ?? "")) problems.push(`exemption has no decision issue: ${where}`);
      const added = Date.parse((e.added ?? "") + "T00:00:00Z");
      if (!Number.isFinite(added)) problems.push(`exemption has no added date: ${where}`);
      else if (Number.isFinite(due) && due - added > MAX_EXEMPTION_DAYS * DAY) problems.push(`exemption longer than ${MAX_EXEMPTION_DAYS} days: ${where}`);
    }
    if (e.disposition === "reword_proposed" && !(typeof e.proposed === "string" && e.proposed)) problems.push(`reword_proposed entry has no proposed text: ${where}`);
  }

  const key = (cls, file, match) => `${cls}\u0000${file}\u0000${match.toLowerCase()}`;
  const covered = new Map();
  for (const e of register.entries || []) covered.set(key(e.class, e.file, e.match), { entry: e, seen: 0 });
  const hits = [];
  for (const f of files) {
    for (const h of findHits(read(f), compiled)) {
      hits.push({ file: f, ...h });
      const c = covered.get(key(h.class, f, h.match));
      if (!c) problems.push(`unregistered ${h.class} claim "${h.match}" at ${f}:${h.line}`);
      else c.seen++;
    }
  }
  for (const { entry: e, seen } of covered.values()) {
    if (seen !== e.count) problems.push(`${e.id}: registered count ${e.count}, found ${seen} (${e.file}: "${e.match}")${seen < e.count ? "; lower the count or retire the entry" : ""}`);
  }
  return { problems, hits };
}
