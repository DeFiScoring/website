// worker/lib/economic-admission.js
// ----------------------------------------------------------------------------
// Lending deployment and redemption-route admission (#747, evidence G4).
// Contract: docs/data-contracts/economic-admission.md. Proposed table:
// test/fixtures/admission/proposed-economic-coverage.sql (no migration slot
// taken; requested on #200).
//
// A coverage record admits ONE economic use: one chain, one deployment, one
// implementation and configuration hash, one asset or share class, one route,
// one holder class and one purpose, over an effective interval, backed by an
// evidence manifest and a recorded review. Nothing is inherited: another
// network, version, holder class or route is `unsupported` until it has its
// own record.
//
//   reconcileLedger(packet)                 → native-unit reconciliation of one route
//   reconcileRedemption(packet)             → eligibility → claim → request → entitlement → transfer → receipt
//   resolve(records, query, ctx)            → { verdict, reason, record_id, usable, exposure_allowed }
//
// Verdicts: candidate, admitted, suspended, withdrawn, unsupported. Separate
// from the verdict, `blocked_by` names an unavailable endpoint, an unsupported
// economic claim or an unapproved model. None of them is ever encoded as safe,
// as zero exposure or as evidence about another chain.
//
// Pure: no D1, KV, fetch or clock. A fixture verdict cannot switch on
// production data: records whose evidence is `synthetic` resolve with
// `usable: false` unless ctx.allowSynthetic is set (tests only).
// ----------------------------------------------------------------------------

import * as D from './decimal.js';

export const ADMISSION_CONTRACT_VERSION = '1.0.0';
export const MATRIX_VERSION = 'admission-matrix/1';
export const VERDICTS = Object.freeze(['candidate', 'admitted', 'suspended', 'withdrawn', 'unsupported']);
export const ROUTES = Object.freeze(['borrow', 'supply', 'redeem']);
export const BLOCKERS = Object.freeze(['endpoint_unavailable', 'claim_unsupported', 'model_unapproved']);
const KEY_FIELDS = Object.freeze(['chain_id', 'deployment', 'implementation_hash', 'config_hash', 'asset', 'route', 'holder_class', 'purpose']);
const MISMATCH_REASON = Object.freeze({
  chain_id: 'other_network',
  deployment: 'other_deployment',
  implementation_hash: 'other_version',
  config_hash: 'other_configuration',
  asset: 'other_asset_or_share_class',
  route: 'route_not_covered',
  holder_class: 'holder_unsupported',
  purpose: 'purpose_not_covered',
});

const t = (s) => (s == null ? null : Date.parse(s));
// For a date that decides whether a use stays admitted: missing and unreadable are both NaN, so each
// comparison below is written so that NaN never admits.
const when = (s) => (typeof s === 'string' ? Date.parse(s) : NaN);

/* ---------- reconciliation ---------- */

/**
 * Native-unit ledger for one route:
 * { unit, decimals, opening, movements: [{ kind: in|out, amount, receipt|null }], fees: [amount], rounding, closing }
 * opening + in − out − fees + rounding must equal closing exactly, and every
 * movement needs a receipt. Fee behaviour must be known.
 */
export function reconcileLedger(p) {
  const problems = [];
  for (const k of ['opening', 'closing', 'rounding']) if (!D.isDecimal(p[k])) problems.push(`${k} must be a decimal string in native units`);
  if (problems.length) return { ok: false, problems };
  if (p.fee_behavior !== 'known') problems.push('fee_behavior_unknown');
  // Nothing may plug a hole in the ledger (DFS-20261218-S02): a movement
  // needs a known direction and its own receipt, a fee is a non-negative
  // decimal, and rounding is at most one native unit of a stated precision.
  let bal = p.opening;
  const receipts = new Set();
  for (const m of p.movements || []) {
    if (!D.isDecimal(m.amount) || m.amount.startsWith('-')) { problems.push(`movement amount must be a non-negative decimal`); continue; }
    if (m.kind !== 'in' && m.kind !== 'out') { problems.push(`movement ${m.id || '?'} has unknown direction ${JSON.stringify(m.kind ?? null)}`); continue; }
    if (!m.receipt) problems.push(`movement ${m.id || '?'} has no receipt`);
    else if (receipts.has(m.receipt)) problems.push(`movement ${m.id || '?'} reuses receipt ${m.receipt}`);
    else receipts.add(m.receipt);
    bal = m.kind === 'in' ? D.add(bal, m.amount) : D.sub(bal, m.amount);
  }
  const feeList = (p.fees || []).map((f) => (typeof f === 'number' ? String(f) : f));
  const badFees = feeList.filter((f) => !D.isDecimal(f) || f.startsWith('-'));
  if (badFees.length) problems.push(`fees must be non-negative decimals (${badFees.length} refused)`);
  const fees = D.sum(feeList.filter((f) => !badFees.includes(f)));
  if (!D.isZero(p.rounding)) {
    if (!Number.isInteger(p.decimals) || p.decimals < 0) problems.push('rounding needs the unit\'s stated decimals');
    else {
      const unit = p.decimals === 0 ? '1' : `0.${'0'.repeat(p.decimals - 1)}1`;
      const mag = p.rounding.startsWith('-') ? p.rounding.slice(1) : p.rounding;
      if (D.cmp(mag, unit) > 0) problems.push(`rounding ${p.rounding} exceeds one native unit (${unit})`);
    }
  }
  bal = D.add(D.sub(bal, fees), p.rounding);
  const diff = D.sub(p.closing, bal);
  if (!D.isZero(diff)) problems.push(`does not reconcile: closing ${p.closing}, computed ${bal}, difference ${diff}`);
  if (p.decimals != null && decimalsOf(p.rounding) > p.decimals) problems.push(`rounding below the unit's ${p.decimals} decimals`);
  return { ok: problems.length === 0, computed_closing: bal, difference: diff, problems };
}

/**
 * A redemption keeps its stages apart: eligibility, claim amount, request,
 * entitlement, transfer and settled receipt. A request without a settlement
 * receipt is pending, whatever else is present.
 */
export const REDEMPTION_STAGES = Object.freeze(['eligibility', 'claim', 'request', 'entitlement', 'transfer', 'settled_receipt']);
export function reconcileRedemption(r) {
  const problems = [];
  if (!r.eligibility || r.eligibility.holder_eligible !== true) return { state: 'ineligible', problems: ['holder_not_eligible'] };
  if (!r.request) return { state: 'not_requested', problems };
  if (!r.settled_receipt) return { state: 'pending', problems: ['no_settlement_receipt'] };
  const missing = [];
  for (const [name, v] of [['claim', r.claim?.amount], ['request', r.request.amount], ['fee', r.terms?.fee], ['entitlement', r.entitlement?.amount], ['transfer', r.transfer?.amount], ['receipt', r.settled_receipt.amount]]) {
    if (!D.isDecimal(v ?? '') || v.startsWith('-')) missing.push(`${name} amount missing or not a non-negative decimal`);
  }
  if (missing.length) return { state: 'unreconciled', problems: missing };
  // Claim ≥ request; entitlement = request − fee (terms); transfer = entitlement; receipt = transfer.
  if (D.cmp(r.request.amount, r.claim.amount) > 0) problems.push('request exceeds claim');
  const entitled = D.sub(r.request.amount, r.terms.fee);
  if (D.cmp(entitled, r.entitlement.amount) !== 0) problems.push(`entitlement ${r.entitlement.amount} ≠ request − fee ${entitled}`);
  if (D.cmp(r.transfer.amount, r.entitlement.amount) !== 0) problems.push('transfer differs from entitlement');
  if (D.cmp(r.settled_receipt.amount, r.transfer.amount) !== 0) problems.push('receipt differs from transfer');
  if (!(when(r.settled_receipt.at) >= when(r.request.at))) problems.push('receipt before request');
  return { state: problems.length ? 'unreconciled' : 'settled', problems };
}

/* ---------- resolver ---------- */

/**
 * resolve(records, query, ctx)
 *   query: the KEY_FIELDS of the use being asked about.
 *   ctx: { at, upgrades: [{ chain_id, deployment, at, implementation_hash, material }],
 *          endpoint: 'ok'|'unavailable', model: { id, approved }, allowSynthetic }
 */
export function resolve(records, query, ctx = {}) {
  const at = ctx.at;
  if (!Number.isFinite(t(at))) throw new TypeError('ctx.at must be an ISO time');
  const blocked_by = [];
  // Only a stated good answer unblocks: an endpoint, an upgrade history or a model approval that nobody
  // reported is not evidence that all is well.
  if (ctx.endpoint !== 'ok' || !Array.isArray(ctx.upgrades)) blocked_by.push('endpoint_unavailable');
  if (ctx.model?.approved !== true) blocked_by.push('model_unapproved');

  // Exact match on every key field; no inheritance from a near match.
  const exact = records.filter((r) => KEY_FIELDS.every((k) => r[k] === query[k]));
  if (!exact.length) {
    const near = records.map((r) => ({ r, miss: KEY_FIELDS.filter((k) => r[k] !== query[k]) })).sort((a, b) => a.miss.length - b.miss.length)[0];
    const reason = near ? MISMATCH_REASON[near.miss[0]] : 'no_record';
    return out('unsupported', reason, null, [...blocked_by, 'claim_unsupported'], ctx, null);
  }
  // Records in force at `at` (effective_from ≤ at < effective_until), latest first.
  const live = exact.filter((r) => t(r.effective_from) <= t(at) && (r.effective_until == null || t(at) < t(r.effective_until)))
    .sort((a, b) => t(b.effective_from) - t(a.effective_from) || cmp(a.id, b.id));
  const rec = live[0];
  if (!rec) return out('unsupported', 'no_record_in_force', null, [...blocked_by, 'claim_unsupported'], ctx, null);
  if (rec.withdrawn_at != null && !(when(rec.withdrawn_at) > t(at))) return out('withdrawn', rec.withdrawn_reason || 'withdrawn', rec, blocked_by, ctx, null);

  // A material upgrade of this deployment after the record's effective start
  // and at or before `at` suspends this use from the upgrade's time.
  // Unless it is stated to be immaterial, and dated outside that interval, it counts.
  const upgrade = (ctx.upgrades || []).filter((u) => u && u.material !== false && u.chain_id === rec.chain_id && u.deployment === rec.deployment &&
    u.implementation_hash !== rec.implementation_hash && !(when(u.at) <= t(rec.effective_from)) && !(when(u.at) > t(at)))
    .sort((a, b) => (when(a.at) || 0) - (when(b.at) || 0))[0];
  if (upgrade) {
    const known = upgrade.material === true && !Number.isNaN(when(upgrade.at));
    return out('suspended', known ? 'material_upgrade' : 'upgrade_unresolved', rec, blocked_by, ctx, { suspended_from: Number.isNaN(when(upgrade.at)) ? null : upgrade.at, implementation_hash: upgrade.implementation_hash ?? null });
  }

  const why = admissionGaps(rec, { at, upgrades: ctx.upgrades });
  if (why.length) return out('candidate', why[0], rec, blocked_by, ctx, { gaps: why });
  if (when(rec.next_review) < t(at)) return out('candidate', 'review_overdue', rec, blocked_by, ctx, null);
  return out('admitted', 'admitted', rec, blocked_by, ctx, null);
}

/**
 * What stops a record from being admitted at `at`. Its evidence and its review need a readable date, and
 * one later than `at` was not known then. Reinstatement after a suspension needs both to be fresh, whether
 * the record says so (`reinstates`) or the upgrade history shows it.
 */
export function admissionGaps(rec, { at, upgrades } = {}) {
  const g = [];
  const evidenceAt = when(rec.evidence?.collected_at), reviewAt = when(rec.review?.reviewed_at);
  const known = (x) => x <= t(at);
  if (!rec.evidence || !rec.evidence.manifest) g.push('evidence_manifest_missing');
  if (!rec.evidence || !rec.evidence.implementation_verified) g.push('implementation_evidence_missing');
  if (!rec.evidence || rec.evidence.fee_behavior !== 'known') g.push('fee_behavior_unknown');
  if (!rec.evidence || rec.evidence.reconciled !== true) g.push('packet_not_reconciled');
  if (!rec.review || !rec.review.reviewer || !rec.review.reviewed_at) g.push('review_not_recorded');
  else if (!known(reviewAt)) g.push('review_date_invalid');
  if (rec.evidence && !known(evidenceAt)) g.push('evidence_date_invalid');
  if (Number.isNaN(when(rec.next_review))) g.push('next_review_missing');
  // The upgrades that led to the implementation this record covers. One with no readable date cannot be shown to be older than the evidence.
  const since = (upgrades || []).filter((u) => u && u.material !== false && u.chain_id === rec.chain_id && u.deployment === rec.deployment &&
    !(when(u.at) > t(at)) && (u.implementation_hash === rec.implementation_hash || when(u.at) <= t(rec.effective_from))).map((u) => when(u.at));
  if (rec.reinstates) since.push(t(rec.effective_from));
  if (!since.every((x) => evidenceAt >= x)) g.push('reinstatement_requires_fresh_evidence');
  if (!since.every((x) => reviewAt >= x)) g.push('reinstatement_requires_review');
  return g;
}

function out(verdict, reason, rec, blocked_by, ctx, detail) {
  const synthetic = !!(rec && rec.evidence?.synthetic !== false); // unstated reads as synthetic
  const fixtureOnly = synthetic && !ctx.allowSynthetic;
  const usable = verdict === 'admitted' && blocked_by.length === 0 && !fixtureOnly;
  return {
    contract_version: ADMISSION_CONTRACT_VERSION,
    matrix_version: MATRIX_VERSION,
    verdict, reason,
    record_id: rec ? rec.id : null,
    blocked_by: [...new Set(blocked_by)].sort(),
    usable,
    // Exposure is never filled in by the resolver: an unusable use has no
    // exposure figure at all (null), never 0, and never borrows another chain's.
    exposure: null,
    fixture_only: fixtureOnly,
    ...(detail ? { detail } : {}),
  };
}

function decimalsOf(s) { const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; }
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
