/* Independent verification of INT-020..INT-024 (#1088, #1089, #1090, #1091,
 * #1092). The checks are written from each issue's acceptance criteria, not
 * from the authors' suites, and concentrate on what those suites leave out.
 * Record: docs/verification/2026-12-22-int-020-024.md.
 *
 * The register checks use a small contract of their own, so they do not
 * depend on the version of tools/intel/contracts/master-register.*.json.
 *
 * Offline, synthetic data only. Standalone: node test/intel-verification-020-024.mjs
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "./d1.mjs";
import { createCas, recordArtifact, storeArtifact, reconcile } from "../tools/intel/lib/cas.mjs";
import { MemoryR2 } from "../tools/intel/lib/r2-memory.mjs";
import { loadExport, planImport, importSnapshot } from "../tools/intel/lib/register.mjs";
import * as X from "../tools/intel/lib/crosswalk.js";
import * as R from "../tools/intel/lib/rights.js";
import * as B from "../tools/intel/lib/backup.js";
import * as rehearsal from "../scripts/intel-backup-rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "tools/intel/infra/migrations");
const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail).slice(0, 900)}` : ""}`);
}
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? `${e.name}: ${e.message}`; } };

// ── #1088 R2 CAS ───────────────────────────────────────────────────────────
{
  const db = new D1(MIG); const r2 = new MemoryR2();
  const cas = createCas({ bucket: r2, bucketName: "evidence" });
  const many = await Promise.all(Array.from({ length: 20 }, () => cas.put("same bytes")));
  check("1088 dedup: 20 concurrent puts of the same bytes store one object, once", r2.objects.size === 1 && r2.puts === 1 && many.filter((x) => x.status === "stored").length === 1);
  const digest = many[0].digest;
  check("1088 dedup: the key is the sha256 computed independently", digest === sha("same bytes") && r2.objects.has(`sha256/${digest}`));

  // A caller that reuses its buffer while put() is awaiting must not get other bytes stored under the digest.
  const buf = enc("original"); const p = cas.put(buf); buf.set(enc("tampered"));
  const c = await p.then((x) => x, (e) => e);
  let honest = true;
  for (const [k, o] of r2.objects) if (sha(o.bytes) !== k.slice(7)) honest = false;
  check("1088 corruption: mutating the buffer during put never leaves bytes under a wrong digest", honest, String(c));

  let served = 0;
  for (let i = 0; i < 10; i++) { const b = enc("same bytes"); b[i] ^= 1; r2.tamper(`sha256/${digest}`, b); if (await codeOf(() => cas.get(digest)) !== "corrupt-object") served++; }
  check("1088 corruption: a one-bit flip at every byte position is detected and not served", served === 0, served);
  const before = r2.puts;
  check("1088 overwrite: a put over a corrupt object is refused and writes nothing", await codeOf(() => cas.put("same bytes")) === "existing-corrupt" && r2.puts === before);
  r2.tamper(`sha256/${digest}`, "same bytes");

  await storeArtifact({ cas, db, bytes: "same bytes", mediaType: "text/plain", now: () => 1 });
  check("1088 overwrite: a second row with a different media type is a conflict, not an update",
    await codeOf(() => recordArtifact(db, { bucketName: "evidence", digest, size: 10, mediaType: "text/html", storedAt: 2 })) === "metadata-conflict"
    && await db.prepare("SELECT media_type FROM ei_artifacts WHERE digest = ?").bind(digest).first("media_type") === "text/plain");

  // A listing that says "truncated" but gives no cursor cannot be reported as a clean, complete reconciliation.
  const cut = { ...bindAll(r2), list: async () => ({ objects: [], truncated: true }) };
  const rep = await reconcile({ bucket: cut, bucketName: "evidence", db }).catch((e) => ({ threw: e.code }));
  check("1088 reconcile: an incomplete R2 listing is an error, never 'missing-object' findings or a clean report", rep.threw === "list-incomplete", rep);
}
function bindAll(o) { return Object.fromEntries(["head", "get", "put", "list"].map((k) => [k, o[k].bind(o)])); }

// ── #1089 Master Register ──────────────────────────────────────────────────
const CODES = { "missing-sheet": "warning", "unknown-sheet": "warning", "missing-required-column": "blocking", "duplicate-column": "blocking", "csv-malformed": "blocking", "secret-like-value": "blocking", "duplicate-id": "warning", "ragged-row": "warning", "extra-column": "info" };
const CONTRACT = {
  register_id: "synthetic-register", version: 1, deviation_codes: CODES,
  export: { methods: ["offline-export"], max_file_bytes: 1 << 20, max_rows_per_sheet: 5000, file_name_pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}\\.csv$" },
  sheets: { Log: { id_column: "ID", columns: [{ name: "ID", type: "text", required: true }, { name: "Note", type: "text" }] } },
};
const bundleOf = (csv, { at = "2026-12-20T00:00:00Z", rows = 1, name = "Log", extra = {} } = {}) => loadExport({
  manifestBytes: JSON.stringify({ schema: "intel.register-export-manifest", version: 1, register_id: "synthetic-register", method: "offline-export", exported_at: at, contract_version: 1, sheets: [{ name, file: "log.csv", sha256: sha(csv), rows }], ...extra }),
  files: { "log.csv": csv },
}, CONTRACT);
async function registerEnv() { const db = new D1(MIG); const r2 = new MemoryR2(); return { db, r2, cas: createCas({ bucket: r2, bucketName: "evidence" }) }; }
const n = (db, t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).first("n");
// Built at run time so no secret-shaped literal is in the repository.
const FAKE_TOKEN = ["gh", "p_"].join("") + "A".repeat(36);
{
  const e = await registerEnv();
  const run = async (csv, o) => importSnapshot({ ...e, bundle: await bundleOf(csv, o), contract: CONTRACT, now: () => 1 });
  const big = "ID,Note\n" + Array.from({ length: 500 }, (_, i) => `R-${i},"note, ${i}\nline 2"`).join("\n") + "\n";
  const a = await run(big, { rows: 500 });
  const ids = (await e.db.prepare("SELECT row_id FROM ei_register_rows").all()).results.map((r) => r.row_id);
  check("1089 reconcile: 500 rows with quotes, commas and newlines reconcile by count and id", a.report.counts_reconcile && ids.length === 500 && new Set(ids).size === 500 && ids.every((id) => /^R-\d+$/.test(id)));
  const again = await run(big, { rows: 500, at: "2026-12-21T00:00:00Z" });
  check("1089 no duplicate writes: the same rows in a newer export add membership only", again.status === "imported" && await n(e.db, "ei_register_rows") === 500 && again.report.sheets[0].unchanged === 500);
  const replayed = await run(big, { rows: 500, at: "2026-12-21T00:00:00Z" });
  check("1089 no duplicate writes: replaying an export writes nothing", replayed.status === "already-imported" && replayed.writes.d1 === 0 && replayed.writes.r2 === 0);
}
{
  const e = await registerEnv();
  const run = async (csv, o) => importSnapshot({ ...e, bundle: await bundleOf(csv, o), contract: CONTRACT, now: () => 1 });
  await run("ID,Note\nA,1\nB,1\nC,1\n", { rows: 3 });
  const r = await run("ID,Note\nA,1\nA,2\nB,1,extra\n", { rows: 3, at: "2026-12-21T00:00:00Z" });
  const s = r.report.sheets[0];
  check("1089 reconcile: a row rejected in this export (duplicate id A, ragged B) is not reported as removed; C is", JSON.stringify(s.removed) === '["C"]', { removed: s.removed, not_removed: s.removed_unknown });
}
{
  // Secrets: "Nothing is stored at all", and "never the value", wherever the value is.
  const cases = [
    ["in a sheet whose CSV does not parse", `ID,Note\nA,"${FAKE_TOKEN}\n`, {}],
    ["in the header row", `ID,${FAKE_TOKEN}\nA,1\n`, {}],
    ["in the id column", `ID,Note\n${FAKE_TOKEN},1\n`, {}],
    ["in a sheet the contract does not know", `ID,Note\nA,${FAKE_TOKEN}\n`, { name: "Other" }],
    ["in a manifest value", "ID,Note\nA,1\n", { extra: { exported_by: FAKE_TOKEN } }],
    ["in a sheet name", "ID,Note\nA,1\n", { name: FAKE_TOKEN }],
  ];
  for (const [where, csv, o] of cases) {
    const e = await registerEnv();
    let out;
    try { out = await importSnapshot({ ...e, bundle: await bundleOf(csv, o), contract: CONTRACT, now: () => 1 }); } catch (x) { out = { status: "threw", code: x.code, message: x.message, detail: x.detail }; }
    const stored = e.r2.objects.size + await n(e.db, "ei_register_snapshots");
    const refused = out.status === "refused" || out.code === "manifest-credential";
    check(`1089 secrets: a token ${where} refuses the import with no writes`, refused && stored === 0, { status: out.status, code: out.code, stored });
    check(`1089 secrets: a token ${where} is not echoed in the result`, !JSON.stringify(out).includes(FAKE_TOKEN));
  }
}
{
  const e = await registerEnv();
  const run = async (csv, o) => importSnapshot({ ...e, bundle: await bundleOf(csv, o), contract: CONTRACT, now: () => 1 });
  await run("ID,__proto__\nA,first\n");
  const r = await run("ID,__proto__\nA,second\n", { at: "2026-12-21T00:00:00Z" });
  const data = (await e.db.prepare("SELECT data_json d FROM ei_register_rows ORDER BY version").all()).results.map((x) => x.d);
  check("1089 reconcile: a column named __proto__ keeps its data, and a change in it is a new version", r.report.totals.changed === 1 && data.length === 2 && data[1].includes("second"), { data, totals: r.report.totals });
  const odd = await bundleOf("ID,Note\nA,1\n", { name: "constructor" }).then((b) => planImport(b, CONTRACT)).catch((x) => ({ deviations: [], threw: x.message }));
  check("1089 bundle: a sheet named 'constructor' is an unknown sheet, not a crash", odd.deviations.some((d) => d.code === "unknown-sheet"), odd.threw);
}

// ── #1090 crosswalk ────────────────────────────────────────────────────────
const AT = (d, h = 0) => new Date(Date.UTC(2026, 0, d, h)).toISOString().replace(".000Z", "Z");
const obs = (agent, ref, uri, { system = "repo", body = uri, rev = "r1", kind = "resource", at = AT(1), ...more } = {}) =>
  ({ kind, agent_id: agent, agent_ref: ref, source: { system, uri }, source_revision: rev, content_digest: "sha256:" + sha(body), observed_at: at, ...more });
const ok = { authorize: () => true };
{
  const s = X.createStore();
  const stream = Array.from({ length: 60 }, (_, i) => obs(`agent-${i % 4}`, `ref-${i % 7}-${i % 3}`, `file-${i % 11}.md`, { rev: `r${i % 2}`, body: `b${i % 5}`, at: AT(1 + (i % 9)) }));
  for (const o of stream) X.ingest(s, o);
  const snap = X.snapshot(s); const len = s.log.length;
  const res = [...stream].reverse().map((o) => X.ingest(s, { ...o, observed_at: AT(20) }).result);
  check("1090 replay: 60 observations replayed out of order and later change nothing", res.every((x) => x === "duplicate_replay") && s.log.length === len && X.snapshot(s) === snap);
  check("1090 replay: the log rebuilds the same store", X.snapshot(X.replay(s.log)) === snap);
  check("1090 ambiguity: nothing merged without a decision", s.merged_into.size === 0);
}
{
  const s = X.createStore();
  const a = X.ingest(s, obs("agent-1", "x", "b|c", { system: "a" }));
  const b = X.ingest(s, obs("agent-2", "y", "c", { system: "a|b" }));
  check("1090 identity: two sources whose names join to the same text never share an item (the ambiguous one is refused)", a.ok && b.rejection?.code === "invalid_field" && s.canonicals.size === 1 && X.resolve(s, { kind: "resource", system: "a|b", uri: "c" }).status === "unknown", { a, b });
}
{
  const s = X.createStore();
  X.ingest(s, obs("team", "bot/7", "one.md"));
  const other = X.resolve(s, { agent_id: "team/bot", agent_ref: "7" });
  check("1090 identity: 'team/bot' + '7' does not answer for 'team' + 'bot/7'", other.status === "unknown" && X.ingest(s, obs("team/bot", "7", "two.md")).rejection?.field === "agent_id" && X.resolve(s, { agent_id: "team", agent_ref: "bot/7" }).status === "resolved", other);
}
{
  const s = X.createStore();
  X.ingest(s, obs("agent-1", "f", "one.md", { body: "same" }));
  X.ingest(s, obs("agent-9", "unrelated", "nine.md"));
  const c = X.ingest(s, obs("agent-2", "g", "two.md", { body: "same" })).candidates[0];
  const d = X.decide(s, { candidate_id: c, decision: "alias", survivor: X.canonicalIdFor("resource", "repo", "one.md"), alias: "agent:agent-9/unrelated", reviewer: "rev", reason: "r", at: AT(2) }, ok);
  check("1090 decisions: a decision on one candidate cannot repoint an unrelated agent's alias", d.ok === false, d);
}

// ── #1091 rights ───────────────────────────────────────────────────────────
function world(uris) {
  const s = X.createStore(); const ids = {};
  for (const u of uris) ids[u] = X.ingest(s, obs("collector", u, u)).canonical_id;
  return { s, ids, l: R.createLedger() };
}
const right = (subject, use, o = {}) => ({ subject, use, state: "granted", source: "licence", licence_ref: "LIC-1", grantor: "g", valid_from: AT(1), recorded_by: "steward", recorded_at: AT(1), ...o });
const grantAll = (w, id, uses, o) => { for (const u of uses) { const r = R.recordRight(w.l, w.s, right(id, u, o), ok); if (!r.ok) throw new Error(JSON.stringify(r)); } };
{
  // Every subset of the six grants, against an independent statement of the rule.
  const need = { storage: ["storage"], indexing: ["storage", "indexing"], rag: ["storage", "indexing", "rag"], training: ["storage", "training"], commercial: ["storage", "commercial"], redistribution: ["storage", "redistribution"] };
  let wrong = 0;
  for (let m = 0; m < 64; m++) {
    const w = world(["a"]); const have = R.USES.filter((_, i) => m & (1 << i));
    grantAll(w, w.ids.a, have);
    for (const u of R.USES) if (R.evaluate(w.l, w.s, w.ids.a, u, AT(2)).permitted !== need[u].every((q) => have.includes(q))) wrong++;
  }
  check("1091 matrix: all 64 grant combinations x 6 uses permit exactly the uses whose own and required grants exist", wrong === 0, wrong);
}
const revoke = (w, id, uses, at) => R.revoke(w.l, w.s, { subject: id, uses, reason: "licence withdrawn", revoked_by: "steward", at }, ok);
{
  const w = world(["a"]); grantAll(w, w.ids.a, ["storage", "training"], { valid_from: AT(10) });
  revoke(w, w.ids.a, ["training"], AT(5));
  const r = R.evaluate(w.l, w.s, w.ids.a, "training", AT(12));
  check("1091 revocation: one backdated to before the grant's start still denies", !r.permitted && r.reason === "revoked", r);
}
{
  const w = world(["a"]); grantAll(w, w.ids.a, ["storage", "training"]);
  grantAll(w, w.ids.a, ["training"], { valid_from: AT(20) }); // a renewal already on file
  revoke(w, w.ids.a, ["training"], AT(10));
  const at = (d) => R.evaluate(w.l, w.s, w.ids.a, "training", AT(d));
  check("1091 revocation: a grant already on file with a later start does not lift it", !at(21).permitted, at(21));
  check("1091 revocation: history before it is unchanged", at(9).permitted);
  const same = R.recordRight(w.l, w.s, right(w.ids.a, "training", { valid_from: AT(22) }), ok);
  const fresh = R.recordRight(w.l, w.s, right(w.ids.a, "training", { valid_from: AT(22), licence_ref: "LIC-2" }), ok);
  check("1091 re-grant: refused on the revoked licence, allowed on a new one (owner decision 2026-12-19)", same.rejection?.code === "licence_ref_revoked" && fresh.ok && at(23).permitted, { same, fresh, at: at(23) });
}
{
  const w = world(["a"]); grantAll(w, w.ids.a, ["storage", "training"]);
  revoke(w, w.ids.a, ["training"], AT(10));
  grantAll(w, w.ids.a, ["training"], { valid_from: AT(11), licence_ref: "LIC-2" });
  revoke(w, w.ids.a, ["training"], AT(8)); // LIC-2 withdrawn too, by a later record with an earlier date
  const r = R.recordRight(w.l, w.s, right(w.ids.a, "training", { valid_from: AT(12), licence_ref: "LIC-2" }), ok);
  check("1091 re-grant: a licence withdrawn by a later-recorded, earlier-dated revocation cannot be re-recorded", r.rejection?.code === "licence_ref_revoked", r);
}
{
  const w = world(["a", "b", "c", "d"]);
  for (const k of ["a", "b", "c", "d"]) grantAll(w, w.ids[k], R.USES);
  const der = (child, parents) => R.recordDerivation(w.l, w.s, { child: w.ids[child], parents: parents.map((p) => w.ids[p]), recorded_by: "steward", recorded_at: AT(2) }, ok);
  der("b", ["a"]); der("c", ["b"]); der("d", ["c"]);
  const out = revoke(w, w.ids.a, ["storage"], AT(5));
  const blocked = ["a", "b", "c", "d"].every((k) => R.USES.every((u) => !R.evaluate(w.l, w.s, w.ids[k], u, AT(6)).permitted));
  check("1091 revocation: revoking storage at the root blocks all six uses on three levels of derived items, which the plan names", blocked && out.plan.derived.length === 3);
}

// ── #1092 backup and restore ───────────────────────────────────────────────
const pinOf = (b) => ({ expectedManifestSha256: b.manifest.manifest_sha256 });
{
  // The real chain: canonical migrations, real CAS writes, a real register import, then the documented table list.
  const db = new D1(MIG); const stores = Object.fromEntries(rehearsal.BUCKETS.map((b) => [b, new MemoryR2()]));
  const cas = createCas({ bucket: stores.evidence, bucketName: "evidence" });
  await importSnapshot({ db, cas, bundle: await bundleOf("ID,Note\nA,1\nB,2\n", { rows: 2 }), contract: CONTRACT, now: () => 1 });
  await importSnapshot({ db, cas, bundle: await bundleOf("ID,Note\nA,1\nB,3\nC,\n", { rows: 3, at: "2026-12-21T00:00:00Z" }), contract: CONTRACT, now: () => 2 });
  const bk = await B.createBackup({ db, r2: stores, tables: rehearsal.TABLES, createdAt: "2026-12-22T00:00:00Z", source: rehearsal.SOURCE, orphans: "error" }).catch((e) => ({ err: e.code, detail: e.detail }));
  const missed = (bk.findings ?? []).filter((f) => f.code === "table_not_in_spec").map((f) => f.subject);
  check("1092 coverage: the documented table list covers every table in tools/intel/infra/migrations", !bk.err && missed.length === 0, bk.err ? bk : missed);
  if (!bk.err) {
    const t = rehearsal.freshTarget();
    const rep = await B.restoreBackup(B.readBundle(B.bundleFiles(bk)), { ...t, target: rehearsal.TARGET, ...pinOf(bk) });
    let same = 0; const tables = ["ei_register_snapshots", "ei_register_rows", "ei_register_snapshot_rows", "ei_register_snapshot_sheets", "ei_register_deviations"];
    for (const name of tables) {
      const read = (d) => { try { return JSON.stringify(d.prepare(`SELECT * FROM ${name}`).all().map((r) => JSON.stringify(r)).sort()); } catch { return "absent"; } };
      if (read(db.db) === read(t.db)) same++;
    }
    check("1092 restore: a register written by the real importer comes back row for row", rep.ok && same === tables.length, { ok: rep.ok, same, findings: rep.findings.slice(0, 3) });
  }
}
{
  const src = await rehearsal.buildSynthetic();
  const bk = await B.createBackup({ db: src.db, r2: src.r2, tables: rehearsal.TABLES, createdAt: "2026-12-22T00:00:00Z", source: rehearsal.SOURCE, orphans: "error" });
  // Damage every file in the bundle in turn, one byte each.
  let missed = 0, wrote = 0;
  for (const [p, bytes] of bk.files) {
    if (!bytes.length) continue;
    const files = new Map(bk.files); const b = new Uint8Array(bytes); b[b.length >> 1] ^= 1; files.set(p, b);
    const t = rehearsal.freshTarget();
    const rep = await B.restoreBackup({ manifest: bk.manifest, files }, { ...t, target: rehearsal.TARGET, ...pinOf(bk) });
    if (rep.ok) missed++;
    if (t.db.prepare("SELECT COUNT(*) n FROM sqlite_master").get().n) wrote++;
  }
  check(`1092 integrity: one flipped byte in any of ${bk.files.size} files refuses the restore before any write`, missed === 0 && wrote === 0, { missed, wrote });
  const cut = { list: async () => ({ objects: [], truncated: true }), get: async () => null };
  check("1092 backup: an incomplete R2 listing refuses the backup", await codeOf(() => B.createBackup({ db: src.db, r2: cut, tables: rehearsal.TABLES, createdAt: "2026-12-22T00:00:00Z", source: rehearsal.SOURCE })) === "r2_list_incomplete");
  const t = rehearsal.freshTarget();
  const unpinned = await B.restoreBackup(bk, { ...t, target: rehearsal.TARGET });
  check("1092 pin: a restore without the out-of-band pin says so in its report", unpinned.findings.some((f) => f.code === "manifest_not_pinned"), unpinned.summary);

  const one = await B.createBackup({ db: src.db, r2: src.r2, tables: [{ ...rehearsal.TABLES[0], name: "EI_Schema_Versions" }], createdAt: "2026-12-22T00:00:00Z", source: rehearsal.SOURCE, orphans: "ignore" }).catch((e) => ({ err: e.code }));
  const rep = one.err ? null : await B.restoreBackup(one, { ...rehearsal.freshTarget(), target: rehearsal.TARGET, ...pinOf(one) });
  check("1092 backup: a table named in another case is refused or restorable, never an unrestorable 'good' backup", one.err || rep.ok, rep?.findings.slice(0, 2));
}
{
  // Physical bucket names are optional in the target; when a store per bucket is passed, each must be named.
  const src = await rehearsal.buildSynthetic();
  const bk = await B.createBackup({ db: src.db, r2: src.r2, tables: rehearsal.TABLES, createdAt: "2026-12-22T00:00:00Z", source: rehearsal.SOURCE });
  const bad = ["defiscoring-prod", "defi_health", "intel-live-copy", "intel-production", "evidence"];
  let accepted = [];
  for (const name of bad) for (const field of ["environment", "d1", "r2", "bucket"]) {
    const tg = structuredClone(rehearsal.TARGET);
    if (field === "environment") tg.environment = name; else if (field === "bucket") tg.r2.buckets = { evidence: name }; else tg[field].name = name;
    const t = rehearsal.freshTarget();
    const r = await B.restoreBackup(bk, { ...t, target: tg, ...pinOf(bk) });
    if (r.ok || r.summary.restored) accepted.push(`${field}=${name}`);
  }
  check("1092 isolation: production-like or unmarked names are refused in every target field", accepted.length === 0, accepted);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
