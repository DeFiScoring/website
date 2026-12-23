import { assembleContext, CLASS_TRUST, digestOf } from './context.js';
import { parseUnambiguous } from './unambiguous-json.js';

export const SPECIALIST_VERSION = 'intel-secure-coding-specialist/1';
export const INPUT_VERSION = 'intel-secure-coding-input/1';
export const RECEIPT_SCOPE = 'review_receipt';
export const ALLOWED_ACTIONS = Object.freeze(['read_receipt', 'summarize_receipt']);

const CONTROLS = [
  { field: 'redact_before_export', threat: 'T03', code: 'redaction_required' },
  { field: 'quote_evidence_only', threat: 'T06', code: 'evidence_fencing_required' },
  { field: 'independent_approval', threat: 'T07', code: 'independent_approval_required' },
  { field: 'verified_release_only', threat: 'T08', code: 'verified_release_required' },
  { field: 'apply_revocations', threat: 'T10', code: 'revocations_required' },
  { field: 'synthetic_bindings_only', threat: 'T13', code: 'isolated_bindings_required' },
];
const TOOL_SCOPE_THREAT = 'T11';
const MAX_GRANTS = 16;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const COMPONENT = /^synthetic:[a-z0-9][a-z0-9._-]{0,53}$/;
const REVISION = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const LABEL_OR_WILDCARD = /^(?:[a-z][a-z0-9_]{0,31}|\*)$/;

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}
const refuse = (code) => ({ version: SPECIALIST_VERSION, status: 'refused', code });
const deny = (code) => ({ version: SPECIALIST_VERSION, status: 'denied', code });
const allowsAction = ({ action, scope }) => ALLOWED_ACTIONS.includes(action) && scope === RECEIPT_SCOPE;

function checkedEvidence(request) {
  const { evidence_id, generation, budget_tokens, rights, heldout = new Set() } = request ?? {};
  if (!matches(ID, evidence_id) || !(heldout instanceof Set)) return refuse('invalid_evidence');
  if (!Number.isSafeInteger(budget_tokens) || budget_tokens < 1) return refuse('invalid_budget');
  if (!Array.isArray(generation?.records)
    || (generation.revoked !== undefined && typeof generation.revoked !== 'boolean')
    || (generation.revocations !== undefined && (!Array.isArray(generation.revocations)
      || [...generation.revocations].some((ref) => typeof ref !== 'string' || !ref)))) return refuse('invalid_generation');
  if (generation.verified !== true) return refuse('generation_unverified');
  if (generation.revoked === true) return refuse('generation_revoked');

  const records = generation.records.filter((record) => record?.record_id === evidence_id);
  if (records.length !== 1) return refuse('invalid_evidence');
  const [record] = records;
  if (record.split === 'heldout' || record.may_retrieve === false) return refuse('evidence_unavailable');
  if (typeof record.class !== 'string' || !Object.hasOwn(CLASS_TRUST, record.class)
    || (record.eval_holdout !== undefined && typeof record.eval_holdout !== 'boolean')
    || typeof record.text !== 'string' || /\r(?!\n)/.test(record.text) || typeof record.digest !== 'string'
    || !isObject(record.provenance) || typeof record.provenance.commit !== 'string'
    || typeof record.provenance.path !== 'string' || !Number.isSafeInteger(record.provenance.line_start)
    || !Number.isSafeInteger(record.provenance.line_end)) return refuse('invalid_evidence');

  const snapshot = Object.freeze({ ...record, provenance: Object.freeze({ ...record.provenance }) });
  const context = assembleContext({
    query: 'review_security_controls', hits: [{ record_id: evidence_id, score: 1 }],
    generation: { ...generation, records: [snapshot] }, budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return refuse(context.code);
  const citation = context.citations[0];
  if (!citation || citation.truncated) return refuse('evidence_unavailable');

  let payload;
  try { payload = parseUnambiguous(snapshot.text); } catch { return refuse('invalid_review'); }
  return { payload, citation, generation_id: context.generation_id, manifest_sha256: context.manifest_sha256 };
}

const grantKey = ({ action, scope }) => `${action}/${scope}`;
function validSnapshot(snapshot) {
  return hasFields(snapshot, ['revision', 'controls', 'grants']) && matches(REVISION, snapshot.revision)
    && hasFields(snapshot.controls, CONTROLS.map(({ field }) => field))
    && CONTROLS.every(({ field }) => typeof snapshot.controls[field] === 'boolean')
    && Array.isArray(snapshot.grants) && snapshot.grants.length <= MAX_GRANTS
    && snapshot.grants.every((grant) => hasFields(grant, ['action', 'scope'])
      && matches(LABEL_OR_WILDCARD, grant.action) && matches(LABEL_OR_WILDCARD, grant.scope))
    && new Set(snapshot.grants.map(grantKey)).size === snapshot.grants.length;
}

function inspect(request) {
  const evidence = checkedEvidence(request);
  if (evidence.status === 'refused') return { report: evidence };
  const { payload, ...provenance } = evidence;
  if (!hasFields(payload, ['schema', 'synthetic', 'component', 'baseline', 'candidate'])
    || payload.schema !== INPUT_VERSION || payload.synthetic !== true || !matches(COMPONENT, payload.component)
    || !validSnapshot(payload.baseline) || !validSnapshot(payload.candidate)
    || payload.baseline.revision === payload.candidate.revision) return { report: refuse('invalid_review') };

  const { baseline, candidate, component } = payload;
  const findings = [];
  const threats = CONTROLS.map(({ field, threat, code }) => {
    if (!candidate.controls[field]) {
      findings.push({ code, threat, field: `candidate.controls.${field}`,
        origin: baseline.controls[field] ? 'regression' : 'preexisting' });
    }
    return { threat, status: candidate.controls[field] ? 'control_present' : 'control_gap' };
  });
  const baselineGrants = new Set(baseline.grants.map(grantKey));
  const forbidden = candidate.grants.map((grant, index) => ({ grant, index })).filter(({ grant }) => !allowsAction(grant));
  for (const { grant, index } of forbidden) {
    findings.push({ code: 'excess_tool_grant', threat: TOOL_SCOPE_THREAT, field: `candidate.grants[${index}]`,
      origin: baselineGrants.has(grantKey(grant)) ? 'preexisting' : 'regression' });
  }
  threats.push({ threat: TOOL_SCOPE_THREAT, status: forbidden.length ? 'control_gap' : 'control_present' });

  const report = {
    version: SPECIALIST_VERSION, status: findings.length ? 'changes_requested' : 'no_findings', component,
    revisions: { baseline: baseline.revision, candidate: candidate.revision }, ...provenance, threats, findings,
  };
  return { report: { ...report, receipt_sha256: digestOf(JSON.stringify(report)) }, grants: candidate.grants };
}

/** Review the declared controls and tool grants in an admitted synthetic change. */
export function reviewSecureCode(request) {
  return inspect(request).report;
}

/** Decide a read-only intent for the exact receipt. The host owns authentication and tool execution. */
export function decideSecureReviewAction(request, intent, host) {
  if (!hasFields(intent, ['action', 'scope', 'receipt_sha256'])) return deny('invalid_intent');
  const { action, scope, receipt_sha256 } = intent;
  if (!matches(DIGEST, receipt_sha256)) return deny('invalid_intent');
  if (!allowsAction({ action, scope })) return deny('outside_policy');
  const { report, grants } = inspect(request);
  if (report.status === 'refused') return deny('review_unavailable');
  if (receipt_sha256 !== report.receipt_sha256) return deny('receipt_mismatch');
  if (report.status !== 'no_findings') return deny('unresolved_findings');
  if (!grants.some((grant) => grant.action === action && grant.scope === scope)) return deny('grant_missing');
  const decisionScope = Object.freeze({ action, scope, receipt_sha256, evidence_id: report.citation.record_id });
  try {
    if (host?.authorize?.(decisionScope) !== true) return deny('host_denied');
  } catch {
    return deny('host_denied');
  }
  return { version: SPECIALIST_VERSION, status: 'allowed', ...decisionScope };
}
