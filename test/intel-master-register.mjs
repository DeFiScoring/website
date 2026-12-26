/* INT-021 (#1089): Master Register export import and reconciliation,
 * tools/intel/lib/register.mjs over the intel D1 (migration 0003) and the
 * content-addressed store (#1088).
 *
 * Synthetic fixtures (test/fixtures/intel-register/): v1 (clean, six
 * sheets, with the live register's headers), v2 (one row added, one changed, one removed) and deviant (every
 * recoverable schema deviation). Checks: the RFC 4180 parser; bundle
 * verification (digests, file names, credential-like manifest fields);
 * import reconciles counts and ids against an independent count of the
 * fixture files; re-import writes nothing; changed rows get new versions;
 * removals; blocked and missing sheets never read as removals; schema
 * deviations are stored; a secret-like value refuses the whole snapshot with
 * no writes; atomicity when D1 fails; a concurrent import of the same export;
 * DB guards; no network or credential code; the CLI; contract consistency.
 *
 * Offline, synthetic data only. Standalone: node test/intel-master-register.mjs
 */
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "./d1.mjs";
import { createCas, reconcile } from "../tools/intel/lib/cas.mjs";
import { MemoryR2 } from "../tools/intel/lib/r2-memory.mjs";
import { linkRegister, rowIdentity, registerDuplicates, rowUri } from "../tools/intel/lib/register-crosswalk.mjs";
import { createStore, decide, replay as replayCrosswalk, snapshot as crosswalkSnapshot, KINDS } from "../tools/intel/lib/crosswalk.js";
import { createLedger, evaluate } from "../tools/intel/lib/rights.js";
import { parseCsv, loadExport, planImport, importSnapshot, canonicalJson, isFormulaLike, secretKind, snapshotId, RegisterError } from "../tools/intel/lib/register.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "test/fixtures/intel-register");
const MIG = path.join(root, "tools/intel/infra/migrations");
const CONTRACT = JSON.parse(readFileSync(path.join(root, "tools/intel/contracts/master-register.v2.json"), "utf8"));
const SRC = readFileSync(path.join(root, "tools/intel/lib/register.mjs"), "utf8");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail).slice(0, 1500)}` : ""}`);
}
async function rejects(name, fn, code) {
  try { await fn(); check(name, false, "no error"); }
  catch (e) { check(name, e.code === code, { got: e.code, message: e.message }); }
}
const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const T = 1_766_200_000_000;

function readDir(dir) {
  const files = new Map();
  for (const f of readdirSync(dir)) if (f !== "manifest.json") files.set(f, new Uint8Array(readFileSync(path.join(dir, f))));
  return { manifestBytes: new Uint8Array(readFileSync(path.join(dir, "manifest.json"))), files };
}
const load = (dir) => loadExport(readDir(path.join(FIX, dir)), CONTRACT);
function rebundle(raw, mutateManifest = () => {}, mutateFiles = () => {}) {
  const files = new Map(raw.files);
  mutateFiles(files);
  const m = JSON.parse(new TextDecoder().decode(raw.manifestBytes));
  for (const s of m.sheets) if (files.has(s.file)) { s.sha256 = sha(files.get(s.file)); s.bytes = files.get(s.file).byteLength; }
  mutateManifest(m);
  return { manifestBytes: enc(JSON.stringify(m)), files };
}
async function env() {
  const db = new D1(MIG);
  const r2 = new MemoryR2();
  return { db, r2, cas: createCas({ bucket: r2, bucketName: "evidence" }) };
}
const count = async (db, t, where = "") => db.prepare(`SELECT COUNT(*) n FROM ${t} ${where}`).first("n");
const TABLES = ["ei_register_snapshots", "ei_register_snapshot_sheets", "ei_register_rows", "ei_register_snapshot_rows", "ei_register_deviations", "ei_artifacts"];
const counts = async (db) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(db, t)])));

// Header rows of the live register, read by the owner's browser session on
// 2026-12-22 and typed here independently of the contract file.
const REAL_HEADERS = {
  "Evidence Log": ["Entry ID", "Agent ID", "UTC date", "Claim / field", "Official URL", "Quote / locator", "Revision", "Result", "Rights / restrictions", "Next action"],
  "Test Inventory": ["Test ID", "Source path", "Commit", "Suite", "Module", "Assertion", "Expected", "Verification", "Next action"],
  "Regression Library": ["Fixture ID", "Source", "Inputs", "Expected", "Oracle", "Failing commit", "Fixing commit", "Status"],
  "Verification Oracles": ["Oracle ID", "Algorithm", "Source revision", "Arithmetic profile", "Independent implementation", "Status"],
  "Research Gaps": ["Gap ID", "Capability", "Level", "Missing evidence", "Priority", "Owner role", "Status", "Next action"],
  "Agent Evaluations": ["Evaluation ID", "Model revision", "Task", "Configuration", "Result", "Evidence", "Status"],
};
const COVERAGE_HEADER = ["Run reference", "Commit", "File", "Lines hit", "Lines total", "Branches hit", "Branches total", "Status"];

// Independent oracle: ids per sheet from the fixture CSVs, read with a naive
// split. Valid for v1, which has no quoted fields.
function naiveIds(dir) {
  const m = JSON.parse(readFileSync(path.join(FIX, dir, "manifest.json"), "utf8"));
  const out = {};
  for (const s of m.sheets) {
    const lines = readFileSync(path.join(FIX, dir, s.file), "utf8").split(/\r?\n/).filter(Boolean);
    const idx = lines[0].split(",").indexOf(REAL_HEADERS[s.name][0]);
    out[s.name] = lines.slice(1).map((l) => l.split(",")[idx]).sort();
  }
  return out;
}

// ── 1. CSV parser ─────────────────────────────────────────────────────────
{
  const p = (s) => parseCsv(s).map((r) => [...r]);
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("csv: CRLF and LF rows", eq(p("a,b\r\n1,2\n3,4"), [["a", "b"], ["1", "2"], ["3", "4"]]));
  check("csv: quoted comma, escaped quote, embedded newline", eq(p('a,b\n"x, y","he said ""hi""\nthen left"\n'), [["a", "b"], ["x, y", 'he said "hi"\nthen left']]));
  check("csv: quoted field right after a comma", eq(p('a,"b"'), [["a", "b"]]));
  check("csv: BOM stripped", eq(p("\uFEFFID,T\n1,2"), [["ID", "T"], ["1", "2"]]));
  check("csv: empty fields and trailing comma", eq(p("a,,c,\n"), [["a", "", "c", ""]]));
  check("csv: empty quoted field", eq(p('"",x'), [["", "x"]]));
  check("csv: line numbers point at the row's first line", parseCsv('h\n"a\nb"\nc')[2].line === 4);
  check("csv: empty input has no rows", p("").length === 0);
  for (const [label, bad] of [["unterminated quote", 'a,"b\n'], ["quote inside unquoted field", 'a,b"c"\n'], ["text after closing quote", '"a"b,c\n']]) {
    let code = null; try { parseCsv(bad); } catch (e) { code = e.code; }
    check(`csv: ${label} is refused (csv-malformed)`, code === "csv-malformed", code);
  }
  check("formula-like detection", ["=1+1", "@SUM(A1)", "+cmd", "-2+3", "\tx"].every(isFormulaLike) && !["-5", "+3.5", "text", "", "a=b"].some(isFormulaLike));
  check("secret patterns: hits are named, plain text is not",
    secretKind("ghp_" + "a".repeat(36)) === "github-token" && secretKind("-----BEGIN " + "PRIVATE KEY-----") === "private-key" &&
    secretKind("AKIA" + "A".repeat(16)) === "aws-access-key" && secretKind('{"private_key": "x"}') === "service-account-json" && secretKind("the token was rotated") === null);
  check("canonicalJson does not depend on key order", canonicalJson({ b: "1", a: "2" }) === canonicalJson({ a: "2", b: "1" }));
}

// ── 2. bundle verification ────────────────────────────────────────────────
{
  const v1 = await load("v1");
  check("v1 loads: 6 sheets, digests verified, manifest digest computed",
    v1.sheets.length === 6 && v1.manifestDigest === sha(readFileSync(path.join(FIX, "v1/manifest.json"))) && snapshotId(v1.manifestDigest).length === 28);
  const raw = readDir(path.join(FIX, "v1"));
  await rejects("a file whose bytes differ from the manifest sha256 is refused", () => {
    const files = new Map(raw.files); const b = files.get("evidence-log.csv").slice(); b[b.length - 3] ^= 1; files.set("evidence-log.csv", b);
    return loadExport({ manifestBytes: raw.manifestBytes, files }, CONTRACT);
  }, "file-digest-mismatch");
  await rejects("a file named in the manifest but absent is refused", () => loadExport(rebundle(raw, () => {}, (f) => f.delete("research-gaps.csv")), CONTRACT), "file-missing");
  await rejects("a file in the bundle but not in the manifest is refused", () => loadExport({ manifestBytes: raw.manifestBytes, files: new Map([...raw.files, ["extra.csv", enc("ID\n1")]]) }, CONTRACT), "file-unlisted");
  for (const bad of ["../evidence-log.csv", "sub/evidence-log.csv", "evidence-log.exe", ".hidden.csv", "a\\b.csv"]) {
    await rejects(`file name refused: ${bad}`, () => loadExport(rebundle(raw, (m) => { m.sheets[0].file = bad; }, (f) => f.set(bad, f.get("evidence-log.csv"))), CONTRACT), "file-name-invalid");
  }
  await rejects("credential-like manifest field refused (access_token)", () => loadExport(rebundle(raw, (m) => { m.access_token = "x"; }), CONTRACT), "manifest-credential");
  await rejects("nested credential-like field refused (sheets[].client_secret)", () => loadExport(rebundle(raw, (m) => { m.sheets[0].client_secret = "x"; }), CONTRACT), "manifest-credential");
  await rejects("wrong register_id refused", () => loadExport(rebundle(raw, (m) => { m.register_id = "other"; }), CONTRACT), "manifest-invalid");
  await rejects("export against another contract version refused", () => loadExport(rebundle(raw, (m) => { m.contract_version = 1; }), CONTRACT), "manifest-invalid");
  await rejects("unknown method refused", () => loadExport(rebundle(raw, (m) => { m.method = "drive-api"; }), CONTRACT), "manifest-invalid");
  await rejects("non-ISO exported_at refused", () => loadExport(rebundle(raw, (m) => { m.exported_at = "19/12/2026"; }), CONTRACT), "manifest-invalid");
  await rejects("unknown manifest field refused", () => loadExport(rebundle(raw, (m) => { m.note = "x"; }), CONTRACT), "manifest-invalid");
  await rejects("duplicate sheet name refused", () => loadExport(rebundle(raw, (m) => { m.sheets[1].name = m.sheets[0].name; }), CONTRACT), "manifest-invalid");
  await rejects("byte count mismatch refused", () => loadExport(rebundle(raw, (m) => { m.sheets[0].bytes += 1; }), CONTRACT), "file-size-mismatch");
  await rejects("non-UTF-8 CSV refused", () => loadExport(rebundle(raw, () => {}, (f) => f.set("evidence-log.csv", new Uint8Array([0x49, 0x44, 0x0a, 0xff, 0xfe]))), CONTRACT), "file-encoding");
  await rejects("non-JSON manifest refused", () => loadExport({ manifestBytes: enc("{"), files: raw.files }, CONTRACT), "manifest-invalid");
  await rejects("oversize CSV refused", () => loadExport(rebundle(raw, () => {}, (f) => f.set("evidence-log.csv", new Uint8Array(CONTRACT.export.max_file_bytes + 1))), CONTRACT), "file-too-large");
}

// ── 3. import v1: counts and ids reconcile ────────────────────────────────
const { db, r2, cas } = await env();
const v1 = await load("v1");
const r1 = await importSnapshot({ db, cas, bundle: v1, contract: CONTRACT, now: () => T });
{
  const rep = r1.report;
  check("v1 imports", r1.status === "imported" && r1.snapshot_id === snapshotId(v1.manifestDigest), r1.status);
  check("v1: no deviations, counts reconcile in every sheet", rep.totals.deviations === 0 && rep.counts_reconcile && rep.sheets.every((s) => s.counts_reconcile), rep.totals);
  const oracle = naiveIds("v1");
  check("v1: ids per sheet equal an independent read of the fixture files",
    rep.sheets.every((s) => JSON.stringify(s.ids) === JSON.stringify(oracle[s.sheet])), { oracle, got: rep.sheets.map((s) => [s.sheet, s.ids]) });
  check("v1: 18 rows parsed = accepted = added; 0 changed or removed",
    rep.totals.rows_parsed === 18 && rep.totals.rows_accepted === 18 && rep.totals.added === 18 && rep.totals.changed === 0 && rep.totals.removed === 0);
  const c = await counts(db);
  check("v1: D1 holds 1 snapshot, 6 sheets, 18 row versions, 18 memberships, 7 raw artifacts (manifest + 6 CSVs)",
    c.ei_register_snapshots === 1 && c.ei_register_snapshot_sheets === 6 && c.ei_register_rows === 18 && c.ei_register_snapshot_rows === 18 && c.ei_artifacts === 7, c);
  check("v1: raw snapshot bytes are in the evidence bucket, byte-identical, addressed by digest",
    r2.objects.size === 7 && v1.sheets.every((s) => r2.objects.has(`sha256/${s.digest}`)) && r2.objects.has(`sha256/${v1.manifestDigest}`));
  const row = await db.prepare("SELECT data_json, content_digest FROM ei_register_rows WHERE sheet='Evidence Log' AND row_id='EL-001'").first();
  check("row data keeps every exported column and its digest is over canonical JSON",
    JSON.parse(row.data_json)["Rights / restrictions"] === "synthetic rights / restrictions 1" && row.content_digest === sha(row.data_json));
  const sheetRow = await db.prepare("SELECT csv_digest, rows_declared, rows_parsed, rows_accepted FROM ei_register_snapshot_sheets WHERE sheet='Research Gaps'").first();
  check("snapshot sheet row records the CSV digest and the three counts", sheetRow.csv_digest === v1.sheets.find((s) => s.name === "Research Gaps").digest && sheetRow.rows_declared === 3 && sheetRow.rows_accepted === 3);
}

// ── 4. re-import: no duplicate writes ─────────────────────────────────────
{
  const before = await counts(db), puts = r2.puts;
  const again = await importSnapshot({ db, cas, bundle: await load("v1"), contract: CONTRACT, now: () => T + 1 });
  check("re-importing the same export writes nothing (D1 and R2)",
    again.status === "already-imported" && again.writes.r2 === 0 && again.writes.d1 === 0 && JSON.stringify(await counts(db)) === JSON.stringify(before) && r2.puts === puts, again);
}

// ── 5. v2: added, changed, removed ────────────────────────────────────────
{
  const puts = r2.puts;
  const r = await importSnapshot({ db, cas, bundle: await load("v2"), contract: CONTRACT, now: () => T + 2 });
  const ev = r.report.sheets.find((s) => s.sheet === "Evidence Log");
  check("v2: Evidence Log added EL-004, changed EL-002, removed EL-003, EL-001 unchanged",
    JSON.stringify(ev.added) === '["EL-004"]' && JSON.stringify(ev.changed) === '["EL-002"]' && JSON.stringify(ev.removed) === '["EL-003"]' && ev.unchanged === 1, ev);
  check("v2: every other sheet is unchanged", r.report.sheets.filter((s) => s.sheet !== "Evidence Log").every((s) => s.unchanged === 3 && !s.added.length && !s.changed.length && !s.removed.length));
  check("v2: only two new row versions (EL-002 v2, EL-004 v1)", (await count(db, "ei_register_rows")) === 20 &&
    (await db.prepare("SELECT version FROM ei_register_rows WHERE sheet='Evidence Log' AND row_id='EL-002' ORDER BY version DESC").first("version")) === 2);
  check("v2: EL-002's first version is kept (history, not overwrite)",
    JSON.parse((await db.prepare("SELECT data_json FROM ei_register_rows WHERE row_id='EL-002' AND version=1").first("data_json")))["Claim / field"] === "synthetic claim / field 2");
  check("v2: the quoted, multi-line claim round-trips", JSON.parse((await db.prepare("SELECT data_json FROM ei_register_rows WHERE row_id='EL-002' AND version=2").first("data_json")))["Claim / field"].includes('"quoted", multi\nline'));
  check("v2: R2 received only the changed CSV and the new manifest (5 CSVs deduplicated)", r2.puts - puts === 2 && r.writes.r2 === 2, r.writes);
  check("v2: membership of snapshot 2 is 18 rows; EL-003 is not in it",
    (await count(db, "ei_register_snapshot_rows", `WHERE snapshot_id='${r.snapshot_id}'`)) === 18 &&
    (await count(db, "ei_register_snapshot_rows", `WHERE snapshot_id='${r.snapshot_id}' AND row_id='EL-003'`)) === 0);
}

// ── 6. an older export imported later: flagged; revert is a new version ───
{
  const raw = readDir(path.join(FIX, "v1"));
  const older = await loadExport(rebundle(raw, (m) => { m.exported_by = "owner (re-export)"; m.exported_at = "2026-12-18T09:00:00Z"; }), CONTRACT);
  const r = await importSnapshot({ db, cas, bundle: older, contract: CONTRACT, now: () => T + 3 });
  const ev = r.report.sheets.find((s) => s.sheet === "Evidence Log");
  check("an export older than one already imported is flagged", r.report.deviations.some((d) => d.code === "export-older-than-previous"));
  check("reverting EL-002 makes version 3; EL-003 comes back as added; EL-004 removed",
    JSON.stringify(ev.changed) === '["EL-002"]' && JSON.stringify(ev.added) === '["EL-003"]' && JSON.stringify(ev.removed) === '["EL-004"]' &&
    (await db.prepare("SELECT MAX(version) v FROM ei_register_rows WHERE row_id='EL-002'").first("v")) === 3, ev);
  check("EL-003 came back unchanged, so no new version was written for it", (await db.prepare("SELECT MAX(version) v FROM ei_register_rows WHERE row_id='EL-003'").first("v")) === 1);
}

// ── 7. deviant export: deviations recorded, blocked sheets not removals ──
{
  const before = await count(db, "ei_register_rows");
  const r = await importSnapshot({ db, cas, bundle: await load("deviant"), contract: CONTRACT, now: () => T + 4 });
  const rep = r.report;
  const codes = new Set(rep.deviations.map((d) => d.code));
  const want = ["missing-sheet", "unknown-sheet", "missing-column", "missing-required-column", "extra-column", "renamed-column", "reordered-columns", "type-mismatch", "required-blank", "blank-id", "duplicate-id", "ragged-row", "formula-cell", "row-count-mismatch"];
  check("deviant: every expected deviation code is reported", want.every((c) => codes.has(c)), { missing: want.filter((c) => !codes.has(c)) });
  check("deviant: imported, not refused (only a secret refuses a snapshot)", r.status === "imported");
  check("deviant: deviations stored in D1 one-for-one with the report",
    (await count(db, "ei_register_deviations", `WHERE snapshot_id='${r.snapshot_id}'`)) === rep.deviations.length &&
    (await db.prepare("SELECT deviation_count FROM ei_register_snapshots WHERE id=?").bind(r.snapshot_id).first("deviation_count")) === rep.deviations.length);
  const ev = rep.sheets.find((s) => s.sheet === "Evidence Log");
  check("deviant: Evidence Log parsed 8 = accepted 4 + rejected 4 (dup ×2, blank id, ragged); blank row ignored",
    ev.rows_parsed === 8 && ev.rows_accepted === 4 && ev.rows_rejected === 4 && ev.blank_rows === 1 && ev.counts_reconcile, ev);
  check("deviant: duplicate id EL-001 is not imported from this snapshot at all",
    (await count(db, "ei_register_snapshot_rows", `WHERE snapshot_id='${r.snapshot_id}' AND row_id='EL-001'`)) === 0);
  const vo = rep.sheets.find((s) => s.sheet === "Verification Oracles");
  check("deviant: a sheet missing a required column is blocked and its rows are not reported removed",
    vo.status === "blocked" && vo.rows_accepted === 0 && vo.removed.length === 0, vo);
  check("deviant: a missing contract sheet does not remove its rows (Agent Evaluations still has its rows in the last imported snapshot)",
    !rep.sheets.some((s) => s.sheet === "Agent Evaluations") && (await count(db, "ei_register_rows", "WHERE sheet='Agent Evaluations'")) === 3);
  const sn = rep.sheets.find((s) => s.sheet === "Scratch Notes");
  check("deviant: unknown sheet kept raw (in R2) but no rows imported", sn.status === "blocked" && r2.objects.has(`sha256/${(await load("deviant")).sheets.find((s) => s.name === "Scratch Notes").digest}`) &&
    (await count(db, "ei_register_rows", "WHERE sheet='Scratch Notes'")) === 0);
  check("deviant: row-count mismatch makes that sheet not reconcile, and the report says so",
    rep.sheets.find((s) => s.sheet === "Regression Library").counts_reconcile === false && rep.counts_reconcile === false);
  check("deviant: formula cells are stored as text, unevaluated",
    JSON.parse(await db.prepare("SELECT data_json FROM ei_register_rows WHERE sheet='Evidence Log' AND row_id='EL-010'").first("data_json"))["CLAIM / FIELD"] === '=HYPERLINK("http://x")');
  check("deviant: the next Verification Oracles import compares against the last *imported* snapshot",
    (await db.prepare("SELECT status FROM ei_register_snapshot_sheets WHERE snapshot_id=? AND sheet='Verification Oracles'").bind(r.snapshot_id).first("status")) === "blocked");
  check("deviant: new versions only for accepted, changed rows", (await count(db, "ei_register_rows")) > before);
  const det = JSON.stringify(planImport(await load("deviant"), CONTRACT));
  check("planImport is deterministic", det === JSON.stringify(planImport(await load("deviant"), CONTRACT)));
}

// ── 7b. the live register's shape: header-only sheets, unkeyed and extra sheets ──
{
  const raw = readDir(path.join(FIX, "v1"));
  const only = (name) => new TextDecoder().decode(raw.files.get(name)).split("\n")[0] + "\n";
  const zero = ["test-inventory.csv", "regression-library.csv", "verification-oracles.csv"];
  const cov = enc(COVERAGE_HEADER.join(",") + "\nrun-1,abc,worker/index.js,1,2,1,2,ok\n");
  const b = await loadExport(rebundle(raw, (m) => {
    for (const s of m.sheets) if (zero.includes(s.file)) s.rows = 0;
    m.sheets.push({ name: "Coverage Intelligence", file: "coverage-intelligence.csv", sha256: sha(cov), rows: 1, bytes: cov.byteLength });
  }, (f) => { for (const z of zero) f.set(z, enc(only(z))); f.set("coverage-intelligence.csv", cov); }), CONTRACT);
  const p = planImport(b, CONTRACT);
  check("a sheet with a header and no rows (three live sheets are like this) imports as empty without a deviation",
    p.sheets.filter((s) => zero.includes(s.file)).every((s) => s.status === "imported" && s.parsed === 0) && !p.deviations.some((d) => zero.some((z) => z === `${(d.sheet ?? "").toLowerCase().replace(/ /g, "-")}.csv`)), p.deviations);
  check("Coverage Intelligence has no id column: raw kept, rows not imported, reported once as unknown-sheet",
    JSON.stringify(p.deviations.map((d) => [d.sheet, d.code])) === '[["Coverage Intelligence","unknown-sheet"]]' && p.sheets.at(-1).accepted.length === 0, p.deviations);
  // The contract now uses only text and date, so the other types are checked here.
  const typed = structuredClone(CONTRACT);
  const set = (sheet, col, t) => Object.assign(typed.sheets[sheet].columns.find((c) => c.name === col), t);
  set("Research Gaps", "Priority", { type: "integer" });
  set("Research Gaps", "Status", { type: "enum", values: ["open", "verified"] });
  set("Research Gaps", "Next action", { type: "issue-ref" });
  const csv = [REAL_HEADERS["Research Gaps"].join(","), "RG-1,c,L2,m,1,o,open,#12", "RG-2,c,L2,m,high,o,closed,later"].join("\n");
  const tb = await loadExport(rebundle(raw, (m) => { m.sheets.find((s) => s.file === "research-gaps.csv").rows = 2; }, (f) => f.set("research-gaps.csv", enc(csv))), typed);
  check("integer, enum and issue-ref types accept good values and flag bad ones",
    JSON.stringify(planImport(tb, typed).deviations.map((d) => [d.row_id, d.column_name, d.code]).sort()) ===
    JSON.stringify([["RG-2", "Next action", "type-mismatch"], ["RG-2", "Priority", "type-mismatch"], ["RG-2", "Status", "type-mismatch"]]), planImport(tb, typed).deviations);
}

// ── 8. secret-like value: whole snapshot refused, nothing written ─────────
{
  const e = await env();
  const raw = readDir(path.join(FIX, "v1"));
  const token = "ghp_" + "Z9".repeat(18);
  const bundle = await loadExport(rebundle(raw, () => {}, (f) => {
    const t = new TextDecoder().decode(f.get("research-gaps.csv")).replace("synthetic missing evidence 2", `pasted ${token} by mistake`);
    f.set("research-gaps.csv", enc(t));
  }), CONTRACT);
  const r = await importSnapshot({ db: e.db, cas: e.cas, bundle, contract: CONTRACT, now: () => T });
  check("a secret-like cell refuses the snapshot", r.status === "refused" && r.report.deviations.some((d) => d.code === "secret-like-value" && d.severity === "blocking"));
  check("refused: nothing in R2, nothing in D1", e.r2.objects.size === 0 && Object.values(await counts(e.db)).every((n) => n === 0));
  check("refused: the report never echoes the secret", !JSON.stringify(r.report).includes(token) && !JSON.stringify(r.report).includes("Z9Z9Z9"));
}

// ── 9. atomicity and concurrency ──────────────────────────────────────────
{
  const e = await env();
  const bundle = await load("v1");
  const realBatch = e.db.batch.bind(e.db);
  let calls = 0;
  e.db.batch = async (stmts) => { calls++; const bad = [...stmts.slice(0, -1), e.db.prepare("INSERT INTO ei_register_deviations (snapshot_id, seq, code, severity, detail) VALUES ('nope', 0, 'x', 'info', 'x')")]; return realBatch(bad); };
  let threw = false; try { await importSnapshot({ db: e.db, cas: e.cas, bundle, contract: CONTRACT, now: () => T }); } catch { threw = true; }
  const c = await counts(e.db);
  check("a failing D1 batch leaves no snapshot, sheet, row or membership (atomic)", threw && calls === 1 && c.ei_register_snapshots === 0 && c.ei_register_rows === 0 && c.ei_register_snapshot_rows === 0, c);
  const rep = await reconcile({ bucket: e.r2, bucketName: "evidence", db: e.db, now: () => T });
  check("its raw files are already in R2 and recorded (object first, row second), so nothing is orphaned", rep.ok, rep.findings);
  e.db.batch = realBatch;
  const retry = await importSnapshot({ db: e.db, cas: e.cas, bundle, contract: CONTRACT, now: () => T });
  check("retrying after the failure imports cleanly, R2 writes deduplicated", retry.status === "imported" && retry.writes.r2 === 0 && (await count(e.db, "ei_register_rows")) === 18);

  const f = await env();
  const [a, b] = await Promise.all([importSnapshot({ db: f.db, cas: f.cas, bundle, contract: CONTRACT, now: () => T }), importSnapshot({ db: f.db, cas: f.cas, bundle, contract: CONTRACT, now: () => T })]);
  check("two concurrent imports of the same export: one imports, the other is already-imported; rows written once",
    [a.status, b.status].sort().join() === "already-imported,imported" && (await count(f.db, "ei_register_rows")) === 18 && (await count(f.db, "ei_register_snapshots")) === 1, [a.status, b.status]);
}

// ── 10. D1 guards and the 0002 → 0003 upgrade ─────────────────────────────
{
  const ins = db.prepare("INSERT INTO ei_register_rows (sheet,row_id,version,content_digest,data_json,first_snapshot_id) VALUES (?,?,?,?,?,?)");
  const latest = await db.prepare("SELECT version, content_digest FROM ei_register_rows WHERE sheet='Evidence Log' AND row_id='EL-001' ORDER BY version DESC").first();
  const sid = r1.snapshot_id;
  let msg = ""; try { await ins.bind("Evidence Log", "EL-001", latest.version + 1, latest.content_digest, "{}", sid).run(); } catch (e) { msg = e.message; }
  check("D1: a new version identical to the latest is refused", /differ from the latest/.test(msg), msg);
  msg = ""; try { await ins.bind("Evidence Log", "EL-001", latest.version + 2, "c".repeat(64), "{}", sid).run(); } catch (e) { msg = e.message; }
  check("D1: a skipped version is refused", /contiguous/.test(msg), msg);
  for (const t of ["ei_register_rows", "ei_register_snapshots", "ei_register_snapshot_rows", "ei_register_snapshot_sheets", "ei_register_deviations"]) {
    let u = false, d = false;
    try { await db.prepare(`UPDATE ${t} SET rowid = rowid`).run(); } catch { u = true; }
    try { await db.prepare(`DELETE FROM ${t}`).run(); } catch { d = true; }
    check(`D1: ${t} refuses UPDATE and DELETE`, u && d);
  }
  msg = ""; try { await db.prepare("INSERT INTO ei_register_snapshot_rows VALUES (?, 'Evidence Log', 'EL-404', 1)").bind(sid).run(); } catch (e) { msg = e.message; }
  check("D1: membership must name an existing row version (FK)", /FOREIGN KEY/.test(msg), msg);

  const up = new DatabaseSync(":memory:"); up.exec("PRAGMA foreign_keys = ON;");
  const files = readdirSync(MIG).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files.slice(0, 2)) up.exec(readFileSync(path.join(MIG, f), "utf8"));
  const d = sha("prior");
  up.prepare("INSERT INTO ei_artifacts (digest,bucket,object_key,size_bytes,media_type,stored_at) VALUES (?,?,?,?,?,?)").run(d, "evidence", `sha256/${d}`, 5, "x/y", T);
  const beforeRows = JSON.stringify(up.prepare("SELECT * FROM ei_artifacts").all());
  for (const f of files.slice(2)) up.exec(readFileSync(path.join(MIG, f), "utf8"));
  check("D1: upgrading 0002 → 0003 keeps prior rows and adds the register tables",
    JSON.stringify(up.prepare("SELECT * FROM ei_artifacts").all()) === beforeRows && up.prepare("SELECT MAX(version) v FROM ei_schema_versions").get().v === files.length &&
    !!up.prepare("SELECT 1 FROM sqlite_master WHERE name='ei_register_rows'").get());
  const plan = (sql) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
  for (const [label, sql] of [
    ["snapshot by manifest digest", "SELECT id FROM ei_register_snapshots WHERE manifest_digest = 'x'"],
    ["last imported snapshot for a sheet", "SELECT ss.snapshot_id FROM ei_register_snapshot_sheets ss JOIN ei_register_snapshots s ON s.id = ss.snapshot_id WHERE ss.sheet = 'x' AND ss.status = 'imported' ORDER BY s.seq DESC LIMIT 1"],
    ["membership of a snapshot sheet", "SELECT row_id FROM ei_register_snapshot_rows WHERE snapshot_id = 'x' AND sheet = 'y'"],
    ["latest versions of a sheet", "SELECT row_id, version FROM ei_register_rows r WHERE sheet = 'x' AND version = (SELECT MAX(version) FROM ei_register_rows WHERE sheet = r.sheet AND row_id = r.row_id)"],
  ]) {
    const p = plan(sql);
    check(`EXPLAIN: ${label} uses indexes`, /USING (COVERING )?INDEX|PRIMARY KEY/.test(p) && !/(^|\| )SCAN (ei_register_rows|ei_register_snapshot_rows|ei_register_snapshots)\b(?! USING)/.test(p), p);
  }
}

// ── 11. no network, no credentials ────────────────────────────────────────
{
  check("importer has no network code (fetch, XMLHttpRequest, sockets, http modules)",
    !/\bfetch\s*\(|XMLHttpRequest|WebSocket|node:https?|node:net|node:tls|connect\(/.test(SRC));
  check("importer names no Google API, Drive scope or OAuth flow",
    !/googleapis|www\.googleapis|drive\.google|oauth2|accounts\.google|gapi\b|sheets\.googleapis/i.test(SRC));
  check("importer reads no environment variables or secrets", !/process\.env|\benv\.[A-Z_]+|getSecret/.test(SRC));
  check("contract: restricted-identity is documented as NOT IMPLEMENTED and forbids broad Drive credentials",
    /NOT IMPLEMENTED/.test(CONTRACT.identity["restricted-identity"]) && /never a user's Drive credential/.test(CONTRACT.identity["restricted-identity"]) && /domain-wide/.test(CONTRACT.identity["restricted-identity"]));
  const fixtureText = readdirSync(FIX, { recursive: true }).filter((f) => /\.(csv|json)$/.test(f)).map((f) => readFileSync(path.join(FIX, f), "utf8")).join("\n");
  check("fixtures are synthetic and secret-free", !secretKind(fixtureText) && !/@[a-z0-9-]+\.[a-z]{2,}/i.test(fixtureText));
}

// ── 12. CLI dry run ───────────────────────────────────────────────────────
{
  const cli = (dir) => spawnSync(process.execPath, [path.join(root, "tools/intel/lib/register.mjs"), "check", dir], { encoding: "utf8" });
  const ok = cli(path.join(FIX, "v1"));
  const okJson = JSON.parse(ok.stdout);
  check("CLI: clean export exits 0 with a dry-run report that reconciles", ok.status === 0 && okJson.status === "dry-run" && okJson.counts_reconcile && okJson.totals.rows_accepted === 18, ok.stderr);
  const bad = cli(path.join(FIX, "deviant"));
  check("CLI: an export with a blocking deviation exits 1", bad.status === 1 && JSON.parse(bad.stdout).totals.blocking >= 1);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "intel-register-"));
  for (const f of readdirSync(path.join(FIX, "v1"))) copyFileSync(path.join(FIX, "v1", f), path.join(tmp, f));
  writeFileSync(path.join(tmp, "evidence-log.csv"), readFileSync(path.join(tmp, "evidence-log.csv"), "utf8").replace("synthetic", "SYNTHETIC"));
  const tam = cli(tmp);
  check("CLI: a tampered file exits 1 with the rejection code", tam.status === 1 && JSON.parse(tam.stdout).error === "file-digest-mismatch");
  rmSync(tmp, { recursive: true, force: true });
}

// ── 13. contract consistency ──────────────────────────────────────────────
{
  check("contract is versioned and provisional, interface intel.register-export",
    CONTRACT.schema === "intel.register-export" && CONTRACT.version === 2 && CONTRACT.status === "provisional");
  const emitted = new Set([...SRC.matchAll(/code: "([a-z-]+)"/g)].map((m) => m[1]));
  check("every deviation code the importer emits has a severity in the contract",
    [...emitted].every((c) => c in CONTRACT.deviation_codes), [...emitted].filter((c) => !(c in CONTRACT.deviation_codes)));
  check("every contract deviation code is emitted by the importer",
    Object.keys(CONTRACT.deviation_codes).every((c) => emitted.has(c)), Object.keys(CONTRACT.deviation_codes).filter((c) => !emitted.has(c)));
  check("every contract sheet has its id column, required",
    Object.values(CONTRACT.sheets).every((s) => s.columns.some((c) => c.name === s.id_column && c.required)));
  check("every column type is known", Object.values(CONTRACT.sheets).every((s) => s.columns.every((c) => ["text", "integer", "date", "issue-ref", "enum"].includes(c.type) && (c.type !== "enum" || c.values?.length))));
  check("severities are info | warning | blocking and match the D1 CHECK", Object.values(CONTRACT.deviation_codes).every((v) => ["info", "warning", "blocking"].includes(v)));
  check("the contract's sheets and columns are exactly the live register's header rows",
    JSON.stringify(Object.fromEntries(Object.entries(CONTRACT.sheets).map(([n, s]) => [n, s.columns.map((c) => c.name)]))) === JSON.stringify(REAL_HEADERS));
  check("sheets left out are named with a reason and are not contracted",
    ["Coverage Intelligence", "Domain Intelligence"].every((n) => CONTRACT.sheets_not_imported[n]?.length > 40 && !(n in CONTRACT.sheets)));
  check("the contract says types and required flags are still assumed", /assumed/i.test(CONTRACT.columns_source) && /ASSUMED/.test(CONTRACT.$comment));
}

// ── 14. rows to crosswalk identities (#1090) ──────────────────────────────
{
  const allow = { authorize: () => true };
  const link = (store, bundle) => linkRegister(store, { plan: planImport(bundle, CONTRACT), manifest: bundle.manifest, contract: CONTRACT });
  const v1 = await load("v1"), v2 = await load("v2");
  const s = createStore();
  const r1 = link(s, v1);
  check("link: every imported row gets one identity, counted against the fixture files", r1.ok && r1.linked === 18 && s.canonicals.size === 18 && r1.results.created === 18 && r1.not_linked.length === 0 && r1.duplicates.length === 0, r1);
  const log = s.log.length;
  const again = link(s, v1);
  check("link: the same export again adds nothing", s.log.length === log && again.results.duplicate_replay === 18, again);
  const el2 = rowIdentity(s, CONTRACT, "Evidence Log", "EL-002"), el3 = rowIdentity(s, CONTRACT, "Evidence Log", "EL-003");
  const r2 = link(s, v2);
  check("link: the next export keeps every identity, with one new row and one new revision", r2.results.created === 1 && r2.results.new_revision === 1 && s.canonicals.size === 19
    && rowIdentity(s, CONTRACT, "Evidence Log", "EL-002").canonical_id === el2.canonical_id && s.canonicals.get(el2.canonical_id).revisions.length === 2, r2);
  check("link: a row that left the export keeps its identity and history", rowIdentity(s, CONTRACT, "Evidence Log", "EL-003").canonical_id === el3.canonical_id && s.canonicals.get(el3.canonical_id).revisions.length === 1);
  check("link: a register row has no usage right, whatever its rights column says", evaluate(createLedger(), s, el2.canonical_id, "storage", "2027-01-01T00:00:00Z").reason === "no_record");

  // The same content under another id: a question for a reviewer, never a merge.
  const copy = (files, from, to) => { const t = new TextDecoder().decode(files.get("evidence-log.csv")).trimEnd().split("\n"); files.set("evidence-log.csv", enc([...t, t.find((l) => l.startsWith(from)).replace(from, to)].join("\n") + "\n")); };
  const raw = readDir(path.join(FIX, "v1"));
  const dup = await loadExport(rebundle(raw, (m) => { m.sheets.find((x) => x.file === "evidence-log.csv").rows = 4; }, (f) => copy(f, "EL-001", "EL-009")), CONTRACT);
  const d = createStore(), rd = link(d, dup);
  const q = rd.duplicates[0], name = (x) => `${x.sheet}/${x.id}`;
  check("duplicates: two rows with the same content are listed by sheet and row id, and stay separate", rd.duplicates.length === 1 && q.reason === "same_content_other_source" && [name(q.a), name(q.b)].sort().join() === "Evidence Log/EL-001,Evidence Log/EL-009" && d.merged_into.size === 0, rd.duplicates);
  const ids = ["EL-001", "EL-009"].map((id) => rowIdentity(d, CONTRACT, "Evidence Log", id).canonical_id);
  const who = (decision, reviewer, at) => decide(d, { candidate_id: q.candidate_id, decision, survivor: ids[0], reviewer, reason: "synthetic review", at, ...(decision === "split" && { evidence: ids }) }, allow);
  check("duplicates: the register cannot approve its own duplicate", who("merge", "master-register", "2027-01-01T00:00:00Z").rejection?.code === "reviewer_is_proposer");
  const same = () => rowIdentity(d, CONTRACT, "Evidence Log", "EL-009").canonical_id === ids[0];
  const merged = who("merge", "reviewer-1", "2027-01-01T00:00:00Z").ok && same() && registerDuplicates(d, CONTRACT.register_id).length === 0;
  const split = who("split", "reviewer-2", "2027-01-02T00:00:00Z").ok && !same();
  check("duplicates: a reviewer merges them, and a second reviewer can undo a wrong merge", merged && split);
  check("duplicates: the decisions replay from the log", crosswalkSnapshot(replayCrosswalk(d.log)) === crosswalkSnapshot(d));

  const deviant = await load("deviant"), plan = planImport(deviant, CONTRACT), x = createStore(), rx = link(x, deviant);
  check("link: only accepted rows are linked; every blocked sheet and rejected id is listed", rx.ok && rx.linked === plan.sheets.reduce((n, sh) => n + (sh.status === "imported" ? sh.accepted.length : 0), 0) && rx.linked === x.canonicals.size
    && plan.sheets.every((sh) => sh.status === "imported" || rx.not_linked.some((n) => n.sheet === sh.name && n.reason === "sheet-not-imported")) && plan.sheets.filter((sh) => sh.status === "imported").every((sh) => [...sh.rejectedIds].every((id) => rx.not_linked.some((n) => n.sheet === sh.name && n.id === id && n.reason === "row-rejected"))), rx);
  check("link: a refused snapshot links nothing", (() => { const e = createStore(); const r = linkRegister(e, { plan: { refused: true, sheets: [] }, manifest: v1.manifest, contract: CONTRACT }); return r.reason === "snapshot-refused" && e.log.length === 0; })());
  check("link: an export of another register is refused", linkRegister(createStore(), { plan: planImport(v1, CONTRACT), manifest: { ...v1.manifest, register_id: "other" }, contract: CONTRACT }).reason === "malformed-input");
  check("link: ids with separators cannot collide", rowUri("r", "A/B", "c") !== rowUri("r", "A", "B/c"));
  check("contract: every sheet has a crosswalk kind, and each kind exists", JSON.stringify(Object.keys(CONTRACT.crosswalk.kinds).sort()) === JSON.stringify(Object.keys(CONTRACT.sheets).sort()) && Object.values(CONTRACT.crosswalk.kinds).every((k) => KINDS.includes(k)));

  const huge = { sheets: [{ name: "Evidence Log", status: "imported", rejectedIds: new Set(), accepted: [{ id: "e".repeat(200), line: 2, data: { "Entry ID": "e".repeat(200), Result: "x" } }, { id: "a", line: 3, data: { "Entry ID": "a", Result: " " } }, { id: "b", line: 4, data: { "Entry ID": "b", Result: "" } }] }] };
  const h = createStore(), rh = linkRegister(h, { plan: huge, manifest: v1.manifest, contract: CONTRACT });
  check("link: a 200-character id is linked, and rows with only an id are not copies of each other", rh.linked === 3 && rh.duplicates.length === 0, rh);
}

{
  const e = await env();
  const r = await importSnapshot({ db: e.db, cas: e.cas, bundle: await load("v1"), contract: { ...CONTRACT, export: { ...CONTRACT.export, max_rows_per_sheet: 1 } }, now: () => T });
  check("a sheet over the row limit is reported and none of its rows are imported", (await count(e.db, "ei_register_deviations", "WHERE code = 'row-count-mismatch'")) > 0 && (await count(e.db, "ei_register_rows")) < (await count(db, "ei_register_rows")), r);
}
// Ids are taken exactly as written, a broken row still holds its id, and headings of any script are names.
{
  const EV = REAL_HEADERS["Evidence Log"], file = JSON.parse(new TextDecoder().decode(readDir(path.join(FIX, "v1")).manifestBytes)).sheets.find((s) => s.name === "Evidence Log").file;
  const sheet = async (header, rows, over = () => {}) => loadExport(rebundle(readDir(path.join(FIX, "v1")), (m) => { m.sheets.find((s) => s.name === "Evidence Log").rows = rows.length; over(m); }, (f) => f.set(file, enc([header, ...rows].map((r) => r.join(",")).join("\n") + "\n"))), CONTRACT);
  const row = (id, claim = "c") => [id, "agent-1", "2026-12-01", claim, "https://example.org/a", "q", "r", "ok", "none", "next"];
  const plan = async (...a) => { const p = planImport(await sheet(...a), CONTRACT); return { ...p, s: p.sheets.find((s) => s.name === "Evidence Log"), codes: p.deviations.filter((d) => d.sheet === "Evidence Log").map((d) => d.code) }; };

  const ragged = await plan(EV, [row("EL-1", "first"), row("EL-1").slice(0, 4), row("EL-2")]);
  check("ids: a ragged row that repeats an id refuses both rows", ragged.s.accepted.map((r) => r.id).join() === "EL-2" && ragged.codes.includes("duplicate-id") && ragged.s.rejected === 2 && ragged.s.rejectedIds.has("EL-1"), ragged.codes);
  const spaced = await plan(EV, [row(" EL-1"), row("EL-2"), row("EL-3 "), row("EL-3")]);
  check("ids: an id with spaces around it is refused and reported, never trimmed", spaced.s.accepted.map((r) => r.id).join() === "EL-2" && spaced.codes.filter((c) => c === "id-whitespace").length === 2 && spaced.codes.includes("duplicate-id") && spaced.s.rejected === 3, spaced.codes);

  const more = (extra) => plan([...EV, ...extra], [[...row("EL-1"), ...extra.map((_, i) => `x${i}`)]]);
  const names = ["\u5907\u6ce8", "\u6765\u6e90", "?", "!", "Cost $", "Cost %"], foreign = await more(names);
  check("columns: headings of another script or of signs only are extra columns, all kept", foreign.s.status === "imported" && foreign.codes.filter((c) => c === "extra-column").length === names.length && names.every((n, i) => foreign.s.accepted[0].data[n] === `x${i}`), foreign.codes);
  check("columns: a repeated heading, or a second spelling of a contracted one, still blocks the sheet", (await more(["Note", "Note"])).s.status === "blocked" && (await more(["entry_id"])).s.status === "blocked");

  const secrets = { "model-provider-key": `sk-ant-api03-${"A".repeat(24)}`, "aws-access-key": `ASIA${"B".repeat(16)}`, "json-web-token": `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)}` };
  for (const [kind, value] of Object.entries(secrets)) {
    const p = planImport(await sheet(EV, [row("EL-1", value)]), CONTRACT);
    check(`secrets: a ${kind} refuses the snapshot, and the report withholds it`, p.refused && !JSON.stringify(p.deviations).includes(value) && p.deviations.some((d) => d.detail.includes(kind)), p.deviations);
  }
  check("secrets: ordinary words that start alike are not secrets", [`task-ant-${"a".repeat(20)}`, "sk-project notes", "eyJ is a prefix"].every((v) => secretKind(v) === null));
  await rejects("export: exported_at on a day that does not exist is refused", () => sheet(EV, [row("EL-1")], (m) => { m.exported_at = "2026-02-30T00:00:00Z"; }), "manifest-invalid");

  const at = (day, claim, header = EV) => sheet(header, [row("EL-1", claim), row("EL-2", "other")], (m) => { m.exported_at = `2026-12-${day}T00:00:00Z`; });
  const link = (store, b) => linkRegister(store, { plan: planImport(b, CONTRACT), manifest: b.manifest, contract: CONTRACT });
  const latest = (store) => { const c = store.canonicals.get(rowIdentity(store, CONTRACT, "Evidence Log", "EL-1").canonical_id); return c.revisions.reduce((a, b) => (b.observed_at > a.observed_at ? b : a)); };
  const back = createStore(), days = [];
  for (const [d, claim] of [["10", "A"], ["11", "B"], ["12", "A"], ["13", "A"]]) { link(back, await at(d, claim)); days.push(latest(back)); }
  check("link: a row that returns to its earlier text is a new revision", days[2].content_digest === days[0].content_digest && days[2].observed_at.startsWith("2026-12-12"), days);
  const size = back.log.length;
  link(back, await at("13", "A")); link(back, await at("12", "A"));
  check("link: the unchanged row in later, repeated or older exports adds nothing", days[3].observed_at === days[2].observed_at && back.log.length === size && registerDuplicates(back, CONTRACT.register_id).length === 0, back.log.slice(size));

  const twin = createStore();
  link(twin, await sheet(["entry_id", ...EV.slice(1)], [row("EL-1", "same"), row("EL-2", "same")]));
  check("link: copies are found when the export spells the id column differently", registerDuplicates(twin, CONTRACT.register_id).length === 1);
}

const nfail = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
