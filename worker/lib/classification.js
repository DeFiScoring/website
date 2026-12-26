// worker/lib/classification.js
// ----------------------------------------------------------------------------
// Asset classes, multi-label classification and control facets (issue #151;
// contract docs/data-contracts/classification.md). Stored in registry_labels
// and registry_control_facets (migrations/0018_registry.sql, #150).
//
// Rules:
//   - A versioned class vocabulary. Classes are added and never renamed.
//   - An asset may carry several labels, at most one of them primary. The
//     primary label is chosen by a written precedence rule, or by a steward
//     with a recorded reason.
//   - `unclassified` is an outcome, never a stored default. Nothing is
//     classified for lack of evidence, and never by matching a string or a
//     regular expression against a provider's name or free-text category.
//   - Control facets are dated, sourced facts in which `none` (verified
//     absent) and `unknown` (not assessed) are never merged.
// ----------------------------------------------------------------------------

import {
  RegistryError, validateProvenance, registryAvailable, _internals as R,
} from './registry.js';

export const VOCABULARY_VERSION = '1.0.0';
export const METHODOLOGY_URL = '/methodology/#classification';

// Order = primary-class precedence (first wins). See the contract, §3.
export const CLASSES = Object.freeze({
  nft_collection: {
    added_in: '1.0.0',
    definition: 'A set of non-fungible tokens issued under one collection contract or mint authority.',
    inclusion_test: 'The subject is a col_ id, or its deployments are ERC-721/ERC-1155 or an equivalent non-fungible standard.',
    sub_labels: [],
  },
  receipt: {
    added_in: '1.0.0',
    definition: 'A token whose value is a claim on another asset held elsewhere (wrapper, rebasing receipt, staking receipt, LP share, bridged representation).',
    inclusion_test: 'A registry relationship (wraps, receipt_of, bridged_from, underlying_of) points from this asset to the asset it represents.',
    sub_labels: ['wrapped', 'rebasing', 'staking_receipt', 'lp', 'bridged'],
  },
  stablecoin: {
    added_in: '1.0.0',
    definition: 'A fungible token whose issuer or mechanism aims to hold a fixed value against a reference currency.',
    inclusion_test: 'Issuer documentation or the mechanism states a peg target; the observed price is irrelevant to inclusion.',
    sub_labels: ['fiat_backed', 'crypto_collateralized', 'algorithmic'],
  },
  rwa: {
    added_in: '1.0.0',
    definition: 'A token representing a claim on an off-chain asset (treasuries, credit, real estate, commodities, funds).',
    inclusion_test: 'An identified issuer or custodian holds the off-chain asset and publishes how the token maps to it.',
    sub_labels: ['treasury', 'private_credit', 'real_estate', 'commodity', 'fund'],
  },
  protocol_token: {
    added_in: '1.0.0',
    definition: 'A fungible token issued by or for a protocol (governance, fee or utility).',
    inclusion_test: 'A registry relationship issued_by links the token to a protocol entity, or the protocol documents the token as its own.',
    sub_labels: ['governance', 'utility', 'fee'],
  },
  native_crypto: {
    added_in: '1.0.0',
    definition: 'The native asset of a chain, with no issuer contract.',
    inclusion_test: 'The asset has a slip44 (native) deployment on the chain it secures.',
    sub_labels: [],
  },
});
export const CLASS_NAMES = Object.freeze(Object.keys(CLASSES));
export const UNCLASSIFIED = 'unclassified';

export const FACETS = Object.freeze({
  issuer_control: 'Who can mint or burn supply.',
  freeze: 'Whether any party can freeze or blacklist holders.',
  upgrade: 'Who can change the contract logic (proxy admin, timelock).',
  custody: 'Who holds the backing assets or keys.',
});
export const FACET_NAMES = Object.freeze(Object.keys(FACETS));
export const FACET_VALUE_STATES = Object.freeze(['value', 'none', 'unknown']);

export const CLASSIFICATION_STATUS = Object.freeze({
  classified: 'classified', multiLabelled: 'multi-labelled', unclassified: 'unclassified',
});

// ---------------------------------------------------------------------------
// Provider categories → classes: exact, per-provider tables only.
// ---------------------------------------------------------------------------

// Exact provider category strings that have been reviewed. Anything not in
// here (including a protocol's display name) is `unclassified`. Adding an
// entry is a reviewed change, not a pattern.
export const PROVIDER_CATEGORY_MAP = Object.freeze({
  'synthetic-provider': Object.freeze({
    'Stablecoins': { label: 'stablecoin' },
    'RWA': { label: 'rwa' },
    'Liquid Staking': { label: 'receipt', sub_label: 'staking_receipt' },
  }),
});

/** Map a provider row's category to a class. Never guesses. */
export function mapProviderCategory(provider, category) {
  const table = PROVIDER_CATEGORY_MAP[provider];
  const hit = table && typeof category === 'string' ? table[category] : undefined;
  return hit ? { status: CLASSIFICATION_STATUS.classified, ...hit } : { status: CLASSIFICATION_STATUS.unclassified, label: null };
}

// ---------------------------------------------------------------------------
// Pure classification
// ---------------------------------------------------------------------------

export function validateLabel(label, subLabel) {
  const cls = CLASSES[label];
  if (!cls) throw new RegistryError('BAD_LABEL', `unknown class ${label} (vocabulary ${VOCABULARY_VERSION})`);
  if (subLabel != null && !cls.sub_labels.includes(subLabel)) {
    throw new RegistryError('BAD_LABEL', `sub-label ${subLabel} is not defined for ${label}`);
  }
}

/** Primary class by precedence (CLASSES order) unless one row is marked primary. */
export function choosePrimary(labels) {
  const live = (labels || []).filter((l) => l && CLASSES[l.label]);
  const marked = live.find((l) => l.is_primary === 1 || l.is_primary === true);
  if (marked) return marked.label;
  for (const c of CLASS_NAMES) if (live.some((l) => l.label === c)) return c;
  return null;
}

/** Summarize a subject's labels: classified | multi-labelled | unclassified. */
export function classify(labels) {
  const live = (labels || []).filter((l) => l && CLASSES[l.label] && l.state !== 'disputed');
  const distinct = [...new Set(live.map((l) => l.label))];
  if (!distinct.length) return { status: CLASSIFICATION_STATUS.unclassified, primary: null, labels: [] };
  return {
    status: distinct.length > 1 ? CLASSIFICATION_STATUS.multiLabelled : CLASSIFICATION_STATUS.classified,
    primary: choosePrimary(live),
    labels: distinct.sort((a, b) => CLASS_NAMES.indexOf(a) - CLASS_NAMES.indexOf(b)),
  };
}

/** Serialize a facet row for the API: `none` and `unknown` never collapse. */
export function serializeFacet(facet, row) {
  if (!row) {
    return { facet, value_state: 'unknown', value: null, reason: 'not-assessed', as_of: null, source_ref: null };
  }
  return {
    facet,
    value_state: row.value_state,
    value: row.value_state === 'value' ? row.value : null,
    reason: row.value_state === 'none' ? 'verified-absent' : row.value_state === 'unknown' ? 'not-assessed' : null,
    as_of: row.valid_from,
    observed_at: row.observed_at,
    source_ref: row.source_ref,
    evidence_locator: row.evidence_locator,
  };
}

// ---------------------------------------------------------------------------
// Writes (each with provenance, reason and events, in one batch)
// ---------------------------------------------------------------------------

async function batchOp(db, ev, prov, steps) {
  R.validateEvent(ev); validateProvenance(prov);
  if (ev.eventKey && await R.eventExists(db, ev.eventKey)) return { status: 'no-op' };
  const stmts = [];
  steps.forEach((st, i) => {
    stmts.push(st.stmt);
    stmts.push(R.eventStmt(db, { ...st.event, reason: ev.reason,
      eventKey: ev.eventKey ? (i === 0 ? ev.eventKey : `${ev.eventKey}#${i}`) : undefined }, prov));
  });
  try { await db.batch(stmts); } catch (e) { return R.classify(e); }
  return { status: 'applied' };
}

/**
 * Assert a label. If the same open label exists from another source, it is
 * marked `corroborated` instead of duplicated. Marking primary closes no other
 * label: an existing open primary must be demoted first (unique index).
 */
export async function assertLabel(db, { subjectId, label, subLabel = null, primary = false, confidence = 'medium', effectiveAt }, prov, ev) {
  validateProvenance(prov); R.validateEvent(ev);
  const id = R.requireId(subjectId);
  validateLabel(label, subLabel);
  const at = effectiveAt ?? prov.observedAt;
  const open = await db.prepare(`SELECT * FROM registry_labels WHERE subject_id = ? AND label = ?
    AND sub_label IS ? AND valid_to IS NULL`).bind(id, label, subLabel).first();
  if (open) {
    if (open.source_ref === prov.sourceRef) return { status: 'no-op', reason: 'already asserted by this source' };
    return batchOp(db, ev, prov, [{
      stmt: db.prepare(`UPDATE registry_labels SET state = 'corroborated' WHERE id = ? AND valid_to IS NULL`).bind(open.id),
      event: { op: 'corroborate-label', subjectId: id, table: 'registry_labels', rowRef: open.id,
        before: { state: open.state, source_ref: open.source_ref }, after: { state: 'corroborated', second_source: prov.sourceRef } },
    }]);
  }
  return batchOp(db, ev, prov, [{
    stmt: db.prepare(`INSERT INTO registry_labels (subject_id, label, sub_label, is_primary, confidence, valid_from, ${R.PROV_SQL})
      VALUES (?, ?, ?, ?, ?, ?, ${R.PROV_QS})`).bind(id, label, subLabel, primary ? 1 : 0, confidence, at, ...R.provValues(prov)),
    event: { op: 'assert-label', subjectId: id, table: 'registry_labels', rowRef: null,
      after: { label, sub_label: subLabel, primary, vocabulary: VOCABULARY_VERSION } },
  }]);
}

/** Expire a label at `effectiveAt` (closed, never deleted). */
export async function expireLabel(db, { labelRowId, effectiveAt }, prov, ev) {
  validateProvenance(prov); R.validateEvent(ev);
  const row = await db.prepare('SELECT * FROM registry_labels WHERE id = ?').bind(labelRowId).first();
  if (!row) return { status: 'not-found' };
  if (row.valid_to != null) return { status: 'rejected-conflict', error: 'label already expired' };
  return batchOp(db, ev, prov, [{
    stmt: db.prepare(`UPDATE registry_labels SET state = CASE state WHEN 'disputed' THEN state ELSE 'expired' END, valid_to = ?, closed_at = ? WHERE id = ? AND valid_to IS NULL`)
      .bind(Math.max(effectiveAt, row.valid_from), prov.recordedAt, row.id),
    event: { op: 'expire-label', subjectId: row.subject_id, table: 'registry_labels', rowRef: row.id,
      before: { state: row.state }, after: { state: 'expired', effective_at: effectiveAt } },
  }]);
}

/**
 * Record a control facet. The open row for (subject, facet) is closed at
 * `effectiveAt` and the new fact opened, so earlier values (including
 * `unknown`) stay visible as of earlier times.
 */
export async function setFacet(db, { subjectId, facet, valueState, value = null, effectiveAt }, prov, ev) {
  validateProvenance(prov); R.validateEvent(ev);
  const id = R.requireId(subjectId);
  if (!FACETS[facet]) throw new RegistryError('BAD_FACET', `unknown facet ${facet}`);
  if (!FACET_VALUE_STATES.includes(valueState)) throw new RegistryError('BAD_FACET', `value_state ${valueState}`);
  if ((valueState === 'value') !== (value != null && value !== '')) {
    throw new RegistryError('BAD_FACET', 'a value is required for value_state "value" and forbidden otherwise');
  }
  const at = effectiveAt ?? prov.observedAt;
  const open = await db.prepare('SELECT * FROM registry_control_facets WHERE subject_id = ? AND facet = ? AND valid_to IS NULL')
    .bind(id, facet).first();
  const steps = [];
  if (open) {
    if (open.valid_from > at) return { status: 'rejected-conflict', error: 'a later fact is already recorded' };
    if (open.value_state === valueState && open.value === value) return { status: 'no-op' };
    steps.push({
      stmt: db.prepare('UPDATE registry_control_facets SET valid_to = ?, closed_at = ? WHERE id = ? AND valid_to IS NULL')
        .bind(at, prov.recordedAt, open.id),
      event: { op: 'set-facet', subjectId: id, table: 'registry_control_facets', rowRef: open.id,
        before: { value_state: open.value_state, value: open.value }, after: { valid_to: at } },
    });
  }
  steps.push({
    stmt: db.prepare(`INSERT INTO registry_control_facets (subject_id, facet, value_state, value, valid_from, ${R.PROV_SQL})
      VALUES (?, ?, ?, ?, ?, ${R.PROV_QS})`).bind(id, facet, valueState, valueState === 'value' ? String(value) : null, at, ...R.provValues(prov)),
    event: { op: 'set-facet', subjectId: id, table: 'registry_control_facets', rowRef: null,
      after: { facet, value_state: valueState, value, effective_at: at } },
  });
  return batchOp(db, ev, prov, steps);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function labelsAsOf(db, subjectId, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', labels: [] };
  const { asOf, knownAt } = R.times(opts);
  const { results } = await db.prepare(`SELECT * FROM registry_labels WHERE subject_id = ? AND ${R.AS_OF_SQL} ORDER BY id`)
    .bind(subjectId, ...R.asOfBinds(asOf, knownAt)).all();
  return { status: 'ok', labels: results, classification: classify(results), methodology_url: METHODOLOGY_URL };
}

/** All four facets for a subject at `asOf`, each serialized; missing = unknown. */
export async function facetsAsOf(db, subjectId, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', facets: [] };
  const { asOf, knownAt } = R.times(opts);
  const { results } = await db.prepare(`SELECT * FROM registry_control_facets WHERE subject_id = ? AND ${R.AS_OF_SQL}
    ORDER BY valid_from DESC, id DESC`).bind(subjectId, ...R.asOfBinds(asOf, knownAt)).all();
  return {
    status: 'ok',
    methodology_url: METHODOLOGY_URL,
    facets: FACET_NAMES.map((f) => serializeFacet(f, results.find((r) => r.facet === f))),
  };
}

/**
 * Peer group: subjects whose primary class is `primary` and that also carry
 * `label` (optional) at `asOf`.
 */
export async function peerGroup(db, { primary, label = null }, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', subjects: [] };
  const { asOf, knownAt } = R.times(opts);
  const { results } = await db.prepare(`SELECT * FROM registry_labels WHERE ${R.AS_OF_SQL} AND state <> 'disputed'
    ORDER BY subject_id, id`).bind(...R.asOfBinds(asOf, knownAt)).all();
  const bySubject = new Map();
  for (const r of results) (bySubject.get(r.subject_id) || bySubject.set(r.subject_id, []).get(r.subject_id)).push(r);
  const subjects = [];
  for (const [id, rows] of bySubject) {
    if (choosePrimary(rows) !== primary) continue;
    if (label && !rows.some((r) => r.label === label)) continue;
    subjects.push(id);
  }
  return { status: 'ok', subjects: subjects.sort(), vocabulary: VOCABULARY_VERSION };
}

/** Members of a label's peer filter (primary or not). */
export async function withLabel(db, label, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', subjects: [] };
  const { asOf, knownAt } = R.times(opts);
  const { results } = await db.prepare(`SELECT DISTINCT subject_id FROM registry_labels WHERE label = ? AND state <> 'disputed'
    AND ${R.AS_OF_SQL} ORDER BY subject_id`).bind(label, ...R.asOfBinds(asOf, knownAt)).all();
  return { status: 'ok', subjects: results.map((r) => r.subject_id) };
}
