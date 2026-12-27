// worker/lib/correction-cases.js
// ----------------------------------------------------------------------------
// Correction classification, sealed dual review and version-specific notices
// (#750, evidence G7). Contract: docs/data-contracts/correction-cases.md.
//
// #158's corrections.js is the public intake (requests, steward actions, the
// public log). This module is the case file behind an accepted dispute:
//
//   CaseFile            append-only, hash-chained events for one case
//   classify            primary + secondary actions from the eight classes
//   healthFactor        the synthetic worked example (collateral × LT / debt)
//   supersede           which published statements a correction replaces
//   ReviewPanel         sealed independent assessments, recusal, adjudication
//   reviewerStudy       confusion counts, disagreements, reversals, effort
//   buildNotice         an authorised, version-specific status and notice
//
// Pure: no D1, KV, fetch or clock (times are passed in). Work assignment stays
// with #235's review queue; this module only records what a case needs.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import * as D from './decimal.js';

export const CASE_CONTRACT_VERSION = '1.0.0';
export const CLASSES = Object.freeze([
  'editorial_revision', 'evidence_correction', 'new_observation', 'methodology_restatement',
  'calculation_defect', 'unresolved_dispute', 'withdrawal', 'distribution_restriction',
]);
// Classes that change a published risk value. A distribution restriction and
// an editorial revision never do.
const VALUE_CHANGING = new Set(['evidence_correction', 'new_observation', 'methodology_restatement', 'calculation_defect', 'withdrawal']);
export const NOTICE_STATES = Object.freeze(['failed', 'pending', 'delivered', 'read_confirmed']);
export const CHANNELS = Object.freeze(['alert', 'report_copy', 'api', 'tool']);
export const JUDGMENTS = Object.freeze([...CLASSES, 'no_judgment', 'insufficient_evidence']);

/* ---------- case file (append-only, hash-chained) ---------- */

export class CaseFile {
  /**
   * open: { case_id, statement_id, observed_at, discovered_at, source, method,
   *         artifact_digest, descendants: [statement ids], interim_action, final_authority }
   */
  constructor(open) {
    for (const k of ['case_id', 'statement_id', 'observed_at', 'discovered_at', 'source', 'method', 'artifact_digest', 'final_authority']) {
      if (!open || typeof open[k] !== 'string' || !open[k]) throw new TypeError(`case needs ${k}`);
    }
    if (Date.parse(open.discovered_at) < Date.parse(open.observed_at)) throw new RangeError('discovered_at before observed_at');
    this.events = [];
    this.append('opened', { ...open, descendants: [...(open.descendants || [])].sort(), interim_action: open.interim_action || 'none' }, open.discovered_at);
  }
  append(type, body, at) {
    const prev = this.events.length ? this.events[this.events.length - 1].hash : null;
    const e = { seq: this.events.length + 1, type, at, body: JSON.parse(JSON.stringify(body)), prev };
    e.hash = digest(e);
    this.events.push(Object.freeze(e));
    return e;
  }
  /** Recompute the chain: any edited or removed event breaks it. */
  verify() {
    let prev = null;
    for (const [i, e] of this.events.entries()) {
      const { hash, ...rest } = e;
      if (e.seq !== i + 1 || e.prev !== prev || digest(rest) !== hash) return { ok: false, at: e.seq };
      prev = hash;
    }
    return { ok: true, head: prev };
  }
  get opened() { return this.events[0].body; }
}

/* ---------- classification ---------- */

/** One primary class and any number of secondary classes; they coexist. */
export function classify(primary, secondary = []) {
  if (!CLASSES.includes(primary)) throw new TypeError(`unknown class ${primary}`);
  for (const s of secondary) if (!CLASSES.includes(s)) throw new TypeError(`unknown class ${s}`);
  const sec = [...new Set(secondary.filter((s) => s !== primary))].sort();
  return { primary, secondary: sec, changes_value: VALUE_CHANGING.has(primary) || sec.some((s) => VALUE_CHANGING.has(s)) };
}

/* ---------- worked example: health factor ---------- */

/** HF = collateral × liquidation threshold / debt, 4 dp half-even; below 1 it never shows as 1. A missing debt withholds HF; it is never 0 or infinity. */
export function healthFactor({ collateral, threshold, debt }) {
  if (debt == null) return { status: 'withheld', value: null, reason: 'debt_missing' };
  if (!D.isDecimal(collateral) || !D.isDecimal(threshold) || !D.isDecimal(debt)) throw new TypeError('decimal strings required');
  // A sign or unit error is not a health factor (DFS-20261218-S02): negative
  // collateral or debt, and a threshold outside (0, 1] (e.g. 80 for 80%),
  // withhold the figure instead of publishing it as observed.
  if (D.isZero(debt)) return { status: 'withheld', value: null, reason: 'no_debt' };
  if (debt.startsWith('-')) return { status: 'withheld', value: null, reason: 'invalid_debt' };
  if (collateral.startsWith('-')) return { status: 'withheld', value: null, reason: 'invalid_collateral' };
  if (threshold.startsWith('-') || D.isZero(threshold) || D.cmp(threshold, '1') > 0) return { status: 'withheld', value: null, reason: 'invalid_threshold' };
  return { status: 'observed', value: D.divBelowOne(D.mul(collateral, threshold), debt, 4) };
}

/**
 * Which statements a correction replaces. statements: [{ id, effective_at, inputs: [input ids], value }]
 * correction: { class, input, effective_at, value|null, evidence }
 *   evidence_correction / calculation_defect: replaces statements at that
 *     effective time that read the input. It never creates a new event: a
 *     correction of 10:00 debt is not a new borrow.
 *   new_observation: a new statement at its own effective time; earlier
 *     publications stay.
 *   distribution_restriction: no statement changes; channels are limited.
 */
export function supersede(statements, correction, recompute) {
  const cls = correction.class;
  if (cls === 'new_observation') {
    if (!correction.evidence) throw new TypeError('a new observation needs its own evidence');
    return { replaced: [], unaffected: statements.map((s) => s.id).sort(), added: [recompute(correction)], restricted: null };
  }
  if (cls === 'distribution_restriction') {
    return { replaced: [], unaffected: statements.map((s) => s.id).sort(), added: [], restricted: { channels: [...correction.channels].sort() } };
  }
  if (cls === 'evidence_correction' || cls === 'calculation_defect' || cls === 'methodology_restatement') {
    const hit = statements.filter((s) => s.inputs.includes(correction.input) && (cls === 'methodology_restatement' || s.effective_at === correction.effective_at));
    const replaced = hit.map((s) => ({ id: s.id, effective_at: s.effective_at, before: s.value, after: recompute({ ...correction, statement: s }) }));
    return { replaced, unaffected: statements.filter((s) => !hit.includes(s)).map((s) => s.id).sort(), added: [], restricted: null };
  }
  if (cls === 'withdrawal') {
    const hit = statements.filter((s) => s.inputs.includes(correction.input));
    return { replaced: hit.map((s) => ({ id: s.id, effective_at: s.effective_at, before: s.value, after: { status: 'withdrawn', value: null } })),
      unaffected: statements.filter((s) => !hit.includes(s)).map((s) => s.id).sort(), added: [], restricted: null };
  }
  return { replaced: [], unaffected: statements.map((s) => s.id).sort(), added: [], restricted: null };
}

/** A sponsor request cannot modify the common baseline. A permitted client variant is a distinct object with its own assumptions, approval and identity. */
export function sponsorRequest(baseline, request) {
  if (request.target === 'baseline') return { ok: false, reason: 'sponsor_cannot_modify_baseline', baseline_unchanged: true };
  if (!request.approval || !request.approval.by || !request.approval.at) return { ok: false, reason: 'variant_requires_approval' };
  if (!request.assumptions || !Object.keys(request.assumptions).length) return { ok: false, reason: 'variant_requires_stated_assumptions' };
  const variant = { id: `${baseline.id}~client~${request.client_id}`, of: baseline.id, client_id: request.client_id,
    assumptions: { ...request.assumptions }, approval: { ...request.approval }, common_baseline: false };
  return { ok: true, variant, baseline_unchanged: true };
}

/* ---------- sealed dual review ---------- */

/**
 * At least two independent assessments are sealed (only a commitment is
 * visible) until every assigned reviewer's is in. A commitment covers a random
 * nonce, revealed with the assessment, so nobody can find a judgment by trying
 * all of them. A conflicted reviewer recuses. A missing review is pending.
 * Disagreement, or reviewers who agree that they cannot judge, withholds until
 * adjudicated. An approval is bound
 * to the evidence and artifact digests; changing either invalidates it.
 */
export class ReviewPanel {
  constructor({ case_id, evidence_digest, artifact_digest, reviewers, conflicts = [] }) {
    this.case_id = case_id;
    this.evidence_digest = evidence_digest;
    this.artifact_digest = artifact_digest;
    this.conflicts = new Set(conflicts);
    const named = [...new Set(reviewers)];
    this.reviewers = named.filter((r) => !this.conflicts.has(r));
    this.recused = named.filter((r) => this.conflicts.has(r)).sort();
    this.sealed = new Map();
    this.adjudication = null;
  }
  submit(reviewer, assessment, { nonce = hex(crypto.getRandomValues(new Uint8Array(16))) } = {}) {
    if (this.conflicts.has(reviewer)) return { ok: false, reason: 'recused_conflict' };
    if (!this.reviewers.includes(reviewer)) return { ok: false, reason: 'not_assigned' };
    if (this.sealed.has(reviewer)) return { ok: false, reason: 'already_sealed' };
    if (!JUDGMENTS.includes(assessment.judgment)) return { ok: false, reason: 'unknown_judgment' };
    const body = { reviewer, ...assessment, evidence_digest: this.evidence_digest, artifact_digest: this.artifact_digest, nonce };
    this.sealed.set(reviewer, { body, commitment: digest(body) });
    return { ok: true, commitment: digest(body) };
  }
  /** Two or more reviewers, and every one of them has answered. */
  complete() { return this.reviewers.length >= 2 && this.reviewers.every((r) => this.sealed.has(r)); }
  /** What anyone can see before all are in: commitments only, never contents. */
  visible() {
    return { case_id: this.case_id, commitments: [...this.sealed.entries()].map(([r, s]) => ({ reviewer: r, commitment: s.commitment })).sort((a, b) => cmp(a.reviewer, b.reviewer)),
      recused: this.recused, revealed: this.complete() ? this.compare() : null };
  }
  compare() {
    if (!this.complete()) return { state: 'pending', missing: this.reviewers.filter((r) => !this.sealed.has(r)).sort(), ...(this.reviewers.length < 2 ? { reason: 'second_reviewer_needed' } : {}) };
    const assessments = [...this.sealed.values()].map((s) => s.body).sort((x, y) => cmp(x.reviewer, y.reviewer));
    const [a] = assessments;
    const stale = assessments.some((x) => x.evidence_digest !== this.evidence_digest || x.artifact_digest !== this.artifact_digest);
    if (stale) return { state: 'invalidated', reason: 'digest_changed' };
    const agree = assessments.every((x) => x.judgment === a.judgment && (x.decision ?? null) === (a.decision ?? null));
    // Agreeing that nobody can judge approves nothing.
    if (agree && CLASSES.includes(a.judgment)) return { state: 'approved', judgment: a.judgment, decision: a.decision ?? null, assessments };
    if (this.adjudication && this.adjudication.evidence_digest === this.evidence_digest && this.adjudication.artifact_digest === this.artifact_digest) {
      return { state: 'adjudicated', judgment: this.adjudication.judgment, decision: this.adjudication.decision ?? null, by: this.adjudication.by, assessments };
    }
    return { state: 'withheld', reason: agree ? a.judgment : 'substantive_disagreement', assessments };
  }
  adjudicate({ by, judgment, decision }) {
    if (this.reviewers.includes(by) || this.conflicts.has(by)) return { ok: false, reason: 'adjudicator_must_be_independent' };
    if (this.compare().state === 'pending') return { ok: false, reason: 'judgments_not_sealed' };
    if (!CLASSES.includes(judgment)) return { ok: false, reason: 'unknown_judgment' };
    this.adjudication = { by, judgment, decision, evidence_digest: this.evidence_digest, artifact_digest: this.artifact_digest };
    return { ok: true };
  }
  /** New evidence or a new artifact: every earlier approval or adjudication stops counting. */
  changeDigests({ evidence_digest = this.evidence_digest, artifact_digest = this.artifact_digest }) {
    this.evidence_digest = evidence_digest;
    this.artifact_digest = artifact_digest;
  }
}

/* ---------- reviewer study ---------- */

/**
 * reference: { case_id: { judgment, material: bool } } stored apart from responses.
 * responses: [{ reviewer, case_id, judgment, minutes, round: 1|2, set: 'calibration'|'held_out', complete: bool }]
 */
export function reviewerStudy(reference, responses) {
  const confusion = {};
  let material = 0, pending = 0, effort = 0;
  const counts = { no_judgment: 0, insufficient_evidence: 0 };
  const bySet = {};
  for (const r of responses) {
    if (!r.complete) { pending++; continue; }
    effort += r.minutes || 0;
    const ref = reference[r.case_id];
    if (!ref) continue;
    const key = `${ref.judgment}→${r.judgment}`;
    confusion[key] = (confusion[key] || 0) + 1;
    if (r.judgment in counts) counts[r.judgment]++;
    // An abstention (no_judgment) is counted on its own, not as a disagreement.
    if (r.judgment !== ref.judgment && r.judgment !== 'no_judgment' && ref.material) material++;
    const s = (bySet[r.set || 'calibration'] ||= { n: 0, agree: 0 });
    s.n++; if (r.judgment === ref.judgment) s.agree++;
  }
  // Reversals: the same reviewer answering a repeated case differently.
  const reversals = [];
  const firsts = new Map();
  for (const r of responses.filter((x) => x.complete).sort((a, b) => (a.round || 1) - (b.round || 1))) {
    const k = `${r.reviewer}|${r.case_id}`;
    if (!firsts.has(k)) firsts.set(k, r.judgment);
    else if (firsts.get(k) !== r.judgment) reversals.push({ reviewer: r.reviewer, case_id: r.case_id, from: firsts.get(k), to: r.judgment });
  }
  // Shared conclusions checked against the evidence: two or more reviewers
  // agreeing with each other but not with the reference is a shared error,
  // which agreement alone would hide.
  const byCase = new Map();
  for (const r of responses.filter((x) => x.complete && x.judgment !== 'no_judgment' && (x.round || 1) === 1)) {
    if (!byCase.has(r.case_id)) byCase.set(r.case_id, []);
    byCase.get(r.case_id).push(r.judgment);
  }
  const shared_errors = [...byCase.entries()].filter(([c, js]) => reference[c] && js.length >= 2 && new Set(js).size === 1 && js[0] !== reference[c].judgment)
    .map(([c, js]) => ({ case_id: c, shared: js[0], reference: reference[c].judgment })).sort((a, b) => cmp(a.case_id, b.case_id));
  return {
    shared_errors,
    confusion: Object.fromEntries(Object.entries(confusion).sort((a, b) => cmp(a[0], b[0]))),
    material_disagreements: material, reversals, review_minutes: effort,
    no_judgment: counts.no_judgment, insufficient_evidence: counts.insufficient_evidence, pending,
    by_set: Object.fromEntries(Object.entries(bySet).sort((a, b) => cmp(a[0], b[0]))),
  };
}

/* ---------- notices ---------- */

/**
 * An authorised, version-specific status. Only the final authority may issue
 * it. deliveries: [{ channel, recipient, state }] where state is one of
 * NOTICE_STATES; a delivered notice is not a confirmed reading.
 */
export function buildNotice({ caseFile, authority, version, version_digest = null, panel = null, effective_at, outcome, deliveries = [] }) {
  if (authority !== caseFile.opened.final_authority) return { ok: false, reason: 'not_authorised' };
  // Approval is bound to one publication version: the panel's sealed result
  // must be approved or adjudicated for exactly the artifact digest of the
  // version this notice publishes. An approval for an earlier or later
  // artifact, or one invalidated by an edit, issues nothing.
  let approval = null;
  if (panel) {
    const r = panel.compare();
    if (r.state !== 'approved' && r.state !== 'adjudicated') return { ok: false, reason: 'not_approved', state: r.state };
    if (panel.case_id !== caseFile.opened.case_id) return { ok: false, reason: 'approval_for_another_case' };
    if (typeof version_digest !== 'string' || version_digest !== panel.artifact_digest) {
      return { ok: false, reason: 'approval_not_for_this_version', approved_artifact: panel.artifact_digest, version_digest };
    }
    approval = { state: r.state, judgment: r.judgment, artifact_digest: panel.artifact_digest, evidence_digest: panel.evidence_digest,
      commitments: panel.visible().commitments };
  }
  for (const d of deliveries) {
    if (!CHANNELS.includes(d.channel)) throw new TypeError(`unknown channel ${d.channel}`);
    if (!NOTICE_STATES.includes(d.state)) throw new TypeError(`unknown delivery state ${d.state}`);
  }
  const tally = Object.fromEntries(NOTICE_STATES.map((s) => [s, deliveries.filter((d) => d.state === s).length]));
  const byChannel = Object.fromEntries(CHANNELS.map((c) => [c, Object.fromEntries(NOTICE_STATES.map((s) => [s, deliveries.filter((d) => d.channel === c && d.state === s).length]))]));
  return {
    ok: true,
    notice: {
      case_id: caseFile.opened.case_id, version, version_digest, approval, effective_at,
      changed: outcome.replaced.map((r) => ({ id: r.id, effective_at: r.effective_at, before: r.before, after: r.after })),
      unaffected: outcome.unaffected,
      added: outcome.added,
      withheld: outcome.replaced.filter((r) => r.after && r.after.status === 'withheld').map((r) => r.id),
      restricted_channels: outcome.restricted ? outcome.restricted.channels : null,
      offline_copies: 'Copies already downloaded cannot be retracted; this notice states what changed in them.',
      case_head: caseFile.verify().head,
    },
    deliveries: { tally, by_channel: byChannel, confirmed_reading: tally.read_confirmed },
  };
}

/* ---------- helpers ---------- */

function digest(x) { return 'sha256:' + hex(sha256(new TextEncoder().encode(canonicalJson(x)))); }
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
function hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
