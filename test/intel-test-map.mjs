/* Test-to-source and requirement mapping (INT-034, #1102). A throwaway git
 * repository and CI records built by the real INT-008/009 emitter; a
 * hand-written truth table. Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-test-map.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildRecords, provenanceFromEnv, toJsonl } from "../tools/intel/ci/emit.mjs";
import { validateArtifact } from "../tools/intel/ci/schema.mjs";
import { gitSnapshot, memorySnapshot, makeScope } from "../tools/intel/code/snapshot.mjs";
import { build as buildIndex, build, update } from "../tools/intel/code/index.mjs";
import { mapTests, invalidated, symbolTokens, requirementRefs, suiteMetaFromRepo, requirementsFromInterfaces, CONFIDENCE, SCHEMA } from "../tools/intel/code/test-map.mjs";
import { openStore } from "../tools/intel/code/store.mjs";
import { main as cli } from "../tools/intel/code/cli.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (f, msg) => { try { f(); return false; } catch (e) { return String(e.message).startsWith(msg); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-test-map-"));

// ---------------- token and reference rules ----------------
check("symbolTokens: backticks, calls, camelCase, snake_case, CONSTANT_CASE", eq(symbolTokens("`deepHelper` and `cfg.maxFee()` then addFees() and max_fee, MAX_FEE, clampScore").sort(), ["MAX_FEE", "addFees", "cfg", "clampScore", "deepHelper", "maxFee", "max_fee"]));
check("symbolTokens: plain English words are not candidates", eq(symbolTokens("build works and store is valid"), []));
check("symbolTokens: a word before a parenthesis in prose is not a call (regression from the real-repository run)", eq(symbolTokens("lists changes (none for a band) and a section hash (deterministic), 0 event(s), run `node test/q.mjs --write`"), []));
check("requirementRefs: #N and INT-nnn, not a#1 or ##", eq(requirementRefs("fixes #12, see INT-007; a#13 and x#14 ignored; (#15)"), ["#12", "#15", "INT-007"]));

// ---------------- synthetic repository ----------------
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo);
const files = {
  "src/math.js": 'import { deepHelper } from "./deep.js";\nexport function addFees(x) { return Math.floor(x * 1.01); }\n\nexport function clampScore(s) { return Math.max(0, Math.min(100, deepHelper(s))); }\n',
  "src/util.js": "export function formatPct(x) { return x + '%'; }\nexport function clampScore(s) { return s; }\n",
  "src/deep.js": "export function deepHelper(s) { return s; }\n",
  "src/orphan.js": "export function orphanFn() { return 0; }\n",
  "test/fees.mjs": [
    'import { addFees, clampScore } from "../src/math.js";',
    'import { formatPct } from "../src/util.js";',
    'check("addFees() rounds down (#101)", true);',
    'check("clampScore bounds", true);',
    'check("`deepHelper` is reached through math", true);',
    'check("orphanFn is not imported", true);',
    'check("covers INT-007 and #999999", true);',
    'check("formatPct handles 0", true);',
    'check("build works", true);',
  ].join("\n") + "\n",
  "test/other.mjs": 'import { formatPct } from "../src/util.js";\ncheck("formatPct pads (#104)", true);\n',
};
for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.join(repo, path.dirname(p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t); }
const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a]).toString().trim();
g("init", "-q", "-b", "main"); g("add", "-A"); g("commit", "-q", "-m", "c0");
const commit = g("rev-parse", "HEAD");

const feesNames = ["addFees() rounds down (#101)", "clampScore bounds", "`deepHelper` is reached through math", "orphanFn is not imported", "covers INT-007 and #999999", "formatPct handles 0", "build works"];
const runResults = [
  { name: "fees", status: "passed", passed: 7, total: 7, code: 0, ms: 5, assertions: feesNames.map((name) => ({ name, outcome: "passed" })) },
  { name: "other", status: "passed", passed: 1, total: 1, code: 0, ms: 3, assertions: [{ name: "formatPct pads (#104)", outcome: "passed" }] },
  { name: "ghost", status: "failed", passed: 0, total: 1, code: 1, ms: 1, reason: "x", assertions: [{ name: "addFees() in a suite with no file", outcome: "failed" }] },
];
const provenance = provenanceFromEnv({}, { cwd: repo, now: new Date("2026-12-19T12:00:00Z") });
const records = buildRecords({ results: runResults, provenance, startedAt: Date.parse("2026-12-19T12:00:00Z"), finishedAt: Date.parse("2026-12-19T12:00:01Z"), exitCode: 1, root: repo });
const v = validateArtifact(toJsonl(records));
check("fixture: CI records come from the real emitter and validate against INT-007", v.ok === true && provenance.commit === commit, v.errors?.slice(0, 3));

const index = build(gitSnapshot(repo, commit, makeScope({ include: ["src/", "test/"] })));
const suites = { fees: { description: "fee maths (#102)", owner: "#103" }, other: { description: "formatting", owner: "#104" } };
const requirements = { ids: new Set(["#101", "#102", "#103", "#104", "#1075"]), aliases: { "INT-007": "#1075" } };
const map = mapTests({ index, records, suites, requirements });
const A = (name) => map.assertions.find((a) => a.name === name);
const syms = (a) => a.symbols.map((s) => [s.path, s.name, s.basis, s.confidence]);
const reqs = (a) => a.requirements.map((r) => [r.id, r.basis]).sort();
const unres = (a) => a.unresolved.map((u) => [u.kind, u.token || u.ref || u.path, u.reason]);

// ---------------- truth table: known mappings ----------------
check("schema, commit and artifact provenance", map.schema === SCHEMA && map.commit === commit && map.artifact.commit === commit && map.artifact.source_trust === "local");
{
  const a = A("addFees() rounds down (#101)");
  check("known: addFees() → src/math.js#addFees, direct name match 0.8", eq(syms(a), [["src/math.js", "addFees", "name_match_direct", 0.8]]), syms(a));
  check("known: #101 from the name, #102 from the description, #103 from the owner", eq(reqs(a), [["#101", "explicit_name"], ["#102", "suite_description"], ["#103", "manifest_owner"]]), reqs(a));
  check("known: suite files with basis — direct imports 0.6, transitive 0.3 with the path", eq(a.files.map((f) => [f.path, f.basis, f.confidence]), [["src/deep.js", "transitive_import", 0.3], ["src/math.js", "static_import", 0.6], ["src/util.js", "static_import", 0.6]]) && eq(a.files[0].evidence.via, ["test/fees.mjs", "src/math.js", "src/deep.js"]) && a.files[1].evidence.import_line === 1, a.files);
  check("known: the assertion's source line is carried from INT-009", a.source_line === 3 && a.source_line_status === "found");
}
{
  const a = A("`deepHelper` is reached through math");
  check("known: deepHelper → src/deep.js, transitive name match 0.6", eq(syms(a), [["src/deep.js", "deepHelper", "name_match_transitive", 0.6]]), syms(a));
}
{
  const a = A("formatPct handles 0");
  check("known: formatPct → src/util.js, direct", eq(syms(a), [["src/util.js", "formatPct", "name_match_direct", 0.8]]));
}
{
  const a = A("formatPct pads (#104)");
  check("known: other suite — #104 from name and owner, kept once at the higher confidence", eq(reqs(a), [["#104", "explicit_name"]]) && a.requirements[0].confidence === CONFIDENCE.explicit_name);
  check("known: other suite sees only util.js", eq(a.files.map((f) => f.path), ["src/util.js"]));
}
{
  const a = A("covers INT-007 and #999999");
  check("known: INT-007 resolves through the crosswalk alias to #1075", a.requirements.some((r) => r.id === "#1075" && r.ref === "INT-007" && r.basis === "explicit_name"));
}

// ---------------- ambiguous and unknown links stay unresolved ----------------
{
  const a = A("clampScore bounds");
  check("ambiguous: clampScore exists in two imported files → no symbol link", a.symbols.length === 0);
  check("ambiguous: listed as unresolved with both candidates", eq(unres(a), [["symbol", "clampScore", "ambiguous"]]) && eq(a.unresolved[0].candidates.map((c) => c.path), ["src/math.js", "src/util.js"]), a.unresolved);
}
{
  const a = A("orphanFn is not imported");
  check("unresolved: a symbol outside the suite's import closure is not linked", a.symbols.length === 0 && eq(unres(a), [["symbol", "orphanFn", "not_in_import_closure"]]));
}
{
  const a = A("covers INT-007 and #999999");
  check("unresolved: an issue ref not in the catalogue is not linked", !a.requirements.some((r) => r.id === "#999999") && unres(a).some((u) => eq(u, ["requirement", "#999999", "unknown_requirement"])));
}
{
  const a = A("build works");
  check("prose: a common word that is also a symbol elsewhere is not a candidate", a.symbols.length === 0 && a.unresolved.length === 0);
}
{
  const a = A("addFees() in a suite with no file");
  check("unresolved: a suite whose file is not in the index has no file links and says so", a.files.length === 0 && a.symbols.length === 0 && unres(a).some((u) => u[2] === "suite_not_indexed"));
}
check("an INT id with no crosswalk entry is unknown, not guessed", (() => { const m = mapTests({ index, records, suites, requirements: { ids: requirements.ids, aliases: {} } }); return m.assertions.find((x) => x.name.startsWith("covers")).unresolved.some((u) => u.ref === "INT-007" && u.reason === "unknown_requirement"); })());
check("summary counts", eq(map.summary, { assertions: 9, with_symbol: 4, with_requirement: 8, with_file: 8, unresolved_ambiguous: 1, unresolved_unknown_requirement: 1 }), map.summary);

// ---------------- coverage (per suite) ----------------
{
  const cov = { fees: { "src/math.js": [2], "src/deep.js": [1] } };
  const m = mapTests({ index, records, suites, requirements, suiteCoverage: cov });
  const a = m.assertions.find((x) => x.name.startsWith("addFees()"));
  check("coverage: a covered line inside the named symbol raises it to coverage_symbol 0.95", eq(syms(a), [["src/math.js", "addFees", "coverage_symbol", 0.95]]) && a.symbols[0].evidence.covered_lines_in_symbol === 1);
  check("coverage: covered files become coverage_file 0.9; uncovered keep their import basis", eq(a.files.map((f) => [f.path, f.basis]), [["src/deep.js", "coverage_file"], ["src/math.js", "coverage_file"], ["src/util.js", "static_import"]]));
  check("coverage: ambiguity is not resolved by coverage", m.assertions.find((x) => x.name === "clampScore bounds").symbols.length === 0);
  check("coverage: absent per-suite coverage is stated, never zero", map.coverage === "none" && m.coverage === "per_suite");
}

// ---------------- revision safety and invalidation ----------------
check("refuses records from another commit (revision_mismatch)", throws(() => mapTests({ index: { ...index, commit: "0".repeat(40) }, records, suites, requirements }), "revision_mismatch"));
check("refuses records without exactly one provenance record", throws(() => mapTests({ index, records: records.filter((r) => !r.schema.includes("provenance")), suites }), "bad_provenance") && throws(() => mapTests({ index, records: [records[0], ...records], suites }), "bad_provenance"));
{
  fs.writeFileSync(path.join(repo, "src/deep.js"), "export function deepHelper(s) { return s + 0; }\n");
  g("commit", "-q", "-am", "c1");
  const i1 = update(index, gitSnapshot(repo, "HEAD", makeScope({ include: ["src/", "test/"] })));
  const inv = invalidated(map, i1.delta, { index: i1 });
  const feesKeys = map.assertions.filter((a) => a.suite === "fees").map((a) => a.key).sort();
  check("invalidation: a change in deep.js invalidates every fees assertion (transitive) and not the other suite", eq(inv, feesKeys) && !inv.includes(A("formatPct pads (#104)").key), { inv: inv.length, fees: feesKeys.length });
  check("invalidation: the old map is refused against the new commit's records", throws(() => mapTests({ index: i1, records, suites, requirements }), "revision_mismatch"));
}
{
  // Every assertion whose entry differs between two revisions must be named by invalidated().
  const NAMES = ["alphaFn adds", "betaFn (#1) adds", "gammaFn adds", "plain words"];
  const mk = (commit, files, meta) => {
    const idx = buildIndex(memorySnapshot(commit, files, makeScope()));
    const recs = [{ schema: "ci-intel/provenance/v1", id: "p", run_id: "r", commit, source_trust: "local" }];
    for (const s of ["one", "two"]) {
      recs.push({ schema: "ci-intel/test/v1", id: "t-" + s, key: "k-" + s, suite: s, source_path: `test/${s}.mjs` });
      for (const [i, name] of NAMES.entries()) recs.push({ schema: "ci-intel/assertion/v1", test: "t-" + s, key: `${s}-${i}`, name, occurrence: 1, outcome: "passed", source_path: `test/${s}.mjs`, source_line: null, source_line_status: "not_found" });
    }
    return { idx, map: mapTests({ index: idx, records: recs, suites: meta, requirements: { ids: null, aliases: {} } }) };
  };
  const F = { "test/one.mjs": 'import "../src/a.js";\n', "test/two.mjs": 'import "../src/b.js";\n', "src/a.js": "export function alphaFn() {}\n", "src/b.js": 'import "./c.js";\nexport function betaFn() {}\n', "src/c.js": "export const c = 1;\n", "src/lone.js": "export function gammaFn() {}\n", "test/run.mjs": "// a\n" };
  const M = { one: { description: "first (#10)", owner: "#10" }, two: { description: "second (#11)", owner: "#11" } };
  const cases = [
    ["a symbol added to a linked file", { ...F, "src/c.js": "export function alphaFn() {}\n" }, M],
    ["a same-named symbol added outside the closure", { ...F, "src/new.js": "export function betaFn() {}\n" }, M],
    ["an unresolved candidate deleted", (({ "src/lone.js": _, ...r }) => r)(F), M],
    ["an unresolved candidate moved down", { ...F, "src/lone.js": "\n\nexport function gammaFn() {}\n" }, M],
    ["runner descriptions edited", { ...F, "test/run.mjs": "// b\n" }, { ...M, two: { description: "second (#12)", owner: "#11" } }],
  ];
  const a = mk("syn-m0", F, M);
  const strip = (x) => JSON.stringify(x);
  for (const [i, [what, files, meta]] of cases.entries()) {
    const b = mk("syn-m" + (i + 1), files, meta), d = update(a.idx, memorySnapshot("syn-m" + (i + 1), files, makeScope())).delta;
    const differ = a.map.assertions.filter((x, j) => strip(x) !== strip(b.map.assertions[j])).map((x) => x.key), inv = invalidated(a.map, d, { index: b.idx });
    check(`invalidation: ${what} names every entry that changes`, differ.length > 0 && differ.every((x) => inv.includes(x)), { differ, inv });
  }
  const only = { ...F, "src/lone.js": "export function gammaFn() { return 1; }\n" };
  const inv = invalidated(a.map, update(a.idx, memorySnapshot("syn-z", only, makeScope())).delta, { index: buildIndex(memorySnapshot("syn-z", only, makeScope())) });
  check("invalidation: unrelated assertions stay valid", eq(inv, ["one-2", "two-2"]), inv);
  check("invalidation: metadata outside the index scope is passed as changedPaths", invalidated(a.map, { added: [], changed: [], deleted: [], affected: [] }, { index: a.idx, changedPaths: ["test/manifest.json"] }).length === a.map.assertions.length);
  const none = { added: [], changed: [], deleted: [], affected: [] };
  check("invalidation: a changedPaths entry reaches the assertions linked to it as a file or a symbol", eq(invalidated(a.map, none, { index: a.idx, changedPaths: ["src/a.js"] }).filter((k) => k.startsWith("one")), ["one-0", "one-1", "one-2", "one-3"]) && eq(invalidated({ assertions: [{ key: "s", source_path: "t", name: "x", files: [], symbols: [{ path: "src/a.js" }], unresolved: [] }] }, none, { index: a.idx, changedPaths: ["src/a.js"] }), ["s"]));
  check("invalidation: the new index is required", throws(() => invalidated(a.map, { added: [], changed: [], deleted: [], affected: [] }), "index_required"));
}
check("deterministic: the same inputs give the same map", eq(mapTests({ index, records, suites, requirements }), map));

// ---------------- this repository's own metadata ----------------
{
  const meta = suiteMetaFromRepo({ runText: fs.readFileSync(path.join(root, "test/run.mjs"), "utf8"), manifest: JSON.parse(fs.readFileSync(path.join(root, "test/manifest.json"), "utf8")) });
  check("repo: suite descriptions parsed from test/run.mjs SUITES", Object.values(meta).filter((m) => m.description).length > 300 && /#1077/.test(meta["ci-intel-coverage"].description));
  check("repo: manifest owners attached", meta["ci-intel-coverage"].owner === "#1077" && meta["intel-code-index"]?.owner === "#1103");
  const reqsRepo = requirementsFromInterfaces(JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/interfaces.v1.json"), "utf8")));
  check("repo: INT ids crosswalk to issues from the INT-001 interface contract", reqsRepo.aliases["INT-001"] === "#1069" && reqsRepo.aliases["INT-009"] === "#1077" && Object.keys(reqsRepo.aliases).length === 30);
}

// ---------------- CLI ----------------
{
  const art = path.join(tmp, "a.jsonl");
  fs.writeFileSync(art, toJsonl(buildRecords({ results: runResults, provenance: provenanceFromEnv({}, { cwd: repo }), startedAt: Date.now(), finishedAt: Date.now(), exitCode: 1, root: repo })));
  const out = [];
  const code = cli(["map", "--repo", repo, "--store", path.join(tmp, "st"), "--artifact", art, "--include", "src/,test/", "--suites", "none"], { out: (s) => out.push(s) });
  const res = JSON.parse(out[0] || "{}");
  check("cli: map indexes the artifact's commit and prints the summary", code === 0 && res.commit === g("rev-parse", "HEAD") && res.summary.assertions === 9, out);
  {
    // The published revision is a later commit; mapping the older one must not change that, nor use an index that lacks the suites.
    const st = path.join(tmp, "st2"), quiet = { out: () => {} }, at = res.commit;
    cli(["index", "--repo", repo, "--store", st, "--rev", at, "--include", "src/"], quiet);
    g("commit", "-q", "--allow-empty", "-m", "later"); const later = g("rev-parse", "HEAD");
    cli(["index", "--repo", repo, "--store", st, "--include", "src/"], quiet);
    const lines = []; cli(["map", "--repo", repo, "--store", st, "--artifact", art, "--include", "src/,test/", "--suites", "none"], { out: (s) => lines.push(s) });
    check("cli: map builds again when the stored index has a narrower scope, and leaves the published revision alone", eq(JSON.parse(lines[0]).summary, res.summary) && res.summary.with_file > 0 && openStore(st).current().commit === later, lines);
  }
  check("only code can be a symbol an assertion names: a table does not change the map", (() => {
    const with_ = (sql) => build(memorySnapshot("syn-sql", { ...files, "migrations/0001.sql": sql }, makeScope())), prov = records.map((r) => (r.commit ? { ...r, commit: "syn-sql" } : r.name === "build works" ? { ...r, name: "fee_rows are kept" } : r));
    const m = (sql) => mapTests({ index: with_(sql), records: prov, suites, requirements }).assertions;
    return eq(m("CREATE TABLE fee_rows (x);\n"), m("SELECT 1;\n"));
  })());
  check("cli: map refuses an artifact that does not validate", throws(() => cli(["map", "--repo", repo, "--store", path.join(tmp, "st"), "--artifact", path.join(repo, "src/math.js")], { out: () => {} }), "invalid_artifact"));
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/test-map.md"), "utf8");
  check("doc names every basis with its confidence", Object.entries(CONFIDENCE).every(([k, c]) => doc.includes("`" + k + "`") && doc.includes(String(c))));
  check("doc names every unresolved reason and refusal", ["ambiguous", "not_in_import_closure", "unknown_requirement", "suite_not_indexed", "test_record_missing", "revision_mismatch", "bad_provenance", "invalid_artifact"].every((r) => doc.includes("`" + r + "`")));
}

fs.rmSync(tmp, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-test-map checks passed`);
process.exit(nfail ? 1 : 0);
