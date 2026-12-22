// worker/lib/purpose-policy.js
// ----------------------------------------------------------------------------
// Wallet-feature purpose binding (issue #745; contract
// docs/data-contracts/purpose-policy.md).
//
// A public transaction does not establish who owns a wallet, nor permission to
// profile a person. This module is the decision boundary every reuse of a
// wallet-derived record passes through: reads, report jobs, the partner API
// and AI tool requests call the same `decide()` with the same inputs.
//
//   chain_observation → behavior_feature → entity_hypothesis → assessment
//                                                            → downstream_action
//
// Rules:
//   * Deny by default. A missing grant, an unknown purpose, an unknown action
//     or an unknown channel is a typed denial.
//   * High-consequence purposes (natural-person credit, marketing,
//     counterparty diligence) are disabled pending a separate qualified
//     review; no grant enables them.
//   * Downstream decisions (credit, access, marketing) are never made here.
//   * A grant binds tenant, authorized subject set, purpose, recipient,
//     expiry, decision maker, evidentiary basis, role, review and challenge
//     route. Reuse outside any one of them is `unapproved_reuse`.
//   * Plan tier is not an input: Pro grants no purpose.
//   * Identity never upgrades from similarity, ownership guesses or model
//     confidence. Only a verification bound to one stated use does, and only
//     for that use.
//   * A disputed label suspends dependent assessments and exports; the chain
//     fact it rests on is not changed.
//   * Denials and audit records carry codes and identifiers of the policy,
//     never addresses, tenants, subjects or linkage detail.
//
// The role decision (#239) is injected: `ctx.roleAllows(role, action)`. Until
// #239's model lands, a missing role decision denies.
//
// Pure: no I/O, no clock (callers pass `at`), no sensitive inference.
// ----------------------------------------------------------------------------

import { parseSubject, SUBJECT_STATUS } from './subject.js';

export const PURPOSE_POLICY_VERSION = 'purpose-policy/1.0.0';

export const STAGES = Object.freeze([
  'chain_observation', 'behavior_feature', 'entity_hypothesis', 'assessment', 'downstream_action',
]);

export const CHANNELS = Object.freeze(['read', 'report_job', 'partner_api', 'ai_tool']);

/** action → the stage it touches. Downstream decisions are listed so they can be refused by name. */
export const ACTIONS = Object.freeze({
  read_chain_fact: 'chain_observation',
  compute_feature: 'behavior_feature',
  read_feature: 'behavior_feature',
  read_hypothesis: 'entity_hypothesis',
  read_assessment: 'assessment',
  export_assessment: 'assessment',
  credit_decision: 'downstream_action',
  access_decision: 'downstream_action',
  marketing_decision: 'downstream_action',
});

const DOWNSTREAM = new Set(['credit_decision', 'access_decision', 'marketing_decision']);

/**
 * Purposes. `enabled: false` means no grant can enable it here; it waits for
 * a separate qualified review (#544 jurisdictions, #545 product).
 * `identity: false` means the purpose needs no identity context at all.
 */
export const PURPOSES = Object.freeze({
  protocol_monitoring: Object.freeze({
    enabled: true, identity: false, needs_grant: false,
    subject_types: Object.freeze(['protocol', 'asset', 'deployment']),
    actions: Object.freeze(['read_chain_fact', 'compute_feature', 'read_feature', 'read_assessment', 'export_assessment']),
  }),
  customer_portfolio_analysis: Object.freeze({
    enabled: true, identity: true, needs_grant: true,
    subject_types: Object.freeze(['wallet', 'portfolio']),
    actions: Object.freeze(['read_chain_fact', 'compute_feature', 'read_feature', 'read_hypothesis', 'read_assessment', 'export_assessment']),
  }),
  counterparty_diligence: Object.freeze({
    enabled: false, identity: true, needs_grant: true, pending: 'qualified_review',
    subject_types: Object.freeze(['wallet', 'entity']), actions: Object.freeze([]),
  }),
  natural_person_credit: Object.freeze({
    enabled: false, identity: true, needs_grant: true, pending: 'qualified_review',
    subject_types: Object.freeze(['wallet']), actions: Object.freeze([]),
  }),
  marketing: Object.freeze({
    enabled: false, identity: true, needs_grant: true, pending: 'qualified_review',
    subject_types: Object.freeze(['wallet']), actions: Object.freeze([]),
  }),
});

/** Typed denial codes. Each is safe to show: none carries identity detail. */
export const DENIALS = Object.freeze({
  unknown_purpose: 'unknown_purpose',
  unknown_action: 'unknown_action',
  unknown_channel: 'unknown_channel',
  invalid_subject: 'invalid_subject',
  purpose_disabled: 'purpose_disabled_pending_review',
  unsupported_decision: 'unsupported_decision',
  action_not_in_purpose: 'action_not_in_purpose',
  subject_type_not_in_purpose: 'subject_type_not_in_purpose',
  identity_not_permitted: 'identity_not_permitted',
  no_decision: 'no_authorization_decision',
  unapproved_reuse: 'unapproved_reuse',
  expired: 'authorization_expired',
  role_denied: 'role_denied',
  identity_not_verified: 'identity_not_verified_for_use',
  restricted: 'restricted',
  suspended_by_dispute: 'suspended_by_dispute',
});

/** Linkage between a wallet and a person or entity, for one stated use. */
export const LINK_STATES = Object.freeze({
  unlinked: 'unlinked',
  possibly_linked: 'possibly_linked',
  verified_for_use: 'verified_for_use',
  contradicted: 'contradicted',
  restricted: 'restricted',
});

/** Evidence kinds that can verify, and kinds that can at most suggest. */
export const VERIFYING_EVIDENCE = Object.freeze(['signed_message', 'owner_attestation']);
export const SUGGESTIVE_EVIDENCE = Object.freeze(['behavior_similarity', 'shared_ownership_guess', 'model_score', 'cluster_heuristic']);

/**
 * Permitted fields and retention (days) per stage and purpose. A stage absent
 * for a purpose permits nothing. Retention 0 = not stored beyond the request.
 * Sensitive inference fields are never permitted anywhere.
 */
// The field policy is the allowlist itself, so every stage record and its
// `fields` array is frozen: a consumer cannot widen `project()` or lengthen
// `retentionDays()` by mutating an export (#745 review).
function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

/** Own-property lookup: an inherited name (`__proto__`, `constructor`) is unknown, not a policy entry. */
const own = (table, k) => (typeof k === 'string' && Object.hasOwn(table, k) ? table[k] : undefined);

export const FIELD_POLICY = deepFreeze({
  protocol_monitoring: Object.freeze({
    chain_observation: { fields: ['chain_id', 'block', 'tx_hash', 'contract', 'event', 'amount'], retention_days: 400 },
    behavior_feature: { fields: ['feature_id', 'window', 'value', 'subject_ref'], retention_days: 400 },
    assessment: { fields: ['assessment_id', 'subject_ref', 'model_version', 'value', 'status'], retention_days: 730 },
  }),
  customer_portfolio_analysis: Object.freeze({
    chain_observation: { fields: ['chain_id', 'block', 'tx_hash', 'contract', 'event', 'amount'], retention_days: 90 },
    behavior_feature: { fields: ['feature_id', 'window', 'value', 'subject_ref'], retention_days: 90 },
    entity_hypothesis: { fields: ['hypothesis_id', 'link_state', 'basis_ref'], retention_days: 30 },
    assessment: { fields: ['assessment_id', 'subject_ref', 'model_version', 'value', 'status'], retention_days: 90 },
  }),
});

export const SENSITIVE_FIELDS = Object.freeze([
  'name', 'email', 'phone', 'ip', 'geolocation', 'nationality', 'age', 'gender',
  'religion', 'health', 'political_view', 'sexual_orientation', 'income', 'creditworthiness', 'ethnicity',
]);

const GRANT_KEYS = Object.freeze([
  'grant_id', 'tenant', 'subjects', 'purpose', 'recipient', 'expires_at',
  'decision_maker', 'basis', 'role', 'review', 'challenge_route',
]);

/** Problems with a grant record, or []. A grant missing any binding is not a decision. */
export function grantProblems(g) {
  if (!g || typeof g !== 'object') return ['not_an_object'];
  const out = [];
  for (const k of GRANT_KEYS) {
    const v = g[k];
    if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) out.push(`missing:${k}`);
  }
  if (g.purpose && !own(PURPOSES, g.purpose)) out.push('unknown_purpose');
  if (g.expires_at && Number.isNaN(Date.parse(g.expires_at))) out.push('bad:expires_at');
  if (g.subjects != null && !Array.isArray(g.subjects)) out.push('bad:subjects');
  if (Array.isArray(g.subjects)) {
    for (const s of g.subjects) if (parseSubject(s).status !== SUBJECT_STATUS.valid) out.push('bad:subjects');
  }
  return out;
}

const key = (s) => `${s.subject_type}:${s.subject_id}`;

/**
 * Link state for a wallet and one stated use.
 *   claims: [{ kind, use?, confidence?, contradicts?, restricted? }]
 * Restriction dominates; a contradiction dominates a verification; only a
 * verifying claim bound to exactly `use` verifies. Suggestive claims, at any
 * confidence and in any number, reach `possibly_linked` and no further.
 */
export function linkState(claims, use) {
  const cs = Array.isArray(claims) ? claims : [];
  if (cs.some((c) => c && c.restricted)) return LINK_STATES.restricted;
  if (cs.some((c) => c && c.contradicts)) return LINK_STATES.contradicted;
  if (cs.some((c) => c && VERIFYING_EVIDENCE.includes(c.kind) && use && c.use === use)) return LINK_STATES.verified_for_use;
  if (cs.some((c) => c && (VERIFYING_EVIDENCE.includes(c.kind) || SUGGESTIVE_EVIDENCE.includes(c.kind)))) return LINK_STATES.possibly_linked;
  return LINK_STATES.unlinked;
}

function deny(code, req, extra = {}) {
  return Object.freeze({
    allowed: false,
    code,
    policy_version: PURPOSE_POLICY_VERSION,
    channel: CHANNELS.includes(req?.channel) ? req.channel : null,
    ...extra,
  });
}

/**
 * Decide one request.
 *   req: { channel, purpose, action, subject, tenant, account, recipient, at, label_id? , tier? }
 *   ctx: {
 *     grants:     [grant]            decisions on record (none → deny)
 *     roleAllows: (role, action) → boolean   injected #239 role decision
 *     links:      { [subjectKey]: claims[] } identity claims per wallet
 *     disputes:   Set|array of label ids under dispute
 *   }
 * Returns a frozen { allowed, code?, policy_version, channel, grant_id?, challenge_route?, stage? }.
 * The result never contains tenant, account, subject or link detail.
 */
export function decide(req, ctx = {}) {
  if (!req || !CHANNELS.includes(req.channel)) return deny(DENIALS.unknown_channel, req);
  const purpose = own(PURPOSES, req.purpose);
  if (!purpose) return deny(DENIALS.unknown_purpose, req);
  const stage = own(ACTIONS, req.action);
  if (!stage) return deny(DENIALS.unknown_action, req);
  if (DOWNSTREAM.has(req.action)) return deny(DENIALS.unsupported_decision, req);
  if (!purpose.enabled) return deny(DENIALS.purpose_disabled, req);
  if (!purpose.actions.includes(req.action)) return deny(DENIALS.action_not_in_purpose, req);

  const ps = parseSubject(req.subject);
  if (ps.status !== SUBJECT_STATUS.valid) return deny(DENIALS.invalid_subject, req);
  const subj = ps.subject;
  if (!purpose.subject_types.includes(subj.subject_type)) {
    return deny(purpose.identity ? DENIALS.subject_type_not_in_purpose : DENIALS.identity_not_permitted, req);
  }

  // Protocol-only computation: no identity context, no grant. Any identity
  // stage under such a purpose is refused above (subject type) or here.
  if (!purpose.identity) {
    if (stage === 'entity_hypothesis') return deny(DENIALS.identity_not_permitted, req);
    return Object.freeze({ allowed: true, policy_version: PURPOSE_POLICY_VERSION, channel: req.channel, stage, grant_id: null, challenge_route: null });
  }

  if (!ctx || typeof ctx !== 'object') return deny(DENIALS.no_decision, req);
  const { disputes } = ctx;
  if (disputes != null && !(disputes instanceof Set) && !Array.isArray(disputes)) {
    return deny(DENIALS.no_decision, req);
  }

  const grants = (Array.isArray(ctx.grants) ? ctx.grants : []).filter((g) => grantProblems(g).length === 0 && g.purpose === req.purpose);
  if (grants.length === 0) return deny(DENIALS.no_decision, req);
  const bound = grants.filter((g) => g.tenant === req.tenant
    && g.recipient === req.recipient
    && g.subjects.some((s) => key(parseSubject(s).subject) === key(subj)));
  if (bound.length === 0) return deny(DENIALS.unapproved_reuse, req);

  const at = Date.parse(req.at);
  if (Number.isNaN(at)) return deny(DENIALS.expired, req);
  const live = bound.filter((g) => Date.parse(g.expires_at) > at);
  if (live.length === 0) return deny(DENIALS.expired, req);
  const grant = live[0];

  if (typeof ctx.roleAllows !== 'function' || ctx.roleAllows(grant.role, req.action) !== true) {
    return deny(DENIALS.role_denied, req);
  }

  if (subj.subject_type === 'wallet') {
    const state = linkState(ctx.links && typeof ctx.links === 'object' ? own(ctx.links, key(subj)) : undefined, req.purpose);
    if (state === LINK_STATES.restricted) return deny(DENIALS.restricted, req);
    if (stage === 'entity_hypothesis' && state !== LINK_STATES.verified_for_use) {
      return deny(DENIALS.identity_not_verified, req);
    }
  }

  const disputed = disputes instanceof Set ? disputes.has(req.label_id) : disputes?.includes(req.label_id);
  if (req.label_id && disputed && (stage === 'assessment' || stage === 'entity_hypothesis')) {
    return deny(DENIALS.suspended_by_dispute, req, { challenge_route: grant.challenge_route });
  }

  return Object.freeze({
    allowed: true,
    policy_version: PURPOSE_POLICY_VERSION,
    channel: req.channel,
    stage,
    grant_id: grant.grant_id,
    challenge_route: grant.challenge_route,
  });
}

/**
 * Minimal audit record for a decision: policy version, outcome, code,
 * purpose, action, channel, grant id and challenge reference. No subject,
 * tenant, account, address or link state.
 */
export function auditRecord(req, decision) {
  return Object.freeze({
    policy_version: decision.policy_version,
    at: typeof req?.at === 'string' ? req.at : null,
    purpose: own(PURPOSES, req?.purpose) ? req.purpose : 'unknown',
    action: own(ACTIONS, req?.action) ? req.action : 'unknown',
    channel: decision.channel,
    allowed: decision.allowed,
    code: decision.allowed ? null : decision.code,
    grant_id: decision.grant_id ?? null,
    challenge_ref: decision.challenge_route ?? null,
  });
}

/** Fields a stage may carry for a purpose; [] when nothing is permitted. */
export function permittedFields(stage, purpose) {
  const p = own(FIELD_POLICY, purpose);
  const s = p && own(p, stage);
  return s ? s.fields.filter((f) => !SENSITIVE_FIELDS.includes(f)) : [];
}

export function retentionDays(stage, purpose) {
  const p = own(FIELD_POLICY, purpose);
  const s = p && own(p, stage);
  return s ? s.retention_days : 0;
}

/** Keep only permitted fields; report what was dropped (names only). */
export function project(record, stage, purpose) {
  const allowed = new Set(permittedFields(stage, purpose));
  const out = {};
  const dropped = [];
  for (const [k, v] of Object.entries(record || {})) {
    if (allowed.has(k)) out[k] = v; else dropped.push(k);
  }
  return { record: out, dropped: dropped.sort() };
}

/**
 * Apply a dispute to a label: dependent assessments and exports are
 * suspended; chain facts are returned untouched (same object identity).
 *   records: [{ id, stage, label_id?, ... }]
 */
export function applyDispute(records, labelId) {
  return (records || []).map((r) => {
    if (r.stage === 'chain_observation' || r.label_id !== labelId) return r;
    return { ...r, suspended: true, suspended_reason: DENIALS.suspended_by_dispute };
  });
}

/** Purpose × action × channel results for a set of requests, for the published matrix. */
export function matrix(cases, ctx) {
  return cases.map((c) => {
    const d = decide(c.request, ctx);
    return { id: c.id, purpose: c.request.purpose, action: c.request.action, channel: c.request.channel, allowed: d.allowed, code: d.allowed ? null : d.code };
  });
}
