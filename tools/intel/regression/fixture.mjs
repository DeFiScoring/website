/* Regression fixtures from reproducible historical failures (INT-040, #1108).
 *
 * Internal engineering-intelligence tooling only; never customer-facing and
 * never deployed. A fixture is a small JSON record that names a real failure in
 * this repository's history, the revision where it fails and the revision that
 * fixed it, a minimal sanitized input, a probe that exercises the subject code,
 * and an expected output derived independently of the fix (from the issue text,
 * an owner decision or a contract document, never by running the fixed code).
 *
 * This module validates records and computes their content-derived id. It does
 * no I/O beyond what the caller passes in. The replay runner is replay.mjs.
 * Contract: tools/intel/contracts/regression-fixture.v1.json.
 */
import { createHash } from "node:crypto";

export const FIXTURE_SCHEMA = "intel.regression-fixture/1";
export const ID_PREFIX = "rf1:";

// Declared reproducibility. The replay verdict is computed, never declared.
export const REPRODUCIBILITY = Object.freeze(["reproducible", "pending", "open"]);
// Why a case cannot be replayed offline. A pending fixture is never a pass.
export const PENDING_REASONS = Object.freeze([
  "requires_external_service", // a live third-party or hosted system is part of the failure
  "requires_production",       // only production data or bindings show it
  "revision_unavailable",      // a revision is not in the local history
  "nondeterministic",          // the failure depends on timing or ordering not controllable offline
]);
// Where an expected output came from. "fixed_code" is deliberately absent.
export const EXPECTED_SOURCES = Object.freeze(["issue_text", "owner_decision", "contract_doc", "specification"]);
// Knowledge state. Nothing in this module admits knowledge (INT-025, #1093).
export const KNOWLEDGE_STATES = Object.freeze(["knowledge-candidate"]);

const SHA40 = /^[0-9a-f]{40}$/;
const FP = /^fp1:[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{2,63}$/;
const REL = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]{1,200}$/;
const PROBE = /^tools\/intel\/regression\/probes\/[a-z0-9-]+\.mjs$/;
const ISSUE_REF = /^#[0-9]{1,6}$/;
const CTRL = /[\u0000-\u001f\u007f-\u009f]/;

const TOP = ["schema", "id", "slug", "title", "knowledge_state", "failure", "revisions", "reproducibility", "subject", "input", "expected", "provenance", "sanitization"];

/** Canonical JSON: sorted keys, no whitespace. Arrays keep their order. */
export function canonicalJson(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

export const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

/** The id covers the record content that decides the verdict, including the
 * probe's SHA-256 (subject.probe_sha256), so editing the record or the probe in
 * place without recomputing the id is detected. It is an unkeyed content hash:
 * it detects accidental or partial edits, not a deliberate forgery that
 * recomputes it; tamper resistance belongs to signed admission (INT-025). */
export function fixtureId(f) {
  const basis = {
    schema: f.schema, slug: f.slug, revisions: f.revisions, reproducibility: f.reproducibility,
    subject: f.subject, input: f.input, expected_output: f.expected?.output,
  };
  return ID_PREFIX + sha256Hex(canonicalJson(basis));
}

function plain(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o) &&
    (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
}
function str(v, max = 2000) { return typeof v === "string" && v.length > 0 && v.length <= max && !CTRL.test(v); }
function onlyKeys(o, allowed, where, out) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) out.push(`${where}: unknown field ${k}`);
}

/** Returns a list of problems; empty means valid. Messages never echo record values. */
export function validateFixture(f) {
  const p = [];
  if (!plain(f)) return ["fixture: not a plain object"];
  onlyKeys(f, TOP, "fixture", p);
  for (const k of TOP) if (!(k in f)) p.push(`fixture: missing ${k}`);
  if (p.length) return p;

  if (f.schema !== FIXTURE_SCHEMA) p.push("schema: unknown version");
  if (typeof f.slug !== "string" || !SLUG.test(f.slug)) p.push("slug: malformed");
  if (!str(f.title, 200)) p.push("title: malformed");
  if (!KNOWLEDGE_STATES.includes(f.knowledge_state)) p.push("knowledge_state: must be knowledge-candidate (admission is INT-025)");

  // failure
  if (!plain(f.failure)) p.push("failure: not an object");
  else {
    onlyKeys(f.failure, ["summary", "issues", "fingerprint", "fingerprint_note"], "failure", p);
    if (!str(f.failure.summary)) p.push("failure.summary: malformed");
    if (!Array.isArray(f.failure.issues) || !f.failure.issues.length || !f.failure.issues.every((i) => typeof i === "string" && ISSUE_REF.test(i))) p.push("failure.issues: need at least one #n reference");
    if (f.failure.fingerprint !== null && !(typeof f.failure.fingerprint === "string" && FP.test(f.failure.fingerprint))) p.push("failure.fingerprint: must be fp1:<64 hex> or null");
    if (f.failure.fingerprint === null && !str(f.failure.fingerprint_note, 300)) p.push("failure.fingerprint_note: required when fingerprint is null");
  }

  // revisions and reproducibility
  const r = f.revisions;
  if (!plain(r)) p.push("revisions: not an object");
  else {
    onlyKeys(r, ["failing", "fixing", "failing_basis"], "revisions", p);
    if (typeof r.failing !== "string" || !SHA40.test(r.failing)) p.push("revisions.failing: must be a full 40-hex commit");
    if (r.fixing !== null && (typeof r.fixing !== "string" || !SHA40.test(r.fixing))) p.push("revisions.fixing: must be a full 40-hex commit or null");
    if (r.fixing && r.fixing === r.failing) p.push("revisions: failing and fixing are the same commit");
    if (!str(r.failing_basis, 300)) p.push("revisions.failing_basis: say how the failing revision was chosen");
  }
  const rep = f.reproducibility;
  if (!plain(rep)) p.push("reproducibility: not an object");
  else {
    onlyKeys(rep, ["declared", "pending_reason", "note"], "reproducibility", p);
    if (!REPRODUCIBILITY.includes(rep.declared)) p.push("reproducibility.declared: unknown");
    if (rep.declared === "pending" && !PENDING_REASONS.includes(rep.pending_reason)) p.push("reproducibility.pending_reason: required for pending");
    if (rep.declared !== "pending" && rep.pending_reason != null) p.push("reproducibility.pending_reason: only for pending");
    if (rep.declared === "reproducible" && plain(r) && r.fixing === null) p.push("reproducibility: reproducible needs a fixing revision");
    if (rep.declared === "open" && plain(r) && r.fixing !== null) p.push("reproducibility: open means no fixing revision yet");
    if (rep.note != null && !str(rep.note, 600)) p.push("reproducibility.note: malformed");
  }

  // subject
  const s = f.subject;
  if (!plain(s)) p.push("subject: not an object");
  else {
    onlyKeys(s, ["paths", "tree_paths", "probe", "probe_sha256"], "subject", p);
    if (!Array.isArray(s.paths) || !s.paths.length || !s.paths.every((x) => typeof x === "string" && REL.test(x))) p.push("subject.paths: need relative paths");
    if (!Array.isArray(s.tree_paths) || !s.tree_paths.length || !s.tree_paths.every((x) => typeof x === "string" && REL.test(x))) p.push("subject.tree_paths: need relative paths");
    else if (Array.isArray(s.paths) && !s.paths.every((x) => s.tree_paths.some((t) => x === t || x.startsWith(t.replace(/\/?$/, "/"))))) p.push("subject.tree_paths: must cover every subject path");
    if (typeof s.probe !== "string" || !PROBE.test(s.probe)) p.push("subject.probe: must be tools/intel/regression/probes/<name>.mjs");
    if (typeof s.probe_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(s.probe_sha256)) p.push("subject.probe_sha256: SHA-256 of the probe file");
  }

  // input / expected
  try { canonicalJson(f.input); } catch { p.push("input: not JSON"); }
  const e = f.expected;
  if (!plain(e)) p.push("expected: not an object");
  else {
    onlyKeys(e, ["output", "derived_from", "source_refs", "rationale", "derived_by"], "expected", p);
    if (!("output" in e)) p.push("expected.output: missing");
    else try { canonicalJson(e.output); } catch { p.push("expected.output: not JSON"); }
    if (!EXPECTED_SOURCES.includes(e.derived_from)) p.push("expected.derived_from: must be an independent source (issue_text, owner_decision, contract_doc, specification)");
    if (!Array.isArray(e.source_refs) || !e.source_refs.length || !e.source_refs.every((x) => str(x, 300))) p.push("expected.source_refs: need at least one");
    if (!str(e.rationale, 1200)) p.push("expected.rationale: malformed");
    if (!str(e.derived_by, 80)) p.push("expected.derived_by: malformed");
  }

  // provenance / sanitization
  const pv = f.provenance;
  if (!plain(pv)) p.push("provenance: not an object");
  else {
    onlyKeys(pv, ["recorded_by", "recorded_at", "audited_commit", "source_refs"], "provenance", p);
    if (!str(pv.recorded_by, 80)) p.push("provenance.recorded_by: malformed");
    const t = typeof pv.recorded_at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(pv.recorded_at) ? Date.parse(pv.recorded_at) : NaN;
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) + "Z" !== pv.recorded_at) p.push("provenance.recorded_at: must be an ISO UTC second");
    if (typeof pv.audited_commit !== "string" || !SHA40.test(pv.audited_commit)) p.push("provenance.audited_commit: must be a full commit");
    if (!Array.isArray(pv.source_refs) || !pv.source_refs.every((x) => str(x, 300))) p.push("provenance.source_refs: malformed");
  }
  const sz = f.sanitization;
  if (!plain(sz)) p.push("sanitization: not an object");
  else {
    onlyKeys(sz, ["production_data", "secrets", "personal_data", "note"], "sanitization", p);
    if (sz.production_data !== false || sz.secrets !== false || sz.personal_data !== false) p.push("sanitization: production_data, secrets and personal_data must all be false");
    if (!str(sz.note, 600)) p.push("sanitization.note: malformed");
  }

  if (!p.length && f.id !== fixtureId(f)) p.push("id: does not match the content (edited or forged)");
  return p;
}

/** Verdict from observed outputs. Pure: replay.mjs supplies the observations. */
export const VERDICTS = Object.freeze({
  REPRODUCED: "reproduced",          // fails at failing, passes at fixing
  OPEN: "open",                      // fails at failing; no fix recorded yet
  PENDING: "pending",                // declared not reproducible offline; not run, never a pass
  NOT_REPRODUCED: "not_reproduced",  // the failing revision already gives the expected output
  FIX_NOT_VERIFIED: "fix_not_verified", // the fixing revision does not give the expected output
  REGRESSED_AT_HEAD: "regressed_at_head", // fixed once, wrong again at the checked revision
  INVALID: "invalid",                // the record or a revision is unusable
});

export function verdictFor(f, obs) {
  const want = canonicalJson(f.expected.output);
  const same = (o) => o && o.ok === true && canonicalJson(o.output) === want;
  if (f.reproducibility.declared === "pending") return { verdict: VERDICTS.PENDING, reason: f.reproducibility.pending_reason };
  if (obs.probe_changed) return { verdict: VERDICTS.INVALID, reason: "probe_changed_since_recorded" };
  if (!obs.failing || obs.failing.error_kind === "revision_unavailable") return { verdict: VERDICTS.INVALID, reason: "failing_revision_unavailable" };
  // The failure must be observed as a genuine probe output. A crash, timeout,
  // network attempt, missing tree path or failed extraction at the failing
  // revision proves nothing about the defect, so it never counts as reproducing it.
  if (obs.failing.ok !== true) return { verdict: VERDICTS.INVALID, reason: `failing_observation_${obs.failing.error_kind || "failed"}` };
  if (same(obs.failing)) return { verdict: VERDICTS.NOT_REPRODUCED, reason: "failing_revision_matches_expected" };
  if (obs.head && obs.head.ok !== true) return { verdict: VERDICTS.INVALID, reason: `head_observation_${obs.head.error_kind || "failed"}` };
  if (f.reproducibility.declared === "open") {
    if (obs.head && same(obs.head)) return { verdict: VERDICTS.OPEN, reason: "fixed_at_head_without_recorded_fix", fixed_at_head: true };
    return { verdict: VERDICTS.OPEN, reason: "fails_at_failing_no_fix_recorded", fixed_at_head: false };
  }
  if (!obs.fixing || obs.fixing.error_kind === "revision_unavailable") return { verdict: VERDICTS.INVALID, reason: "fixing_revision_unavailable" };
  if (!same(obs.fixing)) return { verdict: VERDICTS.FIX_NOT_VERIFIED, reason: obs.fixing.ok === true ? "fixing_revision_differs_from_expected" : `fixing_observation_${obs.fixing.error_kind || "failed"}` };
  // The fix is the change made by the fixing revision: its first parent, a
  // descendant of the failing revision, must still be wrong. Without this, any
  // later commit, or an earlier one, could be recorded as the fix.
  if (obs.order !== "after") return { verdict: VERDICTS.INVALID, reason: obs.order === "not_after" ? "fixing_not_after_failing" : "revision_order_unknown" };
  if (!obs.parent || obs.parent.error_kind === "revision_unavailable") return { verdict: VERDICTS.INVALID, reason: "fixing_parent_unavailable" };
  if (same(obs.parent)) return { verdict: VERDICTS.FIX_NOT_VERIFIED, reason: "already_fixed_before_fixing_revision" };
  // A fixing revision that only changes tests moved the expectation, not the defect.
  if (obs.fix_changes_subject !== true) return { verdict: VERDICTS.INVALID, reason: "fix_changes_no_subject_code" };
  if (obs.head && !same(obs.head)) return { verdict: VERDICTS.REGRESSED_AT_HEAD, reason: "head_differs_from_expected" };
  return { verdict: VERDICTS.REPRODUCED, reason: "fails_before_fix_passes_after" };
}
