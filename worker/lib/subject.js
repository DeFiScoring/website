// worker/lib/subject.js
// ----------------------------------------------------------------------------
// Subject references (issue #156; contract docs/data-contracts/subjects.md).
//
// Every score, capitalization, rank, alert, watchlist entry, export row and
// API payload says WHAT it is about with `{ subject_type, subject_id }`.
// A wallet, an asset, a protocol and a portfolio answer different questions,
// so their numbers are different quantities, and a model accepts only the
// subject types it declares.
//
// Pure functions. Registry resolution (resolved / tombstoned) is passed in
// as a lookup so this module stays free of I/O.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from './ids.js';

export const SUBJECTS_CONTRACT_VERSION = '1.0.0';

// subject_type → which identifier it takes.
//   registry kinds come from worker/lib/ids.js; `wallet` is a normalized EVM
//   address; `portfolio` is a portfolio id minted by the portfolio feature.
const ID_RULES = Object.freeze({
  wallet: { kind: 'address' },
  asset: { kind: 'registry', idKind: 'asset' },
  deployment: { kind: 'registry', idKind: 'deployment' },
  protocol: { kind: 'registry', idKind: 'protocol' },
  nft_collection: { kind: 'registry', idKind: 'collection' },
  issuer: { kind: 'registry', idKind: 'entity' },
  portfolio: { kind: 'portfolio' },
});

export const SUBJECT_TYPES = Object.freeze(Object.keys(ID_RULES));

export const SUBJECT_STATUS = Object.freeze({
  valid: 'valid',
  unknownType: 'unknown-type',
  malformed: 'malformed',
  unresolvedId: 'unresolved-id',
  tombstoned: 'tombstoned',
  mismatched: 'mismatched',
  missing: 'missing',
});

// What each subject type's number means. Four of these are scored today or
// planned; they are four different quantities and are never compared.
export const SUBJECT_QUESTIONS = Object.freeze({
  wallet: {
    question: 'How creditworthy is this wallet\'s on-chain behaviour?',
    quantity: 'wallet_creditworthiness', unit: 'score 300–850', direction: 'higher is better',
    model_families: ['wallet-credit'], never_compare_with: ['asset', 'protocol', 'portfolio'],
  },
  asset: {
    question: 'How severe could loss or impairment be for holders of this economic asset?',
    quantity: 'risk_severity', unit: 'per model version (#112)', direction: 'higher is worse',
    model_families: ['asset-risk', 'rwa-asset-risk', 'stablecoin-risk'], never_compare_with: ['wallet', 'protocol', 'portfolio'],
  },
  deployment: {
    question: 'What additional risk does this specific chain deployment add (bridge, wrapper, contract)?',
    quantity: 'risk_severity', unit: 'per model version (#112)', direction: 'higher is worse',
    model_families: ['deployment-risk'], never_compare_with: ['wallet', 'portfolio'],
  },
  protocol: {
    question: 'How risky is it to deposit into this protocol?',
    quantity: 'protocol_risk', unit: 'composite 0–100 (legacy /api/score)', direction: 'higher is safer (legacy scale)',
    model_families: ['protocol-risk'], never_compare_with: ['wallet', 'asset', 'portfolio'],
  },
  portfolio: {
    question: 'What is the aggregate exposure of this set of holdings, looked through to assets?',
    quantity: 'portfolio_aggregate', unit: 'derived from holdings; never stored as a wallet score', direction: 'per aggregate',
    model_families: ['portfolio-aggregate'], never_compare_with: ['wallet', 'asset', 'protocol'],
  },
  nft_collection: {
    question: 'How large and how liquid is this collection (indicative, #172)?',
    quantity: 'market_size', unit: 'USD indicative', direction: 'larger is larger, not safer',
    model_families: ['nft-indicative'], never_compare_with: ['asset'],
  },
  issuer: {
    question: 'Who controls issuance, freezing, upgrades and custody (facts, not a score)?',
    quantity: 'none', unit: 'facts (#151 control facets)', direction: 'n/a',
    model_families: [], never_compare_with: ['asset', 'protocol'],
  },
});

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PORTFOLIO_RE = /^pfo_[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * Normalize and syntactically validate a subject reference.
 * Returns { status, subject? } — never throws.
 */
export function parseSubject(ref) {
  if (!ref || typeof ref !== 'object') return { status: SUBJECT_STATUS.missing };
  const type = ref.subject_type;
  const rule = ID_RULES[type];
  if (!rule) return { status: SUBJECT_STATUS.unknownType, subject_type: type };
  const raw = ref.subject_id;
  if (typeof raw !== 'string' || !raw) return { status: SUBJECT_STATUS.malformed };
  let id = null;
  if (rule.kind === 'address') {
    if (ADDRESS_RE.test(raw)) id = raw.toLowerCase();
  } else if (rule.kind === 'portfolio') {
    if (PORTFOLIO_RE.test(raw.toLowerCase())) id = raw.toLowerCase();
  } else {
    const p = parseId(raw);
    if (p.status === PARSE_STATUS.valid && p.kind === rule.idKind) id = p.id;
  }
  if (!id) return { status: SUBJECT_STATUS.malformed, subject_type: type };
  return { status: SUBJECT_STATUS.valid, subject: { subject_type: type, subject_id: id } };
}

/** Build a subject reference; throws on invalid input (programming error). */
export function subject(subject_type, subject_id) {
  const p = parseSubject({ subject_type, subject_id });
  if (p.status !== SUBJECT_STATUS.valid) throw new TypeError(`invalid subject ${subject_type}:${subject_id} (${p.status})`);
  return p.subject;
}

export const walletSubject = (address) => subject('wallet', address);

/**
 * Validate a subject against the registry. `lookup(subject)` returns one of
 * 'resolved' | 'tombstoned' | 'not-found' (wallets and portfolios skip it).
 */
export async function resolveSubject(ref, lookup) {
  const p = parseSubject(ref);
  if (p.status !== SUBJECT_STATUS.valid) return p;
  if (ID_RULES[p.subject.subject_type].kind !== 'registry' || !lookup) return p;
  const r = await lookup(p.subject);
  if (r === 'tombstoned') return { status: SUBJECT_STATUS.tombstoned, subject: p.subject };
  if (r !== 'resolved' && r !== 'resolved-historical') return { status: SUBJECT_STATUS.unresolvedId, subject: p.subject };
  return p;
}

/**
 * A model declares the subject types it accepts. Applying it to another type
 * is `mismatched` and yields no number (enforcement in #112).
 */
export function checkModelSubject(model, ref) {
  const p = parseSubject(ref);
  if (p.status !== SUBJECT_STATUS.valid) return p;
  const accepts = Array.isArray(model?.accepts) ? model.accepts : [];
  if (!accepts.includes(p.subject.subject_type)) {
    return { status: SUBJECT_STATUS.mismatched, subject: p.subject, model: model?.id || null, accepts };
  }
  return p;
}

/**
 * Score / payload guard: a payload is publishable only with a valid subject.
 * `subjectStatus` lets callers pass a prior resolveSubject() result. A
 * payload whose subject is unresolved, tombstoned or mismatched is withheld:
 * its value is replaced by null with the reason, never published with a guess.
 */
export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, status: SUBJECT_STATUS.missing };
  const p = parseSubject(payload.subject);
  return p.status === SUBJECT_STATUS.valid ? { ok: true, subject: p.subject } : { ok: false, status: p.status };
}

export function withhold(payload, status) {
  return { ...payload, value: null, withheld: true, reason: `subject-${status}` };
}

/** Add `subject` additively to an existing response object. */
export function withSubject(payload, ref) {
  return { ...payload, subject: ref };
}

/**
 * Portfolio look-through: holdings of deployments group under their economic
 * asset, so the same asset held on two chains is ONE asset subject with two
 * deployment legs. Amounts are kept as given (exact strings); aggregation is
 * the caller's (cap-math for money).
 *   holdings: [{ deployment_id, asset_id, amount }]
 */
export function lookThrough(holdings) {
  const byAsset = new Map();
  for (const h of holdings || []) {
    const asset = subject('asset', h.asset_id);
    const dep = subject('deployment', h.deployment_id);
    const entry = byAsset.get(asset.subject_id) || { subject: asset, legs: [] };
    entry.legs.push({ subject: dep, amount: h.amount });
    byAsset.set(asset.subject_id, entry);
  }
  return [...byAsset.values()].sort((a, b) => (a.subject.subject_id < b.subject.subject_id ? -1 : 1));
}

/** Two references denote the same subject. */
export function sameSubject(a, b) {
  return !!a && !!b && a.subject_type === b.subject_type && a.subject_id === b.subject_id;
}
