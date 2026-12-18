// Proof of control bound to one exact account, network, purpose and
// membership generation (#846, parent #843). Pure and deterministic: no
// storage, no network, no signing. The existing SIWE path verifies the
// signature and passes its result in; a state read (for contract accounts)
// is passed in as an admitted, exact-chain observation or not at all.
//
//   issueChallenge(store, ctx, { now, ttl_ms, random })  one-use challenge bound to
//       { tenant_id, book_id, account_id, network, purpose, kind, generation }
//   completeProof(store, challenge_id, completion, { now, book })
//       consumes the challenge at most once; every binding field must match
//   proofStatus(proof, { now, book })               still valid, or why not
//   createChallengeStore()                          in-memory store with an atomic consume
//
// A proof confers identity only (authorityOf in portfolio-membership.js):
// never transfer permission, beneficial ownership or authority to spend.

import { canonicalAccount, generationOf } from './portfolio-membership.js';
import { hashOf } from './pi-hash.js';

export const KINDS = Object.freeze(['eoa', 'delegated', 'contract', 'counterfactual']);
export const PURPOSES = Object.freeze(['monitor', 'report', 'identity']);
export const PROOF_POLICY = 'proof-binding/1';
export const PROOF_TTL_MS = 30 * 86400e3;
const BOUND = ['tenant_id', 'book_id', 'account_id', 'network', 'purpose', 'kind', 'generation'];

export function createChallengeStore() {
  const m = new Map();
  return {
    put(c) { if (m.has(c.challenge_id)) return false; m.set(c.challenge_id, { ...c, consumed: false }); return true; },
    get(id) { return m.get(id) || null; },
    /** Atomic: exactly one caller can move a challenge from open to consumed. */
    consume(id) { const c = m.get(id); if (!c || c.consumed) return false; c.consumed = true; return true; },
    invalidateAccount(tenant_id, book_id, account_id, reason) {
      let n = 0;
      for (const c of m.values()) if (!c.consumed && c.tenant_id === tenant_id && c.book_id === book_id && c.account_id === account_id) { c.consumed = true; c.invalidated = reason; n++; }
      return n;
    },
  };
}

export function issueChallenge(store, ctx, { now, ttl_ms = 10 * 60e3, random }) {
  // Never default a network: it is named exactly, and the account id must agree.
  const network = typeof ctx.network === 'string' && /^eip155:\d+$/.test(ctx.network) ? ctx.network : null;
  if (!network) return { ok: false, reason: 'network_required' };
  const account_id = canonicalAccount(network, ctx.address) ?? ctx.account_id ?? null;
  if (!account_id) return { ok: false, reason: 'invalid_account' };
  if (!account_id.startsWith(network + ':')) return { ok: false, reason: 'network_required' };
  if (!PURPOSES.includes(ctx.purpose)) return { ok: false, reason: 'invalid_purpose' };
  if (!KINDS.includes(ctx.kind)) return { ok: false, reason: 'unknown_account_kind' };
  if (!ctx.book) return { ok: false, reason: 'book_required' };
  const c = {
    challenge_id: 'pc_' + random(), tenant_id: ctx.tenant_id, book_id: ctx.book.book_id, account_id, network,
    purpose: ctx.purpose, kind: ctx.kind, generation: generationOf(ctx.book, account_id),
    issued_at: now, expires_at: now + ttl_ms, policy: PROOF_POLICY,
  };
  c.statement_hash = hashOf(Object.fromEntries(BOUND.map((k) => [k, c[k]]).concat([['challenge_id', c.challenge_id], ['expires_at', c.expires_at]])));
  if (!store.put(c)) return { ok: false, reason: 'duplicate_challenge' };
  return { ok: true, challenge: c };
}

/**
 * completion = { tenant_id, book_id, account_id, network, purpose, kind, generation,
 *   signature_ok: boolean (from the SIWE verifier),
 *   state_read?: { network, block, admitted: true, code_hash, supports_proof: boolean } }
 */
export function completeProof(store, challenge_id, completion, { now, book }) {
  const c = store.get(challenge_id);
  const refused = precheckCompletion(c, completion, { now, book });
  if (refused) return refused;
  if (!store.consume(challenge_id)) return { ok: false, verified: false, reason: 'already_used' };
  // From here the challenge is spent, whatever the outcome.
  return settleCompletion(c, completion, now);
}

/**
 * The checks made before a challenge is consumed, shared with the D1 store
 * (membership-store-d1.js). Returns null when the completion may consume the
 * challenge, otherwise the refusal. A refusal here leaves the challenge open.
 */
export function precheckCompletion(c, completion, { now, book } = {}) {
  if (!c) return { ok: false, verified: false, reason: 'unknown_challenge' };
  if (c.consumed) return { ok: false, verified: false, reason: c.invalidated ? 'invalidated:' + c.invalidated : 'already_used' };
  if (!(now < c.expires_at)) return { ok: false, verified: false, reason: 'expired' };
  for (const k of BOUND) if (completion?.[k] !== c[k]) return { ok: false, verified: false, reason: 'mismatch:' + k };
  if (book && generationOf(book, c.account_id) !== c.generation) return { ok: false, verified: false, reason: 'membership_changed' };
  return null;
}

/** The outcome of a consumed challenge: a proof, or unverified control with a reason. */
export function settleCompletion(c, completion, now) {
  if (completion.signature_ok !== true) return { ok: true, verified: false, reason: 'signature_invalid' };
  if (c.kind === 'counterfactual') return { ok: true, verified: false, reason: 'counterfactual_unsupported' };
  let effective_block = null;
  if (c.kind === 'contract' || c.kind === 'delegated') {
    const s = completion.state_read;
    if (!s || s.admitted !== true) return { ok: true, verified: false, reason: 'state_read_required' };
    if (s.network !== c.network) return { ok: true, verified: false, reason: 'state_read_wrong_network' };
    if (s.supports_proof !== true) return { ok: true, verified: false, reason: 'state_proof_unsupported' };
    effective_block = s.block;
  }
  return { ok: true, verified: true, proof: {
    tenant_id: c.tenant_id, book_id: c.book_id, account_id: c.account_id, network: c.network, purpose: c.purpose, kind: c.kind,
    generation: c.generation, verified_at: now, expires_at: now + PROOF_TTL_MS, policy: c.policy, effective_block,
    code_hash: completion.state_read?.code_hash ?? null,
  } };
}

/** A proof is valid only while its account's membership is unchanged and it has not expired. */
export function proofStatus(proof, { now, book, code_hash } = {}) {
  if (!proof) return { valid: false, reason: 'no_proof' };
  if (!(now < proof.expires_at)) return { valid: false, reason: 'expired' };
  if (book && (book.book_id !== proof.book_id || book.tenant_id !== proof.tenant_id)) return { valid: false, reason: 'other_book' };
  if (book && generationOf(book, proof.account_id) !== proof.generation) return { valid: false, reason: 'membership_changed' };
  if (proof.code_hash && code_hash !== undefined && code_hash !== proof.code_hash) return { valid: false, reason: 'implementation_changed' };
  return { valid: true, grants: { identity: true, sign: false, transfer: false, beneficial_owner: false, ai_spend: false } };
}
