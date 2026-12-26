/* Coverage, assertion identities and execution metadata (INT-009, #1077).
 *
 * Line, branch and function coverage come from real V8 output of synthetic
 * modules (test/fixtures/ci-intel/cov/). The expected counts are worked out
 * by hand below. Totals must reconcile. A file nobody loaded must be
 * not_loaded, never 0%. A coverage failure must be recorded as failed, never
 * as zero coverage. Assertion source lines are found, ambiguous or
 * not_found, never guessed. Renamed tests and checks are reported as
 * candidates and their identities are not merged. The real runner, in a
 * sandbox, must give the same exit code and stdout with coverage on.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { countableLines, mergeV8, summarise, reconcile, readCoverageDir, scopeFiles, relInRoot, inScope, normaliseScope, METHOD } from "../tools/intel/ci/coverage.mjs";
import { literalLines, resolveLines } from "../tools/intel/ci/assertion-source.mjs";
import { collectExecution } from "../tools/intel/ci/execution.mjs";
import { compareRecords, similarity, MAX_PAIRS } from "../tools/intel/ci/compare.mjs";
import { coverageFrom, buildRecords, provenanceFromEnv, toJsonl, emitFromRunner } from "../tools/intel/ci/emit.mjs";
import { validateArtifact, validateRecord, record, testKey, assertionKey } from "../tools/intel/ci/schema.mjs";
import { validRecords, jsonl } from "./fixtures/ci-intel/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1500)));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ci-intel-cov-"));
const COV = "test/fixtures/ci-intel/cov";
const SCOPE = [`${COV}/lib/`];
const SAMPLE = `${COV}/lib/sample.mjs`, OTHER = `${COV}/lib/other.mjs`;
const v8run = (driver) => {
  const dir = fs.mkdtempSync(path.join(tmp, "v8-"));
  const r = spawnSync(process.execPath, [path.join(root, COV, driver)], { cwd: root, env: { ...process.env, NODE_V8_COVERAGE: dir }, encoding: "utf8" });
  return { dir, status: r.status, files: readCoverageDir(dir).files };
};

// ---- countable lines
const layout = countableLines([
  "const a = 1; // trailing", "// only a comment", "", "/* block", "   still block */", "const s = '// not a comment';",
  "const t = `line one", "// inside a template", "end`;", "const re = /'/; const b = 2;", "  ", "x();",
].join("\n"));
check("countable lines: comments and blank lines are not lines; strings, templates and regex quotes do not hide code",
  JSON.stringify(layout.code) === JSON.stringify([true, false, false, false, false, true, true, true, true, true, false, true]), layout.code);
check("sample.mjs has exactly 10 countable lines (2-7, 9-11, 15)", (() => { const l = countableLines(fs.readFileSync(path.join(root, SAMPLE), "utf8")); return l.code.map((c, i) => (c ? i + 1 : 0)).filter(Boolean).join() === "2,3,4,5,6,7,9,10,11,15"; })());

// ---- V8 coverage, by hand: classify(1) in A; classify(50) and half(4) in B.
const A = v8run("drive-a.mjs"), B = v8run("drive-b.mjs");
check("the drivers ran and V8 wrote coverage files", A.status === 0 && B.status === 0 && A.files.length > 0 && B.files.length > 0);
const sum = (files) => summarise(mergeV8(files, { root, scope: SCOPE }), { root, scope: SCOPE });
const sA = sum(A.files), sB = sum(B.files), sAB = sum([...A.files, ...B.files]);
const fileOf = (s, p) => s.files.find((f) => f.path === p);
check("A alone: lines 6/10 (the 'big' arm and unused() body not run), functions 1/3, branches 0/1",
  JSON.stringify(fileOf(sA, SAMPLE)) === JSON.stringify({ path: SAMPLE, status: "measured", lines: { covered: 6, total: 10 }, branches: { covered: 0, total: 1 }, functions: { covered: 1, total: 3 } }), fileOf(sA, SAMPLE));
check("B alone: lines 7/10, functions 2/3 (classify and half)", fileOf(sB, SAMPLE).lines.covered === 7 && fileOf(sB, SAMPLE).functions.covered === 2, fileOf(sB, SAMPLE));
check("A+B merged: lines 8/10, functions 2/3, both arms of the if covered (2/2)",
  JSON.stringify(fileOf(sAB, SAMPLE)) === JSON.stringify({ path: SAMPLE, status: "measured", lines: { covered: 8, total: 10 }, branches: { covered: 2, total: 2 }, functions: { covered: 2, total: 3 } }), fileOf(sAB, SAMPLE));
check("a block V8 left out in one process takes its parent's count there (the 'big' arm counted from B)",
  (() => { const m = mergeV8([...A.files, ...B.files], { root, scope: SCOPE }).get(SAMPLE); return [...m.branches.values()].every((n) => n > 0); })());
check("merging is order-independent", JSON.stringify(sum([...B.files, ...A.files])) === JSON.stringify(sAB));
check("a file in scope that no process loaded is not_loaded with null counts, not 0%",
  JSON.stringify(fileOf(sAB, OTHER)) === JSON.stringify({ path: OTHER, status: "not_loaded", lines: null, branches: null, functions: null }));
check("run totals are the sums over measured files and list not_loaded files beside them",
  JSON.stringify(sAB.run) === JSON.stringify({ lines: { covered: 8, total: 10 }, branches: { covered: 2, total: 2 }, functions: { covered: 2, total: 3 }, files_measured: 1, files_not_loaded: 1 }) && reconcile(sAB).length === 0, sAB.run);
check("nothing loaded at all: run counts null, every file not_loaded, still reconciles", (() => { const s = sum([]); return s.run.lines === null && s.run.files_measured === 0 && s.files.every((f) => f.status === "not_loaded") && reconcile(s).length === 0; })());
const tampered = structuredClone(sAB); tampered.run.lines.total += 1;
check("reconcile names a run total that is not the sum of its files", reconcile(tampered).includes("run_lines_not_sum_of_files"));
const tampered2 = structuredClone(sAB); tampered2.files[0].lines = { covered: 0, total: 3 };
check("reconcile names a not_loaded file that carries counts", reconcile(tampered2).includes("not_loaded_with_counts"));
const tampered3 = structuredClone(sAB); tampered3.files.push({ path: "x.mjs", status: "measured", lines: { covered: 5, total: 4 }, branches: { covered: 0, total: 0 }, functions: { covered: 0, total: 0 } });
check("reconcile names covered > total and the file count mismatch", (() => { const p = reconcile(tampered3); return p.includes("lines_covered_exceeds_total") && p.includes("file_count_mismatch"); })());
// Independent recount (review finding 2): a file and the run changed the same
// way still sum up, so only a recount from the merged counts catches it.
const mergedAB = mergeV8([...A.files, ...B.files], { root, scope: SCOPE });
check("reconcile with the merged counts passes the real summary", reconcile(sAB, mergedAB).length === 0, reconcile(sAB, mergedAB));
const consistentLie = structuredClone(sAB); fileOf(consistentLie, SAMPLE).lines.covered += 1; consistentLie.run.lines.covered += 1;
check("a file total and the run total raised together: sums agree, the recount does not",
  reconcile(consistentLie).length === 0 && reconcile(consistentLie, mergedAB).includes("file_counts_differ_from_recount"), reconcile(consistentLie, mergedAB));
const dropped = structuredClone(sAB); dropped.files = dropped.files.filter((f) => f.path !== SAMPLE); dropped.run = { lines: null, branches: null, functions: null, files_measured: 0, files_not_loaded: 1 };
check("a merged file missing from the summary is named", reconcile(dropped, mergedAB).includes("merged_file_not_reported"), reconcile(dropped, mergedAB));
// A byte order mark is not part of V8's offsets.
{
  const broot = fs.mkdtempSync(path.join(tmp, "bom-"));
  fs.mkdirSync(path.join(broot, "lib"));
  const body = "export function f() {\n  return 1;\n}\n";
  fs.writeFileSync(path.join(broot, "lib/b.mjs"), "\ufeff" + body);
  const fake = { result: [{ url: `file://${path.join(broot, "lib/b.mjs")}`, functions: [
    { functionName: "", ranges: [{ startOffset: 0, endOffset: body.length, count: 1 }] },
    { functionName: "f", ranges: [{ startOffset: 7, endOffset: body.length - 1, count: 1 }] },
  ] }] };
  const m = mergeV8([fake], { root: broot, scope: ["lib/"] }).get("lib/b.mjs");
  check("a file with a byte order mark: the script range is still the script, one function counted", m.functions.size === 1 && [...m.functions.values()][0] === 1, [...m.functions]);
  // A file name a record cannot hold fails coverage, not the artifact.
  fs.writeFileSync(path.join(broot, "lib/a b.mjs"), "export const x = 1;\n");
  const dir = fs.mkdtempSync(path.join(tmp, "v8-odd-"));
  fs.writeFileSync(path.join(dir, "coverage-1.json"), JSON.stringify(fake));
  const r = coverageFrom(dir, { root: broot, scope: ["lib/"] });
  check("a file in scope whose name a record cannot hold: coverage failed (coverage_path_unsupported), no records", r.status === "failed" && r.coverage === null && r.problems.includes("coverage_path_unsupported"), r);
}
// The script's own range (review finding 10): only a range from 0 to the end
// of the source is the script; an anonymous function at offset 0 is counted.
{
  const len = fs.readFileSync(path.join(root, SAMPLE), "utf8").length;
  const url = `file://${path.join(root, SAMPLE)}`;
  const fake = { result: [{ url, functions: [
    { functionName: "", ranges: [{ startOffset: 0, endOffset: len, count: 1 }] },
    { functionName: "", ranges: [{ startOffset: 0, endOffset: 12, count: 0 }] },
  ] }] };
  const m = mergeV8([fake], { root, scope: SCOPE }).get(SAMPLE);
  check("an anonymous function that starts at offset 0 is a function, not the script", m.functions.size === 1 && m.functions.get("0:12") === 0, [...m.functions]);
}

// The line lexer on what a simple scanner gets wrong (review finding 10).
// Each case lists the 1-based lines that must count as code.
for (const [label, src, want] of [
  ["a regex literal with a backtick does not open a template", "const r = /^```json/;\n// c\nx();\n", [1, 3]],
  ["a regex literal with /* does not open a comment", "const r = /a\\/*b/;\n\nx();\n", [1, 3]],
  ["a regex after return, with a quote in a class", "function f(s) {\n  return /['\"]/.test(s);\n}\n// end\n", [1, 2, 3]],
  ["division is not a regex: a / b / c", "const q = a / b / c;\n// note\ny();\n", [1, 3]],
  ["a nested template inside ${ } keeps the outer template open", "const t = `a ${b ? `x` : 'y'} c\n\n// not a comment\n`;\nz();\n", [1, 3, 4, 5]],
  ["// inside a string is not a comment", "const u = 'http://x';\n\nw();\n", [1, 3]],
  ["a block comment over lines counts no line", "/* one\n two */\nv();\n", [3]],
  // From the second review: each of these used to lose a newline, shifting
  // every later line of the file.
  ["a++ / 2 is division", "let a = i++ / 2;\n\nlet b = 1;\n", [1, 3]],
  ["a property named in: a.in / b is division", "const r = a.in / b;\n\nz;\n", [1, 3]],
  ["a misread regex after ) stops at its line", "if (x) /=/.test(y);\n\nz;\n", [1, 3]],
  ["a CRLF line continuation inside a string", "const s = \"a\\\r\nb\";\r\n\r\nz;\r\n", [1, 2, 4]],
  ["an unterminated string stops at its line", "const s = 'abc\n\nz;\n", [1, 3]],
]) {
  const { code } = countableLines(src);
  const got = code.map((c, i) => (c ? i + 1 : 0)).filter(Boolean);
  check(`line lexer: ${label}`, JSON.stringify(got) === JSON.stringify(want), got);
}

// ---- scope and paths
check("only file: URLs inside the repository map to paths", relInRoot("file:///etc/passwd", root) === null && relInRoot("node:fs", root) === null && relInRoot(`file://${root}/worker/index.js`, root) === "worker/index.js");
check("node_modules and non-JS files are out of scope", !inScope("worker/node_modules/x.js", ["worker/"]) && !inScope("worker/a.json", ["worker/"]) && inScope("worker/lib/a.js", ["worker/"]));
// Scope entries (review finding 6).
check("scope entries become directory prefixes: 'worker' does not match worker-legacy/",
  JSON.stringify(normaliseScope(["worker", "./lib/", "worker/"])) === JSON.stringify({ scope: ["worker/", "lib/"], rejected: [] }) && !inScope("worker-legacy/a.js", normaliseScope(["worker"]).scope));
check("a scope longer than the record can hold (300 characters) is rejected as a whole",
  (() => { const r = normaliseScope(Array.from({ length: 40 }, (_, i) => `worker/some-dir-name-${i}/`)); return r.scope.length === 0 && r.rejected.length === 40; })());
for (const bad of ["/etc", "../x", "worker/../x", ".github", "a//b", "C:/x", "a\\b", ""]) {
  check(`scope entry ${JSON.stringify(bad)} is rejected, never resolved`, normaliseScope([bad]).scope.length === 0 && normaliseScope([bad]).rejected.length === 1);
}
{
  const exeOk = validRecords().find((r) => r.schema === "ci-intel/execution/1");
  for (const bad of ["/etc/", "../x/", "worker/../x/", "worker", ".github/"]) {
    check(`the schema rejects coverage_scope ${JSON.stringify(bad)}`, validateRecord({ ...exeOk, coverage: "enabled", coverage_method: "v8-precise", coverage_scope: bad }).errors.some((e) => e.field === "coverage_scope"));
  }
  check("the schema accepts coverage_scope 'worker/,lib/a/'", validateRecord({ ...exeOk, coverage: "enabled", coverage_method: "v8-precise", coverage_scope: "worker/,lib/a/" }).errors.length === 0);
  const out = path.join(tmp, "bad-scope.jsonl"), logs = [];
  const v8dir = fs.mkdtempSync(path.join(tmp, "v8-empty-"));
  const res = emitFromRunner({ file: out, results: [], startedAt: Date.now() - 1000, exitCode: 0, env: {}, cwd: root, coverageDir: v8dir, coverageScope: ["../outside"], log: (l) => logs.push(l) });
  const recs = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const exe = recs.find((r) => r.schema === "ci-intel/execution/1");
  check("a scope outside the checkout fails coverage as a whole: execution says failed, no coverage records, artifact valid",
    res.written && exe?.coverage === "failed" && !recs.some((r) => r.schema === "ci-intel/coverage/1") && /coverage_scope_rejected/.test(logs.join("\n")), { res, exe, logs });
}
check("scopeFiles lists the fixture modules, sorted", scopeFiles(root, SCOPE).join() === [OTHER, SAMPLE].join());
check("the default scope (worker/) lists the real Worker sources", scopeFiles(root).includes("worker/index.js") && scopeFiles(root).every((p) => p.startsWith("worker/")));

// ---- coverage failures are explicit
check("a missing coverage directory is recorded as failed, with no counts", (() => { const c = coverageFrom(path.join(tmp, "nope"), { root, scope: SCOPE }); return c.status === "failed" && c.coverage === null && c.problems.includes("coverage_dir_missing"); })());
check("an unreadable coverage file is recorded as failed", (() => { const d = fs.mkdtempSync(path.join(tmp, "bad-")); fs.writeFileSync(path.join(d, "coverage-1.json"), "{not json"); const c = coverageFrom(d, { root, scope: SCOPE }); return c.status === "failed" && c.problems.includes("coverage_file_unreadable"); })());
check("a readable directory gives status enabled and the merged summary", (() => { const c = coverageFrom(A.dir, { root, scope: SCOPE }); return c.status === "enabled" && fileOf(c.coverage, SAMPLE).lines.covered === 6; })());

// ---- assertion source lines
const src = fs.readFileSync(path.join(root, COV, "suite-cov-a.mjs"), "utf8");
check("a name written once as a literal is found on its line", JSON.stringify(resolveLines(src, [{ name: "classify small", occurrence: 1 }])) === JSON.stringify([{ source_line: 5, source_line_status: "found" }]));
check("a name written on two lines is ambiguous for every occurrence, never paired by order",
  resolveLines(src, [{ name: "repeated name", occurrence: 1 }, { name: "repeated name", occurrence: 2 }]).every((r) => r.source_line === null && r.source_line_status === "ambiguous"));
check("an interpolated name is not_found", resolveLines(src, [{ name: "computed 2", occurrence: 1 }])[0].source_line_status === "not_found");
check("a missing source file is not_resolved", resolveLines(null, [{ name: "x", occurrence: 1 }])[0].source_line_status === "not_resolved");
check("quotes and backslashes in a name are matched in their escaped form", literalLines('check("say \\"hi\\"", 1);\ncheck(\'it\\\'s\', 2);', 'say "hi"').join() === "1" && literalLines('check(\'it\\\'s\', 2);', "it's").join() === "1");
check("a name that is only part of a literal is not a match", literalLines('log("PASS  classify small");', "classify small").length === 0);

// ---- execution metadata
const ex = collectExecution({ root, env: { npm_config_user_agent: "npm/10.9.4 node/v22.23.5 linux x64", ImageOS: "ubuntu24", ImageVersion: "20261201.1", RUNNER_OS: "Linux" }, coverage: "enabled", coverageScope: "worker/" });
const lock = createHash("sha256").update(fs.readFileSync(path.join(root, "package-lock.json"))).digest("hex");
check("execution: Node and V8 from this process, npm from the user agent, image from ImageOS/ImageVersion",
  ex.node_version === process.versions.node && ex.v8_version === process.versions.v8 && ex.tools.npm === "10.9.4" && ex.runner_image === "ubuntu24/20261201.1" && ex.runner_os === "Linux", ex);
check("execution: tool versions are the installed packages", ["wrangler", "esbuild", "playwright"].every((t) => ex.tools[t] === JSON.parse(fs.readFileSync(path.join(root, "node_modules", t, "package.json"), "utf8")).version), ex.tools);
check("execution: lockfile SHA-256 of package-lock.json", ex.lockfile_sha256 === lock);
check("execution: coverage enabled names method and scope; disabled has neither", ex.coverage_method === METHOD && ex.coverage_scope === "worker/" && (() => { const d = collectExecution({ root, env: {} }); return d.coverage === "disabled" && d.coverage_method === null && d.coverage_scope === null && d.tools.npm === null && d.runner_image === null; })());
check("execution: a version that is not a plain version string is null", collectExecution({ root, env: { npm_config_user_agent: "npm/$(whoami) node/x" } }).tools.npm === null);
check("execution: an unreadable lockfile gives null", collectExecution({ root: tmp, env: {} }).lockfile_sha256 === null);

// ---- records: coverage and execution validate inside a full artifact
const prov = provenanceFromEnv({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "example/ci-fixture", GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_RUN_ID: "9", GITHUB_JOB: "test" }, { now: 0 });
const recs = buildRecords({ results: [{ name: "x", code: 0, status: "passed", passed: 1, total: 1, ms: 1, assertions: [{ outcome: "passed", name: "a" }] }], provenance: prov, startedAt: 0, finishedAt: 1, exitCode: 0, root, execution: ex, coverage: sAB });
const vr = validateArtifact(toJsonl(recs));
check("an artifact with coverage and execution records validates", vr.ok && vr.by_kind.coverage === 3 && vr.by_kind.execution === 1, vr);
const runCov = recs.find((r) => r.schema === "ci-intel/coverage/1" && r.scope === "run");
check("the run coverage record equals the sum of the file records", (() => {
  const fs_ = recs.filter((r) => r.schema === "ci-intel/coverage/1" && r.scope === "file" && r.status === "measured");
  return ["lines", "branches", "functions"].every((k) => runCov[k].covered === fs_.reduce((a, f) => a + f[k].covered, 0) && runCov[k].total === fs_.reduce((a, f) => a + f[k].total, 0));
})(), runCov);
const none = buildRecords({ results: [], provenance: prov, startedAt: 0, finishedAt: 1, exitCode: 0, root, execution: ex, coverage: sum([]) });
check("with nothing loaded, the run record is not_loaded (not 0%) and the artifact validates", none.find((r) => r.scope === "run").status === "not_loaded" && validateArtifact(toJsonl(none)).ok);

// ---- renamed tests and checks
const base = validRecords();
const renamedCheck = structuredClone(base);
{ // rename "rejects" in beta to "rejects bad input", re-deriving ids and keys
  const t = renamedCheck.find((r) => r.suite === "beta");
  const i = renamedCheck.findIndex((r) => r.schema === "ci-intel/assertion/1" && r.test === t.id);
  const { schema, id, ...f } = renamedCheck[i];
  renamedCheck[i] = record("assertion", { ...f, name: "rejects bad input", key: assertionKey({ test_key: t.key, name: "rejects bad input", occurrence: 1 }) });
  const fi = renamedCheck.findIndex((r) => r.schema === "ci-intel/failure/1");
  const { schema: s2, id: i2, ...ff } = renamedCheck[fi];
  renamedCheck[fi] = record("failure", { ...ff, assertion: renamedCheck[i].id });
}
check("the renamed-check artifact is itself valid", validateArtifact(jsonl(renamedCheck)).ok, validateArtifact(jsonl(renamedCheck)).errors);
const cmp = compareRecords(base, renamedCheck);
const cand = cmp.assertions.rename_candidates[0];
check("a renamed check: one removed, one added, one rename candidate; the two keys stay distinct",
  cmp.assertions.removed === 1 && cmp.assertions.added === 1 && cmp.assertions.rename_candidates.length === 1 && cand.from_name === "rejects" && cand.to_name === "rejects bad input" && cand.from_key !== cand.to_key && cand.basis === "same_ordinal", cmp);
check("unchanged checks keep their keys", cmp.assertions.unchanged === 2 && cmp.tests.unchanged === 2);
const movedSuite = validRecords().map((r) => r);
{ // move alpha to test/alpha-v2.mjs
  const prv = movedSuite[0], P = { provenance: prv.id };
  const ti = movedSuite.findIndex((r) => r.suite === "alpha");
  const { schema, id, ...tf } = movedSuite[ti];
  const key = testKey({ repository: prv.repository, source_path: "test/alpha-v2.mjs", suite: "alpha" });
  movedSuite[ti] = record("test", { ...tf, key, source_path: "test/alpha-v2.mjs" });
  for (let i = 0; i < movedSuite.length; i++) {
    const r = movedSuite[i];
    if (r.schema === "ci-intel/assertion/1" && r.test === id) { const { schema: s, id: x, ...af } = r; movedSuite[i] = record("assertion", { ...af, ...P, test: movedSuite[ti].id, source_path: "test/alpha-v2.mjs", key: assertionKey({ test_key: key, name: r.name, occurrence: r.occurrence }) }); }
  }
}
check("the moved-suite artifact is itself valid", validateArtifact(jsonl(movedSuite)).ok, validateArtifact(jsonl(movedSuite)).errors);
const cmp2 = compareRecords(base, movedSuite);
check("a moved suite file is a test rename candidate (same suite id), not merged", cmp2.tests.removed.length === 1 && cmp2.tests.added.length === 1 && cmp2.tests.rename_candidates[0]?.basis === "same_suite_id" && cmp2.tests.rename_candidates[0].from_key !== cmp2.tests.rename_candidates[0].to_key, cmp2.tests);
check("similarity: a small edit is similar (>= 0.6), an unrelated name is not", similarity("rejects", "reject") >= 0.6 && similarity("adds", "rejects bad input") < 0.6 && similarity("x", "x") === 1 && similarity("", "x") === 0);
// The most similar candidate wins, not the first (found while fixing review
// finding 11), and the cost is bounded.
{
  const mk = (names) => {
    const t = { schema: "ci-intel/test/1", id: "tst_x", key: "tk_x", suite: "s", source_path: "test/s.mjs" };
    return [t, ...names.map((name, i) => ({ schema: "ci-intel/assertion/1", test: "tst_x", key: `ak_${name}`, name, ordinal: i + 1 }))];
  };
  const c = compareRecords(mk(["z", "alpha beta gamma"]), mk(["alpha beta gamXX zz", "alpha beta gamma!", "z"]));
  check("rename candidate: the most similar name is chosen, not the first one that clears 0.6", c.assertions.rename_candidates.length === 1 && c.assertions.rename_candidates[0].to_name === "alpha beta gamma!", c.assertions.rename_candidates);
  check("similarity compares names on their first 200 characters", similarity("a".repeat(5000) + "x", "a".repeat(5000) + "y") === 1);
  const n = Math.ceil(Math.sqrt(2 * MAX_PAIRS)) + 2; // matched names are not rescored, so about n²/2 pairs
  const many = (p) => Array.from({ length: n }, (_, i) => `${p}${String(i).padStart(6, "0")}`);
  const t0 = Date.now(), big = compareRecords(mk(many("a")), mk(many("b")));
  check(`more than MAX_PAIRS (${MAX_PAIRS}) name pairs: no pair is visited, same-position candidates still reported, limited`,
  big.limited === true && big.assertions.rename_candidates.length === n && big.assertions.rename_candidates.every((c) => c.basis === "same_ordinal") && Date.now() - t0 < 5000, { limited: big.limited, ms: Date.now() - t0, c: big.assertions.rename_candidates.length });
  check("names whose lengths rule out 0.6 are not scored and not similar", compareRecords(mk(["ab"]), mk(["ab and a great deal more text"])).assertions.rename_candidates.every((r) => r.basis !== "similar_name"));
}
{
  const rn = (from, to) => { const b = structuredClone(base); const t = b.find((r) => r.suite === "beta"); const i = b.findIndex((r) => r.schema === "ci-intel/assertion/1" && r.test === t.id); const { schema, id, ...f } = b[i]; b[i] = record("assertion", { ...f, name: to, key: assertionKey({ test_key: t.key, name: to, occurrence: 1 }) }); return b.filter((r) => r.schema !== "ci-intel/failure/1"); };
  const near = compareRecords(base, rn("rejects", "reject"));
  check("a lightly edited name is a similar_name candidate", near.assertions.rename_candidates[0]?.basis === "similar_name" && near.assertions.rename_candidates[0].similarity >= 0.6, near.assertions);
}
check("an identical artifact compares as all unchanged", (() => { const c = compareRecords(base, validRecords()); return c.assertions.added === 0 && c.assertions.removed === 0 && c.tests.added.length === 0 && c.assertions.unchanged === 3; })());
const cliCmp = spawnSync(process.execPath, ["tools/intel/ci/compare.mjs", "test/fixtures/ci-intel/valid-run.jsonl", "test/fixtures/ci-intel/invalid-unknown-version.jsonl"], { cwd: root, encoding: "utf8" });
check("compare CLI refuses an invalid artifact (exit 1) before comparing", cliCmp.status === 1 && /version_unsupported/.test(cliCmp.stdout));

// ---- the real runner with coverage on, in a sandbox
const box = fs.mkdtempSync(path.join(tmp, "box-"));
fs.mkdirSync(path.join(box, "test"), { recursive: true }); fs.mkdirSync(path.join(box, "tools/intel"), { recursive: true }); fs.mkdirSync(path.join(box, "lib"));
fs.symlinkSync(path.join(root, "test/lib"), path.join(box, "test/lib"));
fs.symlinkSync(path.join(root, "tools/intel/ci"), path.join(box, "tools/intel/ci"));
for (const f of ["sample.mjs", "other.mjs"]) fs.copyFileSync(path.join(root, COV, "lib", f), path.join(box, "lib", f));
for (const s of ["suite-cov-a", "suite-cov-b"]) fs.copyFileSync(path.join(root, COV, `${s}.mjs`), path.join(box, "test", `${s}.mjs`));
const runner = fs.readFileSync(path.join(root, "test/run.mjs"), "utf8");
const sm = /\nconst SUITES = \[\n[\s\S]*?\n\];\n/.exec(runner);
fs.writeFileSync(path.join(box, "test/run.mjs"), runner.replace(sm[0], `\nconst SUITES = [["suite-cov-a","a"],["suite-cov-b","b"]];\n`));
fs.writeFileSync(path.join(box, "test/manifest.json"), JSON.stringify({ default_timeout_s: 60, entries: [] }));
spawnSync("git", ["init", "-q"], { cwd: box }); spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "f"], { cwd: box });
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|CI_INTEL_|NODE_V8_COVERAGE$|RUN_SUMMARY_JSON$|DEFI_SUITE_ID$)/.test(k)));
const go = (env) => spawnSync(process.execPath, ["test/run.mjs"], { cwd: box, env: { ...baseEnv, TEST_JOBS: "1", ...env }, encoding: "utf8", timeout: 120000 });
const plain = go({});
const art = path.join(box, "cov.jsonl");
// The runner gets a temporary directory of its own, so the clean-up check
// below cannot see directories made by any other run on this machine.
const runnerTmp = fs.mkdtempSync(path.join(tmp, "rtmp-"));
const withCov = go({ CI_INTEL_JSONL: art, CI_INTEL_COVERAGE: "1", CI_INTEL_COVERAGE_SCOPE: "lib/", TMPDIR: runnerTmp, TMP: runnerTmp, TEMP: runnerTmp });
const mask = (s) => s.replace(/\d+(\.\d+)?\s*(ms|s)\b/g, "T");
check("runner with coverage on: same exit code (0) and same stdout as without", plain.status === 0 && withCov.status === 0 && mask(plain.stdout) === mask(withCov.stdout), { a: plain.status, b: withCov.status, err: withCov.stderr.slice(-400) });
const text = fs.existsSync(art) ? fs.readFileSync(art, "utf8") : "";
const v = validateArtifact(text);
const rs = text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const cov = (p) => rs.find((r) => r.schema === "ci-intel/coverage/1" && r.path === p);
check("runner artifact validates, with coverage per file and for the run", v.ok && cov("lib/sample.mjs")?.status === "measured" && cov(null)?.scope === "run", v.errors);
check("runner coverage matches the hand count: sample.mjs 8/10 lines, 2/2 branches, 2/3 functions; other.mjs not_loaded",
  JSON.stringify([cov("lib/sample.mjs")?.lines, cov("lib/sample.mjs")?.branches, cov("lib/sample.mjs")?.functions]) === JSON.stringify([{ covered: 8, total: 10 }, { covered: 2, total: 2 }, { covered: 2, total: 3 }]) && cov("lib/other.mjs")?.status === "not_loaded", [cov("lib/sample.mjs"), cov("lib/other.mjs")]);
const exe = rs.find((r) => r.schema === "ci-intel/execution/1");
check("runner execution record: coverage enabled, v8-precise, scope lib/", exe?.coverage === "enabled" && exe.coverage_method === "v8-precise" && exe.coverage_scope === "lib/", exe);
const asr = rs.filter((r) => r.schema === "ci-intel/assertion/1");
check("runner assertion source lines: found 'classify small' at line 5; repeated names ambiguous; interpolated not_found",
  asr.find((a) => a.name === "classify small")?.source_line === 5 && asr.filter((a) => a.name === "repeated name").every((a) => a.source_line_status === "ambiguous") && asr.find((a) => a.name === "computed 2")?.source_line_status === "not_found", asr.map((a) => [a.name, a.source_line, a.source_line_status]));
check("the temporary V8 directory is removed after the run", fs.readdirSync(runnerTmp).filter((d) => d.startsWith("ci-intel-v8-")).length === 0, fs.readdirSync(runnerTmp));
const noCov = go({ CI_INTEL_JSONL: path.join(box, "nocov.jsonl") });
const nc = fs.readFileSync(path.join(box, "nocov.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
check("without CI_INTEL_COVERAGE: no coverage records, execution says disabled", noCov.status === 0 && !nc.some((r) => r.schema === "ci-intel/coverage/1") && nc.find((r) => r.schema === "ci-intel/execution/1").coverage === "disabled");
const lost = path.join(box, "no-such-dir"), noTmp = go({ CI_INTEL_JSONL: path.join(box, "notmp.jsonl"), CI_INTEL_COVERAGE: "1", TMPDIR: lost, TMP: lost, TEMP: lost });
const lostRecs = fs.existsSync(path.join(box, "notmp.jsonl")) ? fs.readFileSync(path.join(box, "notmp.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
check("without a temporary directory the suites still run, and coverage is recorded as failed", noTmp.status === 0 && /2\/2 suites passed/.test(noTmp.stdout) && lostRecs.find((r) => r.schema === "ci-intel/execution/1")?.coverage === "failed", { status: noTmp.status, err: noTmp.stderr.slice(-400) });
const covOnly = go({ CI_INTEL_COVERAGE: "1" });
check("CI_INTEL_COVERAGE without CI_INTEL_JSONL does nothing", covOnly.status === 0 && !/ci-intel:/.test(covOnly.stderr) && mask(covOnly.stdout) === mask(plain.stdout));

fs.rmSync(tmp, { recursive: true, force: true });
suiteResult(passed, failed);
