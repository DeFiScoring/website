import { assembleContext } from './context.js';
import { ALGORITHM, readArtifact } from './failure-fingerprint.mjs';
import { parseUnambiguous } from './unambiguous-json.js';

export const SPECIALIST_VERSION = 'intel-ci-debugging-repair-specialist/1';
export const MEMORY_VERSION = 'intel-ci-repair-memory/1';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX = /^[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SUMMARY = /^[A-Za-z0-9][A-Za-z0-9 .,()/_'-]{0,219}$/;
const FAILED_REASONS = ['assertion_still_failed', 'new_regression', 'validation_inconclusive'];
const MAX_PATHS = 64;
const MAX_RECORD_CHARS = 32_768;

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = (code) => ({ version: SPECIALIST_VERSION, status: 'refused', code });
function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function utcTime(value) {
  if (!matches(UTC, value)) return NaN;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return NaN;
  const iso = new Date(timestamp).toISOString();
  return value === iso || value === iso.replace(/\.000Z$/, 'Z') ? timestamp : NaN;
}

const isPath = (path) => matches(PATH, path) && path.length <= 256;
function isScope(paths) {
  return Array.isArray(paths) && paths.length >= 1 && paths.length <= MAX_PATHS
    && [...paths].every(isPath) && new Set(paths).size === paths.length;
}

function readFailure(text, occurrenceId) {
  if (typeof text !== 'string' || !matches(ID, occurrenceId)) return null;
  const artifact = readArtifact(text);
  if (!artifact.ok) return null;
  const occurrence = artifact.occurrences.find(({ occurrence }) => occurrence === occurrenceId);
  if (!occurrence || occurrence.where.attempt_conclusion !== 'failure') return null;

  // INT-037 exposes the normalized fingerprint; the validated INT-007 records
  // retain the observation timestamp and the parent attempt's finish time.
  const rows = new Map(text.trimEnd().split('\n').map((line) => {
    const row = JSON.parse(line);
    return [row.id, row];
  }));
  const failure = rows.get(occurrenceId);
  const test = rows.get(failure.test);
  const job = rows.get(test.job);
  const attempt = rows.get(job.attempt);
  const observed_at = rows.get(failure.provenance).produced_at;
  const observed = utcTime(observed_at);
  const finished = utcTime(attempt.finished_at);
  if (!Number.isFinite(observed) || !Number.isFinite(finished) || finished > observed) return null;
  const { fingerprint, where } = occurrence;
  return {
    occurrence: occurrenceId, fingerprint, algorithm: ALGORITHM, observed_at,
    revision: where.commit, test_path: occurrence.test.source_path,
  };
}

function visibleMemory(record, failure, scope, availableAt, heldout) {
  if (!record || record.class !== 'admitted-knowledge' || record.state !== 'admitted'
    || record.split === 'heldout' || record.may_retrieve === false
    || (record.eval_holdout !== undefined && record.eval_holdout !== false)
    || !matches(ID, record.record_id) || heldout.has(record.record_id) || heldout.has(record.digest)
    || typeof record.text !== 'string' || record.text.length > MAX_RECORD_CHARS || /\r(?!\n)/.test(record.text)
    || typeof record.digest !== 'string' || !isObject(record.provenance)
    || typeof record.provenance.commit !== 'string' || typeof record.provenance.path !== 'string'
    || !Number.isSafeInteger(record.provenance.line_start) || !Number.isSafeInteger(record.provenance.line_end)) return null;

  let memory;
  try { memory = parseUnambiguous(record.text); } catch { return null; }
  if (!hasFields(memory, ['schema', 'synthetic', 'fingerprint', 'time', 'recorded_at', 'revision', 'paths', 'summary', 'verification'])
    || memory.schema !== MEMORY_VERSION || memory.synthetic !== true || !matches(HEX, memory.fingerprint)
    || memory.fingerprint !== failure.fingerprint || !matches(REVISION, memory.revision)
    || !isScope(memory.paths) || !memory.paths.every((path) => scope.has(path))
    || !matches(SUMMARY, memory.summary)) return null;

  const { verification } = memory;
  if (!hasFields(verification, ['outcome', 'at', 'test_path', 'check_id', 'reason'])
    || !['passed', 'failed'].includes(verification.outcome) || !matches(ID, verification.check_id)
    || verification.test_path !== failure.test_path
    || (verification.outcome === 'passed' ? verification.reason !== null : !FAILED_REASONS.includes(verification.reason))) return null;

  const time = utcTime(memory.time);
  const verified = utcTime(verification.at);
  const recorded = utcTime(memory.recorded_at);
  if (!(time <= verified && verified <= recorded && recorded <= availableAt)) return null;
  return { memory, recorded };
}

/** Propose one earlier verified repair for a synthetic CI failure, without executing it. */
export function reviewCiFailure(input) {
  const { synthetic, failure_artifact, occurrence_id, cutoff, generation, allowed_paths,
    budget_tokens, rights, heldout = new Set() } = input ?? {};
  if (synthetic !== true || !(heldout instanceof Set)) return refuse('invalid_request');
  if (!isScope(allowed_paths)) return refuse('invalid_scope');
  const cutoffTime = utcTime(cutoff);
  if (!Number.isFinite(cutoffTime)) return refuse('invalid_cutoff');
  if (!Number.isSafeInteger(budget_tokens) || budget_tokens < 1) return refuse('invalid_budget');
  if (!Array.isArray(generation?.records)
    || (generation.revoked !== undefined && typeof generation.revoked !== 'boolean')
    || (generation.revocations !== undefined && (!Array.isArray(generation.revocations)
      || [...generation.revocations].some((ref) => typeof ref !== 'string' || !ref)))) return refuse('invalid_generation');
  if (generation.verified !== true) return refuse('generation_unverified');
  if (generation.revoked === true) return refuse('generation_revoked');
  const available = utcTime(generation.available_at);
  if (!Number.isFinite(available)) return refuse('invalid_generation_time');
  if (available >= cutoffTime) return refuse('generation_not_historical');

  const failure = readFailure(failure_artifact, occurrence_id);
  if (!failure || !isPath(failure.test_path)) return refuse('invalid_failure');
  if (utcTime(failure.observed_at) > cutoffTime) return refuse('failure_after_cutoff');

  const scope = new Set(allowed_paths);
  const revoked = new Set(generation.revocations);
  const eligible = new Map();
  const records = [];
  for (const record of generation.records) {
    if (!record || revoked.has(record.record_id) || revoked.has(record.digest)) continue;
    const entry = visibleMemory(record, failure, scope, available, heldout);
    if (!entry) continue;
    if (eligible.has(record.record_id)) return refuse('ambiguous_evidence');
    eligible.set(record.record_id, entry);
    records.push(Object.freeze({ ...record, provenance: Object.freeze({ ...record.provenance }) }));
  }

  // An evidence batch with a tight budget must not hide a failed attempt
  // while allowing its paired positive record to support a proposal.
  const context = assembleContext({
    query: 'review_ci_failure', hits: records.map(({ record_id }) => ({ record_id, score: 1 })),
    generation: { ...generation, records }, budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return refuse(context.code);
  if (context.citations.some(({ truncated }) => truncated) || context.excluded.some(({ reason }) => reason === 'over_budget')) {
    return refuse('insufficient_evidence_budget');
  }
  const admitted = context.citations.map((citation) => ({ ...eligible.get(citation.record_id), citation }))
    .sort((a, b) => b.recorded - a.recorded || a.citation.record_id.localeCompare(b.citation.record_id));
  const unsuccessful = admitted.filter(({ memory }) => memory.verification.outcome === 'failed');
  const failedRevisions = new Set(unsuccessful.map(({ memory }) => memory.revision));
  const repair = admitted.find(({ memory }) => memory.verification.outcome === 'passed'
    && memory.revision !== failure.revision && !failedRevisions.has(memory.revision));

  return {
    version: SPECIALIST_VERSION, status: repair ? 'repair_proposed' : 'no_verified_repair', cutoff, failure,
    generation_id: context.generation_id, manifest_sha256: context.manifest_sha256, generation_available_at: generation.available_at,
    proposal: repair ? summarize(repair) : null,
    unsuccessful_attempts: unsuccessful.map(summarize),
  };
}

function summarize({ memory, citation }) {
  return {
    revision: memory.revision, time: memory.time, recorded_at: memory.recorded_at, paths: memory.paths,
    summary: memory.summary, verification: memory.verification, citation,
  };
}
