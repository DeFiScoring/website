#!/usr/bin/env node
// D1 schema readiness gate for a release candidate (deploy audit, S04-06).
//
// /health is liveness only: it never reads D1's schema. And the deploy
// pipeline holds no database credential, so it cannot run
// scripts/schema-readiness.mjs (#391, #82) against production itself. This
// gate instead consumes the OWNER'S attestation of that check:
//
//   repository variable D1_SCHEMA_READY_THROUGH = the migration slots the
//   owner confirmed applied in production, as a list of slots, ranges or file
//   names, e.g. "0001-0017,0023,0028,0038" (main@f879b98). The owner sets it
//   after `npm run migrate:remote` and a read-only readiness check reports
//   `ready`.
//
//   Why a list and not a high-water mark: migrations/ is NOT applied in
//   filename order here. Slots 0018-0022, 0024-0027 and 0029-0037 are held by
//   open stacks (#200) while 0023, 0028 and 0038 already shipped, so a later
//   0018_registry.sql sorts BELOW an attested "0038" and a high-water mark
//   would wave it through unapplied. So every range must be dense in the
//   candidate (exactly one file per slot), and a bare single value ("0038" or
//   "0038_endpoint_hosting.sql") means the range 0001-0038 under that same
//   rule; a range over a gap or a shared number is refused as ambiguous.
//
// The candidate's migrations/ directory is compared with that attestation in
// deploy.yml's `candidate` job, which holds no token and runs BEFORE the
// production environment. So a release whose Worker needs a migration that is
// not attested never reaches the upload step:
//
//   ready       every migration file in the candidate is attested: go
//   refused     the candidate has unattested files (named, in order), or a
//               single slot/file in the attestation matches nothing in the
//               candidate (renamed or renumbered), or the attestation is
//               ambiguous or malformed: exit 1, publication never starts
//   unattested  the variable is empty: reported, not enforced (exit 0),
//               unless --require. Enforcement starts when the owner sets the
//               variable; that is the owner's decision (docs/release-publisher.md §7)
//
//   node scripts/release-schema-gate.mjs [--ready-through <slots>] [--require] [--json <out>] [--summary]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = /^(\d{4})_[^/]+\.sql$/;

export function migrationFiles(dir = path.join(root, "migrations")) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => MIGRATION.test(f)).sort() : [];
}

const slot = (f) => f.slice(0, 4);

// "0001-0017,0023,0038_endpoint_hosting.sql" → [{lo,hi}|{file}|{slot}], or null when malformed.
export function parseAttestation(att) {
  const out = [];
  for (const raw of att.split(",").map((e) => e.trim()).filter(Boolean)) {
    let m;
    if ((m = raw.match(/^(\d{4})-(\d{4})$/)) && m[1] <= m[2]) out.push({ lo: m[1], hi: m[2] });
    else if (/^\d{4}$/.test(raw)) out.push({ slot: raw });
    else if (MIGRATION.test(raw)) out.push({ file: raw });
    else return null;
  }
  return out.length ? out : null;
}

const refuse = (att, reason, pending = []) => ({ state: "refused", ok: false, ready_through: att, pending, reason });

// Pure: the gate's decision.
export function evaluateSchemaGate({ files, readyThrough = "", require = false }) {
  const att = String(readyThrough || "").trim();
  if (!att) {
    return { state: "unattested", ok: !require, ready_through: null, pending: [],
      reason: require ? "no D1_SCHEMA_READY_THROUGH attestation and --require is set" :
        "no D1_SCHEMA_READY_THROUGH attestation: schema readiness is not enforced for this release" };
  }
  const entries = parseAttestation(att);
  if (!entries) return refuse(att, `attestation ${JSON.stringify(att)} is malformed: use slots, ranges or file names, e.g. "0001-0017,0023,0038"`);
  const perSlot = new Map();
  for (const f of files) perSlot.set(slot(f), [...(perSlot.get(slot(f)) || []), f]);

  // A single slot or file that the candidate does not have was renamed,
  // renumbered or mistyped: refuse, never guess (ranges may span holes).
  for (const e of entries) {
    if (e.file && !files.includes(e.file)) return refuse(att, `attestation names ${e.file}, which is not in this candidate: renamed, renumbered or mistyped; re-check with scripts/schema-readiness.mjs`);
    if (e.slot && !perSlot.has(e.slot)) return refuse(att, `attestation names slot ${e.slot}, which no migration file in this candidate has: renamed, renumbered or mistyped; re-check with scripts/schema-readiness.mjs`);
  }

  // A bare single value is the range 0001..N. Every range must be dense in
  // the candidate (each slot in it has exactly one file): over a gap, "through
  // N" would also cover a file inserted into that gap later, unapplied.
  const ranges = entries.length === 1 && !entries[0].lo
    ? [{ lo: "0001", hi: entries[0].file ? slot(entries[0].file) : entries[0].slot, bare: true }]
    : entries.filter((e) => e.lo);
  for (const r of ranges) {
    const holes = [];
    for (let n = Number(r.lo); n <= Number(r.hi); n++) {
      const s = String(n).padStart(4, "0");
      if ((perSlot.get(s) || []).length !== 1) holes.push(s);
    }
    if (holes.length) {
      const have = [...perSlot.keys()].filter((s) => s >= r.lo && s <= r.hi && perSlot.get(s).length === 1);
      return refuse(att, `${r.bare ? `a single high-water mark (${att}) means ${r.lo}-${r.hi}, which` : `range ${r.lo}-${r.hi}`} is ambiguous here: slot(s) ${compactSlots(holes)} have no file or share a number, so an out-of-order file would pass unapplied; list the applied slots instead, e.g. "${compactSlots(have)}"`);
    }
  }
  const all = [...ranges, ...entries.filter((e) => !e.lo)];
  const covers = (f) => all.some((e) => e.file === f ||
    ((e.slot === slot(f) || (e.lo && e.lo <= slot(f) && slot(f) <= e.hi)) && !all.some((x) => x.file && slot(x.file) === slot(f) && x.file !== f)));
  // A slot attested by number covers its file only while that file is the
  // slot's only one; a second file sharing it (#200 reconciliation) is pending
  // unless attested by name.
  const pending = files.filter((f) => !covers(f) || (perSlot.get(slot(f)).length > 1 && !entries.some((e) => e.file === f)));
  return pending.length
    ? refuse(att, `${pending.length} migration(s) are not confirmed applied in production by the attestation ${att}`, pending)
    : { state: "ready", ok: true, ready_through: att, pending: [], reason: `every migration in this candidate is attested by ${att}` };
}

// ["0001","0002","0003","0023"] → "0001-0003,0023"
export function compactSlots(slots) {
  const out = [];
  for (const s of [...new Set(slots)].sort()) {
    const last = out[out.length - 1];
    if (last && Number(s) === Number(last[1]) + 1) last[1] = s; else out.push([s, s]);
  }
  return out.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(",");
}

export function summaryMarkdown(r) {
  const head = { ready: "✅ D1 schema ready", refused: "⛔ D1 schema readiness refused — publication will not start",
    unattested: "⚠️ D1 schema readiness not attested (not enforced)" }[r.state];
  return [`### ${head}`, "", r.reason, ...(r.pending.length ? ["", ...r.pending.map((f) => `- \`${f}\``),
    "", "Apply with `npm run migrate:remote`, confirm with a read-only readiness check, then set `D1_SCHEMA_READY_THROUGH`."] : []), ""].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : undefined; };
  const r = evaluateSchemaGate({ files: migrationFiles(arg("--migrations") && path.resolve(arg("--migrations"))),
    readyThrough: arg("--ready-through") ?? "", require: process.argv.includes("--require") });
  const md = summaryMarkdown(r);
  console.log(md);
  if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify(r, null, 2) + "\n");
  if (process.argv.includes("--summary") && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (r.state === "unattested" && r.ok) console.log("::warning::D1 schema readiness is not attested (repository variable D1_SCHEMA_READY_THROUGH is empty)");
  process.exit(r.ok ? 0 : 1);
}
