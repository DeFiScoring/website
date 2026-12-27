// Restore rehearsal for operational data (#531).
//
//   node test/restore-rehearsal.mjs
//
// Offline, synthetic. One check per #531 fixture, the refusals, the
// versioned and checksummed export manifest, the identity relationships of
// #751, and the recovery document's table.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { manifestOf, rehearse, exportManifest, verifyExport, dumpChecksum, EXPORT_FORMAT, CHECKS } from "../scripts/restore-rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/fixture.json"), "utf8"));
const manifest = manifestOf(fixture);
const committedExport = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/export-manifest.json"), "utf8"));
// A faithful export of whatever dump is given (the dump may itself be bad:
// the export manifest protects the copy, the trusted manifest the content).
const run = (fx = fixture, target = "local", extra = {}) => rehearse({ fixture: fx, manifest, exportManifest: exportManifest(fx), target, ...extra });
const ok = (r, name) => r.checks.find((c) => c.name === name)?.ok;

// ---- the clean fixture ----
{
  const r = run();
  check("the synthetic fixture rehearses to passed with every check run", r.status === "passed" && r.checks.length === CHECKS.length && CHECKS.length === 10, r);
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
  // evt-3 arrived after the restore point: the dump has never heard of it.
  const late = structuredClone(fixture);
  late.ledger_after_restore_point.push({ kind: "billing_processed", id: "evt-3", at: "2026-12-05T01:00:00Z" });
  check("billing event first received after it, absent from the dump → recorded as processed, so billing_not_reapplied passes", ok(run(late), "billing_not_reapplied"), run(late));
  const lost = run(late, "local", { skipLedger: true });
  check("…and a restore that forgets it fails billing_not_reapplied naming both events",
    lost.checks.find((c) => c.name === "billing_not_reapplied").detail?.reapplied.join() === "evt-2,evt-3", lost.checks);
  const misspelt = structuredClone(fixture);
  misspelt.ledger_after_restore_point.push({ kind: "session_revokd", id: "sess-9", at: "2026-12-05T01:00:00Z" }, { id: "x" });
  check("a ledger entry of an unknown kind, or of none, refuses the restore and is named",
    run(misspelt).status === "refused" && run(misspelt).reason === "ledger_kind_unknown" && run(misspelt).kinds.length === 2, run(misspelt));
  const tampered = structuredClone(fixture);
  tampered.rows.audit_log[1][2] = "key_deleted";
  const t = run(tampered);
  check("tampered immutable row → failed, immutable_hash_mismatch naming audit_log",
    t.status === "failed" && t.failed.includes("immutable_hash_mismatch") && t.checks.find((c) => c.name === "immutable_hash_mismatch").detail.tables.includes("audit_log"), t);
  const missing = structuredClone(fixture);
  missing.rows.evidence_manifest = missing.rows.evidence_manifest.filter((r) => r[0] !== "d3");
  const manifestMissing = { ...manifest };
  const m = rehearse({ fixture: missing, manifest: manifestMissing, exportManifest: exportManifest(missing) });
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
  const partial = { ...structuredClone(fixture), schema: fixture.schema.map((x) => x.replace("BEFORE DELETE ON audit_log BEGIN", "BEFORE DELETE ON audit_log WHEN OLD.seq = 1 BEGIN")) };
  const weak = run(partial).checks.find((c) => c.name === "append_only_not_enforced");
  check("…so does a trigger that guards the first row only, naming the open rows; no other check is upset by the attempt",
    !weak.ok && weak.detail.open.length === fixture.rows.audit_log.length - 1 && weak.detail.open.every((x) => x.op === "delete") && run(partial).failed.join() === "append_only_not_enforced", run(partial).checks);
  const revokedInDump = structuredClone(fixture);
  revokedInDump.ledger_after_restore_point.push({ kind: "session_revoked", id: "sess-2", at: "2026-12-06T00:00:00Z" });
  check("after the rehearsed restore no revoked session or key is active", ok(run(revokedInDump), "credential_rerevoked"));
}

// ---- #531: the export used for restore is versioned and checksummed ----
{
  const fresh = exportManifest(fixture);
  check("the committed export manifest matches the fixture (regenerate: node scripts/restore-rehearsal.mjs --write-export-manifest)",
    JSON.stringify(committedExport) === JSON.stringify(fresh), { committed: committedExport.dump_sha256, fresh: fresh.dump_sha256 });
  check("the export manifest is versioned and names the schema version and the migration ledger head read from the dump",
    committedExport.format === EXPORT_FORMAT && committedExport.schema_version === fixture.schema_version
      && committedExport.ledger_head === fixture.rows.d1_migrations.at(-1)[1], committedExport);
  check("the export manifest has a row count and sha256 for every table in the dump, and a dump checksum",
    Object.keys(committedExport.tables).sort().join() === Object.keys(fixture.rows).sort().join()
      && Object.entries(committedExport.tables).every(([t, v]) => v.rows === fixture.rows[t].length && /^[0-9a-f]{64}$/.test(v.sha256))
      && committedExport.dump_sha256 === dumpChecksum(fixture));
  check("verifyExport passes the clean dump", verifyExport(fixture, committedExport).ok);
  check("the one-command CLI uses the committed export manifest (and refuses without it)", (() => {
    const tmp = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "restore-")), "none.json");
    const r = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), "--export-manifest", tmp], { encoding: "utf8" });
    return r.status === 1 && /export_manifest_missing/.test(r.stdout);
  })());

  const refusedWith = (fx, exp, expect, kind) => {
    const r = rehearse({ fixture: fx, manifest, exportManifest: exp, expect });
    return r.status === "refused" && r.reason === "export_manifest_mismatch" && r.mismatches.some((x) => x.kind === kind) && !("checks" in r) ? r : null;
  };
  check("no export manifest → refused export_manifest_missing, nothing restored",
    (() => { const r = rehearse({ fixture, manifest }); return r.status === "refused" && r.reason === "export_manifest_missing" && !("checks" in r); })());
  check("an unversioned manifest (the old immutable-hash list) → refused format_unsupported",
    refusedWith(fixture, manifest, {}, "format_unsupported"));
  const changedRow = structuredClone(fixture);
  changedRow.rows.billing_events[0][2] = "90.00";
  const r1 = refusedWith(changedRow, committedExport, {}, "table_hash_mismatch");
  check("a changed value in a mutable table → refused: dump_checksum_mismatch and table_hash_mismatch naming billing_events",
    r1 && r1.mismatches.some((x) => x.kind === "dump_checksum_mismatch") && r1.mismatches.find((x) => x.kind === "table_hash_mismatch").table === "billing_events", r1);
  check("…and the diagnostics carry no row values", r1 && !/90\.00|9\.00|synthetic|acct-|h1/.test(JSON.stringify(r1.mismatches)), r1 && r1.mismatches);
  const droppedRow = structuredClone(fixture);
  droppedRow.rows.sessions.pop();
  check("a dropped row → refused table_row_count_mismatch naming sessions",
    refusedWith(droppedRow, committedExport, {}, "table_row_count_mismatch")?.mismatches.find((x) => x.kind === "table_row_count_mismatch").table === "sessions");
  const droppedTable = structuredClone(fixture);
  delete droppedTable.rows.wallet_links;
  droppedTable.schema = droppedTable.schema.filter((x) => !/TABLE wallet_links/.test(x));
  check("a missing table → refused table_missing naming wallet_links",
    refusedWith(droppedTable, committedExport, {}, "table_missing")?.mismatches.find((x) => x.kind === "table_missing").table === "wallet_links");
  const extra = structuredClone(fixture);
  extra.schema.push("CREATE TABLE stray (id TEXT)"); extra.rows.stray = [];
  check("a table the manifest does not list → refused table_unlisted", refusedWith(extra, committedExport, {}, "table_unlisted"));
  const otherHead = structuredClone(fixture);
  otherHead.rows.d1_migrations.push([3, "0003_later", "2026-12-02T00:00:00Z"]);
  const r2 = refusedWith(otherHead, committedExport, {}, "ledger_head_mismatch");
  check("a dump whose migration ledger head differs from the manifest → refused ledger_head_mismatch naming both heads",
    r2 && r2.mismatches.find((x) => x.kind === "ledger_head_mismatch").actual === "0003_later" && r2.mismatches.find((x) => x.kind === "ledger_head_mismatch").expected === "0002_identity_links", r2);
  const noLedger = structuredClone(fixture);
  delete noLedger.rows.d1_migrations;
  noLedger.schema = noLedger.schema.filter((x) => !/d1_migrations/.test(x));
  check("a dump without a migration ledger → refused ledger_missing", refusedWith(noLedger, exportManifest(noLedger), {}, "ledger_missing"));
  const otherVersion = { ...structuredClone(fixture), schema_version: "restore-fixture-1" };
  check("a dump of another schema version than its manifest → refused schema_version_mismatch", refusedWith(otherVersion, committedExport, {}, "schema_version_mismatch"));
  check("a manifest whose restore point differs → refused restore_point_mismatch",
    refusedWith(fixture, { ...committedExport, restore_point: "2026-11-01T00:00:00Z" }, {}, "restore_point_mismatch"));
  check("a consistent export of a ledger head the restoring code does not expect → refused ledger_head_unexpected",
    refusedWith(fixture, committedExport, { ledger_head: "0003_later" }, "ledger_head_unexpected"));
  check("…and of an unexpected schema version → refused schema_version_unexpected",
    refusedWith(fixture, committedExport, { schema_version: "restore-fixture-3" }, "schema_version_unexpected"));
  check("the expected ledger head and schema version pass",
    rehearse({ fixture, manifest, exportManifest: committedExport, expect: { ledger_head: "0002_identity_links", schema_version: "restore-fixture-2" } }).status === "passed");
  const reordered = structuredClone(fixture);
  reordered.rows.wallet_links.reverse();
  check("table hashes do not depend on row order (a re-ordered dump has the same per-table hashes)",
    JSON.stringify(exportManifest(reordered).tables) === JSON.stringify(committedExport.tables));
}

// ---- #751: audit and identity relationships survive the restore ----
{
  const r = run();
  check("relationship_orphaned, link_rerevoked and audit_actor_unattributable pass on the clean fixture",
    ["relationship_orphaned", "link_rerevoked", "audit_actor_unattributable"].every((n) => ok(r, n)), r.checks);
  const naive = run(fixture, "local", { skipLedger: true });
  check("a naive restore without the corrective ledger fails credential_rerevoked, account_redeleted, billing_not_reapplied and link_rerevoked (the checks are not vacuous)",
    ["credential_rerevoked", "account_redeleted", "billing_not_reapplied", "link_rerevoked"].every((n) => naive.failed.includes(n)), naive.failed);
  const lr = naive.checks.find((c) => c.name === "link_rerevoked").detail;
  check("…naming the wallet link revoked after the restore point and the identity unlinked after it",
    lr.wallet_links_active.join() === "acct-1/0xsynthetic-b" && lr.identities_linked.join() === "email/synthetic-sub-3", lr);
  const reactivated = structuredClone(fixture);
  reactivated.rows.wallet_links.find((w) => w[1] === "0xsynthetic-d")[2] = null;
  // For a revocation before the restore point the dump is the record, so a
  // dump that lost it is caught by its export manifest, not by the ledger.
  check("a link revoked before the restore point that is active in the dump → refused against the committed export manifest (table_hash_mismatch wallet_links)",
    rehearse({ fixture: reactivated, manifest, exportManifest: committedExport }).mismatches?.some((x) => x.kind === "table_hash_mismatch" && x.table === "wallet_links"));
  // The cascade: deleting acct-2 removes its sessions, wallet links and identities.
  const clean = run();
  check("the deleted account's sessions, wallet links and identities cascade away: no row points at a missing account", ok(clean, "relationship_orphaned") && ok(clean, "account_redeleted"));
  const orphan = structuredClone(fixture);
  orphan.rows.wallet_links.push(["acct-9", "0xsynthetic-z", null]);
  orphan.rows.account_identities.push(["siwe", "synthetic-sub-9", "acct-9"]);
  const o = run(orphan);
  check("a dump with links to an account that is not there → failed relationship_orphaned naming both tables",
    o.failed.includes("relationship_orphaned") && o.checks.find((c) => c.name === "relationship_orphaned").detail.tables.join() === "account_identities,wallet_links", o.checks);
  check("audit rows of the deleted account are kept and stay attributable to the deletion", ok(run(), "audit_actor_unattributable")
    && fixture.rows.audit_log.some((a) => a[3] === "acct-2"));
  const ghost = structuredClone(fixture);
  ghost.rows.audit_log.push([4, "2026-11-20", "key_created", "acct-9"]);
  const g = rehearse({ fixture: ghost, manifest: manifestOf(ghost), exportManifest: exportManifest(ghost) });
  check("an audit row whose actor is neither a live account nor a deleted one → failed audit_actor_unattributable naming the seq",
    g.failed.includes("audit_actor_unattributable") && g.checks.find((c) => c.name === "audit_actor_unattributable").detail.seqs.join() === "4", g.checks);
  const remap = structuredClone(fixture);
  remap.rows.account_identities.find((i) => i[1] === "synthetic-sub-1")[2] = "acct-3";
  check("an identity remapped to another account in the dump is refused against the committed export manifest (table_hash_mismatch account_identities)",
    rehearse({ fixture: remap, manifest, exportManifest: committedExport }).mismatches?.some((x) => x.kind === "table_hash_mismatch" && x.table === "account_identities"));
}

// ---- refusals ----
{
  check("a production target is refused", run(fixture, "production").status === "refused" && run(fixture, "production").reason === "production_target");
  check("the isolated target is refused while its register row is not approved", run(fixture, "isolated").reason === "isolated_environment_not_approved");
  // The day the owner approves the register row, the in-memory form still has nothing to say about the isolated database.
  const register = path.join(root, "docs/architecture/prerequisites.json"), readFile = fs.readFileSync;
  fs.readFileSync = (f, ...a) => { const t = readFile(f, ...a); if (f !== register) return t; const j = JSON.parse(t); j.rows.find((x) => x.id === "isolated-environment").status = "approved"; return JSON.stringify(j); };
  let approved; try { approved = run(fixture, "isolated"); } finally { fs.readFileSync = readFile; }
  check("…and once it is approved, the in-memory rehearsal is refused, never passed as an isolated one", approved.status === "refused" && approved.reason === "isolated_needs_dump", approved);
  check("an unknown target is refused", run(fixture, "staging").reason === "unknown_target");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), "--target", "production"], { encoding: "utf8" });
  check("the one-command CLI refuses production with a non-zero exit", cli.status === 1 && /production_target/.test(cli.stdout), cli.stdout);
  const eq = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), "--target=production"], { encoding: "utf8" });
  check("…and --target=production is refused too, never read as the local target", eq.status === 1 && /option_needs_a_space/.test(eq.stdout) && !/"passed"/.test(eq.stdout), eq.stdout);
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
