import { assembleContext } from './context.js';
import { parseUnambiguous } from './unambiguous-json.js';
import {
  CONTRACT_VERSION, FinMathError, ecl12mReceipt, historicalVar, historicalEs, requireQualified,
} from './finmath.js';

export const SPECIALIST_VERSION = 'intel-financial-risk-specialist/1';
export const INPUT_VERSION = 'intel-financial-risk-input/1';
export const OPERATIONS = Object.freeze(['ecl_12m_receipt', 'var_historical', 'es_historical', 'review_validation']);

const HASH = /^sha256:[0-9a-f]{64}$/;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CURRENCY = /^[A-Z][A-Z0-9]{2,11}$/;
const FIELDS = {
  ecl_12m_receipt: ['pd12', 'lgd', 'ead', 'eir', 'currency', 'scale', 'rounding'],
  var_historical: ['pnl', 'alpha', 'currency', 'horizon_days'],
  es_historical: ['pnl', 'alpha', 'currency', 'horizon_days'],
  review_validation: ['report_hash', 'policy_hash'],
};

const refuse = (code) => ({ version: SPECIALIST_VERSION, status: 'refused', code });

// A cited number that binary64 cannot hold (an integer past 2^53, a value that
// becomes 0 or infinite) would be replaced without a word, so it is refused.
function requireKeptNumbers(text) {
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/g)) {
    if (token[0] === '"') continue;
    const value = Number(token);
    if (!Number.isFinite(value) || (value === 0 && /[1-9]/.test(token.split(/e/i)[0]))
      || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw new RangeError('number_not_representable');
  }
}

/** Execute one bounded operation on structured inputs from a cited release record. */
export function runFinancialRisk(input) {
  const { operation, evidence_id, generation, budget_tokens, rights, heldout = new Set(), validationGate } = input ?? {};
  if (!OPERATIONS.includes(operation)) return refuse('unsupported_method');
  if (typeof evidence_id !== 'string' || !RECORD_ID.test(evidence_id) || !(heldout instanceof Set)) return refuse('invalid_evidence');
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
  if (typeof record.text !== 'string' || /\r(?!\n)/.test(record.text) || typeof record.digest !== 'string'
    || !record.provenance || typeof record.provenance.commit !== 'string'
    || typeof record.provenance.path !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(record.provenance.path)
    || record.provenance.path.split('/').some((part) => !part || part === '.' || part === '..')
    || !Number.isSafeInteger(record.provenance.line_start) || !Number.isSafeInteger(record.provenance.line_end)
    || !['admitted-knowledge', 'ci-public', 'ci-internal'].includes(record.class)) return refuse('invalid_evidence');
  const snapshot = Object.freeze({ ...record, provenance: Object.freeze({ ...record.provenance }) });
  const context = assembleContext({
    query: operation, hits: [{ record_id: evidence_id, score: 1 }],
    generation: { ...generation, records: [snapshot] }, budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return refuse(context.code);
  const citation = context.citations[0];
  if (!citation || citation.truncated) return refuse('evidence_unavailable');

  let payload;
  try { payload = parseUnambiguous(snapshot.text); requireKeptNumbers(snapshot.text); } catch { return refuse('invalid_inputs'); }
  const args = payload?.inputs;
  if (payload?.schema !== INPUT_VERSION || payload.operation !== operation || !args || typeof args !== 'object'
    || Array.isArray(args) || Object.keys(args).some((key) => !FIELDS[operation].includes(key))) return refuse('invalid_inputs');

  const result = { version: SPECIALIST_VERSION, operation, generation_id: context.generation_id,
    manifest_sha256: context.manifest_sha256, citation };
  if (operation === 'review_validation') return reviewValidation(args, validationGate, result);

  try {
    const method = requireQualified(operation);
    const methodology = { contract: CONTRACT_VERSION, assumptions: [...method.assumptions], rounding: method.rounding };
    if (operation === 'ecl_12m_receipt') {
      const receipt = ecl12mReceipt({ ...args, provenance: citation.citation });
      return { ...result, status: 'calculated', value: receipt.expected, currency: receipt.units.expected, methodology, receipt };
    }
    if (typeof args.currency !== 'string' || !CURRENCY.test(args.currency)
      || !Number.isSafeInteger(args.horizon_days) || args.horizon_days < 1) return refuse('invalid_inputs');
    const value = operation === 'var_historical' ? historicalVar(args.pnl, args.alpha) : historicalEs(args.pnl, args.alpha);
    if (!Number.isFinite(value)) return refuse('non_finite');
    return { ...result, status: 'calculated', value, currency: args.currency,
      horizon_days: args.horizon_days, confidence: args.alpha, convention: 'positive_is_loss', methodology };
  } catch (error) {
    if (error instanceof FinMathError) return refuse(error.code);
    throw error;
  }
}

function reviewValidation({ report_hash, policy_hash }, gate, result) {
  if (typeof report_hash !== 'string' || !HASH.test(report_hash)
    || typeof policy_hash !== 'string' || !HASH.test(policy_hash)) return refuse('invalid_inputs');
  if (typeof gate !== 'function') return refuse('validation_unavailable');
  let decision;
  try { decision = gate({ report_hash, policy_hash }); } catch { return refuse('validation_unavailable'); }
  if (decision?.schema !== 'intel.qualification-gate/2' || decision.qualified !== true
    || decision.report_hash !== report_hash || decision.policy_hash !== policy_hash
    || !Array.isArray(decision.blockers) || decision.blockers.length !== 0) return refuse('validation_not_confirmed');
  return { ...result, status: 'reviewable', report_hash, policy_hash };
}
