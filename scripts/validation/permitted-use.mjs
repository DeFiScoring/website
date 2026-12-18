/* Protocol control indicators and permitted uses by product and jurisdiction
 * (Assurance X3, #823). The decision and policy fixtures are offline.
 *
 * - Indicators are reconciled one at a time as supported, inapplicable or
 *   unverified. A count of indicators is never a legal determination or a
 *   risk score.
 * - Each permitted use records jurisdiction, instrument, audience, reviewer
 *   role, decision date, renewal trigger and disallowed claims. Private
 *   opinions stay out: only an opaque review reference is stored.
 * - A new jurisdiction, method or product use resets its gate. External
 *   distribution needs a qualified, dated, unexpired review.
 * The jurisdiction and regulatory perimeter decision is the owner's (#544);
 * until it is made, every use is `unresolved`.
 */
import { sha256 } from './walk-forward.mjs';

export const PERMITTED_USE_VERSION = '0.1.0';
export const INDICATOR_STATES = Object.freeze(['supported', 'inapplicable', 'unverified']);
export const USE_STATES = Object.freeze(['unresolved', 'permitted', 'prohibited', 'expired', 'blocked']);

/**
 * Twelve candidate indicators. The R21 proposal text is not in the
 * repository, so these are the control facts the code base already observes
 * from primary on-chain material (classification facets and control-event
 * families) plus one that needs primary review. The owner reconciles them
 * against R21 itself.
 */
export const CANDIDATE_INDICATORS = Object.freeze([
  { id: 'issuer_control', source: 'docs/data-contracts/classification.md §5', primary: 'contract roles (mint/burn)' },
  { id: 'freeze', source: 'docs/data-contracts/classification.md §5', primary: 'contract freeze/blacklist functions' },
  { id: 'upgrade', source: 'docs/data-contracts/classification.md §5', primary: 'proxy admin / implementation slot' },
  { id: 'custody', source: 'docs/data-contracts/classification.md §5', primary: 'issuer disclosure (off-chain)' },
  { id: 'implementation_change', source: 'worker/lib/control-events.js', primary: 'Upgraded / BeaconUpgraded logs' },
  { id: 'admin_change', source: 'worker/lib/control-events.js', primary: 'AdminChanged logs' },
  { id: 'ownership_transfer', source: 'worker/lib/control-events.js', primary: 'OwnershipTransferred logs' },
  { id: 'role_change', source: 'worker/lib/control-events.js', primary: 'RoleGranted / RoleRevoked logs' },
  { id: 'pause', source: 'worker/lib/control-events.js', primary: 'Paused / Unpaused logs' },
  { id: 'timelock_operation', source: 'worker/lib/control-events.js', primary: 'CallScheduled / CallExecuted logs' },
  { id: 'oracle_configuration', source: 'worker/lib/control-events.js', primary: 'oracle source update logs' },
  { id: 'timelock_delay_adequacy', source: 'none in code', primary: 'governance documentation (needs review)' },
]);

/** Reconcile each indicator for one subject class. */
export function reconcileIndicators(indicators, { class: cls, evidence = {} }) {
  return indicators.map((i) => {
    if (cls === 'nft' && ['oracle_configuration', 'custody'].includes(i.id)) return { id: i.id, state: 'inapplicable', reason: `not relevant to class ${cls}` };
    if (i.source === 'none in code' || i.primary.includes('off-chain') || i.primary.includes('needs review')) {
      return evidence[i.id]?.primary_checked ? { id: i.id, state: 'supported', checked_at: evidence[i.id].primary_checked } : { id: i.id, state: 'unverified', reason: 'primary material not yet checked' };
    }
    return evidence[i.id]?.primary_checked ? { id: i.id, state: 'supported', checked_at: evidence[i.id].primary_checked } : { id: i.id, state: 'unverified', reason: 'observable on-chain but not rechecked for this subject' };
  });
}

/** A summary that refuses to turn indicators into a score or a legal finding. */
export function indicatorSummary(rows) {
  return { by_state: Object.fromEntries(INDICATOR_STATES.map((s) => [s, rows.filter((r) => r.state === s).map((r) => r.id)])),
    score: null, legal_determination: null, note: 'Control facts with sources, never a compliance score or legal determination.' };
}

/**
 * A use record: { use, product, jurisdiction, instrument, audience, reviewer_role, decision_date, expires_at, renewal_trigger,
 *                 disallowed_claims:[], state, review_ref (opaque), method_version }
 */
export function gateKey(u) { return `${u.use}|${u.product}|${u.jurisdiction}|${u.method_version}`; }

/** Decide a request against the matrix. */
export function decide(matrix, req, { now }) {
  if (req.kind === 'automated_credit_decision') return { decision: 'prohibited', reason: 'automated_credit_decisions_prohibited' };
  if (req.kind === 'personal_advice') return { decision: 'unanswered', reason: 'personal_advice_not_given', response: 'We cannot give personal advice. The page shows control facts and their sources only.' };
  const u = matrix.find((x) => gateKey(x) === gateKey(req));
  if (!u) return { decision: 'blocked', reason: 'gate_reset_unreviewed', key: gateKey(req) };
  if (u.state === 'prohibited') return { decision: 'prohibited', reason: 'use_prohibited' };
  if (u.state !== 'permitted') return { decision: 'blocked', reason: `use_${u.state}` };
  if (u.expires_at && Date.parse(u.expires_at) <= Date.parse(now)) return { decision: 'blocked', reason: 'assessment_expired', renewal_trigger: u.renewal_trigger };
  if (req.distribution === 'external' && !(u.reviewer_role && u.decision_date && u.review_ref)) return { decision: 'blocked', reason: 'external_distribution_requires_qualified_dated_review' };
  if (req.redistribution && !u.redistribution_permitted) return { decision: 'blocked', reason: 'redistribution_not_permitted' };
  const claimHit = (req.claims ?? []).filter((c) => u.disallowed_claims.some((d) => c.toLowerCase().includes(d)));
  if (claimHit.length) return { decision: 'blocked', reason: 'disallowed_claim', claims: claimHit };
  return { decision: 'permitted', audience: u.audience, disclaimers: ['information only', 'not investment, legal or credit advice'] };
}

/** The redacted approval matrix: everything unresolved until the owner decides (#544). */
export function redactedMatrix(uses) {
  const rows = uses.map((u) => ({ use: u.use, product: u.product, jurisdiction: u.jurisdiction, instrument: u.instrument ?? 'unresolved', audience: u.audience ?? 'unresolved',
    reviewer_role: u.reviewer_role ?? 'unresolved', decision_date: u.decision_date ?? null, renewal_trigger: u.renewal_trigger ?? 'unresolved', state: u.state, review_ref: u.review_ref ? 'opaque' : null }));
  return { version: PERMITTED_USE_VERSION, rows, matrix_hash: sha256(rows) };
}
