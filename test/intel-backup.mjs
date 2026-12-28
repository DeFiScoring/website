/* INT-024 (#1092): backup, restoration and integrity verification.
 *
 * Synthetic data only (scripts/intel-backup-rehearsal.mjs builds it) on the
 * INT-019 and INT-021 ei_* tables and the INT-020 bucket/key layout. The D1
 * schema is tools/intel/infra/migrations/ unless INTEL_D1_MIGRATIONS_DIR names
 * another directory; the first line printed says which.
 *
 * Covers the positive round trip; determinism (same input and reordered
 * input give the same bytes); detection of a truncated table, a tampered row,
 * reordered lines, a missing object, tampered object bytes, a manifest hash
 * tamper, a consistent forgery (caught by the pin), a wrong schema version
 * and an unexpected table, both in the bundle and in the restored target;
 * every ei_artifacts row finding its object (sha256/<digest>, bytes, size)
 * and every foreign key resolving; refusal of production targets
 * (identifiers read from the real wrangler.jsonc) and of non-empty targets,
 * with nothing written; idempotent re-verification; value encoding; and the
 * contract's code list. Offline. Standalone: node test/intel-backup.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  MANIFEST_SCHEMA, REPORT_SCHEMA, MemoryR2, BackupError, canonicalJson, sha256, manifestHash, createBackup, verifyBundle,
  restoreBackup, verifyRestore, checkIsolatedTarget, productionIdentifiers, parseJsonc, bundleFiles, readBundle, exportTable,
} from "../tools/intel/lib/backup.js";
import { buildSynthetic, freshTarget, quarantineReadable, resolveSchema, TABLES, TARGET, SOURCE, CREATED_AT, BUCKETS } from "../scripts/intel-backup-rehearsal.mjs";
import { D1 } from "./d1.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? v.toString() : v))));
}
const codes = (rep) => [...new Set(rep.findings.filter((f) => f.severity !== "info").map((f) => f.code))].sort();
const has = (rep, code, subject) => rep.findings.some((f) => f.code === code && (!subject || f.subject === subject));
const enc = new TextEncoder(), dec = new TextDecoder();

const schema = resolveSchema();
console.log(`schema: ${schema.source} (${schema.via}${schema.dir ? ": " + schema.dir : ""})${schema.files.length ? " " + schema.files.map((f) => f.file).join(", ") : ""}`);

async function backupOf(opts = {}) {
  const src = await buildSynthetic(opts);
  const b = await createBackup({ db: src.db, r2: src.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "error" });
  return { src, b };
}
function copyBundle(b) {
  return { manifest: JSON.parse(JSON.stringify(b.manifest)), files: new Map([...b.files].map(([p, x]) => [p, new Uint8Array(x)])) };
}
// Re-seal a mutated bundle: recompute table digests, counts and the manifest hash (a consistent forgery).
function reseal(bundle) {
  for (const t of bundle.manifest.d1.tables) {
    const bytes = bundle.files.get(t.file);
    t.sha256 = sha256(bytes); t.bytes = bytes.length;
    t.row_count = dec.decode(bytes).split("\n").filter(Boolean).length;
  }
  bundle.manifest.manifest_sha256 = manifestHash(bundle.manifest);
  return bundle;
}
const lines = (bytes) => dec.decode(bytes).split("\n").filter(Boolean);
const toBytes = (ls) => enc.encode(ls.map((l) => l + "\n").join(""));
async function storesEmpty(r2) { for (const s of Object.values(r2)) if ((await s.list()).objects.length) return false; return true; }
async function targetIsEmpty(t) {
  return t.db.prepare("SELECT name FROM sqlite_master").all().length === 0 && await storesEmpty(t.r2);
}
// The ei_* tables are append-only by trigger. To simulate tampering with a
// restored target, lift the table's triggers, run fn, and put them back
// byte for byte (so the DDL digest is unchanged).
function bypassTriggers(db, table, fn) {
  const trg = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table);
  for (const t of trg) db.exec(`DROP TRIGGER "${t.name}"`);
  try { fn(); } finally { for (const t of trg) db.exec(t.sql); }
}
const objOf = (m, bucket) => m.r2.objects.find((o) => o.bucket === bucket && o.key.startsWith("sha256/"));

const { src, b } = await backupOf();
const pin = b.manifest.manifest_sha256;
const srcCounts = Object.fromEntries(TABLES.map((t) => [t.name, Number(src.db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n)]));
const totalRows = Object.values(srcCounts).reduce((a, n) => a + n, 0);

/* ---------- positive round trip ---------- */
{
  check("backup: manifest carries schema intel-backup-manifest/2 and a valid self-hash", b.manifest.schema === MANIFEST_SCHEMA && manifestHash(b.manifest) === pin && /^[0-9a-f]{64}$/.test(pin));
  check("backup: all 30 ei_* tables of the canonical migrations, with the source's row counts", b.manifest.d1.tables.length === 30 && b.manifest.d1.tables.every((t) => t.name.startsWith("ei_") && t.row_count === srcCounts[t.name]) && srcCounts.ei_artifacts === 6, srcCounts);
  check("backup: buckets evidence, quarantine and releases; six objects keyed sha256/<digest> and one quarantined batch", b.manifest.r2.buckets.join() === BUCKETS.join() && b.manifest.r2.object_count === 7 && b.manifest.r2.objects.filter((o) => o.key === `sha256/${o.sha256}`).length === 6 && b.manifest.r2.objects.some((o) => o.bucket === "quarantine" && o.key === `quarantine/sha256/${o.sha256}` && o.metadata.custom.digest));
  check("backup: the same bytes in two buckets are two entries and one bundle file", b.manifest.r2.objects.filter((o) => o.sha256 === objOf(b.manifest, "quarantine").sha256).length === 2 && [...b.files.keys()].filter((p) => p.startsWith("r2/")).length === 6);
  check("backup: every table digest is sha256 of its JSONL bytes", b.manifest.d1.tables.every((t) => sha256(b.files.get(t.file)) === t.sha256 && b.files.get(t.file).length === t.bytes));
  check("backup: every object file hashes to its digest", b.manifest.r2.objects.every((o) => sha256(b.files.get(`r2/objects/${o.sha256}`)) === o.sha256));
  check("backup: no error or warning findings on the clean synthetic source", b.findings.every((f) => f.severity === "info"), b.findings);
  check("backup: manifestBytes is the canonical JSON of the manifest plus a newline", dec.decode(b.manifestBytes) === canonicalJson(b.manifest) + "\n");
  const vb = verifyBundle(copyBundle(b), { expectedManifestSha256: pin });
  check("bundle: verifies clean with the pinned manifest hash", vb.ok && vb.schema === REPORT_SCHEMA && vb.summary.rows === totalRows, vb);
  const t = freshTarget();
  const rep = await restoreBackup(copyBundle(b), { db: t.db, r2: t.r2, target: TARGET, expectedManifestSha256: pin });
  check("restore: synthetic restore verifies counts, hashes and references", rep.ok && rep.summary.restored === true && rep.summary.rows === totalRows && rep.summary.objects === 7, rep);
  // 6 artifacts × 2 refs + 3 provenance + 3 evidence + 2 candidates + 1 release + 2 register manifests + 2 register sheets + 4 quarantine (one of them removed by retention)
  check("restore: 29 reference values checked (artifact key+digest+size, provenance, evidence, candidate, release, register digests)", rep.findings.some((f) => f.code === "references_checked" && f.count === 29), rep.findings.filter((f) => f.severity === "info"));
  check("restore: every ei_artifacts row has its object at sha256/<digest> in its bucket", t.db.prepare("SELECT bucket, object_key, digest FROM ei_artifacts").all().every((r) => t.r2[r.bucket].map.has(r.object_key) && sha256(t.r2[r.bucket].map.get(r.object_key).bytes) === r.digest));
  check("restore: PRAGMA foreign_key_check is clean (provenance, evidence, candidates, decisions, releases resolve)", t.db.prepare("PRAGMA foreign_key_check").all().length === 0);
  check("restore: a quarantined batch is readable through INT-016 again (its metadata came back)", (await quarantineReadable(t)).ok, await quarantineReadable(t));
  {
    const m = freshTarget();
    await restoreBackup(copyBundle(b), { db: m.db, r2: m.r2, target: TARGET, expectedManifestSha256: pin });
    [...m.r2.quarantine.map].find(([k]) => k.startsWith("quarantine/"))[1].customMetadata = {};
    const lost = await verifyRestore(b.manifest, { db: m.db, r2: m.r2, expectedManifestSha256: pin });
    check("restore: a restored object without its metadata is an error, and the quarantine refuses to read it", !lost.ok && lost.findings.some((f) => f.code === "object_metadata_mismatch") && (await quarantineReadable(m)).reasons.join() === "metadata_mismatch", lost.findings);
  }
  check("restore: AUTOINCREMENT counter restored (ei_provenance 10, above the highest id 3)", Number(t.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ei_provenance'").get().seq) === 10);
  let blocked = false;
  try { t.db.prepare("UPDATE ei_artifacts SET media_type = 'x' WHERE bucket = 'evidence'").run(); } catch (e) { blocked = /immutable/.test(e.message); }
  check("restore: triggers restored (ei_artifacts stays immutable)", blocked);
  check("restore: indexes restored", t.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_ei_artifacts_digest'").get() !== undefined);
  check("restore: an append-only history (released, then revoked) restores, because triggers are created after the rows",
    t.db.prepare("SELECT decision FROM ei_admission_decisions WHERE candidate_id = 'cnd_0002' ORDER BY seq DESC LIMIT 1").get().decision === "revoked"
    && t.db.prepare("SELECT COUNT(*) AS n FROM ei_release_members WHERE candidate_id = 'cnd_0002'").get().n === 1);
  check("restore: foreign keys are back on after the restore", Number(t.db.prepare("PRAGMA foreign_keys").get().foreign_keys) === 1);
  const again1 = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  const again2 = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("verify: re-verification is idempotent (same report twice, still ok)", again1.ok && canonicalJson(again1) === canonicalJson(again2));
}

/* ---------- value encoding (separate synthetic table, one-store mode) ---------- */
{
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE ei_vals (id INTEGER PRIMARY KEY, big INTEGER, raw BLOB, body TEXT, r REAL)");
  const ins = db.prepare("INSERT INTO ei_vals VALUES (?, ?, ?, ?, ?)");
  ins.run(3, 9007199254740993n, new Uint8Array([0, 255, 128]), "'; DROP TABLE ei_vals; --", 0.1);
  ins.run(1, -9007199254740993n, null, "synthetic \u00e9\u4e2d\ud83d\ude00", 1.5);
  ins.run(2, 5, enc.encode("raw"), null, null);
  const store = new MemoryR2("intel-local-values");
  const vb = await createBackup({ db, r2: store, tables: [{ name: "ei_vals", primary_key: ["id"] }], createdAt: CREATED_AT, source: { environment: "intel-local" }, orphans: "ignore" });
  const text = dec.decode(vb.files.get("d1/ei_vals.jsonl"));
  check("values: integers beyond 2^53 encode as {\"$int\"}, BLOBs as {\"$b64\"}, rows sorted by key", text.split("\n")[0].includes('"id":1') && text.includes('{"$int":"9007199254740993"}') && text.includes('{"$int":"-9007199254740993"}') && text.includes('{"$b64":"AP+A"}'), text);
  check("values: a single store backs up as bucket \"default\"", vb.manifest.r2.buckets.join() === "default");
  const t = { db: new DatabaseSync(":memory:"), r2: new MemoryR2("intel-local-values-restore") };
  const rep = await restoreBackup({ manifest: vb.manifest, files: vb.files }, { db: t.db, r2: t.r2, target: { environment: "intel-local", d1: { name: "intel_local" }, r2: { name: "intel-local" } } });
  const st = t.db.prepare("SELECT * FROM ei_vals ORDER BY id"); st.setReadBigInts(true);
  const rows = st.all();
  check("values: big integers, BLOBs, unicode and injection-looking text round-trip exactly", rep.ok && rows[0].big === -9007199254740993n && rows[2].big === 9007199254740993n && [...rows[2].raw].join() === "0,255,128" && rows[2].body === "'; DROP TABLE ei_vals; --" && rows[0].body === "synthetic \u00e9\u4e2d\ud83d\ude00" && rows[1].r === null, rep);
}

/* ---------- determinism ---------- */
{
  const { b: b2 } = await backupOf();
  check("determinism: same input gives byte-identical manifest", Buffer.compare(Buffer.from(b.manifestBytes), Buffer.from(b2.manifestBytes)) === 0);
  const { b: r } = await backupOf({ order: "reverse" });
  check("determinism: rows and objects inserted in reverse order give the same table hashes and manifest bytes",
    Buffer.compare(Buffer.from(b.manifestBytes), Buffer.from(r.manifestBytes)) === 0 && b.manifest.d1.tables.every((t, i) => t.sha256 === r.manifest.d1.tables[i].sha256));
  const shuffled = [...TABLES].reverse().map((t) => ({ ...t, references: [...(t.references || [])].reverse() }));
  const s3 = await buildSynthetic();
  const b3 = await createBackup({ db: s3.db, r2: s3.r2, tables: shuffled, createdAt: CREATED_AT, source: SOURCE, orphans: "error" });
  check("determinism: table list order does not change the manifest", b3.manifest.manifest_sha256 === pin);
  const s4 = await buildSynthetic();
  const b4 = await createBackup({ db: s4.db, r2: s4.r2, tables: TABLES, createdAt: "2026-12-20T00:00:00Z", source: SOURCE, orphans: "error" });
  check("determinism: created_at is bound into the manifest hash", b4.manifest.manifest_sha256 !== pin && b4.manifest.d1.tables[0].sha256 === b.manifest.d1.tables[0].sha256);
  check("canonical JSON sorts keys by code point and refuses non-finite numbers",
    canonicalJson({ b: 1, a: [true, null, "x"], "\u00e9": 0, Z: 2 }) === '{"Z":2,"a":[true,null,"x"],"b":1,"\u00e9":0}' && (() => { try { canonicalJson({ x: NaN }); return false; } catch (e) { return e.code === "value_unsupported"; } })());
  const viaD1 = Object.create(D1.prototype); viaD1.db = s4.db;
  const d1Export = await exportTable(viaD1, { name: "ei_candidate_evidence", primary_key: ["candidate_id", "evidence_id"] });
  check("D1-style binding (prepare().bind().all() → {results}) exports the same bytes as node:sqlite",
    d1Export.sha256 === b.manifest.d1.tables.find((t) => t.name === "ei_candidate_evidence").sha256);
}

/* ---------- bundle tampering (refused before any write) ---------- */
async function refusedUntouched(bundle, label, expectCodes, opts = {}) {
  const v = verifyBundle(bundle, opts);
  const t = freshTarget();
  const rep = await restoreBackup(bundle, { db: t.db, r2: t.r2, target: TARGET, ...opts });
  const ok = !v.ok && expectCodes.every((c) => has(v, c)) && !rep.ok && rep.summary.restored === false && await targetIsEmpty(t);
  check(`bundle: ${label} → ${expectCodes.join(" + ")}; restore refused, target untouched`, ok, { verify: codes(v), restore: codes(rep) });
  return v;
}
const DEC = "d1/ei_admission_decisions.jsonl";
{
  const x = copyBundle(b);
  x.files.set(DEC, toBytes(lines(x.files.get(DEC)).slice(0, -1)));
  await refusedUntouched(x, "truncated table (last decision dropped)", ["table_row_count_mismatch", "table_hash_mismatch"]);
}
{
  const x = copyBundle(b);
  x.files.set(DEC, enc.encode(dec.decode(x.files.get(DEC)).slice(0, -20)));
  await refusedUntouched(x, "table cut mid-line", ["table_malformed", "table_hash_mismatch"]);
}
{
  const x = copyBundle(b);
  const ls = lines(x.files.get(DEC)); ls[2] = ls[2].replace('"revoked"', '"admitted"');
  x.files.set(DEC, toBytes(ls));
  const v = await refusedUntouched(x, "tampered row (revocation turned into admission, still canonical)", ["table_hash_mismatch"]);
  check("bundle: a tampered row keeps the row count (only the hash catches it)", !has(v, "table_row_count_mismatch"));
}
{
  const x = copyBundle(b);
  const f = "d1/ei_artifacts.jsonl";
  x.files.set(f, toBytes(lines(x.files.get(f)).reverse()));
  await refusedUntouched(x, "reordered lines in a table file", ["table_hash_mismatch"]);
}
{
  const x = copyBundle(b);
  x.files.delete(`r2/objects/${objOf(x.manifest, "releases").sha256}`);
  await refusedUntouched(x, "missing object", ["object_missing"]);
}
{
  const x = copyBundle(b);
  const bytes = x.files.get(`r2/objects/${objOf(x.manifest, "releases").sha256}`); bytes[0] ^= 0xff;
  await refusedUntouched(x, "tampered object bytes (one byte flipped)", ["object_digest_mismatch"]);
}
{
  const x = copyBundle(b);
  x.manifest.d1.tables[0].row_count -= 1;
  await refusedUntouched(x, "manifest field edited without re-hashing", ["manifest_hash_mismatch", "table_row_count_mismatch"]);
}
{
  const x = copyBundle(b);
  x.manifest.manifest_sha256 = "0".repeat(64);
  await refusedUntouched(x, "manifest hash replaced", ["manifest_hash_mismatch"]);
}
{
  const x = copyBundle(b);
  x.manifest.schema = "intel-backup-manifest/1";
  x.manifest.manifest_sha256 = manifestHash(x.manifest);
  await refusedUntouched(x, "wrong schema version (re-hashed)", ["manifest_schema_unsupported"]);
}
{
  const x = copyBundle(b);
  x.files.set("d1/ei_shadow.jsonl", toBytes(['{"id":1}']));
  await refusedUntouched(x, "extra unexpected table file", ["table_unexpected"]);
}
{
  const x = copyBundle(b);
  x.files.set("r2/objects/" + "f".repeat(64), enc.encode("stray"));
  await refusedUntouched(x, "extra unexpected object file", ["object_unexpected"]);
}
{
  const x = copyBundle(b);
  x.manifest.r2.objects[0].bucket = "elsewhere";
  x.manifest.manifest_sha256 = manifestHash(x.manifest);
  await refusedUntouched(x, "object in a bucket the manifest does not list", ["manifest_malformed"]);
}
{
  // Consistent forgery: a row changed and every digest recomputed. The hash
  // chain alone cannot see it; the pin recorded out of band does.
  const x = copyBundle(b);
  const ls = lines(x.files.get(DEC)); ls[0] = ls[0].replace("synthetic: evidence sufficient", "forged reason");
  x.files.set(DEC, toBytes(ls)); reseal(x);
  const unpinned = verifyBundle(x);
  check("forgery: a fully re-sealed bundle passes the hash chain without a pin (documented limitation)", unpinned.ok, unpinned);
  await refusedUntouched(x, "re-sealed forgery checked against the recorded pin", ["manifest_pin_mismatch"], { expectedManifestSha256: pin });
}
{
  // A re-sealed forgery that breaks a table CHECK fails inside the restore
  // transaction and leaves the target empty.
  const x = copyBundle(b);
  const ls = lines(x.files.get(DEC)); ls[0] = ls[0].replace('"admitted"', '"bogus"');
  x.files.set(DEC, toBytes(ls)); reseal(x);
  const t = freshTarget();
  const rep = await restoreBackup(x, { db: t.db, r2: t.r2, target: TARGET });
  check("forgery: a CHECK-breaking row → restore_failed, rolled back, target empty", !rep.ok && has(rep, "restore_failed") && await targetIsEmpty(t), rep);
}
{
  // A re-sealed forgery whose artifact row names a digest with no object: the
  // reference check after the restore catches it (and the orphaned object).
  const x = copyBundle(b);
  const f = "d1/ei_artifacts.jsonl";
  const rel = objOf(x.manifest, "releases").sha256, fake = "a".repeat(64);
  x.files.set(f, toBytes(lines(x.files.get(f)).map((l) => l.split(rel).join(fake))));
  x.files.set("d1/ei_releases.jsonl", toBytes(lines(x.files.get("d1/ei_releases.jsonl")).map((l) => l.split(rel).join(fake))));
  reseal(x);
  const t = freshTarget();
  const rep = await restoreBackup(x, { db: t.db, r2: t.r2, target: TARGET });
  check("forgery: an ei_artifacts row with no object → reference_unresolved + object_orphan after restore",
    !rep.ok && rep.summary.restored === true && has(rep, "reference_unresolved", "d1:ei_artifacts.object_key") && has(rep, "reference_unresolved", "d1:ei_releases.manifest_digest") && has(rep, "object_orphan"), codes(rep));
}
{
  const x = copyBundle(b);
  x.manifest.d1.tables[0].name = 'x"; DROP TABLE ei_artifacts; --';
  x.manifest.manifest_sha256 = manifestHash(x.manifest);
  await refusedUntouched(x, "table name injection in the manifest", ["identifier_invalid"]);
}
{
  const x = copyBundle(b);
  const f = "d1/ei_candidate_evidence.jsonl";
  const ls = lines(x.files.get(f)); ls[0] = ls[0].replace('{"candidate_id"', '{"candidate_id\\") VALUES (1); --"');
  x.files.set(f, toBytes(ls)); reseal(x);
  const t = freshTarget();
  const rep = await restoreBackup(x, { db: t.db, r2: t.r2, target: TARGET });
  check("forgery: a column name injection in a row is refused, target empty", !rep.ok && has(rep, "restore_failed") && await targetIsEmpty(t), rep);
}

/* ---------- the source, the target and the bundle's own SQL ---------- */
{
  const take = (s) => createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "error" }).then(() => [], (e) => (e.detail ?? []).filter((f) => f.severity === "error").map((f) => f.code));
  const broken = await buildSynthetic();
  broken.db.exec("PRAGMA foreign_keys = OFF; INSERT INTO ei_register_deviations (snapshot_id, seq, code, severity, detail) VALUES ('rsn_gone', 1, 'x', 'info', 'x')");
  check("source: a row whose parent is missing is not backed up as good", (await take(broken)).join() === "fk_violation", await take(broken));
  const busy = await buildSynthetic(); let wrote = false;
  const db = { prepare: (sql) => { if (!wrote && /FROM "ei_releases"/.test(sql)) { wrote = true; busy.db.exec(`INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, stored_at) VALUES ('${"9".repeat(64)}', 'evidence', 'sha256/${"9".repeat(64)}', 1, 'text/plain', 1)`); } return busy.db.prepare(sql); } };
  const codesOf = await take({ db, r2: busy.r2 });
  check("source: a write between two table reads refuses the backup", wrote && codesOf.includes("source_changed"), codesOf);

  const failing = freshTarget(), puts = failing.r2.evidence.put.bind(failing.r2.evidence); let n = 0;
  failing.r2.evidence.put = async (...a) => { if (++n === 2) throw new Error("synthetic bucket failure"); return puts(...a); };
  const half = await restoreBackup(copyBundle(b), { db: failing.db, r2: failing.r2, target: TARGET, expectedManifestSha256: pin });
  check("target: a bucket that fails is reported, and the database stays empty", !half.ok && half.summary.restored === false && half.findings.some((f) => f.code === "restore_failed" && f.subject === "target.r2" && f.objects_written === 1)
    && failing.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n === 0, half);

  for (const f of ["wrangler.jsonc", "wrangler.ingest.jsonc"]) {
    const w = parseJsonc(fs.readFileSync(path.join(root, "tools/intel/infra", f), "utf8"));
    const names = [...(w.d1_databases ?? []).flatMap((d) => [{ d1: { name: d.database_name } }, { d1: { name: TARGET.d1.name, id: d.database_id.toUpperCase().replace(/-/g, "") } }]), ...w.r2_buckets.map((x) => ({ r2: { name: TARGET.r2.name, buckets: { evidence: x.bucket_name } } }))];
    check(`isolation: the live intelligence resources of ${f} are never a restore target`, names.length > 0 && names.every((x) => checkIsolatedTarget({ ...TARGET, ...x }).some((y) => y.code === "target_production_refused")), names);
  }
  for (const [name, sql] of [["a second statement", (q) => `${q}; DELETE FROM ei_artifacts`], ["another kind of statement", () => "ATTACH DATABASE 'x' AS y"], ["another table's name", (q) => q.replace(/ei_\w+/, "ei_other")], ["a trigger that writes", () => "CREATE TRIGGER trg_ei_x AFTER INSERT ON ei_admission_decisions BEGIN DELETE FROM ei_artifacts; END"], ["a table filled by a query", (q) => q.replace(/\([\s\S]*/, "AS SELECT 1")]]) {
    const x = copyBundle(b), d = x.manifest.d1.tables[0].ddl.find((y) => y.type === (name.includes("trigger") ? "trigger" : "table"));
    d.sql = sql(d.sql);
    x.manifest.d1.tables[0].ddl_sha256 = sha256(x.manifest.d1.tables[0].ddl.map((y) => y.sql + ";\n").join("")); reseal(x);
    await refusedUntouched(x, `bundle SQL: ${name}`, ["ddl_not_allowed"]);
  }
}

/* ---------- tampering after restore ---------- */
async function restored() {
  const t = freshTarget();
  const rep = await restoreBackup(copyBundle(b), { db: t.db, r2: t.r2, target: TARGET });
  if (!rep.ok) throw new Error("setup restore failed: " + JSON.stringify(rep.findings));
  return t;
}
{
  const t = await restored();
  bypassTriggers(t.db, "ei_candidate_evidence", () => t.db.prepare("DELETE FROM ei_candidate_evidence WHERE candidate_id = 'cnd_0002'").run());
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: truncated table → row count and hash mismatch", !rep.ok && codes(rep).join() === "table_hash_mismatch,table_row_count_mismatch" && has(rep, "table_row_count_mismatch", "d1:ei_candidate_evidence"), codes(rep));
}
{
  const t = await restored();
  bypassTriggers(t.db, "ei_admission_decisions", () => t.db.prepare("UPDATE ei_admission_decisions SET decision = 'admitted' WHERE id = 3").run());
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: tampered row → hash mismatch only on that table", !rep.ok && codes(rep).join() === "table_hash_mismatch" && has(rep, "table_hash_mismatch", "d1:ei_admission_decisions"), codes(rep));
}
{
  const t = await restored();
  const o = objOf(b.manifest, "releases");
  await t.r2.releases.delete(o.key);
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: missing object → object_missing and the artifact and release rows' reference_unresolved",
    !rep.ok && has(rep, "object_missing", `r2:releases/${o.key}`) && has(rep, "reference_unresolved", "d1:ei_artifacts.object_key") && has(rep, "reference_unresolved", "d1:ei_releases.manifest_digest"), codes(rep));
}
{
  const t = await restored();
  const o = objOf(b.manifest, "evidence");
  t.r2.evidence.corrupt(o.key, "tampered");
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: tampered object bytes → digest and size mismatch, and the artifact row's digest/size check fails",
    !rep.ok && has(rep, "object_digest_mismatch", `r2:evidence/${o.key}`) && has(rep, "object_size_mismatch") && has(rep, "reference_digest_mismatch", "d1:ei_artifacts.object_key") && has(rep, "reference_size_mismatch", "d1:ei_artifacts.object_key"), codes(rep));
}
{
  const t = await restored();
  const o = objOf(b.manifest, "quarantine");
  await t.r2.quarantine.delete(o.key);
  await t.r2.evidence.put(o.key + "x", "moved");
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: an object present only in another bucket does not satisfy its row (bucket-scoped references)",
    !rep.ok && has(rep, "object_missing", `r2:quarantine/${o.key}`) && rep.findings.some((f) => f.code === "reference_unresolved" && f.bucket === "quarantine"), codes(rep));
}
{
  const t = await restored();
  t.db.exec("CREATE TABLE ei_extra (id INTEGER PRIMARY KEY)");
  await t.r2.evidence.put("stray/object", "x");
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: extra unexpected table and object are reported", !rep.ok && has(rep, "table_unexpected", "d1:ei_extra") && has(rep, "object_unexpected", "r2:evidence/stray/object"), codes(rep));
}
{
  const t = await restored();
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: { evidence: t.r2.evidence, quarantine: t.r2.quarantine } });
  check("restored: a bucket missing from the target → bucket_missing", !rep.ok && has(rep, "bucket_missing", "r2:releases"), codes(rep));
}
{
  const t = await restored();
  t.db.exec("DROP TABLE ei_release_members");
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: dropped table → table_missing", !rep.ok && has(rep, "table_missing", "d1:ei_release_members"), codes(rep));
}
{
  const t = await restored();
  t.db.exec("PRAGMA foreign_keys = OFF");
  bypassTriggers(t.db, "ei_provenance", () => t.db.prepare("INSERT INTO ei_provenance (id, bucket, artifact_digest, repository, commit_sha, workflow_run_id, run_attempt, artifact_name, collector_identity, received_at) VALUES (4, 'evidence', ?, 'synthetic/repo', ?, 9, 1, 'x', 'collector-synthetic-1', 1)").run("b".repeat(64), "0".repeat(40)));
  bypassTriggers(t.db, "ei_evidence", () => t.db.prepare("INSERT INTO ei_evidence (id, bucket, artifact_digest, provenance_id, kind, state, staged_at, decided_at) VALUES ('evd_9999', 'evidence', ?, 99, 'x', 'staged', 1, NULL)").run("c".repeat(64)));
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: provenance and evidence rows whose foreign keys do not resolve → fk_violation on both, plus unresolved digests",
    !rep.ok && has(rep, "fk_violation", "d1:ei_provenance") && has(rep, "fk_violation", "d1:ei_evidence") && has(rep, "reference_unresolved", "d1:ei_provenance.artifact_digest"), codes(rep));
}
{
  const t = await restored();
  t.db.exec("DROP TRIGGER trg_ei_artifacts_no_update");
  const rep = await verifyRestore(b.manifest, { db: t.db, r2: t.r2 });
  check("restored: dropped trigger → table_ddl_mismatch", !rep.ok && codes(rep).join() === "table_ddl_mismatch", codes(rep));
}
{
  const t = await restored();
  const m = JSON.parse(JSON.stringify(b.manifest)); m.schema = "intel-backup-manifest/0"; m.manifest_sha256 = manifestHash(m);
  const rep = await verifyRestore(m, { db: t.db, r2: t.r2 });
  check("restored: verifying against a wrong schema version fails", !rep.ok && has(rep, "manifest_schema_unsupported"), codes(rep));
}

/* ---------- target isolation ---------- */
const prod = productionIdentifiers();
const prodId = (src) => prod.find((p) => p.source === src)?.value;
{
  const w = parseJsonc(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));
  check("isolation: production identifiers are read from the root wrangler.jsonc (D1 id and name, KV ids, worker name)",
    prodId("d1_databases.HEALTH_DB.database_id") === w.d1_databases[0].database_id && prodId("d1_databases.HEALTH_DB.database_name") === w.d1_databases[0].database_name
    && w.kv_namespaces.every((k) => prod.some((p) => p.value === k.id)) && prod.some((p) => p.kind === "worker" && p.value === w.name), prod);
  const d1Id = w.d1_databases[0].database_id, d1Name = w.d1_databases[0].database_name, kvId = w.kv_namespaces[0].id;
  const cases = [
    ["the production D1 database id", { ...TARGET, d1: { name: "intel_rehearsal_restore", id: d1Id } }],
    ["the production D1 id in upper case without dashes", { ...TARGET, d1: { name: "intel_rehearsal_restore", id: d1Id.replace(/-/g, "").toUpperCase() } }],
    ["the production D1 database name", { ...TARGET, d1: { name: d1Name } }],
    ["a name containing the production D1 name, even with a marker", { ...TARGET, d1: { name: `${d1Name}_intel_rehearsal` } }],
    ["a production KV id used as the bucket name", { ...TARGET, r2: { name: `intel-${kvId}` } }],
    ["a production-looking physical bucket behind a logical bucket", { ...TARGET, r2: { name: "intel-rehearsal", buckets: { evidence: "evidence-prod" } } }],
    ["the production worker name as the environment", { ...TARGET, environment: w.name }],
    ["a production token next to a marker", { ...TARGET, environment: "intel-prod" }],
    ["the token 'production'", { ...TARGET, r2: { name: "intel-production-restore" } }],
    ["the token 'live'", { ...TARGET, d1: { name: "intel_live" } }],
    ["no isolation marker", { ...TARGET, environment: "staging" }],
  ];
  for (const [label, target] of cases) {
    const t = freshTarget();
    const rep = await restoreBackup(copyBundle(b), { db: t.db, r2: t.r2, target });
    check(`isolation: refuses ${label}; nothing written`, !rep.ok && has(rep, "target_production_refused") && rep.summary.restored === false && await targetIsEmpty(t), rep.findings);
  }
  for (const target of [undefined, { environment: "intel-rehearsal" }, { environment: "intel", d1: {}, r2: { name: "intel" } }]) {
    const t = freshTarget();
    const rep = await restoreBackup(copyBundle(b), { db: t.db, r2: t.r2, target });
    check(`isolation: refuses an unidentified target ${JSON.stringify(target ?? null)}`, !rep.ok && has(rep, "target_unidentified") && await targetIsEmpty(t), rep.findings);
  }
  check("isolation: accepts the rehearsal, local and intel-marked names", [TARGET, { environment: "local", d1: { name: "local_db" }, r2: { name: "intel-evidence-local", buckets: { evidence: "intel-evidence-local" } } }].every((x) => checkIsolatedTarget(x).length === 0));
  check("isolation: a worker named like defiscoring-intel is not refused for containing the worker name (exact match only)", checkIsolatedTarget({ environment: "defiscoring-intel", d1: { name: "intel_db" }, r2: { name: "intel" } }).length === 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-backup-"));
  const wp = path.join(dir, "wrangler.jsonc");
  fs.writeFileSync(wp, `// test copy\n{ "name": "w", "d1_databases": [ { "binding": "X", "database_name": "intel_rehearsal_restore", "database_id": "abc", }, ], "r2_buckets": [{ "binding": "B", "bucket_name": "intel-rehearsal-restore" }] }\n`);
  const alt = checkIsolatedTarget(TARGET, { wranglerPath: wp });
  check("isolation: identifiers come from the wrangler file at call time (a file naming the target refuses it)", alt.length === 4 && alt.some((f) => f.matches === "r2_buckets.B.bucket_name") && alt.every((f) => f.code === "target_production_refused"), alt);
  fs.rmSync(dir, { recursive: true, force: true });
}
{
  const t = freshTarget();
  t.db.exec("CREATE TABLE leftover (id INTEGER PRIMARY KEY)"); t.db.exec("INSERT INTO leftover VALUES (1)");
  const rep = await restoreBackup(copyBundle(b), { db: t.db, r2: t.r2, target: TARGET });
  check("emptiness: a target D1 with a table is refused and left as it was", !rep.ok && has(rep, "target_not_empty", "target.d1") && t.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n === 1 && await storesEmpty(t.r2), rep.findings);
  const t2 = freshTarget();
  await t2.r2.releases.put("existing", "keep me");
  const rep2 = await restoreBackup(copyBundle(b), { db: t2.db, r2: t2.r2, target: TARGET });
  check("emptiness: a target bucket with an object is refused and left as it was", !rep2.ok && has(rep2, "target_not_empty", "target.r2.releases") && (await t2.r2.releases.list()).objects.length === 1 && t2.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n === 0, rep2.findings);
  const t3 = await restored();
  const rep3 = await restoreBackup(copyBundle(b), { db: t3.db, r2: t3.r2, target: TARGET });
  check("emptiness: restoring twice into the same target is refused the second time", !rep3.ok && has(rep3, "target_not_empty"));
  const t4 = freshTarget(); delete t4.r2.releases;
  const rep4 = await restoreBackup(copyBundle(b), { db: t4.db, r2: t4.r2, target: TARGET });
  check("emptiness: a target without one of the manifest's buckets is refused before any write", !rep4.ok && has(rep4, "bucket_missing") && await targetIsEmpty(t4), rep4.findings);
}

/* ---------- source problems refuse the backup ---------- */
async function backupError(fn) { try { await fn(); return null; } catch (e) { return e instanceof BackupError ? e : { code: "not-a-BackupError", message: e.message }; } }
{
  const s = await buildSynthetic();
  s.r2.evidence.corrupt(s.objects.find((o) => o.bucket === "evidence").key, "bit rot");
  const e = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE }));
  check("source: an object whose bytes no longer match its stored checksum refuses the backup", e && e.code === "backup_incomplete" && e.detail.some((f) => f.code === "object_checksum_mismatch") && e.detail.some((f) => f.code === "reference_digest_mismatch"), e);
}
{
  const s = await buildSynthetic();
  await s.r2.releases.delete(s.objects.find((o) => o.bucket === "releases").key);
  const e = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE }));
  check("source: an ei_artifacts row without its object refuses the backup", e && e.code === "backup_incomplete" && e.detail.some((f) => f.code === "reference_unresolved" && f.subject === "d1:ei_artifacts.object_key"), e);
}
{
  const s = await buildSynthetic();
  await s.r2.evidence.put("sha256/" + sha256("orphan"), "orphan");
  const e = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "error" }));
  check("source: an object with no ei_artifacts row refuses the backup when orphans: error", e && e.code === "backup_incomplete" && e.detail.some((f) => f.code === "object_orphan"), e);
  const s2 = await buildSynthetic();
  await s2.r2.evidence.put("sha256/" + sha256("orphan"), "orphan");
  const ok = await createBackup({ db: s2.db, r2: s2.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "warn" });
  check("source: with orphans: warn, the orphan is a warning and is still backed up", ok.findings.some((f) => f.code === "object_orphan" && f.severity === "warning") && ok.manifest.r2.object_count === 8);
}
{
  const s = await buildSynthetic();
  s.db.exec("CREATE TABLE ei_uncovered (id INTEGER PRIMARY KEY)");
  const r = await createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "error" });
  check("source: a table outside the injected table list is reported (table_not_in_spec), not silently skipped", r.findings.some((f) => f.code === "table_not_in_spec" && f.subject === "d1:ei_uncovered"));
  const partial = await createBackup({ db: s.db, r2: s.r2, tables: TABLES.filter((t) => t.name !== "ei_releases"), createdAt: CREATED_AT, source: SOURCE, orphans: "error" });
  check("source: leaving an INT-019 table out of the list is a table_not_in_spec warning naming it", partial.findings.some((f) => f.code === "table_not_in_spec" && f.subject === "d1:ei_releases" && f.severity === "warning"));
}
{
  const s = await buildSynthetic();
  const bad = [
    [[{ name: 'ei_artifacts"; DROP TABLE x; --', primary_key: ["digest"] }], "identifier_invalid"],
    [[{ name: "sqlite_master", primary_key: ["name"] }], "identifier_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["digest; --"] }], "identifier_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["nope"] }], "primary_key_unknown"],
    [[], "tables_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["digest"] }, { name: "EI_ARTIFACTS", primary_key: ["digest"] }], "tables_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["digest"], references: [{ column: "object_key", kind: "url" }] }], "tables_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["digest"], references: [{ column: "digest", kind: "r2_digest", size_column: "size_bytes" }] }], "tables_invalid"],
    [[{ name: "ei_artifacts", primary_key: ["digest"], references: [{ column: "object_key", kind: "r2_key", bucket_column: "bucket; --" }] }], "identifier_invalid"],
  ];
  for (const [tables, code] of bad) {
    const e = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables, createdAt: CREATED_AT, source: SOURCE }));
    check(`table spec: ${JSON.stringify(tables).slice(0, 90)} → ${code}`, e && e.code === code, e);
  }
  const e = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables: [{ name: "ei_artifacts", primary_key: ["digest"] }], createdAt: CREATED_AT, source: SOURCE, orphans: "ignore" }));
  check("table spec: a declared key that is not unique (digest alone; same bytes in two buckets) → primary_key_not_unique", e && e.code === "backup_incomplete" && e.detail.some((f) => f.code === "primary_key_not_unique"), e);
  const e2 = await backupError(() => createBackup({ db: s.db, r2: s.r2, tables: TABLES, createdAt: undefined, source: SOURCE }));
  check("manifest: created_at must be passed in (no clock read)", e2 && e2.code === "manifest_malformed");
  const e3 = await backupError(() => createBackup({ db: s.db, r2: { "Bad Bucket": new MemoryR2() }, tables: TABLES, createdAt: CREATED_AT, source: SOURCE }));
  check("r2: an invalid bucket name is refused", e3 && e3.code === "identifier_invalid", e3);
}

/* ---------- files, contract, script ---------- */
{
  const files = bundleFiles(b);
  const back = readBundle(files);
  check("bundle files: manifest.json + d1/*.jsonl + r2/objects/<sha256> round-trip", files.has("manifest.json") && canonicalJson(back.manifest) === canonicalJson(b.manifest) && verifyBundle(back, { expectedManifestSha256: pin }).ok && files.size === 1 + 30 + 6);
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/backup.v1.json"), "utf8"));
  const lib = fs.readFileSync(path.join(root, "tools/intel/lib/backup.js"), "utf8");
  const used = [...new Set([...lib.matchAll(/(?:finding|BackupError)\("([a-z0-9_]+)"/g)].map((m) => m[1]))].sort();
  check("contract: every code the library emits is documented in backup.v1.json", used.length > 20 && used.every((c) => c in contract.codes), used.filter((c) => !(c in contract.codes)));
  check("contract: every documented code is emitted by the library", Object.keys(contract.codes).every((c) => used.includes(c) || c === "references_checked"), Object.keys(contract.codes).filter((c) => !used.includes(c)));
  check("contract: schema ids, markers and tokens match the library", contract.manifest.schema_id === MANIFEST_SCHEMA && contract.report.schema_id === REPORT_SCHEMA
    && contract.isolation_rule.isolation_markers.join() === "intel,rehearsal,local" && contract.isolation_rule.production_tokens.join() === "prod,production,live" && lib.includes('["intel", "rehearsal", "local"]') && lib.includes('["prod", "production", "live"]'));
  check("library: no import from worker/, no network primitive", !/from\s+["'][^"']*worker\//.test(lib) && !/\bfetch\(|node:https?|node:net|WebSocket/.test(lib));
  check("branch: the retired synthetic tools/intel/migrations/ is not present to be picked up", !fs.existsSync(path.join(root, "tools/intel/migrations")));
  const doc = fs.readFileSync(path.join(root, "docs/intel/backup-restore.md"), "utf8");
  check("docs: runbook names the offline command, the dependencies, RPO/RTO owner decision and what is not done",
    doc.includes("node scripts/intel-backup-rehearsal.mjs") && doc.includes("#1087") && doc.includes("#1088") && doc.includes("#1143") && /RPO[^\n]*\*\*24 hours\*\*/.test(doc) && /RTO[^\n]*\*\*4 hours\*\*/.test(doc) && /no production restoration/i.test(doc));
}
{
  const script = path.join(root, "scripts/intel-backup-rehearsal.mjs");
  const r = spawnSync(process.execPath, ["--no-warnings", script], { encoding: "utf8" });
  let out = null; try { out = JSON.parse(r.stdout); } catch {}
  check("script: the offline rehearsal exits 0 and reports a verified restore", r.status === 0 && out && out.ok && out.restore.summary.restored === true && out.manifest_sha256 === pin && out.schema.source === schema.source, { status: r.status, stderr: r.stderr.slice(0, 400) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-backup-out-"));
  const outDir = path.join(dir, "bundle");
  const w = spawnSync(process.execPath, ["--no-warnings", script, "--out", outDir], { encoding: "utf8" });
  const f = spawnSync(process.execPath, ["--no-warnings", script, "--from", outDir, "--pin", pin], { encoding: "utf8" });
  check("script: --out writes a bundle and --from --pin restores it into an in-memory target (exit 0)", w.status === 0 && f.status === 0 && fs.existsSync(path.join(outDir, "manifest.json")), { w: w.stderr.slice(0, 300), f: f.stderr.slice(0, 300) });
  fs.appendFileSync(path.join(outDir, "d1", "ei_candidates.jsonl"), '{"id":"cnd_9999"}\n');
  const bad = spawnSync(process.execPath, ["--no-warnings", script, "--from", outDir], { encoding: "utf8" });
  check("script: --from on a tampered bundle exits 1", bad.status === 1, { status: bad.status });
  const again = spawnSync(process.execPath, ["--no-warnings", script, "--out", outDir], { encoding: "utf8" });
  check("script: --out refuses an existing directory (never overwrites)", again.status === 1);
  const missing = spawnSync(process.execPath, ["--no-warnings", script, "--schema-dir", path.join(dir, "nope")], { encoding: "utf8" });
  check("script: --schema-dir naming a missing directory fails instead of falling back silently", missing.status === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
