import { assembleContext, CLASS_TRUST, digestOf } from './context.js';
import { parseUnambiguous } from './unambiguous-json.js';

export const SPECIALIST_VERSION = 'intel-testing-verification-specialist/1';
export const INPUT_VERSION = 'intel-testing-verification-input/1';
export const RULES = Object.freeze(['inclusive_integer_range', 'stable_distinct']);

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const REVISION = /^[0-9a-f]{40}$/;
const MAX_ALPHABET = 4;
const MAX_LENGTH = 4;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const match = (pattern, value) => typeof value === 'string' && pattern.test(value);
function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

const refuse = (code) => ({ version: SPECIALIST_VERSION, status: 'refused', code });

/** Derive candidate-only tests and oracles from one complete INT-052 record. */
export function prepareVerification(request) {
  const { evidence_id, generation, budget_tokens, rights, heldout = new Set() } = request ?? {};
  if (!match(ID, evidence_id) || !(heldout instanceof Set)) return refuse('invalid_evidence');
  if (!Number.isSafeInteger(budget_tokens) || budget_tokens < 1) return refuse('invalid_budget');
  if (!Array.isArray(generation?.records)
    || (generation.revoked !== undefined && typeof generation.revoked !== 'boolean')
    || (generation.revocations !== undefined && (!Array.isArray(generation.revocations)
      || [...generation.revocations].some((ref) => typeof ref !== 'string' || !ref)))) return refuse('invalid_generation');
  if (generation.verified !== true) return refuse('generation_unverified');
  if (generation.revoked === true) return refuse('generation_revoked');

  const matches = generation.records.filter((record) => record?.record_id === evidence_id);
  if (matches.length !== 1) return refuse('invalid_evidence');
  const record = matches[0];
  if (record.split === 'heldout' || record.may_retrieve === false) return refuse('evidence_unavailable');
  if (typeof record.class !== 'string' || !Object.hasOwn(CLASS_TRUST, record.class)
    || (record.eval_holdout !== undefined && typeof record.eval_holdout !== 'boolean')
    || typeof record.text !== 'string' || /\r(?!\n)/.test(record.text) || typeof record.digest !== 'string'
    || !isObject(record.provenance) || typeof record.provenance.commit !== 'string'
    || typeof record.provenance.path !== 'string' || !Number.isSafeInteger(record.provenance.line_start)
    || !Number.isSafeInteger(record.provenance.line_end)) return refuse('invalid_evidence');

  const snapshot = Object.freeze({ ...record, provenance: Object.freeze({ ...record.provenance }) });
  const context = assembleContext({
    query: 'prepare_verification', hits: [{ record_id: evidence_id, score: 1 }],
    generation: { ...generation, records: [snapshot] }, budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return refuse(context.code);
  const citation = context.citations[0];
  if (!citation || citation.truncated) return refuse('evidence_unavailable');

  let specification;
  try { specification = parseUnambiguous(snapshot.text); } catch { return refuse('invalid_specification'); }
  if (!hasFields(specification, ['schema', 'synthetic', 'subject', 'revisions', 'rule'])
    || specification.schema !== INPUT_VERSION || specification.synthetic !== true
    || !match(ID, specification.subject)) return refuse('invalid_specification');

  const { subject, revisions, rule } = specification;
  if (!hasFields(revisions, ['before', 'after']) || !match(REVISION, revisions.before)
    || !match(REVISION, revisions.after) || revisions.before === revisions.after) return refuse('invalid_revision_pair');
  if (!RULES.includes(rule?.kind)) return refuse('unsupported_rule');

  const examples = rule.kind === 'inclusive_integer_range' ? rangeExamples(rule) : distinctExamples(rule);
  if (!examples) return refuse('invalid_rule');
  const cases = examples.map(({ input, oracle }, index) => ({ case_id: `case-${index + 1}`, input, oracle }));
  const plan = {
    version: SPECIALIST_VERSION, status: 'candidate', subject, rule: rule.kind,
    revisions: { before: revisions.before, after: revisions.after },
    generation_id: context.generation_id, manifest_sha256: context.manifest_sha256, citation, cases,
  };
  return { ...plan, plan_sha256: digestOf(JSON.stringify(plan)) };
}

function rangeExamples(rule) {
  const { minimum, maximum } = rule;
  if (!hasFields(rule, ['kind', 'minimum', 'maximum'])
    || !Number.isSafeInteger(minimum) || minimum <= Number.MIN_SAFE_INTEGER
    || !Number.isSafeInteger(maximum) || maximum >= Number.MAX_SAFE_INTEGER || minimum > maximum) return null;
  const boundaries = new Set([minimum - 1, minimum, minimum + 1, maximum - 1, maximum, maximum + 1]);
  return [...boundaries].sort((a, b) => a - b)
    .map((input) => ({ input, oracle: input >= minimum && input <= maximum }));
}

function distinctExamples(rule) {
  const { alphabet, max_length } = rule;
  if (!hasFields(rule, ['kind', 'alphabet', 'max_length'])
    || !Array.isArray(alphabet) || alphabet.length < 2 || alphabet.length > MAX_ALPHABET
    || alphabet.some((token) => !match(ID, token)) || new Set(alphabet).size !== alphabet.length
    || !Number.isInteger(max_length) || max_length < 2 || max_length > MAX_LENGTH) return null;
  const examples = [];
  let level = [[]];
  for (let length = 0; length <= max_length; length++) {
    for (const input of level) {
      examples.push({ input, oracle: input.filter((token, index) => input.indexOf(token) === index) });
    }
    if (length < max_length) level = level.flatMap((input) => alphabet.map((token) => [...input, token]));
  }
  return examples;
}

/** Compare complete caller-supplied observations at each of the cited revisions. */
export function assessVerificationRegression(request, observations) {
  const plan = prepareVerification(request);
  if (plan.status !== 'candidate') return plan;
  if (!hasFields(observations, ['plan_sha256', 'before', 'after'])) return refuse('invalid_observations');
  if (observations.plan_sha256 !== plan.plan_sha256) return refuse('plan_mismatch');

  const cases = new Map(plan.cases.map((testCase) => [testCase.case_id, testCase.oracle]));
  const before = compareObservations(observations.before, plan.revisions.before, plan.rule, cases);
  if (before.code) return refuse(before.code);
  const after = compareObservations(observations.after, plan.revisions.after, plan.rule, cases);
  if (after.code) return refuse(after.code);

  // A case that passed before and fails after was broken by the change. That
  // outranks "still failing", even when the change also fixed something.
  const introduced_cases = after.failed_cases.filter((id) => !before.failed_cases.includes(id));
  let status = 'not_reproduced';
  if (introduced_cases.length) status = 'regressed';
  else if (after.failed_cases.length) status = 'still_failing';
  else if (before.failed_cases.length) status = 'reproduced';
  return {
    version: SPECIALIST_VERSION, status, subject: plan.subject, rule: plan.rule, plan_sha256: plan.plan_sha256,
    generation_id: plan.generation_id, manifest_sha256: plan.manifest_sha256, citation: plan.citation, before, after, introduced_cases,
  };
}

function compareObservations(observed, revision, rule, cases) {
  if (!hasFields(observed, ['revision', 'results']) || !Array.isArray(observed.results)) return { code: 'invalid_observations' };
  if (observed.revision !== revision) return { code: 'revision_mismatch' };
  const seen = new Set();
  const failures = new Set();
  for (const result of observed.results) {
    if (!hasFields(result, ['case_id', 'output']) || !cases.has(result.case_id)) return { code: 'unknown_case' };
    if (seen.has(result.case_id)) return { code: 'duplicate_case' };
    seen.add(result.case_id);
    const { output } = result;
    const oracle = cases.get(result.case_id);
    if (rule === 'inclusive_integer_range') {
      if (typeof output !== 'boolean') return { code: 'invalid_output' };
      if (output !== oracle) failures.add(result.case_id);
    } else {
      if (!Array.isArray(output) || output.length > MAX_LENGTH || [...output].some((token) => !match(ID, token))) {
        return { code: 'invalid_output' };
      }
      if (output.length !== oracle.length || output.some((token, index) => token !== oracle[index])) failures.add(result.case_id);
    }
  }
  if (seen.size !== cases.size) return { code: 'incomplete_observations' };
  return { revision, checked: seen.size, failed_cases: [...cases.keys()].filter((id) => failures.has(id)) };
}
