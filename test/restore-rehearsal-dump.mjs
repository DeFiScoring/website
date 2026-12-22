// The restore checks on a D1 export file (#531): the dump target.
//
//   node test/restore-rehearsal-dump.mjs
//
// Offline, no Wrangler. test/fixtures/restore-rehearsal/d1-export.sql is the
// synthetic fixture as `wrangler d1 export --local` wrote it (Wrangler
// 4.173.1). It is loaded line by line into an in-memory database and held to
// the export manifest and the post-restore checks. Changed, dropped and
// tampered rows fail; a line that is not the fixture's own schema or an
// INSERT in D1's literal-only form is refused before anything is loaded; the
// file is never run as SQL. Includes the cases an adversarial review found
// against a first, prefix-matching version (temp-schema shadow tables,
// statements smuggled after a trigger or a comment, INSERT ... SELECT, a
// recursive CREATE TABLE ... AS, randomblob values, non-UTF-8 files).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { rehearse, exportManifest, manifestOf, CHECKS, TARGETS } from "../scripts/restore-rehearsal.mjs";
import { rehearseDump, checkDumpLines, loadDump, parseInsert, MAX_DUMP_BYTES } from "../scripts/restore-rehearsal-d1.mjs";
import { createHash } from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const fxDir = path.join(root, "test/fixtures/restore-rehearsal");
const fixture = JSON.parse(fs.readFileSync(path.join(fxDir, "fixture.json"), "utf8"));
const committedExport = JSON.parse(fs.readFileSync(path.join(fxDir, "export-manifest.json"), "utf8"));
const manifest = manifestOf(fixture);
const dumpPath = path.join(fxDir, "d1-export.sql");
const dump = fs.readFileSync(dumpPath, "utf8");
const run = (sql, extra = {}) => rehearseDump({ fixture, manifest, exportManifest: committedExport, sql, ...extra });
const lines = dump.split("\n");
// D1 ends the file without a newline; appended lines start on a line of their own.
const base = dump.endsWith("\n") ? dump : dump + "\n";
const nextLine = base.split("\n").length; // the line number an appended line gets
const edit = (match, f) => lines.map((l) => (l.includes(match) ? f(l) : l)).join("\n");
const ok = (r, name) => r.checks?.find((c) => c.name === name);

// ---- the D1 export of the fixture ----
{
  const r = rehearseDump({ fixture, manifest, exportManifest: committedExport, file: dumpPath });
  check("the fixture's D1 export passes: dump_matches_manifest, then every post-restore check",
    r.status === "passed" && r.target === "dump" && r.checks[0].name === "dump_matches_manifest" && r.checks.length === CHECKS.length + 1, r.failed ?? r);
  check("…recording the file's size, sha256, statement count and triggers restored (not its path)",
    r.dump.bytes === Buffer.byteLength(dump) && /^[0-9a-f]{64}$/.test(r.dump.sha256) && r.dump.statements > 30 && r.dump.triggers_restored === 2 && !JSON.stringify(r).includes(fxDir), r.dump);
  check("the committed export is the D1 format: its foreign-key pragma first, one statement per line, quoted INSERT targets",
    lines[0] === "PRAGMA defer_foreign_keys=TRUE;" && lines.filter((l) => l.startsWith("INSERT INTO \"")).length === Object.values(fixture.rows).flat().length);
}

// ---- what a restore must catch ----
{
  const changed = run(edit("'evt-1'", (l) => l.replace("'9.00'", "'0.01'")));
  check("a value changed in the file → failed dump_matches_manifest, table_hash_mismatch naming billing_events, no row values",
    changed.status === "failed" && ok(changed, "dump_matches_manifest").detail.problems.some((p) => p.kind === "table_hash_mismatch" && p.table === "billing_events") && !/0\.01|9\.00/.test(JSON.stringify(changed.checks)), changed.failed);
  const dropped = run(lines.filter((l) => !l.includes("VALUES('sess-")).join("\n"));
  check("rows missing from the file → table_row_count_mismatch naming sessions",
    ok(dropped, "dump_matches_manifest")?.detail?.problems.some((p) => p.kind === "table_row_count_mismatch" && p.table === "sessions"), dropped);
  const tampered = run(edit("VALUES(2,'2026-11-02'", (l) => l.replace("'key_created'", "'key_deleted'")));
  check("a tampered immutable row → failed, both dump_matches_manifest and immutable_hash_mismatch",
    tampered.failed?.includes("dump_matches_manifest") && tampered.failed.includes("immutable_hash_mismatch"), tampered.failed);
  const noTrigger = run(lines.filter((l) => !l.startsWith("CREATE TRIGGER audit_no_update")).join("\n"));
  check("a file without the append-only trigger → failed append_only_not_enforced, with one trigger restored",
    noTrigger.failed?.includes("append_only_not_enforced") && noTrigger.dump.triggers_restored === 1, noTrigger.failed);
  const lostTable = run(lines.filter((l) => !/evidence_manifest/.test(l)).join("\n"));
  check("a file that lost a table → failed (post_restore_checks_errored), dump_matches_manifest naming it, never a crash or a pass",
    lostTable.status === "failed" && lostTable.reason === "post_restore_checks_errored"
      && ok(lostTable, "dump_matches_manifest").detail.problems.some((p) => p.kind === "table_missing" && p.table === "evidence_manifest"), lostTable);
  const lostTrigger = run(lines.filter((l) => !l.startsWith("CREATE TRIGGER audit_no_delete")).join("\n"));
  check("a file without one of the fixture's schema statements → failed, schema_statement_missing naming its index",
    lostTrigger.failed?.includes("dump_matches_manifest") && ok(lostTrigger, "dump_matches_manifest").detail.problems.some((p) => p.kind === "schema_statement_missing" && fixture.schema[p.schema_index].includes("audit_no_delete")), lostTrigger.failed);
  const badSql = run(base + "INSERT INTO \"nowhere\" (\"a\") VALUES(1);\n");
  check("a statement SQLite refuses → failed dump_load_failed naming the line and the SQLite code",
    badSql.status === "failed" && badSql.reason === "dump_load_failed" && badSql.line === nextLine && /^ERR_|^SQLITE/.test(String(badSql.code)), badSql);
  const odd = structuredClone(fixture);
  odd.rows.billing_events[0][2] = "it's \"q\"; ATTACH -- c\nline2 ✓";
  const oddSql = edit("'evt-1'", (l) => l.replace("'9.00'", "replace('it''s \"q\"; ATTACH -- c\\nline2 ✓','\\n',char(10))"));
  const oddRun = rehearseDump({ fixture: odd, manifest: manifestOf(odd), exportManifest: exportManifest(odd), sql: oddSql });
  check("a value D1 exported with replace(…, char(10)), holding a quote, a semicolon, ATTACH and -- inside the literal, loads unchanged and passes",
    oddRun.status === "passed", oddRun.failed ?? oddRun);
}

// ---- refused before anything is loaded ----
{
  const refusedWith = (extraLine, kind) => {
    const r = run(base + extraLine + "\n");
    return r.status === "refused" && r.reason === "dump_rejected" && r.problems.length === 1 && r.problems[0].kind === kind && r.problems[0].line === nextLine ? r : null;
  };
  const insertLine = lines.find((l) => l.includes("VALUES('acct-3'"));
  check("ATTACH, VACUUM INTO and PRAGMAs other than the export's own are refused",
    refusedWith("ATTACH 'x.db' AS x;", "statement_not_allowed") && refusedWith("VACUUM INTO 'x.db';", "statement_not_allowed")
      && refusedWith("PRAGMA writable_schema = ON;", "statement_not_allowed") && refusedWith("PRAGMA defer_foreign_keys=FALSE;", "statement_not_allowed"));
  check("UPDATE, DELETE, DROP, WITH and comment lines are refused (a D1 export writes none of them)",
    ["UPDATE accounts SET email_hash = 'x';", "DELETE FROM accounts;", "DROP TABLE accounts;", "WITH x AS (SELECT 1) SELECT 1;", "-- note", "/* note */"].every((l) => refusedWith(l, "statement_not_allowed")));
  check("a CREATE that is not one of the fixture's schema statements is refused: another table, an index, a view",
    ["CREATE TABLE stray (a TEXT);", "CREATE INDEX i ON accounts(id);", "CREATE VIEW v AS SELECT 1;"].every((l) => refusedWith(l, "schema_statement_unknown")));
  check("review: a temp-schema table that would shadow a real one is refused (CREATE TABLE temp.accounts …)",
    refusedWith("CREATE TABLE temp.accounts (id TEXT PRIMARY KEY, email_hash TEXT, created_at TEXT);", "schema_statement_unknown"));
  check("review: a recursive CREATE TABLE … AS (which would never return) is refused, at once",
    refusedWith("CREATE TABLE zz AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c) SELECT i FROM c;", "schema_statement_unknown"));
  const trig = lines.find((l) => l.startsWith("CREATE TRIGGER audit_no_delete"));
  const trigTail = run(lines.map((l) => (l === trig ? `${trig} DELETE FROM accounts; CREATE TRIGGER t2 AFTER INSERT ON accounts BEGIN SELECT 1; END;` : l)).join("\n"));
  check("review: statements smuggled after a trigger's END are refused (the trigger line must be the fixture's, exactly)",
    trigTail.status === "refused" && trigTail.problems.some((p) => p.kind === "schema_statement_unknown"), trigTail);
  const commentTail = run(lines.map((l) => (l === insertLine ? l.replace(/\);$/, ")/*[x'*/;DELETE FROM accounts;SELECT 1 AS [y'];") : l)).join("\n"));
  check("review: a statement smuggled behind a comment and bracket quotes after an INSERT is refused",
    commentTail.status === "refused" && commentTail.problems.some((p) => p.kind === "insert_form"), commentTail);
  check("a second statement after a complete INSERT is refused (one_statement_per_line)",
    refusedWith(`${insertLine} DELETE FROM accounts;`, "one_statement_per_line"));
  check("review: INSERT … SELECT, ON CONFLICT and function values are refused (literals only)",
    refusedWith("INSERT INTO \"accounts\" SELECT value, 'h', 'c' FROM json_each('[1]');", "insert_form")
      && refusedWith("INSERT INTO \"accounts\" (\"id\",\"email_hash\",\"created_at\") VALUES('z','h','c') ON CONFLICT DO NOTHING;", "insert_form")
      && refusedWith("INSERT INTO \"accounts\" (\"id\",\"email_hash\",\"created_at\") VALUES('z',randomblob(1000000),'c');", "insert_value"));
  check("an INSERT into an unquoted table, with a column count that does not match, or unterminated, is refused",
    refusedWith("INSERT INTO accounts VALUES('a','b','c');", "insert_form") && refusedWith("INSERT INTO \"accounts\" (\"id\") VALUES('a','b');", "insert_form")
      && refusedWith("INSERT INTO \"accounts\" (\"id\") VALUES('a);", "unterminated_literal"));
  const r = run(base + "ATTACH 'secret-path.db' AS x;\n");
  check("refusals name line numbers and kinds only, never the line's text", r && !JSON.stringify(r).includes("secret-path"));
  check("checkDumpLines accepts every line of the committed export", checkDumpLines(dump, fixture).ok, checkDumpLines(dump, fixture).problems);
  // Values: what SQLite would store from D1's literals, without running them.
  const v = parseInsert(`INSERT INTO "t" ("a","b","c","d","e","f") VALUES(42,-1.5,NULL,X'00ff',replace(replace('a\\r\\nb','\\r',char(13)),'\\n',char(10)),'it''s');`);
  check("parseInsert reads D1's literals: integer, real, NULL, X'..' blob, replace(…) newlines, doubled quotes",
    v.values[0] === 42n && v.values[1] === -1.5 && v.values[2] === null && Buffer.compare(v.values[3], Buffer.from([0, 255])) === 0 && v.values[4] === "a\r\nb" && v.values[5] === "it's", v.values);
  const db = loadDump(checkDumpLines(dump, fixture).ops);
  check("integers load as INTEGER and text as TEXT (bound, not reparsed)",
    db.prepare("SELECT typeof(seq) AS a, typeof(action) AS b FROM audit_log LIMIT 1").get().a === "integer" && db.prepare("SELECT typeof(action) AS b FROM audit_log LIMIT 1").get().b === "text");
  db.close();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restore-dump-"));
  const bin = path.join(tmp, "bad.sql");
  const raw = Buffer.concat([Buffer.from(base), Buffer.from([0xff, 0x0a])]);
  fs.writeFileSync(bin, raw);
  const nu = rehearseDump({ fixture, manifest, exportManifest: committedExport, file: bin });
  check("review: a file that is not valid UTF-8 is refused (dump_not_utf8), its size and SHA-256 being the file's bytes",
    nu.status === "refused" && nu.reason === "dump_not_utf8" && nu.dump.bytes === raw.length && nu.dump.sha256 === createHash("sha256").update(raw).digest("hex"), nu);
  const good = rehearseDump({ fixture, manifest, exportManifest: committedExport, file: dumpPath });
  check("…and for the committed export they equal the file's own size and sha256",
    good.dump.bytes === fs.statSync(dumpPath).size && good.dump.sha256 === createHash("sha256").update(fs.readFileSync(dumpPath)).digest("hex"));
  const long = run(edit("'evt-1'", (l) => l.replace("'9.00'", `'${"x".repeat(30_000_000)}'`)));
  check("review: a 30-million-character literal neither crashes nor passes (failed, billing_events changed)",
    long.status === "failed" && ok(long, "dump_matches_manifest").detail.problems.some((p) => p.table === "billing_events"), long.status);
  const big = path.join(tmp, "big.sql");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, MAX_DUMP_BYTES + 1);
  const tooBig = rehearseDump({ fixture, manifest, exportManifest: committedExport, file: big });
  check(`a file over ${MAX_DUMP_BYTES} bytes is refused before it is read (dump_too_large)`, tooBig.status === "refused" && tooBig.reason === "dump_too_large", tooBig);
  check("a missing file is refused (dump_missing)", rehearseDump({ fixture, manifest, exportManifest: committedExport, file: path.join(tmp, "none.sql") }).reason === "dump_missing");
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- the existing refusals ----
{
  const noExp = rehearseDump({ fixture, manifest, exportManifest: null, sql: dump });
  check("no export manifest → refused export_manifest_missing", noExp.status === "refused" && noExp.reason === "export_manifest_missing");
  check("an unexpected ledger head → refused", rehearseDump({ fixture, manifest, exportManifest: committedExport, expect: { ledger_head: "0099_later" }, sql: dump }).status === "refused");
  check("dump is a listed target, and the in-memory rehearse() refuses it (dump_needs_file)",
    TARGETS.includes("dump") && rehearse({ fixture, manifest, exportManifest: committedExport, target: "dump" }).reason === "dump_needs_file");
  for (const [t, reason] of [["production", "production_target"], ["isolated", "isolated_environment_not_approved"]]) {
    check(`the refusal of target ${t} is unchanged`, rehearse({ fixture, manifest, exportManifest: committedExport, target: t }).reason === reason);
  }
}

// ---- the one-command CLI ----
{
  const cli = (args) => spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), ...args], { encoding: "utf8", timeout: 60000 });
  const noFile = cli(["--target", "dump"]);
  check("--target dump without --dump is refused (dump_needs_file)", noFile.status === 1 && /dump_needs_file/.test(noFile.stdout), noFile.stdout);
  const good = cli(["--dump", dumpPath]);
  check("node scripts/restore-rehearsal.mjs --dump <file> passes on the committed export", good.status === 0 && /"target": "dump"/.test(good.stdout) && /"passed"/.test(good.stdout), good.stdout.slice(-300) + good.stderr.slice(-300));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restore-dump-cli-"));
  const bad = path.join(tmp, "tampered.sql");
  fs.writeFileSync(bad, edit("'evt-1'", (l) => l.replace("'9.00'", "'0.01'")));
  const rec = path.join(tmp, "record.json");
  const failed = cli(["--dump", bad, "--record", rec]);
  const record = fs.existsSync(rec) ? JSON.parse(fs.readFileSync(rec, "utf8")) : null;
  check("…exits 1 on a tampered file, and its record names the failure but not the file's path",
    failed.status === 1 && record?.status === "failed" && record.failed.includes("dump_matches_manifest") && !JSON.stringify(record).includes(tmp), record ?? failed.stdout.slice(-300));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- the document ----
{
  const doc = fs.readFileSync(path.join(root, "docs/architecture/recovery.md"), "utf8");
  check("recovery.md describes the dump target and uses it in the owner's isolated steps",
    /--dump restored\.sql/.test(doc) && /dump_matches_manifest/.test(doc) && !/not built yet/.test(doc));
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
