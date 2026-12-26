// worker/lib/chain/routing-policy.js
// ----------------------------------------------------------------------------
// Atomic routing revisions (#258). Contract: docs/data-contracts/routing-revisions.md
//
// A routing policy for one scope — environment × chain × capability ×
// workload — is an immutable revision that names registry endpoints (#204)
// *at a version*, with traffic shares, standby order, failure domains and
// budgets. The lifecycle is
//
//   preview → propose (idempotency key) → approve (bound to the content hash,
//   approver ≠ proposer) → apply (compare-and-swap of the active pointer, in
//   one D1 batch with the status change and the outbox event)
//
// and rollback is a new proposal copied from an earlier active revision whose
// endpoints are still eligible today; it goes through the same approval.
//
// At read time the cached desired policy never beats the registry: an endpoint
// the registry has quarantined, retired or seen on the wrong network is
// excluded however recent the cache, and when the revocation snapshot is older
// than its allowed age the router fails closed instead of guessing.
//
// The read path uses the effective policy and the router through the chain
// reader (lib/chain/reader.js, #212), which is off by default. No route changes
// a policy yet; that is for the admin console (#244), coordinated on #200.
//
// Authorization (S12 criterion 44, #242): worker code changes routing only
// through `routingAdmin`, which checks `routing.publish` for the caller's
// scope and, for approve and apply, a step-up grant bound to the exact
// revision and content hash, consumed in the same D1 batch as the change.
// The raw propose/approve/apply/reject/proposeRollback below take a bare
// actor and are for tests and the simulator; test/control-plane-adversarial.mjs
// fails if any file under worker/ other than this one imports them.
// ----------------------------------------------------------------------------

import { routability, CAPABILITIES } from "../provider-registry.js";
import { OPERATIONS, RETRYABLE, capabilityFor } from "./interface.js";
import { authorize } from "../permissions.js";
import { checkStepUp } from "../step-up.js";

export const REVISION_STATES = Object.freeze(["proposed", "approved", "active", "superseded", "rejected"]);
export const FULL_SHARE = 10000;   // basis points
export const DEFAULT_MAX_REVOCATION_AGE_MS = 5 * 60 * 1000;

export class RoutingError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

// ---- content ----------------------------------------------------------------

function scopeOf(s) {
  if (!s || typeof s !== "object") throw new RoutingError("scope_required");
  const scope = { env: s.env, chainId: s.chainId, capability: s.capability, workload: s.workload || "default" };
  for (const k of ["env", "chainId", "capability"]) {
    if (typeof scope[k] !== "string" || !scope[k]) throw new RoutingError("scope_invalid", k);
  }
  if (!CAPABILITIES.includes(scope.capability)) throw new RoutingError("scope_invalid", "capability");
  return scope;
}
const scopeKey = (s) => [s.env, s.chainId, s.capability, s.workload].join("|");

/**
 * Canonical form: allocations sorted by endpoint id, fixed key order, numbers
 * as integers. Two contents that mean the same thing hash the same.
 */
export function normalizeContent(content) {
  if (!content || !Array.isArray(content.allocations)) throw new RoutingError("content_invalid", "allocations");
  const allocations = content.allocations.map((a) => ({
    endpoint_id: String(a.endpoint_id),
    endpoint_version: Number(a.endpoint_version),
    traffic_bps: Number(a.traffic_bps || 0),
    standby_rank: a.standby_rank == null ? null : Number(a.standby_rank),
    failure_domain: a.failure_domain == null ? null : String(a.failure_domain),
  })).sort((x, y) => (x.endpoint_id < y.endpoint_id ? -1 : x.endpoint_id > y.endpoint_id ? 1 : 0));
  const b = content.budgets || {};
  const budgets = {
    max_attempts: b.max_attempts == null ? null : Number(b.max_attempts),
    max_unit_cost_micros: b.max_unit_cost_micros == null ? null : Number(b.max_unit_cost_micros),
  };
  return { allocations, budgets };
}

const canonicalJson = (c) => JSON.stringify(normalizeContent(c));

export async function contentHash(content) {
  const bytes = new TextEncoder().encode(canonicalJson(content));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Validate content for a scope against a registry snapshot.
 *   { ok, errors: [{ code, endpoint_id? , detail? }], warnings: [...] }
 * `checkVersions: false` is used only when rebasing a rollback.
 */
export function validateContent(registry, scopeIn, content, { profile = "production", checkVersions = true } = {}) {
  const scope = scopeOf(scopeIn);
  const errors = [], warnings = [];
  let c;
  try { c = normalizeContent(content); } catch (e) { return { ok: false, errors: [{ code: e.code, detail: e.detail }], warnings }; }
  const chain = registry.chains.find((x) => x.id === scope.chainId);
  if (!chain) errors.push({ code: "unknown_chain" });
  const seen = new Set();
  let share = 0, primaries = 0, standbys = 0;
  const domains = new Set();
  const ranks = new Set();
  for (const a of c.allocations) {
    if (seen.has(a.endpoint_id)) { errors.push({ code: "duplicate_endpoint", endpoint_id: a.endpoint_id }); continue; }
    seen.add(a.endpoint_id);
    if (!Number.isInteger(a.traffic_bps) || a.traffic_bps < 0 || a.traffic_bps > FULL_SHARE) {
      errors.push({ code: "traffic_bps_invalid", endpoint_id: a.endpoint_id });
    }
    if (a.traffic_bps > 0) { primaries++; share += a.traffic_bps; }
    if (a.standby_rank != null) {
      if (!Number.isInteger(a.standby_rank) || a.standby_rank < 1) errors.push({ code: "standby_rank_invalid", endpoint_id: a.endpoint_id });
      else if (ranks.has(a.standby_rank)) errors.push({ code: "standby_rank_duplicate", endpoint_id: a.endpoint_id });
      ranks.add(a.standby_rank);
      if (a.traffic_bps > 0) errors.push({ code: "standby_with_traffic", endpoint_id: a.endpoint_id });
      standbys++;
    } else if (a.traffic_bps === 0) {
      errors.push({ code: "allocation_without_role", endpoint_id: a.endpoint_id });
    }
    if (a.failure_domain) domains.add(a.failure_domain);
    else warnings.push({ code: "failure_domain_missing", endpoint_id: a.endpoint_id });

    const ep = registry.endpoints.find((e) => e.id === a.endpoint_id);
    if (!ep) { errors.push({ code: "unknown_endpoint", endpoint_id: a.endpoint_id }); continue; }
    if (ep.chain_id !== scope.chainId) { errors.push({ code: "endpoint_wrong_chain", endpoint_id: a.endpoint_id }); continue; }
    if (checkVersions && ep.version !== a.endpoint_version) {
      errors.push({ code: "endpoint_version_stale", endpoint_id: a.endpoint_id, detail: { referenced: a.endpoint_version, live: ep.version } });
    }
    const r = routability({
      chain, endpoint: ep,
      provider: registry.providers.find((p) => p.id === ep.provider_id),
      capabilities: registry.capabilities.filter((x) => x.endpoint_id === ep.id),
    }, [scope.capability], {}, { profile });
    if (!r.ok) errors.push({ code: "endpoint_not_routable", endpoint_id: a.endpoint_id, detail: r.reasons });
    if (c.budgets.max_unit_cost_micros != null && ep.unit_cost_micros != null && ep.unit_cost_micros > c.budgets.max_unit_cost_micros) {
      errors.push({ code: "over_cost_budget", endpoint_id: a.endpoint_id });
    }
  }
  if (!primaries) errors.push({ code: "no_primary" });
  else if (share !== FULL_SHARE) errors.push({ code: "shares_do_not_sum", detail: { sum: share, expected: FULL_SHARE } });
  if (primaries + standbys < 2) errors.push({ code: "no_fallback" });
  if (domains.size === 1 && c.allocations.length > 1) warnings.push({ code: "single_failure_domain" });
  if (c.budgets.max_attempts != null && !(Number.isInteger(c.budgets.max_attempts) && c.budgets.max_attempts >= 1)) {
    errors.push({ code: "max_attempts_invalid" });
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Typed diff between two contents (either may be null). */
export function diffContent(prev, next) {
  const a = new Map((prev ? normalizeContent(prev).allocations : []).map((x) => [x.endpoint_id, x]));
  const b = new Map((next ? normalizeContent(next).allocations : []).map((x) => [x.endpoint_id, x]));
  const out = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const from = a.get(id) || null, to = b.get(id) || null;
    if (!from) out.push({ endpoint_id: id, change: "added", from, to });
    else if (!to) out.push({ endpoint_id: id, change: "removed", from, to });
    else {
      const fields = ["endpoint_version", "traffic_bps", "standby_rank", "failure_domain"].filter((k) => from[k] !== to[k]);
      if (fields.length) out.push({ endpoint_id: id, change: "changed", fields, from, to });
    }
  }
  const ba = prev ? normalizeContent(prev).budgets : null, bb = next ? normalizeContent(next).budgets : null;
  if (ba && bb && JSON.stringify(ba) !== JSON.stringify(bb)) out.push({ budgets: true, change: "changed", from: ba, to: bb });
  return out;
}

// ---- D1 layer -----------------------------------------------------------------

const parse = (row) => (row ? { ...row, content: JSON.parse(row.content_json) } : null);

export async function getRevision(db, id) {
  return parse(await db.prepare("SELECT * FROM routing_revisions WHERE id = ?").bind(id).first());
}

/** The active pointer and its revision for a scope, or null. */
export async function loadActive(db, scopeIn) {
  const s = scopeOf(scopeIn);
  const ptr = await db.prepare(
    "SELECT * FROM routing_active WHERE env = ? AND chain_id = ? AND capability = ? AND workload = ?"
  ).bind(s.env, s.chainId, s.capability, s.workload).first();
  if (!ptr) return null;
  return { pointer: ptr, revision: await getRevision(db, ptr.revision_id) };
}

/** Validation, diff against the active revision, and hash — writes nothing. */
export async function preview(db, registry, { scope: scopeIn, content, profile = "production" }) {
  const scope = scopeOf(scopeIn);
  const active = await loadActive(db, scope);
  const v = validateContent(registry, scope, content, { profile });
  return {
    ...v,
    contentHash: await contentHash(content),
    parentRevisionId: active ? active.revision.id : null,
    diff: diffContent(active ? active.revision.content : null, content),
  };
}

function actorId(actor) {
  if (!actor || !actor.id) throw new RoutingError("actor_required");
  return String(actor.id);
}
function needReason(reason) {
  if (typeof reason !== "string" || !reason.trim()) throw new RoutingError("reason_required");
  return reason.trim();
}
const newId = (p) => p + "_" + crypto.randomUUID().replace(/-/g, "").slice(0, 20);

function eventStmt(db, scope, { kind, revisionId, fromRevisionId = null, actor, reason = null, detail = null, now, guard = null }) {
  const cols = `(id, env, chain_id, capability, workload, kind, revision_id, from_revision_id, actor_id, reason, detail_json, created_at)`;
  const vals = [newId("rev_evt"), scope.env, scope.chainId, scope.capability, scope.workload, kind, revisionId,
    fromRevisionId, actor, reason, detail == null ? null : JSON.stringify(detail), now];
  if (!guard) return db.prepare(`INSERT INTO routing_events ${cols} VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...vals);
  return db.prepare(`INSERT INTO routing_events ${cols} SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard.sql}`).bind(...vals, ...guard.binds);
}

/**
 * Record a proposal. The same idempotency key with the same scope and content
 * returns the existing revision (`replayed: true`); with anything else it is
 * refused (`idempotency_conflict`). Invalid content is refused with the
 * validation errors; nothing is written.
 */
export async function propose(db, registry, { scope: scopeIn, content, actor, reason, idempotencyKey, now = Date.now(), profile = "production", kind = "change" }) {
  const scope = scopeOf(scopeIn);
  const who = actorId(actor);
  const why = needReason(reason);
  if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8) throw new RoutingError("idempotency_key_required");
  const hash = await contentHash(content);

  const prior = await db.prepare("SELECT * FROM routing_revisions WHERE idempotency_key = ?").bind(idempotencyKey).first();
  if (prior) {
    const same = prior.content_hash === hash && scopeKey({ env: prior.env, chainId: prior.chain_id, capability: prior.capability, workload: prior.workload }) === scopeKey(scope);
    if (!same) throw new RoutingError("idempotency_conflict", { revisionId: prior.id });
    return { revision: parse(prior), replayed: true };
  }

  const v = validateContent(registry, scope, content, { profile });
  if (!v.ok) throw new RoutingError("invalid_content", v.errors);
  const active = await loadActive(db, scope);
  const id = newId("rev");
  try {
    await db.batch([
      db.prepare(`INSERT INTO routing_revisions
          (id, env, chain_id, capability, workload, parent_revision_id, kind, content_json, content_hash,
           proposed_by, proposed_at, reason, idempotency_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, scope.env, scope.chainId, scope.capability, scope.workload, active ? active.revision.id : null,
          kind, canonicalJson(content), hash, who, now, why, idempotencyKey),
      eventStmt(db, scope, { kind: "proposed", revisionId: id, fromRevisionId: active ? active.revision.id : null, actor: who, reason: why, now }),
    ]);
  } catch (e) {
    // A concurrent request with the same key won the insert: answer as a replay.
    if (/UNIQUE/i.test(String(e && e.message))) return propose(db, registry, { scope, content, actor, reason, idempotencyKey, now, profile, kind });
    throw e;
  }
  return { revision: await getRevision(db, id), replayed: false, warnings: v.warnings };
}

/**
 * Approve exactly the content that was reviewed: `contentHash` must be the
 * revision's hash, and the approver must not be the proposer.
 */
export async function approve(db, { revisionId, contentHash: approvedHash, actor, evidence = null, now = Date.now(), extra = [] }) {
  const who = actorId(actor);
  const rev = await getRevision(db, revisionId);
  if (!rev) throw new RoutingError("revision_not_found");
  if (rev.status !== "proposed") throw new RoutingError("not_proposed", rev.status);
  if (approvedHash !== rev.content_hash) throw new RoutingError("approval_hash_mismatch");
  if (who === rev.proposed_by) throw new RoutingError("self_approval");
  const scope = { env: rev.env, chainId: rev.chain_id, capability: rev.capability, workload: rev.workload };
  const res = await db.batch([
    db.prepare(`UPDATE routing_revisions SET status = 'approved', approved_by = ?, approved_at = ?, approval_hash = ?, approval_evidence = ?
                 WHERE id = ? AND status = 'proposed'`)
      .bind(who, now, approvedHash, evidence, revisionId),
    eventStmt(db, scope, { kind: "approved", revisionId, actor: who, now,
      guard: { sql: "EXISTS (SELECT 1 FROM routing_revisions WHERE id = ? AND approved_by = ? AND approved_at = ?)", binds: [revisionId, who, now] } }),
    ...extra,
  ]);
  if (!res[0].meta.changes) throw new RoutingError("not_proposed");
  return getRevision(db, revisionId);
}

export async function reject(db, { revisionId, actor, reason, now = Date.now() }) {
  const who = actorId(actor);
  const why = needReason(reason);
  const rev = await getRevision(db, revisionId);
  if (!rev) throw new RoutingError("revision_not_found");
  const scope = { env: rev.env, chainId: rev.chain_id, capability: rev.capability, workload: rev.workload };
  const res = await db.batch([
    db.prepare("UPDATE routing_revisions SET status = 'rejected' WHERE id = ? AND status IN ('proposed','approved')").bind(revisionId),
    eventStmt(db, scope, { kind: "rejected", revisionId, actor: who, reason: why, now,
      guard: { sql: "changes() = 1", binds: [] } }),   // only if this call rejected it
  ]);
  if (!res[0].meta.changes) throw new RoutingError("not_rejectable", rev.status);
  return getRevision(db, revisionId);
}

/**
 * Make an approved revision active.
 *
 *   apply(db, registry, { revisionId, expectedActiveId, actor, reason })
 *
 * `expectedActiveId` is the revision the caller saw as active (null for a
 * scope with no policy yet). Refused when the pointer has moved
 * (`active_conflict`), when the revision was proposed against a different
 * parent (`stale_parent`), or when the content is no longer valid against the
 * live registry (`not_valid_at_apply`). The pointer move, both status
 * changes and the outbox event are one D1 batch: they happen together or not
 * at all.
 */
export async function apply(db, registry, { revisionId, expectedActiveId = null, actor, reason, now = Date.now(), profile = "production", extra = [] }) {
  const who = actorId(actor);
  const why = needReason(reason);
  const rev = await getRevision(db, revisionId);
  if (!rev) throw new RoutingError("revision_not_found");
  if (rev.status !== "approved") throw new RoutingError("not_approved", rev.status);
  if (rev.approval_hash !== rev.content_hash) throw new RoutingError("approval_hash_mismatch");
  const scope = { env: rev.env, chainId: rev.chain_id, capability: rev.capability, workload: rev.workload };

  const live = await loadActive(db, scope);
  const liveId = live ? live.revision.id : null;
  if (liveId !== expectedActiveId) throw new RoutingError("active_conflict", { live: liveId });
  if ((rev.parent_revision_id || null) !== liveId) throw new RoutingError("stale_parent", { parent: rev.parent_revision_id, live: liveId });
  const v = validateContent(registry, scope, rev.content, { profile });
  if (!v.ok) throw new RoutingError("not_valid_at_apply", v.errors);

  const sc = [scope.env, scope.chainId, scope.capability, scope.workload];
  const moved = { sql: `EXISTS (SELECT 1 FROM routing_active WHERE env = ? AND chain_id = ? AND capability = ? AND workload = ? AND revision_id = ? AND updated_at = ?)`,
    binds: [...sc, revisionId, now] };
  const isApproved = "EXISTS (SELECT 1 FROM routing_revisions WHERE id = ? AND status = 'approved')";
  const pointer = expectedActiveId == null
    ? db.prepare(`INSERT OR IGNORE INTO routing_active (env, chain_id, capability, workload, revision_id, version, updated_at)
                  SELECT ?, ?, ?, ?, ?, 1, ? WHERE ${isApproved}`).bind(...sc, revisionId, now, revisionId)
    : db.prepare(`UPDATE routing_active SET revision_id = ?, version = version + 1, updated_at = ?
                   WHERE env = ? AND chain_id = ? AND capability = ? AND workload = ? AND revision_id = ? AND ${isApproved}`)
        .bind(revisionId, now, ...sc, expectedActiveId, revisionId);
  const stmts = [pointer];
  if (expectedActiveId != null) {
    stmts.push(db.prepare(`UPDATE routing_revisions SET status = 'superseded', superseded_at = ? WHERE id = ? AND status = 'active' AND ${moved.sql}`)
      .bind(now, expectedActiveId, ...moved.binds));
  }
  stmts.push(db.prepare(`UPDATE routing_revisions SET status = 'active', activated_at = ? WHERE id = ? AND status = 'approved' AND ${moved.sql}`)
    .bind(now, revisionId, ...moved.binds));
  stmts.push(eventStmt(db, scope, { kind: rev.kind === "rollback" ? "rolled_back" : "applied", revisionId, fromRevisionId: expectedActiveId,
    actor: who, reason: why, now, detail: { contentHash: rev.content_hash }, guard: moved }));
  stmts.push(...extra);
  const res = await db.batch(stmts);
  if (!res[0].meta.changes) throw new RoutingError("active_conflict");
  return loadActive(db, scope);
}

/**
 * Earlier revisions of a scope that could be restored today, and why the
 * others cannot: a revision that was once active, is not the current one, and
 * whose endpoints are all still routable for the capability.
 */
export async function rollbackCandidates(db, registry, scopeIn, { profile = "production" } = {}) {
  const s = scopeOf(scopeIn);
  const rows = (await db.prepare(
    `SELECT * FROM routing_revisions WHERE env = ? AND chain_id = ? AND capability = ? AND workload = ?
       AND status = 'superseded' AND activated_at IS NOT NULL ORDER BY activated_at DESC`
  ).bind(s.env, s.chainId, s.capability, s.workload).all()).results || [];
  return rows.map(parse).map((r) => {
    const v = validateContent(registry, s, r.content, { profile, checkVersions: false });
    return { revisionId: r.id, activatedAt: r.activated_at, eligible: v.ok, errors: v.errors };
  });
}

/**
 * Propose restoring an earlier revision. The content is copied and rebased on
 * the endpoints' live versions; ineligible targets are refused
 * (`rollback_target_ineligible`). Approval and apply follow as usual.
 */
export async function proposeRollback(db, registry, { scope: scopeIn, toRevisionId, actor, reason, idempotencyKey, now = Date.now(), profile = "production" }) {
  const scope = scopeOf(scopeIn);
  const cands = await rollbackCandidates(db, registry, scope, { profile });
  const c = cands.find((x) => x.revisionId === toRevisionId);
  if (!c) throw new RoutingError("rollback_target_not_found");
  if (!c.eligible) throw new RoutingError("rollback_target_ineligible", c.errors);
  const target = await getRevision(db, toRevisionId);
  const content = normalizeContent(target.content);
  content.allocations = content.allocations.map((a) => ({ ...a, endpoint_version: registry.endpoints.find((e) => e.id === a.endpoint_id).version }));
  return propose(db, registry, { scope, content, actor, reason: `${needReason(reason)} (rollback to ${toRevisionId})`, idempotencyKey, now, profile, kind: "rollback" });
}

// ---- authorized entry points (the only ones worker code may call) -------------------

export const ROUTING_PERMISSION = "routing.publish";
/** Operations that need a fresh step-up grant (when the routing class is enforced). */
export const ROUTING_STEP_UP_OPS = Object.freeze(["approve", "apply"]);

/** The resource an assignment's scope is matched against. */
export function routingResource(scope) {
  return { env: scope.env, chain_id: scope.chainId, capability: scope.capability, workload: scope.workload };
}
async function revisionScope(db, revisionId) {
  const rev = await getRevision(db, revisionId);
  if (!rev) throw new RoutingError("revision_not_found");
  return { rev, scope: { env: rev.env, chainId: rev.chain_id, capability: rev.capability, workload: rev.workload } };
}

/**
 * Authorize one routing operation for `auth` ({ user, principal, mode }, as
 * requirePrincipal returns it). Refuses with RoutingError("forbidden") or the
 * step-up body (`step_up_required` / `step_up_unavailable`). Returns the
 * step-up check (null when step-up is not required) for the caller to consume.
 */
export async function authorizeRouting(env, auth, op, { scope, payload = {}, grantId = null, now = Date.now() }) {
  if (!auth || !auth.user || !auth.user.id || !auth.principal) throw new RoutingError("forbidden", "no_principal");
  const d = authorize(auth.principal, ROUTING_PERMISSION, routingResource(scope), { mode: auth.mode });
  if (!d.allow) throw new RoutingError("forbidden", d.reason);
  if (!ROUTING_STEP_UP_OPS.includes(op)) return null;
  const su = await checkStepUp(env, { principal: auth.user, action: ROUTING_PERMISSION, resource: routingResource(scope), payload: { op, ...payload }, grantId, now });
  if (!su.required) return null;
  if (!su.ok) throw new RoutingError(su.body.error, su.body);
  return su;
}

const consumeStmts = (db, su, revisionId, now) => (su ? [su.consume(db, "routing:" + revisionId, now)] : []);

/**
 * Routing changes on behalf of a signed-in principal. Each call authorizes
 * first and writes nothing when refused. Step-up payloads bind the grant to
 * the exact change: approve → { op, revision_id, content_hash };
 * apply → { op, revision_id, content_hash, expected_active_id }.
 */
export const routingAdmin = Object.freeze({
  async propose(env, auth, registry, args) {
    await authorizeRouting(env, auth, "propose", { scope: scopeOf(args.scope), now: args.now });
    return propose(env.HEALTH_DB, registry, { ...args, actor: { id: auth.user.id } });
  },
  async proposeRollback(env, auth, registry, args) {
    await authorizeRouting(env, auth, "propose", { scope: scopeOf(args.scope), now: args.now });
    return proposeRollback(env.HEALTH_DB, registry, { ...args, actor: { id: auth.user.id } });
  },
  async reject(env, auth, { revisionId, reason, now = Date.now() }) {
    const { scope } = await revisionScope(env.HEALTH_DB, revisionId);
    await authorizeRouting(env, auth, "reject", { scope, now });
    return reject(env.HEALTH_DB, { revisionId, actor: { id: auth.user.id }, reason, now });
  },
  async approve(env, auth, { revisionId, contentHash, evidence = null, stepUpGrant = null, now = Date.now() }) {
    const db = env.HEALTH_DB;
    const { scope } = await revisionScope(db, revisionId);
    const su = await authorizeRouting(env, auth, "approve", { scope, grantId: stepUpGrant, now,
      payload: { revision_id: revisionId, content_hash: contentHash ?? null } });
    return approve(db, { revisionId, contentHash, actor: { id: auth.user.id }, evidence, now, extra: consumeStmts(db, su, revisionId, now) });
  },
  async apply(env, auth, registry, { revisionId, expectedActiveId = null, reason, stepUpGrant = null, now = Date.now(), profile = "production" }) {
    const db = env.HEALTH_DB;
    const { rev, scope } = await revisionScope(db, revisionId);
    const su = await authorizeRouting(env, auth, "apply", { scope, grantId: stepUpGrant, now,
      payload: { revision_id: revisionId, content_hash: rev.content_hash, expected_active_id: expectedActiveId } });
    return apply(db, registry, { revisionId, expectedActiveId, actor: { id: auth.user.id }, reason, now, profile, extra: consumeStmts(db, su, revisionId, now) });
  },
});

// ---- effective policy and routing ----------------------------------------------

/**
 * What may serve right now: the desired (cached) revision filtered by the live
 * registry. `revocation.asOf` is when the registry/revocation state was last
 * confirmed; when it is further than `maxRevocationAgeMs` from now, past or future, the answer is
 * `fail_closed` — a stale view might still list an endpoint that was revoked.
 */
export function resolveEffective({ revision, registry, revocation, now = Date.now(), maxRevocationAgeMs = DEFAULT_MAX_REVOCATION_AGE_MS, profile = "production" }) {
  if (!revision) return { status: "no_policy", primaries: [], standbys: [], excluded: [] };
  if (!revocation || !Number.isFinite(revocation.asOf) || Math.abs(now - revocation.asOf) > maxRevocationAgeMs) {
    return { status: "fail_closed", reason: "revocation_state_stale", desiredRevisionId: revision.id, primaries: [], standbys: [], excluded: [] };
  }
  const scope = { env: revision.env, chainId: revision.chain_id, capability: revision.capability, workload: revision.workload };
  const chain = registry.chains.find((c) => c.id === scope.chainId);
  const excluded = [], ok = [];
  for (const a of normalizeContent(revision.content).allocations) {
    const ep = registry.endpoints.find((e) => e.id === a.endpoint_id);
    if (!ep) { excluded.push({ endpoint_id: a.endpoint_id, reasons: ["endpoint_missing"] }); continue; }
    const r = routability({
      chain, endpoint: ep,
      provider: registry.providers.find((p) => p.id === ep.provider_id),
      capabilities: registry.capabilities.filter((x) => x.endpoint_id === ep.id),
    }, [scope.capability], {}, { profile });
    if (!r.ok) { excluded.push({ endpoint_id: a.endpoint_id, reasons: r.reasons }); continue; }
    ok.push({ ...a, live_version: ep.version, version_drift: ep.version !== a.endpoint_version });
  }
  const primaries = ok.filter((a) => a.traffic_bps > 0);
  const standbys = ok.filter((a) => a.traffic_bps === 0).sort((x, y) => x.standby_rank - y.standby_rank);
  const status = !primaries.length && !standbys.length ? "no_eligible_endpoint" : excluded.length ? "degraded" : "as_desired";
  return { status, desiredRevisionId: revision.id, contentHash: revision.content_hash, primaries, standbys, excluded, budgets: normalizeContent(revision.content).budgets };
}

// FNV-1a: a stable, dependency-free spread of routing keys over 0..9999.
function bucket(key) {
  let h = 0x811c9dc5;
  for (const ch of String(key)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % FULL_SHARE;
}

/** Attempt order: weighted pick by key among primaries, the other primaries, then standbys by rank. */
export function attemptOrder(effective, routingKey) {
  const prim = effective.primaries;
  const total = prim.reduce((s, a) => s + a.traffic_bps, 0);
  let first = null;
  if (total > 0) {
    let b = bucket(routingKey) % total;
    for (const a of prim) { if (b < a.traffic_bps) { first = a; break; } b -= a.traffic_bps; }
  }
  const rest = prim.filter((a) => a !== first);
  return [...(first ? [first] : []), ...rest, ...effective.standbys];
}

/**
 * createPolicyRouter({ registry, adapters, revision, revocation, now, ... })
 *   .read(op, request, { routingKey }) → envelope + routing
 *
 * routing: { desiredRevisionId, effectiveStatus, servedEndpointId,
 *   servedEndpointVersion, fallbackReason, excluded, attempts, trace }
 * `trace` is enough to reconstruct the input: revision and content hash, the
 * endpoint and its registry version, the operation, request and block.
 */
export function createPolicyRouter({ registry, adapters, revision, revocation, now = () => Date.now(), maxRevocationAgeMs, profile = "production", isHealthy = () => true, onWrongNetwork = () => {} }) {
  return {
    async read(op, request = {}, { routingKey = "" } = {}) {
      if (!OPERATIONS[op]) throw new TypeError("not a read operation: " + op);
      const cap = capabilityFor(op, request);
      const base = { desiredRevisionId: revision ? revision.id : null, capability: cap, attempts: [], excluded: [] };
      if (revision && cap !== revision.capability) {
        return { ok: false, error: { code: "unsupported", detail: "policy_scope_mismatch" }, endpointId: null,
          routing: { ...base, effectiveStatus: "scope_mismatch", fallbackReason: null, servedEndpointId: null } };
      }
      const eff = resolveEffective({ revision, registry, revocation, now: now(), maxRevocationAgeMs, profile });
      base.excluded = eff.excluded;
      if (eff.status === "fail_closed" || eff.status === "no_policy" || eff.status === "no_eligible_endpoint") {
        return { ok: false, error: { code: "unavailable", detail: eff.reason || eff.status }, endpointId: null,
          routing: { ...base, effectiveStatus: eff.status, fallbackReason: null, servedEndpointId: null } };
      }
      const order = attemptOrder(eff, routingKey).filter((a) => adapters[a.endpoint_id] && isHealthy(a.endpoint_id));
      const maxAttempts = eff.budgets.max_attempts || order.length;
      let last = null, reason = null;
      for (let i = 0; i < order.length && i < maxAttempts; i++) {
        const a = order[i];
        const res = await adapters[a.endpoint_id][op](request, {});
        base.attempts.push({ endpointId: a.endpoint_id, ok: res.ok, code: res.ok ? null : res.error.code, attemptId: res.attemptId });
        if (res.ok) {
          return { ...res, routing: { ...base, effectiveStatus: eff.status,
            servedEndpointId: a.endpoint_id, servedEndpointVersion: a.live_version, servedAs: a.traffic_bps > 0 ? "primary" : "standby",
            fallbackReason: i === 0 ? null : reason,
            trace: { revisionId: revision.id, contentHash: revision.content_hash, endpointId: a.endpoint_id,
              endpointVersion: a.live_version, op, request, block: res.block || null, observedAt: res.observedAt } } };
        }
        last = res;
        reason = res.error.code;
        if (res.error.code === "wrong_network") { onWrongNetwork(a.endpoint_id, res); continue; }
        if (!RETRYABLE.includes(res.error.code)) break;
      }
      return { ...(last || { ok: false, error: { code: "unavailable", detail: "no_attempt" } }),
        routing: { ...base, effectiveStatus: eff.status, servedEndpointId: null, fallbackReason: reason, outcome: "all_failed" } };
    },
  };
}

/**
 * Per-isolate cache of active revisions. `get` returns the cached revision
 * while fresh, otherwise reloads. Freshness of the *policy* never decides
 * eligibility: resolveEffective re-checks every endpoint against the registry.
 */
export function createPolicyCache({ db, ttlMs = 30000, clock = () => Date.now() }) {
  const m = new Map();
  return {
    async get(scope) {
      const k = scopeKey(scopeOf(scope));
      const hit = m.get(k);
      if (hit && clock() - hit.at < ttlMs) return { revision: hit.revision, cache: "warm" };
      const a = await loadActive(db, scope);
      m.set(k, { revision: a ? a.revision : null, at: clock() });
      return { revision: a ? a.revision : null, cache: "cold" };
    },
    invalidate(scope) { m.delete(scopeKey(scopeOf(scope))); },
  };
}
