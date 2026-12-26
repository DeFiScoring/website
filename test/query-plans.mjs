/* No statement of the deployed code scans a whole table unnoticed (#1732).
 *
 * Every literal SQL statement of what Cloudflare runs is planned by SQLite on
 * the migrated schema. A full scan must be in
 * test/fixtures/query-plans/full-scans.json with a reason and an issue. SQL
 * that is only complete at run time cannot be planned; its number is fixed
 * there too, so that a scan cannot hide in it.
 *
 * An empty database has no statistics, so SQLite plans from the indexes alone.
 */
import { readFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { bundle, bundleSource, collectSql, compare, DEPLOYED, HOLE, judge, literals } from "./lib/query-plans.mjs";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 3000)}`); };

const list = JSON.parse(readFileSync("test/fixtures/query-plans/full-scans.json", "utf8"));
const db = new D1("./migrations").db;

/* ---------- reading SQL out of a script ---------- */
const read = literals('let a=b/c/d;x(/["\'`]/g,"q\\"1",\'it\\\'s\',`t${f({k:`in${n}`})}u`);if(y)return/`/.test(z)?"last":0');
check("strings, templates inside templates, regular expressions and divisions are told apart",
  JSON.stringify(read) === JSON.stringify(['q"1', "it's", `in${HOLE}`, `t${HOLE}u`, "last"]), read);

const escaped = literals(String.raw`"a\\\`b\${c}\n\x41\u0042\u{43}\
d";` + "`e\\`\\${f}\\\\`");
check("escapes are decoded, and nothing in a literal is run", JSON.stringify(escaped) === JSON.stringify(["a\\`b${c}\nABCd", "e`${f}\\"]), escaped);

const scripts = await bundle(DEPLOYED);
const statements = collectSql(scripts);
const texts = scripts.flatMap(literals);
const direct = scripts.flatMap((s) => [...s.matchAll(/\.prepare\((["'`])([A-Z][A-Za-z ]{8,}?)(?=[^A-Za-z ])/g)].map((m) => m[2]));
const missed = [...new Set(direct)].filter((head) => !texts.some((t) => t.startsWith(head)));
check(`each literal given to prepare() is read (${direct.length} of them, ${statements.length} statements)`, direct.length > 300 && missed.length === 0, missed);

/* ---------- the deployed code against the list ---------- */
const { scans, unjudged } = judge(db, statements);
const problems = compare(scans, list.tables);
check(`${scans.length} full scans, all on the list. Otherwise add a condition, a limit or an index; or list the statement with its reason`, problems.length === 0,
  problems.map((p) => [p, ...scans.filter((s) => p.startsWith(s.table + ":")).map((s) => s.sql.slice(0, 160))]));
check(`${list.unjudged} statements are only complete at run time. Write table names and conditions out in the SQL`, unjudged.length === list.unjudged,
  { found: unjudged.length, listed: list.unjudged, statements: unjudged.map((u) => u.sql.slice(0, 110)) });

/* ---------- negatives, against a list that fits the code, so that one new scan fails one check ---------- */
const fits = Object.entries(Object.groupBy(scans, (s) => s.table)).map(([table, rows]) => ({ table, statements: rows.length, reason: "as found", issue: "#1732" }));
const planned = async (source) => judge(db, collectSql(await bundleSource(source)));
const withSeed = async (source) => { const s = await planned(source); return compare([...scans, ...s.scans], fits); };
const unlisted = await withSeed('export default (db) => db.prepare("SELECT * FROM portfolios WHERE name = ?").all();');
check("a seeded scan of a table that is not listed fails", unlisted.length === 1 && unlisted[0].startsWith("portfolios:"), unlisted);
const more = await withSeed('export default (db) => db.prepare("DELETE FROM intel_events WHERE defi_score < ?").all();');
check("one more scan of a listed table fails", more.length === 1 && more[0].startsWith("intel_events:"), more);
const joined = await withSeed('export default (db) => db.prepare("SELECT p.id FROM users u JOIN portfolios AS p ON p.name = u.id WHERE u.id = ?").all();');
check("a scan behind an alias is reported under its table", joined.length === 1 && joined[0].startsWith("portfolios:"), joined);
check("a read through an index, and one that stops at its limit, pass",
  (await withSeed('export default (db) => db.prepare("SELECT * FROM portfolios WHERE id = ?").all();')).length === 0 && (await withSeed('export default (db) => db.prepare("SELECT id FROM portfolios LIMIT ?").all();')).length === 0);
check("a limit after a condition or a sort is still a scan",
  (await withSeed('export default (db) => db.prepare("SELECT id FROM portfolios WHERE name = ? LIMIT 5").all();')).length === 1 && (await withSeed('export default (db) => db.prepare("SELECT id FROM portfolios ORDER BY name LIMIT 5").all();')).length === 1);
const hidden = await planned("export default (db, t) => db.prepare(`SELECT * FROM ${t} WHERE a = ?`).all();");
check("a table name put in at run time counts as not judged, never as passed", hidden.unjudged.length === 1 && hidden.scans.length === 0, hidden);

const fixed = compare(scans.filter((s) => s.table !== "sessions"), fits);
check("an entry that no longer matches a statement fails", fixed.length === 1 && /^sessions: .*remove the entry/.test(fixed[0]), fixed);
const fewer = compare(scans.slice(1), fits);
check("an entry that allows more than the code has fails", fewer.length === 1, fewer);
const bare = compare(scans, fits.map((e, i) => (i ? e : { ...e, reason: "", issue: "later" })));
check("an entry without a reason and an issue number fails", bare.length === 1 && /needs a reason/.test(bare[0]), bare);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} query-plan checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
