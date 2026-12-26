// Sealed portfolio view with one common observation cutoff (#847, parent #843).
//
// Pure: it takes the membership snapshot (#844, portfolio-membership.js) and
// the per-partition read outcomes of a refresh, and returns an immutable
// manifest. Routes, auth and storage are not here: the private endpoints need
// the account boundary (#255) and the purpose binding (#745), which are open.
//
// Rules
//   - Required sources: one wallet partition per member account, plus every
//     market, token and FX input the policy names. The list is fixed in the
//     manifest before outcomes are read.
//   - Common cutoff: an observation after the cutoff is "late" and is not
//     used. An observation with no time is "undated" and is not used either.
//   - One branch per chain: two partitions on the same chain that cite
//     different block hashes at the same height, or a lower partition
//     claiming to descend from a different hash, make the view "rejected".
//   - Absent vs unread: a wallet read that succeeded with no rows is `absent`
//     (a holding of zero is known); a failed or missing read is `unread`
//     (nothing is known). Empty required valuation inputs are unread too.
//   - Ambiguous duplicate receipts and malformed evidence never establish
//     coverage. Duplicate policy keys describe one required partition.
//   - A view is `complete` only when every required partition is ok. Anything
//     less is `partial`, with the missing parts listed; a partial view is
//     never promoted to complete.
//   - Corrections make a new manifest that names the one it supersedes; the
//     original stays as it was.

import { hashOf, opaqueRef } from './pi-hash.js';

export const PARTITION_KINDS = Object.freeze(['wallet', 'market', 'token', 'fx']);
export const OUTCOMES = Object.freeze(['ok', 'failed', 'missing', 'unsupported_chain', 'late']);

/** Deterministic job id: the same scoped request always converges to it. */
export function jobIdFor({ tenant_id, book_id, membership_version, cutoff, policy_revision }) {
  return 'job_' + hashOf({ tenant_id, book_id, membership_version, cutoff, policy_revision }).slice(7, 31);
}

/** Required partitions for a membership snapshot and a policy. */
export function requiredPartitions(snapshot, policy) {
  const req = [];
  for (const m of snapshot.members) {
    const [, chain] = m.account_id.split(':');
    req.push({ kind: 'wallet', key: m.account_id, chain: `eip155:${chain}` });
  }
  for (const k of ['market', 'token', 'fx']) for (const key of policy[k] || []) req.push({ kind: k, key, chain: null });
  const unique = new Map(req.map((q) => [partitionKey(q), q]));
  return [...unique.values()].sort((a, b) => partitionKey(a) < partitionKey(b) ? -1 : partitionKey(a) > partitionKey(b) ? 1 : 0);
}

const partitionKey = (p) => p.kind + '|' + p.key;
const nonemptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const validTime = (v) => Number.isFinite(v) && Math.abs(v) <= 8.64e15;
const plainRecord = (v) => v !== null && typeof v === 'object' &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// Copy JSON evidence before freezing it. In particular, never freeze a
// caller-owned receipt and never keep a reference to its nested rows. Object
// properties set to undefined are omitted, as in the existing canonical hash.
function copyEvidence(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return v;
  if (Array.isArray(v)) return Array.from(v, copyEvidence);
  if (plainRecord(v)) return Object.fromEntries(Object.entries(v)
    .filter(([, value]) => value !== undefined).map(([key, value]) => [key, copyEvidence(value)]));
  throw new TypeError('invalid JSON evidence');
}

function freezeDeep(v) {
  if (v && typeof v === 'object') {
    for (const child of Object.values(v)) freezeDeep(child);
    Object.freeze(v);
  }
  return v;
}

function validBranch(b) {
  return plainRecord(b) && Number.isSafeInteger(b.height) && b.height >= 0 &&
    nonemptyString(b.hash) && (b.parent_hash == null || nonemptyString(b.parent_hash));
}

/**
 * Seal a view.
 * input: { tenant_id, snapshot, membership_version? (must equal snapshot.membership_version), cutoff (ms), policy: { revision, market[], token[], fx[], supported_chains[] },
 *          reads: [{ kind, key, outcome, observed_at, chain, branch: { height, hash, parent_hash? }, rows: [], input_hash }],
 *          supersedes? }
 */
export function sealView(input) {
  const { snapshot, cutoff, policy } = input;
  // A snapshot is sealed only for the tenant that owns its book (#847). A
  // snapshot with no tenant binding is refused rather than trusted.
  if (!snapshot?.tenant_ref || typeof input.tenant_id !== 'string' || opaqueRef('tref', input.tenant_id) !== snapshot.tenant_ref) {
    return Object.freeze({ ok: false, code: 'not_found' });
  }
  // The snapshot names the membership version it was taken from (#1018). A
  // view is sealed only for that version: an older snapshot cannot be
  // relabelled as the current membership, and an unversioned one is refused.
  if (!Number.isInteger(snapshot.membership_version)) return Object.freeze({ ok: false, code: 'snapshot_unversioned' });
  if (input.membership_version !== undefined && input.membership_version !== snapshot.membership_version) {
    return Object.freeze({ ok: false, code: 'snapshot_version_mismatch', snapshot_version: snapshot.membership_version, claimed_version: input.membership_version });
  }
  if (!validTime(cutoff)) return Object.freeze({ ok: false, code: 'invalid_cutoff' });
  const membership_version = snapshot.membership_version;
  const required = requiredPartitions(snapshot, policy);
  const byKey = new Map();
  const duplicates = new Set();
  for (const r of Array.isArray(input.reads) ? input.reads : []) {
    if (!r || !PARTITION_KINDS.includes(r.kind) || !nonemptyString(r.key)) continue;
    const key = partitionKey(r);
    if (byKey.has(key)) duplicates.add(key);
    else byKey.set(key, r);
  }
  const partitions = [];
  for (const q of required) {
    const key = partitionKey(q);
    const duplicate = duplicates.has(key);
    // There is no deterministic choice between two receipts for one required
    // partition, even when one says success. Require one resolved receipt.
    const r = duplicate ? undefined : byKey.get(key);
    let state = 'unread', reason = null, rows = null, branch = null;
    if (q.kind === 'wallet' && !(policy.supported_chains || []).includes(q.chain)) reason = 'unsupported_chain';
    else if (duplicate) reason = 'duplicate_read';
    else if (!r || r.outcome === 'missing') reason = 'missing';
    else if (r.outcome !== 'ok') reason = OUTCOMES.includes(r.outcome) ? r.outcome : 'invalid_outcome';
    else if (!validTime(r.observed_at)) reason = 'undated';
    else if (r.observed_at > cutoff) reason = 'late';
    else if (q.chain && r.chain != null && q.chain !== r.chain) reason = 'chain_mismatch';
    else if (r.chain != null && !nonemptyString(r.chain)) reason = 'chain_mismatch';
    else if (r.branch != null && (!validBranch(r.branch) || !(q.chain ?? r.chain))) reason = 'invalid_branch';
    else if (!nonemptyString(r.input_hash)) reason = 'missing_input_hash';
    else if (!Array.isArray(r.rows) || !r.rows.every(plainRecord)) reason = 'invalid_rows';
    else if (r.rows.length === 0 && q.kind !== 'wallet') reason = 'empty_required_input';
    else {
      try {
        rows = copyEvidence(r.rows);
        branch = r.branch == null ? null : copyEvidence(r.branch);
        state = rows.length === 0 ? 'absent' : 'ok';
      } catch {
        reason = 'invalid_rows';
      }
    }
    partitions.push({
      kind: q.kind, key: q.key, chain: q.chain ?? (nonemptyString(r?.chain) ? r.chain : null), state, reason,
      observed_at: state === 'unread' ? null : r.observed_at,
      branch: state === 'unread' ? null : branch,
      input_hash: state === 'unread' ? null : r.input_hash,
      rows: state === 'unread' ? null : rows,
    });
  }
  // With value_every_holding, a held asset the manifest has no price for leaves
  // the view partial: the list was fixed before the wallet was read.
  const unpriced = new Set();
  if (policy.value_every_holding === true) {
    const priced = new Set(policy.market || []);
    for (const p of partitions) if (p.kind === 'wallet' && p.state === 'ok') {
      for (const row of p.rows) if (!priced.has(row.asset_id)) unpriced.add(nonemptyString(row.asset_id) ? row.asset_id : 'unidentified');
    }
  }
  // One branch per chain.
  const branchProblems = [];
  const perChain = new Map();
  for (const p of partitions) {
    if (!p.branch || !p.chain) continue;
    if (!perChain.has(p.chain)) perChain.set(p.chain, []);
    perChain.get(p.chain).push(p.branch);
  }
  for (const [chain, bs] of perChain) {
    const atHeight = new Map();
    for (const b of bs) {
      const seen = atHeight.get(b.height);
      if (seen && seen !== b.hash) branchProblems.push(`${chain}: two hashes at height ${b.height}`);
      atHeight.set(b.height, b.hash);
    }
    for (const b of bs) {
      if (b.parent_hash && atHeight.has(b.height - 1) && atHeight.get(b.height - 1) !== b.parent_hash) branchProblems.push(`${chain}: height ${b.height} does not descend from the recorded ${b.height - 1}`);
    }
  }
  const unread = partitions.filter((p) => p.state === 'unread');
  const status = branchProblems.length ? 'rejected' : unread.length || unpriced.size ? 'partial' : 'complete';
  const body = {
    schema: 'portfolio-view/1',
    book_id: snapshot.book_id,
    snapshot_hash: snapshot.snapshot_hash,
    membership_version,
    cutoff,
    policy_revision: policy.revision,
    job_id: jobIdFor({ tenant_id: input.tenant_id, book_id: snapshot.book_id, membership_version, cutoff, policy_revision: policy.revision }),
    status,
    required: required.length,
    coverage: { ok: partitions.filter((p) => p.state === 'ok').length, absent: partitions.filter((p) => p.state === 'absent').length, unread: unread.length },
    missing: [...unread.map((p) => ({ kind: p.kind, key: p.key, reason: p.reason })),
      ...[...unpriced].sort().map((key) => ({ kind: 'market', key, reason: 'not_in_manifest' }))],
    branch_problems: branchProblems,
    partitions,
    supersedes: input.supersedes ?? null,
  };
  return freezeDeep({ ...body, view_hash: hashOf(body) });
}

/**
 * Projection served to a client (browser or read-only assistant). Rows of a
 * rejected view are never served; a partial view is served labelled partial
 * with its missing list. Opaque ids only.
 */
export function clientProjection(view, audience) {
  if (!['browser', 'assistant'].includes(audience)) return { error: 'unknown_audience' };
  const base = { schema: 'portfolio-view-client/1', job_id: view.job_id, view_hash: view.view_hash, status: view.status, cutoff: new Date(view.cutoff).toISOString(), coverage: view.coverage, missing: view.missing };
  if (view.status === 'rejected') return { ...base, partitions: null, reason: 'mixed_branch_inputs' };
  return { ...base, partitions: view.partitions.map((p) => ({ kind: p.kind, key: p.key, state: p.state, reason: p.reason, rows: p.rows })) };
}
