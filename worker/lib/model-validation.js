// S21 (#185, #526; policy owned by #527): independent validation before promotion.
//
// Today promote() separates roles (self_approval, self_promotion). Nothing
// records what was validated, how independent the validator was from the
// author, or against which evidence. This module is that record's contract
// and a gate that composes with model-registry transition() the same way
// model-monitoring reviewGateFor does.
//
// Fail closed: without a recorded #527 decision the gate refuses with
// `validation_policy_unset`. The recorded decision is
// docs/models/validation-policy.json. Nothing here decides who validates.
// Identities are opaque hashes (sha256:<hex>), never names or contacts.
// A validation is an internal governance record: it is never presented as
// certification, compliance, regulatory approval or underwriting suitability.
//
// Pure functions plus the D1 loader (migration 0065). promote() calls
// promotionValidationMissing() once the governance cutover (#526) is recorded.

import { TIERS, refusedWordHits, latestReview } from './model-monitoring.js';
import { authorOf } from './model-people.js';
import RECORDED_POLICY from '../../docs/models/validation-policy.json' with { type: 'json' };

export const MODEL_VALIDATION_VERSION = '0.2.0';

/** The owner's recorded #527 decision. */
export const VALIDATION_POLICY = RECORDED_POLICY;

/** The four #527 options, weakest first. A stronger level satisfies a weaker requirement. */
export const INDEPENDENCE_LEVELS = Object.freeze(['second_role', 'separate_person', 'external_reviewer', 'review_group']);

/** What "validated" can cover. outcome_test only where #249 permits outcome claims. */
export const VALIDATION_SCOPES = Object.freeze(['conceptual_soundness', 'implementation_check', 'independent_reconstruction', 'outcome_test']);
/** Every validation covers at least these (#527 "what validated means here"). */
export const REQUIRED_SCOPES = Object.freeze(['conceptual_soundness', 'implementation_check']);

export const OUTCOMES = Object.freeze(['passed', 'passed_with_findings', 'failed']);
export const EVIDENCE_KINDS = Object.freeze(['fixture_set', 'independent_oracle', 'reconstruction', 'replay', 'review_notes']);
/** Evidence that counts as independent of the implementation under review. */
export const INDEPENDENT_EVIDENCE = Object.freeze(['independent_oracle', 'reconstruction']);

/** The unset policy: the gate refuses every promotion against it. */
export const POLICY_UNSET = Object.freeze({ decided: false, issue: '#527' });

const HASH = /^sha256:[0-9a-f]{64}$/;
const ROLE = /^[a-z][a-z0-9_]{0,47}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const VERSION_ID = /^[a-z0-9][a-z0-9-]*@[0-9A-Za-z][0-9A-Za-z.-]*$/;
const EMAILISH = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

/** Words a validation statement must not use, beyond model-monitoring REFUSED_WORDS. */
export const VALIDATION_REFUSED_PHRASES = Object.freeze([
  'approved for lending', 'approved for underwriting', 'suitable for underwriting', 'suitable for lending',
  'credit decision', 'investment advice', 'regulatory approval', 'validated by regulator',
]);

const rank = (level) => INDEPENDENCE_LEVELS.indexOf(level);
const ms = (iso) => Date.parse(iso);

function textProblems(text, field) {
  const p = [];
  const s = String(text ?? '');
  if (EMAILISH.test(s)) p.push(`${field}_contains_contact`);
  for (const w of refusedWordHits(s)) p.push(`claim_not_permitted:${w}`);
  const lower = s.toLowerCase();
  for (const w of VALIDATION_REFUSED_PHRASES) if (lower.includes(w)) p.push(`claim_not_permitted:${w}`);
  return p;
}

/**
 * Shape and integrity of one validation record. Returns a list of codes;
 * empty means the record is well-formed (not that it satisfies a policy).
 * `opts.outcome_tests_permitted` is the #249 switch (default false).
 */
export function validationRecordProblems(r, { outcome_tests_permitted = false } = {}) {
  const p = [];
  if (!r || typeof r !== 'object') return ['record_missing'];
  if (!VERSION_ID.test(r.version_id ?? '')) p.push('version_id_invalid');
  if (!HASH.test(r.params_hash ?? '')) p.push('params_hash_invalid');
  if (!HASH.test(r.author_ref ?? '')) p.push('author_ref_not_opaque');
  if (!HASH.test(r.validator_ref ?? '')) p.push('validator_ref_not_opaque');
  if (r.author_ref && r.author_ref === r.validator_ref) p.push('validator_is_author');
  if (!ROLE.test(r.author_role ?? '')) p.push('author_role_invalid');
  if (!ROLE.test(r.validator_role ?? '')) p.push('validator_role_invalid');
  if (r.author_role && r.author_role === r.validator_role) p.push('validator_role_is_author_role');
  if (!INDEPENDENCE_LEVELS.includes(r.independence)) p.push('independence_unknown');
  if (r.independence === 'external_reviewer' && !r.engagement_ref) p.push('external_engagement_unrecorded');
  if (r.independence === 'review_group') {
    const q = r.quorum;
    if (!q || !Number.isInteger(q.present) || !Number.isInteger(q.required) || q.required < 2) p.push('quorum_unrecorded');
    else if (q.present < q.required) p.push('quorum_not_met');
    if (!r.minutes_ref) p.push('minutes_unrecorded');
  }
  const scopes = Array.isArray(r.scopes) ? r.scopes : [];
  for (const s of scopes) if (!VALIDATION_SCOPES.includes(s)) p.push(`scope_unknown:${s}`);
  for (const s of REQUIRED_SCOPES) if (!scopes.includes(s)) p.push(`scope_missing:${s}`);
  if (new Set(scopes).size !== scopes.length) p.push('scope_duplicated');
  if (scopes.includes('outcome_test') && !outcome_tests_permitted) p.push('outcome_test_not_permitted');
  const ev = Array.isArray(r.evidence) ? r.evidence : [];
  if (!ev.length) p.push('evidence_missing');
  for (const e of ev) {
    if (!EVIDENCE_KINDS.includes(e?.kind)) p.push(`evidence_kind_unknown:${e?.kind}`);
    if (!HASH.test(e?.sha256 ?? '')) p.push(`evidence_unhashed:${e?.ref ?? '?'}`);
    if (!e?.ref) p.push('evidence_ref_missing');
  }
  if (scopes.includes('implementation_check') && !ev.some((e) => INDEPENDENT_EVIDENCE.includes(e?.kind))) p.push('independent_evidence_missing');
  if (scopes.includes('independent_reconstruction') && !ev.some((e) => e?.kind === 'reconstruction')) p.push('reconstruction_evidence_missing');
  if (!OUTCOMES.includes(r.outcome)) p.push('outcome_unknown');
  const findings = Array.isArray(r.findings) ? r.findings : [];
  if (r.outcome !== 'passed' && OUTCOMES.includes(r.outcome) && !findings.length) p.push('findings_missing');
  if (r.outcome === 'passed' && findings.some((f) => f?.severity === 'blocking')) p.push('blocking_finding_on_pass');
  for (const f of findings) p.push(...textProblems(f?.text, 'finding'));
  if (!r.statement) p.push('statement_missing');
  p.push(...textProblems(r.statement, 'statement'));
  if (!ISO.test(r.at ?? '')) p.push('at_invalid');
  if (r.valid_until != null && (!ISO.test(r.valid_until) || ms(r.valid_until) <= ms(r.at))) p.push('valid_until_invalid');
  return [...new Set(p)];
}

/**
 * The owner's #527 decision, once recorded. Shape:
 *   { decided: true, issue: '#527', decided_by_role, decided_at,
 *     tiers: { tier_1: { independence, scopes, max_age_days|null }, tier_2: …, tier_3: … } }
 * A stronger tier never requires less than a weaker one.
 */
export function policyProblems(policy) {
  if (!policy || policy.decided !== true) return ['validation_policy_unset'];
  const p = [];
  if (policy.issue !== '#527') p.push('policy_issue_not_527');
  if (!ROLE.test(policy.decided_by_role ?? '')) p.push('policy_decided_by_role_invalid');
  if (!ISO.test(policy.decided_at ?? '')) p.push('policy_decided_at_invalid');
  for (const t of TIERS) {
    const req = policy.tiers?.[t];
    if (!req) { p.push(`policy_tier_missing:${t}`); continue; }
    if (!INDEPENDENCE_LEVELS.includes(req.independence)) p.push(`policy_independence_unknown:${t}`);
    const sc = req.scopes || [];
    for (const s of REQUIRED_SCOPES) if (!sc.includes(s)) p.push(`policy_scope_missing:${t}:${s}`);
    for (const s of sc) if (!VALIDATION_SCOPES.includes(s)) p.push(`policy_scope_unknown:${t}:${s}`);
    if (req.max_age_days != null && !(Number.isInteger(req.max_age_days) && req.max_age_days > 0)) p.push(`policy_max_age_invalid:${t}`);
  }
  // Monotone: tier_1 ≥ tier_2 ≥ tier_3 in independence and scope.
  for (const [hi, lo] of [['tier_1', 'tier_2'], ['tier_2', 'tier_3']]) {
    const a = policy.tiers?.[hi], b = policy.tiers?.[lo];
    if (!a || !b) continue;
    if (rank(a.independence) < rank(b.independence)) p.push(`policy_not_monotone:${hi}<${lo}:independence`);
    if ((b.scopes || []).some((s) => !(a.scopes || []).includes(s))) p.push(`policy_not_monotone:${hi}<${lo}:scopes`);
  }
  return p;
}

/** The record that governs. Equal times: the later row, so a failure recorded in the same second as a pass is not lost. */
const governing = (records) => records.reduce((a, b) => (ms(b.at) >= ms(a.at) ? b : a));

/**
 * The gate. `version` is { version_id, params_hash, author_ref }. Returns a
 * list of missing items; empty means promotion may proceed on validation.
 * The latest well-formed record for this version governs: a later failure
 * supersedes an earlier pass, and a record for other parameters is stale.
 */
export function validationMissing({ policy, tier, version, records = [], now, outcome_tests_permitted = false }) {
  const pp = policyProblems(policy);
  if (pp.length) return pp.includes('validation_policy_unset') ? ['validation_policy_unset (#527)'] : [`validation_policy_invalid (${pp.join(', ')})`];
  if (!TIERS.includes(tier)) return ['tier_unset (#526)'];
  if (!version?.version_id) return ['version_missing'];
  const req = policy.tiers[tier];
  const mine = records.filter((r) => r?.version_id === version.version_id);
  if (!mine.length) return [`validation_missing (${req.independence}, ${req.scopes.join('+')})`];
  const wellFormed = mine.filter((r) => validationRecordProblems(r, { outcome_tests_permitted }).length === 0);
  if (!wellFormed.length) {
    const why = [...new Set(mine.flatMap((r) => validationRecordProblems(r, { outcome_tests_permitted })))];
    return [`validation_record_invalid (${why.join(', ')})`];
  }
  const latest = governing(wellFormed);
  const out = [];
  if (latest.params_hash !== version.params_hash) out.push('validation_stale_params');
  if (version.author_ref && latest.validator_ref === version.author_ref) out.push('validator_is_author');
  if (latest.outcome === 'failed') out.push('validation_failed');
  if (rank(latest.independence) < rank(req.independence)) out.push(`independence_insufficient (${latest.independence} < ${req.independence})`);
  const missingScopes = req.scopes.filter((s) => !latest.scopes.includes(s));
  if (missingScopes.length) out.push(`scope_insufficient (${missingScopes.join(', ')})`);
  const t = now == null ? null : ms(now);
  if (t != null && ms(latest.at) > t) out.push('validation_in_future');
  if (t != null && latest.valid_until && ms(latest.valid_until) <= t) out.push('validation_expired');
  // An unset review period is not "never expires": the record must then carry its own expiry.
  if (req.max_age_days == null && !latest.valid_until) out.push('validation_expiry_unset (#527 review period)');
  if (t != null && req.max_age_days != null && t - ms(latest.at) > req.max_age_days * 86400000) out.push('validation_too_old');
  return out;
}

/**
 * Compose with model-registry transition() like reviewGateFor: the base
 * gate's findings, plus validation findings when the version leaves canary
 * (the only edge into active). `lookup(row)` supplies { policy, tier,
 * version, records, now }, from D1 or fixtures.
 */
export function validationGateFor(baseGate, lookup) {
  return async (row) => {
    const base = baseGate ? await baseGate(row) : [];
    if (row.state !== 'canary') return base;
    return [...base, ...validationMissing(await lookup(row))];
  };
}

/**
 * One plain sentence for the card's "Validation status" section. It never
 * says more than the record shows, and always says what was not done.
 */
export function validationStatement({ policy, records = [], version_id }) {
  if (!policy || policy.decided !== true) {
    return 'Not independently validated: who validates a model is not yet decided (#527). Not validated against outcomes.';
  }
  const mine = records.filter((r) => r?.version_id === version_id && validationRecordProblems(r).length === 0);
  if (!mine.length) return 'Not independently validated. Not validated against outcomes.';
  const r = governing(mine);
  const who = { second_role: 'internally by a second role', separate_person: 'by a person who did not author it',
    external_reviewer: 'by an external methodology reviewer', review_group: 'by the standing review group' }[r.independence];
  const what = r.scopes.filter((s) => s !== 'outcome_test').map((s) => s.replace(/_/g, ' ')).join(', ');
  const verdict = r.outcome === 'failed' ? 'did not pass' : r.outcome === 'passed_with_findings' ? 'passed with findings' : 'passed';
  const outcome = r.scopes.includes('outcome_test') ? '' : ' Not validated against outcomes.';
  return `Reviewed ${who} on ${r.at.slice(0, 10)} (${what}); ${verdict}.${outcome}`;
}

// ── storage (migration 0065) ───────────────────────────────────────────────

export class ValidationError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

/** Append one record after checking it. Nothing is stored for a malformed record. */
export async function recordValidation(db, r, opts = {}) {
  const p = validationRecordProblems(r, opts);
  if (p.length) throw new ValidationError('validation_record_invalid', p.join(', '));
  // The record names its author itself. With another name there, the real author could be the validator (0088).
  const author = await authorOf(db, r.version_id);
  if (author && author.person_ref !== r.author_ref) throw new ValidationError('author_ref_not_recorded_author');
  await db.prepare(`INSERT INTO model_validations (version_id, params_hash, author_ref, author_role, validator_ref, validator_role,
      independence, scopes_json, evidence_json, outcome, findings_json, statement, engagement_ref, quorum_json, minutes_ref, at, valid_until)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    r.version_id, r.params_hash, r.author_ref, r.author_role, r.validator_ref, r.validator_role, r.independence,
    JSON.stringify(r.scopes), JSON.stringify(r.evidence), r.outcome, JSON.stringify(r.findings || []), r.statement,
    r.engagement_ref ?? null, r.quorum ? JSON.stringify(r.quorum) : null, r.minutes_ref ?? null, r.at, r.valid_until ?? null,
  ).run();
}

/** Every stored record for a version, oldest first, in the record shape. */
export async function validationRecordsFor(db, version_id) {
  const { results } = await db.prepare('SELECT * FROM model_validations WHERE version_id = ? ORDER BY at, validation_id').bind(version_id).all();
  return (results || []).map((x) => ({
    version_id: x.version_id, params_hash: x.params_hash, author_ref: x.author_ref, author_role: x.author_role,
    validator_ref: x.validator_ref, validator_role: x.validator_role, independence: x.independence,
    scopes: JSON.parse(x.scopes_json), evidence: JSON.parse(x.evidence_json), outcome: x.outcome,
    findings: JSON.parse(x.findings_json), statement: x.statement, engagement_ref: x.engagement_ref ?? undefined,
    quorum: x.quorum_json ? JSON.parse(x.quorum_json) : undefined, minutes_ref: x.minutes_ref ?? undefined,
    at: x.at, valid_until: x.valid_until ?? undefined,
  }));
}

/**
 * What still blocks promotion on validation, read from D1. A version created
 * before the cutover is exempt, as in activationMissing (#526). A missing
 * table is a refusal, never a pass.
 */
export async function promotionValidationMissing(db, version_id, { cutover_at, now, policy = VALIDATION_POLICY }) {
  const v = await db.prepare('SELECT version_id, params_hash, created_at FROM model_versions WHERE version_id = ?').bind(version_id).first();
  if (!v) return ['version_not_found'];
  if (cutover_at && ms(v.created_at) < ms(cutover_at)) return [];
  let records;
  try { records = await validationRecordsFor(db, version_id); }
  catch (e) {
    if (/no such table/i.test(String(e?.message))) return ['validation_store_missing (migration 0065)'];
    throw e;
  }
  const review = await latestReview(db, version_id);
  // The registry stores bare hex; records carry the sha256: prefix.
  return validationMissing({ policy, tier: review?.tier ?? null, version: { version_id, params_hash: `sha256:${v.params_hash}` }, records, now });
}
