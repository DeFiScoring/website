/**
 * worker/lib/membership-store-d1.js — D1 persistence for versioned portfolio
 * membership (#844) and proof of control (#846), migration 0056.
 *
 * The rules live in the pure contracts; this file only stores their output:
 *   worker/lib/portfolio-membership.js  applyChange, revertChange, membersAt,
 *                                       snapshotAt, reconcileAfterRestore
 *   worker/lib/proof-binding.js         issueChallenge, precheckCompletion,
 *                                       settleCompletion, proofStatus
 *
 * Not wired: no route uses it yet (the authenticated endpoints are #847).
 *
 * Rules (each pinned by test/membership-store-d1.mjs):
 *   - Owner-scoped. Every call takes the signed-in user id. Another user's
 *     book, challenge or proof is `not_found` / `unknown_challenge`, exactly
 *     as a missing one is; nothing confirms that it exists.
 *   - Conditional writes. A change names the version it was made against.
 *     The next seq is enforced in SQL (PRIMARY KEY + trigger), so two stale
 *     editors racing on one version leave one event and one 409.
 *   - Proof is server-side only. A client cannot assert `flags.proof` or pass
 *     a proof object; control is recorded only from a stored, unexpired,
 *     unused proof for the same book, account, purpose and generation.
 *     Watching never implies ownership.
 *   - Replay. A challenge is consumed at most once (trigger); of racing
 *     completions exactly one gets an outcome. A proof attaches to one change.
 *     A removal or relink spends every open challenge for that account.
 *   - Removal log. Each removal is also written to a log that is not keyed to
 *     the portfolio row, and reconcileAfterRestore re-applies it.
 *   - Plan capacity (#1024). The account tables are the count
 *     (wallet-capacity.js). A linked or watched member must be a wallet the
 *     account already links or watches, so a book can never raise the count.
 *     After a downgrade nothing new is monitored until the account is back
 *     within its limit; applyPlanCapacity pauses what no longer fits.
 *   - No secret material. A change or completion that carries a private key,
 *     seed phrase or mnemonic field is refused before anything is read.
 *     Signatures are verified by the caller (SIWE) and never stored.
 *   - Logs carry only opaque references and the resulting version.
 */

import {
  applyChange as applyPure, revertChange as revertPure, reconcileAfterRestore as reconcilePure,
  membersAt, snapshotAt, canonicalAccount,
} from "./portfolio-membership.js";
import {
  issueChallenge as issuePure, precheckCompletion, settleCompletion, proofStatus as proofStatusPure,
} from "./proof-binding.js";
import { capacityChange } from "./plan-rights.js";
import { accountWallets, walletOf } from "./wallet-capacity.js";
import { opaqueRef } from "./pi-hash.js";

export const MEMBERSHIP_STORE_VERSION = "1.0.0";
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

function defaultRandom() { const b = new Uint8Array(16); crypto.getRandomValues(b); return b; }
function newId(prefix, random) {
  const b = random();
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 0; i < 26; i++) { s = ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return `${prefix}_${s}`;
}
const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const NOT_FOUND = Object.freeze({ ok: false, error: "not_found", http: 404 });
// Marks the events the plan wrote, so only those are resumed later.
const PLAN_ACTOR = "plan-capacity";
const PLAN_REF = opaqueRef("actor", PLAN_ACTOR);
const HTTP = { not_found: 404, stale_version: 409, primary_login_requires_recovery: 403, unknown_event: 404, already_reverted: 409 };

// Field names that must never reach the service. The site never asks for a
// key or a seed phrase; a request that carries one is refused, not stored.
const SECRET_KEY = /(private[_-]?key|priv[_-]?key|secret[_-]?key|seed|mnemonic|recovery[_-]?phrase|xprv|keystore)/i;
const MNEMONIC_LIKE = /^\s*(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\s*$/;
export function carriesSecretMaterial(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === "string") return MNEMONIC_LIKE.test(value);
  if (typeof value !== "object") return false;
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY.test(k)) return true;
    if (carriesSecretMaterial(v, depth + 1)) return true;
  }
  return false;
}

/** Every member present at t (default now), whether or not it is included in totals. */
export function heldMembers(book, t = Infinity) {
  const state = new Map();
  for (const e of book.events.filter((x) => x.effective_at <= t).sort((a, b) => a.effective_at - b.effective_at || a.seq - b.seq)) {
    if (e.op === "remove") state.delete(e.account_id); else state.set(e.account_id, e);
  }
  return [...state.values()];
}

// Whether a member is off because of the plan, not its owner. The owner's edit
// of something else (its purpose, whether it is in the totals) leaves the
// plan's pause in place; an edit that changes nothing but says "off" is theirs.
function pausedByPlan(book, account_id) {
  let paused = false, prev = null;
  const rest = (e) => JSON.stringify([e.source, e.purpose, e.role, e.flags.include, e.flags.proof]);
  for (const e of book.events.filter((x) => x.account_id === account_id).sort((a, b) => a.effective_at - b.effective_at || a.seq - b.seq)) {
    if (e.op === "remove" || e.flags.monitor) paused = false;
    else if (e.actor === PLAN_REF) paused = true;
    else paused = paused && rest(e) !== rest(prev);
    prev = e;
  }
  return paused;
}

function rowToEvent(r) {
  return {
    seq: r.seq, op: r.op, account_id: r.account_id, source: r.source, purpose: r.purpose, role: r.role,
    proof_binding: r.proof_json ? JSON.parse(r.proof_json) : null,
    flags: JSON.parse(r.flags_json), effective_at: r.effective_at, known_at: r.known_at,
    actor: r.actor_ref ?? null, ...(r.reverts !== null && r.reverts !== undefined ? { reverts: r.reverts } : {}),
  };
}
function rowToChallenge(r) {
  return {
    challenge_id: r.challenge_id, tenant_id: r.user_id, book_id: r.portfolio_id, account_id: r.account_id,
    network: r.network, purpose: r.purpose, kind: r.kind, generation: r.generation, issued_at: r.issued_at,
    expires_at: r.expires_at, policy: r.policy, statement_hash: r.statement_hash,
    consumed: r.consumed_at !== null, invalidated: r.invalidated ?? undefined,
  };
}
function rowToProof(r) {
  return {
    proof_id: r.proof_id, tenant_id: r.user_id, book_id: r.portfolio_id, account_id: r.account_id, network: r.network,
    purpose: r.purpose, kind: r.kind, generation: r.generation, verified_at: r.verified_at, expires_at: r.expires_at,
    policy: r.policy, effective_block: r.effective_block, code_hash: r.code_hash, used_at: r.used_at, used_seq: r.used_seq,
  };
}
// Map an aborted batch to the conflict it represents; anything else is rethrown.
function conflictOf(e) {
  const m = String(e?.message || e);
  if (/membership_stale_version|UNIQUE constraint failed: portfolio_membership_events|PRIMARY KEY/i.test(m)) return fail("stale_version", 409);
  if (/wallet_proof_already_used/.test(m)) return fail("proof_already_used", 409);
  if (/proof_challenge_already_used/.test(m)) return fail("already_used", 409);
  throw e;
}

export class D1MembershipStore {
  constructor(db, { clock = Date.now, random = defaultRandom } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    this.db = db; this.clock = clock; this.random = random;
  }

  /* ---------- books ---------- */

  async #owns(userId, portfolioId) {
    if (typeof userId !== "string" || typeof portfolioId !== "string") return false;
    return !!(await this.db.prepare(`SELECT 1 AS x FROM portfolios WHERE id = ? AND user_id = ?`).bind(portfolioId, userId).first());
  }

  /** The book as the pure contract sees it: { book_id, tenant_id, version, events }. */
  async loadBook(userId, portfolioId) {
    if (!(await this.#owns(userId, portfolioId))) return NOT_FOUND;
    const { results } = await this.db.prepare(
      `SELECT * FROM portfolio_membership_events WHERE portfolio_id = ? ORDER BY seq`).bind(portfolioId).all();
    const events = results.map(rowToEvent);
    return { ok: true, book: { book_id: portfolioId, tenant_id: userId, version: events.length, events } };
  }

  async members(userId, portfolioId, { at = Infinity, known = Infinity } = {}) {
    const r = await this.loadBook(userId, portfolioId);
    return r.ok ? { ok: true, version: r.book.version, members: membersAt(r.book, at, known) } : r;
  }

  /** As-operated snapshot at effective time t (known at k); never rewritten by later corrections. */
  async snapshot(userId, portfolioId, t, k = Infinity) {
    const r = await this.loadBook(userId, portfolioId);
    return r.ok ? { ok: true, snapshot: snapshotAt(r.book, t, k) } : r;
  }

  /**
   * Apply one membership change against `expected_version`.
   * `proof_id` names a stored proof (from completeProof) to record control;
   * without it the change is recorded without proof, whatever it claims.
   */
  async applyChange(userId, portfolioId, change, { expected_version, recovery_path = false, proof_id = null } = {}) {
    if (carriesSecretMaterial(change)) return fail("secret_material_refused", 400);
    const loaded = await this.loadBook(userId, portfolioId);
    if (!loaded.ok) return loaded;
    const book = loaded.book;
    // A client never asserts proof. Without a stored proof, flags.proof may
    // only carry a binding the account already holds (the pure contract then
    // keeps or drops it); on an account with no proven state it is forced off.
    const clean = { ...(change || {}), flags: { ...(change?.flags || {}) } };
    delete clean.proof;
    const target = canonicalAccount(clean.chain, clean.address) ?? (typeof clean.account_id === "string" ? clean.account_id : null);
    const held = target ? heldMembers(book).find((m) => m.account_id === target) : null;
    clean.flags.proof = proof_id === null && clean.flags.proof === true && !!held?.proof_binding;
    let proof = null;
    if (proof_id !== null) {
      const p = await this.#proofRow(userId, portfolioId, proof_id);
      if (!p) return fail("proof_invalid", 409, { reason: "unknown_proof" });
      const account_id = canonicalAccount(clean.chain, clean.address) ?? clean.account_id ?? null;
      const purpose = clean.purpose ?? "monitor";
      if (clean.source !== "linked") return fail("proof_invalid", 409, { reason: "proof_requires_linked_source" });
      if (p.account_id !== account_id) return fail("proof_invalid", 409, { reason: "mismatch:account_id" });
      if (p.purpose !== purpose) return fail("proof_invalid", 409, { reason: "mismatch:purpose" });
      if (p.used_at !== null && p.used_at !== undefined) return fail("proof_already_used", 409);
      const st = proofStatusPure(p, { now: this.clock(), book });
      if (!st.valid) return fail("proof_invalid", 409, { reason: st.reason });
      clean.flags.proof = true;
      clean.proof = { account_id, purpose };
      proof = p;
    }
    const res = applyPure(book, clean, { tenant_id: userId, expected_version, recovery_path });
    if (!res.ok) return fail(res.code, HTTP[res.code] ?? 400, { log: res.log });
    const refused = await this.#capacityRefusal(userId, book, res.book);
    if (refused) return refused;
    return this.#persist(userId, portfolioId, book, res.book, res.log, proof);
  }

  async revertChange(userId, portfolioId, seq, opts = {}) {
    const loaded = await this.loadBook(userId, portfolioId);
    if (!loaded.ok) return loaded;
    const res = revertPure(loaded.book, seq, { ...opts, tenant_id: userId });
    if (!res.ok) return fail(res.code, HTTP[res.code] ?? 400, { log: res.log });
    const refused = await this.#capacityRefusal(userId, loaded.book, res.book);
    if (refused) return refused;
    return this.#persist(userId, portfolioId, loaded.book, res.book, res.log, null);
  }

  /* ---------- plan capacity (#1024) ---------- */

  /** Why the new events may not be written under the account's plan, or null. */
  async #capacityRefusal(userId, before, after) {
    const fresh = after.events.slice(before.events.length).filter((e) => e.op !== "remove" && (e.source === "linked" || e.source === "watched"));
    if (!fresh.length) return null;
    const account = await accountWallets(this.db, userId);
    for (const e of fresh) {
      const { key, wallets, used, limit } = account[e.source];
      if (!wallets.includes(walletOf(e.account_id))) {
        // Not on the account: either there is no room for it, or it has to be linked or watched there first.
        if (used >= limit) return fail("limit_reached", 402, { quota_key: key, used, limit });
        return fail("wallet_not_on_account", 409, { source: e.source });
      }
      if (used <= limit || !e.flags.monitor) continue;
      const held = heldMembers(before).find((m) => m.account_id === e.account_id);
      if (held?.source === e.source && held.flags.monitor) continue;
      // Over the plan, what counts is the wallets monitored. Once they fit it,
      // one of them may join another portfolio or another chain.
      const on = await this.#monitoredWallets(userId, e.source, wallets);
      if (on.add(walletOf(e.account_id)).size > limit) return fail("limit_reached", 402, { quota_key: key, used, limit });
    }
    return null;
  }

  /** The account's own wallets of one source that any of its books monitors. */
  async #monitoredWallets(userId, source, wallets) {
    const on = new Set();
    const { results } = await this.db.prepare(`SELECT id FROM portfolios WHERE user_id = ? ORDER BY id`).bind(userId).all();
    for (const { id } of results) {
      const { ok, book } = await this.loadBook(userId, id);
      for (const m of ok ? heldMembers(book) : []) {
        if (m.source === source && m.flags.monitor && wallets.includes(walletOf(m.account_id))) on.add(walletOf(m.account_id));
      }
    }
    return on;
  }

  /**
   * Apply the account's current plan to the members of all its books, after a
   * renewal, cancellation or downgrade. `selection` names the linked wallet
   * addresses to keep when the plan holds fewer than the account links.
   * What does not fit, or is no longer on the account, stops being monitored
   * and keeps its place and history. What this method paused resumes once it
   * fits again; a member the user paused stays paused.
   * Without a selection, one applied earlier still stands: when the linked
   * wallets now monitored fit the plan, they are kept and no other resumes.
   * Safe to repeat. Books are written one at a time, so a stale_version from
   * a concurrent edit leaves earlier books applied: run it again.
   */
  async applyPlanCapacity(userId, { selection = null } = {}) {
    const account = await accountWallets(this.db, userId);
    const { results } = await this.db.prepare(`SELECT id FROM portfolios WHERE user_id = ? ORDER BY id`).bind(userId).all();
    let chosen = Array.isArray(selection) ? selection.map((w) => String(w).toLowerCase()) : null;
    const { wallets, used, limit } = account.linked;
    let standing = null;
    if (!chosen && used > limit) {
      const on = new Set();
      for (const { id } of results) {
        for (const m of heldMembers((await this.loadBook(userId, id)).book)) {
          if (m.source !== "linked" || !wallets.includes(walletOf(m.account_id))) continue;
          if (m.flags.monitor) on.add(walletOf(m.account_id));
        }
      }
      if (on.size <= limit) {
        standing = on;
        chosen = [...on, ...wallets.filter((w) => !on.has(w))].slice(0, limit);
      }
    }
    const plan = capacityChange({ linked: account.linked.wallets, watched: account.watched.wallets, scheduled: [] }, account.kind, { selection: chosen });
    if (!plan.ok) return fail(plan.code, plan.code === "selection_required" ? 409 : 400, { quota_key: account.linked.key, keep: plan.keep, have: account.linked.used });
    const linked = standing ? { active: [...standing], inactive_history_kept: wallets.filter((w) => !standing.has(w)) } : plan.linked;
    const active = { linked: new Set(linked.active), watched: new Set(plan.watched.active) };
    const now = this.clock(), paused = [], resumed = [];
    for (const { id } of results) {
      const { book } = await this.loadBook(userId, id);
      let next = book;
      const moved = { paused: [], resumed: [] };
      for (const m of heldMembers(book)) {
        if (!active[m.source]) continue;   // imported members are not wallets the plan counts
        const fits = active[m.source].has(walletOf(m.account_id));
        if (fits === m.flags.monitor || (fits && !pausedByPlan(book, m.account_id))) continue;
        const res = applyPure(next, { op: "correct", account_id: m.account_id, source: m.source, purpose: m.purpose, role: m.role,
          flags: { ...m.flags, monitor: fits }, effective_at: Math.max(now, m.effective_at), known_at: now, actor: PLAN_ACTOR },
        { tenant_id: userId, expected_version: next.version });
        if (!res.ok) return fail(res.code, HTTP[res.code] ?? 400);
        next = res.book;
        moved[fits ? "resumed" : "paused"].push({ portfolio_id: id, account_id: m.account_id });
      }
      if (next === book) continue;
      const out = await this.#persist(userId, id, book, next, null, null);
      if (!out.ok) return out;
      paused.push(...moved.paused); resumed.push(...moved.resumed);
    }
    return { ok: true, linked, watched: plan.watched, paused, resumed, deleted: [] };
  }

  /** Every removal recorded for this book, from the log kept outside it. */
  async removalLog(userId, portfolioId) {
    const { results } = await this.db.prepare(
      `SELECT portfolio_id AS book_id, account_id, effective_at, known_at FROM portfolio_membership_removals
        WHERE user_id = ? AND portfolio_id = ? ORDER BY known_at, seq`).bind(userId, portfolioId).all();
    return results;
  }

  /** After a restore: re-apply every logged removal the book no longer holds. */
  async reconcileAfterRestore(userId, portfolioId) {
    const loaded = await this.loadBook(userId, portfolioId);
    if (!loaded.ok) return loaded;
    const removals = await this.removalLog(userId, portfolioId);
    const res = reconcilePure(loaded.book, removals, { tenant_id: userId });
    if (!res.ok) return fail(res.code, HTTP[res.code] ?? 400);
    if (!res.applied) return { ok: true, applied: 0, version: loaded.book.version };
    // Already logged: do not log the same removal twice.
    const out = await this.#persist(userId, portfolioId, loaded.book, res.book, null, null, { logRemovals: false });
    return out.ok ? { ...out, applied: res.applied } : out;
  }

  async #persist(userId, portfolioId, before, after, log, proof, { logRemovals = true } = {}) {
    const now = this.clock();
    const fresh = after.events.slice(before.events.length);
    const stmts = [];
    for (const e of fresh) {
      stmts.push(this.db.prepare(
        `INSERT INTO portfolio_membership_events (portfolio_id, seq, op, account_id, source, purpose, role, flags_json, proof_json,
           effective_at, known_at, actor_ref, reverts, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(portfolioId, e.seq, e.op, e.account_id, e.source, e.purpose, e.role, JSON.stringify(e.flags),
          e.proof_binding ? JSON.stringify(e.proof_binding) : null, e.effective_at, e.known_at, e.actor ?? null,
          Number.isInteger(e.reverts) ? e.reverts : null, now));
      if (e.op === "remove" && logRemovals) {
        stmts.push(this.db.prepare(
          `INSERT INTO portfolio_membership_removals (id, user_id, portfolio_id, account_id, seq, effective_at, known_at, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(newId("rmv", this.random), userId, portfolioId, e.account_id, e.seq, e.effective_at, e.known_at, now));
      }
      if (e.op === "remove" || e.op === "relink") {
        // Withdrawal and relinking spend every pending challenge for that account in this book only.
        stmts.push(this.db.prepare(
          `UPDATE wallet_proof_challenges SET consumed_at = ?, invalidated = ?
            WHERE portfolio_id = ? AND account_id = ? AND consumed_at IS NULL`).bind(now, e.op, portfolioId, e.account_id));
      }
    }
    if (proof) {
      const used = fresh.find((e) => e.proof_binding && e.account_id === proof.account_id);
      stmts.push(this.db.prepare(`UPDATE wallet_proofs SET used_at = ?, used_seq = ? WHERE proof_id = ?`)
        .bind(now, used?.seq ?? null, proof.proof_id));
    }
    stmts.push(this.db.prepare(`UPDATE portfolios SET updated_at = ? WHERE id = ? AND user_id = ?`).bind(now, portfolioId, userId));
    try { await this.db.batch(stmts); } catch (e) { return conflictOf(e); }
    return { ok: true, version: after.version, ...(log ? { log } : {}) };
  }

  /* ---------- proof of control ---------- */

  /**
   * Issue a one-use challenge for an account. ctx: { network, address | account_id,
   * purpose, kind }. The book is read here; the caller never supplies a generation.
   */
  async issueChallenge(userId, portfolioId, ctx = {}, { ttl_ms } = {}) {
    if (carriesSecretMaterial(ctx)) return fail("secret_material_refused", 400);
    const loaded = await this.loadBook(userId, portfolioId);
    if (!loaded.ok) return loaded;
    let captured = null;
    const sink = { put: (c) => { captured = c; return true; } };
    const rnd = () => newId("x", this.random).slice(2);
    const r = issuePure(sink, { ...ctx, tenant_id: userId, book: loaded.book },
      { now: this.clock(), ...(ttl_ms ? { ttl_ms } : {}), random: rnd });
    if (!r.ok) return fail(r.reason, 400);
    const c = captured;
    await this.db.prepare(
      `INSERT INTO wallet_proof_challenges (challenge_id, user_id, portfolio_id, account_id, network, purpose, kind, generation,
         issued_at, expires_at, policy, statement_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(c.challenge_id, userId, portfolioId, c.account_id, c.network, c.purpose, c.kind, c.generation,
        c.issued_at, c.expires_at, c.policy, c.statement_hash).run();
    return { ok: true, challenge: c };
  }

  /**
   * Complete a challenge. `completion` carries the binding fields as the
   * client saw them, `signature_ok` from the SIWE verifier and, for contract
   * or delegated accounts, an admitted exact-chain `state_read`.
   * Returns { ok, verified, reason?, proof_id? }.
   */
  async completeProof(userId, portfolioId, challengeId, completion = {}) {
    if (carriesSecretMaterial(completion)) return fail("secret_material_refused", 400);
    const unknown = { ok: false, verified: false, reason: "unknown_challenge", http: 404 };
    if (!(await this.#owns(userId, portfolioId)) || typeof challengeId !== "string") return unknown;
    const row = await this.db.prepare(
      `SELECT * FROM wallet_proof_challenges WHERE challenge_id = ? AND user_id = ? AND portfolio_id = ?`)
      .bind(challengeId, userId, portfolioId).first();
    if (!row) return unknown;
    const c = rowToChallenge(row);
    const { book } = await this.loadBook(userId, portfolioId);
    const now = this.clock();
    const refused = precheckCompletion(c, completion, { now, book });
    if (refused) return { ...refused, http: 409 };
    const outcome = settleCompletion(c, completion, now);
    const proof_id = outcome.verified ? newId("prf", this.random) : null;
    const stmts = [this.db.prepare(
      `UPDATE wallet_proof_challenges SET consumed_at = ?, outcome = ? WHERE challenge_id = ?`)
      .bind(now, outcome.verified ? "verified" : outcome.reason, challengeId)];
    if (proof_id) {
      const p = outcome.proof;
      stmts.push(this.db.prepare(
        `INSERT INTO wallet_proofs (proof_id, challenge_id, user_id, portfolio_id, account_id, network, purpose, kind, generation,
           verified_at, expires_at, policy, effective_block, code_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(proof_id, challengeId, userId, portfolioId, p.account_id, p.network, p.purpose, p.kind, p.generation,
          p.verified_at, p.expires_at, p.policy, p.effective_block ?? null, p.code_hash ?? null));
    }
    try { await this.db.batch(stmts); } catch (e) {
      const conflict = conflictOf(e);
      return { ok: false, verified: false, reason: conflict.error, http: 409 };
    }
    return outcome.verified ? { ok: true, verified: true, proof_id } : { ok: true, verified: false, reason: outcome.reason };
  }

  async #proofRow(userId, portfolioId, proofId) {
    if (typeof proofId !== "string") return null;
    const r = await this.db.prepare(`SELECT * FROM wallet_proofs WHERE proof_id = ? AND user_id = ? AND portfolio_id = ?`)
      .bind(proofId, userId, portfolioId).first();
    return r ? rowToProof(r) : null;
  }

  /** Whether a stored proof still holds for the book as it is now. */
  async proofStatus(userId, portfolioId, proofId, { code_hash } = {}) {
    const loaded = await this.loadBook(userId, portfolioId);
    if (!loaded.ok) return { valid: false, reason: "no_proof" };
    const p = await this.#proofRow(userId, portfolioId, proofId);
    return proofStatusPure(p, { now: this.clock(), book: loaded.book, ...(code_hash !== undefined ? { code_hash } : {}) });
  }
}
