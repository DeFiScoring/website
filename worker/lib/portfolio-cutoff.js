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
//   - Absent vs unread: a read that succeeded with no rows is `absent`
//     (a holding of zero is known); a failed or missing read is `unread`
//     (nothing is known). They are never merged.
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
  return req.sort((a, b) => (a.kind + a.key < b.kind + b.key ? -1 : 1));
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
  const membership_version = snapshot.membership_version;
  const required = requiredPartitions(snapshot, policy);
  const byKey = new Map((input.reads || []).map((r) => [r.kind + '|' + r.key, r]));
  const partitions = [];
  for (const q of required) {
    const r = byKey.get(q.kind + '|' + q.key);
    let state, reason = null;
    if (q.kind === 'wallet' && !(policy.supported_chains || []).includes(q.chain)) { state = 'unread'; reason = 'unsupported_chain'; }
    else if (!r || r.outcome === 'missing') { state = 'unread'; reason = 'missing'; }
    else if (r.outcome !== 'ok') { state = 'unread'; reason = r.outcome; }
    else if (!Number.isFinite(r.observed_at)) { state = 'unread'; reason = 'undated'; }
    else if (r.observed_at > cutoff) { state = 'unread'; reason = 'late'; }
    else if (Array.isArray(r.rows) && r.rows.length === 0) state = 'absent';
    else state = 'ok';
    partitions.push({
      kind: q.kind, key: q.key, chain: q.chain ?? r?.chain ?? null, state, reason,
      observed_at: state === 'unread' ? null : r.observed_at,
      branch: state === 'unread' ? null : r.branch ?? null,
      input_hash: state === 'unread' ? null : r.input_hash ?? null,
      rows: state === 'ok' ? r.rows : state === 'absent' ? [] : null,
    });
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
  const status = branchProblems.length ? 'rejected' : unread.length ? 'partial' : 'complete';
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
    missing: unread.map((p) => ({ kind: p.kind, key: p.key, reason: p.reason })),
    branch_problems: branchProblems,
    partitions,
    supersedes: input.supersedes ?? null,
  };
  return Object.freeze({ ...body, view_hash: hashOf(body) });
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
