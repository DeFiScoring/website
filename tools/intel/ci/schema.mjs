// CI intelligence artifact schemas, version 1 (INT-007, #1075).
//
// One artifact is a JSONL file: one record per line, UTF-8, "\n" line ends.
// Nine record kinds: provenance, run, attempt, job, test, assertion,
// failure, coverage and execution (INT-009). Every record carries
//
//   schema      "ci-intel/<kind>/<major>"; readers accept only the versions
//               listed in SCHEMAS, so an unknown kind or version is rejected
//   id          "<prefix>_<24 hex>", derived from the record's key fields
//               (deriveId); the validator recomputes it, so an id cannot be
//               chosen freely and the same fact always gets the same id
//   provenance  the id of a provenance record earlier in the same file
//               (the provenance record itself has none)
//
// and refers to its parent by id (attempt -> run -> provenance, job ->
// attempt, test -> job, assertion/failure -> test, coverage -> job). A
// reference must point at a record that appeared earlier, so a file can be
// checked while it streams.
//
// Assertion and test records also carry a `key`: a cross-run identity that
// does not depend on the run (repository, source path, suite, assertion name
// and occurrence). Record ids are per run; keys are stable across runs.
//
// Strict: unknown fields, duplicate JSON keys, wrong types, out-of-range
// numbers, non-UTC timestamps, absolute or escaping paths and over-long
// strings are rejected. Diagnostics name the line, the code and the field,
// never a value, so a rejected artifact cannot leak through its own errors.
//
// Status: provisional until INT-001 (#1069) is reviewed; see
// docs/intel/ci-artifacts.md.
import { createHash } from "node:crypto";

export const FAMILY = "ci-intel";
export const STATUS = "provisional";
export const LIMITS = Object.freeze({ lineBytes: 16 * 1024, records: 500_000, depth: 6, string: 500, name: 1000 });

const HEX40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const RFC3339Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const RUN_ID = /^(?:\d{1,20}|local-[0-9a-f]{8,32})$/;
const SUITE = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,199}$/;
const SEMVERISH = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

// Field types. Each returns null when the value is acceptable, else a code.
const D = (fn, d) => Object.assign(fn, { d });
// A time that exists: Date.parse would roll 2026-02-30 over to 2026-03-02.
const realTime = (v) => { const t = Date.parse(v); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 19) === v.slice(0, 19); };
const t = {
  str: (max = LIMITS.string, re = null) => D((v) => typeof v !== "string" ? "type" : v.length === 0 || v.length > max ? "length" : re && !re.test(v) ? "format" : null, { type: "string", max_length: max, ...(re ? { pattern: re.source } : {}) }),
  int: (min = 0, max = Number.MAX_SAFE_INTEGER) => D((v) => !Number.isInteger(v) ? "type" : v < min || v > max ? "range" : null, { type: "integer", min, ...(max !== Number.MAX_SAFE_INTEGER ? { max } : {}) }),
  num: (min = 0) => D((v) => typeof v !== "number" || !Number.isFinite(v) ? "type" : v < min ? "range" : null, { type: "number", min }),
  enum: (...vals) => D((v) => vals.includes(v) ? null : "enum", { type: "string", enum: vals }),
  time: () => D((v) => typeof v !== "string" || !RFC3339Z.test(v) || !realTime(v) ? "format" : null, { type: "string", format: "RFC 3339 UTC (Z)" }),
  path: () => D((v) => {
    if (typeof v !== "string" || v.length === 0 || v.length > 300) return "type";
    if (v.startsWith("/") || v.includes("\\") || /^[A-Za-z]:/.test(v) || v.split("/").some((s) => s === ".." || s === "." || s === "")) return "format";
    return /^[A-Za-z0-9_.\/@+-]+$/.test(v) ? null : "format";
  }, { type: "string", format: "repository-relative POSIX path, no '.', '..' or empty segments" }),
  ref: (kind) => Object.assign(D((v) => typeof v === "string" && new RegExp(`^${PREFIX[kind]}_[0-9a-f]{24}$`).test(v) ? null : "format", { type: "string", ref: kind }), { ref: kind }),
  obj: (fields) => Object.assign(D((v) => v && typeof v === "object" && !Array.isArray(v) ? null : "type", { type: "object" }), { fields }),
  nullable: (f) => Object.assign((v) => v === null ? null : f(v), { inner: f, nullable: true }),
};
const counts = () => t.nullable(t.obj({ covered: t.int(), total: t.int() }));

export const PREFIX = Object.freeze({
  provenance: "prv", run: "run", attempt: "att", job: "job", test: "tst", assertion: "asr", failure: "fal", coverage: "cov",
  execution: "exe",
});
export const KEY_PREFIX = Object.freeze({ test: "tk", assertion: "ak" });

// Key fields per kind: the inputs to deriveId, in order.
export const ID_FIELDS = Object.freeze({
  provenance: ["repository", "commit", "run_id", "run_attempt", "job", "producer.name"],
  run: ["repository", "run_id"],
  attempt: ["run", "attempt"],
  job: ["attempt", "name"],
  test: ["job", "key"],
  assertion: ["test", "key"],
  failure: ["test", "assertion", "kind", "ordinal"],
  coverage: ["job", "scope", "path"],
  execution: ["job"],
});

const FIELDS = {
  provenance: {
    repository: t.str(201, REPO),
    commit: t.str(40, HEX40),
    ref: t.nullable(t.str(255)),
    event: t.enum("push", "pull_request", "pull_request_target", "schedule", "workflow_dispatch", "workflow_run", "merge_group", "local"),
    source_trust: t.enum("trusted-default-branch", "untrusted-pull-request", "untrusted-other", "local"),
    run_id: t.str(40, RUN_ID),
    run_attempt: t.int(1, 1000),
    job: t.str(200),
    workflow: t.nullable(t.str(200)),
    producer: t.obj({ name: t.str(100, SUITE), version: t.str(64, SEMVERISH) }),
    produced_at: t.time(),
  },
  run: {
    repository: t.str(201, REPO), run_id: t.str(40, RUN_ID), workflow: t.nullable(t.str(200)),
    commit: t.str(40, HEX40), event: t.enum("push", "pull_request", "pull_request_target", "schedule", "workflow_dispatch", "workflow_run", "merge_group", "local"),
  },
  attempt: {
    run: t.ref("run"), attempt: t.int(1, 1000), started_at: t.time(), finished_at: t.nullable(t.time()),
    conclusion: t.enum("success", "failure", "cancelled", "incomplete"),
  },
  job: {
    attempt: t.ref("attempt"), name: t.str(200), started_at: t.time(), finished_at: t.nullable(t.time()),
    conclusion: t.enum("success", "failure", "cancelled", "incomplete"), exit_code: t.nullable(t.int(0, 255)),
  },
  test: {
    job: t.ref("job"), key: t.str(27, /^tk_[0-9a-f]{24}$/), suite: t.str(200, SUITE), source_path: t.path(),
    status: t.enum("passed", "failed", "incomplete"), checks_passed: t.nullable(t.int()), checks_total: t.nullable(t.int()),
    duration_ms: t.num(), exit_code: t.nullable(t.int(0, 255)), signal: t.nullable(t.str(20, /^SIG[A-Z0-9]+$/)),
    reason: t.nullable(t.str()),
  },
  assertion: {
    test: t.ref("test"), key: t.str(27, /^ak_[0-9a-f]{24}$/), name: t.str(LIMITS.name), occurrence: t.int(1),
    ordinal: t.int(1), outcome: t.enum("passed", "failed"), source_path: t.path(),
    source_line: t.nullable(t.int(1)), source_line_status: t.enum("found", "ambiguous", "not_found", "not_resolved"),
  },
  failure: {
    test: t.ref("test"), assertion: t.nullable(t.ref("assertion")), ordinal: t.int(1),
    kind: t.enum("assertion", "crash", "timeout", "incomplete", "exit_code", "signal"),
    message: t.str(), fingerprint: t.nullable(t.str(64, SHA256)),
  },
  coverage: {
    job: t.ref("job"), scope: t.enum("file", "run"), path: t.nullable(t.path()),
    status: t.enum("measured", "not_loaded"), lines: counts(), branches: counts(), functions: counts(),
  },
  // Runtime and tool versions of one job (INT-009, #1077).
  execution: {
    job: t.ref("job"), node_version: t.str(64, SEMVERISH), v8_version: t.str(64, SEMVERISH),
    platform: t.str(32, /^[a-z0-9]+$/), arch: t.str(32, /^[a-z0-9_]+$/), os_release: t.nullable(t.str(100)),
    runner_os: t.nullable(t.str(32)), runner_image: t.nullable(t.str(100)), cpu_count: t.int(1, 4096),
    tools: t.obj({
      npm: t.nullable(t.str(64, SEMVERISH)), wrangler: t.nullable(t.str(64, SEMVERISH)),
      esbuild: t.nullable(t.str(64, SEMVERISH)), playwright: t.nullable(t.str(64, SEMVERISH)),
    }),
    lockfile_sha256: t.nullable(t.str(64, SHA256)),
    coverage: t.enum("enabled", "disabled", "failed"),
    coverage_method: t.nullable(t.enum("v8-precise")),
    // Comma-separated repository-relative directory prefixes, each ending in
    // "/": no leading "/", and no segment that starts with "." (so no "."
    // or ".." segment and no hidden directory).
    coverage_scope: t.nullable(t.str(300, /^(?:[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\/)+(?:,(?:[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\/)+)*$/)),
  },
};

export const SCHEMAS = Object.freeze(Object.fromEntries(Object.keys(FIELDS).map((k) => [k, Object.freeze([1])])));
export const schemaName = (kind, major = 1) => `${FAMILY}/${kind}/${major}`;

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const get = (r, p) => p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), r);

/** The id a record of `kind` must carry, from its key fields. */
export function deriveId(kind, record) {
  return `${PREFIX[kind]}_${sha(canon([FAMILY, kind, ...ID_FIELDS[kind].map((f) => get(record, f) ?? null)])).slice(0, 24)}`;
}
/** Cross-run identity of a test (suite file) and of an assertion in it. */
export function testKey({ repository, source_path, suite }) {
  return `${KEY_PREFIX.test}_${sha(canon([FAMILY, "test-key", repository, source_path, suite])).slice(0, 24)}`;
}
export function assertionKey({ test_key, name, occurrence }) {
  return `${KEY_PREFIX.assertion}_${sha(canon([FAMILY, "assertion-key", test_key, name, occurrence])).slice(0, 24)}`;
}
/** Builds a record: fills schema and id. Throws on an unknown kind. */
export function record(kind, fields) {
  if (!FIELDS[kind]) throw new Error(`unknown kind ${kind}`);
  const r = { schema: schemaName(kind), ...fields };
  return { schema: r.schema, id: deriveId(kind, r), ...fields };
}

// A strict JSON parser for one line: rejects duplicate keys and deep nesting,
// which JSON.parse would silently accept (last key wins).
export function parseStrict(text, depthMax = LIMITS.depth) {
  let i = 0;
  const err = (code) => { const e = new Error(code); e.code = code; throw e; };
  const ws = () => { while (i < text.length && " \t".includes(text[i])) i++; };
  const value = (d) => {
    if (d > depthMax) err("too_deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const o = Object.create(null); ws();
      if (text[i] === "}") { i++; return o; }
      for (;;) {
        ws(); if (text[i] !== '"') err("malformed");
        const k = string();
        if (Object.prototype.hasOwnProperty.call(o, k)) err("duplicate_key");
        ws(); if (text[i++] !== ":") err("malformed");
        o[k] = value(d + 1); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return o; }
        err("malformed");
      }
    }
    if (c === "[") {
      i++; const a = []; ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value(d + 1)); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return a; }
        err("malformed");
      }
    }
    if (c === '"') return string();
    const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 40));
    if (!m) err("malformed");
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const string = () => {
    const m = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(i));
    if (!m) err("malformed");
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const v = value(0); ws();
  if (i !== text.length) err("malformed");
  return v;
}

function checkFields(fields, obj, path, errors) {
  for (const k of Object.keys(obj)) if (!Object.prototype.hasOwnProperty.call(fields, k)) errors.push({ code: "unknown_field", field: path + k });
  for (const [k, f] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) { errors.push({ code: "missing_field", field: path + k }); continue; }
    const v = obj[k];
    const bad = f(v);
    if (bad) { errors.push({ code: `invalid_${bad}`, field: path + k }); continue; }
    const inner = f.inner ?? f;
    if (inner.fields && v !== null) checkFields(inner.fields, v, `${path}${k}.`, errors);
  }
}

/** Validates one parsed record on its own (no references). */
export function validateRecord(r) {
  const errors = [];
  if (!r || typeof r !== "object" || Array.isArray(r)) return { kind: null, errors: [{ code: "not_an_object" }] };
  const m = typeof r.schema === "string" ? /^([a-z-]+)\/([a-z]+)\/(\d+)$/.exec(r.schema) : null;
  if (!m || m[1] !== FAMILY) return { kind: null, errors: [{ code: "schema_unrecognised", field: "schema" }] };
  const kind = m[2];
  if (!FIELDS[kind]) return { kind: null, errors: [{ code: "kind_unknown", field: "schema" }] };
  // The exact string must be listed: "ci-intel/run/01" is not version 1.
  if (!SCHEMAS[kind].some((v) => r.schema === schemaName(kind, v))) return { kind, errors: [{ code: "version_unsupported", field: "schema" }] };
  const fields = { schema: () => null, id: t.str(28, new RegExp(`^${PREFIX[kind]}_[0-9a-f]{24}$`)), ...(kind === "provenance" ? {} : { provenance: t.ref("provenance") }), ...FIELDS[kind] };
  if (kind !== "provenance" && !Object.prototype.hasOwnProperty.call(r, "provenance")) errors.push({ code: "provenance_missing", field: "provenance" });
  checkFields(fields, r, "", errors);
  // checkFields also reports provenance as missing_field; keep one code.
  const out = errors.filter((e, i) => !(e.code === "missing_field" && e.field === "provenance" && errors.some((x) => x.code === "provenance_missing")));
  if (!out.length && r.id !== deriveId(kind, r)) out.push({ code: "id_mismatch", field: "id" });
  // Cross-field rules.
  if (!out.length) {
    for (const c of ["lines", "branches", "functions"]) {
      if (kind === "coverage" && r[c] && r[c].covered > r[c].total) out.push({ code: "covered_exceeds_total", field: c });
    }
    if (kind === "coverage") {
      const measured = ["lines", "branches", "functions"].map((c) => r[c] !== null);
      if (r.status === "measured" && !measured[0]) out.push({ code: "measured_without_lines", field: "lines" });
      if (r.status === "not_loaded" && measured.some(Boolean)) out.push({ code: "not_loaded_with_counts", field: "status" });
      if ((r.scope === "file") !== (r.path !== null)) out.push({ code: "scope_path_mismatch", field: "path" });
    }
    if (kind === "execution" && (r.coverage === "enabled" ? r.coverage_method === null || r.coverage_scope === null : r.coverage_method !== null || r.coverage_scope !== null)) out.push({ code: "coverage_method_inconsistent", field: "coverage_method" });
    if (kind === "test" && r.checks_total !== null && r.checks_passed !== null && r.checks_passed > r.checks_total) out.push({ code: "passed_exceeds_total", field: "checks_passed" });
    if (kind === "test" && r.status === "passed" && (r.checks_total === null || r.checks_passed !== r.checks_total || r.checks_total === 0)) out.push({ code: "passed_inconsistent", field: "status" });
    if (kind === "assertion" && (r.source_line === null) !== (r.source_line_status !== "found")) out.push({ code: "source_line_inconsistent", field: "source_line" });
    if (kind === "job" && ((r.conclusion === "success" && r.exit_code !== 0) || (r.conclusion === "failure" && r.exit_code === 0))) out.push({ code: "conclusion_inconsistent", field: "exit_code" });
    if (kind === "failure" && (r.kind === "assertion") !== (r.assertion !== null)) out.push({ code: "failure_kind_inconsistent", field: "assertion" });
    for (const [a, b] of [["started_at", "finished_at"]]) if (r[a] && r[b] && Date.parse(r[b]) < Date.parse(r[a])) out.push({ code: "time_order", field: b });
  }
  return { kind, errors: out };
}

const PARENT = { run: null, attempt: "run", job: "attempt", test: "job", assertion: "test", failure: "test", coverage: "job", execution: "job" };

/**
 * Validates a whole JSONL artifact. Returns
 *   { ok, records, by_kind, errors: [{ line, code, field? }] }
 * with at most `maxErrors` errors. Never includes record values.
 */
export function validateArtifact(text, { maxErrors = 100, requireRun = true } = {}) {
  const errors = [];
  const add = (line, e) => { if (errors.length < maxErrors) errors.push({ line, ...e }); };
  const by_kind = Object.fromEntries(Object.keys(FIELDS).map((k) => [k, 0]));
  const seen = new Map(); // id -> { kind, provenance }
  if (typeof text !== "string") return { ok: false, records: 0, by_kind, errors: [{ line: 0, code: "not_text" }] };
  if (text.charCodeAt(0) === 0xfeff) add(1, { code: "bom" });
  if (text.length && !text.endsWith("\n")) add(0, { code: "no_final_newline" });
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length > LIMITS.records) return { ok: false, records: 0, by_kind, errors: [{ line: 0, code: "too_many_records" }] };
  let records = 0;
  const cov = new Map(); // job id -> sums of measured file coverage, and the run record
  lines.forEach((raw, idx) => {
    const line = idx + 1;
    if (Buffer.byteLength(raw) > LIMITS.lineBytes) return add(line, { code: "line_too_long" });
    if (raw.includes("\r")) return add(line, { code: "carriage_return" });
    if (raw.trim() === "") return add(line, { code: "blank_line" });
    let r;
    try { r = parseStrict(raw.replace(/^\ufeff/, "")); } catch (e) { return add(line, { code: e.code === "duplicate_key" || e.code === "too_deep" ? e.code : "malformed_json" }); }
    const { kind, errors: es } = validateRecord(r);
    if (es.length) { es.forEach((e) => add(line, e)); return; }
    if (seen.has(r.id)) return add(line, { code: "duplicate_id", field: "id" });
    if (kind !== "provenance") {
      const p = seen.get(r.provenance);
      if (!p || p.kind !== "provenance") return add(line, { code: "provenance_unresolved", field: "provenance" });
      const parentKind = PARENT[kind];
      if (parentKind) {
        const parent = seen.get(r[parentKind]);
        if (!parent || parent.kind !== parentKind) return add(line, { code: "reference_unresolved", field: parentKind });
        if (parent.provenance !== r.provenance) return add(line, { code: "provenance_inconsistent", field: "provenance" });
      }
      if (kind === "failure" && r.assertion !== null) {
        const a = seen.get(r.assertion);
        if (!a || a.kind !== "assertion" || a.test !== r.test) return add(line, { code: "reference_unresolved", field: "assertion" });
      }
      // Cross-run keys are derived too: a test key from the provenance's
      // repository, the source path and the suite; an assertion key from its
      // test's key, its name and its occurrence.
      if (kind === "test" && r.key !== testKey({ repository: p.rec.repository, source_path: r.source_path, suite: r.suite })) return add(line, { code: "key_mismatch", field: "key" });
      if (kind === "assertion") {
        const tst = seen.get(r.test);
        if (r.key !== assertionKey({ test_key: tst.key, name: r.name, occurrence: r.occurrence })) return add(line, { code: "key_mismatch", field: "key" });
        if (r.source_path !== tst.source_path) return add(line, { code: "source_path_mismatch", field: "source_path" });
        // Occurrences of one name in one test arrive as 1, 2, 3, ...
        const occ = tst.occ ?? (tst.occ = new Map());
        if (r.occurrence !== (occ.get(r.name) || 0) + 1) return add(line, { code: "occurrence_gap", field: "occurrence" });
        occ.set(r.name, r.occurrence);
        if (tst.status === "passed" && r.outcome !== "passed") return add(line, { code: "test_outcome_inconsistent", field: "outcome" });
      }
      if (kind === "failure" && seen.get(r.test).status === "passed") return add(line, { code: "test_outcome_inconsistent", field: "test" });
      // A record restates facts of its provenance; they must agree.
      const agree = { run: [["repository", "repository"], ["commit", "commit"], ["event", "event"], ["run_id", "run_id"], ["workflow", "workflow"]], attempt: [["attempt", "run_attempt"]], job: [["name", "job"]] }[kind] || [];
      for (const [f, pf] of agree) if (r[f] !== p.rec[pf]) return add(line, { code: "provenance_conflict", field: f });
      if (kind === "coverage") {
        const c = cov.get(r.job) ?? { files: { lines: [0, 0], branches: [0, 0], functions: [0, 0] }, measured: 0, run: null };
        cov.set(r.job, c);
        if (r.scope === "file" && r.status === "measured") { c.measured++; for (const k of ["lines", "branches", "functions"]) if (r[k]) { c.files[k][0] += r[k].covered; c.files[k][1] += r[k].total; } }
        if (r.scope === "run") { if (c.run) return add(line, { code: "duplicate_id", field: "id" }); c.run = { r, line }; }
      }
    }
    seen.set(r.id, { kind, provenance: kind === "provenance" ? r.id : r.provenance, test: r.test, key: r.key, source_path: r.source_path, status: r.status, ...(kind === "provenance" ? { rec: r } : {}) });
    by_kind[kind]++;
    records++;
  });
  // Coverage totals reconcile: a measured run record is the sum of the
  // measured file records of its job; a not_loaded run record has none.
  for (const c of cov.values()) {
    if (!c.run) continue;
    const { r, line } = c.run;
    const ok = r.status === "not_loaded" ? c.measured === 0
      : c.measured > 0 && ["lines", "branches", "functions"].every((k) => r[k] && r[k].covered === c.files[k][0] && r[k].total === c.files[k][1]);
    if (!ok) add(line, { code: "coverage_not_reconciled", field: "lines" });
  }
  if (!records && !errors.length) add(0, { code: "empty" });
  if (requireRun && records && !by_kind.run && !errors.length) add(0, { code: "run_missing" });
  return { ok: errors.length === 0, records, by_kind, errors };
}

/** The machine-readable contract (tools/intel/contracts/ci-records.v1.json). */
export function describe() {
  const desc = (f) => {
    const inner = f.inner ?? f;
    const d = { ...inner.d };
    if (inner.fields) d.fields = Object.fromEntries(Object.entries(inner.fields).map(([k, g]) => [k, desc(g)]));
    if (f.nullable) d.nullable = true;
    return d;
  };
  return {
    family: FAMILY, status: STATUS, issue: 1075, depends_on: [1069],
    limits: LIMITS, encoding: "UTF-8 JSONL, one record per line, \\n line ends, final newline, no BOM",
    kinds: Object.fromEntries(Object.keys(FIELDS).map((k) => [k, {
      schema: SCHEMAS[k].map((v) => schemaName(k, v)), id_prefix: PREFIX[k], id_fields: ID_FIELDS[k], parent: PARENT[k] ?? null,
      fields: Object.fromEntries(Object.entries(FIELDS[k]).map(([n, f]) => [n, desc(f)])),
    }])),
  };
}
