#!/usr/bin/env node
// scripts/research-evidence.mjs — the research evidence register (#821).
//
// One row per study, operational test or product experiment. A row's
// evidence status is what has been shown, never what an issue closure or a
// document date suggests. The register stores opaque references only: study
// text held in a restricted catalogue is named by its id (`restricted_ref`),
// never copied here.
//
//   node scripts/research-evidence.mjs            validate, print the summary
//   node scripts/research-evidence.mjs --gaps     print the gap list (markdown)
//   node scripts/research-evidence.mjs --write    rewrite docs/research-evidence/gaps.md
//
// Exit 1 when the register breaks a rule; each problem names the row and rule.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTER = path.join(ROOT, "docs/research-evidence/register.json");
export const GAPS = path.join(ROOT, "docs/research-evidence/gaps.md");

// Evidence statuses, weakest first. `measured` statuses carry a result that a
// public claim may rest on, so they need the full measure record.
export const STATUSES = ["planned", "simulated", "reproduced", "independently_checked", "blocked", "withdrawn", "externally_permitted"];
export const MEASURED = new Set(["reproduced", "independently_checked", "externally_permitted"]);
export const CLASSES = ["research", "operational", "product_experiment", "production_claim"];
export const MAPPINGS = ["implementation", "existing_issue", "overlap", "deferred"];
export const MEASURE_FIELDS = ["fixture_or_cohort", "version", "population", "uncertainty", "reviewer", "result", "source_revision"];
export const ROW_FIELDS = ["id", "question", "ticket", "mapping", "mapping_note", "class", "status", "data_cutoff", "owner_role",
  "permitted_claim", "required_review", "release_gate", "due", "exclusion", "unresolved_decision", "superseded_by", "source_revision"];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISSUE_ONLY = /^(#\d+|https?:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/\d+)$/;
const PERSONAL = /@|\b(mr|ms|mrs|dr)\.?\s/i;

/**
 * Check a register; returns a list of { id, rule, detail }. Empty means valid.
 * Rules:
 *  - every field present; enums from the lists above; ids unique.
 *  - mapping: a ticket list for implementation/existing_issue/overlap, a note
 *    for overlap and deferred (the reason).
 *  - a measured status needs a complete measure; its fixture_or_cohort is a
 *    fixture or cohort, not an issue reference or a date (no row passes from
 *    an issue closure or a document date).
 *  - simulated needs at least a fixture.
 *  - independently_checked: the reviewer is neither the owner role nor the
 *    measure's author role (a conflicted reviewer fails).
 *  - a measure taken at another source revision than the row's reopens the
 *    row: it may not keep a measured status or a permitted claim.
 *  - superseded_by names an existing row; a superseded row carries no
 *    permitted claim and no other row's claim may rest on it.
 *  - a permitted claim needs a measured status that is not superseded.
 *  - roles, not people: owner_role, required_review and reviewer carry no
 *    address or personal title.
 */
export function validate(reg) {
  const out = [];
  const bad = (id, rule, detail) => out.push({ id, rule, detail });
  if (!reg || !Array.isArray(reg.rows)) return [{ id: "-", rule: "shape", detail: "rows[] missing" }];
  const byId = new Map();
  for (const r of reg.rows) {
    if (byId.has(r.id)) bad(r.id, "duplicate-id");
    byId.set(r.id, r);
  }
  for (const r of reg.rows) {
    const id = r.id || "?";
    for (const f of ROW_FIELDS) if (!(f in r)) bad(id, "field-missing", f);
    if (!STATUSES.includes(r.status)) bad(id, "status-unknown", r.status);
    if (!CLASSES.includes(r.class)) bad(id, "class-unknown", r.class);
    if (!MAPPINGS.includes(r.mapping)) bad(id, "mapping-unknown", r.mapping);
    if (r.mapping !== "deferred" && !(Array.isArray(r.ticket) && r.ticket.length && r.ticket.every((t) => /^#\d+$/.test(t))))
      bad(id, "ticket-missing", "implementation, existing_issue and overlap rows name their issues as #n");
    if ((r.mapping === "overlap" || r.mapping === "deferred") && !(typeof r.mapping_note === "string" && r.mapping_note.trim()))
      bad(id, "mapping-unreasoned", `${r.mapping} needs a mapping_note`);
    for (const f of ["data_cutoff", "due"]) if (r[f] != null && !DATE.test(r[f])) bad(id, "date-format", f);
    for (const f of ["owner_role", "required_review"]) if (typeof r[f] !== "string" || !r[f].trim() || PERSONAL.test(r[f])) bad(id, "role-not-person", f);

    const m = r.measure;
    if (MEASURED.has(r.status)) {
      if (!m) bad(id, "measure-missing", r.status);
      else {
        for (const f of MEASURE_FIELDS) if (m[f] == null || m[f] === "") bad(id, "measure-incomplete", f);
        const fc = String(m.fixture_or_cohort || "");
        if (ISSUE_ONLY.test(fc.trim()) || DATE.test(fc.trim())) bad(id, "evidence-not-measured", "an issue reference or a date is not a fixture or cohort");
        if (m.reviewer && PERSONAL.test(m.reviewer)) bad(id, "role-not-person", "measure.reviewer");
      }
    }
    if (r.status === "simulated" && !(m && m.fixture_or_cohort)) bad(id, "fixture-missing", "simulated needs a fixture");
    if (r.status === "independently_checked" && m) {
      if (m.reviewer && (m.reviewer === r.owner_role || m.reviewer === m.author_role)) bad(id, "reviewer-conflicted", m.reviewer);
    }
    const reopened = m && m.source_revision && r.source_revision && m.source_revision !== r.source_revision;
    if (reopened && (MEASURED.has(r.status) || r.permitted_claim)) bad(id, "reopened", `measured at ${m.source_revision}, source now ${r.source_revision}`);

    if (r.superseded_by != null) {
      if (!byId.has(r.superseded_by)) bad(id, "superseded-by-unknown", r.superseded_by);
      if (r.permitted_claim) bad(id, "claim-on-superseded", "a superseded row permits no claim");
    }
    if (r.permitted_claim && !MEASURED.has(r.status)) bad(id, "claim-unmeasured", r.status);
    for (const dep of r.claim_rests_on || []) {
      const d = byId.get(dep);
      if (!d) bad(id, "claim-rests-on-unknown", dep);
      else if (d.superseded_by != null) bad(id, "claim-on-superseded", `${dep} is superseded by ${d.superseded_by}`);
    }
  }
  return out;
}

/** A row's gaps: what stands between it and a measured result. */
export function rowGaps(r) {
  const g = [];
  if (r.mapping === "deferred") g.push("deferred: " + r.mapping_note);
  if (!MEASURED.has(r.status) && r.status !== "withdrawn") g.push(`status ${r.status}`);
  if (r.owner_role === "unassigned") g.push("no owner role");
  if (r.release_gate === "unassigned") g.push("no release gate");
  if (r.unresolved_decision) g.push("decision: " + r.unresolved_decision);
  if (r.measure && r.measure.source_revision && r.source_revision && r.measure.source_revision !== r.source_revision) g.push("reopened by a new source revision");
  return g;
}

/** Gap list grouped by evidence owner role, then release gate. */
export function gapList(reg) {
  const groups = new Map();
  for (const r of reg.rows) {
    if (r.status === "withdrawn" || r.superseded_by != null) continue;
    const gaps = rowGaps(r);
    if (!gaps.length) continue;
    const key = `${r.owner_role} · ${r.release_gate}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: r.id, ticket: r.ticket, gaps });
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => ({ key, rows }));
}

export function renderGaps(reg) {
  const L = ["# Research evidence gap list (#821)", "",
    "Generated by `node scripts/research-evidence.mjs --write` from `register.json`; `test/research-evidence.mjs` fails when it is stale.",
    "Grouped by evidence owner role and release gate. `unassigned` is an open owner decision, not a default.", ""];
  const counts = Object.fromEntries(STATUSES.map((s) => [s, reg.rows.filter((r) => r.status === s).length]));
  L.push("Status counts: " + STATUSES.map((s) => `${s} ${counts[s]}`).join(" · "), "");
  for (const { key, rows } of gapList(reg)) {
    L.push(`## ${key} (${rows.length})`, "", "| Row | Tickets | Gaps |", "|---|---|---|");
    for (const r of rows) L.push(`| ${r.id} | ${(r.ticket || []).join(" ") || "—"} | ${r.gaps.join("; ").replace(/\|/g, "/")} |`);
    L.push("");
  }
  return L.join("\n");
}

export function load(file = REGISTER) { return JSON.parse(fs.readFileSync(file, "utf8")); }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const reg = load();
  const problems = validate(reg);
  if (args.includes("--write")) fs.writeFileSync(GAPS, renderGaps(reg) + "\n");
  if (args.includes("--gaps")) process.stdout.write(renderGaps(reg) + "\n");
  for (const p of problems) console.error(`FAIL  ${p.id}: ${p.rule}${p.detail ? " — " + p.detail : ""}`);
  const n = reg.rows.length;
  if (!args.includes("--gaps")) console.log(`research evidence register: ${n} rows, ${problems.length} problems, ${gapList(reg).reduce((a, g) => a + g.rows.length, 0)} rows with gaps`);
  process.exit(problems.length ? 1 : 0);
}
