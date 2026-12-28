// worker/lib/inclusion.js
// ----------------------------------------------------------------------------
// Published inclusion policy and the excluded/unranked queue (#153).
// Policy text: docs/methodology/inclusion-policy.md. Storage:
// migrations/0024_inclusion_decisions.sql.
//
// evaluate(facts, policy) is pure: the same facts and policy version always
// give the same decision and reasons. Criteria are evidence-based (identity,
// class, independent sources, attributable supply, data age), never
// editorial, and do not inherit the wallet dashboard's spam filter
// (worker/lib/spam-filter.js stays as it is for personal dashboards).
// ----------------------------------------------------------------------------

export const POLICY_URL = '/methodology/inclusion-policy/';

import { CLASS_NAMES, UNCLASSIFIED } from './classification.js';
import { _internals as R } from './registry.js';

export const DECISIONS = Object.freeze(['pending', 'included', 'unranked', 'excluded']);

/** Reason codes. Codes are added, never renamed. */
export const REASONS = Object.freeze({
  // exclusion
  identityUnresolved: 'identity-unresolved',
  tickerCloneImpersonation: 'ticker-clone-impersonation',
  duplicateRepresentation: 'duplicate-representation',
  // catalogued but unranked
  classUnassigned: 'class-unassigned',
  classUnsupported: 'class-unsupported',
  insufficientIndependentSources: 'insufficient-independent-sources',
  supplyNotAttributable: 'supply-not-attributable',
  staleData: 'stale-data',
  licensingRestriction: 'licensing-restriction',
  // not yet evaluated
  notEvaluated: 'not-evaluated',
  // override
  stewardDecision: 'steward-decision',
});

export const EXCLUSION_REASONS = Object.freeze([
  REASONS.identityUnresolved, REASONS.tickerCloneImpersonation, REASONS.duplicateRepresentation,
]);
export const UNRANKED_REASONS = Object.freeze([
  REASONS.classUnassigned, REASONS.classUnsupported, REASONS.insufficientIndependentSources, REASONS.supplyNotAttributable,
  REASONS.staleData, REASONS.licensingRestriction,
]);

/**
 * Policy versions. A version is immutable once published; tightening a
 * criterion is a new version with a later effective date.
 */
export const POLICY_V1 = Object.freeze({
  version: '1.0.0',
  effective_from: Date.UTC(2026, 11, 1), // 2026-12-01
  catalogue: { identity: ['resolved'] },
  rank: {
    min_independent_sources: 2,
    max_data_age_s: 2 * 86400,
    require_class: true,
    // A class outside #151's vocabulary is not a class: unranked with
    // class-unsupported, never ranked or rated as if it were one.
    class_vocabulary: CLASS_NAMES,
    require_attributable_supply: true,
  },
  risk_rating: { min_independent_sources: 2 },
  impersonation: {
    // A ticker equal to one of these, on a token that is not that chain's
    // native asset, is a signal only. It excludes nothing on its own: a
    // corroborated token with a resolved identity is included.
    native_tickers: ['ETH', 'BTC', 'BNB', 'MATIC', 'POL', 'AVAX', 'FTM', 'SOL', 'TRX', 'ARB', 'OP', 'CELO', 'GNO', 'XDAI', 'GLMR', 'MOVR', 'KAVA', 'CRO', 'METIS'],
    // Lure markers in a name or symbol: a URL or domain, or a call to act.
    lure_markers: ['://', 'www.', '.com', '.io', '.org', '.xyz', '.net', 'claim', 'visit', 'airdrop', 'reward', 'voucher', 'redeem'],
    min_corroborating_sources: 1,
  },
});

export const POLICIES = Object.freeze([POLICY_V1]);

/** The policy version in force at time t (unix ms), from a list of versions. */
export function policyAt(t, policies = POLICIES) {
  const live = policies.filter((p) => p.effective_from <= t).sort((a, b) => b.effective_from - a.effective_from);
  return live[0] || null;
}

/**
 * Impersonation signals from a subject's symbol and name. Signals are
 * evidence for the decision, not a decision: exclusion also needs the
 * subject to lack corroborating sources.
 */
export function impersonationSignals({ symbol, name, is_native = false } = {}, policy = POLICY_V1) {
  const out = [];
  const sym = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (sym && !is_native && policy.impersonation.native_tickers.includes(sym)) out.push('native-ticker-collision');
  const text = `${symbol || ''} ${name || ''}`.toLowerCase();
  if (policy.impersonation.lure_markers.some((m) => text.includes(m))) out.push('lure-marker');
  return out;
}

/**
 * Pure evaluator. facts = {
 *   identity: 'resolved' | 'unresolved' | 'ambiguous' | undefined (not evaluated),
 *   class: primary class or null, independent_sources: integer,
 *   supply_attributable: boolean, data_age_s: integer, duplicate_of: subject id or null,
 *   licence_restricted: boolean, symbol, name, is_native, registered_ticker_collision: boolean,
 *   under_review: boolean,
 * }
 * Returns { decision, reasons, risk_rating_eligible, under_review, signals, policy_version }.
 */
export function evaluate(facts, policy = POLICY_V1) {
  if (!policy || typeof policy.version !== 'string') throw new TypeError('a policy version is required');
  const f = facts || {};
  const base = { policy_version: policy.version, under_review: !!f.under_review, risk_rating_eligible: false };
  if (f.identity === undefined || f.identity === null) {
    return { ...base, decision: 'pending', reasons: [REASONS.notEvaluated], signals: [] };
  }
  const signals = impersonationSignals(f, policy);
  if (f.registered_ticker_collision) signals.push('registered-ticker-collision');
  const sources = Number.isInteger(f.independent_sources) ? f.independent_sources : 0;

  // Exclusion: not a distinct, real subject (or not one we can tell apart).
  const excluded = [];
  if (!policy.catalogue.identity.includes(f.identity)) excluded.push(REASONS.identityUnresolved);
  if (signals.length && sources < policy.impersonation.min_corroborating_sources) excluded.push(REASONS.tickerCloneImpersonation);
  if (f.duplicate_of) excluded.push(REASONS.duplicateRepresentation);
  if (excluded.length) return { ...base, decision: 'excluded', reasons: excluded, signals };

  // Catalogued but unranked: real, but the evidence does not support a rank.
  const r = policy.rank;
  const unranked = [];
  if (r.require_class && (!f.class || f.class === UNCLASSIFIED)) unranked.push(REASONS.classUnassigned);
  else if (r.require_class && r.class_vocabulary && !r.class_vocabulary.includes(f.class)) unranked.push(REASONS.classUnsupported);
  if (sources < r.min_independent_sources) unranked.push(REASONS.insufficientIndependentSources);
  if (r.require_attributable_supply && f.supply_attributable !== true) unranked.push(REASONS.supplyNotAttributable);
  if (!Number.isFinite(f.data_age_s) || f.data_age_s > r.max_data_age_s) unranked.push(REASONS.staleData);
  if (f.licence_restricted) unranked.push(REASONS.licensingRestriction);
  if (unranked.length) return { ...base, decision: 'unranked', reasons: unranked, signals };

  return {
    ...base, decision: 'included', reasons: [], signals,
    risk_rating_eligible: sources >= policy.risk_rating.min_independent_sources,
  };
}

// ---- storage -----------------------------------------------------------------

function newDecisionId() {
  return 'inc_' + crypto.randomUUID().replace(/-/g, '');
}

function json(v) { return JSON.stringify(v); }

async function currentRow(db, subject) {
  return db.prepare(
    `SELECT * FROM inclusion_decisions
      WHERE subject_type = ? AND subject_id = ? AND superseded_at IS NULL`,
  ).bind(subject.subject_type, subject.subject_id).first();
}

function sameDecision(row, d) {
  return row && row.policy_version === d.policy_version && row.decision === d.decision
    && row.reasons === json(d.reasons) && !!row.under_review === !!d.under_review
    && !!row.risk_rating_eligible === !!d.risk_rating_eligible && row.decided_by_kind === d.decided_by_kind
    // A steward decision is also who made it, why and until when: renewing one is a new decision.
    && (d.decided_by_kind !== 'steward' || (row.decided_by === d.decided_by && row.override_reason === d.override_reason && row.override_expires_at === d.override_expires_at));
}

/**
 * Record a decision as the subject's current one, superseding the previous.
 * Re-recording an identical decision is a no-op. A job decision does not
 * replace a steward override that has not expired.
 *   rec = { subject: {subject_type, subject_id}, result (from evaluate) | override,
 *           evidence, class, chains, decided_at, decided_by, review_by }
 * Override = { decision, reason, actor, expires_at } (steward, #117).
 */
export async function recordDecision(db, rec) {
  const p = await prepareDecision(db, rec);
  if (p.result !== 'ready') return p;
  await db.batch(p.statements);
  return { result: 'applied', decision_id: p.decision_id, superseded: p.superseded };
}

/**
 * The statements recordDecision() would commit, without committing them, so
 * a caller can put them in one batch with other writes (the #241 universe
 * route batches them with the audit row). Returns the same results as
 * recordDecision for a no-op or a rejection, else
 * { result: 'ready', decision_id, superseded, statements }.
 */
export async function prepareDecision(db, rec) {
  const { subject, decided_at } = rec;
  if (!subject?.subject_type || !subject?.subject_id) throw new TypeError('subject is required');
  if (!Number.isInteger(decided_at)) throw new TypeError('decided_at (unix ms) is required');
  let d;
  if (rec.override) {
    const o = rec.override;
    if (!DECISIONS.includes(o.decision)) throw new TypeError('override.decision is not a decision');
    if (!o.reason || !o.actor || !Number.isInteger(o.expires_at)) {
      return { result: 'rejected-missing-evidence', reason: 'a steward override needs actor, reason and expiry' };
    }
    d = {
      policy_version: rec.policy_version || POLICY_V1.version, decision: o.decision,
      reasons: o.decision === 'included' ? [] : [REASONS.stewardDecision], under_review: !!o.under_review,
      risk_rating_eligible: false, decided_by_kind: 'steward', decided_by: o.actor,
      override_reason: o.reason, override_expires_at: o.expires_at,
    };
  } else {
    const r = rec.result;
    if (!r || !DECISIONS.includes(r.decision)) throw new TypeError('result from evaluate() is required');
    d = { ...r, decided_by_kind: 'job', decided_by: rec.decided_by || 'job:unknown', override_reason: null, override_expires_at: null };
  }

  const prev = await currentRow(db, subject);
  if (sameDecision(prev, d)) return { result: 'no-op', decision_id: prev.decision_id };
  if (prev && prev.decided_at > decided_at) {
    return { result: 'rejected-conflict', reason: 'a later decision is already current' };
  }
  if (prev && prev.decided_by_kind === 'steward' && d.decided_by_kind === 'job' && prev.override_expires_at > decided_at) {
    return { result: 'rejected-conflict', reason: `steward override in force until ${prev.override_expires_at}` };
  }
  const id = newDecisionId();
  const stmts = [];
  // Close the current row first (one current row per subject is a unique
  // index); its superseded_by foreign key is deferred to the batch commit,
  // by which time the new row exists.
  if (prev) {
    stmts.push(db.prepare(
      'UPDATE inclusion_decisions SET superseded_at = ?, superseded_by = ? WHERE decision_id = ?',
    ).bind(decided_at, id, prev.decision_id));
  }
  stmts.push(db.prepare(
    `INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision,
       reasons, evidence, risk_rating_eligible, under_review, class, chains, decided_at, decided_by_kind,
       decided_by, review_by, override_reason, override_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, subject.subject_type, subject.subject_id, d.policy_version, d.decision, json(d.reasons),
    json(rec.evidence ?? {}), d.risk_rating_eligible ? 1 : 0, d.under_review ? 1 : 0, rec.class ?? null,
    json(rec.chains ?? []), decided_at, d.decided_by_kind, d.decided_by, rec.review_by ?? null,
    d.override_reason, d.override_expires_at));
  return { result: 'ready', decision_id: id, superseded: prev?.decision_id ?? null, statements: stmts };
}

/** The subject's current decision row as stored, or null (#241 universe route). */
export async function currentDecision(db, subject) {
  return (await currentRow(db, subject)) ?? null;
}

/** How many decisions the subject has ever had: its version for compare-and-swap (#241). */
export async function decisionCount(db, subject) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM inclusion_decisions WHERE subject_type = ? AND subject_id = ?')
    .bind(subject.subject_type, subject.subject_id).first();
  return r ? r.n : 0;
}

// Once a steward override runs out the policy applies again (policies/inclusion.md).
// Until the job has applied it, nothing has been decided: the subject is pending.
const EXPIRED_SQL = "(decided_by_kind = 'steward' AND override_expires_at <= ?)";
const expired = (r, t) => r.decided_by_kind === 'steward' && r.override_expires_at <= t;

/** A stored decision as it stands at time t. */
function rowOut(r, t) {
  const out = decisionOut(r);
  return expired(r, t) ? { ...out, decision: 'pending', reasons: [REASONS.notEvaluated], under_review: false, risk_rating_eligible: false, override_expired: true } : out;
}
function decisionOut(r) {
  return {
    decision_id: r.decision_id, subject_type: r.subject_type, subject_id: r.subject_id, decision: r.decision,
    reasons: JSON.parse(r.reasons), policy_version: r.policy_version, decided_at: r.decided_at,
    decided_by_kind: r.decided_by_kind, under_review: !!r.under_review,
    risk_rating_eligible: !!r.risk_rating_eligible, class: r.class, chains: JSON.parse(r.chains),
    review_by: r.review_by, override_expires_at: r.override_expires_at,
  };
}

/**
 * The decision in force at time t for every subject, in one statement
 * (#157 list reads), as known at `knownAt`. Same rule as decisionAt: latest
 * decided_at <= t and not superseded by t. A decision is recorded when it is
 * made, so one made after `knownAt` was not known then. Returns Map
 * "subject_type|subject_id" -> decision.
 */
export async function decisionsAt(db, t, knownAt = t) {
  const by = Math.min(t, knownAt);
  const { results } = await db.prepare(
    `SELECT * FROM inclusion_decisions
      WHERE decided_at <= ? AND (superseded_at IS NULL OR superseded_at > ?)
      ORDER BY subject_type, subject_id, decided_at DESC`,
  ).bind(by, by).all();
  const out = new Map();
  for (const r of results) {
    const k = `${r.subject_type}|${r.subject_id}`;
    if (!out.has(k)) out.set(k, rowOut(r, t));
  }
  return out;
}

/** The decision in force for a subject at time t (default: current), as known at `knownAt`. */
export async function decisionAt(db, subject, t, knownAt = t) {
  const by = Math.min(t, knownAt);
  const r = t === undefined
    ? await currentRow(db, subject)
    : await db.prepare(
      `SELECT * FROM inclusion_decisions
        WHERE subject_type = ? AND subject_id = ? AND decided_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)
        ORDER BY decided_at DESC LIMIT 1`,
    ).bind(subject.subject_type, subject.subject_id, by, by).first();
  return r ? rowOut(r, t ?? Date.now()) : null;
}

/**
 * The public queue: current excluded and unranked subjects, with reason,
 * decision date and policy version, filterable by reason, class and chain.
 * Counts reconcile to the universe denominator:
 *   included + unranked + excluded + pending = catalogued
 * where catalogued subjects without a decision row are counted as pending.
 * A read failure answers 'unavailable', never an empty queue.
 * `asOf` and `knownAt` read the queue as it was: the decisions made by the
 * earlier of the two, counted over the subjects catalogued then.
 */
export async function inclusionQueue(db, { reason, class: cls, chain, asOf, knownAt = asOf, now = Date.now() } = {}) {
  try {
    const past = asOf === undefined ? null : await decisionsAt(db, asOf, knownAt);
    const queued = past ? [...past.values()].filter((r) => ['excluded', 'unranked'].includes(r.decision)).sort((a, b) => b.decided_at - a.decided_at)
      : (await db.prepare(
        `SELECT * FROM inclusion_decisions
          WHERE superseded_at IS NULL AND decision IN ('excluded', 'unranked') AND NOT ${EXPIRED_SQL}
          ORDER BY decided_at DESC, subject_type, subject_id`,
      ).bind(now).all()).results.map((r) => rowOut(r, now));
    const rows = queued.filter((r) => (!reason || r.reasons.includes(reason))
      && (!cls || r.class === cls) && (!chain || r.chains.includes(chain)));
    const counts = past ? await countsAt(db, past, asOf, knownAt) : await inclusionCounts(db, now);
    return { status: rows.length ? 'populated' : 'empty', policy_url: POLICY_URL, rows, counts };
  } catch (e) {
    return { status: 'unavailable', policy_url: POLICY_URL, rows: null, counts: null, reason: 'registry read failed' };
  }
}

/** inclusionCounts() as it was: `decisions` in force then, and the subjects catalogued then. */
async function countsAt(db, decisions, asOf, knownAt) {
  const { results } = await db.prepare(`SELECT id, asset_kind FROM registry_assets WHERE ${R.AS_OF_SQL}`).bind(...R.asOfBinds(asOf, knownAt)).all();
  const counts = { included: 0, unranked: 0, excluded: 0, pending: 0 };
  for (const d of decisions.values()) counts[d.decision]++;
  const undecided = results.filter((a) => !decisions.has(`${a.asset_kind === 'fungible' ? 'asset' : 'nft_collection'}|${a.id}`)).length;
  counts.pending += undecided;
  counts.catalogued = counts.included + counts.unranked + counts.excluded + counts.pending;
  counts.undecided = undecided;
  return counts;
}

/** Decision counts over the catalogue (registry_assets) plus decided subjects. */
export async function inclusionCounts(db, now = Date.now()) {
  const { results } = await db.prepare(
    `SELECT CASE WHEN ${EXPIRED_SQL} THEN 'pending' ELSE decision END AS state, COUNT(*) AS n FROM inclusion_decisions
      WHERE superseded_at IS NULL GROUP BY state`,
  ).bind(now).all();
  const counts = { included: 0, unranked: 0, excluded: 0, pending: 0 };
  for (const r of results) counts[r.state] = r.n;
  const undecided = await db.prepare(
    `SELECT COUNT(*) AS n FROM registry_assets a
      WHERE NOT EXISTS (SELECT 1 FROM inclusion_decisions d
                         WHERE d.subject_type = CASE a.asset_kind WHEN 'fungible' THEN 'asset' ELSE 'nft_collection' END
                           AND d.subject_id = a.id AND d.superseded_at IS NULL)`,
  ).first();
  counts.pending += undecided.n;
  counts.catalogued = counts.included + counts.unranked + counts.excluded + counts.pending;
  counts.undecided = undecided.n;
  return counts;
}
