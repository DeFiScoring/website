// Normalised failure fingerprints over INT-007 CI records (INT-037, #1105).
//
// Input: CI intelligence artifacts in the `ci-intel/*/1` JSONL format of
// INT-007 (tools/intel/ci/schema.mjs). Each artifact is validated strictly
// first; an artifact that fails validation contributes nothing.
//
// For every `failure` record the library derives
//
//   basis        { test_key, assertion_key, kind, message }
//                test_key and assertion_key are INT-007's cross-run keys
//                (repository + source path + suite, and test key + assertion
//                name + occurrence); message is the failure message with
//                run-specific noise replaced by placeholders
//   fingerprint  64 hex digits: SHA-256 over the algorithm name and the basis.
//                It fits the `fingerprint` field INT-007 reserves on failure
//                records (null until now).
//
// and an occurrence: where the failure was seen (repository, run, attempt,
// commit, event, source trust, job, test and assertion record ids). The
// occurrence id is the INT-007 failure record id, which is derived from the
// run, attempt, job, test, assertion, kind and ordinal, so
//
//   - the same failure seen again (another run, another attempt, a retry)
//     has the same fingerprint and a new occurrence: it deduplicates into
//     one group;
//   - the same artifact ingested twice adds nothing (same occurrence ids);
//   - a different suite, test file, assertion, kind or normalised message
//     has a different fingerprint: distinct failures stay distinct.
//
// What it refuses, never guesses:
//   - an artifact that INT-007 validation rejects (whole artifact);
//   - a failure whose message looks like it still carries a credential
//     (redaction is INT-015's job, #1083; this library asks its detectors and
//     refuses, it does not redact, and never hashes the text);
//   - a failure that cites an assertion whose outcome is not "failed";
//   - a second occurrence with the same id but a different basis (a replayed
//     or tampered artifact), and a fingerprint whose basis differs from the
//     group's (a collision): both are reported, neither is merged.
//
// No root cause is inferred here; INT-038 (#1106) links fingerprints to
// confirmed causes. Pure: no I/O, no clock, no network.
//
// Status: provisional, like the INT-007 records it reads (see
// docs/intel/failure-intelligence.md).
import { createHash } from "node:crypto";
import { validateArtifact, FAMILY } from "../ci/schema.mjs";
import { classifyText } from "./redaction.js";

export const ALGORITHM = "ffp/1";
export const STATUS = "provisional";
export const CONTRACT_ID = "intel.failure-fingerprint.v1";

// Run-specific noise. These rules are the INT-010 `NOISE` list
// (tools/intel/lib/failures.mjs), so that both fingerprints normalise a message
// the same way. It is a copy on purpose: a change there must not change ffp/1
// silently, and the suite fails when the two differ. Each rule is
// narrow on purpose: plain numbers are kept, because "expected 3" and
// "expected 4" are different failures.
export const NOISE = Object.freeze([
  ["time", /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<time>"],
  ["clock", /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>"],
  ["duration", /\b\d+(?:\.\d+)?\s?(?:ms|µs|ns|s|sec|secs|seconds|min|mins|minutes)\b/g, "<duration>"],
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  ["sha", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, "<sha>"],
  ["run-url", /\/actions\/runs\/\d+(?:\/(?:job|attempts)\/\d+)*/g, "/actions/runs/<id>"],
  ["tmp-path", /(?:\/tmp|\/var\/folders|\/home\/runner\/work\/_temp)\/[^\s'":)]+/g, "<tmp>"],
  ["port", /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b/g, "$1:<port>"],
]);

// Shapes that mean a message was not sanitised. Not a redactor: a match makes
// the failure refused, so a secret is neither stored nor hashed. Redaction
// markers of the form [REDACTED:<label>] (INT-010, INT-015) are fine.
export const CREDENTIAL_SHAPES = Object.freeze([
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
  ["aws-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["gitlab-token", /\bgl(?:pat|dt|rt|cbt|ptt|ft|soat|oas|agent|imt)-[A-Za-z0-9_.-]{20,}/],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ["url-credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  ["bearer", /\b(?:Bearer|Basic)\s+(?!\[REDACTED:)[A-Za-z0-9._~+/=-]{12,}/i],
  ["assignment", /\b[A-Za-z0-9_]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key)[A-Za-z0-9_]*\s*[:=]\s*["']?(?!\[REDACTED:)[^\s"',;]{4,}/i],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
]);

/** Message with run-specific noise replaced and whitespace collapsed. */
export function normalizeMessage(message) {
  if (message == null) return "";
  let m = String(message);
  for (const [, re, to] of NOISE) m = m.replace(re, to);
  return m.replace(/\s+/g, " ").trim();
}

/** Labels of the credential shapes found in `message` (empty when clean). */
export function credentialShapes(message) {
  const s = String(message ?? "");
  return CREDENTIAL_SHAPES.filter(([, re]) => re.test(s)).map(([label]) => label);
}

// INT-015's entropy guess is waived: it takes ordinary names for secrets.
const NOT_ENTROPY = [{ detector: "high_entropy", path: "text" }];
/**
 * What makes a new text unsafe to store: the shapes above, or anything
 * INT-015's detectors would redact (Stripe, Google and npm keys, quoted
 * passwords, public IP addresses). Text already in a ledger is judged by
 * credentialShapes() only, so a new detector cannot make an old ledger unreadable.
 */
export function unsafeText(text) {
  const found = classifyText(String(text ?? ""), { allow: NOT_ENTROPY }).findings.filter((f) => f.action === "redact").map((f) => f.detector);
  return [...new Set([...credentialShapes(text), ...found])];
}

// Messages that do not say why something failed: none, an exit code, or a text
// that the emitter withheld (../ci/safe-text.mjs).
const NO_REASON = /^(?:exit code -?\d+|Process completed with exit code \d+\.?)?$/;
const WITHHELD = /^\((?:text|name) withheld: /;
/**
 * True when equal bases are one failure. A failed assertion is named by its
 * key. A suite-level failure has only its message, so when that says nothing,
 * equal fingerprints group the runs but do not show one cause. The place of a
 * withheld check in its suite is not a name either.
 */
export const identifiesFailure = (basis) => !WITHHELD.test(basis.message) && (basis.assertion_key !== null || !NO_REASON.test(basis.message));

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));

/** The basis of a failure: only cross-run identities and the normalised message. */
export function basisOf({ test_key, assertion_key = null, kind, message }) {
  return { test_key, assertion_key: assertion_key ?? null, kind, message: normalizeMessage(message) };
}

/** 64-hex SHA-256 over the algorithm and the basis. */
export function fingerprintOf(basis) {
  const b = basisOf(basis);
  return createHash("sha256").update(canon([FAMILY, ALGORITHM, b.test_key, b.assertion_key, b.kind, b.message])).digest("hex");
}

/**
 * Reads one INT-007 artifact. Returns
 *   { ok, errors, occurrences: [...], refused: [{ failure, code, labels? }] }
 * `errors` are INT-007 validation errors (line, code, field; never a value).
 * When the artifact is invalid, occurrences and refused are empty.
 */
export function readArtifact(text) {
  const v = validateArtifact(text);
  if (!v.ok) return { ok: false, errors: v.errors, occurrences: [], refused: [] };
  const byId = new Map();
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const raw of lines) { const r = JSON.parse(raw); byId.set(r.id, r); }
  const kindOf = (r) => r.schema.split("/")[1];
  const occurrences = [], refused = [];
  for (const r of byId.values()) {
    if (kindOf(r) !== "failure") continue;
    const test = byId.get(r.test), job = byId.get(test.job), att = byId.get(job.attempt), run = byId.get(att.run);
    const prv = byId.get(r.provenance);
    const asr = r.assertion ? byId.get(r.assertion) : null;
    if (asr && asr.outcome !== "failed") { refused.push({ failure: r.id, code: "assertion_not_failed" }); continue; }
    const labels = unsafeText(r.message);
    if (labels.length) { refused.push({ failure: r.id, code: "message_unsanitized", labels }); continue; }
    const basis = basisOf({ test_key: test.key, assertion_key: asr ? asr.key : null, kind: r.kind, message: r.message });
    occurrences.push({
      occurrence: r.id,
      fingerprint: fingerprintOf(basis),
      algorithm: ALGORITHM,
      basis,
      where: {
        repository: run.repository, run_id: run.run_id, attempt: att.attempt, commit: run.commit, event: run.event,
        source_trust: prv.source_trust, workflow: run.workflow, job: job.name, attempt_conclusion: att.conclusion,
      },
      test: { id: test.id, key: test.key, suite: test.suite, source_path: test.source_path },
      assertion: asr ? { id: asr.id, key: asr.key, name: asr.name, occurrence: asr.occurrence, source_line: asr.source_line, source_line_status: asr.source_line_status } : null,
    });
  }
  return { ok: true, errors: [], occurrences, refused };
}

/**
 * Returns the artifact text with each failure's `fingerprint` filled in. The
 * result is still a valid INT-007 artifact (fingerprint is not an id input).
 * Refused failures keep `fingerprint: null`.
 */
export function annotateArtifact(text) {
  const r = readArtifact(text);
  if (!r.ok) return { ok: false, errors: r.errors, text: null };
  const fp = new Map(r.occurrences.map((o) => [o.occurrence, o.fingerprint]));
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const out = lines.map((raw) => {
    const rec = JSON.parse(raw);
    if (!fp.has(rec.id)) return raw;
    return JSON.stringify({ ...rec, fingerprint: fp.get(rec.id) });
  });
  return { ok: true, errors: [], text: out.join("\n") + "\n", refused: r.refused };
}

const sameBasis = (a, b) => canon(a) === canon(b);
const ord = (o) => `${o.where.repository}\u0000${o.where.run_id.padStart(20, "0")}\u0000${String(o.where.attempt).padStart(4, "0")}\u0000${o.occurrence}`;

/**
 * An in-memory catalogue of failure groups. `add` is idempotent per
 * occurrence; groups() is deterministic whatever the order of adds.
 */
export class FailureCatalogue {
  constructor() { this.byOccurrence = new Map(); this.byFingerprint = new Map(); this.conflicts = []; this.refused = []; }

  /** Adds one artifact. Returns counts and the reasons for anything not added. */
  add(text) {
    const r = readArtifact(text);
    if (!r.ok) return { ok: false, added: 0, duplicates: 0, refused: [], conflicts: [], errors: r.errors };
    let added = 0, duplicates = 0;
    const conflicts = [];
    for (const o of r.occurrences) {
      const prior = this.byOccurrence.get(o.occurrence);
      if (prior) {
        if (prior.fingerprint === o.fingerprint && sameBasis(prior.basis, o.basis)) { duplicates++; continue; }
        conflicts.push({ occurrence: o.occurrence, code: "occurrence_conflict" });
        continue;
      }
      const group = this.byFingerprint.get(o.fingerprint);
      if (group && !sameBasis(group.basis, o.basis)) { conflicts.push({ occurrence: o.occurrence, code: "fingerprint_collision" }); continue; }
      if (!group) this.byFingerprint.set(o.fingerprint, { fingerprint: o.fingerprint, algorithm: ALGORITHM, basis: o.basis, occurrences: new Map() });
      this.byFingerprint.get(o.fingerprint).occurrences.set(o.occurrence, o);
      this.byOccurrence.set(o.occurrence, o);
      added++;
    }
    this.conflicts.push(...conflicts);
    this.refused.push(...r.refused);
    return { ok: true, added, duplicates, refused: r.refused, conflicts, errors: [] };
  }

  /** Groups, one per fingerprint, sorted by fingerprint; occurrences sorted by run, attempt, id. */
  groups() {
    return [...this.byFingerprint.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1)).map((g) => {
      const occ = [...g.occurrences.values()].sort((a, b) => (ord(a) < ord(b) ? -1 : 1));
      const runs = new Set(occ.map((o) => `${o.where.repository}#${o.where.run_id}`));
      return {
        fingerprint: g.fingerprint, algorithm: g.algorithm, basis: g.basis,
        suite: occ[0].test.suite, source_path: occ[0].test.source_path, assertion: occ[0].assertion ? occ[0].assertion.name : null,
        count: occ.length, runs: runs.size,
        retried_in_run: occ.length > runs.size,
        commits: [...new Set(occ.map((o) => o.where.commit))].sort(),
        trust: {
          trusted: occ.filter((o) => o.where.source_trust === "trusted-default-branch").length,
          untrusted: occ.filter((o) => o.where.source_trust.startsWith("untrusted")).length,
          local: occ.filter((o) => o.where.source_trust === "local").length,
        },
        occurrences: occ.map((o) => ({ occurrence: o.occurrence, ...o.where, test: o.test.id, assertion: o.assertion ? o.assertion.id : null })),
        root_cause: null,
      };
    });
  }

  /** One group by fingerprint, or null. */
  group(fingerprint) { return this.groups().find((g) => g.fingerprint === fingerprint) ?? null; }
}

/** The machine-readable contract (tools/intel/contracts/failure-fingerprint.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/lib/failure-fingerprint.mjs describe(); do not edit by hand. INT-037 (#1105).",
    id: CONTRACT_ID,
    status: STATUS,
    algorithm: ALGORITHM,
    input: { contract: "intel.ci-records.v1", family: FAMILY, kinds_read: ["provenance", "run", "attempt", "job", "test", "assertion", "failure"] },
    fingerprint: {
      format: "64 lowercase hex digits (SHA-256); fits ci-intel/failure/1 `fingerprint`",
      hashed: ["ci-intel", ALGORITHM, "basis.test_key", "basis.assertion_key", "basis.kind", "basis.message"],
      excluded: ["run_id", "attempt", "commit", "job", "ordinal", "times", "record ids", "provenance"],
    },
    basis: {
      test_key: "INT-007 test key tk_…: repository, source path, suite",
      assertion_key: "INT-007 assertion key ak_… or null for a suite-level failure",
      kind: "INT-007 failure kind",
      message: "failure message after NOISE normalisation",
    },
    noise_rules: NOISE.map(([label, , to]) => ({ label, placeholder: to })),
    identifies_failure: "false for a withheld text, and for a suite-level failure whose message is empty or only an exit code: such a fingerprint groups runs but cannot carry a cause (INT-038 failure_not_identified)",
    refused_codes: ["assertion_not_failed", "message_unsanitized"],
    conflict_codes: ["occurrence_conflict", "fingerprint_collision"],
    occurrence_id: "the INT-007 failure record id (derived from run, attempt, job, test, assertion, kind, ordinal)",
    group_fields: ["fingerprint", "algorithm", "basis", "suite", "source_path", "assertion", "count", "runs", "retried_in_run", "commits", "trust", "occurrences", "root_cause"],
    root_cause: "always null here; INT-038 (#1106) links confirmed causes",
  };
}
