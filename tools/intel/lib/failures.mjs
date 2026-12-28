// INT-010 (#1078): failed runs, retries, cancellations and fingerprints.
//
// captureRun() turns what the GitHub Actions API says about one workflow run
// (the run, each attempt, each attempt's jobs, the run's artifact listing and,
// where available, failed jobs' log text) into the records of
// tools/intel/contracts/failure-records.v1.json:
//
//   ci.run-outcome  one per run: final outcome across attempts, retries,
//                   missing or expired artifacts
//   ci.attempt      one per attempt: normalised conclusion, retry_of
//   ci.job          one per job and attempt, skipped and cancelled included
//   ci.failure      one per failing suite or job: redacted message,
//                   fingerprint, root_cause null
//
// Rules:
//   - A conclusion is mapped through the contract table. A run that has not
//     completed is `incomplete`; a value the table does not know is
//     `unknown` and reported as a problem. Nothing is coerced to `passed`.
//   - Cancelled and skipped jobs are recorded but are not failures.
//   - Messages come only from what the log says: a run-summary FAILED block
//     (test/lib/run-summary.mjs) or a ##[error] annotation. Without a log the
//     failure is `conclusion-only` with message null. root_cause is always
//     null.
//   - Messages are redacted before they are stored or fingerprinted, and cut
//     to 500 characters.
//   - A failure that does not say why (no message, or only an exit code) has
//     fingerprint null: two of them are not known to be the same failure.
//   - The fingerprint hashes workflow, job, step, kind, suite and the
//     normalised message. Normalisation removes run-specific noise only
//     (times, durations, SHAs, UUIDs, temporary paths, local ports, run
//     URLs); other numbers and words stay, so different assertions in the
//     same suite keep different fingerprints.
//
// Pure functions: no network, no file writes, node built-ins only.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ciRunId, ciAttemptId } from "./ci-join.mjs";
import { classifyText } from "./redaction.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT = JSON.parse(fs.readFileSync(path.join(here, "../contracts/failure-records.v1.json"), "utf8"));
export const SCHEMA_VERSION = `${CONTRACT.schema}/${CONTRACT.version}`;
const FAILING = new Set(CONTRACT.conclusions.failing);
const MSG_MAX = CONTRACT.fingerprint.message_max_chars;

// ── conclusions ─────────────────────────────────────────────────────────────
/** GitHub status + conclusion → contract conclusion. */
export function normalizeConclusion(status, conclusion) {
  if (status != null && status !== "completed") return CONTRACT.conclusions.not_completed;
  if (conclusion == null) return status === "completed" ? CONTRACT.conclusions.unrecognised : CONTRACT.conclusions.not_completed;
  return CONTRACT.conclusions.map[conclusion] ?? CONTRACT.conclusions.unrecognised;
}

/** Final outcome of a run from its attempts' normalised conclusions, oldest first. */
export function runOutcome(attemptConclusions) {
  if (!attemptConclusions.length) return "unknown";
  const last = attemptConclusions[attemptConclusions.length - 1];
  if (last === "passed") return attemptConclusions.length > 1 ? "passed_after_retry" : "passed_first_attempt";
  if (last === "failed") return "failed";
  return last;
}

// ── redaction ───────────────────────────────────────────────────────────────
// Secrets and personal data that may appear in CI output. Each match is
// replaced with [REDACTED:<label>]. Order matters: specific before generic.
export const REDACTIONS = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["aws-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["gitlab-token", /\bgl(?:pat|dt|rt|cbt|ptt|ft|soat|oas|agent|imt)-[A-Za-z0-9_.-]{20,}/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ["stripe-key", /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["ai-key", /\bsk-[A-Za-z0-9_-]{16,}/g],
  ["url-credentials", /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi],
  ["bearer", /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi],
  ["assignment", /\b([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key)[A-Za-z0-9_]*)(\s*[:=]\s*)(?:"[^"]{4,}"|'[^']{4,}'|["']?[^\s"',;]{4,}["']?)/gi],
  // A key as a path segment, as RPC providers use it. Commit ids and digests stay.
  ["url-key", /(\bhttps?:\/\/[^\s?#]*?\/)(?![0-9a-f]{40}\b|[0-9a-f]{64}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])(?:[A-Za-z0-9_]{24,}|(?=[a-z0-9_-]*[A-Z])[A-Za-z0-9_-]{24,})(?![A-Za-z0-9_.-])/g],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
];

// INT-015's detectors run after the list above, so nothing they know is kept.
// Only the entropy guess is waived: it would take ordinary branch and file names.
const NOT_ENTROPY = [{ detector: "high_entropy", path: "text" }];

/** Returns { text, count, labels }. */
export function redact(text) {
  if (text == null) return { text: null, count: 0, labels: [] };
  let out = String(text);
  let count = 0;
  const labels = new Set();
  for (const [label, re] of REDACTIONS) {
    out = out.replace(re, (...m) => {
      count++;
      labels.add(label);
      if (label === "url-key") return `${m[1]}[REDACTED:${label}]`;
      if (label === "url-credentials") return `${m[1]}[REDACTED:${label}]@`;
      if (label === "bearer") return `${m[1]} [REDACTED:${label}]`;
      if (label === "assignment") return `${m[1]}${m[2]}[REDACTED:${label}]`;
      return `[REDACTED:${label}]`;
    });
  }
  const c = classifyText(out, { allow: NOT_ENTROPY });
  for (const f of c.findings) if (f.action === "redact") { count++; labels.add(f.detector); }
  out = c.value;
  return { text: out, count, labels: [...labels].sort() };
}

// ── fingerprints ────────────────────────────────────────────────────────────
// Only run-specific noise is normalised. Each rule is narrow on purpose.
export const NOISE = [
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<time>"],
  [/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>"],
  [/\b\d+(?:\.\d+)?\s?(?:ms|µs|ns|s|sec|secs|seconds|min|mins|minutes)\b/g, "<duration>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, "<sha>"],
  [/\/actions\/runs\/\d+(?:\/(?:job|attempts)\/\d+)*/g, "/actions/runs/<id>"],
  [/(?:\/tmp|\/var\/folders|\/home\/runner\/work\/_temp)\/[^\s'":)]+/g, "<tmp>"],
  [/\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b/g, "$1:<port>"],
];

export function normalizeMessage(message) {
  if (message == null) return "";
  let m = String(message);
  for (const [re, to] of NOISE) m = m.replace(re, to);
  return m.replace(/\s+/g, " ").trim();
}

export function fingerprint(basis) {
  const b = {
    workflow_path: basis.workflow_path ?? null,
    job_name: basis.job_name ?? null,
    step_name: basis.step_name ?? null,
    kind: basis.kind,
    suite: basis.suite ?? null,
    message: normalizeMessage(basis.message),
  };
  const h = crypto.createHash("sha256").update(JSON.stringify([CONTRACT.fingerprint.version, b.workflow_path, b.job_name, b.step_name, b.kind, b.suite, b.message])).digest("hex");
  return { fingerprint: `${CONTRACT.fingerprint.version}:${h}`, basis: b };
}

// ── log reading ─────────────────────────────────────────────────────────────
const TS_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;
const ANSI = /\x1b\[[0-9;]*m/g;
const GENERIC_ERROR = /^Process completed with exit code \d+\.?$/;
// A line of the run summary (test/lib/run-summary.mjs report()): the verdict,
// the suite, its counts, then how it ended where that is known.
const SUMMARY = /^\s*(?:FAILED|INCOMPLETE)\s+(\S+)\s+(\d+\/\d+|no count printed)((?:\s+net-guard refused \d+)?(?:\s+signal \w+)?(?:\s+timed out)?)\s*$/;
const NO_REASON = [GENERIC_ERROR, /^exit code -?\d+$/, /^\S+ (?:\d+\/\d+|no count printed)(?: net-guard refused \d+)?(?: signal \w+)?(?: timed out)?$/];
/** True when a message says why something failed, so that two equal ones are the same failure. */
const saysWhy = (message) => message != null && !NO_REASON.some((re) => re.test(message));

/** What a failed job's log says about why it failed. Never infers. */
export function failuresFromLog(log) {
  if (log == null) return [];
  const lines = String(log).split(/\r?\n/).map((l) => l.replace(TS_PREFIX, "").replace(ANSI, ""));
  const suites = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(SUMMARY);
    if (!m) continue;
    const next = lines[i + 1] && lines[i + 1].match(/^\s*(?:first failing check|reason):\s*(.*)$/);
    suites.push({ failure_kind: "test-suite", suite: m[1], message: next ? next[1] : `${m[1]} ${m[2]}${m[3].replace(/\s+/g, " ")}`, message_source: "suite-summary" });
  }
  if (suites.length) return suites;
  const errors = lines.map((l) => l.match(/^##\[error\](.*)$/)).filter(Boolean).map((m) => m[1].trim());
  const specific = errors.find((e) => !GENERIC_ERROR.test(e));
  const msg = specific ?? errors[0];
  return msg != null ? [{ failure_kind: "error-annotation", suite: null, message: msg, message_source: "error-annotation" }] : [];
}

// ── capture ─────────────────────────────────────────────────────────────────
function provenanceOf(p) {
  return { source: p.source, repo: p.repo, fetched_at: p.fetched_at, ...(p.api_base ? { api_base: p.api_base } : {}) };
}

/**
 * input = {
 *   run,                     GET /repos/{repo}/actions/runs/{id} (latest attempt)
 *   attempts,                [GET …/runs/{id}/attempts/{n}], any order
 *   jobsByAttempt,           { [n]: [job] } from …/attempts/{n}/jobs
 *   artifacts,               [artifact] from …/runs/{id}/artifacts, or null when unread
 *   expectedArtifacts,       [name] the workflow is expected to upload
 *   logsByJob,               { [job_id]: log text } for failed jobs, optional
 *   provenance,              { source: "github-actions-api", repo, fetched_at }
 * }
 * Returns { records, problems }. problems are strings; records are valid.
 */
export function captureRun(input) {
  const { run, attempts = [], jobsByAttempt = {}, artifacts = null, expectedArtifacts = [], logsByJob = {}, provenance } = input;
  const problems = [];
  const prov = provenanceOf(provenance ?? {});
  const repo = prov.repo;
  const base = { schema_version: SCHEMA_VERSION, repo, run_id: run.id };
  const records = [];
  const note = (what, raw) => problems.push(`${what}: unrecognised conclusion ${JSON.stringify(raw)} recorded as unknown`);

  // Attempts: use the attempt list, plus the run itself as the latest attempt
  // when the list does not include it.
  const byNumber = new Map();
  for (const a of attempts) byNumber.set(Number(a.run_attempt), a);
  const latest = Number(run.run_attempt ?? 1);
  if (!byNumber.has(latest)) byNumber.set(latest, run);
  for (let n = 1; n < latest; n++) if (!byNumber.has(n)) problems.push(`run ${run.id}: attempt ${n} not supplied; its conclusion is unknown`);
  const numbers = [...new Set([...byNumber.keys(), ...Array.from({ length: latest }, (_, i) => i + 1)])].sort((a, b) => a - b);

  const attemptConclusions = [];
  for (const n of numbers) {
    const a = byNumber.get(n);
    const conclusion = a ? normalizeConclusion(a.status, a.conclusion) : "unknown";
    if (a && conclusion === "unknown") note(`run ${run.id} attempt ${n}`, a.conclusion);
    attemptConclusions.push(conclusion);
    const jobs = jobsByAttempt[n] ?? [], read = Array.isArray(jobsByAttempt[n]);
    if (a && !read) problems.push(`run ${run.id}: jobs of attempt ${n} not supplied; its failures are unknown`);
    const byConclusion = {};
    for (const j of jobs) {
      const c = normalizeConclusion(j.status, j.conclusion);
      byConclusion[c] = (byConclusion[c] ?? 0) + 1;
    }
    records.push({
      kind: "ci.attempt", ...base, id: `ci.attempt:${repo}:${run.id}:${n}`, ci_attempt: ciAttemptId(repo, run.id, n), attempt: n, retry_of: n > 1 ? n - 1 : null,
      status: a?.status ?? null, conclusion, raw_conclusion: a?.conclusion ?? null,
      started_at: a?.run_started_at ?? null, ended_at: a && a.status === "completed" ? (a.updated_at ?? null) : null,
      jobs_total: read ? jobs.length : null, jobs_by_conclusion: byConclusion, provenance: prov,
    });

    for (const j of jobs) {
      const c = normalizeConclusion(j.status, j.conclusion);
      if (c === "unknown") note(`job ${j.id}`, j.conclusion);
      const failedStep = redact((j.steps ?? []).find((s) => s.conclusion === "failure" || s.conclusion === "timed_out")?.name).text;
      const job_name = redact(j.name).text;
      records.push({
        kind: "ci.job", ...base, id: `ci.job:${repo}:${run.id}:${n}:${j.id}`, ci_attempt: ciAttemptId(repo, run.id, n), attempt: n, job_id: j.id, job_name,
        conclusion: c, raw_conclusion: j.conclusion ?? null, failed_step: failedStep, provenance: prov,
      });
      if (!FAILING.has(c)) continue;
      const found = failuresFromLog(logsByJob[j.id]);
      const items = found.length ? found : [{ failure_kind: "conclusion-only", suite: null, message: null, message_source: "none" }];
      items.forEach((f, index) => {
        const r = redact(f.message);
        const message = r.text == null ? null : r.text.slice(0, MSG_MAX);
        const suite = redact(f.suite).text;
        const fp = fingerprint({ workflow_path: run.path ?? null, job_name, step_name: failedStep, kind: f.failure_kind, suite, message });
        records.push({
          kind: "ci.failure", ...base, id: `ci.failure:${repo}:${run.id}:${n}:${j.id}:${index}`, ci_attempt: ciAttemptId(repo, run.id, n), attempt: n, job_id: j.id, job_name,
          step_name: failedStep, conclusion: c, failure_kind: f.failure_kind, suite, message,
          message_source: f.message_source, redactions: r.count, fingerprint: saysWhy(message) ? fp.fingerprint : null,
          fingerprint_version: CONTRACT.fingerprint.version, fingerprint_basis: fp.basis, root_cause: null, provenance: prov,
        });
      });
    }
  }

  const missing = [];
  if (artifacts == null) {
    for (const name of expectedArtifacts) missing.push({ name, state: "unknown", reason: "artifact listing not read" });
  } else {
    for (const name of expectedArtifacts) {
      const found = artifacts.filter((a) => a.name === name);
      if (!found.length) missing.push({ name, state: "absent" });
      else if (found.every((a) => a.expired === true)) missing.push({ name, state: "expired" });
    }
  }

  records.unshift({
    kind: "ci.run-outcome", ...base, id: `ci.run-outcome:${repo}:${run.id}`, ci_run: ciRunId(repo, run.id),
    workflow_path: run.path ?? null, event: run.event ?? null, head_sha: run.head_sha,
    head_branch: redact(run.head_branch).text, head_repo: run.head_repository?.full_name ?? null,
    attempts: numbers.length, retried: numbers.length > 1, outcome: runOutcome(attemptConclusions),
    attempt_conclusions: attemptConclusions, missing_artifacts: missing, provenance: prov,
  });

  for (const rec of records) for (const p of validateRecord(rec)) problems.push(`${rec.id}: ${p}`);
  return { records, problems };
}

// ── validation ──────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const CONCLUSIONS = new Set([...Object.values(CONTRACT.conclusions.map), CONTRACT.conclusions.not_completed, CONTRACT.conclusions.unrecognised]);

function typeOk(type, v) {
  switch (type) {
    case "string": return typeof v === "string" && v.length > 0;
    case "string|null": return v === null || (typeof v === "string" && v.length > 0);
    case "integer": return Number.isInteger(v) && v >= 0;
    case "integer|null": return v === null || (Number.isInteger(v) && v >= 0);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v);
    case "null": return v === null;
    case "conclusion": return CONCLUSIONS.has(v);
    case "outcome": return CONTRACT.outcomes.includes(v);
    case "failure_kind": return CONTRACT.failure_kinds.includes(v);
    case "message_source": return CONTRACT.message_sources.includes(v);
    case "provenance": return v !== null && typeof v === "object";
    default: return false;
  }
}

/** Problems with one record; empty when it satisfies the contract. */
export function validateRecord(rec) {
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) return ["not an object"];
  const spec = CONTRACT.kinds[rec.kind];
  if (!spec) return [`unknown kind ${JSON.stringify(rec.kind)}`];
  const out = [];
  if (rec.schema_version !== SCHEMA_VERSION) out.push(`unknown schema_version ${JSON.stringify(rec.schema_version)}`);
  for (const [field, type] of Object.entries(spec.fields)) {
    if (!(field in rec)) { out.push(`missing ${field}`); continue; }
    if (!typeOk(type, rec[field])) out.push(`${field} is not ${type}: ${JSON.stringify(rec[field])?.slice(0, 80)}`);
  }
  for (const field of Object.keys(rec)) if (!(field in spec.fields)) out.push(`unknown field ${field}`);
  const p = rec.provenance;
  if (p && typeof p === "object") {
    for (const f of CONTRACT.provenance.required) if (p[f] == null || p[f] === "") out.push(`provenance.${f} missing`);
    if (p.source != null && p.source !== CONTRACT.provenance.source) out.push(`provenance.source is not ${CONTRACT.provenance.source}`);
    if (p.fetched_at != null && !ISO.test(p.fetched_at)) out.push("provenance.fetched_at is not an ISO-8601 UTC time");
    for (const f of Object.keys(p)) if (![...CONTRACT.provenance.required, "api_base"].includes(f)) out.push(`unknown field provenance.${f}`);
  }
  if (rec.kind === "ci.failure") {
    if (rec.root_cause !== null) out.push("root_cause must be null");
    if (typeof rec.fingerprint === "string" && !/^fp1:[0-9a-f]{64}$/.test(rec.fingerprint)) out.push("fingerprint is not fp1:<sha256>");
    if ((rec.fingerprint !== null) !== saysWhy(rec.message)) out.push("fingerprint must be null exactly when the message does not say why");
    if (typeof rec.message === "string" && rec.message.length > MSG_MAX) out.push(`message longer than ${MSG_MAX}`);
    if (rec.message_source === "none" && rec.message !== null) out.push("message_source none with a message");
  }
  if (rec.kind === "ci.run-outcome" && Array.isArray(rec.missing_artifacts)) {
    for (const m of rec.missing_artifacts) if (!m || !CONTRACT.artifact_states.includes(m.state) || m.state === "present") out.push(`missing_artifacts entry has state ${JSON.stringify(m?.state)}`);
  }
  return out;
}

/** JSONL text → { records, problems } with the line number in each problem. */
export function parseJsonl(text) {
  const records = [], problems = [];
  String(text).split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let rec;
    try { rec = JSON.parse(line); } catch { problems.push(`line ${i + 1}: not JSON`); return; }
    const p = validateRecord(rec);
    if (p.length) problems.push(...p.map((x) => `line ${i + 1}: ${x}`));
    else records.push(rec);
  });
  return { records, problems };
}

export const toJsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
