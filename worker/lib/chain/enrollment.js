// worker/lib/chain/enrollment.js
// ----------------------------------------------------------------------------
// Source enrollment workflow (#214). Contract: docs/data-contracts/endpoint-enrollment.md
//
// A provider-chain endpoint (#204) earns traffic in recorded steps instead of
// by editing configuration:
//
//   registered ─▶ verifying ─▶ shadow ─▶ canary ─▶ serving (ladder rungs)
//                     │            ▲        │  ▲       │
//                     ▼            └────────┴──┴───────┘  roll back
//            verification_failed
//   any live state ─▶ quarantined ─▶ verifying          any ─▶ retired
//
// Every transition is one D1 batch: the registry change (versioned, #204),
// an append-only transition row naming the evidence, and the durable audit
// row (#236). Approvals that add traffic (canary, increase) need
// `traffic.allocate`, step-up when enforced (#242), a passing shadow report,
// and an approver who is not the registrant. Narrowing actions (roll back,
// quarantine) need `endpoint.quarantine` and step-up when the routing class is
// enforced (owner decision on #214, 2026-12-10: every Super Admin node action,
// quarantine and rollback included, is behind step-up). The automatic
// guard quarantines on finalized-block divergence, wrong network or sustained
// unhealthy status, with no human action, and leaves an operator event.
//
// Adapters are duck-typed to the chain interface (#205) envelope:
//   await adapter.op(request) → { ok: true, value, block? } | { ok: false, error: { code } }
// so simulator endpoints (#206) and stubs plug in unchanged. No network I/O
// happens here except through the adapters passed in.
// ----------------------------------------------------------------------------

import { newId } from "../auth.js";
import { routability, endpointUpdateStatements, CAPABILITIES } from "../provider-registry.js";
import { authorize, RETIRE_PERMISSION } from "../permissions.js";
import { buildAuditRow, commitAudited, requireReason } from "../audit.js";
import { checkStepUp } from "../step-up.js";
import { secretDeletePlan } from "./credentials.js";
import { reachesBack } from "./coverage.js";

export const WORKFLOW_STATES = Object.freeze([
  "registered", "verifying", "verification_failed", "shadow", "canary", "serving", "quarantined", "retired",
]);
// kind → [allowed from-states (workflow), permission]
export const TRANSITIONS = Object.freeze({
  start_verification:  { from: ["registered", "verification_failed", "quarantined"], permission: "registry.endpoint.update" },
  verification_passed: { from: ["verifying"], permission: "registry.endpoint.update" },
  verification_failed: { from: ["verifying"], permission: "registry.endpoint.update" },
  approve_canary:      { from: ["shadow"], permission: "traffic.allocate" },
  increase:            { from: ["canary", "serving"], permission: "traffic.allocate" },
  roll_back:           { from: ["canary", "serving"], permission: "endpoint.quarantine" },
  quarantine:          { from: ["verifying", "shadow", "canary", "serving"], permission: "endpoint.quarantine" },
  guard_quarantine:    { from: ["shadow", "canary", "serving"], permission: null },
  // Retire has its own permission (owner decision on #214, 2026-12-10: "Retire needs its own
  // permission ... the operator may register but not retire").
  retire:              { from: ["registered", "verifying", "verification_failed", "shadow", "canary", "serving", "quarantined"], permission: RETIRE_PERMISSION },
});
export const GUARD_SIGNALS = Object.freeze(["finalized_divergence", "wrong_network", "unhealthy"]);
export const SYSTEM_GUARD = Object.freeze({ id: "system:guard", primary_wallet: "" });
// Read-only probe subject: the zero address (no keys, no funds assumed).
export const PROBE_ADDRESS = "0x0000000000000000000000000000000000000000";

export class EnrollmentError extends Error {
  constructor(code, status = 409, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}

/** Workflow state of a registry row. */
export function workflowState(ep) {
  if (ep.enrollment_state === "verifying" && ep.last_verification === "fail") return "verification_failed";
  return ep.enrollment_state;
}

// ---- loading ----------------------------------------------------------------------

async function load(db, endpointId) {
  const ep = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(endpointId).first();
  if (!ep) throw new EnrollmentError("endpoint_not_found", 404);
  const [chain, provider, caps] = await Promise.all([
    db.prepare("SELECT * FROM chains WHERE id = ?").bind(ep.chain_id).first(),
    db.prepare("SELECT * FROM providers WHERE id = ?").bind(ep.provider_id).first(),
    db.prepare("SELECT * FROM provider_endpoint_capabilities WHERE endpoint_id = ? ORDER BY capability").bind(endpointId).all(),
  ]);
  return { ep, chain, provider, capabilities: caps.results || [] };
}

export async function loadCriteria(db, chainId) {
  const row = await db.prepare("SELECT * FROM enrollment_criteria WHERE chain_id = ?").bind(chainId).first()
    || await db.prepare("SELECT * FROM enrollment_criteria WHERE chain_id = '*'").first();
  if (!row) throw new EnrollmentError("criteria_missing", 503);
  const ladder = JSON.parse(row.ladder_json);
  if (!Array.isArray(ladder) || !ladder.length || ladder.some((x, i) => !Number.isInteger(x) || x <= 0 || x > 10000 || (i && x <= ladder[i - 1]))) {
    throw new EnrollmentError("criteria_invalid_ladder", 503);
  }
  return { ...row, ladder };
}

export async function registrantOf(db, endpointId) {
  const r = await db.prepare("SELECT actor_id FROM endpoint_transitions WHERE endpoint_id = ? AND kind = 'register' ORDER BY created_at LIMIT 1").bind(endpointId).first();
  return r ? r.actor_id : null;
}

/**
 * Who started the verification the next approval rests on (the latest
 * start_verification). After a quarantine the endpoint re-enters through
 * start_verification, possibly with no registrant on record; the person who
 * re-verified is then the proposer of the failback and cannot also approve it.
 */
export async function verifierOf(db, endpointId) {
  const r = await db.prepare("SELECT actor_id FROM endpoint_transitions WHERE endpoint_id = ? AND kind = 'start_verification' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(endpointId).first();
  return r ? r.actor_id : null;
}

export async function history(db, endpointId) {
  return (await db.prepare("SELECT * FROM endpoint_transitions WHERE endpoint_id = ? ORDER BY created_at, rowid").bind(endpointId).all()).results || [];
}

// ---- authorization and step-up -----------------------------------------------------

function authorizeOp(auth, kind, endpointId) {
  const perm = TRANSITIONS[kind].permission;
  if (!perm) return;
  const d = authorize(auth.principal, perm, { endpoint_id: endpointId }, { mode: auth.mode });
  if (!d.allow) throw new EnrollmentError("forbidden", 403, d.reason);
}

async function stepUpFor(env, auth, action, endpointId, payload, grantId, now) {
  const su = await checkStepUp(env, { principal: auth.user, action, resource: { endpoint_id: endpointId }, payload, grantId, now });
  if (!su.required) return null;
  if (!su.ok) throw new EnrollmentError(su.body.error, su.status, su.body);
  return su;
}

// ---- the one write path -------------------------------------------------------------

/**
 * Commit one transition: registry patch (versioned), transition row, extra
 * evidence statements, step-up consumption and audit row, in one batch.
 */
async function commitTransition(env, { auth, actor, ctx, kind, toState, toBps, reason, evidenceRef = null, extra = [], stepUp = null, request, now, auditAfter = {} }) {
  const db = env.HEALTH_DB;
  const { ep } = ctx;
  const fromState = workflowState(ep);
  const patch = { ...(ctx.patch || {}) };
  if (toState !== ep.enrollment_state) patch.enrollment_state = toState;
  if (toBps !== ep.traffic_bps) patch.traffic_bps = toBps;
  const who = actor || auth.user;
  const why = requireReason("node.transition", reason);
  const regStmts = Object.keys(patch).length
    ? endpointUpdateStatements(db, { cur: ep, patch, actor: { id: who.id, label: kind }, reason: why, now })
    : [];
  const version = regStmts.length ? ep.version + 1 : ep.version;
  const tid = newId();
  const shownTo = toState === "verifying" && patch.last_verification === "fail" ? "verification_failed" : toState;
  const row = buildAuditRow(env, {
    actor: who, action: "node.transition", targetId: ep.id,
    before: { from_state: fromState, from_bps: ep.traffic_bps, version: ep.version },
    after: { to_state: shownTo, to_bps: toBps, version, evidence_ref: evidenceRef, kind, ...auditAfter },
    reason: why, request, now, stepUp: stepUp ? stepUp.audit : null,
  });
  const res = await commitAudited(env, row, [
    ...regStmts,   // includes a batch guard: a lost version CAS aborts everything, audit row included
    ...(stepUp ? [stepUp.consume(db, row.request_id, now)] : []),
    db.prepare(`INSERT INTO endpoint_transitions (id, endpoint_id, from_state, to_state, from_bps, to_bps, endpoint_version, actor_id, kind, reason, evidence_ref, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(tid, ep.id, kind === "register" ? null : fromState, shownTo, ep.traffic_bps, toBps, version, String(who.id), kind, why, evidenceRef, now),
    ...extra,
  ]);
  const after = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(ep.id).first();
  return { endpoint: after, transitionId: tid, auditSeq: res.chain_seq, state: workflowState(after) };
}

function requireFrom(ctx, kind) {
  const st = workflowState(ctx.ep);
  if (!TRANSITIONS[kind].from.includes(st)) throw new EnrollmentError("invalid_transition", 409, { from: st, kind });
}

// ---- operations ---------------------------------------------------------------------

/**
 * Register an endpoint: nothing is routed. `capabilities` are declared only.
 *   { providerId, chainId, capabilities: [{ capability, earliest_block?, max_log_range? }],
 *     locatorRef?, rate?: { requests, interval_s, burst, concurrency }, region?, costClass?, unitCostMicros?, priority? }
 */
export async function register(env, auth, spec, { reason, request, now = Date.now(), stepUpGrant } = {}) {
  const db = env.HEALTH_DB;
  const id = spec.id || "ep_" + newId().toLowerCase();
  const d = authorize(auth.principal, "registry.endpoint.update", { endpoint_id: id }, { mode: auth.mode });
  if (!d.allow) throw new EnrollmentError("forbidden", 403, d.reason);
  const [provider, chain] = await Promise.all([
    db.prepare("SELECT * FROM providers WHERE id = ?").bind(spec.providerId).first(),
    db.prepare("SELECT * FROM chains WHERE id = ?").bind(spec.chainId).first(),
  ]);
  if (!provider) throw new EnrollmentError("provider_not_found", 404);
  if (!chain) throw new EnrollmentError("chain_not_found", 404);
  const caps = Array.isArray(spec.capabilities) ? spec.capabilities : [];
  if (!caps.length) throw new EnrollmentError("capabilities_required", 400);
  for (const c of caps) if (!CAPABILITIES.includes(c.capability)) throw new EnrollmentError("unknown_capability", 400, c.capability);
  const dup = await db.prepare("SELECT id FROM provider_endpoints WHERE provider_id = ? AND chain_id = ?").bind(spec.providerId, spec.chainId).first();
  if (dup) throw new EnrollmentError("already_registered", 409, { id: dup.id });
  const su = await stepUpFor(env, auth, "registry.endpoint.update", id, { register: true, provider_id: spec.providerId, chain_id: spec.chainId }, stepUpGrant, now);
  const why = requireReason("node.transition", reason);
  const r = spec.rate || {};
  const ep = {
    id, provider_id: spec.providerId, chain_id: spec.chainId, locator_ref: spec.locatorRef ?? null,
    rate_requests: r.requests ?? null, rate_interval_s: r.interval_s ?? null, rate_burst: r.burst ?? null, rate_concurrency: r.concurrency ?? null,
    region: spec.region ?? null, cost_class: spec.costClass ?? null, unit_cost_micros: spec.unitCostMicros ?? null,
    priority: spec.priority ?? 100, enrollment_state: "registered", traffic_bps: 0, version: 1,
  };
  const snapshot = JSON.stringify(ep);
  const tid = newId();
  const row = buildAuditRow(env, {
    actor: auth.user, action: "node.transition", targetId: id, before: null,
    after: { to_state: "registered", to_bps: 0, version: 1, kind: "register" }, reason: why, request, now, stepUp: su ? su.audit : null,
  });
  await commitAudited(env, row, [
    ...(su ? [su.consume(db, row.request_id, now)] : []),
    db.prepare(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, rate_requests, rate_interval_s, rate_burst, rate_concurrency,
                  region, cost_class, unit_cost_micros, priority, enrollment_state, traffic_bps, version, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', 0, 1, ?, ?)`)
      .bind(id, ep.provider_id, ep.chain_id, ep.locator_ref, ep.rate_requests, ep.rate_interval_s, ep.rate_burst, ep.rate_concurrency,
        ep.region, ep.cost_class, ep.unit_cost_micros, ep.priority, now, now),
    ...caps.map((c) => db.prepare(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state, earliest_block, max_log_range) VALUES (?, ?, 'declared', ?, ?)`)
      .bind(id, c.capability, c.earliest_block ?? null, c.max_log_range ?? null)),
    db.prepare(`INSERT INTO provider_registry_versions (entity_type, entity_id, version, snapshot_json, actor_id, reason, valid_from) VALUES ('endpoint', ?, 1, ?, ?, ?, ?)`)
      .bind(id, snapshot, String(auth.user.id), why, now),
    db.prepare(`INSERT INTO endpoint_transitions (id, endpoint_id, from_state, to_state, from_bps, to_bps, endpoint_version, actor_id, kind, reason, created_at)
                VALUES (?, ?, NULL, 'registered', 0, 0, 1, ?, 'register', ?, ?)`).bind(tid, id, String(auth.user.id), why, now),
  ]);
  return { endpoint: await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first(), transitionId: tid, state: "registered" };
}

export async function startVerification(env, auth, endpointId, { reason, request, now = Date.now(), stepUpGrant } = {}) {
  const ctx = await load(env.HEALTH_DB, endpointId);
  authorizeOp(auth, "start_verification", endpointId);
  requireFrom(ctx, "start_verification");
  const su = await stepUpFor(env, auth, "registry.endpoint.update", endpointId, { kind: "start_verification" }, stepUpGrant, now);
  // Clear any previous verdict: a fresh verification starts from nothing.
  ctx.patch = { last_verification: null };
  return commitTransition(env, { auth, ctx, kind: "start_verification", toState: "verifying", toBps: 0, reason, stepUp: su, request, now });
}

/**
 * Probe each declared capability through the adapter; returns per-capability
 * results. A declared first block is a claim about every block after it, and
 * one old read cannot show that (#1874): it needs `coverage`, this endpoint's
 * own result from coverage.js, without a hole from that block to the end of a
 * range that was recent when it was checked.
 */
export async function probe(adapter, { chain, capabilities, coverage = null, now = Date.now() }) {
  const results = { identity: null, capabilities: {} };
  const call = async (op, req) => {
    if (!adapter || typeof adapter[op] !== "function") return { ok: false, error: { code: "unsupported" } };
    try { return await adapter[op](req); } catch (e) { return { ok: false, error: { code: "malformed", detail: String(e && e.message) } }; }
  };
  const id = await call("identifyNetwork", {});
  const net = id.ok ? id.value : null;
  const identityProblems = [];
  // An adapter with its own identity gate (#212 HTTPS, #213 connector) refuses a wrong
  // network instead of reporting the observed identity; keep that verdict specific.
  if (!id.ok) identityProblems.push(id.error && id.error.code === "wrong_network" ? (id.error.detail === "wrong_genesis" ? "wrong_genesis" : "wrong_network") : "identity_unavailable");
  else {
    if (net.networkId !== chain.expected_network_id) identityProblems.push("wrong_network");
    if (!chain.expected_genesis_hash) identityProblems.push("chain_genesis_unrecorded");
    else if (String(net.genesisHash).toLowerCase() !== String(chain.expected_genesis_hash).toLowerCase()) identityProblems.push("wrong_genesis");
  }
  results.identity = { ok: identityProblems.length === 0, problems: identityProblems, networkId: net && net.networkId, genesisHash: net && net.genesisHash };
  const latest = await call("getHead", { tag: "latest" });
  const finalized = await call("getHead", { tag: "finalized" });
  const fin = finalized.ok ? finalized.value.number : null;
  const since = (method, block) => (fin == null ? { ok: false, reason: "no_finalized_block" } : !coverage || coverage.endpoint_id !== adapter.id ? { ok: false, reason: "not_checked" } : reachesBack(coverage, method, Number(block), now));
  results.head = latest.ok ? latest.value : null;
  for (const c of capabilities) {
    let r;
    switch (c.capability) {
      case "latest_block": r = latest.ok ? { ok: true, block: latest.value } : { ok: false, code: latest.error.code }; break;
      case "finalized_block":
        r = finalized.ok && (!latest.ok || finalized.value.number <= latest.value.number)
          ? { ok: true, block: finalized.value } : { ok: false, code: finalized.ok ? "finalized_ahead_of_latest" : finalized.error.code };
        break;
      case "state_at_block": {
        const b = await call("getBalanceAt", { address: PROBE_ADDRESS, block: fin ?? 0 });
        r = b.ok && /^(0|[1-9][0-9]*)$/.test(String(b.value)) ? { ok: true, block: b.block || null } : { ok: false, code: b.ok ? "malformed" : b.error.code };
        break;
      }
      case "archive": {
        if (c.earliest_block == null) { r = { ok: false, code: "earliest_block_undeclared" }; break; }
        const b = await call("getBalanceAt", { address: PROBE_ADDRESS, block: Number(c.earliest_block) });
        const c1 = since("state", c.earliest_block);
        r = !b.ok ? { ok: false, code: b.error.code } : c1.ok ? { ok: true, block: b.block || null } : { ok: false, code: "coverage:" + c1.reason };
        break;
      }
      case "logs": {
        const to = fin ?? 0, from = Math.max(0, to - Math.min(10, Number(c.max_log_range || 10) - 1));
        const l = await call("getLogs", { fromBlock: from, toBlock: to, address: PROBE_ADDRESS });
        r = l.ok && Array.isArray(l.value) ? { ok: true } : { ok: false, code: l.ok ? "malformed" : l.error.code };
        if (r.ok && c.earliest_block != null) { const c1 = since("logs", c.earliest_block); if (!c1.ok) r = { ok: false, code: "coverage:" + c1.reason }; }
        break;
      }
      default:
        // Indexer capabilities have no read-only probe in this slice: never
        // marked verified by default.
        r = { ok: false, code: "no_probe" };
    }
    results.capabilities[c.capability] = r;
  }
  return results;
}

/**
 * Run verification probes and record the verdict: pass → shadow (traffic 0),
 * fail → verification_failed. Identity is checked against the chain's
 * expected network id and genesis hash. At least one declared capability must
 * verify for a pass, and every capability's state is recorded.
 */
export async function recordVerification(env, auth, endpointId, adapter, { reason = "verification", request, now = Date.now(), stepUpGrant, coverage = null } = {}) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "verification_passed", endpointId);
  requireFrom(ctx, "verification_passed");
  const su = await stepUpFor(env, auth, "registry.endpoint.update", endpointId, { kind: "record_verification" }, stepUpGrant, now);
  const res = await probe(adapter, { ...ctx, coverage, now });
  const verified = Object.entries(res.capabilities).filter(([, r]) => r.ok).map(([k]) => k);
  const passed = res.identity.ok && verified.length > 0;
  const vid = newId();
  ctx.patch = {
    observed_network_id: res.identity.networkId ?? null, observed_genesis_hash: res.identity.genesisHash ?? null,
    last_verified_at: now, last_verification: passed ? "pass" : "fail",
  };
  const extra = [
    db.prepare(`INSERT INTO endpoint_verifications (id, endpoint_id, passed, observed_network_id, observed_genesis, head_number, head_hash, results_json, actor_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(vid, endpointId, passed ? 1 : 0, res.identity.networkId ?? null, res.identity.genesisHash ?? null,
        res.head ? res.head.number : null, res.head ? res.head.hash : null, JSON.stringify(res), String(auth.user.id), now),
    ...Object.entries(res.capabilities).map(([cap, r]) => db.prepare(
      "UPDATE provider_endpoint_capabilities SET state = ?, verified_at = ? WHERE endpoint_id = ? AND capability = ?"
    ).bind(r.ok && res.identity.ok ? "verified" : "failed_verification", now, endpointId, cap)),
  ];
  if (!passed) {
    extra.push(db.prepare("INSERT INTO endpoint_events (id, endpoint_id, kind, signal, detail_json, created_at) VALUES (?, ?, 'verification_failed', ?, ?, ?)")
      .bind(newId(), endpointId, res.identity.ok ? "no_capability_verified" : res.identity.problems.join(","), JSON.stringify({ verification: vid }), now));
  }
  const out = await commitTransition(env, {
    auth, ctx, kind: passed ? "verification_passed" : "verification_failed", toState: passed ? "shadow" : "verifying", toBps: 0,
    reason: `${reason}: ${passed ? "passed" : "failed"} (${verified.length}/${ctx.capabilities.length} capabilities${res.identity.ok ? "" : "; " + res.identity.problems.join(",")})`,
    evidenceRef: "verification:" + vid, extra, stepUp: su, request, now,
  });
  return { ...out, verificationId: vid, passed, results: res };
}

/**
 * Shadow comparison: the candidate answers the same read-only requests as the
 * reference at finalized blocks; nothing it returns is served. Compares block
 * hashes and balances; records a report against the stored criteria.
 *   samples: [{ block, address }]
 */
export async function runShadow(env, auth, endpointId, { candidate, reference, referenceEndpointId, samples, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "verification_passed", endpointId);
  if (!["shadow", "canary", "serving"].includes(workflowState(ctx.ep))) throw new EnrollmentError("invalid_transition", 409, { from: workflowState(ctx.ep), kind: "shadow" });
  const crit = await loadCriteria(db, ctx.ep.chain_id);
  const refFin = await reference.getHead({ tag: "finalized" });
  const candHead = await candidate.getHead({ tag: "latest" }).catch(() => ({ ok: false }));
  const refHead = await reference.getHead({ tag: "latest" }).catch(() => ({ ok: false }));
  if (!refFin.ok) throw new EnrollmentError("reference_unavailable", 503);
  // An endpoint compared with itself always agrees.
  if (candidate === reference || referenceEndpointId === endpointId) throw new EnrollmentError("reference_is_candidate", 400);
  let n = 0, mismatches = 0, errors = 0;
  const detail = [], seen = new Set();
  for (const s of samples || []) {
    // One question asked many times is one sample.
    const key = `${s.block}:${String(s.address).toLowerCase()}`;
    if (seen.has(key)) { detail.push({ ...s, skipped: "duplicate_sample" }); continue; }
    seen.add(key);
    if (!(Number.isSafeInteger(s.block) && s.block <= refFin.value.number)) { detail.push({ ...s, skipped: "not_finalized" }); continue; }
    n++;
    const [rb, cb] = await Promise.all([reference.getBalanceAt({ address: s.address, block: s.block }), candidate.getBalanceAt({ address: s.address, block: s.block }).catch((e) => ({ ok: false, error: { code: "malformed" } }))]);
    if (!rb.ok) { n--; detail.push({ ...s, skipped: "reference_error" }); continue; }
    if (!cb.ok) { errors++; detail.push({ ...s, error: cb.error.code }); continue; }
    if (!rb.block || !rb.block.hash) { n--; detail.push({ ...s, skipped: "reference_error" }); continue; }
    // The block hash is half of the comparison: an answer without one is not agreement.
    if (!cb.block || !cb.block.hash) { errors++; detail.push({ ...s, error: "unpinned_answer" }); continue; }
    const hashDiff = rb.block.hash !== cb.block.hash;
    if (rb.value !== cb.value || hashDiff) { mismatches++; detail.push({ ...s, mismatch: { reference: rb.value, candidate: cb.value, referenceHash: rb.block && rb.block.hash, candidateHash: cb.block && cb.block.hash } }); }
  }
  const lag = candHead.ok && refHead.ok ? Math.max(0, refHead.value.number - candHead.value.number) : null;
  const errRatio = n ? errors / n : 1;
  const reasons = [];
  if (n < crit.min_shadow_samples) reasons.push("too_few_samples");
  if (mismatches > crit.max_shadow_mismatches) reasons.push("finalized_mismatch");
  if (errRatio > crit.max_shadow_error_ratio) reasons.push("error_ratio");
  if (lag == null || lag > crit.max_lag_blocks) reasons.push("lag");
  const passed = reasons.length === 0;
  const id = newId();
  const criteria = { min_shadow_samples: crit.min_shadow_samples, max_shadow_mismatches: crit.max_shadow_mismatches,
    max_shadow_error_ratio: crit.max_shadow_error_ratio, max_lag_blocks: crit.max_lag_blocks, provisional: !!crit.provisional };
  await db.prepare(`INSERT INTO endpoint_shadow_reports (id, endpoint_id, reference_endpoint_id, samples, mismatches, errors, max_lag_blocks, passed, criteria_json, detail_json, actor_id, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, endpointId, referenceEndpointId || "reference", n, mismatches, errors, lag, passed ? 1 : 0, JSON.stringify(criteria),
      JSON.stringify({ reasons, samples: detail.slice(0, 200) }), String(auth.user.id), now).run();
  const report = { id, passed, samples: n, mismatches, errors, lag, reasons };
  // A finalized-block divergence while the endpoint is live is a guard signal.
  if (mismatches > 0 && ["canary", "serving"].includes(workflowState(ctx.ep))) {
    report.guard = await guard(env, endpointId, "finalized_divergence", { shadow: id }, { now });
  }
  return report;
}

async function latestPassingReport(db, endpointId, crit, now) {
  const r = await db.prepare("SELECT * FROM endpoint_shadow_reports WHERE endpoint_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(endpointId).first();
  if (!r) return { ok: false, code: "no_shadow_report" };
  if (!r.passed) return { ok: false, code: "shadow_report_failed", report: r.id };
  // Evidence from before a quarantine says nothing about the endpoint that came back.
  const v = await db.prepare("SELECT created_at FROM endpoint_transitions WHERE endpoint_id = ? AND kind = 'start_verification' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(endpointId).first();
  if (v && r.created_at < v.created_at) return { ok: false, code: "shadow_report_predates_verification", report: r.id };
  if (now - r.created_at > crit.max_report_age_ms) return { ok: false, code: "shadow_report_stale", report: r.id };
  return { ok: true, report: r };
}

function trafficCheck(ctx, toState, toBps) {
  const caps = ctx.capabilities.filter((c) => c.state === "verified" || c.state === "declared").map((c) => c.capability);
  const check = routability({ chain: ctx.chain, provider: ctx.provider, endpoint: { ...ctx.ep, enrollment_state: toState, traffic_bps: toBps }, capabilities: ctx.capabilities }, caps, {}, {});
  if (!check.ok) throw new EnrollmentError("not_routable", 409, check.reasons);
}

/** Approver grants the first ladder rung after a passing, fresh shadow report. */
export async function approveCanary(env, auth, endpointId, { reason, request, now = Date.now(), stepUpGrant } = {}) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "approve_canary", endpointId);
  requireFrom(ctx, "approve_canary");
  if ((await registrantOf(db, endpointId)) === String(auth.user.id)) throw new EnrollmentError("approver_is_registrant", 403);
  if ((await verifierOf(db, endpointId)) === String(auth.user.id)) throw new EnrollmentError("approver_started_verification", 403);
  const crit = await loadCriteria(db, ctx.ep.chain_id);
  const rep = await latestPassingReport(db, endpointId, crit, now);
  if (!rep.ok) throw new EnrollmentError(rep.code, 409, { report: rep.report });
  const bps = crit.ladder[0];
  trafficCheck(ctx, "canary", bps);
  const su = await stepUpFor(env, auth, "traffic.allocate", endpointId, { kind: "approve_canary", to_bps: bps, report: rep.report.id }, stepUpGrant, now);
  return commitTransition(env, { auth, ctx, kind: "approve_canary", toState: "canary", toBps: bps, reason, evidenceRef: "shadow:" + rep.report.id, stepUp: su, request, now });
}

/** Approver moves one rung up the ladder. */
export async function increase(env, auth, endpointId, { reason, request, now = Date.now(), stepUpGrant } = {}) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "increase", endpointId);
  requireFrom(ctx, "increase");
  if ((await registrantOf(db, endpointId)) === String(auth.user.id)) throw new EnrollmentError("approver_is_registrant", 403);
  const crit = await loadCriteria(db, ctx.ep.chain_id);
  const i = crit.ladder.indexOf(ctx.ep.traffic_bps);
  const next = i < 0 ? crit.ladder.find((x) => x > ctx.ep.traffic_bps) : crit.ladder[i + 1];
  if (next == null) throw new EnrollmentError("at_top_of_ladder", 409);
  // Every approval that adds traffic rests on a passing, fresh report (rule 2).
  const rep = await latestPassingReport(db, endpointId, crit, now);
  if (!rep.ok) throw new EnrollmentError(rep.code, 409, { report: rep.report });
  trafficCheck(ctx, "serving", next);
  const su = await stepUpFor(env, auth, "traffic.allocate", endpointId, { kind: "increase", from_bps: ctx.ep.traffic_bps, to_bps: next }, stepUpGrant, now);
  return commitTransition(env, { auth, ctx, kind: "increase", toState: "serving", toBps: next, reason, evidenceRef: "shadow:" + rep.report.id, stepUp: su, request, now });
}

/** Back to the previous rung, or to zero (→ shadow). Step-up when enforced (#214 owner decision). */
export async function rollBack(env, auth, endpointId, { toZero = false, reason, request, now = Date.now(), stepUpGrant } = {}) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "roll_back", endpointId);
  requireFrom(ctx, "roll_back");
  const crit = await loadCriteria(db, ctx.ep.chain_id);
  const lower = [...crit.ladder].reverse().find((x) => x < ctx.ep.traffic_bps);
  const bps = toZero || lower == null ? 0 : lower;
  const state = bps === 0 ? "shadow" : bps === crit.ladder[0] ? "canary" : "serving";
  const su = await stepUpFor(env, auth, "endpoint.quarantine", endpointId, { kind: "roll_back", from_bps: ctx.ep.traffic_bps, to_bps: bps }, stepUpGrant, now);
  return commitTransition(env, { auth, ctx, kind: "roll_back", toState: state, toBps: bps, reason, stepUp: su, request, now });
}

/**
 * Manual quarantine: no traffic, evidence kept; may return to verifying.
 * Step-up when enforced (#214 owner decision); the automatic guard below needs none.
 */
export async function quarantine(env, auth, endpointId, { reason, request, now = Date.now(), evidenceRef = null, stepUpGrant } = {}) {
  const ctx = await load(env.HEALTH_DB, endpointId);
  authorizeOp(auth, "quarantine", endpointId);
  requireFrom(ctx, "quarantine");
  const su = await stepUpFor(env, auth, "endpoint.quarantine", endpointId, { kind: "quarantine" }, stepUpGrant, now);
  return commitTransition(env, { auth, ctx, kind: "quarantine", toState: "quarantined", toBps: 0, reason, evidenceRef, stepUp: su, request, now });
}

/**
 * Automatic guard: finalized-block divergence, wrong network or sustained
 * unhealthy status quarantines a live or shadow endpoint without human action
 * and leaves an operator event. Idempotent for an already-quarantined endpoint.
 */
export async function guard(env, endpointId, signal, evidence = {}, { now = Date.now() } = {}) {
  if (!GUARD_SIGNALS.includes(signal)) throw new EnrollmentError("unknown_signal", 400);
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  const st = workflowState(ctx.ep);
  if (!TRANSITIONS.guard_quarantine.from.includes(st)) return { state: st, unchanged: true };
  const extra = [db.prepare("INSERT INTO endpoint_events (id, endpoint_id, kind, signal, detail_json, created_at) VALUES (?, ?, 'guard_quarantine', ?, ?, ?)")
    .bind(newId(), endpointId, signal, JSON.stringify({ evidence, from_state: st, from_bps: ctx.ep.traffic_bps }), now)];
  const ref = evidence.shadow ? "shadow:" + evidence.shadow : evidence.health ? "health:" + evidence.health : null;
  return commitTransition(env, {
    actor: SYSTEM_GUARD, ctx, kind: "guard_quarantine", toState: "quarantined", toBps: 0,
    reason: "automatic guard: " + signal, evidenceRef: ref, extra, now,
  });
}

/**
 * Permanently unroutable; the locator reference is cleared; history kept.
 * Every live credential reference of the endpoint (#210) is revoked in the same
 * batch, each by compare-and-set on its version, so a concurrent credential change
 * aborts the whole retire. The audit row lists the revoked references; the #210
 * restore guard re-applies them after a restore (credentials.js).
 */
export async function retire(env, auth, endpointId, { reason, request, now = Date.now(), stepUpGrant } = {}) {
  const db = env.HEALTH_DB;
  const ctx = await load(db, endpointId);
  authorizeOp(auth, "retire", endpointId);
  requireFrom(ctx, "retire");
  const live = (await db.prepare(
    "SELECT ref, version FROM chain_credentials WHERE endpoint_id = ? AND state IN ('pending_verification','active','retiring') ORDER BY ref"
  ).bind(endpointId).all()).results || [];
  if (live.length) {
    const d = authorize(auth.principal, "credentials.rotate", { endpoint_id: endpointId }, { mode: auth.mode });
    if (!d.allow) throw new EnrollmentError("forbidden", 403, d.reason);
  }
  const su = await stepUpFor(env, auth, RETIRE_PERMISSION, endpointId, { kind: "retire" }, stepUpGrant, now);
  ctx.patch = ctx.ep.locator_ref != null ? { locator_ref: null } : {};
  const revoked = live.map((c) => c.ref);
  const extra = [
    db.prepare("INSERT INTO endpoint_events (id, endpoint_id, kind, signal, detail_json, created_at) VALUES (?, ?, 'retired', NULL, ?, ?)")
      .bind(newId(), endpointId, JSON.stringify({ locator_ref_cleared: ctx.ep.locator_ref != null, credentials_revoked: revoked }), now),
    ...live.flatMap((c) => [
      db.prepare("UPDATE chain_credentials SET state = 'revoked', revoked_at = ?, version = version + 1 WHERE ref = ? AND version = ?").bind(now, c.ref, c.version),
      db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1"),
    ]),
  ];
  const res = await commitTransition(env, { auth, ctx, kind: "retire", toState: "retired", toBps: 0, reason, extra, stepUp: su, request, now,
    auditAfter: revoked.length ? { revoked_refs: revoked } : {} });
  // Owner decision 2a (#210): each revoked reference's secret is deleted out of band,
  // unless another live reference still names it (credentials.secretDeletePlan).
  return revoked.length ? { ...res, secret_delete: await secretDeletePlan(db, revoked) } : res;
}

/** For the console (#244): state, allocation, last verified block and hash. */
export async function endpointSummary(db, endpointId) {
  const { ep, provider, capabilities } = await load(db, endpointId);
  const v = await db.prepare("SELECT head_number, head_hash, passed, created_at FROM endpoint_verifications WHERE endpoint_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(endpointId).first();
  const s = await db.prepare("SELECT id, passed, samples, mismatches, errors, max_lag_blocks, created_at FROM endpoint_shadow_reports WHERE endpoint_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(endpointId).first();
  return {
    id: ep.id, chain_id: ep.chain_id, provider_id: ep.provider_id, owner_class: provider ? provider.owner_class : null, hosting: ep.hosting ?? null,
    state: workflowState(ep), traffic_bps: ep.traffic_bps, version: ep.version,
    last_verified_block: v ? { number: v.head_number, hash: v.head_hash, passed: !!v.passed, at: v.created_at } : null,
    last_shadow: s || null, capabilities: capabilities.map((c) => ({ capability: c.capability, state: c.state })),
  };
}

/**
 * Operator/approver operations by API name; each authorizes itself. The table
 * has no prototype and is read with an own-property check, so an inherited
 * name (`constructor`, `toString`, `__proto__`) is an unknown operation and
 * never resolves to a function (S12 criteria 42/48).
 */
export const NODE_OPERATIONS = Object.freeze(Object.assign(Object.create(null), {
  "start-verification": startVerification, "approve-canary": approveCanary, increase,
  "roll-back": rollBack, quarantine, retire,
}));
/** API name → the transition kind whose permission it needs (TRANSITIONS). */
const OPERATION_KINDS = Object.freeze(Object.assign(Object.create(null), {
  "start-verification": "start_verification", "approve-canary": "approve_canary", increase: "increase",
  "roll-back": "roll_back", quarantine: "quarantine", retire: "retire",
}));
export function isNodeOperation(op) {
  return typeof op === "string" && Object.hasOwn(NODE_OPERATIONS, op);
}
/** The permission a handler checks before dispatching `op`; null for an unknown name. */
export function nodeOperationPermission(op) {
  return isNodeOperation(op) ? TRANSITIONS[OPERATION_KINDS[op]].permission : null;
}
export function applyNodeOperation(env, auth, endpointId, op, opts) {
  if (!isNodeOperation(op)) throw new EnrollmentError("unknown_operation", 404);
  return NODE_OPERATIONS[op](env, auth, endpointId, opts);
}
