#!/usr/bin/env node
// D1 schema readiness gate for a release candidate (deploy audit, S04-06).
//
// /health is liveness only: it never reads D1's schema. And the deploy
// pipeline holds no database credential, so it cannot run
// scripts/schema-readiness.mjs (#391, #82) against production itself. This
// gate instead consumes the OWNER'S attestation of that check:
//
//   repository variable D1_SCHEMA_READY_THROUGH = the last migration file the
//   owner confirmed applied in production, e.g. "0033_jobs.sql" or "0033".
//   The owner sets it after `npm run migrate:remote` and a read-only
//   readiness check reports `ready` (or `pending` with nothing at or below it).
//
// The candidate's migrations/ directory is compared with that attestation in
// deploy.yml's `candidate` job, which holds no token and runs BEFORE the
// production environment. So a release whose Worker needs a migration that is
// not attested never reaches the upload step:
//
//   ready       every migration file in the candidate is at or below the
//               attested one: go
//   refused     the candidate has migration files above the attestation
//               (named, in order), or the attestation names no file the
//               candidate has: exit 1, publication never starts
//   unattested  the variable is empty: reported, not enforced (exit 0),
//               unless --require. Enforcement starts when the owner sets the
//               variable; that is the owner's decision (docs/release-publisher.md §7)
//
//   node scripts/release-schema-gate.mjs [--ready-through <file|NNNN>] [--require] [--json <out>] [--summary]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = /^(\d{4})_[^/]+\.sql$/;

export function migrationFiles(dir = path.join(root, "migrations")) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => MIGRATION.test(f)).sort() : [];
}

// Pure: the gate's decision.
export function evaluateSchemaGate({ files, readyThrough = "", require = false }) {
  const att = String(readyThrough || "").trim();
  if (!att) {
    return { state: "unattested", ok: !require, ready_through: null, pending: [],
      reason: require ? "no D1_SCHEMA_READY_THROUGH attestation and --require is set" :
        "no D1_SCHEMA_READY_THROUGH attestation: schema readiness is not enforced for this release" };
  }
  const num = (att.match(/^(\d{4})/) || [])[1];
  const named = files.find((f) => f === att) || (num && files.find((f) => f.startsWith(`${num}_`)));
  if (!num || !named) {
    return { state: "refused", ok: false, ready_through: att, pending: [],
      reason: `attestation ${JSON.stringify(att)} names no migration file in this candidate: renamed, renumbered or mistyped; re-check with scripts/schema-readiness.mjs` };
  }
  // Several files can share a number while slots are being reconciled
  // (#200); a file is attested only if it sorts at or below the named one.
  const pending = files.filter((f) => f > named);
  return pending.length
    ? { state: "refused", ok: false, ready_through: named, pending,
        reason: `${pending.length} migration(s) above the attested ${named} are not confirmed applied in production` }
    : { state: "ready", ok: true, ready_through: named, pending: [], reason: `every migration is at or below ${named}` };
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
