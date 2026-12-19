// INT-014 (#1082): strict JSONL validation and payload limits.
//
// Synthetic only. Fixtures: test/fixtures/intel/validate/ (expected.json gives
// each file's outcome); oversized and deeply nested batches are generated
// here. The record type "synthetic_case" is a test schema registered in this
// file, not an INT-007 (#1075) schema.
//
//   node test/intel-validate.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateBatch, createRegistry, resolveLimits, LIMITS, HARD_LIMITS, BATCH_HEADER_V1, CONTRACT_VERSION, ERROR_CODES } from "../tools/intel/lib/validate.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "test/fixtures/intel/validate");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}
const enc = new TextEncoder();
const bytes = (s) => enc.encode(s);

const SYNTHETIC_CASE_V1 = {
  type: "object",
  fields: {
    record_type: { type: "string", enum: ["synthetic_case"] },
    schema_version: { type: "integer", min: 1, max: 1 },
    record_id: { type: "string", format: "id" },
    name: { type: "string", maxBytes: 256 },
    outcome: { type: "string", enum: ["passed", "failed", "skipped"] },
    duration_ms: { type: "integer", min: 0 },
    tags: { type: "array", items: { type: "string", maxBytes: 32 }, maxItems: 16 },
    meta: { type: "object", optional: true, fields: { shard: { type: "integer", min: 0 } } },
    blob: { type: "string", optional: true },
    nest: { type: "array", optional: true, items: { type: "array", items: { type: "integer" } } },
  },
};
const registry = createRegistry().register("synthetic_case", 1, SYNTHETIC_CASE_V1).freeze();

// 1. Fixture manifest.
const expected = JSON.parse(fs.readFileSync(path.join(FIX, "expected.json"), "utf8")).cases;
const files = fs.readdirSync(FIX).filter((f) => f.endsWith(".jsonl")).sort();
check("every fixture file has an expected outcome, and every outcome a file", files.join() === Object.keys(expected).sort().join(), { files, listed: Object.keys(expected) });
for (const f of files) {
  const raw = fs.readFileSync(path.join(FIX, f));
  const r = validateBatch(new Uint8Array(raw), { registry });
  const e = expected[f];
  if (e.ok) {
    check(`${f}: accepted with ${e.records} record(s)`, r.ok && r.records.length === e.records && r.header.record_type === "batch", r.error || r);
  } else {
    const okCode = !r.ok && r.error.code === e.code && (e.line === undefined || r.error.line === e.line) && (e.path === undefined || r.error.path === e.path);
    check(`${f}: fails closed with ${e.code}${e.line ? ` at line ${e.line}` : ""}${e.path ? ` (${e.path})` : ""}`, okCode, r.error || "accepted");
    // A rejection never echoes payload content: compare against every string
    // in the file that is longer than the schema's own field names.
    const out = JSON.stringify(r);
    const fieldNames = registry.fieldNames();
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const leaked = [...raw.toString("latin1").matchAll(/"([^"\\]{6,})"/g)].map((m) => m[1])
      .filter((s) => !fieldNames.has(s) && new RegExp(`(^|[^A-Za-z0-9_])${esc(s)}($|[^A-Za-z0-9_])`).test(out));
    check(`${f}: the rejection carries no payload value`, leaked.length === 0, leaked);
  }
}
check("a secret-looking unknown key is not echoed in the error path", !JSON.stringify(validateBatch(new Uint8Array(fs.readFileSync(path.join(FIX, "unknown-field-secret-looking-key.jsonl"))), { registry })).includes("ghp_"));
check("__proto__ in a record does not reach Object.prototype", ({}).admitted === undefined && Object.prototype.admitted === undefined);

// 2. Generated limits.
const header = (count, extra = {}) => JSON.stringify({ record_type: "batch", schema_version: 1, batch_id: "b-gen", producer: "synthetic-collector", created_at: "2026-12-19T10:00:00Z", record_count: count, source_repository: "example-org/example-repo", source_commit: "0123456789abcdef0123456789abcdef01234567", ...extra });
const rec = (i, extra = {}) => JSON.stringify({ record_type: "synthetic_case", schema_version: 1, record_id: `r-${i}`, name: `case ${i}`, outcome: "passed", duration_ms: i, tags: [], ...extra });
const batch = (recs, h) => bytes([h || header(recs.length), ...recs].join("\n") + "\n");
const code = (r) => (r.ok ? "accepted" : r.error.code);

const small = resolveLimits({ maxBatchBytes: 4096, maxLineBytes: 1024, maxRecords: 5, maxDepth: 4, maxKeys: 12, maxArrayItems: 8, maxStringBytes: 64 });
check("limits: defaults are within the hard ceiling", Object.keys(LIMITS).every((k) => LIMITS[k] <= HARD_LIMITS[k]));
let threw = 0;
for (const bad of [{ maxBatchBytes: HARD_LIMITS.maxBatchBytes + 1 }, { maxDepth: 0 }, { maxRecords: 1.5 }, { maxWhatever: 1 }]) { try { resolveLimits(bad); } catch { threw++; } }
check("limits: above the hard ceiling, zero, fractional or unknown limits are refused", threw === 4);

check("limit: batch over maxBatchBytes → batch_too_large", code(validateBatch(batch(Array.from({ length: 5 }, (_, i) => rec(i, { name: "x".repeat(60) + i }))).subarray(0), { registry, limits: resolveLimits({ ...small, maxBatchBytes: 512 }) })) === "batch_too_large");
check("limit: default batch ceiling (1 MiB + 1 byte) → batch_too_large", code(validateBatch(new Uint8Array(LIMITS.maxBatchBytes + 1), { registry })) === "batch_too_large");
check("limit: one line over maxLineBytes → line_too_large", code(validateBatch(batch([rec(1, { blob: "y".repeat(1100) })]), { registry, limits: small })) === "line_too_large");
check("limit: more records than maxRecords → too_many_records (before parsing)", code(validateBatch(batch(Array.from({ length: 6 }, (_, i) => rec(i))), { registry, limits: small })) === "too_many_records");
check("limit: exactly maxRecords records is accepted", validateBatch(batch(Array.from({ length: 5 }, (_, i) => rec(i))), { registry, limits: small }).ok);
check("limit: a string over maxStringBytes → string_too_long", code(validateBatch(batch([rec(1, { blob: "z".repeat(65) })]), { registry, limits: small })) === "string_too_long");
check("limit: multi-byte characters count as bytes, not characters", code(validateBatch(batch([rec(1, { blob: "é".repeat(33) })]), { registry, limits: small })) === "string_too_long");
check("limit: escaped characters are counted after unescaping", code(validateBatch(batch([rec(1).replace('"tags":[]', `"tags":[],"blob":"${"\\u00e9".repeat(33)}"`)]), { registry, limits: small })) === "string_too_long");
const deep = (d) => "[".repeat(d) + "1" + "]".repeat(d);
check("limit: nesting deeper than maxDepth → too_deep", code(validateBatch(batch([rec(1).replace('"tags":[]', `"tags":[],"nest":${deep(5)}`)]), { registry, limits: small })) === "too_deep");
check("limit: 100,000 nested brackets fail as too_deep without exhausting the stack", code(validateBatch(batch([rec(1).replace('"tags":[]', `"tags":[],"nest":${deep(100000)}`)]), { registry, limits: resolveLimits({ maxLineBytes: 256 * 1024, maxDepth: 16 }) })) === "too_deep");
const manyKeys = "{" + Array.from({ length: 13 }, (_, i) => `"k${i}":1`).join(",") + "}";
check("limit: an object with more than maxKeys keys → too_many_keys", code(validateBatch(batch([rec(1).replace('"tags":[]', `"tags":[],"meta":${manyKeys}`)]), { registry, limits: small })) === "too_many_keys");
check("limit: an array longer than maxArrayItems → array_too_long", code(validateBatch(batch([rec(1, { tags: Array.from({ length: 9 }, () => "t") })]), { registry, limits: small })) === "array_too_long");
check("schema: an array longer than the schema's maxItems → array_too_long", code(validateBatch(batch([rec(1, { tags: Array.from({ length: 17 }, () => "t") })]), { registry })) === "array_too_long");

// 3. Encoding and framing edges.
check("input: a JavaScript string (not bytes) is refused", code(validateBatch(header(0), { registry })) === "not_bytes");
check("input: an ArrayBuffer is accepted", validateBatch(batch([rec(1)]).buffer, { registry }).ok);
check("encoding: a NUL byte is refused", code(validateBatch(bytes(header(0) + "\u0000\n"), { registry })) === "nul_not_allowed");
check("encoding: a lone surrogate escape is refused", code(validateBatch(batch([rec(1).replace('"tags":[]', '"tags":[],"blob":"\\ud800"')]), { registry })) === "invalid_unicode");
check("encoding: a valid surrogate pair escape is accepted", validateBatch(batch([rec(1).replace('"tags":[]', '"tags":[],"blob":"\\ud83d\\ude00"')]), { registry }).ok);
check("syntax: trailing garbage after the object → json_syntax", code(validateBatch(bytes(header(1) + "\n" + rec(1) + " x\n"), { registry })) === "json_syntax");
check("syntax: a single-quoted string → json_syntax", code(validateBatch(bytes(header(1) + "\n" + rec(1).replace('"case 1"', "'case 1'") + "\n"), { registry })) === "json_syntax");
check("syntax: NaN → json_syntax", code(validateBatch(bytes(header(1) + "\n" + rec(1).replace('"duration_ms":1', '"duration_ms":NaN') + "\n"), { registry })) === "json_syntax");
check("syntax: a raw control character inside a string → json_syntax", code(validateBatch(bytes(header(1) + "\n" + rec(1).replace("case 1", "case\u00011") + "\n"), { registry })) === "json_syntax");
check("schema: a fractional duration → wrong_type", code(validateBatch(batch([rec(1, { duration_ms: 1.5 })]), { registry })) === "wrong_type");
check("schema: a negative duration → out_of_range", code(validateBatch(batch([rec(1, { duration_ms: -1 })]), { registry })) === "out_of_range");
check("header: an extra header field is refused", code(validateBatch(batch([rec(1)], header(1, { admitted: true })), { registry })) === "unknown_field");
check("header: a malformed repository is refused", code(validateBatch(batch([rec(1)], header(1, { source_repository: "../../etc" })), { registry })) === "pattern_mismatch");
check("header: optional run id and attempt are accepted", validateBatch(batch([rec(1)], header(1, { source_run_id: 42, source_run_attempt: 2 })), { registry }).ok);
check("results carry the contract version", validateBatch(batch([rec(1)]), { registry }).contract === CONTRACT_VERSION && CONTRACT_VERSION === "intel-ingest-validation/1");

// 4. Registry contract.
const regErr = (fn) => { try { fn(); return false; } catch { return true; } };
check("registry: a schema without the envelope fields is refused", regErr(() => createRegistry().register("x", 1, { type: "object", fields: { name: { type: "string" } } })));
check("registry: an envelope whose version does not match the registration is refused", regErr(() => createRegistry().register("synthetic_case", 2, SYNTHETIC_CASE_V1)));
check("registry: registering the same type and version twice is refused", regErr(() => createRegistry().register("synthetic_case", 1, SYNTHETIC_CASE_V1).register("synthetic_case", 1, SYNTHETIC_CASE_V1)));
check("registry: a frozen registry refuses new schemas", regErr(() => registry.register("other", 1, SYNTHETIC_CASE_V1)));
check("registry: 'batch' cannot be registered as a record type", regErr(() => createRegistry().register("batch", 1, SYNTHETIC_CASE_V1)));
check("registry: an empty registry accepts only a header-only batch", !validateBatch(batch([rec(1)]), { registry: createRegistry() }).ok && validateBatch(bytes(header(0) + "\n"), { registry: createRegistry() }).ok);
check("registry: missing registry is a programming error, not a pass", regErr(() => validateBatch(batch([rec(1)]), {})));
check("header schema is frozen", Object.isFrozen(BATCH_HEADER_V1));

// 5. Mutation fuzz: no input makes the validator throw, and every rejection
// uses a known code.
const KNOWN = new Set(ERROR_CODES);
let seed = 20261219;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const base = fs.readFileSync(path.join(FIX, "valid-two-records.jsonl"));
let crashes = 0, unknownCodes = new Set(), accepted = 0;
for (let k = 0; k < 3000; k++) {
  const b = new Uint8Array(base);
  const ops = 1 + rnd(4);
  let buf = b;
  for (let o = 0; o < ops; o++) {
    const p = rnd(buf.length);
    const kind = rnd(3);
    if (kind === 0) buf[p] = rnd(256);
    else if (kind === 1) buf = buf.subarray(0, p);
    else { const c = new Uint8Array(buf.length + 1); c.set(buf.subarray(0, p)); c[p] = [0x22, 0x7b, 0x7d, 0x5b, 0x5d, 0x2c, 0x3a, 0x5c, 0x0a][rnd(9)]; c.set(buf.subarray(p), p + 1); buf = c; }
  }
  try {
    const r = validateBatch(buf, { registry });
    if (r.ok) accepted++; else if (!KNOWN.has(r.error.code)) unknownCodes.add(r.error.code);
  } catch (e) { crashes++; }
}
check("fuzz: 3,000 mutated batches never throw", crashes === 0, crashes);
check("fuzz: every rejection uses a documented code", unknownCodes.size === 0, [...unknownCodes]);
check("fuzz: some mutations still pass (the fuzz is not trivially all-reject)", accepted > 0, accepted);

// 5a. Provenance header fields (INT-016 patterns).
{
  const base = fs.readFileSync(path.join(FIX, "valid-header-only.jsonl"), "utf8").trim();
  const withH = (o) => bytes(JSON.stringify({ ...JSON.parse(base), ...o }) + "\n");
  const ok = validateBatch(withH({ source_run_id: 7, source_run_attempt: 2, source_workflow: "CI (node)", source_artifact: "test-results_v1.jsonl" }), { registry });
  check("provenance: workflow, artifact, run id and attempt accepted", ok.ok && ok.header.source_workflow === "CI (node)", ok);
  for (const [name, o, code, p] of [
    ["workflow with trailing space", { source_workflow: "CI " }, "pattern_mismatch", "source_workflow"],
    ["workflow with a control character", { source_workflow: "CI\u0007" }, "pattern_mismatch", "source_workflow"],
    ["artifact with a slash", { source_artifact: "a/b" }, "pattern_mismatch", "source_artifact"],
    ["run attempt over 1000", { source_run_attempt: 1001 }, "out_of_range", "source_run_attempt"],
  ]) {
    const r = validateBatch(withH(o), { registry });
    check(`provenance: ${name} → ${code}`, !r.ok && r.error.code === code && r.error.path === p, r);
  }
}

// 5b. Contract drift: the versioned contract and the module agree.
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/payload-validation.v1.json"), "utf8"));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("contract: version matches the module", c.contract_version === CONTRACT_VERSION && c.schema === "intel.payload-validation.v1", c.contract_version);
  check("contract: default limits match", same(c.limits, LIMITS), { contract: c.limits, module: LIMITS });
  check("contract: hard limits match", same(c.hard_limits, HARD_LIMITS), { contract: c.hard_limits, module: HARD_LIMITS });
  check("contract: error codes match, no duplicates", same(c.error_codes, ERROR_CODES) && new Set(ERROR_CODES).size === ERROR_CODES.length, c.error_codes);
  const hdr = Object.fromEntries(Object.entries(BATCH_HEADER_V1.fields).map(([k, v]) => [k, v.optional ? "optional" : "required"]));
  check("contract: batch header fields and optionality match", same(c.header.fields, hdr), { contract: c.header.fields, module: hdr });
  check("contract: hard batch ceiling equals INT-006's collector object cap (25 MiB)", HARD_LIMITS.maxBatchBytes === 26214400);
}

// 6. Isolation: the module imports nothing.
const src = fs.readFileSync(path.join(root, "tools/intel/lib/validate.js"), "utf8");
check("isolation: validate.js has no import (no production code, no bindings)", !/^\s*import\s/m.test(src) && !/require\(/.test(src));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
