#!/usr/bin/env node
// scripts/closure-register.mjs: programme closure register (Session 16 scope of #105, #546, #715, #843).
//
//   node scripts/closure-register.mjs                  check the register, print a summary
//   node scripts/closure-register.mjs --write          also regenerate docs/decisions/closure-register.md
//   node scripts/closure-register.mjs --states <file>  compare recorded states with a list of "number<TAB>open|closed" lines
//
// The state of a criterion is derived, never typed in. It is met only when every evidence class it needs is on
// file. One class never stands in for another: an emulated browser is not a device, a fixture is not a live
// provider, and a prepared card is not an owner decision. The register closes nothing and approves nothing.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const REGISTER_PATH = "docs/decisions/closure-register.json";
export const MATRIX_PATH = "docs/decisions/closure-register.md";
/** What a session can produce from this repository. */
export const REPO_CLASSES = Object.freeze({ record: "Repository record", fixture_test: "Fixture test", emulated_browser: "Emulated browser" });
/** What only a person, a device or a live system can produce. Each needs a dated record that says so. */
export const OUTSIDE_CLASSES = Object.freeze({
  owner_decision: "Owner decision", independent_human: "Independent human review", participants: "Participants or buyers",
  physical_device: "Physical device", assistive_technology: "Assistive technology", live_provider: "Live provider or production", legal_review: "Legal review",
});
export const CLASSES = Object.freeze({ ...REPO_CLASSES, ...OUTSIDE_CLASSES });
/** A blocker names a missing evidence class, unbuilt work, or another issue. */
export const BLOCKER_KINDS = Object.freeze([...Object.keys(CLASSES), "engineering", "dependency"]);
const filled = (v) => typeof v === "string" && v.trim().length > 0;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const missingClasses = (c) => c.needs.filter((k) => !c.have.some((h) => h.class === k));
export const isMet = (c) => c.needs.length > 0 && missingClasses(c).length === 0 && !(c.blockers || []).length;
export const openChildren = (i) => (i.children || []).filter((n) => !(i.closed_children || []).includes(n));
/** Scope the issue asks for that no criterion covers. It keeps the issue open even when every criterion is met. */
export const isClosable = (i) => i.criteria.length > 0 && i.criteria.every(isMet) && openChildren(i).length === 0 && !(i.scope_open || []).length;

/** `files.read(path)` returns the text or null. `lanes` maps a test file to its manifest lane. */
export function problems(reg, { read, lanes = {}, today = null }) {
  const out = [];
  const bad = (where, what) => out.push(`${where}: ${what}`);
  const expected = [...(reg.assigned || [])].sort((a, b) => a - b), seen = reg.issues.map((i) => i.issue);
  if (JSON.stringify([...seen].sort((a, b) => a - b)) !== JSON.stringify(expected)) bad("register", "issues do not match the assigned list exactly once each");
  if (!DATE.test(reg.as_of || "")) bad("register", "as_of is not a date");
  for (const i of reg.issues) {
    const at = `#${i.issue}`;
    if (!["open", "closed"].includes(i.github_state)) bad(at, "unknown GitHub state");
    if (!i.criteria.length) bad(at, "no acceptance criterion");
    for (const n of i.closed_children || []) if (!(i.children || []).includes(n)) bad(at, `closed child #${n} is not a child`);
    if (i.github_state === "closed" && !isClosable(i)) bad(at, "closed on GitHub, but the register does not support closure");
    for (const s of i.scope_open || []) for (const f of ["missing", "owner", "next"]) if (!filled(s[f])) bad(at, `open scope has no ${f}`);
    i.criteria.forEach((c, k) => {
      const w = `${at} criterion ${c.n}`;
      if (c.n !== k + 1) bad(w, "criteria are not numbered in order");
      if (!filled(c.text)) bad(w, "no text");
      if (!c.needs.length) bad(w, "names no evidence it needs");
      for (const k2 of c.needs) if (!CLASSES[k2]) bad(w, `unknown evidence class ${k2}`);
      for (const h of c.have) {
        if (!CLASSES[h.class]) { bad(w, `unknown evidence class ${h.class}`); continue; }
        const text = filled(h.ref) ? read(h.ref) : null;
        if (text === null) { bad(w, `evidence file not found: ${h.ref}`); continue; }
        if (h.class === "fixture_test" && !lanes[h.ref]) bad(w, `${h.ref} is not a test in test/manifest.json`);
        if (OUTSIDE_CLASSES[h.class]) {
          if (!DATE.test(h.date || "") || (today && h.date > today)) bad(w, `${h.class} evidence needs a past date`);
          else if (!text.includes(h.date)) bad(w, `${h.ref} does not carry the date ${h.date}`);
          if (!filled(h.quote) || !text.includes(h.quote)) bad(w, `${h.ref} does not contain the quoted ${h.class} record`);
        }
      }
      const kinds = (c.blockers || []).map((b) => b.kind);
      for (const k3 of missingClasses(c)) if (!kinds.includes(k3) && !kinds.some((x) => (x === "engineering" || x === "dependency") && REPO_CLASSES[k3])) bad(w, `missing ${k3} has no blocker`);
      for (const b of c.blockers || []) {
        if (!BLOCKER_KINDS.includes(b.kind)) bad(w, `unknown blocker kind ${b.kind}`);
        if (CLASSES[b.kind] && c.have.some((h) => h.class === b.kind) && !b.partial) bad(w, `${b.kind} is both on file and blocking; mark the blocker partial and say what is missing`);
        for (const f of ["missing", "owner", "next"]) if (!filled(b[f])) bad(w, `blocker ${b.kind} has no ${f}`);
      }
    });
  }
  return out;
}

export function summary(reg) {
  const cs = reg.issues.flatMap((i) => i.criteria);
  const blockers = {};
  for (const c of cs) for (const k of new Set((c.blockers || []).map((b) => b.kind))) blockers[k] = (blockers[k] || 0) + 1;
  return { issues: reg.issues.length, criteria: cs.length, met: cs.filter(isMet).length, closable: reg.issues.filter((i) => i.github_state === "open" && isClosable(i)).map((i) => i.issue), closed: reg.issues.filter((i) => i.github_state === "closed").map((i) => i.issue), blockers };
}

/** Differences between recorded states and a map of issue number to open or closed. An unlisted issue is a difference. */
export function stateDrift(reg, states) {
  const out = [];
  for (const i of reg.issues) {
    if (states.get(i.issue) !== i.github_state) out.push(`#${i.issue}: recorded ${i.github_state}, now ${states.get(i.issue) ?? "not listed"}`);
    for (const n of i.children || []) {
      const was = (i.closed_children || []).includes(n) ? "closed" : "open", now = states.get(n);
      if (now !== was) out.push(`#${i.issue} child #${n}: recorded ${was}, now ${now ?? "not listed"}`);
    }
  }
  return out;
}

const cell = (s) => String(s).replace(/[\\|]/g, "\\$&").replace(/\n/g, " ");
export function renderMatrix(reg, lanes = {}) {
  const s = summary(reg);
  const kinds = { ...CLASSES, engineering: "Unbuilt work", dependency: "Another issue" };
  const L = [
    "# Programme closure register", "",
    `Generated from [\`closure-register.json\`](closure-register.json) by \`node scripts/closure-register.mjs --write\`. Do not edit by hand. States as of ${reg.as_of}, against \`main\` at \`${reg.main}\` plus the pull request that adds this file.`, "",
    "This register closes nothing and approves nothing. A criterion is met only when every kind of evidence it needs is on file. Scope that no criterion covers is listed separately and keeps its issue open. An emulated browser never counts as a device, and a prepared card never counts as a decision.", "",
    `**${s.met} of ${s.criteria} criteria are met across ${s.issues} issues.** ${s.closable.length ? `Ready to close: ${s.closable.map((n) => `#${n}`).join(", ")}.` : "No open issue is ready to close."}${s.closed.length ? ` Closed: ${s.closed.map((n) => `#${n}`).join(", ")}.` : ""}`, "",
    "## What is blocking, by kind", "", "| Kind | Criteria waiting |", "|---|---|",
    ...Object.keys(kinds).filter((k) => s.blockers[k]).sort((a, b) => s.blockers[b] - s.blockers[a]).map((k) => `| ${kinds[k]} | ${s.blockers[k]} |`), "",
    "## Issues", "", "| Issue | Criteria met | Open children | Status |", "|---|---|---|---|",
    ...reg.issues.map((i) => `| [#${i.issue}](https://github.com/DeFiScoring/website/issues/${i.issue}) ${cell(i.title)} | ${i.criteria.filter(isMet).length} of ${i.criteria.length} | ${i.children ? `${openChildren(i).length} of ${i.children.length}` : "none listed"} | ${i.github_state === "closed" ? "Closed" : isClosable(i) ? "Ready to close" : i.criteria.every(isMet) && (i.scope_open || []).length ? "Open: criteria met, scope left" : "Open"} |`), "",
    "## Evidence by criterion", "",
  ];
  for (const i of reg.issues) {
    L.push(`### #${i.issue} ${i.title}`, "");
    if (i.note) L.push(i.note, "");
    for (const o of i.scope_open || []) L.push(`**Open scope, not covered by a criterion:** ${o.missing} *Owner: ${o.owner}.* Next: ${o.next}`, "");
    L.push("| # | Criterion | On file | Still missing |", "|---|---|---|---|");
    for (const c of i.criteria) {
      const have = c.have.map((h) => `${CLASSES[h.class]}: \`${h.ref}\`${h.class === "fixture_test" && lanes[h.ref] === "deferred" ? " (not in `npm test` yet)" : ""}${h.date ? ` (${h.date})` : ""}`).join("<br>") || "Nothing";
      const miss = (c.blockers || []).map((b) => `**${kinds[b.kind]}:** ${b.missing} *Owner: ${b.owner}.* Next: ${b.next}`).join("<br>") || "Nothing. Met.";
      L.push(`| ${c.n} | ${cell(c.text)} | ${cell(have)} | ${cell(miss)} |`);
    }
    L.push("");
  }
  return L.join("\n");
}

export function load(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "test/manifest.json"), "utf8"));
  return {
    reg: JSON.parse(fs.readFileSync(path.join(root, REGISTER_PATH), "utf8")),
    lanes: Object.fromEntries(manifest.entries.map((e) => [e.file, e.lane])),
    read: (p) => { const f = path.resolve(root, p); return f.startsWith(path.resolve(root) + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f, "utf8") : null; },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(process.argv[1]), "..");
  const { reg, lanes, read } = load(root);
  const found = problems(reg, { read, lanes, today: new Date().toISOString().slice(0, 10) });
  for (const p of found) console.log(`PROBLEM  ${p}`);
  const at = process.argv.indexOf("--states");
  if (at > 0) {
    const states = new Map(fs.readFileSync(process.argv[at + 1], "utf8").trim().split("\n").map((l) => l.split("\t")).map(([n, s]) => [Number(n), s]));
    const drift = stateDrift(reg, states);
    for (const d of drift) console.log(`DRIFT    ${d}`);
    if (drift.length) process.exitCode = 1;
  }
  if (process.argv.includes("--write") && !found.length) fs.writeFileSync(path.join(root, MATRIX_PATH), renderMatrix(reg, lanes));
  console.log(JSON.stringify(summary(reg), null, 2));
  if (found.length) process.exitCode = 1;
}
