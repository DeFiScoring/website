/* INT-019 (#1087): the intelligence D1 schema, tools/intel/infra/migrations/.
 *
 * Migrates from empty and from the prior schema (0001 only, with data)
 * keeping that data; foreign keys, unique keys and CHECKs refuse bad rows;
 * append-only / immutability triggers hold; admission invariants (only
 * admitted evidence cited, proposer != reviewer, contiguous decisions,
 * release members cite a current admitted decision); hot lookups use an
 * index (EXPLAIN QUERY PLAN); and the versioned contract
 * tools/intel/contracts/d1-schema.v1.json matches the migrations exactly
 * (checksums, tables, columns, keys, indexes, triggers).
 *
 * Offline, synthetic data only, node:sqlite (the D1 shim's engine).
 * Standalone: node test/intel-d1-schema.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { loadLog, saveLog, MAX_SAVE, STREAMS } from "../tools/intel/lib/event-log.mjs";
import * as X from "../tools/intel/lib/crosswalk.js";
import * as R from "../tools/intel/lib/rights.js";
import * as A from "../tools/intel/lib/admission.mjs";
import * as Z from "../tools/intel/lib/reviewer-authz.mjs";
import { buildContract, serialize, describeTables, CONTRACT_PATH } from "../tools/intel/lib/d1-schema.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(root, "tools", "intel", "infra", "migrations");
const CONTRACT = JSON.parse(readFileSync(path.join(root, "tools", "intel", "contracts", "d1-schema.v1.json"), "utf8"));
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail)}` : ""}`);
}
function refuses(name, fn, re) {
  try { fn(); check(name, false, "no error"); } catch (e) { check(name, re.test(String(e.message)), e.message); }
}

function fresh(upto = FILES.length) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of FILES.slice(0, upto)) db.exec(readFileSync(path.join(DIR, f), "utf8"));
  return db;
}
const hex = (s) => createHash("sha256").update(s).digest("hex");
const SHA = "a".repeat(40);
const T0 = 1_766_000_000_000;

function seedCore(db, tag = "x") {
  const d = hex(`bytes-${tag}`);
  const q = db.prepare("INSERT INTO ei_artifacts (digest,bucket,object_key,size_bytes,media_type,schema_id,stored_at) VALUES (?,?,?,?,?,?,?)");
  q.run(d, "quarantine", `sha256/${d}`, 10, "application/x-ndjson", "ci-run/1", T0);
  q.run(d, "evidence", `sha256/${d}`, 10, "application/x-ndjson", "ci-run/1", T0 + 1);
  const p = db.prepare(`INSERT INTO ei_provenance (bucket,artifact_digest,repository,commit_sha,workflow_run_id,run_attempt,artifact_name,collector_identity,received_at)
    VALUES ('evidence',?,?,?,?,?,?,?,?)`).run(d, "DeFiScoring/website", SHA, 4242, 1, `results-${tag}`, "collector", T0);
  db.prepare("INSERT INTO ei_evidence (id,artifact_digest,provenance_id,kind,staged_at) VALUES (?,?,?,?,?)")
    .run(`evd_${tag}0001`, d, Number(p.lastInsertRowid), "ci-results", T0);
  return { digest: d, provenanceId: Number(p.lastInsertRowid), evidenceId: `evd_${tag}0001` };
}

// ── 1. From empty ──────────────────────────────────────────────────────────
{
  const db = fresh();
  const v = db.prepare("SELECT version, name FROM ei_schema_versions ORDER BY version").all();
  check("migrates from empty: one ei_schema_versions row per migration, in order",
    v.length === FILES.length && v.every((r, i) => r.version === i + 1 && `${r.name}.sql` === FILES[i]), v);
  check("PRAGMA foreign_key_check is clean on a fresh schema", db.prepare("PRAGMA foreign_key_check").all().length === 0);
  check("PRAGMA integrity_check is ok", db.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
  const d1 = new D1(DIR);
  check("the shared D1 shim (test/d1.mjs) applies the same migrations",
    (await d1.prepare("SELECT MAX(version) v FROM ei_schema_versions").first("v")) === CONTRACT.current_schema_version);
  refuses("re-applying a migration is refused (schema version is unique; no silent double-apply)",
    () => db.exec(readFileSync(path.join(DIR, FILES[0]), "utf8")), /never replaced/);
}

// ── 2. From the prior schema (0001 only) with data ────────────────────────
{
  const db = fresh(1);
  const s = seedCore(db, "prior");
  db.prepare("UPDATE ei_evidence SET state='admitted', decided_at=? WHERE id=?").run(T0 + 5, s.evidenceId);
  const before = ["ei_artifacts", "ei_provenance", "ei_evidence"].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  check("prior schema (0001) has no admission tables yet",
    !db.prepare("SELECT 1 FROM sqlite_master WHERE name='ei_candidates'").get());
  for (const f of FILES.slice(1)) db.exec(readFileSync(path.join(DIR, f), "utf8"));
  const after = ["ei_artifacts", "ei_provenance", "ei_evidence"].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  check("upgrading 0001 → current keeps every prior row byte for byte", before.every((b, i) => b === after[i]));
  check("upgraded schema is the current version and FK-clean",
    db.prepare("SELECT MAX(version) v FROM ei_schema_versions").get().v === FILES.length && db.prepare("PRAGMA foreign_key_check").all().length === 0);
  // Prior data is usable by the new tables.
  db.prepare("INSERT INTO ei_candidates (id,kind,content_digest,proposer_role,proposer_id,proposed_at) VALUES ('cnd_prior01','flaky-test',?,'processor','proc-1',?)").run(s.digest, T0 + 6);
  db.prepare("INSERT INTO ei_candidate_evidence VALUES ('cnd_prior01', ?)").run(s.evidenceId);
  check("prior admitted evidence can be cited by a new candidate",
    db.prepare("SELECT COUNT(*) n FROM ei_candidate_evidence").get().n === 1);
}

// ── 3. Core tables: keys, checks, immutability ────────────────────────────
{
  const db = fresh();
  const s = seedCore(db, "core");
  const art = db.prepare("INSERT INTO ei_artifacts (digest,bucket,object_key,size_bytes,media_type,stored_at) VALUES (?,?,?,?,?,?)");
  refuses("artifact: same (bucket, digest) twice is refused (dedup is the caller's no-op)",
    () => art.run(s.digest, "evidence", `sha256/${s.digest}`, 10, "x/y", T0), /UNIQUE constraint failed/);
  refuses("artifact: uppercase digest refused", () => { const d = hex("u").toUpperCase(); art.run(d, "evidence", `sha256/${d}`, 1, "x/y", T0); }, /CHECK constraint failed/);
  refuses("artifact: short digest refused", () => art.run("abc", "evidence", "sha256/abc", 1, "x/y", T0), /CHECK constraint failed/);
  refuses("artifact: object_key must be sha256/<digest>", () => { const d = hex("k"); art.run(d, "evidence", `sha256/../${d}`, 1, "x/y", T0); }, /CHECK constraint failed/);
  refuses("artifact: unknown bucket refused", () => { const d = hex("b"); art.run(d, "public", `sha256/${d}`, 1, "x/y", T0); }, /CHECK constraint failed/);
  refuses("artifact: negative size refused", () => { const d = hex("n"); art.run(d, "evidence", `sha256/${d}`, -1, "x/y", T0); }, /CHECK constraint failed/);
  refuses("artifact: UPDATE refused (immutable)", () => db.prepare("UPDATE ei_artifacts SET size_bytes=11 WHERE digest=?").run(s.digest), /immutable/);
  refuses("artifact: DELETE refused", () => db.prepare("DELETE FROM ei_artifacts WHERE digest=?").run(s.digest), /never deleted/);

  const prov = db.prepare(`INSERT INTO ei_provenance (bucket,artifact_digest,repository,commit_sha,workflow_run_id,run_attempt,artifact_name,collector_identity,received_at) VALUES (?,?,?,?,?,?,?,?,?)`);
  refuses("provenance: FK to an unknown artifact refused", () => prov.run("evidence", hex("nope"), "o/r", SHA, 1, 1, "a", "collector", T0), /FOREIGN KEY constraint failed/);
  refuses("provenance: FK to the right digest in the wrong bucket refused", () => prov.run("releases", s.digest, "o/r", SHA, 1, 1, "a", "collector", T0), /FOREIGN KEY constraint failed/);
  refuses("provenance: same (repo, run, attempt, artifact name) twice refused", () => prov.run("evidence", s.digest, "DeFiScoring/website", SHA, 4242, 1, "results-core", "collector", T0), /UNIQUE constraint failed/);
  check("provenance: a re-run attempt of the same run is a distinct row",
    prov.run("evidence", s.digest, "DeFiScoring/website", SHA, 4242, 2, "results-core", "collector", T0).changes === 1);
  refuses("provenance: an empty collector identity refused", () => prov.run("evidence", s.digest, "o/r", SHA, 9, 1, "a", "", T0), /CHECK constraint failed/);
  refuses("provenance: short commit sha refused", () => prov.run("evidence", s.digest, "o/r", "abc", 9, 1, "a", "collector", T0), /CHECK constraint failed/);
  refuses("provenance: repository without owner/ refused", () => prov.run("evidence", s.digest, "website", SHA, 9, 1, "a", "collector", T0), /CHECK constraint failed/);
  refuses("provenance: attempt 0 refused", () => prov.run("evidence", s.digest, "o/r", SHA, 9, 0, "a", "collector", T0), /CHECK constraint failed/);
  refuses("provenance: UPDATE refused (append-only)", () => db.prepare("UPDATE ei_provenance SET run_attempt=3 WHERE id=?").run(s.provenanceId), /append-only/);
  refuses("provenance: DELETE refused", () => db.prepare("DELETE FROM ei_provenance").run(), /append-only/);

  const ev = db.prepare("INSERT INTO ei_evidence (id,artifact_digest,provenance_id,kind,staged_at) VALUES (?,?,?,?,?)");
  refuses("evidence: same (digest, kind) twice refused", () => ev.run("evd_dup00001", s.digest, s.provenanceId, "ci-results", T0), /UNIQUE constraint failed/);
  refuses("evidence: FK to unknown provenance refused", () => ev.run("evd_fk000001", s.digest, 999, "other", T0), /FOREIGN KEY constraint failed/);
  refuses("evidence: a quarantine-only digest cannot be evidence", () => {
    const d = hex("q-only"); art.run(d, "quarantine", `sha256/${d}`, 1, "x/y", T0); ev.run("evd_q0000001", d, s.provenanceId, "k", T0);
  }, /FOREIGN KEY constraint failed/);
  refuses("evidence: id without evd_ prefix refused", () => ev.run("bad", s.digest, s.provenanceId, "k2", T0), /CHECK constraint failed/);
  refuses("evidence: staged with a decided_at refused", () => db.prepare("INSERT INTO ei_evidence (id,artifact_digest,provenance_id,kind,staged_at,decided_at) VALUES ('evd_x0000001',?,?,'k3',?,?)").run(s.digest, s.provenanceId, T0, T0), /CHECK constraint failed/);
  refuses("evidence: decided without decided_at refused", () => db.prepare("UPDATE ei_evidence SET state='admitted' WHERE id=?").run(s.evidenceId), /CHECK constraint failed/);
  refuses("evidence: staged → staged refused", () => db.prepare("UPDATE ei_evidence SET staged_at=staged_at WHERE id=?").run(s.evidenceId), /only staged/);
  check("evidence: staged → admitted allowed once",
    db.prepare("UPDATE ei_evidence SET state='admitted', decided_at=? WHERE id=?").run(T0 + 9, s.evidenceId).changes === 1);
  refuses("evidence: admitted → rejected refused (admitted evidence is immutable)", () => db.prepare("UPDATE ei_evidence SET state='rejected' WHERE id=?").run(s.evidenceId), /immutable/);
  refuses("evidence: admitted → staged refused", () => db.prepare("UPDATE ei_evidence SET state='staged', decided_at=NULL WHERE id=?").run(s.evidenceId), /immutable/);
  refuses("evidence: rewriting the digest of admitted evidence refused", () => db.prepare("UPDATE ei_evidence SET kind='other' WHERE id=?").run(s.evidenceId), /immutable/);
  refuses("evidence: DELETE refused", () => db.prepare("DELETE FROM ei_evidence").run(), /never deleted/);
  // A staged row may not change identity while deciding.
  const s2 = seedCore(db, "two");
  refuses("evidence: changing kind during the admit transition refused", () => db.prepare("UPDATE ei_evidence SET state='admitted', decided_at=1, kind='zzz' WHERE id=?").run(s2.evidenceId), /only staged/);
  check("evidence: staged → rejected allowed", db.prepare("UPDATE ei_evidence SET state='rejected', decided_at=? WHERE id=?").run(T0, s2.evidenceId).changes === 1);
}

// ── 4. Candidates, admission, releases ────────────────────────────────────
{
  const db = fresh();
  const s = seedCore(db, "adm");
  const st = seedCore(db, "stg"); // stays staged
  db.prepare("UPDATE ei_evidence SET state='admitted', decided_at=? WHERE id=?").run(T0 + 1, s.evidenceId);
  const cand = db.prepare("INSERT INTO ei_candidates (id,kind,content_digest,proposer_role,proposer_id,proposed_at) VALUES (?,?,?,?,?,?)");
  cand.run("cnd_a0000001", "flaky-test", s.digest, "processor", "proc-1", T0 + 2);
  refuses("candidate: same (kind, content) twice refused", () => cand.run("cnd_a0000002", "flaky-test", s.digest, "processor", "proc-2", T0), /never replaced/);
  refuses("candidate: proposer must be the processor role", () => cand.run("cnd_a0000003", "k", s.digest, "reviewer", "rev-1", T0), /CHECK constraint failed/);
  refuses("candidate: content must be an evidence-bucket artifact", () => cand.run("cnd_a0000004", "k", hex("nope"), "processor", "p", T0), /FOREIGN KEY constraint failed/);
  refuses("candidate: UPDATE refused", () => db.prepare("UPDATE ei_candidates SET kind='x'").run(), /append-only/);
  refuses("candidate: DELETE refused", () => db.prepare("DELETE FROM ei_candidates").run(), /append-only/);

  const link = db.prepare("INSERT INTO ei_candidate_evidence VALUES (?,?)");
  refuses("candidate may not cite staged evidence", () => link.run("cnd_a0000001", st.evidenceId), /only admitted evidence/);
  refuses("candidate may not cite unknown evidence", () => link.run("cnd_a0000001", "evd_missing1"), /only admitted evidence|FOREIGN KEY/);
  link.run("cnd_a0000001", s.evidenceId);
  refuses("candidate-evidence link twice refused", () => link.run("cnd_a0000001", s.evidenceId), /never replaced/);
  refuses("candidate-evidence DELETE refused", () => db.prepare("DELETE FROM ei_candidate_evidence").run(), /append-only/);

  const dec = db.prepare("INSERT INTO ei_admission_decisions (candidate_id,seq,decision,reviewer_role,reviewer_id,reason,decided_at) VALUES (?,?,?,?,?,?,?)");
  refuses("decision: reviewer == proposer refused (separation of duties)", () => dec.run("cnd_a0000001", 1, "admitted", "reviewer", "proc-1", "ok", T0), /separation of duties/);
  refuses("decision: non-reviewer role refused", () => dec.run("cnd_a0000001", 1, "admitted", "processor", "rev-1", "ok", T0), /CHECK constraint failed/);
  refuses("decision: seq must start at 1", () => dec.run("cnd_a0000001", 2, "admitted", "reviewer", "rev-1", "ok", T0), /contiguous/);
  refuses("decision: revoked before admitted refused", () => dec.run("cnd_a0000001", 1, "revoked", "reviewer", "rev-1", "x", T0), /revoked only follows admitted/);
  refuses("decision: empty reason refused", () => dec.run("cnd_a0000001", 1, "admitted", "reviewer", "rev-1", "", T0), /CHECK constraint failed/);
  refuses("decision: unknown candidate refused", () => dec.run("cnd_none0001", 1, "admitted", "reviewer", "rev-1", "x", T0), /FOREIGN KEY constraint failed/);
  const d1 = Number(dec.run("cnd_a0000001", 1, "admitted", "reviewer", "rev-1", "two independent runs", T0 + 3).lastInsertRowid);
  refuses("decision: duplicate seq refused", () => dec.run("cnd_a0000001", 1, "rejected", "reviewer", "rev-2", "x", T0), /contiguous|UNIQUE/);
  refuses("decision: skipped seq refused", () => dec.run("cnd_a0000001", 3, "rejected", "reviewer", "rev-2", "x", T0), /contiguous/);
  refuses("decision: UPDATE refused (append-only)", () => db.prepare("UPDATE ei_admission_decisions SET decision='rejected'").run(), /append-only/);
  refuses("decision: DELETE refused", () => db.prepare("DELETE FROM ei_admission_decisions").run(), /append-only/);

  const mdig = hex("manifest-1");
  db.prepare("INSERT INTO ei_artifacts (digest,bucket,object_key,size_bytes,media_type,stored_at) VALUES (?,?,?,?,?,?)").run(mdig, "releases", `sha256/${mdig}`, 99, "application/json", T0);
  const rel = db.prepare("INSERT INTO ei_releases (id,version,manifest_digest,signer_role,signer_key_id,created_at) VALUES (?,?,?,?,?,?)");
  refuses("release: manifest must be a releases-bucket artifact", () => rel.run("rel_bad00001", 1, s.digest, "release", "k1", T0), /FOREIGN KEY constraint failed/);
  refuses("release: signer must be the release role", () => rel.run("rel_bad00002", 1, mdig, "reviewer", "k1", T0), /CHECK constraint failed/);
  rel.run("rel_00000001", 1, mdig, "release", "k1", T0 + 4);
  refuses("release: version reused refused", () => rel.run("rel_00000002", 1, mdig, "release", "k1", T0), /never replaced/);
  refuses("release: UPDATE refused", () => db.prepare("UPDATE ei_releases SET version=9").run(), /immutable/);
  refuses("release: DELETE refused", () => db.prepare("DELETE FROM ei_releases").run(), /immutable/);

  const mem = db.prepare("INSERT INTO ei_release_members VALUES (?,?,?)");
  mem.run("rel_00000001", "cnd_a0000001", d1);
  check("release member citing the current admitted decision is accepted",
    db.prepare("SELECT COUNT(*) n FROM ei_release_members").get().n === 1);
  refuses("release member twice refused", () => mem.run("rel_00000001", "cnd_a0000001", d1), /never replaced/);
  dec.run("cnd_a0000001", 2, "revoked", "reviewer", "rev-2", "regressed on main", T0 + 5);
  const mdig2 = hex("manifest-2");
  db.prepare("INSERT INTO ei_artifacts (digest,bucket,object_key,size_bytes,media_type,stored_at) VALUES (?,?,?,?,?,?)").run(mdig2, "releases", `sha256/${mdig2}`, 99, "application/json", T0);
  rel.run("rel_00000002", 2, mdig2, "release", "k1", T0 + 6);
  refuses("release member citing a superseded decision refused (revoked candidates stay out)", () => mem.run("rel_00000002", "cnd_a0000001", d1), /current decision/);
  check("release 1 keeps its member after the revocation (history is not rewritten)",
    db.prepare("SELECT COUNT(*) n FROM ei_release_members WHERE release_id='rel_00000001'").get().n === 1);
  cand.run("cnd_r0000001", "slow-test", s.digest, "processor", "proc-1", T0);
  const dr = Number(dec.run("cnd_r0000001", 1, "rejected", "reviewer", "rev-1", "noise", T0).lastInsertRowid);
  refuses("release member citing a rejected decision refused", () => mem.run("rel_00000002", "cnd_r0000001", dr), /must be admitted/);
  refuses("release member DELETE refused", () => db.prepare("DELETE FROM ei_release_members").run(), /immutable/);
  check("FK check clean after the scenario", db.prepare("PRAGMA foreign_key_check").all().length === 0);
}

// ── 4b. Guards of 0006: no replacement, no unnamed row, no second spelling ─
{
  const db = fresh(), s = seedCore(db);
  const state = () => JSON.stringify(["ei_schema_versions", "ei_candidates", "ei_admission_decisions"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
  db.prepare("INSERT INTO ei_candidates (id, kind, content_digest, proposer_role, proposer_id, proposed_at) VALUES (?, ?, ?, ?, ?, ?)").run("cnd_g0000001", "flaky-test", s.digest, "processor", "proposer-1", T0);
  const decide = (verb, id, who) => db.prepare(`${verb} INTO ei_admission_decisions (id, candidate_id, seq, decision, reviewer_role, reviewer_id, reason, decided_at) VALUES (?, 'cnd_g0000001', (SELECT COALESCE(MAX(seq), 0) + 1 FROM ei_admission_decisions), 'rejected', 'reviewer', ?, 'synthetic', ?)`).run(id, who, T0);
  for (const who of ["Proposer-1", " proposer-1 ", "PROPOSER-1"]) refuses(`decision: the proposer written as ${JSON.stringify(who)} is refused`, () => decide("INSERT", 1, who), /separation of duties/);
  decide("INSERT", 1, "reviewer-1");
  const before = state();
  refuses("decision: INSERT OR REPLACE cannot erase a recorded one", () => decide("INSERT OR REPLACE", 1, "reviewer-2"), /never replaced/);
  refuses("candidate: INSERT OR REPLACE cannot rewrite one", () => db.exec(`INSERT OR REPLACE INTO ei_candidates (id, kind, content_digest, proposer_role, proposer_id, proposed_at) VALUES ('cnd_g0000001', 'other', '${s.digest}', 'processor', 'proposer-2', ${T0})`), /never replaced/);
  refuses("schema versions: a row is never changed", () => db.exec("UPDATE ei_schema_versions SET name = 'x' WHERE version = 1"), /append-only/);
  refuses("schema versions: a row is never removed", () => db.exec("DELETE FROM ei_schema_versions"), /append-only/);
  refuses("candidate: a missing id is refused", () => db.exec(`INSERT INTO ei_candidates (id, kind, content_digest, proposer_role, proposer_id, proposed_at) VALUES (NULL, 'other', '${s.digest}', 'processor', 'p', ${T0})`), /id is required/);
  refuses("evidence: a transition cannot remove the id", () => db.exec("UPDATE ei_evidence SET id = NULL, state = 'admitted', decided_at = 9"), /key of a row never changes/);
  check("0006: the refused statements changed nothing", state() === before);
  const code = readdirSync(path.join(root, "tools/intel"), { recursive: true }).filter((f) => /\.(js|mjs)$/.test(f) && f !== path.join("lib", "infra.mjs")) // the migration checker only names the statement
   .filter((f) => /\bREPLACE\s+INTO\b/i.test(readFileSync(path.join(root, "tools/intel", f), "utf8")));
  check("no intel code uses INSERT OR REPLACE, which no delete trigger sees", code.length === 0, code);
}

// ── 5. Query plans: hot lookups use indexes ───────────────────────────────
{
  const db = fresh();
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
  const cases = [
    ["artifact by digest (any bucket)", "SELECT * FROM ei_artifacts WHERE digest = 'x'"],
    ["artifact by (bucket, digest)", "SELECT * FROM ei_artifacts WHERE bucket='evidence' AND digest='x'"],
    ["provenance by artifact", "SELECT * FROM ei_provenance WHERE artifact_digest = 'x'"],
    ["provenance by (repository, commit)", "SELECT * FROM ei_provenance WHERE repository='o/r' AND commit_sha='x'"],
    ["evidence queue by state", "SELECT * FROM ei_evidence WHERE state='staged' ORDER BY staged_at LIMIT 50"],
    ["current decision for a candidate", "SELECT * FROM ei_admission_decisions WHERE candidate_id='c' ORDER BY seq DESC LIMIT 1"],
    ["candidates citing an evidence row", "SELECT candidate_id FROM ei_candidate_evidence WHERE evidence_id='e'"],
    ["releases containing a candidate", "SELECT release_id FROM ei_release_members WHERE candidate_id='c'"],
  ];
  for (const [name, sql] of cases) {
    const p = plan(sql);
    check(`EXPLAIN: ${name} uses an index, no full scan`, /USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY|USING PRIMARY KEY/.test(p) && !/^SCAN |\| SCAN /.test(p) && !/TEMP B-TREE/.test(p), p);
  }
}

// ── 6. Contract drift ─────────────────────────────────────────────────────
{
  check("contract is versioned and provisional", CONTRACT.schema === "intel.d1-schema" && CONTRACT.version === 1 && CONTRACT.status === "provisional");
  check("contract lists every migration file in order",
    JSON.stringify(CONTRACT.migrations.map((m) => m.file)) === JSON.stringify(FILES), { contract: CONTRACT.migrations.map((m) => m.file), files: FILES });
  for (const m of CONTRACT.migrations) {
    const actual = hex(readFileSync(path.join(DIR, m.file), "utf8"));
    check(`contract checksum matches ${m.file} (an applied migration is never edited; add a new one)`, actual === m.sha256, { expected: m.sha256, actual });
  }
  check("migration numbering is 0001.. contiguous", FILES.every((f, i) => f.startsWith(String(i + 1).padStart(4, "0") + "_")));
  check("current_schema_version equals the migration count", CONTRACT.current_schema_version === FILES.length);
  const db = fresh();
  const live = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND substr(name, 1, 3) = 'ei_' ORDER BY name").all().map((r) => r.name);
  check("contract names exactly the ei_* tables", JSON.stringify(Object.keys(CONTRACT.tables).sort()) === JSON.stringify(live), { live });
  for (const t of live) {
    const c = CONTRACT.tables[t] || {};
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((x) => x.name);
    const fks = db.prepare(`PRAGMA foreign_key_list(${t})`).all().map((k) => `${k.from} -> ${k.table}.${k.to}`);
    const il = db.prepare(`PRAGMA index_list(${t})`).all();
    const uniq = il.filter((i) => i.unique && i.origin !== "pk").map((i) => db.prepare(`PRAGMA index_info(${i.name})`).all().map((x) => x.name).join(",")).sort();
    const idx = il.filter((i) => i.origin === "c").map((i) => i.name).sort();
    const trg = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name").all(t).map((x) => x.name);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    check(`contract matches ${t}: columns, FKs, unique keys, indexes, triggers`,
      same(c.columns, cols) && same(c.foreign_keys, fks) && same(c.unique, uniq) && same(c.indexes, idx) && same(c.triggers, trg),
      { cols, fks, uniq, idx, trg });
  }
  check("contract file is byte-identical to the generator's output (node tools/intel/lib/d1-schema.mjs --check)",
    readFileSync(CONTRACT_PATH, "utf8") === serialize(buildContract()));
  check("describeTables agrees with the contract (independent PRAGMA reads above)",
    JSON.stringify(describeTables(db)) === JSON.stringify(CONTRACT.tables));
  check("every ei_* table except the version table and links has an UPDATE- or transition-guard trigger (quota windows may be pruned; the upkeep row is a cursor)",
    live.filter((t) => !["ei_schema_versions", "ei_quota_counters", "ei_upkeep"].includes(t)).every((t) => (CONTRACT.tables[t].triggers || []).length > 0));
  // Boundary: a separate database. Production migrations/ already has
  // market-intel tables named intel_* (0004_market_intel.sql); this schema
  // uses the ei_ prefix so the two can never be confused or collide.
  const prodSql = readdirSync(path.join(root, "migrations")).filter((f) => f.endsWith(".sql"))
    .map((f) => readFileSync(path.join(root, "migrations", f), "utf8")).join("\n");
  const prodTables = new Set([...prodSql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)/gi)].map((m) => m[1].toLowerCase()));
  check("production migrations/ is readable and defines tables", prodTables.size > 10);
  check("no production table starts with ei_ and none shares a name with this schema",
    ![...prodTables].some((t) => t.startsWith("ei_") || live.includes(t)), [...prodTables].filter((t) => t.startsWith("ei_")));
  check("every table in this schema is ei_-prefixed",
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().every((r) => r.name.startsWith("ei_")));
}

// ---------- 0005: the knowledge event logs ----------
{
  const d1 = new D1(DIR), dg = (s) => `sha256:${hex(s)}`, at = (d) => `2026-12-${String(d).padStart(2, "0")}T00:00:00Z`;
  const load = async (stream) => loadLog(d1, stream);
  // Crosswalk and rights: built, saved, loaded and replayed by the libraries themselves.
  const xw = X.createStore();
  const add = (uri, content, d) => X.ingest(xw, { kind: "resource", agent_id: "collector-a", agent_ref: uri, source: { system: "synthetic", uri }, source_revision: "r1", content_digest: dg(content), observed_at: at(d) });
  add("doc://synthetic/\u00e9\u4e2d\ud83d\ude00", "same", 1); add("doc://synthetic/b", "same", 2);
  let head = await saveLog(d1, "crosswalk", (await load("crosswalk")).head, xw.log);
  const [cand] = X.pending(xw);
  const merged = X.decide(xw, { candidate_id: cand.candidate_id, decision: "merge", survivor: cand.a, reviewer: "reviewer-1", reason: "synthetic duplicate", at: at(3) }, { authorize: (w) => w === "reviewer-1" });
  head = await saveLog(d1, "crosswalk", head, xw.log);
  const back = await load("crosswalk");
  check("event log: a crosswalk with a reviewed merge, saved in two steps, replays to the same store", merged.ok === true && head.seq === xw.log.length && X.snapshot(X.replay(back.log)) === X.snapshot(xw) && back.head.hash === head.hash, merged);
  const ledger = R.createLedger(), id = X.resolve(xw, { kind: "resource", system: "synthetic", uri: "doc://synthetic/b" }).canonical_id, steward = { authorize: (w) => w === "steward" };
  const g = R.recordRight(ledger, xw, { subject: id, use: "storage", state: "granted", source: "licence", licence_ref: "LIC-SYN-1", grantor: "synthetic-owner", valid_from: at(1), recorded_by: "steward", recorded_at: at(4) }, steward);
  R.revoke(ledger, xw, { subject: id, uses: ["storage"], reason: "synthetic withdrawal", revoked_by: "steward", at: at(6) }, steward);
  await saveLog(d1, "rights", { seq: 0, hash: "0".repeat(64) }, ledger.log);
  const led = { ...R.createLedger(), log: (await load("rights")).log };
  const view = (l, d) => JSON.stringify(R.evaluate(l, X.replay(back.log), id, "storage", at(d)));
  check("event log: rights loaded again answer the same before and after a revocation", g.ok && R.evaluate(led, xw, id, "storage", at(5)).permitted && !R.evaluate(led, xw, id, "storage", at(7)).permitted && view(led, 5) === view(ledger, 5) && view(led, 7) === view(ledger, 7));
  const adm = A.createAdmission(), deps = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit: () => ({ permitted: true }) };
  const s = A.apply(adm, { command: "submit", at: at(1), actor: { role: "processor", id: "intel-processor" }, submission: { contract: "intel.admission-state.v1", subject: { kind: "repair-pattern", id: "rp-1", digest: dg("v1"), data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector-1" }, evidence: [], reviewer_must_not_be: [] } }, deps);
  A.apply(adm, { command: "approve", at: at(2), actor: { role: "reviewer", id: "reviewer-a" }, item_id: s.entry.item_id }, deps);
  await saveLog(d1, "admission", { seq: 0, hash: "0".repeat(64) }, adm.log);
  const audit = Z.createAuthzAudit(); Z.recordDecision(audit, { at: at(1), command: "approve" }, { allow: false, reason: "malformed-request" });
  await saveLog(d1, "reviewer-authz", { seq: 0, hash: "0".repeat(64) }, audit.log);
  check("event log: admission and authorization audits, a refusal included, still pass their own verification", s.ok && adm.log.length === 2 && A.verifyAudit((await load("admission")).log).ok && A.snapshot(A.replay((await load("admission")).log)) === A.snapshot(adm) && Z.verifyAuthzAudit((await load("reviewer-authz")).log).ok);

  // Two reviewers decide on the same view: one is saved, the other is told to look again.
  const a = X.replay(back.log), b = X.replay(back.log), obs = (st, n) => X.ingest(st, { kind: "resource", agent_id: "collector-a", agent_ref: n, source: { system: "synthetic", uri: `doc://synthetic/${n}` }, source_revision: "r1", content_digest: dg(n), observed_at: at(8) });
  obs(a, "x"); obs(b, "y");
  const both = await Promise.all([saveLog(d1, "crosswalk", back.head, a.log), saveLog(d1, "crosswalk", back.head, b.log)]);
  check("event log: of two saves on one view exactly one wins, and the loser changes nothing", both.filter(Boolean).length === 1 && (await load("crosswalk")).log.length === (both[0] ? a : b).log.length, both);
  const won = both.find(Boolean), logOf = (both[0] ? a : b).log;
  check("event log: the same save sent again is recognised, not appended", (await saveLog(d1, "crosswalk", back.head, logOf)).hash === won.hash && (await load("crosswalk")).head.seq === won.seq);
  const batch = d1.batch.bind(d1);
  d1.batch = async () => { throw new Error("d1 unavailable"); };
  check("event log: a store failure is an error, never reported as saved or as a conflict", await saveLog(d1, "crosswalk", won, [...logOf, { type: "x" }]).then(() => false, (e) => /unavailable/.test(e.message)));
  d1.batch = batch;
  check("event log: a save is all or nothing", await saveLog(d1, "crosswalk", won, [...logOf, { type: "x" }, { type: "y".repeat(300000) }]).then(() => false, () => true) && (await load("crosswalk")).head.seq === won.seq);
  check("event log: too many events, a shortened log and an unknown stream are refused", (await Promise.all([saveLog(d1, "rights", { seq: 0, hash: "0".repeat(64) }, Array(MAX_SAVE + 1).fill({})), saveLog(d1, "rights", { seq: 5, hash: "0".repeat(64) }, []), saveLog(d1, "other", { seq: 0, hash: "" }, []), loadLog(d1, "other")].map((p) => p.then(() => false, () => true)))).every(Boolean));
  const many = new D1(DIR); let h = { seq: 0, hash: "0".repeat(64) }; const big = Array.from({ length: 1200 }, (_, i) => ({ i }));
  for (let n = 400; n <= 1200; n += 400) h = await saveLog(many, "rights", h, big.slice(0, n));
  const all = await loadLog(many, "rights", { expect: h });
  check("event log: a log longer than one page loads whole and in order", all.log.length === 1200 && all.log.every((e, i) => e.i === i));

  // One register export is about 4,700 events, all in one save.
  const whole = Array.from({ length: 4716 }, (_, i) => ({ i, note: i % 7 ? 'q"\\ \u00e9' : "n".repeat(3000) })), wide = new D1(DIR), calls = [];
  const send = wide.batch.bind(wide); wide.batch = (st) => { calls.push(st.length); return send(st); };
  const wideHead = await saveLog(wide, "crosswalk", { seq: 0, hash: "0".repeat(64) }, whole);
  check("event log: a whole register is one save in few statements, and reads back the same", JSON.stringify((await loadLog(wide, "crosswalk", { expect: wideHead })).log) === JSON.stringify(whole) && calls.length === 1 && calls[0] < 40, calls);

  const ins = (seq, prev) => `INSERT OR REPLACE INTO ei_event_log (stream, seq, event_json, prev_hash, hash, recorded_at) VALUES ('rights', ${seq}, '{}', '${prev}', '${"a".repeat(64)}', 1)`;
  refuses("event log: INSERT OR REPLACE cannot rewrite an event", () => many.db.exec(ins(3, h.hash)), /not the next event/);
  refuses("event log: a gap is refused", () => many.db.exec(ins(1202, h.hash)), /not the next event/);
  refuses("event log: an event on another history is refused", () => many.db.exec(ins(1201, "b".repeat(64))), /not the next event/);
  refuses("event log: no update", () => many.db.exec("UPDATE ei_event_log SET event_json = '{}'"), /append-only/);
  refuses("event log: no delete", () => many.db.exec("DELETE FROM ei_event_log"), /append-only/);
  // Someone with full database access removes the guards.
  const throws = (d, o) => loadLog(d, "rights", o).then(() => false, () => true);
  many.db.exec("DROP TRIGGER trg_ei_event_log_no_update; DROP TRIGGER trg_ei_event_log_no_delete");
  many.db.exec("DELETE FROM ei_event_log WHERE seq > 1100");
  check("event log: a truncated log is found when a head was recorded elsewhere", !(await throws(many)) && await throws(many, { expect: h }));
  {
    // An event with a valid hash of its own, but written on top of another history.
    const [r] = many.db.prepare("SELECT * FROM ei_event_log WHERE seq = 1100").all(), prev = "c".repeat(64);
    many.db.prepare("UPDATE ei_event_log SET prev_hash = ?, hash = ? WHERE seq = 1100").run(prev, hex(`rights\n1100\n${prev}\n${r.event_json}`));
    check("event log: an event from another history is found", await throws(many));
    many.db.prepare("UPDATE ei_event_log SET prev_hash = ?, hash = ? WHERE seq = 1100").run(r.prev_hash, r.hash);
    check("event log: and the restored one verifies", !(await throws(many)));
  }
  many.db.exec("UPDATE ei_event_log SET event_json = '{\"i\":-1}' WHERE seq = 700");
  check("event log: a changed event is found", await throws(many));
  check("event log: the streams are the table's", STREAMS.every((x) => readFileSync(path.join(DIR, "0005_intel_event_log.sql"), "utf8").includes(`'${x}'`)) && STREAMS.length === 4);
}
// Append-only triggers do not run for REPLACE, so no intel code may use it.
{
  const files = readdirSync(path.join(root, "tools/intel"), { recursive: true }).map(String).filter((f) => /\.(m?js|sql)$/.test(f) && !f.endsWith("lib/infra.mjs"));
  const hits = files.filter((f) => /\bREPLACE\s+INTO\b|\bOR\s+REPLACE\b/.test(readFileSync(path.join(root, "tools/intel", f), "utf8").replace(/^\s*(--|\/\/).*$/gm, "")));
  check("no intel code or migration uses INSERT OR REPLACE, which skips the append-only triggers", files.length > 50 && hits.length === 0, hits);
}

const nfail = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
