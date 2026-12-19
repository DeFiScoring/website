/* CI intelligence artifact schemas (INT-007, #1075): positive and negative cases.
 *
 * Valid fixtures are accepted. Malformed JSON, an unknown kind or version,
 * missing or unresolved provenance, unknown fields, forged ids, broken
 * references, duplicate keys and out-of-range values are rejected with a named
 * code and field, and no diagnostic carries a record value.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  validateArtifact, validateRecord, deriveId, record, parseStrict, testKey, assertionKey, schemaName, SCHEMAS, PREFIX, describe, LIMITS,
} from "../tools/intel/ci/schema.mjs";
import { contractText, CONTRACT_PATH } from "../tools/intel/ci/validate.mjs";
import { validRecords, jsonl, REPO } from "./fixtures/ci-intel/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = "test/fixtures/ci-intel";
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const recs = () => structuredClone(validRecords());
const codes = (r) => r.errors.map((e) => e.code);
const rejects = (name, mutate, code, field) => {
  const rs = recs(); const text = mutate(rs) ?? jsonl(rs);
  const r = validateArtifact(text);
  check(`rejects ${name}: ${code}${field ? ` (${field})` : ""}`, !r.ok && r.errors.some((e) => e.code === code && (!field || e.field === field)), r.errors.slice(0, 5));
  return r;
};
// Re-derive the id after a deliberate change, so only the change is tested.
const reid = (rs, i) => { const k = rs[i].schema.split("/")[1]; rs[i].id = deriveId(k, rs[i]); };

// ---- positive
const good = validateArtifact(jsonl(validRecords()));
check("the synthetic artifact is valid", good.ok && good.records === 14, good);
check("every kind is represented in the valid fixture", Object.values(good.by_kind).every((n) => n > 0), good.by_kind);
for (const f of ["valid-run.jsonl"]) {
  const text = fs.readFileSync(path.join(root, FIX, f), "utf8");
  check(`committed fixture ${f} is the builder output and valid`, text === jsonl(validRecords()) && validateArtifact(text).ok);
}
const local = validateArtifact(jsonl(validRecords({ run_id: "local-0a1b2c3d", event: "local", trust: "local" })));
check("a local run (run_id local-…, event local, trust local) is valid", local.ok, local.errors);
const main = validateArtifact(jsonl(validRecords({ event: "push", trust: "trusted-default-branch" })));
check("a default-branch push is valid", main.ok, main.errors);

// ---- stable ids
const a = validRecords(), b = validRecords();
check("ids are deterministic: two builds give identical ids", a.every((r, i) => r.id === b[i].id));
check("each id has its kind's prefix and 24 hex digits", a.every((r) => new RegExp(`^${PREFIX[r.schema.split("/")[1]]}_[0-9a-f]{24}$`).test(r.id)));
const other = validRecords({ run_id: "1002" });
check("record ids differ between runs", other[1].id !== a[1].id && other[4].id !== a[4].id);
check("test and assertion keys are the same across runs (cross-run identity)", other[4].key === a[4].key && other[5].key === a[5].key);
check("two occurrences of one assertion name get different keys", a[5].key !== a[6].key && a[5].name === a[6].name);
const tk1 = testKey({ repository: REPO, source_path: "test/alpha.mjs", suite: "alpha" });
check("a moved suite file gets a new test key (renames are explicit, never merged)", tk1 !== testKey({ repository: REPO, source_path: "test/alpha2.mjs", suite: "alpha" }));
check("assertion key depends on test key, name and occurrence", assertionKey({ test_key: tk1, name: "x", occurrence: 1 }) !== assertionKey({ test_key: tk1, name: "x ", occurrence: 1 }));

// ---- malformed input
rejects("malformed JSON", (rs) => jsonl(rs).replace(/\}\n$/, "\n"), "malformed_json");
rejects("a truncated line", (rs) => jsonl(rs).replace(/^(.{40}).*$/m, "$1"), "malformed_json");
rejects("a non-object line", () => "[1,2]\n", "not_an_object");
// Exactly one blank line, after the first record.
rejects("a blank line", (rs) => { const t = jsonl(rs), i = t.indexOf("\n") + 1; return t.slice(0, i) + "\n" + t.slice(i); }, "blank_line");
rejects("CRLF line ends", (rs) => jsonl(rs).replace(/\n/g, "\r\n"), "carriage_return");
rejects("a byte-order mark", (rs) => "\ufeff" + jsonl(rs), "bom");
rejects("a missing final newline", (rs) => jsonl(rs).slice(0, -1), "no_final_newline");
rejects("an over-long line", (rs) => { rs[5].name = "x".repeat(LIMITS.lineBytes); return jsonl(rs); }, "line_too_long");
rejects("duplicate JSON keys (last-wins smuggling)", (rs) => jsonl(rs).replace('"run_attempt":1', '"run_attempt":1,"run_attempt":2'), "duplicate_key");
rejects("deep nesting", (rs) => jsonl(rs).replace('"version":"1.0.0"', '"version":' + "[".repeat(10) + "]".repeat(10)), "too_deep");
rejects("an empty artifact", () => "", "empty");
check("NaN and Infinity are not JSON", (() => { try { parseStrict('{"a":NaN}'); return false; } catch { return true; } })());
check("a __proto__ key is an ordinary (unknown) field, not a prototype change", (() => {
  const rs = recs(); const line = JSON.stringify(rs[1]).replace(/^\{/, '{"__proto__":{"x":1},');
  const r = validateArtifact([JSON.stringify(rs[0]), line].join("\n") + "\n");
  return !r.ok && r.errors.some((e) => e.code === "unknown_field" && e.field === "__proto__") && ({}).x === undefined;
})());

// ---- schema and version
rejects("an unknown version", (rs) => { rs[1].schema = "ci-intel/run/2"; }, "version_unsupported", "schema");
rejects("a version 0", (rs) => { rs[1].schema = "ci-intel/run/0"; }, "version_unsupported", "schema");
rejects("an unknown kind", (rs) => { rs[1].schema = "ci-intel/deployment/1"; }, "kind_unknown", "schema");
rejects("another family", (rs) => { rs[1].schema = "other/run/1"; }, "schema_unrecognised", "schema");
rejects("a missing schema", (rs) => { delete rs[1].schema; }, "schema_unrecognised", "schema");
check("each kind accepts exactly version 1", Object.entries(SCHEMAS).every(([k, v]) => v.length === 1 && v[0] === 1 && schemaName(k) === `ci-intel/${k}/1`));

// ---- provenance
rejects("a record without provenance", (rs) => { delete rs[1].provenance; reid(rs, 1); }, "provenance_missing", "provenance");
rejects("a null provenance", (rs) => { rs[1].provenance = null; }, "invalid_format", "provenance");
rejects("provenance that is not in the file", (rs) => jsonl(rs.slice(1)), "provenance_unresolved", "provenance");
rejects("provenance that comes after the record", (rs) => jsonl([rs[1], rs[0], ...rs.slice(2)]), "provenance_unresolved");
rejects("a provenance id pointing at a run record", (rs) => { rs[2].provenance = "prv_" + rs[1].id.slice(4); reid(rs, 2); }, "provenance_unresolved");
rejects("a child under a different provenance than its parent", (rs) => {
  const { schema, id, ...f } = rs[0];
  const p2 = record("provenance", { ...f, run_attempt: 2 });
  rs[2].provenance = p2.id; reid(rs, 2);
  return jsonl([rs[0], p2, ...rs.slice(1)]);
}, "provenance_inconsistent");
rejects("provenance without a commit", (rs) => { delete rs[0].commit; }, "missing_field", "commit");
rejects("provenance with a short commit", (rs) => { rs[0].commit = "abc123"; reid(rs, 0); }, "invalid_format", "commit");
rejects("provenance with an unknown trust class", (rs) => { rs[0].source_trust = "trusted"; }, "invalid_enum", "source_trust");
rejects("provenance without a producer version", (rs) => { delete rs[0].producer.version; }, "missing_field", "producer.version");
rejects("provenance with an extra producer field", (rs) => { rs[0].producer.token = "x"; }, "unknown_field", "producer.token");
rejects("a provenance time with an offset instead of Z", (rs) => { rs[0].produced_at = "2026-12-19T00:00:10+01:00"; }, "invalid_format", "produced_at");
rejects("a run id that is neither numeric nor local-hex", (rs) => { rs[0].run_id = "../etc"; }, "invalid_format", "run_id");

// ---- ids and references
rejects("a forged id", (rs) => { rs[4].id = "tst_" + "0".repeat(24); }, "id_mismatch", "id");
rejects("an id of the wrong prefix", (rs) => { rs[4].id = "run_" + rs[4].id.slice(4); }, "invalid_format", "id");
rejects("a renamed suite that keeps its old key", (rs) => { rs[4].suite = "alpha2"; }, "key_mismatch", "key");
rejects("a test key taken from another repository", (rs) => { rs[4].key = testKey({ repository: "other/repo", source_path: "test/alpha.mjs", suite: "alpha" }); reid(rs, 4); }, "key_mismatch", "key");
rejects("a renamed assertion that keeps its old key", (rs) => { rs[5].name = "adds two"; }, "key_mismatch", "key");
rejects("an assertion whose source path differs from its test", (rs) => { rs[5].source_path = "test/beta.mjs"; }, "source_path_mismatch", "source_path");
rejects("a duplicate record", (rs) => jsonl([...rs, rs[5]]), "duplicate_id", "id");
rejects("a test whose job is missing", (rs) => jsonl(rs.filter((_, i) => i !== 3)), "reference_unresolved", "job");
rejects("an assertion pointing at a job id", (rs) => { rs[5].test = "tst_" + rs[3].id.slice(4); reid(rs, 5); }, "reference_unresolved", "test");
rejects("a failure naming an assertion of another test", (rs) => { rs[9].assertion = rs[5].id; reid(rs, 9); }, "reference_unresolved", "assertion");
rejects("a second assertion claiming the first one's occurrence", (rs) => { rs[6].key = rs[5].key; rs[6].occurrence = 1; reid(rs, 6); }, "duplicate_id", "id");
rejects("an artifact with no run record", (rs) => jsonl([rs[0]]), "run_missing");

// ---- fields, types and ranges
rejects("an unknown field", (rs) => { rs[4].retries = 1; }, "unknown_field", "retries");
rejects("a missing field", (rs) => { delete rs[4].duration_ms; }, "missing_field", "duration_ms");
rejects("a string count", (rs) => { rs[4].checks_passed = "2"; }, "invalid_type", "checks_passed");
rejects("a negative duration", (rs) => { rs[4].duration_ms = -1; }, "invalid_range", "duration_ms");
rejects("an exit code above 255", (rs) => { rs[4].exit_code = 256; }, "invalid_range", "exit_code");
rejects("an absolute source path", (rs) => { rs[4].source_path = "/home/runner/test/alpha.mjs"; reid(rs, 4); }, "invalid_format", "source_path");
rejects("a source path escaping the repository", (rs) => { rs[5].source_path = "test/../../secret"; }, "invalid_format", "source_path");
rejects("a Windows source path", (rs) => { rs[5].source_path = "test\\alpha.mjs"; }, "invalid_format", "source_path");
rejects("an over-long message", (rs) => { rs[9].message = "m".repeat(501); }, "invalid_length", "message");
rejects("an empty assertion name", (rs) => { rs[5].name = ""; }, "invalid_length", "name");
rejects("a 'passed' test with a failing check", (rs) => { rs[4].checks_passed = 1; }, "passed_inconsistent", "status");
rejects("a 'passed' test with zero checks", (rs) => { rs[4].checks_passed = 0; rs[4].checks_total = 0; }, "passed_inconsistent", "status");
rejects("more passed than total", (rs) => { rs[7].checks_passed = 3; }, "passed_exceeds_total", "checks_passed");
rejects("a finish before the start", (rs) => { rs[2].finished_at = "2026-12-18T00:00:00Z"; }, "time_order", "finished_at");
rejects("a source line without status found", (rs) => { rs[6].source_line = 7; }, "source_line_inconsistent", "source_line");
rejects("coverage with more covered than total", (rs) => { rs[10].lines.covered = 11; }, "covered_exceeds_total", "lines");
rejects("not-loaded coverage that carries counts", (rs) => { rs[11].lines = { covered: 0, total: 3 }; }, "not_loaded_with_counts", "status");
rejects("measured coverage without line counts", (rs) => { rs[10].lines = null; }, "measured_without_lines", "lines");
rejects("run-scope coverage with a path", (rs) => { rs[12].path = "worker/x.js"; reid(rs, 12); }, "scope_path_mismatch", "path");
rejects("file-scope coverage without a path", (rs) => { rs[10].path = null; reid(rs, 10); }, "scope_path_mismatch", "path");

// ---- review findings (independent review of the stack): consistency across records
rejects("a version with a leading zero (run/01)", (rs) => { rs[1].schema = "ci-intel/run/01"; }, "version_unsupported", "schema");
rejects("a version padded to 0001", (rs) => { rs[1].schema = "ci-intel/run/0001"; }, "version_unsupported", "schema");
rejects("a date that does not exist (30 February)", (rs) => { rs[2].started_at = "2026-02-30T00:00:00Z"; }, "invalid_format", "started_at");
rejects("hour 24", (rs) => { rs[0].produced_at = "2026-12-19T24:00:00Z"; }, "invalid_format", "produced_at");
check("a real leap day is accepted", (() => { const rs = recs(); rs[0].produced_at = "2028-02-29T12:00:00Z"; return validateArtifact(jsonl(rs)).ok; })());
rejects("a run whose repository differs from its provenance", (rs) => { rs[1].repository = "other/repo"; reid(rs, 1); }, "provenance_conflict", "repository");
rejects("a run whose commit differs from its provenance", (rs) => { rs[1].commit = "f".repeat(40); }, "provenance_conflict", "commit");
rejects("a run whose event differs from its provenance", (rs) => { rs[1].event = "push"; }, "provenance_conflict", "event");
rejects("an attempt number that differs from the provenance attempt", (rs) => { rs[2].attempt = 2; reid(rs, 2); }, "provenance_conflict", "attempt");
rejects("a job name that differs from the provenance job", (rs) => { rs[3].name = "build"; reid(rs, 3); }, "provenance_conflict", "name");
rejects("a job that succeeded with exit code 1", (rs) => { rs[3].conclusion = "success"; }, "conclusion_inconsistent", "exit_code");
rejects("a job that failed with exit code 0", (rs) => { rs[3].exit_code = 0; }, "conclusion_inconsistent", "exit_code");
rejects("an assertion failure without its assertion", (rs) => { rs[9].assertion = null; reid(rs, 9); }, "failure_kind_inconsistent", "assertion");
rejects("a crash failure that names an assertion", (rs) => { rs[9].kind = "crash"; reid(rs, 9); }, "failure_kind_inconsistent", "assertion");
rejects("a passed test holding a failed assertion", (rs) => { rs[5].outcome = "failed"; }, "test_outcome_inconsistent", "outcome");
rejects("a failure record under a passed test", (rs) => { rs[9].test = rs[4].id; rs[9].assertion = null; rs[9].kind = "crash"; reid(rs, 9); }, "test_outcome_inconsistent", "test");
rejects("occurrence 2 with no occurrence 1", (rs) => jsonl(rs.filter((_, i) => i !== 5)), "occurrence_gap", "occurrence");
rejects("a run coverage total that is not the sum of its files", (rs) => { rs[12].lines = { covered: 1, total: 99999 }; }, "coverage_not_reconciled", "lines");
rejects("a run coverage record marked not_loaded while files were measured", (rs) => { rs[12].status = "not_loaded"; rs[12].lines = rs[12].branches = rs[12].functions = null; }, "coverage_not_reconciled", "lines");
rejects("two run coverage records for one job", (rs) => { const { schema, id, ...f } = rs[12]; return jsonl([...rs, record("coverage", { ...f, scope: "run" })]); }, "duplicate_id", "id");

// ---- diagnostics never echo values
const secretish = "ghp_" + "A".repeat(36);
const leak = validateArtifact(jsonl(recs().map((r, i) => (i === 9 ? { ...r, message: secretish + "x".repeat(600) } : i === 4 ? { ...r, secret: secretish } : r))));
check("diagnostics name line, code and field only; no record value appears", !leak.ok && !JSON.stringify(leak).includes(secretish) && leak.errors.every((e) => Object.keys(e).every((k) => ["line", "code", "field"].includes(k))), leak.errors);
check("errors are capped at maxErrors", validateArtifact(jsonl(recs()).replace(/"schema":"ci-intel\/(\w+)\/1"/g, '"schema":"ci-intel/$1/9"'), { maxErrors: 3 }).errors.length === 3);
check("validateRecord rejects a non-object", validateRecord(null).errors[0].code === "not_an_object");

// ---- committed negative fixtures and the CLI
const cli = (...a) => spawnSync(process.execPath, ["tools/intel/ci/validate.mjs", ...a], { cwd: root, encoding: "utf8" });
const okRun = cli(`${FIX}/valid-run.jsonl`);
check("CLI: the valid fixture exits 0 with ok:true", okRun.status === 0 && JSON.parse(okRun.stdout).ok === true, okRun.stdout + okRun.stderr);
for (const [f, code] of [["invalid-malformed.jsonl", "malformed_json"], ["invalid-unknown-version.jsonl", "version_unsupported"], ["invalid-missing-provenance.jsonl", "provenance_missing"]]) {
  const r = cli(`${FIX}/${f}`);
  const out = r.stdout ? JSON.parse(r.stdout) : {};
  check(`CLI: ${f} exits 1 naming ${code}`, r.status === 1 && out.ok === false && out.errors.some((e) => e.code === code), r.stdout + r.stderr);
}
check("CLI: a missing file exits 1 as unreadable", (() => { const r = cli(`${FIX}/nope.jsonl`); return r.status === 1 && /unreadable/.test(r.stdout); })());
check("CLI: no arguments exits 2", cli().status === 2);

// ---- contract document
const committed = fs.readFileSync(path.join(root, CONTRACT_PATH), "utf8");
check(`${CONTRACT_PATH} matches the schema module (regenerate with --write-contract)`, committed === contractText());
const d = describe();
check("contract is marked provisional and depends on INT-001 (#1069)", d.status === "provisional" && d.depends_on.includes(1069));
check("contract lists all nine kinds", Object.keys(d.kinds).join() === "provenance,run,attempt,job,test,assertion,failure,coverage,execution");
rejects("execution: coverage enabled without a method", (rs) => { rs[13].coverage_method = null; }, "coverage_method_inconsistent", "coverage_method");
rejects("execution: coverage disabled with a scope", (rs) => { rs[13].coverage = "disabled"; rs[13].coverage_method = null; }, "coverage_method_inconsistent", "coverage_method");
rejects("execution: an unknown tool", (rs) => { rs[13].tools.yarn = "1.0.0"; }, "unknown_field", "tools.yarn");
rejects("execution: a Node version with spaces", (rs) => { rs[13].node_version = "v22 beta"; }, "invalid_format", "node_version");
rejects("execution: zero CPUs", (rs) => { rs[13].cpu_count = 0; }, "invalid_range", "cpu_count");
rejects("execution: a second record for the same job", (rs) => jsonl([...rs, rs[13]]), "duplicate_id", "id");
const doc = fs.readFileSync(path.join(root, "docs/intel/ci-artifacts.md"), "utf8");
check("operational document names every rejection code the validator can emit", [
  "malformed_json", "duplicate_key", "too_deep", "not_an_object", "blank_line", "carriage_return", "bom", "no_final_newline", "line_too_long", "empty",
  "schema_unrecognised", "kind_unknown", "version_unsupported", "provenance_missing", "provenance_unresolved", "provenance_inconsistent",
  "unknown_field", "missing_field", "invalid_type", "invalid_length", "invalid_format", "invalid_range", "invalid_enum", "id_mismatch", "duplicate_id",
  "reference_unresolved", "key_mismatch", "source_path_mismatch", "run_missing", "passed_inconsistent", "passed_exceeds_total", "time_order", "source_line_inconsistent",
  "covered_exceeds_total", "not_loaded_with_counts", "provenance_conflict", "conclusion_inconsistent", "failure_kind_inconsistent", "test_outcome_inconsistent", "occurrence_gap", "coverage_not_reconciled", "coverage_method_inconsistent", "measured_without_lines", "scope_path_mismatch", "too_many_records",
].filter((c) => !doc.includes("`" + c + "`")).length === 0);

suiteResult(passed, failed);
