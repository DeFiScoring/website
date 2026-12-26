#!/usr/bin/env node
// Says what the 25-, 50- or 100-asset ranking still waits for (#169, #170).
//
//   node scripts/ranking-readiness.mjs [--size 25|50|100] [--json] [--require]
//
// Reads files in this checkout only: no network, no database, no secret.
// Settings that live outside the repository cannot be seen here and are
// reported as unmet. --require exits 1 while anything is unmet.
// Contract: docs/data-contracts/ranking-readiness.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rankingReadiness } from "../worker/lib/ranking-readiness.js";
import { allSourceEligibility } from "../worker/lib/source-eligibility.js";
import { declarationProblems } from "../worker/handlers/build-snapshot.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); if (i < 0) return false; args.splice(i, 1); return true; };
const json = flag("--json"), require_ = flag("--require");
let size = 25;
const at = args.indexOf("--size");
if (at >= 0) size = Number(args.splice(at, 2)[1]);
if (args.length || ![25, 50, 100].includes(size)) { console.error("usage: ranking-readiness.mjs [--size 25|50|100] [--json] [--require]"); process.exit(2); }

// Comment lines are removed, so a commented-out binding does not count.
const wrangler = read("wrangler.jsonc").replace(/^\s*\/\/.*$/gm, "");
const index = read("worker/index.js").replace(/^\s*\/\/.*$/gm, "");
const runtime = {
  evidence_bucket: /"binding"\s*:\s*"EVIDENCE_BUCKET"/.test(wrangler),
  ingest_configured: /"INGEST_SOURCES"\s*:/.test(wrangler),
  job_scheduled: /track\(\s*["']build-snapshot["']/.test(index),
  job_enabled: /"RANK_SNAPSHOT_JOB_ENABLED"\s*:\s*"1"/.test(wrangler),
};
const register = JSON.parse(read("docs/data-contracts/source-licences.json"));
const declaration = JSON.parse(read("docs/data-contracts/rank-publications.json"));
const now = Date.now();
const report = rankingReadiness({ size, now, register, declaration, declaration_problems: declarationProblems(declaration), runtime });
const sources = allSourceEligibility(register, { now }, (declaration.sources || []).map((s) => s.source_id));

if (json) console.log(JSON.stringify({ ...report, sources }, null, 2));
else {
  console.log(`${size}-asset ranking: ${report.ready ? "every record is in place; the publication gate decides per snapshot" : "not ready"}\n`);
  for (const c of report.checks) console.log(`${c.state === "met" ? "met  " : "UNMET"}  ${c.id}${c.state === "met" ? "" : `  (${c.who})  ${JSON.stringify(c.detail)}`}`);
  console.log("\nSources, for a public page and the API:");
  for (const s of sources) console.log(`  ${s.status.padEnd(12)}  ${s.source}${s.reason ? `  ${s.reason}` : ""}`);
}
process.exit(require_ && !report.ready ? 1 : 0);
