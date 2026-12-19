// #590: classifier and diagnostic count query agree; current readers apply
// the owner-selected explicit total-outage rule without altering history.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { classifyRow, summarise, ROW_CLASSES, HOLD_BACK_OPTIONS, scoreInScale, holdBackCurrentScore } from "../worker/lib/legacy-row-class.js";
import { latestScoreFor, handleScoreBadge } from "../worker/handlers/badge.js";
import { handleShareCard } from "../worker/handlers/share-card.js";
import { D1 } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

const outage = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-outage-row.json"), "utf8"));
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-rows.json"), "utf8"));
const rows = fx.rows.map((r, i) => (r.from_fixture
  ? { ...r, score: outage.row.score, source_json: outage.row.source_json }
  : r)).map((r, i) => ({ ...r, wallet: "0x" + String(i + 1).padStart(40, "0"), computed_at: 1797000000000 + i }));

// ── classifier ────────────────────────────────────────────────────────────────
const wrong = rows.filter((r) => classifyRow(r).class !== r.expect).map((r) => ({ id: r.id, got: classifyRow(r).class, want: r.expect }));
check("every fixture row gets its expected class", wrong.length === 0, wrong);
check("the fixtures cover every class", ROW_CLASSES.every((c) => rows.some((r) => r.expect === c)), ROW_CLASSES.filter((c) => !rows.some((r) => r.expect === c)));
const o = classifyRow(rows.find((r) => r.id === "outage_575"));
check("the captured outage row (575, no model) is legacy_unobserved with all four sources unobserved",
  o.class === "legacy_unobserved" && Object.values(o.signals).every((s) => s === "unobserved") && o.model === null, o);
const nf = classifyRow(rows.find((r) => r.id === "legacy_nothing_found_520"));
check("the #173 empty-wallet row is legacy_nothing_found, not unobserved", nf.class === "legacy_nothing_found" && Object.values(nf.signals).every((s) => s === "empty"), nf);
check("a model id with the wrong shape is not accepted as versioned", classifyRow(rows.find((r) => r.id === "model_wrong_shape")).class === "no_provenance");
check("a versioned row's out-of-range coverage reads as null, not clamped", classifyRow(rows.find((r) => r.id === "versioned_coverage_out_of_range")).coverage === null);
check("score_in_scale is false exactly on the out-of-scale fixtures",
  rows.every((r) => classifyRow(r).score_in_scale === !r.out_of_scale), rows.filter((r) => classifyRow(r).score_in_scale === !!r.out_of_scale).map((r) => r.id));
check("scoreInScale: integers 300..850 only", [300, 850, 575].every(scoreInScale) && ![299, 851, 850.5, -712, NaN, null, "700"].some(scoreInScale));
check("classifyRow never throws on hostile input", [undefined, null, {}, { source_json: 5 }, { source_json: "{\"aave\":null}" }].every((r) => ROW_CLASSES.includes(classifyRow(r).class)));
check("the classifier is pure: input rows are not modified", JSON.stringify(rows) === JSON.stringify(fx.rows.map((r, i) => (r.from_fixture
  ? { ...r, score: outage.row.score, source_json: outage.row.source_json } : r)).map((r, i) => ({ ...r, wallet: "0x" + String(i + 1).padStart(40, "0"), computed_at: 1797000000000 + i }))));

// ── options under decision 7 (fixture counts, pinned in the doc) ─────────────
const sum = summarise(rows);
const doc = fs.readFileSync(path.join(root, "docs/legacy-row-options.md"), "utf8");
check("summary counts every row once", Object.values(sum.by_class).reduce((a, b) => a + b, 0) === rows.length && sum.rows === rows.length, sum);
check("option A holds back only rows whose signals observed nothing", sum.held_back.A_unobserved_only === sum.by_class.legacy_unobserved);
check("option B adds the nothing-found rows", sum.held_back.B_unobserved_or_nothing_found === sum.by_class.legacy_unobserved + sum.by_class.legacy_nothing_found);
check("option C holds back every row that is not versioned", sum.held_back.C_every_row_without_model === rows.length - sum.by_class.versioned);
check("no option holds back a versioned row", Object.values(HOLD_BACK_OPTIONS).every((cls) => !cls.includes("versioned")));
const docRow = (opt) => Number((doc.match(new RegExp(`^\\| ${opt}:[^\\n]*\\| (\\d+) \\|$`, "m")) || [])[1]);
check("the doc's fixture counts per option match the classifier",
  docRow("A") === sum.held_back.A_unobserved_only && docRow("B") === sum.held_back.B_unobserved_or_nothing_found && docRow("C") === sum.held_back.C_every_row_without_model,
  { doc: ["A", "B", "C"].map(docRow), sum: sum.held_back });
check("the doc states the fixture row count", doc.includes(`(${rows.length} rows)`));

// ── the owner's count query agrees with the classifier ───────────────────────
const sql = (doc.match(/```sql\n([\s\S]*?)```/) || [])[1];
check("the doc carries one read-only SQL query", !!sql && /^\s*WITH /.test(sql) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH)\b/i.test(sql));
const db = new DatabaseSync(":memory:");
db.exec(fs.readFileSync(path.join(root, "migrations/0001_init.sql"), "utf8"));
const ins = db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)");
for (const r of rows) ins.run(r.wallet, r.score, r.source_json, r.computed_at);
// Per-row agreement: the query's CTE, with its final SELECT replaced by a row listing.
const perRow = sql.replace(/SELECT class,\s*COUNT\(\*\)[\s\S]*$/, "SELECT wallet, class, in_scale FROM c ORDER BY wallet;");
const got = db.prepare(perRow).all();
const disagree = got.filter((g) => { const r = rows.find((x) => x.wallet === g.wallet); const c = classifyRow(r); return g.class !== c.class || !!g.in_scale !== c.score_in_scale; })
  .map((g) => ({ id: rows.find((x) => x.wallet === g.wallet).id, sql: g.class, js: classifyRow(rows.find((x) => x.wallet === g.wallet)).class }));
check("SQL and JS classify every fixture row the same (class and scale)", got.length === rows.length && disagree.length === 0, disagree);
const counts = db.prepare(sql).all();
const byClass = Object.fromEntries(counts.map((c) => [c.class, c]));
check("the count query's totals equal the classifier's summary", Object.entries(sum.by_class).every(([k, n]) => (byClass[k]?.rows || 0) === n), { counts, sum: sum.by_class });
check("the count query returns counts only: no wallet or score column", counts.every((c) => Object.keys(c).sort().join() === "class,newest_out_of_scale,newest_rows,rows"));
// Two rows for one wallet: only the newest counts as what the badge shows.
ins.run(rows[0].wallet, 690, JSON.stringify({ model: "2026.12", coverage: 1 }), rows[0].computed_at + 1000);
const after = Object.fromEntries(db.prepare(sql).all().map((c) => [c.class, c]));
check("newest_rows follows the newest row per wallet (a later versioned scan replaces the outage row)",
  after.legacy_unobserved.rows === byClass.legacy_unobserved.rows && after.legacy_unobserved.newest_rows === byClass.legacy_unobserved.newest_rows - 1 &&
  after.versioned.newest_rows === byClass.versioned.newest_rows + 1, { before: byClass, after });

// Current reader uses the selected rule; classification itself stays diagnostic.
const d1 = new D1(path.join(root, "migrations"));
const env = { HEALTH_DB: d1 };
for (const r of rows) await d1.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)").bind(r.wallet, r.score, r.source_json, r.computed_at).run();
check("current reader withholds the carried outage row", await latestScoreFor(env, rows[0].wallet) === null);
for (const r of rows) {
  if (!scoreInScale(r.score)) continue;
  const shown = await latestScoreFor(env, r.wallet);
  check(`current reader follows the selected rule for ${r.id}`, holdBackCurrentScore(r) ? shown === null : shown?.score === r.score);
}

// Literal expectations (#590 owner rule), independent of holdBackCurrentScore:
// only the row whose four legacy flags all say real:false is withheld. Mixed
// real/non-real rows, missing flags and non-boolean flags keep their score.
const WITHHELD = new Set(["outage_575"]);
for (const r of rows) {
  if (!scoreInScale(r.score)) continue;
  const shown = await latestScoreFor(env, r.wallet);
  check(`literal rule: ${r.id} is ${WITHHELD.has(r.id) ? "withheld" : "shown as " + r.score}`,
    WITHHELD.has(r.id) ? shown === null : shown?.score === r.score, { shown });
}
const label = (svg) => (/aria-label="([^"]*)"/.exec(svg) || [])[1] ?? "";
for (const id of ["legacy_partly_unobserved", "legacy_missing_source_counts_unobserved"]) {
  const r = rows.find((x) => x.id === id);
  const badge = await handleScoreBadge(new Request("https://defiscoring.com/badge/" + r.wallet + ".svg"), env, r.wallet + ".svg");
  const svg = await badge.text();
  check(`mixed signals (${id}): the badge shows ${r.score}, not "no scan yet"`,
    badge.status === 200 && label(svg).includes(String(r.score)) && !svg.includes("no scan yet"), label(svg));
  const card = await (await handleShareCard(new Request("https://defiscoring.com/card/" + r.wallet + ".svg"), env, r.wallet + ".svg")).text();
  check(`mixed signals (${id}): the share card shows ${r.score}`, card.includes(">" + r.score + "<") || card.includes(String(r.score)), card.slice(0, 200));
}
const allFalse = rows.find((x) => x.id === "outage_575");
const heldSvg = await (await handleScoreBadge(new Request("https://defiscoring.com/badge/" + allFalse.wallet + ".svg"), env, allFalse.wallet + ".svg")).text();
check("all four flags real:false: the badge says \"no scan yet\" and carries no number", heldSvg.includes("no scan yet") && !/\d{3}/.test(label(heldSvg)), label(heldSvg));

check("missing legacy flags alone do not prove a total outage", !holdBackCurrentScore({ score: 575, source_json: '{"aave":{"real":false}}' }));
check("a versioned row takes precedence over legacy outage flags", !holdBackCurrentScore({ score: 575, source_json: JSON.stringify({ model: "2026.12", aave: { real: false }, univ3: { real: false }, snapshot: { real: false }, account: { real: false } }) }));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
