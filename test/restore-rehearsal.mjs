// Restore rehearsal for operational data (#531).
//
//   node test/restore-rehearsal.mjs
//
// Offline, synthetic. One check per #531 fixture, the refusals, and the
// recovery document's table.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { manifestOf, rehearse } from "../scripts/restore-rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/fixture.json"), "utf8"));
const manifest = manifestOf(fixture);
const run = (fx = fixture, target = "local") => rehearse({ fixture: fx, manifest, target });
const ok = (r, name) => r.checks.find((c) => c.name === name)?.ok;

// ---- the clean fixture ----
{
  const r = run();
  check("the synthetic fixture rehearses to passed with every check run", r.status === "passed" && r.checks.length === 7, r);
  check("a measured duration is recorded", typeof r.duration_ms === "number" && r.duration_ms >= 0);
}

// ---- the five fixtures ----
{
  check("account deleted after the restore point → account_redeleted passes; the account is not readable", ok(run(), "account_redeleted"));
  const noLedger = { ...fixture, ledger_after_restore_point: [] };
  const naive = run(noLedger);
  check("…and a restore without the corrective ledger would have left it readable (the check is not vacuous)",
    naive.checks.every((c) => c.ok) && fixture.rows.accounts.some((a) => a[0] === "acct-2"));
  check("session and API key revoked after it → credential_rerevoked passes; neither is active", ok(run(), "credential_rerevoked"));
  check("billing event processed after it → billing_not_reapplied passes; a replay applies nothing", ok(run(), "billing_not_reapplied"));
  const tampered = structuredClone(fixture);
  tampered.rows.audit_log[1][2] = "key_deleted";
  const t = run(tampered);
  check("tampered immutable row → failed, immutable_hash_mismatch naming audit_log",
    t.status === "failed" && t.failed.includes("immutable_hash_mismatch") && t.checks.find((c) => c.name === "immutable_hash_mismatch").detail.tables.includes("audit_log"), t);
  const missing = structuredClone(fixture);
  missing.rows.evidence_manifest = missing.rows.evidence_manifest.filter((r) => r[0] !== "d3");
  const manifestMissing = { ...manifest };
  const m = rehearse({ fixture: missing, manifest: manifestMissing });
  check("snapshot whose evidence reference is missing → failed, snapshot_evidence_missing naming snap-2",
    m.failed.includes("snapshot_evidence_missing") && m.checks.find((c) => c.name === "snapshot_evidence_missing").detail.snapshots.join() === "snap-2", m);
}

// ---- other post-restore checks ----
{
  const gap = structuredClone(fixture);
  gap.rows.audit_log = gap.rows.audit_log.filter((r) => r[0] !== 2);
  check("an audit gap is reported (audit_gap)", run(gap).failed.includes("audit_gap"));
  const noTrigger = { ...structuredClone(fixture), schema: fixture.schema.filter((s) => !/TRIGGER/.test(s)) };
  check("a restore that lost the append-only triggers fails append_only_not_enforced", run(noTrigger).failed.includes("append_only_not_enforced"));
  const revokedInDump = structuredClone(fixture);
  revokedInDump.ledger_after_restore_point.push({ kind: "session_revoked", id: "sess-2", at: "2026-12-06T00:00:00Z" });
  check("after the rehearsed restore no revoked session or key is active", ok(run(revokedInDump), "credential_rerevoked"));
}

// ---- refusals ----
{
  check("a production target is refused", run(fixture, "production").status === "refused" && run(fixture, "production").reason === "production_target");
  check("the isolated target is refused while its register row is not approved", run(fixture, "isolated").reason === "isolated_environment_not_approved");
  check("an unknown target is refused", run(fixture, "staging").reason === "unknown_target");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), "--target", "production"], { encoding: "utf8" });
  check("the one-command CLI refuses production with a non-zero exit", cli.status === 1 && /production_target/.test(cli.stdout), cli.stdout);
  const cli2 = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs")], { encoding: "utf8" });
  check("the one-command CLI rehearses the fixture offline and passes", cli2.status === 0 && /"passed"/.test(cli2.stdout));
  const src = fs.readFileSync(path.join(root, "scripts/restore-rehearsal.mjs"), "utf8");
  check("the script contacts nothing (no fetch, no wrangler, no binding)", !/\bfetch\s*\(|wrangler\s+d1|env\.HEALTH_DB/.test(src));
}

// ---- the recovery document ----
{
  const doc = fs.readFileSync(path.join(root, "docs/architecture/recovery.md"), "utf8");
  const table = doc.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  check("the data-class table has ten classes", table.length === 10, table.length);
  check("no cell in the table is empty", table.every((l) => l.split("|").slice(1, -1).every((c) => c.trim().length > 0)));
  check("each class has an objective that is still to be set (or not applicable)", table.every((l) => /to be set after baseline measurement|not applicable/.test(l)));
  const cited = doc.split("\n").filter((l) => /^\| D1 |^\| R2 /.test(l));
  check("each platform feature cited has a link and a read date", cited.length >= 3 && cited.every((l) => /https:\/\/developers\.cloudflare\.com\//.test(l) && /\d{4}-\d{2}-\d{2}/.test(l)), cited);
  check("nothing is worded as a guarantee of recovery", !/guarantee/i.test(doc));
  const recs = fs.readdirSync(path.join(root, "docs/rehearsals")).filter((f) => /^\d{4}-\d{2}-\d{2}-restore-local\.json$/.test(f));
  const rec = recs.length && JSON.parse(fs.readFileSync(path.join(root, "docs/rehearsals", recs[0]), "utf8"));
  check("a dated local rehearsal record with a measured duration is committed", rec && rec.status === "passed" && typeof rec.duration_ms === "number" && rec.rehearsed_on === recs[0].slice(0, 10), recs);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
