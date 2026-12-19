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
 * Provisional interfaces (dependencies not merged; accepted as injected,
 * already-measured evidence records, never computed here):
 *   invariant_suite       until DeFiScoring/website#1114 (INT-046)
 *   stress_benchmark      until DeFiScoring/website#1115 (INT-047)
 *   reference_comparison  until DeFiScoring/website#1111 (INT-043)
 *   release_signature     until DeFiScoring/website#1086 (signed releases;
 *                         Ed25519 via node:crypto here, trust root injected)
 *
 * Pure functions; node:crypto only.
 */
import { createPublicKey, verify as edVerify } from "node:crypto";
import {
  digest, plainSnapshot, trySnapshot, verifyMethodology, versionLabel,
  HASH, ROLE, ISO, SOURCE_ROLES, MODEL_VALIDATION_CONTRACT_VERSION,
} from "./methodology.js";
import { verifyLeakage } from "./leakage.js";
import { verifyDrift } from "./drift.js";

export const REPORT_SCHEMA = "intel.validation-report/1";
export const GATE_SCHEMA = "intel.qualification-gate/1";
export const RECOMMENDATION_SCHEMA = "intel.promotion-recommendation/1";
export const SIGNING_CONTEXT = "intel.validation-report-release/1";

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
/* Intel-specific: no qualification or predictive wording in any report text. */
export const INTEL_REFUSED_WORDS = Object.freeze(["qualified", "qualifies", "predictive", "predictively", "guaranteed"]);

/* ---------- intel vocabularies ---------- */
export const FINANCE_EVIDENCE_KINDS = Object.freeze(["invariant_suite", "stress_benchmark", "reference_comparison"]);
export const EVIDENCE_KINDS = Object.freeze([...FINANCE_EVIDENCE_KINDS, ...REGISTRY_EVIDENCE_KINDS]);
export const EVIDENCE_STATUS = Object.freeze(["executed", "proposed"]);
export const PROVISIONAL_UNTIL = Object.freeze({
  invariant_suite: "DeFiScoring/website#1114",
  stress_benchmark: "DeFiScoring/website#1115",
  reference_comparison: "DeFiScoring/website#1111",
  release_signature: "DeFiScoring/website#1086",
});
export const ADMISSION_DECISIONS = Object.freeze(["admitted", "pending", "refused"]);
export const SIGNATURE_ALGORITHMS = Object.freeze(["ed25519"]);

/* A gate policy is an input. This one is the provisional default for #1116
 * fixtures; the decision of who validates stays with #527. */
export const PROVISIONAL_GATE_POLICY = Object.freeze({
  policy_id: "intel-finance-provisional-1",
  status: "provisional",
  issue: "#1116",
  required_kinds: Object.freeze([...FINANCE_EVIDENCE_KINDS]),
  required_independence: "separate_person",
  require_drift: true,
});

export const BLOCKERS = Object.freeze([
  "gate_policy_unset", "gate_policy_invalid", "report_invalid", "report_hash_mismatch",
  "methodology_invalid", "limitations_missing", "rights_not_cleared", "calibration_not_executed",
  "leakage_not_assessed", "leakage_record_tampered", "leakage_detected",
  "drift_not_assessed", "drift_record_tampered", "drift_invalid", "drift_breached",
  "evidence_invalid", "evidence_missing", "evidence_not_executed", "evidence_failed", "evidence_unreviewed",
  "independence_insufficient", "reviewer_not_independent",
  "claim_refused", "claim_without_measured_evidence",
  "admission_missing", "admission_not_admitted", "admission_reviewer_is_author", "admission_independence_insufficient", "admission_incomplete",
  "signature_missing", "signature_invalid", "signature_key_untrusted", "signature_key_revoked", "signature_revoked", "report_revoked", "signer_is_author",
]);

export const REPORT_LIMITATIONS = Object.freeze([
  "This report records evidence supplied to it; it re-runs no experiment and measures nothing itself.",
  "Evidence kinds invariant_suite, stress_benchmark and reference_comparison are provisional interfaces until DeFiScoring/website#1114, #1115 and #1111 merge.",
  "A passing gate is a recommendation to open change control (#185). It serves, registers and promotes nothing.",
  "The release signature trust root is injected and provisional until DeFiScoring/website#1086.",
]);

const rank = (l) => INDEPENDENCE_LEVELS.indexOf(l);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const esc = (w) => w.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
const wordHit = (lower, w) => new RegExp(`(^|[^a-z])${esc(w)}([^a-z]|$)`).test(lower);

/* ---------- lint ---------- */

/** Refused wording in texts. Returns [{ text, rule }] sorted. */
export function lintClaims(texts) {
  const hits = [];
  for (const t of texts) {
    if (typeof t !== "string") continue;
    const lower = t.toLowerCase();
    for (const w of REFUSED_WORDS) if (wordHit(lower, w)) hits.push({ text: t, rule: `refused_word:${w}` });
    for (const w of INTEL_REFUSED_WORDS) if (wordHit(lower, w)) hits.push({ text: t, rule: `refused_word:${w}` });
    for (const p of VALIDATION_REFUSED_PHRASES) if (lower.includes(p)) hits.push({ text: t, rule: `refused_phrase:${p}` });
    for (const re of BANNED_PATTERNS) if (re.test(t)) hits.push({ text: t, rule: `banned_pattern:${re.source}` });
  }
  const seen = new Set();
  return hits.filter((h) => { const k = h.text + "\0" + h.rule; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => cmp(a.rule, b.rule) || cmp(a.text, b.text));
}

/* ---------- evidence ---------- */

/** Problems with one evidence record (empty = well-formed). */
export function evidenceProblems(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return ["evidence_missing"];
  const p = [];
  if (!EVIDENCE_KINDS.includes(e.kind)) p.push("kind_unknown");
  if (typeof e.ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/.test(e.ref)) p.push("ref_invalid");
  if (!EVIDENCE_STATUS.includes(e.status)) p.push("status_unknown");
  if (typeof e.statement !== "string" || !e.statement.trim()) p.push("statement_missing");
  if (e.status === "executed") {
    if (!HASH.test(e.artifact_hash ?? "")) p.push("executed_without_artifact_hash");
    const m = e.measured;
    if (!m || typeof m !== "object") p.push("executed_without_measurement");
    else {
      for (const f of ["total", "passed", "failed"]) if (!Number.isSafeInteger(m[f]) || m[f] < 0) p.push(`measured_${f}_invalid`);
      if (Number.isSafeInteger(m.total) && m.passed + m.failed > m.total) p.push("measured_counts_inconsistent");
      if (m.total === 0) p.push("measured_nothing");
    }
    if (!ISO.test(e.executed_at ?? "")) p.push("executed_at_invalid");
    if (!ROLE.test(e.executor_role ?? "")) p.push("executor_role_invalid");
  } else if (e.status === "proposed") {
    if (e.measured != null) p.push("proposed_with_results");
    if (e.executed_at != null) p.push("proposed_with_executed_at");
  }
  if (e.review != null) {
    const r = e.review;
    if (!ROLE.test(r.reviewer_role ?? "")) p.push("reviewer_role_invalid");
    if (!INDEPENDENCE_LEVELS.includes(r.independence)) p.push("review_independence_unknown");
    if (!REVIEW_OUTCOMES.includes(r.outcome)) p.push("review_outcome_unknown");
    if (!ISO.test(r.at ?? "")) p.push("review_at_invalid");
    if (e.status === "proposed") p.push("proposed_with_review");
  }
  return p;
}

/* ---------- report ---------- */

const sortEvidence = (xs) => [...xs].sort((a, b) => cmp(String(a.kind), String(b.kind)) || cmp(String(a.ref), String(b.ref)));

/**
 * buildValidationReport({ methodology, evidence, leakage, drift, admission, claims, now, synthetic })
 * Deterministic: the same inputs give byte-identical canonicalJson(report)
 * and the same report_hash. `now` must be an ISO timestamp (no clock read).
 * Never throws on content problems: they are recorded and the gate refuses.
 * Throws only on input that cannot be represented (non-JSON data).
 */
export function buildValidationReport({ methodology, evidence = [], leakage = null, drift = null, admission = null, claims = [], now, synthetic = false } = {}) {
  if (!ISO.test(now ?? "")) throw new TypeError("now must be an ISO-8601 UTC timestamp");
  const m = plainSnapshot(methodology ?? null);
  const ev = plainSnapshot(evidence);
  const lk = plainSnapshot(leakage);
  const dr = plainSnapshot(drift, { maxNodes: 5000000 });
  const ad = plainSnapshot(admission);
  const cl = plainSnapshot(claims);
  const methodology_problems = m ? verifyMethodology(m) : ["methodology_missing"];
  const asItem = (e) => (e && typeof e === "object" && !Array.isArray(e) ? e : { kind: null, ref: null });
  const evidenceOut = sortEvidence((Array.isArray(ev) ? ev : []).map(asItem)).map((e) => ({
    ...e,
    ...(PROVISIONAL_UNTIL[e?.kind] ? { provisional_until: PROVISIONAL_UNTIL[e.kind] } : {}),
    problems: evidenceProblems(e),
  }));
  const executedRefs = new Set(evidenceOut.filter((e) => e.status === "executed" && !e.problems.length).map((e) => e.ref));
  const claimsOut = (Array.isArray(cl) ? cl : []).map((c) => {
    const refs = Array.isArray(c?.evidence_refs) ? [...c.evidence_refs].sort() : [];
    const problems = [];
    if (!refs.length || !refs.every((r) => executedRefs.has(r))) problems.push("claim_without_measured_evidence");
    return { text: String(c?.text ?? ""), evidence_refs: refs, problems };
  }).sort((a, b) => cmp(a.text, b.text));
  const texts = [
    ...(Array.isArray(m?.limitations) ? m.limitations : []),
    ...evidenceOut.map((e) => e.statement),
    ...evidenceOut.map((e) => e.review?.notes),
    ...claimsOut.map((c) => c.text),
    ad?.notes,
  ];
  const body = {
    schema: REPORT_SCHEMA,
    contract_version: MODEL_VALIDATION_CONTRACT_VERSION,
    generated_at: now,
    synthetic: synthetic === true,
    methodology: m ? {
      id: m.id ?? null, label: m.methodology_id && m.semver ? versionLabel(m) : null, semver: m.semver ?? null, parent: m.parent ?? null,
      parameters_hash: m.parameters_hash ?? null, document_hash: m.document_hash ?? null, author_role: m.author_role ?? null,
      datasets: (Array.isArray(m.datasets) ? m.datasets : []).map((d) => ({ name: d?.name ?? null, role: d?.role ?? null, content_hash: d?.content_hash ?? null, as_of: d?.as_of ?? null, rights: d?.rights?.status ?? null })),
      calibration_status: m.calibration?.status ?? null,
      limitations: Array.isArray(m.limitations) ? m.limitations : [],
    } : null,
    methodology_problems,
    evidence: evidenceOut,
    leakage: lk,
    drift: dr,
    admission: ad,
    claims: claimsOut,
    lint: lintClaims(texts),
    limitations: [...REPORT_LIMITATIONS, ...(synthetic === true ? ["Synthetic fixture: no real model, dataset or measurement is described."] : [])],
    provisional_until: PROVISIONAL_UNTIL,
  };
  const frozen = plainSnapshot(body, { maxNodes: 5000000 });
  return Object.freeze({ ...frozen, report_hash: digest(frozen) });
}

/** The body the report_hash covers: everything except report_hash and release_signature. */
export function reportBody(report) {
  const b = { ...report };
  delete b.report_hash;
  delete b.release_signature;
  return b;
}

/** Recompute the hash. [] = intact; ["report_hash_mismatch"] or ["report_invalid"]. */
export function verifyReport(report) {
  const s = trySnapshot(report, { maxNodes: 5000000 });
  if (!s.ok || !s.value || s.value.schema !== REPORT_SCHEMA || !HASH.test(s.value.report_hash ?? "")) return ["report_invalid"];
  return digest(reportBody(s.value)) === s.value.report_hash ? [] : ["report_hash_mismatch"];
}

/** Canonical bytes a release role signs: context line + report_hash. */
export const releaseSigningPayload = (report) => Buffer.from(`${SIGNING_CONTEXT}\n${report.report_hash}`, "utf8");

/** Report with a release signature attached (the hash does not cover it). */
export function attachReleaseSignature(report, signature) {
  return Object.freeze({ ...report, release_signature: plainSnapshot(signature) });
}

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function publicKeyOf(k) {
  if (typeof k !== "string") return null;
  try {
    if (k.includes("BEGIN PUBLIC KEY")) return createPublicKey(k);
    const raw = Buffer.from(k, "base64");
    if (raw.length !== 32) return null;
    return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
  } catch { return null; }
}

function signatureBlockers(report, { trusted_keys = {}, revocations = {} } = {}) {
  const sig = report.release_signature;
  if (!sig) return ["signature_missing"];
  const out = [];
  const rv = { key_ids: revocations.key_ids || [], signatures: revocations.signatures || [], report_hashes: revocations.report_hashes || [] };
  if (!SIGNATURE_ALGORITHMS.includes(sig.algorithm) || typeof sig.key_id !== "string" || typeof sig.signature !== "string" || !ROLE.test(sig.signer_role ?? "") || !ISO.test(sig.signed_at ?? "")) return ["signature_invalid"];
  if (rv.report_hashes.includes(report.report_hash)) out.push("report_revoked");
  if (rv.key_ids.includes(sig.key_id)) out.push("signature_key_revoked");
  if (rv.signatures.includes(sig.signature)) out.push("signature_revoked");
  if (sig.signer_role === report.methodology?.author_role) out.push("signer_is_author");
  const entry = Object.prototype.hasOwnProperty.call(trusted_keys, sig.key_id) ? trusted_keys[sig.key_id] : null;
  const key = publicKeyOf(entry?.public_key);
  if (!key) out.push("signature_key_untrusted");
  else {
    let ok = false;
    try { ok = edVerify(null, releaseSigningPayload(report), key, Buffer.from(sig.signature, "base64")); } catch { ok = false; }
    if (!ok) out.push("signature_invalid");
  }
  return out;
}

export function gatePolicyProblems(policy) {
  if (policy == null) return ["gate_policy_unset"];
  const p = [];
  if (!Array.isArray(policy.required_kinds) || !policy.required_kinds.length) p.push("required_kinds_missing");
  else for (const k of policy.required_kinds) if (!EVIDENCE_KINDS.includes(k)) p.push(`required_kind_unknown:${k}`);
  if (!INDEPENDENCE_LEVELS.includes(policy.required_independence)) p.push("required_independence_unknown");
  if (typeof policy.require_drift !== "boolean") p.push("require_drift_unset");
  return p;
}

function itemBlockers(e, kind, policy, authorRole) {
  const b = [];
  if (e.status !== "executed") return [`evidence_not_executed:${kind}`];
  if (!e.review) return [`evidence_unreviewed:${kind}`];
  if (rank(e.review.independence) < rank(policy.required_independence)) b.push(`independence_insufficient:${kind}`);
  if (e.review.reviewer_role === authorRole || e.review.reviewer_role === e.executor_role) b.push(`reviewer_not_independent:${kind}`);
  return b;
}

/**
 * qualificationGate(report, { policy, trusted_keys, revocations })
 *   policy: PROVISIONAL_GATE_POLICY or an owner's decision (required; unset → refused)
 *   trusted_keys: { <key_id>: { public_key: base64 raw Ed25519 key | SPKI PEM } }
 *   revocations: { key_ids: [], signatures: [], report_hashes: [] }
 * Returns { schema, qualified, blockers (sorted, unique), report_hash, policy_id }.
 * Fails closed: anything missing or unrecognised is a blocker.
 */
export function qualificationGate(report, { policy, trusted_keys = {}, revocations = {} } = {}) {
  const b = [];
  const result = (bl) => {
    const blockers = [...new Set(bl)].sort();
    return Object.freeze({ schema: GATE_SCHEMA, qualified: blockers.length === 0, blockers: Object.freeze(blockers), report_hash: report?.report_hash ?? null, policy_id: policy?.policy_id ?? null });
  };
  const pp = gatePolicyProblems(policy);
  if (pp.includes("gate_policy_unset")) b.push("gate_policy_unset");
  else if (pp.length) b.push("gate_policy_invalid");
  const v = verifyReport(report);
  if (v.length) return result([...b, ...v]);
  if (pp.length) return result(b);
  const r = report;
  const m = r.methodology;
  if (!m || r.methodology_problems.length) b.push(...(r.methodology_problems.length ? r.methodology_problems : ["methodology_missing"]).map((x) => `methodology_invalid:${x}`));
  if (!m?.limitations?.length) b.push("limitations_missing");
  for (const d of m?.datasets || []) if (d.rights !== "cleared") b.push(`rights_not_cleared:${d.name}`);
  if (m && !["executed", "not_applicable"].includes(m.calibration_status)) b.push("calibration_not_executed");

  // Leakage: required, intact and clean.
  if (!r.leakage) b.push("leakage_not_assessed");
  else if (!verifyLeakage(r.leakage)) b.push("leakage_record_tampered");
  else if (!r.leakage.clean) b.push(...r.leakage.findings.map((f) => `leakage_detected:${f.code}`));

  // Drift.
  if (!r.drift) { if (policy.require_drift) b.push("drift_not_assessed"); }
  else if (!verifyDrift(r.drift)) b.push("drift_record_tampered");
  else if (r.drift.valid !== true) b.push("drift_invalid");
  else b.push(...(r.drift.breached || []).map((x) => `drift_breached:${x}`));

  // Evidence.
  for (const e of r.evidence) {
    if (e.problems.length) b.push(`evidence_invalid:${e.ref ?? "?"}`);
    else if (e.status === "executed" && (e.measured.failed > 0 || e.review?.outcome === "failed")) b.push(`evidence_failed:${e.kind}`);
  }
  for (const kind of policy.required_kinds) {
    const items = r.evidence.filter((e) => e.kind === kind && !e.problems.length);
    if (!items.length) { b.push(`evidence_missing:${kind}`); continue; }
    const per = items.map((e) => itemBlockers(e, kind, policy, m?.author_role));
    if (per.some((x) => !x.length)) continue;
    b.push(...per.sort((x, y) => x.length - y.length || cmp(x.join(), y.join()))[0]);
  }

  // Claims and wording.
  for (const c of r.claims) if (c.problems.length) b.push("claim_without_measured_evidence");
  for (const h of r.lint) b.push(`claim_refused:${h.rule}`);

  // Independent knowledge admission of every dataset that fits, tunes or answers.
  const a = r.admission;
  if (!a) b.push("admission_missing");
  else {
    if (a.decision !== "admitted") b.push("admission_not_admitted");
    if (!ROLE.test(a.reviewer_role ?? "") || a.reviewer_role === m?.author_role) b.push("admission_reviewer_is_author");
    if (rank(a.independence) < rank(policy.required_independence)) b.push("admission_independence_insufficient");
    const covers = new Set(Array.isArray(a.covers) ? a.covers : []);
    for (const d of m?.datasets || []) if (SOURCE_ROLES.includes(d.role) && !covers.has(d.content_hash)) b.push(`admission_incomplete:${d.name}`);
  }

  b.push(...signatureBlockers(r, { trusted_keys, revocations }));
  return result(b);
}

/* ---------- promotion recommendation ---------- */

export const PROMOTION_BLOCKERS = Object.freeze(["model_invalid", "model_state_unknown", "state_not_promotable", "model_report_mismatch", "synthetic_report_for_real_model"]);
const FORWARD = Object.freeze({ draft: "shadow", shadow: "canary", canary: "active" });

/**
 * promote(model, report, gateOptions): a recommendation record only. No side
 * effects: it writes nothing, calls nothing and changes no lifecycle state.
 *   model: { version_id, state ∈ LIFECYCLE, parameters_hash, synthetic? }
 * recommendation is "open_change_control" only when the gate passes and the
 * model matches the report; otherwise "refused" with blockers.
 */
export function promote(model, report, gateOptions = {}) {
  const gate = qualificationGate(report, gateOptions);
  const b = [...gate.blockers];
  const s = trySnapshot(model);
  const mdl = s.ok && s.value && typeof s.value === "object" ? s.value : {};
  if (!s.ok) b.push("model_invalid");
  if (!LIFECYCLE.includes(mdl.state)) b.push("model_state_unknown");
  const to = FORWARD[mdl.state] ?? null;
  const edge = to ? `${mdl.state}>${to}` : null;
  if (LIFECYCLE.includes(mdl.state) && (!edge || !ALLOWED_EDGES.includes(edge))) b.push("state_not_promotable");
  if (mdl.parameters_hash !== report?.methodology?.parameters_hash) b.push("model_report_mismatch");
  if (report?.synthetic === true && mdl.synthetic !== true) b.push("synthetic_report_for_real_model");
  const blockers = [...new Set(b)].sort();
  const body = {
    schema: RECOMMENDATION_SCHEMA,
    recommendation: blockers.length ? "refused" : "open_change_control",
    model: { version_id: typeof mdl.version_id === "string" ? mdl.version_id : null, state: LIFECYCLE.includes(mdl.state) ? mdl.state : null, synthetic: mdl.synthetic === true },
    proposed_edge: blockers.length ? null : edge,
    report_hash: report?.report_hash ?? null,
    methodology_id: report?.methodology?.id ?? null,
    gate_passed: gate.qualified,
    blockers,
    change_control: "#185",
    side_effects: "none",
    at: typeof report?.generated_at === "string" ? report.generated_at : null,
  };
  return Object.freeze({ ...body, recommendation_hash: digest(body) });
}
