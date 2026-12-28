/* Reproducible validation report, qualification gate and promotion
 * recommendation (INT-048, DeFiScoring/website#1116).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * What this is NOT: it does not run experiments, serve, register or promote
 * a model, or touch the production registry. promote() returns a
 * recommendation record; the only path to a served model stays change control
 * (#185: worker/lib/model-change.js reviewChange → shadow → canary → promote)
 * plus the independent validation record of worker/lib/model-validation.js.
 *
 * Trust model of the gate:
 *   - The report carries its raw inputs (methodology, evidence, leakage and
 *     drift scans, admission, claims). The gate snapshots the report once,
 *     REBUILDS it from those inputs and requires the rebuilt report_hash to
 *     equal the stored one; it then evaluates only the rebuilt snapshot. A
 *     stored derived field (problems, lint, summaries) is never trusted, and a
 *     Proxy or getter cannot show the gate different data on a second read.
 *   - The leakage and drift scans are bound to the methodology's declared
 *     validation_inputs (datasets by name, role, content hash and window;
 *     answer-key and corpus hashes; embargo; drift indicators; min_samples),
 *     and a drift status is recomputed from its value and limit.
 *   - Executed evidence names the methodology it measured (subject = the
 *     methodology id). Evidence for another version does not count.
 *   - Nothing may be dated after generated_at, evidence may not be executed
 *     before the methodology existed, and a signature may not predate the
 *     report. Times are self-declared; this catches contradictions only.
 *   - The policy, trusted keys and revocations are caller-supplied. They are
 *     snapshotted once. The gate result carries policy_hash (SHA-256 of the
 *     policy without policy_id); a policy_id listed in PINNED_POLICY_HASHES
 *     with other content is policy_id_mismatch. A consumer of a gate result
 *     must check policy_hash against a policy it trusts.
 *
 * Vocabularies MIRROR the production modules by name (this tree may not
 * import them; tools/intel/isolation.mjs). test/intel-model-validation.mjs
 * fails when a mirror drifts:
 *   LIFECYCLE, ALLOWED_EDGES                ← worker/lib/model-registry.js
 *   INDEPENDENCE_LEVELS, REVIEW_OUTCOMES,
 *   REGISTRY_EVIDENCE_KINDS,
 *   VALIDATION_REFUSED_PHRASES              ← worker/lib/model-validation.js
 *   REFUSED_WORDS                           ← worker/lib/model-monitoring.js
 *   BANNED_PATTERNS                         ← scripts/validation/walk-forward.mjs BANNED_PHRASES
 *
 * Finance evidence is an already-measured record. EVIDENCE_SOURCES names the
 * module that measures each kind, and evidenceFromRun turns that module's
 * output into a record. Nothing is measured here.
 *   release_signature: Ed25519 via node:crypto, with an injected trust root.
 *   tools/intel/lib/signed-envelope.mjs (#1086) has no payload type for a
 *   validation report, so this record is not one of its envelopes.
 *
 * Pure functions; node:crypto only.
 */
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import {
  canonicalJson, digest, plainSnapshot, trySnapshot, verifyMethodology, versionLabel, isIsoTime, unknownFields,
  HASH, ROLE, SLUG, SOURCE_ROLES, NONE, MODEL_VALIDATION_CONTRACT_VERSION,
} from "./methodology.js";
import { verifyLeakage, foldText, stripAccents, LEAKAGE_SCHEMA, DEFAULT_MIN_ANSWER_CHARS } from "./leakage.js";
import { verifyDrift, driftRecordProblems, DRIFT_SCHEMA, DEFAULT_EPSILON } from "./drift.js";

export const REPORT_SCHEMA = "intel.validation-report/3";
export const GATE_SCHEMA = "intel.qualification-gate/2";
export const RECOMMENDATION_SCHEMA = "intel.promotion-recommendation/2";
export const SIGNING_CONTEXT = "intel.validation-report-release/1";
const MAX_REPORT_NODES = 5000000;

/* ---------- mirrored vocabularies ---------- */
export const LIFECYCLE = Object.freeze(["draft", "shadow", "canary", "active", "retired", "rolled_back"]);
export const ALLOWED_EDGES = Object.freeze([
  "draft>shadow", "draft>retired",
  "shadow>canary", "shadow>draft", "shadow>retired",
  "canary>active", "canary>rolled_back", "canary>retired",
  "active>retired", "active>rolled_back",
]);
export const INDEPENDENCE_LEVELS = Object.freeze(["second_role", "separate_person", "external_reviewer", "review_group"]);
export const REVIEW_OUTCOMES = Object.freeze(["passed", "passed_with_findings", "failed"]);
export const REGISTRY_EVIDENCE_KINDS = Object.freeze(["fixture_set", "independent_oracle", "reconstruction", "replay", "review_notes"]);
export const VALIDATION_REFUSED_PHRASES = Object.freeze([
  "approved for lending", "approved for underwriting", "suitable for underwriting", "suitable for lending",
  "credit decision", "investment advice", "regulatory approval", "validated by regulator",
]);
export const REFUSED_WORDS = Object.freeze([
  "certified", "certification", "certify", "compliant", "compliance", "accredited", "accreditation",
  "regulator-approved", "approved by regulator", "approved by a regulator", "audited and approved", "guaranteed", "guarantee",
]);
export const BANNED_PATTERNS = Object.freeze([
  /\bwill (predict|prevent|avoid|protect)\b/i, /\bpredicts?\b/i, /\bforecasts? (that|the)\b/i, /\bguarantee/i,
  /\baccura(te|cy) of \d/i, /\bproven to\b/i, /\bensures?\b/i, /\brisk-free\b/i,
]);
/* Intel-specific: no qualification, readiness or predictive wording in any report text. */
export const INTEL_REFUSED_WORDS = Object.freeze([
  "qualified", "qualifies", "qualify", "predictive", "predictively", "guaranteed", "certifiable",
  "production", "production-ready", "validated", "approved", "ready",
]);
export const INTEL_REFUSED_PHRASES = Object.freeze(["qualification passed", "regulatory requirement"]);
/* A small, non-exhaustive non-English set. Other languages are a documented limitation. */
export const NON_ENGLISH_REFUSED_WORDS = Object.freeze([
  "qualifiziert", "zertifiziert", "validiert", "garantiert", "qualifié", "certifié", "validé", "garanti",
  "cualificado", "certificado", "garantizado", "qualificato", "certificato", "garantito",
]);
/* Negation cues; a refused term preceded by one of these in the same clause is
 * allowed in methodology limitations ONLY ("not qualified", "does not predict"). */
export const NEGATION_CUES = Object.freeze(["not", "no", "nothing", "never", "nor", "without", "neither", "cannot", "none", "n't"]);

/* ---------- intel vocabularies ---------- */
export const FINANCE_EVIDENCE_KINDS = Object.freeze(["invariant_suite", "stress_benchmark", "reference_comparison"]);
export const EVIDENCE_KINDS = Object.freeze([...FINANCE_EVIDENCE_KINDS, ...REGISTRY_EVIDENCE_KINDS]);
export const EVIDENCE_STATUS = Object.freeze(["executed", "proposed"]);
/** The module and function whose output each finance evidence kind records. */
export const EVIDENCE_SOURCES = Object.freeze({
  invariant_suite: "tools/intel/finance/invariants.js runInvariants",
  stress_benchmark: "tools/intel/finance/stress-scenarios.js checkScenario",
  reference_comparison: "tools/intel/finance/finmath-vectors.mjs compareFinmath",
});
export const ADMISSION_DECISIONS = Object.freeze(["admitted", "pending", "refused"]);
export const SIGNATURE_ALGORITHMS = Object.freeze(["ed25519"]);

export const RECORD_FIELDS = Object.freeze({
  evidence: Object.freeze(["kind", "ref", "status", "statement", "subject", "artifact_hash", "measured", "executed_at", "executor_role", "review"]),
  measured: Object.freeze(["total", "passed", "failed", "skipped", "metrics"]),
  review: Object.freeze(["reviewer_role", "independence", "outcome", "at", "ref", "notes"]),
  admission: Object.freeze(["decision", "reviewer_role", "independence", "at", "ref", "covers", "notes"]),
  claim: Object.freeze(["text", "evidence_refs"]),
  signature: Object.freeze(["algorithm", "key_id", "signer_role", "signed_at", "signature"]),
  trusted_key: Object.freeze(["public_key", "role"]),
  revocations: Object.freeze(["key_ids", "key_fingerprints", "signatures", "report_hashes"]),
  policy: Object.freeze(["policy_id", "status", "issue", "required_kinds", "required_independence", "require_drift", "require_record_scan", "allow_no_answer_keys", "allow_no_corpora"]),
  report_params: Object.freeze(["methodology", "evidence", "leakage", "drift", "admission", "claims", "now", "synthetic"]),
});

/* A gate policy is an input. This one is the provisional default for #1116
 * fixtures; the decision of who validates stays with #527. */
export const PROVISIONAL_GATE_POLICY = Object.freeze({
  policy_id: "intel-finance-provisional-2",
  status: "provisional",
  issue: "#1116",
  required_kinds: Object.freeze([...FINANCE_EVIDENCE_KINDS]),
  required_independence: "separate_person",
  require_drift: true,
  require_record_scan: true,
  allow_no_answer_keys: false,
  allow_no_corpora: false,
});
/* policy_id → policy_hash. A policy reusing one of these ids with other content is refused. */
export const PINNED_POLICY_HASHES = Object.freeze({
  "intel-finance-provisional-2": "sha256:e45dffd99a6e9fcbf96eb39ea44015a9b8099440634be49d5225241f5e010b68",
});

export const BLOCKERS = Object.freeze([
  "gate_policy_unset", "gate_policy_invalid", "policy_id_mismatch", "report_invalid", "report_hash_mismatch",
  "methodology_invalid", "limitations_missing", "rights_not_cleared", "calibration_not_executed",
  "leakage_not_assessed", "leakage_record_tampered", "leakage_scan_unbound", "leakage_detected",
  "drift_not_assessed", "drift_record_tampered", "drift_invalid", "drift_scan_unbound", "drift_breached", "drift_limit_not_set", "drift_insufficient_history",
  "evidence_invalid", "evidence_missing", "evidence_not_executed", "evidence_failed", "evidence_incomplete", "evidence_unreviewed",
  "independence_insufficient", "reviewer_not_independent",
  "claim_invalid", "claim_refused", "claim_without_measured_evidence",
  "admission_missing", "admission_invalid", "admission_not_admitted", "admission_reviewer_is_author", "admission_independence_insufficient", "admission_incomplete",
  "signature_missing", "signature_invalid", "signature_predates_report", "signature_key_untrusted", "signer_role_mismatch", "signature_key_revoked", "signature_revoked", "report_revoked",
  "revocations_invalid", "signer_is_author", "signer_not_independent",
]);

export const REPORT_LIMITATIONS = Object.freeze([
  "This report records evidence supplied to it; it re-runs no experiment and measures nothing itself.",
  "The gate cannot tell whether a recorded run took place. The independent reviewer of the evidence checks the run behind artifact_hash.",
  "A passing gate is a recommendation to open change control (#185). It serves, registers and promotes nothing.",
  "The release signature trust root is injected. No release trust root exists for validation reports.",
]);

const rank = (l) => INDEPENDENCE_LEVELS.indexOf(l);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (o) => !!o && typeof o === "object" && !Array.isArray(o);

/* ---------- lint ---------- */

/* i, l, 1, | and ! read alike; 0 reads like o. Applied to both sides before word matching. */
const skeleton = (s) => s.replace(/[il1|!]/g, "l").replace(/0/g, "o");
/* Runs of 4+ single letters separated by 1-3 non-alphanumeric characters ("Q U A L I F I E D") are joined. */
function collapseSpaced(s) {
  const parts = s.split(/([^\p{L}\p{N}]+)/u);
  const out = [];
  let run = [];
  const flush = () => { if (run.length >= 4) out.push(run.join("")); else if (run.length) out.push(run.join(" ")); run = []; };
  for (let i = 0; i < parts.length; i += 2) {
    const w = parts[i], sep = parts[i + 1] ?? "";
    if ([...w].length === 1 && /\p{L}/u.test(w)) { run.push(w); if (sep.length > 3 || sep.includes("\n") || i + 2 >= parts.length) flush(); }
    else { flush(); if (w) out.push(w); }
  }
  flush();
  return out.join(" ");
}
const NEG_RE = /(^|[^\p{L}])(not|no|nothing|never|nor|without|neither|cannot|none)([^\p{L}]|$)|n['’]t([^\p{L}]|$)/u;
function negated(text, index) {
  const before = text.slice(0, index);
  const clause = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("."), before.lastIndexOf(":"), before.lastIndexOf("!"), before.lastIndexOf("?"), before.lastIndexOf(","), -1) + 1);
  return NEG_RE.test(clause);
}

const WORD_RES = [...REFUSED_WORDS, ...INTEL_REFUSED_WORDS, ...NON_ENGLISH_REFUSED_WORDS]
  .map((w) => [w, new RegExp(`(^|[^\\p{L}\\p{N}])${skeleton(w).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?=[^\\p{L}\\p{N}]|$)`, "u")]);

/**
 * Refused wording in one text. The text is folded first: format characters
 * (\p{Cf}) removed, NFKC, lower case, Cyrillic/Greek confusables folded
 * (leakage.js CONFUSABLES), and i/l/1 and 0/o read alike; spaced-out letters
 * are joined, and accented letters are also read without the accent.
 * negation_allowed (limitations only): a hit preceded by a
 * negation cue in the same clause is not reported.
 * Returns [{ text, rule }].
 */
export function lintText(t, { negation_allowed = false } = {}) {
  if (typeof t !== "string") return [];
  const folded = foldText(t);
  const plain = stripAccents(folded);
  const variants = [...new Set([folded, collapseSpaced(folded), plain, collapseSpaced(plain)])];
  const hits = [];
  const add = (rule, v, index) => { if (!(negation_allowed && negated(v, index))) hits.push({ text: t, rule }); };
  for (const v of variants) {
    const sk = skeleton(v);
    for (const [w, re] of WORD_RES) {
      const m = re.exec(sk);
      if (m) add(`refused_word:${w}`, v, m.index + m[1].length);
    }
    for (const p of [...VALIDATION_REFUSED_PHRASES, ...INTEL_REFUSED_PHRASES]) {
      const i = v.indexOf(p);
      if (i >= 0) add(`refused_phrase:${p}`, v, i);
    }
    for (const re of BANNED_PATTERNS) {
      const m = re.exec(v);
      if (m) add(`banned_pattern:${re.source}`, v, m.index);
    }
  }
  return hits;
}

const dedupeHits = (hits) => {
  const seen = new Set();
  return hits.filter((h) => { const k = (h.path ?? "") + "\0" + h.text + "\0" + h.rule; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => cmp(a.rule, b.rule) || cmp(a.path ?? "", b.path ?? "") || cmp(a.text, b.text));
};

/** Refused wording in a list of texts (no negation allowance). Returns [{ text, rule }] sorted. */
export function lintClaims(texts) {
  return dedupeHits((Array.isArray(texts) ? texts : []).flatMap((t) => lintText(t)));
}

const LIMITATION_PATH = /^methodology\.limitations\[\d+\]$/;
/** Lint every string in a value, with its path. Negation is allowed only in methodology limitations. */
export function lintAll(value) {
  const hits = [];
  const walk = (v, at) => {
    if (typeof v === "string") { if (!HASH.test(v)) for (const h of lintText(v, { negation_allowed: LIMITATION_PATH.test(at) })) hits.push({ path: at, ...h }); return; }
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === "object") for (const k of Object.keys(v).sort()) { for (const h of lintText(k)) hits.push({ path: `${at}{key}`, ...h }); walk(v[k], at ? `${at}.${k}` : k); }
  };
  walk(value, "");
  return dedupeHits(hits);
}

/* ---------- evidence, admission, claims ---------- */

/** Problems with one evidence record (empty = well-formed). */
export function evidenceProblems(e) {
  if (!isObj(e)) return ["evidence_missing"];
  const p = [...unknownFields(e, RECORD_FIELDS.evidence, "evidence")];
  if (!EVIDENCE_KINDS.includes(e.kind)) p.push("kind_unknown");
  if (typeof e.ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/.test(e.ref)) p.push("ref_invalid");
  if (!EVIDENCE_STATUS.includes(e.status)) p.push("status_unknown");
  if (typeof e.statement !== "string" || !e.statement.trim()) p.push("statement_missing");
  if (e.status === "executed") {
    if (!HASH.test(e.artifact_hash ?? "")) p.push("executed_without_artifact_hash");
    if (!HASH.test(e.subject ?? "")) p.push("executed_without_subject");
    const m = e.measured;
    if (!isObj(m)) p.push("executed_without_measurement");
    else {
      p.push(...unknownFields(m, RECORD_FIELDS.measured, "measured"));
      const skipped = m.skipped ?? 0;
      for (const [f, v] of [["total", m.total], ["passed", m.passed], ["failed", m.failed], ["skipped", skipped]]) if (!Number.isSafeInteger(v) || v < 0) p.push(`measured_${f}_invalid`);
      if ([m.total, m.passed, m.failed, skipped].every(Number.isSafeInteger) && m.passed + m.failed + skipped !== m.total) p.push("measured_counts_inconsistent");
      if (m.total === 0) p.push("measured_nothing");
      if (m.metrics != null && (!isObj(m.metrics) || Object.values(m.metrics).some((x) => typeof x !== "number"))) p.push("measured_metrics_invalid");
    }
    if (!isIsoTime(e.executed_at)) p.push("executed_at_invalid");
    if (!ROLE.test(e.executor_role ?? "")) p.push("executor_role_invalid");
  } else if (e.status === "proposed") {
    if (e.measured != null) p.push("proposed_with_results");
    if (e.executed_at != null) p.push("proposed_with_executed_at");
    if (e.artifact_hash != null) p.push("proposed_with_artifact_hash");
  }
  if (e.review != null) {
    const r = e.review;
    if (!isObj(r)) p.push("review_invalid");
    else {
      p.push(...unknownFields(r, RECORD_FIELDS.review, "review"));
      if (!ROLE.test(r.reviewer_role ?? "")) p.push("reviewer_role_invalid");
      if (!INDEPENDENCE_LEVELS.includes(r.independence)) p.push("review_independence_unknown");
      if (!REVIEW_OUTCOMES.includes(r.outcome)) p.push("review_outcome_unknown");
      if (!isIsoTime(r.at)) p.push("review_at_invalid");
      else if (isIsoTime(e.executed_at) && Date.parse(r.at) < Date.parse(e.executed_at)) p.push("review_before_execution");
      if (r.notes != null && typeof r.notes !== "string") p.push("review_notes_invalid");
    }
    if (e.status === "proposed") p.push("proposed_with_review");
  }
  return [...new Set(p)];
}

/**
 * An executed evidence record from the output of a finance module: `run` holds
 * results: [{ id, ok }], and artifact_hash is the digest of all of `run`.
 * expected_ids lists what the complete run contains. One that is absent from
 * the results counts as skipped, which the gate refuses. The record has no
 * review: a person adds that. Throws TypeError on output it cannot count.
 */
export function evidenceFromRun({ kind, ref, statement, subject, executed_at, executor_role, run, expected_ids } = {}) {
  const bad = (why) => { throw new TypeError(`evidenceFromRun: ${why}`); };
  if (!FINANCE_EVIDENCE_KINDS.includes(kind)) bad("kind has no finance module");
  const s = trySnapshot({ run, expected_ids }, { maxNodes: MAX_REPORT_NODES });
  if (!s.ok || !isObj(s.value.run)) bad("run must be plain data");
  const { run: r, expected_ids: ids } = s.value;
  if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== "string") || new Set(ids).size !== ids.length) bad("expected_ids must be distinct names");
  if (!Array.isArray(r.results) || r.results.some((x) => !isObj(x) || typeof x.ok !== "boolean" || !ids.includes(x.id))) bad("every result needs a known id and a boolean ok");
  if (new Set(r.results.map((x) => x.id)).size !== r.results.length) bad("a result id is repeated");
  const passed = r.results.filter((x) => x.ok).length;
  const record = {
    kind, ref, status: "executed", statement, subject, artifact_hash: digest(r),
    measured: { total: ids.length, passed, failed: r.results.length - passed, skipped: ids.length - r.results.length },
    executed_at, executor_role,
  };
  const problems = evidenceProblems(record);
  if (problems.length) bad(problems.join(", "));
  return Object.freeze(record);
}

/** Problems with a knowledge-admission record (empty = well-formed). */
export function admissionProblems(a) {
  if (!isObj(a)) return ["admission_missing"];
  const p = [...unknownFields(a, RECORD_FIELDS.admission, "admission")];
  if (!ADMISSION_DECISIONS.includes(a.decision)) p.push("decision_unknown");
  if (!ROLE.test(a.reviewer_role ?? "")) p.push("reviewer_role_invalid");
  if (!INDEPENDENCE_LEVELS.includes(a.independence)) p.push("independence_unknown");
  if (!isIsoTime(a.at)) p.push("at_invalid");
  if (typeof a.ref !== "string" || !a.ref.trim()) p.push("ref_missing");
  if (!Array.isArray(a.covers) || a.covers.some((h) => !HASH.test(h ?? ""))) p.push("covers_invalid");
  if (a.notes != null && typeof a.notes !== "string") p.push("notes_invalid");
  return p;
}

function claimShapeProblems(c) {
  if (!isObj(c)) return ["claim_not_object"];
  const p = [...unknownFields(c, RECORD_FIELDS.claim, "claim")];
  if (typeof c.text !== "string" || !c.text.trim()) p.push("claim_text_missing");
  if (!Array.isArray(c.evidence_refs) || c.evidence_refs.some((r) => typeof r !== "string")) p.push("claim_refs_invalid");
  return p;
}

/* ---------- report ---------- */

const after = (a, b) => isIsoTime(a) && isIsoTime(b) && Date.parse(a) > Date.parse(b);

const listOfDatasets = (m) => (Array.isArray(m?.datasets) ? m.datasets : []);

/* Problems of one evidence item in the context of this report: what it measured, and when. */
function evidenceContextProblems(e, m, now) {
  if (!isObj(e)) return [];
  const p = [];
  if (e.subject != null && e.subject !== m?.id) p.push("subject_mismatch");
  if (after(e.executed_at, now)) p.push("executed_in_future");
  if (after(m?.created_at, e.executed_at)) p.push("executed_before_methodology");
  if (listOfDatasets(m).some((d) => after(d?.provenance?.collected_at, e.executed_at))) p.push("executed_before_data");
  if (after(e.review?.at, now)) p.push("review_in_future");
  return p;
}

/* Times in the methodology that lie after the report was generated. */
function methodologyTimeProblems(m, now) {
  const p = [];
  if (after(m.created_at, now)) p.push("created_in_future");
  if (after(m.calibration?.executed_at, now)) p.push("calibration_in_future");
  // Calibration is held to the end of its window, not to collected_at: a dataset may be collected again later.
  if (listOfDatasets(m).some((d) => d?.role === "calibration" && after(d.as_of?.end, m.calibration?.executed_at))) p.push("calibration_before_data");
  listOfDatasets(m).forEach((d, i) => {
    if (after(d?.as_of?.end, d?.provenance?.collected_at)) p.push(`datasets[${i}]_collected_before_window_end`);
    if (after(d?.as_of?.end, now)) p.push(`datasets[${i}]_as_of_in_future`);
    if (after(d?.provenance?.collected_at, now)) p.push(`datasets[${i}]_collected_in_future`);
  });
  return p;
}

const byCanon = (keyFn) => (a, b) => cmp(keyFn(a), keyFn(b)) || cmp(canonicalJson(a), canonicalJson(b));

/**
 * buildValidationReport({ methodology, evidence, leakage, drift, admission, claims, now, synthetic })
 * Deterministic: the same inputs give byte-identical canonicalJson(report)
 * and the same report_hash. `now` must be a round-trip ISO timestamp (no
 * clock read). The report stores its inputs (sorted, snapshotted) and the
 * findings derived from them; the gate re-derives everything from the inputs.
 * Never throws on content problems: they are recorded and the gate refuses.
 * Throws TypeError on unrepresentable input or unknown parameters.
 */
export function buildValidationReport(params = {}) {
  const ps = trySnapshot(params ?? {}, { maxNodes: MAX_REPORT_NODES });
  if (!ps.ok || !isObj(ps.value)) throw new TypeError(`report parameters invalid: ${ps.problem ?? "not an object"}`);
  const extra = Object.keys(ps.value).filter((k) => !RECORD_FIELDS.report_params.includes(k));
  if (extra.length) throw new TypeError(`unknown report parameters: ${extra.join(", ")}`);
  const { methodology = null, evidence = [], leakage = null, drift = null, admission = null, claims = [], now, synthetic = false } = ps.value;
  if (!isIsoTime(now)) throw new TypeError("now must be a valid ISO-8601 UTC timestamp");
  const evIn = (Array.isArray(evidence) ? [...evidence] : []).sort(byCanon((e) => `${isObj(e) ? String(e.kind) : ""}\0${isObj(e) ? String(e.ref) : ""}`));
  const clIn = (Array.isArray(claims) ? [...claims] : []).map((c) => (isObj(c) && Array.isArray(c.evidence_refs) ? { ...c, evidence_refs: [...c.evidence_refs].sort(byCanon(String)) } : c))
    .sort(byCanon((c) => (isObj(c) ? String(c.text) : "")));
  const inputs = { methodology, evidence: evIn, leakage, drift, admission, claims: clIn };
  if (!Array.isArray(evidence)) inputs.evidence_not_array = true;
  if (!Array.isArray(claims)) inputs.claims_not_array = true;
  const m = isObj(methodology) ? methodology : null;

  const refCount = new Map();
  for (const e of evIn) if (isObj(e) && typeof e.ref === "string") refCount.set(e.ref, (refCount.get(e.ref) || 0) + 1);
  const evidenceOut = evIn.map((e) => {
    const problems = [...evidenceProblems(e), ...evidenceContextProblems(e, m, now)];
    if (isObj(e) && refCount.get(e.ref) > 1) problems.push("ref_duplicated");
    return {
      kind: isObj(e) && typeof e.kind === "string" ? e.kind : null, ref: isObj(e) && typeof e.ref === "string" ? e.ref : null, status: isObj(e) && typeof e.status === "string" ? e.status : null,
      ...(isObj(e) && Object.hasOwn(EVIDENCE_SOURCES, e.kind) ? { source: EVIDENCE_SOURCES[e.kind] } : {}),
      problems,
    };
  });
  const executedRefs = new Set(evIn.filter((e, i) => e.status === "executed" && !evidenceOut[i].problems.length).map((e) => e.ref));
  const claimsOut = clIn.map((c) => {
    const problems = claimShapeProblems(c);
    const refs = isObj(c) && Array.isArray(c.evidence_refs) ? c.evidence_refs : [];
    if (!refs.length || !refs.every((r) => executedRefs.has(r))) problems.push("claim_without_measured_evidence");
    return { text: isObj(c) && typeof c.text === "string" ? c.text : null, problems };
  });
  const body = {
    schema: REPORT_SCHEMA,
    contract_version: MODEL_VALIDATION_CONTRACT_VERSION,
    generated_at: now,
    synthetic: synthetic === true,
    inputs,
    methodology: m ? {
      id: m.id ?? null, label: typeof m.methodology_id === "string" && typeof m.semver === "string" ? versionLabel(m) : null,
      parameters_hash: m.parameters_hash ?? null, author_role: m.author_role ?? null,
      datasets: (Array.isArray(m.datasets) ? m.datasets : []).map((d) => ({ name: d?.name ?? null, role: d?.role ?? null, content_hash: d?.content_hash ?? null, rights: d?.rights?.status ?? null })),
      calibration_status: m.calibration?.status ?? null,
    } : null,
    methodology_problems: m ? [...verifyMethodology(m), ...methodologyTimeProblems(m, now)] : ["methodology_missing"],
    evidence: evidenceOut,
    admission_problems: admission == null ? [] : [...admissionProblems(admission), ...(after(admission.at, now) ? ["at_in_future"] : []), ...(listOfDatasets(m).some((d) => Array.isArray(admission.covers) && admission.covers.includes(d?.content_hash) && after(d?.provenance?.collected_at, admission.at)) ? ["at_before_data"] : [])],
    claims: claimsOut,
    lint: lintAll(inputs),
    limitations: [...REPORT_LIMITATIONS, ...(synthetic === true ? ["Synthetic fixture: no real model, dataset or measurement is described."] : [])],
    evidence_sources: EVIDENCE_SOURCES,
  };
  const frozen = plainSnapshot(body, { maxNodes: MAX_REPORT_NODES });
  return Object.freeze({ ...frozen, report_hash: digest(frozen) });
}

/** The body the report_hash covers: everything except report_hash and release_signature. */
export function reportBody(report) {
  const b = { ...report };
  delete b.report_hash;
  delete b.release_signature;
  return b;
}

/* Snapshot, hash check and rebuild. { ok, snap, rebuilt } or { ok: false, problem }. */
function readReport(report) {
  const s = trySnapshot(report, { maxNodes: MAX_REPORT_NODES });
  if (!s.ok || !isObj(s.value) || s.value.schema !== REPORT_SCHEMA || !HASH.test(s.value.report_hash ?? "") || !isObj(s.value.inputs)) return { ok: false, problem: "report_invalid" };
  const snap = s.value;
  if (digest(reportBody(snap)) !== snap.report_hash) return { ok: false, problem: "report_hash_mismatch" };
  const inKeys = Object.keys(snap.inputs).sort();
  if (canonicalJson(inKeys) !== canonicalJson(["admission", "claims", "drift", "evidence", "leakage", "methodology"]) || typeof snap.synthetic !== "boolean") return { ok: false, problem: "report_invalid" };
  let rebuilt;
  try { rebuilt = buildValidationReport({ ...snap.inputs, now: snap.generated_at, synthetic: snap.synthetic }); } catch { return { ok: false, problem: "report_invalid" }; }
  if (rebuilt.report_hash !== snap.report_hash) return { ok: false, problem: "report_invalid" };
  return { ok: true, snap, rebuilt };
}

/** Recompute and rebuild. [] = intact and self-consistent; ["report_hash_mismatch"] or ["report_invalid"]. */
export function verifyReport(report) {
  const r = readReport(report);
  return r.ok ? [] : [r.problem];
}

/** Canonical bytes a release role signs: context line + report_hash. */
export const releaseSigningPayload = (report) => Buffer.from(`${SIGNING_CONTEXT}\n${report.report_hash}`, "utf8");

/** Report with a release signature attached (the hash does not cover it). */
export function attachReleaseSignature(report, signature) {
  return Object.freeze({ ...report, release_signature: plainSnapshot(signature) });
}

/* ---------- signatures ---------- */

/** Strict signature decoding: canonical padded base64 of exactly 64 bytes, else null. */
export function decodeSignature(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(s)) return null;
  const b = Buffer.from(s, "base64");
  return b.length === 64 && b.toString("base64") === s ? b : null;
}

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function publicKeyOf(k) {
  if (typeof k !== "string") return null;
  try {
    const key = k.includes("BEGIN PUBLIC KEY") ? createPublicKey(k) : (() => {
      if (!/^[A-Za-z0-9+/]{43}=$/.test(k)) return null;
      const raw = Buffer.from(k, "base64");
      return raw.length === 32 ? createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" }) : null;
    })();
    return key && key.asymmetricKeyType === "ed25519" ? key : null;
  } catch { return null; }
}
/** "sha256:<hex>" of the key's SPKI DER: one fingerprint whatever the encoding or key id. */
export function keyFingerprint(publicKey) {
  const key = publicKeyOf(publicKey);
  return key ? "sha256:" + createHash("sha256").update(key.export({ format: "der", type: "spki" })).digest("hex") : null;
}

function revocationProblems(rv) {
  if (!isObj(rv)) return ["revocations_invalid"];
  if (unknownFields(rv, RECORD_FIELDS.revocations, "revocations").length) return ["revocations_invalid"];
  for (const k of RECORD_FIELDS.revocations) if (rv[k] != null && (!Array.isArray(rv[k]) || rv[k].some((x) => typeof x !== "string"))) return ["revocations_invalid"];
  if ((rv.signatures || []).some((x) => !decodeSignature(x))) return ["revocations_invalid"];
  if ([...(rv.key_fingerprints || []), ...(rv.report_hashes || [])].some((x) => !HASH.test(x))) return ["revocations_invalid"];
  return [];
}

function signatureBlockers(r, sig, trusted, rv, independentOf) {
  if (sig == null) return ["signature_missing"];
  if (!isObj(sig) || unknownFields(sig, RECORD_FIELDS.signature, "signature").length || !SIGNATURE_ALGORITHMS.includes(sig.algorithm) || typeof sig.key_id !== "string" || !ROLE.test(sig.signer_role ?? "") || !isIsoTime(sig.signed_at)) return ["signature_invalid"];
  const bytes = decodeSignature(sig.signature);
  if (!bytes) return ["signature_invalid"];
  const out = [...revocationProblems(rv)];
  if (after(r.generated_at, sig.signed_at)) out.push("signature_predates_report");
  const revoked = out.length ? { key_ids: [], key_fingerprints: [], signatures: [], report_hashes: [] } : rv;
  if (!isObj(trusted)) return [...out, "signature_key_untrusted"];
  const own = (k) => Object.prototype.hasOwnProperty.call(trusted, k) ? trusted[k] : null;
  const entry = own(sig.key_id);
  const key = isObj(entry) ? publicKeyOf(entry.public_key) : null;
  const revokedFps = new Set([...(revoked.key_fingerprints || []), ...(revoked.key_ids || []).map((id) => (isObj(own(id)) ? keyFingerprint(own(id).public_key) : null)).filter(Boolean)]);
  if ((revoked.report_hashes || []).includes(r.report_hash)) out.push("report_revoked");
  if ((revoked.signatures || []).some((x) => decodeSignature(x).equals(bytes))) out.push("signature_revoked");
  if ((revoked.key_ids || []).includes(sig.key_id) || (key && revokedFps.has(keyFingerprint(entry.public_key)))) out.push("signature_key_revoked");
  if (sig.signer_role === r.inputs.methodology?.author_role) out.push("signer_is_author");
  else if (independentOf.has(sig.signer_role)) out.push("signer_not_independent");
  if (!key || unknownFields(entry, RECORD_FIELDS.trusted_key, "trusted_key").length || !ROLE.test(entry.role ?? "")) out.push("signature_key_untrusted");
  else {
    if (entry.role !== sig.signer_role) out.push("signer_role_mismatch");
    let ok = false;
    try { ok = edVerify(null, releaseSigningPayload(r), key, bytes); } catch { ok = false; }
    if (!ok) out.push("signature_invalid");
  }
  return out;
}

/* ---------- policy ---------- */

/** SHA-256 of a policy's content without policy_id. */
export function policyHash(policy) {
  const p = { ...plainSnapshot(policy) };
  delete p.policy_id;
  return digest(p);
}

export function gatePolicyProblems(policy) {
  if (policy == null) return ["gate_policy_unset"];
  if (!isObj(policy)) return ["policy_not_object"];
  const p = [...unknownFields(policy, RECORD_FIELDS.policy, "policy")];
  if (!SLUG.test(policy.policy_id ?? "")) p.push("policy_id_invalid");
  if (!Array.isArray(policy.required_kinds) || !policy.required_kinds.length) p.push("required_kinds_missing");
  else for (const k of policy.required_kinds) if (!EVIDENCE_KINDS.includes(k)) p.push(`required_kind_unknown:${k}`);
  if (!INDEPENDENCE_LEVELS.includes(policy.required_independence)) p.push("required_independence_unknown");
  for (const f of ["require_drift", "require_record_scan", "allow_no_answer_keys", "allow_no_corpora"]) if (typeof policy[f] !== "boolean") p.push(`${f}_unset`);
  return p;
}

/* ---------- gate ---------- */

function itemBlockers(e, kind, policy, authorRole) {
  if (e.status !== "executed") return [`evidence_not_executed:${kind}`];
  const b = [];
  if (e.measured.failed > 0 || e.review?.outcome === "failed") b.push(`evidence_failed:${kind}`);
  if ((e.measured.skipped ?? 0) > 0) b.push(`evidence_incomplete:${kind}`);
  if (!e.review) return [...b, `evidence_unreviewed:${kind}`];
  if (rank(e.review.independence) < rank(policy.required_independence)) b.push(`independence_insufficient:${kind}`);
  if (e.review.reviewer_role === authorRole || e.review.reviewer_role === e.executor_role) b.push(`reviewer_not_independent:${kind}`);
  return b;
}

function leakageBlockers(lk, m, vi, policy) {
  if (!lk) return ["leakage_not_assessed"];
  if (!verifyLeakage(lk)) return ["leakage_record_tampered"];
  const listOf = (x) => Array.isArray(x) && x.every(isObj);
  if (!listOf(lk.findings) || (lk.inputs != null && !(isObj(lk.inputs) && listOf(lk.inputs.datasets)))) return ["leakage_scan_unbound:malformed"];
  const b = lk.findings.map((f) => `leakage_detected:${f.code}`);
  if (lk.clean !== (lk.findings.length === 0)) b.push("leakage_scan_unbound:clean_contradicts_findings");
  if (lk.schema !== LEAKAGE_SCHEMA || !isObj(lk.inputs)) return [...b, "leakage_scan_unbound:no_inputs"];
  if (!vi) return [...b, "leakage_scan_unbound:undeclared"];
  const scanned = new Map((lk.inputs.datasets || []).map((d) => [d.name, d]));
  for (const d of m.datasets || []) {
    const s = scanned.get(d.name);
    if (!s || s.role !== d.role || s.content_hash !== d.content_hash || canonicalJson(s.as_of) !== canonicalJson({ start: d.as_of?.start, end: d.as_of?.end })) b.push(`leakage_scan_unbound:dataset:${d.name}`);
    else if (policy.require_record_scan && !(s.records > 0)) b.push(`leakage_scan_unbound:records:${d.name}`);
    // A record without a time cannot be tested for look-ahead.
    else if (policy.require_record_scan && s.records_untimed !== 0) b.push(`leakage_scan_unbound:records_untimed:${d.name}`);
  }
  if (!(lk.embargo_seconds >= vi.embargo_seconds)) b.push("leakage_scan_unbound:embargo");
  if (!(lk.inputs.min_answer_chars <= DEFAULT_MIN_ANSWER_CHARS)) b.push("leakage_scan_unbound:min_answer_chars");
  for (const [f, allow] of [["answer_keys", policy.allow_no_answer_keys], ["corpora", policy.allow_no_corpora]]) {
    if (vi[f] === NONE) { if (!allow) b.push(`leakage_scan_unbound:${f}_none_not_allowed`); else if (lk.inputs[f] !== 0) b.push(`leakage_scan_unbound:${f}`); }
    else if (lk.inputs[`${f}_hash`] !== vi[f] || !(lk.inputs[f] > 0)) b.push(`leakage_scan_unbound:${f}`);
  }
  return b;
}

function driftBlockers(dr, vi, policy) {
  if (!dr) return policy.require_drift ? ["drift_not_assessed"] : [];
  if (!verifyDrift(dr)) return ["drift_record_tampered"];
  if (dr.valid !== true) return ["drift_invalid"];
  const bad = driftRecordProblems(dr);
  if (bad.length) return bad.map((x) => `drift_invalid:${x}`);
  const b = [];
  if (dr.schema !== DRIFT_SCHEMA) b.push("drift_scan_unbound:schema");
  // A large epsilon lifts every bin share to the same value, so PSI is near 0 whatever the drift.
  if (!(dr.method.epsilon <= DEFAULT_EPSILON)) b.push("drift_scan_unbound:epsilon");
  if (!vi) b.push("drift_scan_unbound:undeclared");
  else {
    if (policy.require_drift && !vi.drift_indicators.length) b.push("drift_scan_unbound:no_indicators_declared");
    for (const i of vi.drift_indicators) if (!dr.indicators.some((x) => x.indicator === i)) b.push(`drift_scan_unbound:indicator:${i}`);
    if (!(dr.method.min_samples >= vi.drift_min_samples)) b.push("drift_scan_unbound:min_samples");
  }
  for (const ind of dr.indicators) for (const st of ["psi", "ks"]) {
    const s = ind[st]?.status;
    if (s === "breached") b.push(`drift_breached:${ind.indicator}:${st}`);
    else if (policy.require_drift && s === "limit_not_set") b.push(`drift_limit_not_set:${ind.indicator}:${st}`);
    else if (policy.require_drift && s === "insufficient_history") b.push(`drift_insufficient_history:${ind.indicator}:${st}`);
  }
  return b;
}

/* The three gate options, each read once. One that cannot be read becomes a value every check refuses. */
function readOptions(opts) {
  const read = (k) => { try { return opts?.[k]; } catch { return false; } };
  return { policy: read("policy"), trusted_keys: read("trusted_keys"), revocations: read("revocations") };
}

/**
 * qualificationGate(report, { policy, trusted_keys, revocations })
 *   policy: PROVISIONAL_GATE_POLICY or an owner's decision (required; unset → refused)
 *   trusted_keys: { <key_id>: { public_key: base64 raw Ed25519 key | SPKI PEM, role } }
 *   revocations: { key_ids, key_fingerprints, signatures, report_hashes } (arrays; strict encodings).
 *     Required: a missing feed is revocations_invalid. {} states that nothing is revoked.
 * Every argument is snapshotted once. Returns { schema, qualified, blockers
 * (sorted, unique), report_hash, policy_id, policy_hash }. Never throws;
 * fails closed: anything missing or unrecognised is a blocker.
 */
export function qualificationGate(report, opts = {}) {
  const o = readOptions(opts);
  const b = [];
  let pol = null, policy_hash = null;
  const ps = o.policy == null ? null : trySnapshot(o.policy);
  if (ps == null) b.push("gate_policy_unset");
  else if (!ps.ok || gatePolicyProblems(ps.value).length) b.push("gate_policy_invalid");
  else {
    pol = ps.value;
    policy_hash = policyHash(pol);
    const pin = Object.prototype.hasOwnProperty.call(PINNED_POLICY_HASHES, pol.policy_id) ? PINNED_POLICY_HASHES[pol.policy_id] : null;
    if (pin && pin !== policy_hash) b.push("policy_id_mismatch");
  }
  const rr = readReport(report);
  const result = (bl) => {
    const blockers = [...new Set(bl)].sort();
    return Object.freeze({ schema: GATE_SCHEMA, qualified: blockers.length === 0, blockers: Object.freeze(blockers), report_hash: rr.ok ? rr.snap.report_hash : null, policy_id: pol?.policy_id ?? null, policy_hash });
  };
  if (!rr.ok) return result([...b, rr.problem]);
  if (!pol) return result(b);
  const r = rr.rebuilt;
  const inp = r.inputs;
  const m = isObj(inp.methodology) ? inp.methodology : null;
  const mValid = m && r.methodology_problems.length === 0;
  if (!m || r.methodology_problems.length) b.push(...(r.methodology_problems.length ? r.methodology_problems : ["methodology_missing"]).map((x) => `methodology_invalid:${x}`));
  if (!Array.isArray(m?.limitations) || !m.limitations.length) b.push("limitations_missing");
  const datasets = mValid ? m.datasets : [];
  for (const d of datasets) if (d.rights?.status !== "cleared") b.push(`rights_not_cleared:${d.name}`);
  if (mValid && !["executed", "not_applicable"].includes(m.calibration?.status)) b.push("calibration_not_executed");
  const vi = mValid ? m.validation_inputs : null;

  b.push(...leakageBlockers(inp.leakage, mValid ? m : { datasets: [] }, vi, pol));
  b.push(...driftBlockers(inp.drift, vi, pol));
  if (!vi && !inp.drift) b.push("drift_scan_unbound:undeclared");

  // Evidence: derived problems come from the rebuild, never from stored fields.
  const ev = inp.evidence.map((e, i) => ({ e, problems: r.evidence[i].problems }));
  for (const { e, problems } of ev) {
    if (problems.length) b.push(`evidence_invalid:${isObj(e) && typeof e.ref === "string" ? e.ref : "?"}`);
    else if (e.status === "executed") {
      if (e.measured.failed > 0 || e.review?.outcome === "failed") b.push(`evidence_failed:${e.kind}`);
      if ((e.measured.skipped ?? 0) > 0) b.push(`evidence_incomplete:${e.kind}`);
    }
  }
  for (const kind of pol.required_kinds) {
    const items = ev.filter((x) => !x.problems.length && x.e.kind === kind).map((x) => x.e);
    if (!items.length) { b.push(`evidence_missing:${kind}`); continue; }
    const per = items.map((e) => itemBlockers(e, kind, pol, m?.author_role));
    if (per.some((x) => !x.length)) continue;
    b.push(...per.sort((x, y) => x.length - y.length || cmp(x.join(), y.join()))[0]);
  }

  // Claims and wording.
  for (const c of r.claims) {
    if (c.problems.includes("claim_without_measured_evidence")) b.push("claim_without_measured_evidence");
    if (c.problems.some((x) => x !== "claim_without_measured_evidence")) b.push("claim_invalid");
  }
  if (inp.evidence_not_array || inp.claims_not_array) b.push("report_invalid");
  for (const h of r.lint) b.push(`claim_refused:${h.rule}`);

  // Independent knowledge admission of every dataset that fits, tunes or answers.
  const a = inp.admission;
  if (!a) b.push("admission_missing");
  else if (r.admission_problems.length) b.push("admission_invalid");
  else {
    if (a.decision !== "admitted") b.push("admission_not_admitted");
    if (a.reviewer_role === m?.author_role) b.push("admission_reviewer_is_author");
    if (rank(a.independence) < rank(pol.required_independence)) b.push("admission_independence_insufficient");
    const covers = new Set(a.covers);
    for (const d of datasets) if (SOURCE_ROLES.includes(d.role) && !covers.has(d.content_hash)) b.push(`admission_incomplete:${d.name}`);
  }

  // Release signature, read from the verified snapshot only.
  const independentOf = new Set();
  for (const { e, problems } of ev) if (!problems.length) { if (e.executor_role) independentOf.add(e.executor_role); if (e.review?.reviewer_role) independentOf.add(e.review.reviewer_role); }
  if (isObj(a) && typeof a.reviewer_role === "string") independentOf.add(a.reviewer_role);
  const ts = trySnapshot(o.trusted_keys ?? {});
  const rv = trySnapshot(o.revocations ?? null);
  b.push(...signatureBlockers(r, rr.snap.release_signature, ts.ok ? ts.value : null, rv.ok ? rv.value : null, independentOf));
  return result(b);
}

/* ---------- promotion recommendation ---------- */

export const PROMOTION_BLOCKERS = Object.freeze(["model_invalid", "model_state_unknown", "state_not_promotable", "model_report_mismatch", "synthetic_report_for_real_model"]);
/* Mirror of the worker/lib/model-validation.js version id shape: <slug>@<version>. */
export const VERSION_ID = /^[a-z0-9][a-z0-9-]*@[0-9A-Za-z][0-9A-Za-z.-]*$/;
const FORWARD = Object.freeze({ draft: "shadow", shadow: "canary", canary: "active" });

/**
 * promote(model, report, gateOptions): a recommendation record only. No side
 * effects: it writes nothing, calls nothing and changes no lifecycle state.
 *   model: { version_id, state ∈ LIFECYCLE, parameters_hash, synthetic? }
 * recommendation is "open_change_control" only when the gate passes and the
 * model matches the report; otherwise "refused" with blockers. The record
 * names the policy_hash the gate ran under.
 */
export function promote(model, report, gateOptions = {}) {
  const rs = trySnapshot(report, { maxNodes: MAX_REPORT_NODES });
  const snap = rs.ok && isObj(rs.value) ? rs.value : null;
  const gate = qualificationGate(snap, gateOptions);
  const b = [...gate.blockers];
  const s = trySnapshot(model);
  const mdl = s.ok && isObj(s.value) ? s.value : {};
  if (!s.ok || !isObj(s.value) || typeof mdl.version_id !== "string" || !VERSION_ID.test(mdl.version_id)) b.push("model_invalid");
  if (!LIFECYCLE.includes(mdl.state)) b.push("model_state_unknown");
  const to = FORWARD[mdl.state] ?? null;
  const edge = to ? `${mdl.state}>${to}` : null;
  if (LIFECYCLE.includes(mdl.state) && (!edge || !ALLOWED_EDGES.includes(edge))) b.push("state_not_promotable");
  const params = snap?.inputs?.methodology?.parameters_hash;
  if (!HASH.test(mdl.parameters_hash ?? "") || mdl.parameters_hash !== params) b.push("model_report_mismatch");
  if (snap?.synthetic === true && mdl.synthetic !== true) b.push("synthetic_report_for_real_model");
  const blockers = [...new Set(b)].sort();
  const body = {
    schema: RECOMMENDATION_SCHEMA,
    recommendation: blockers.length ? "refused" : "open_change_control",
    model: { version_id: typeof mdl.version_id === "string" ? mdl.version_id : null, state: LIFECYCLE.includes(mdl.state) ? mdl.state : null, synthetic: mdl.synthetic === true },
    proposed_edge: blockers.length ? null : edge,
    report_hash: gate.report_hash,
    methodology_id: gate.report_hash ? snap.inputs.methodology?.id ?? null : null,
    gate_passed: gate.qualified,
    policy_id: gate.policy_id,
    policy_hash: gate.policy_hash,
    blockers,
    change_control: "#185",
    side_effects: "none",
    at: gate.report_hash ? snap.generated_at : null,
  };
  return Object.freeze({ ...body, recommendation_hash: digest(body) });
}
