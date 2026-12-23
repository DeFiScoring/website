// Atomic routing revisions (#258).
//
// Synthetic fixture chain `fixture-evm` with endpoints A–D in two failure
// domains, plus an unrelated chain `fixture-evm-2`. No real provider, key or
// node. Checks: preview/diff/validation; idempotent proposals; approval bound
// to the content hash and to a second person; compare-and-swap apply in one
// batch (concurrent edits → one applied change; an interrupted apply leaves
// nothing half-done); rollback limited to eligible revisions; effective policy
// where registry quarantine beats a warm cache and stale revocation state
// fails closed; and reconstruction of a served input from its trace.
import { D1 } from "./d1.mjs";
import { loadRegistry, updateEndpoint } from "../worker/lib/provider-registry.js";
import { defineAdapter, ChainError } from "../worker/lib/chain/interface.js";
import {
  normalizeContent, contentHash, validateContent, diffContent, preview, propose, approve, reject, apply,
  loadActive, rollbackCandidates, proposeRollback, resolveEffective, attemptOrder, createPolicyRouter,
  createPolicyCache, RoutingError, getRevision,
} from "../worker/lib/chain/routing-policy.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e instanceof RoutingError ? e.code : "throw:" + e.message; } }

// Production D1 runs a batch as one transaction; the shim on this branch runs
// statements one by one, so the test uses a transactional subclass.
class TxD1 extends D1 {
  async batch(stmts) {
    this.db.exec("BEGIN");
    try {
      const out = [];
      for (const s of stmts) {
        const r = this.db.prepare(s.sql).run(...s.binds);
        out.push({ success: true, meta: { changes: Number(r.changes) } });
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

const G = "0x" + "11".repeat(32), G2 = "0x" + "22".repeat(32);
const db = new TxD1("./migrations");
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();

await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at)
           VALUES ('fixture-evm','evm','eip155:999999001',?,'FIX',0,0)`, G);
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at)
           VALUES ('fixture-evm-2','evm','eip155:999999002',?,'FIX',0,0)`, G2);
for (const p of ["fx-a", "fx-b", "fx-c", "fx-d"]) {
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, p, p);
}
const endpoint = (id, prov, chain = "fixture-evm", net = "eip155:999999001", g = G) => run(
  `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
   VALUES (?, ?, ?, 10, 'serving', 10000, ?, ?, 'pass', ?, 0, 0)`, id, prov, chain, net, g, prov.endsWith("a") || prov.endsWith("b") ? "dom-1" : "dom-2");
await endpoint("A", "fx-a"); await endpoint("B", "fx-b"); await endpoint("C", "fx-c"); await endpoint("D", "fx-d");
await endpoint("X2", "fx-a", "fixture-evm-2", "eip155:999999002", G2); await endpoint("Y2", "fx-c", "fixture-evm-2", "eip155:999999002", G2);
for (const e of ["A", "B", "C", "D", "X2", "Y2"]) {
  await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, e);
}
await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('D', 'logs', 'declared')`);

let registry = await loadRegistry(db);
const refresh = async () => { registry = await loadRegistry(db); };
const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
const alloc = (id, bps, rank = null, dom = null) => ({ endpoint_id: id, endpoint_version: ver(id), traffic_bps: bps, standby_rank: rank, failure_domain: dom || (["A", "B", "X2"].includes(id) ? "dom-1" : "dom-2") });

const S = { env: "staging", chainId: "fixture-evm", capability: "state_at_block", workload: "scoring" };
const S2 = { env: "staging", chainId: "fixture-evm-2", capability: "state_at_block", workload: "scoring" };
const alice = { id: "op:alice" }, bob = { id: "op:bob" }, carol = { id: "op:carol" };
let T = 1_000_000;
const tick = () => (T += 1000);
let keyN = 0;
const key = () => "idem-" + String(++keyN).padStart(6, "0");

// ---- content: canonical form, hash, validation, diff ------------------------------
const c1 = { allocations: [alloc("B", 3000), alloc("A", 7000), alloc("C", 0, 1)] };
const c1b = { allocations: [alloc("A", 7000), alloc("C", 0, 1), alloc("B", 3000)], budgets: {} };
check("hash is order-independent (canonical content)", (await contentHash(c1)) === (await contentHash(c1b)));
check("normalized allocations sorted by endpoint id", normalizeContent(c1).allocations.map((a) => a.endpoint_id).join() === "A,B,C");
check("valid content accepted", validateContent(registry, S, c1).ok, validateContent(registry, S, c1).errors);

const codes = (c) => validateContent(registry, S, c).errors.map((e) => e.code);
check("shares must sum to 10000", codes({ allocations: [alloc("A", 5000), alloc("B", 4000)] }).includes("shares_do_not_sum"));
check("single allocation has no fallback", codes({ allocations: [alloc("A", 10000)] }).includes("no_fallback"));
check("no primary refused", codes({ allocations: [alloc("A", 0, 1), alloc("B", 0, 2)] }).includes("no_primary"));
check("unknown endpoint refused", codes({ allocations: [alloc("A", 10000), { endpoint_id: "ZZ", endpoint_version: 1, traffic_bps: 0, standby_rank: 1 }] }).includes("unknown_endpoint"));
check("endpoint of another chain refused", codes({ allocations: [alloc("A", 10000), alloc("X2", 0, 1)] }).includes("endpoint_wrong_chain"));
check("stale endpoint version refused", codes({ allocations: [{ ...alloc("A", 10000), endpoint_version: 99 }, alloc("B", 0, 1)] }).includes("endpoint_version_stale"));
check("duplicate standby rank refused", codes({ allocations: [alloc("A", 10000), alloc("B", 0, 1), alloc("C", 0, 1)] }).includes("standby_rank_duplicate"));
check("standby with traffic refused", codes({ allocations: [alloc("A", 9000), alloc("B", 1000, 1)] }).includes("standby_with_traffic"));
check("endpoint not verified for capability refused",
  validateContent(registry, { ...S, capability: "logs" }, { allocations: [alloc("D", 10000), alloc("A", 0, 1)] }).errors.some((e) => e.code === "endpoint_not_routable"));
check("single failure domain is a warning, not an error", (() => {
  const v = validateContent(registry, S, { allocations: [alloc("A", 5000), alloc("B", 5000)] });
  return v.ok && v.warnings.some((w) => w.code === "single_failure_domain");
})());

const d = diffContent(c1, { allocations: [alloc("A", 5000), alloc("B", 5000), alloc("D", 0, 1)] });
check("diff is typed: changed / removed / added",
  d.find((x) => x.endpoint_id === "A")?.change === "changed" && d.find((x) => x.endpoint_id === "C")?.change === "removed" &&
  d.find((x) => x.endpoint_id === "D")?.change === "added" && !d.find((x) => x.endpoint_id === "B")?.fields?.includes("endpoint_version"), d);

// ---- preview writes nothing -------------------------------------------------------
const pv = await preview(db, registry, { scope: S, content: c1 });
check("preview: valid, parent null, diff of 3 additions", pv.ok && pv.parentRevisionId === null && pv.diff.length === 3, pv);
check("preview writes nothing", (await db.prepare("SELECT COUNT(*) n FROM routing_revisions").first()).n === 0);

// ---- propose: idempotency ------------------------------------------------------------
const k1 = key();
const p1 = await propose(db, registry, { scope: S, content: c1, actor: alice, reason: "initial policy", idempotencyKey: k1, now: tick() });
const p1again = await propose(db, registry, { scope: S, content: c1b, actor: alice, reason: "initial policy", idempotencyKey: k1, now: tick() });
check("repeated request → one revision", p1again.replayed && p1again.revision.id === p1.revision.id &&
  (await db.prepare("SELECT COUNT(*) n FROM routing_revisions").first()).n === 1);
check("same key, different content → idempotency_conflict",
  (await code(() => propose(db, registry, { scope: S, content: { allocations: [alloc("A", 5000), alloc("B", 5000)] }, actor: alice, reason: "x", idempotencyKey: k1 }))) === "idempotency_conflict");
check("same key, different scope → idempotency_conflict",
  (await code(() => propose(db, registry, { scope: { ...S, workload: "other" }, content: c1, actor: alice, reason: "x", idempotencyKey: k1 }))) === "idempotency_conflict");
check("invalid content refused at propose, nothing written",
  (await code(() => propose(db, registry, { scope: S, content: { allocations: [alloc("A", 10000)] }, actor: alice, reason: "x", idempotencyKey: key() }))) === "invalid_content" &&
  (await db.prepare("SELECT COUNT(*) n FROM routing_revisions").first()).n === 1);
check("reason required", (await code(() => propose(db, registry, { scope: S, content: c1, actor: alice, reason: " ", idempotencyKey: key() }))) === "reason_required");
check("actor required", (await code(() => propose(db, registry, { scope: S, content: c1, reason: "x", idempotencyKey: key() }))) === "actor_required");
check("concurrent proposals with one key → one revision", await (async () => {
  const k = key();
  const content = { allocations: [alloc("A", 6000), alloc("B", 4000)] };
  const [x, y] = await Promise.all([
    propose(db, registry, { scope: { ...S, workload: "race" }, content, actor: alice, reason: "race", idempotencyKey: k, now: tick() }),
    propose(db, registry, { scope: { ...S, workload: "race" }, content, actor: alice, reason: "race", idempotencyKey: k, now: tick() }),
  ]);
  return x.revision.id === y.revision.id && (await db.prepare("SELECT COUNT(*) n FROM routing_revisions WHERE idempotency_key = ?").bind(k).first()).n === 1;
})());
check("content and identity immutable once written",
  /routing_revision_immutable/.test(await code(() => run("UPDATE routing_revisions SET content_json = '{}' WHERE id = ?", p1.revision.id)) || ""));

// ---- approve: bound to content hash and a second person ----------------------------
check("self-approval refused", (await code(() => approve(db, { revisionId: p1.revision.id, contentHash: p1.revision.content_hash, actor: alice }))) === "self_approval");
check("approval of a different hash refused", (await code(() => approve(db, { revisionId: p1.revision.id, contentHash: "0".repeat(64), actor: bob }))) === "approval_hash_mismatch");
check("apply before approval refused", (await code(() => apply(db, registry, { revisionId: p1.revision.id, actor: bob, reason: "go" }))) === "not_approved");
await approve(db, { revisionId: p1.revision.id, contentHash: p1.revision.content_hash, actor: bob, evidence: "change ticket FIXTURE-1", now: tick() });
check("approval recorded once", (await code(() => approve(db, { revisionId: p1.revision.id, contentHash: p1.revision.content_hash, actor: carol }))) === "not_proposed");
check("approval hash immutable",
  /routing_approval_immutable/.test(await code(() => run("UPDATE routing_revisions SET approval_hash = 'x' WHERE id = ?", p1.revision.id)) || ""));

// ---- apply: CAS ----------------------------------------------------------------------
check("apply with a wrong expected active → active_conflict",
  (await code(() => apply(db, registry, { revisionId: p1.revision.id, expectedActiveId: "rev_nope", actor: bob, reason: "go" }))) === "active_conflict");
const a1 = await apply(db, registry, { revisionId: p1.revision.id, expectedActiveId: null, actor: bob, reason: "go", now: tick() });
check("apply makes revision active, pointer v1", a1.revision.id === p1.revision.id && a1.revision.status === "active" && a1.pointer.version === 1);
check("applied event written in the same batch",
  (await db.prepare("SELECT COUNT(*) n FROM routing_events WHERE kind='applied' AND revision_id = ?").bind(p1.revision.id).first()).n === 1);

// Two operators edit concurrently from the same parent: only one can apply.
const mk = async (content, who, approver, label, scope = S) => {
  const p = await propose(db, registry, { scope, content, actor: who, reason: label, idempotencyKey: key(), now: tick() });
  await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: approver, now: tick() });
  return p.revision;
};
const rA = await mk({ allocations: [alloc("A", 5000), alloc("B", 5000), alloc("C", 0, 1)] }, alice, bob, "edit A");
const rB = await mk({ allocations: [alloc("A", 9000), alloc("C", 1000), alloc("B", 0, 1)] }, carol, bob, "edit B");
const both = await Promise.allSettled([
  apply(db, registry, { revisionId: rA.id, expectedActiveId: p1.revision.id, actor: bob, reason: "apply A", now: tick() }),
  apply(db, registry, { revisionId: rB.id, expectedActiveId: p1.revision.id, actor: bob, reason: "apply B", now: tick() }),
]);
const won = both.filter((x) => x.status === "fulfilled");
check("concurrent edits → exactly one applied change", won.length === 1 &&
  both.find((x) => x.status === "rejected")?.reason?.code === "active_conflict", both.map((x) => x.reason?.code));
const winner = won[0].value.revision.id, loser = winner === rA.id ? rB.id : rA.id;
check("loser stays approved, not active; pointer v2", (await loadActive(db, S)).pointer.version === 2 &&
  (await db.prepare("SELECT status FROM routing_revisions WHERE id = ?").bind(loser).first()).status === "approved");
check("loser retried against the new active → stale_parent (must be re-proposed)",
  (await code(() => apply(db, registry, { revisionId: loser, expectedActiveId: winner, actor: bob, reason: "retry" }))) === "stale_parent");
check("previous revision superseded", (await db.prepare("SELECT status FROM routing_revisions WHERE id = ?").bind(p1.revision.id).first()).status === "superseded");
check("exactly one active revision per scope",
  (await db.prepare("SELECT COUNT(*) n FROM routing_revisions WHERE env=? AND chain_id=? AND capability=? AND workload=? AND status='active'")
    .bind(S.env, S.chainId, S.capability, S.workload).first()).n === 1);
await reject(db, { revisionId: loser, actor: bob, reason: "superseded by concurrent edit", now: tick() });

// Old approval cannot apply a new diff: content is immutable and the approval is
// bound to its hash; a new content is a new revision needing its own approval.
const rNew = (await propose(db, registry, { scope: S, content: { allocations: [alloc("A", 2000), alloc("B", 8000), alloc("C", 0, 1)] }, actor: alice, reason: "new diff", idempotencyKey: key(), now: tick() })).revision;
check("new diff is unapproved even if a similar one was approved", (await code(() => apply(db, registry, { revisionId: rNew.id, expectedActiveId: winner, actor: bob, reason: "x" }))) === "not_approved");
check("old approval hash cannot approve the new diff",
  (await code(() => approve(db, { revisionId: rNew.id, contentHash: rA.content_hash, actor: bob }))) === "approval_hash_mismatch");

// Interrupted apply: a failure inside the batch leaves the pointer, statuses and
// events exactly as before.
await approve(db, { revisionId: rNew.id, contentHash: rNew.content_hash, actor: bob, now: tick() });
const snap = async () => JSON.stringify([
  await db.prepare("SELECT * FROM routing_active ORDER BY env, chain_id").all(),
  await db.prepare("SELECT id, status FROM routing_revisions ORDER BY id").all(),
  await db.prepare("SELECT COUNT(*) n FROM routing_events").first(),
]);
const before = await snap();
const realBatch = db.batch.bind(db);
db.batch = (stmts) => realBatch([...stmts.slice(0, -1), db.prepare("INSERT INTO routing_events (id) VALUES (NULL)"), stmts[stmts.length - 1]]);
const interrupted = await code(() => apply(db, registry, { revisionId: rNew.id, expectedActiveId: winner, actor: bob, reason: "will fail", now: tick() }));
db.batch = realBatch;
check("interrupted apply throws", interrupted && interrupted !== null, interrupted);
check("interrupted apply leaves state coherent (nothing half-applied)", (await snap()) === before);
const a3 = await apply(db, registry, { revisionId: rNew.id, expectedActiveId: winner, actor: bob, reason: "retry after failure", now: tick() });
check("retry after interruption applies cleanly", a3.revision.id === rNew.id && a3.pointer.version === 3);

// Re-validation at apply time: the registry changed after approval.
const rD = await mk({ allocations: [alloc("A", 5000), alloc("C", 5000), alloc("B", 0, 1)] }, alice, carol, "prep");
await updateEndpoint(db, { id: "C", baseVersion: ver("C"), patch: { priority: 11 }, actor: { id: "op:alice" }, reason: "re-prioritise", now: tick() });
await refresh();
const atApply = await (async () => { try { await apply(db, registry, { revisionId: rD.id, expectedActiveId: rNew.id, actor: bob, reason: "x" }); return null; } catch (e) { return e; } })();
check("registry changed after approval → not_valid_at_apply (endpoint_version_stale)",
  atApply?.code === "not_valid_at_apply" && atApply.detail.some((e) => e.code === "endpoint_version_stale"), atApply?.detail);

// Unrelated chain unaffected.
const p2 = await mk({ allocations: [alloc("X2", 10000), alloc("Y2", 0, 1)] }, alice, bob, "chain 2", S2);
await apply(db, registry, { revisionId: p2.id, expectedActiveId: null, actor: bob, reason: "chain 2", now: tick() });
check("unrelated chain has its own pointer; chain 1 pointer unchanged",
  (await loadActive(db, S2)).revision.id === p2.id && (await loadActive(db, S)).revision.id === rNew.id && (await loadActive(db, S)).pointer.version === 3);

// ---- rollback ---------------------------------------------------------------------
// Retire B: revisions that use B are no longer eligible to roll back to.
await updateEndpoint(db, { id: "B", baseVersion: ver("B"), patch: { enrollment_state: "retired", traffic_bps: 0 }, actor: { id: "op:alice" }, reason: "decommission", now: tick() });
await refresh();
const cands = await rollbackCandidates(db, registry, S);
check("rollback candidates: earlier active revisions only", cands.length === 2 && cands.every((c) => [p1.revision.id, winner].includes(c.revisionId)), cands);
check("revisions using a retired endpoint are ineligible", cands.every((c) => !c.eligible && c.errors.some((e) => e.endpoint_id === "B")), cands);
check("rollback to ineligible revision refused",
  (await code(() => proposeRollback(db, registry, { scope: S, toRevisionId: p1.revision.id, actor: alice, reason: "undo", idempotencyKey: key() }))) === "rollback_target_ineligible");
check("rollback to a revision never active refused",
  (await code(() => proposeRollback(db, registry, { scope: S, toRevisionId: rD.id, actor: alice, reason: "undo", idempotencyKey: key() }))) === "rollback_target_not_found");

// Make an eligible history: active A/C/D → apply A/D → roll back to A/C/D.
const rAC = await mk({ allocations: [alloc("A", 5000), alloc("C", 5000), alloc("D", 0, 1)] }, alice, bob, "drop B");
// rNew still contains B (retired) — it is active; an emergency replacement is allowed because validation is of the new content.
await apply(db, registry, { revisionId: rAC.id, expectedActiveId: rNew.id, actor: bob, reason: "drop B", now: tick() });
const rAD = await mk({ allocations: [alloc("A", 10000), alloc("D", 0, 1)] }, alice, bob, "drain C");
await apply(db, registry, { revisionId: rAD.id, expectedActiveId: rAC.id, actor: bob, reason: "drain C", now: tick() });
await updateEndpoint(db, { id: "A", baseVersion: ver("A"), patch: { priority: 9 }, actor: { id: "op:alice" }, reason: "tweak", now: tick() });
await refresh();
const rb = await proposeRollback(db, registry, { scope: S, toRevisionId: rAC.id, actor: alice, reason: "C is back", idempotencyKey: key(), now: tick() });
check("rollback proposal copies content, rebased on live endpoint versions",
  rb.revision.kind === "rollback" && rb.revision.content.allocations.find((a) => a.endpoint_id === "A").endpoint_version === ver("A") &&
  rb.revision.parent_revision_id === rAD.id, rb.revision);
check("rollback still needs a second person", (await code(() => approve(db, { revisionId: rb.revision.id, contentHash: rb.revision.content_hash, actor: alice }))) === "self_approval");
await approve(db, { revisionId: rb.revision.id, contentHash: rb.revision.content_hash, actor: bob, now: tick() });
await apply(db, registry, { revisionId: rb.revision.id, expectedActiveId: rAD.id, actor: bob, reason: "rollback", now: tick() });
check("rollback applied and recorded as rolled_back",
  (await loadActive(db, S)).revision.id === rb.revision.id &&
  (await db.prepare("SELECT COUNT(*) n FROM routing_events WHERE kind='rolled_back' AND revision_id=?").bind(rb.revision.id).first()).n === 1);
check("rollback did not rewrite history: target revision unchanged",
  (await db.prepare("SELECT status FROM routing_revisions WHERE id=?").bind(rAC.id).first()).status === "superseded");

// ---- effective policy, cache, revocation ------------------------------------------
const active = (await loadActive(db, S)).revision;   // A 5000 / C 5000 / D standby
const fresh = { asOf: T };
let eff = resolveEffective({ revision: active, registry, revocation: fresh, now: T });
check("effective = desired when registry agrees", eff.status === "as_desired" && eff.primaries.length === 2 && eff.standbys[0].endpoint_id === "D", eff);
{
  // #214/#258: identical request keys route identically after a rollback. The rollback
  // revision (A/C/D, rebased) and the revision it rolled back to (rAC) give every key the
  // same attempt order; the drained revision in between (rAD) differs only where C had keys.
  const order = (rev) => { const e = resolveEffective({ revision: rev, registry, revocation: fresh, now: T });
    return Array.from({ length: 1000 }, (_, i) => attemptOrder(e, "wallet-" + i).map((a) => a.endpoint_id).join(">")); };
  const before = order(await getRevision(db, rAC.id)), drained = order(await getRevision(db, rAD.id)), after = order(active);
  const first = (o) => o.split(">")[0];
  const moved = before.filter((o, i) => first(o) !== first(drained[i]));
  check("rollback: every one of 1000 request keys gets the same attempt order as before the drain",
    before.every((o, i) => o === after[i]), before.map((o, i) => [o, after[i]]).filter(([a, b]) => a !== b).slice(0, 3));
  check("rollback: the drain only moved keys whose first endpoint was C; keys first on A stayed on A",
    moved.length > 0 && moved.every((o) => o.startsWith("C>")) && drained.every((o) => o.startsWith("A")), { moved: moved.length });
}
check("no policy → no_policy", resolveEffective({ revision: null, registry, revocation: fresh, now: T }).status === "no_policy");
check("stale revocation snapshot → fail_closed",
  resolveEffective({ revision: active, registry, revocation: { asOf: T - 10 * 60 * 1000 }, now: T }).status === "fail_closed");
check("missing revocation snapshot → fail_closed", resolveEffective({ revision: active, registry, revocation: null, now: T }).status === "fail_closed");

const cache = createPolicyCache({ db, ttlMs: 60_000, clock: () => T });
check("cold cache loads", (await cache.get(S)).cache === "cold");
check("warm cache hits", (await cache.get(S)).cache === "warm");

// Emergency quarantine of C in the registry; the warm cache still holds the old policy.
await updateEndpoint(db, { id: "C", baseVersion: ver("C"), patch: { enrollment_state: "quarantined", traffic_bps: 0 }, actor: { id: "op:alice" }, reason: "emergency quarantine", now: tick() });
await refresh();
const warm = await cache.get(S);
eff = resolveEffective({ revision: warm.revision, registry, revocation: { asOf: T }, now: T });
check("warm cache + quarantine: quarantined endpoint excluded (registry beats cache)",
  warm.cache === "warm" && eff.status === "degraded" && eff.excluded.some((x) => x.endpoint_id === "C" && x.reasons.includes("state_quarantined")) &&
  !eff.primaries.some((a) => a.endpoint_id === "C"), eff);

// ---- policy-constrained router ------------------------------------------------------
const values = { A: "42", B: "42", C: "42", D: "42" };
const calls = [];
const stub = (id, behaviour = {}) => defineAdapter({ id, operations: {
  async getBalanceAt(r) {
    calls.push(id);
    if (behaviour.fail) throw new ChainError(behaviour.fail, "stub");
    return { value: values[id], block: { number: r.block, hash: "h" + r.block }, finality: "at_block" };
  },
  async getHead() { return { value: { number: 100, hash: "h100" }, block: { number: 100, hash: "h100" }, finality: "latest" }; },
} });
const req = { address: "0x" + "ab".repeat(20), block: 1234 };
let router = createPolicyRouter({ registry, adapters: { A: stub("A"), C: stub("C"), D: stub("D") }, revision: warm.revision, revocation: { asOf: T }, now: () => T });
let r = await router.read("getBalanceAt", req, { routingKey: "wallet-1" });
check("router serves from a primary of the effective policy (never the quarantined one)",
  r.ok && r.routing.servedEndpointId === "A" && r.routing.desiredRevisionId === active.id && r.routing.effectiveStatus === "degraded" && !calls.includes("C"), r.routing);
check("routing records served endpoint version", r.routing.servedEndpointVersion === ver("A"));

calls.length = 0;
router = createPolicyRouter({ registry, adapters: { A: stub("A", { fail: "timeout" }), D: stub("D") }, revision: warm.revision, revocation: { asOf: T }, now: () => T });
r = await router.read("getBalanceAt", req, { routingKey: "wallet-1" });
check("transient failure → standby serves, fallback reason recorded",
  r.ok && r.routing.servedEndpointId === "D" && r.routing.servedAs === "standby" && r.routing.fallbackReason === "timeout" && calls.join() === "A,D", r.routing);

calls.length = 0;
router = createPolicyRouter({ registry, adapters: { A: stub("A", { fail: "malformed" }), D: stub("D") }, revision: warm.revision, revocation: { asOf: T }, now: () => T });
r = await router.read("getBalanceAt", req);
check("non-retryable failure does not fall back", !r.ok && calls.join() === "A");

router = createPolicyRouter({ registry, adapters: { A: stub("A"), D: stub("D") }, revision: warm.revision, revocation: { asOf: T - 3_600_000 }, now: () => T });
r = await router.read("getBalanceAt", req);
check("router fails closed on stale revocation state", !r.ok && r.error.detail === "revocation_state_stale" && r.routing.effectiveStatus === "fail_closed");

r = await createPolicyRouter({ registry, adapters: { A: stub("A") }, revision: warm.revision, revocation: { asOf: T }, now: () => T }).read("getHead", { tag: "latest" });
check("operation outside the policy's capability refused (no silent widening)", !r.ok && r.error.detail === "policy_scope_mismatch");

// Wrong-chain denial: the chain-2 policy cannot route chain-1 endpoints and vice versa.
const eff2 = resolveEffective({ revision: (await loadActive(db, S2)).revision, registry, revocation: { asOf: T }, now: T });
check("chain-2 policy resolves to chain-2 endpoints only", eff2.primaries.every((a) => a.endpoint_id === "X2") && eff2.standbys.every((a) => a.endpoint_id === "Y2"));

// Weighted split is deterministic per key and roughly honours shares.
const effAC = { primaries: [{ endpoint_id: "A", traffic_bps: 7000 }, { endpoint_id: "C", traffic_bps: 3000 }], standbys: [] };
const firsts = Array.from({ length: 2000 }, (_, i) => attemptOrder(effAC, "k" + i)[0].endpoint_id);
const shareA = firsts.filter((x) => x === "A").length / firsts.length;
check("weighted pick deterministic per key", attemptOrder(effAC, "wallet-9")[0].endpoint_id === attemptOrder(effAC, "wallet-9")[0].endpoint_id);
check("weighted pick honours shares (±5%)", Math.abs(shareA - 0.7) < 0.05, shareA);

// #258: no eligible endpoint at all → typed refusal, no adapter is called, nothing served.
{
  const allOut = { ...registry, endpoints: registry.endpoints.map((e) => ({ ...e, enrollment_state: "quarantined", traffic_bps: 0 })) };
  calls.length = 0;
  const rr = await createPolicyRouter({ registry: allOut, adapters: { A: stub("A"), C: stub("C"), D: stub("D") }, revision: warm.revision, revocation: { asOf: T }, now: () => T })
    .read("getBalanceAt", req, { routingKey: "wallet-1" });
  check("router: every allocated endpoint excluded → unavailable/no_eligible_endpoint, no adapter called, no endpoint served",
    !rr.ok && rr.error.code === "unavailable" && rr.error.detail === "no_eligible_endpoint" && rr.routing.effectiveStatus === "no_eligible_endpoint"
    && rr.routing.servedEndpointId === null && calls.length === 0 && rr.routing.excluded.length >= 3, rr);
}

// ---- reconstruction / equal scores at the same checkpoint -----------------------------
router = createPolicyRouter({ registry, adapters: { A: stub("A"), D: stub("D") }, revision: warm.revision, revocation: { asOf: T }, now: () => T });
r = await router.read("getBalanceAt", req, { routingKey: "wallet-1" });
const tr = r.routing.trace;
const rev = (await db.prepare("SELECT * FROM routing_revisions WHERE id=?").bind(tr.revisionId).first());
const cfg = await db.prepare(`SELECT * FROM provider_registry_versions WHERE entity_type='endpoint' AND entity_id=? AND version=?`).bind(tr.endpointId, tr.endpointVersion).first();
check("trace names revision, content hash, endpoint at a registry version, and block",
  rev && rev.content_hash === tr.contentHash && cfg && tr.block?.number === 1234, tr);
const replay = await stub(tr.endpointId)[tr.op](tr.request, {});
check("replaying the traced read at its block reproduces the input", replay.ok && replay.value === r.value && replay.block.hash === tr.block.hash);
const viaStandby = await stub("D").getBalanceAt(req, {});
check("another eligible endpoint at the same checkpoint gives the same input (equal score)", viaStandby.value === r.value && viaStandby.block.hash === r.block.hash);

// ---- a revocation time in the future, and rejecting twice --------------------------------
check("a revocation snapshot dated in the future is not fresh → fail_closed",
  resolveEffective({ revision: active, registry, revocation: { asOf: T + 10 * 60 * 1000 }, now: T }).status === "fail_closed");
{
  const count = async () => (await db.prepare("SELECT COUNT(*) n FROM routing_events WHERE kind = 'rejected'").first()).n;
  const was = await count();
  const again = await reject(db, { revisionId: loser, actor: bob, reason: "again", now: tick() }).then(() => null, (e) => e.code);
  check("rejecting a rejected revision is refused and records no second event", again === "not_rejectable" && was > 0 && (await count()) === was, { again, was });
}

// ---- outbox completeness ------------------------------------------------------------
const ev = (await db.prepare("SELECT kind, COUNT(*) n FROM routing_events GROUP BY kind").all()).results;
const evm = Object.fromEntries(ev.map((x) => [x.kind, x.n]));
const revCount = (await db.prepare("SELECT COUNT(*) n FROM routing_revisions").first()).n;
check("one proposed event per revision", evm.proposed === revCount, { evm, revCount });
check("one applied/rolled_back event per pointer move",
  (evm.applied || 0) + (evm.rolled_back || 0) === (await db.prepare("SELECT SUM(version) n FROM routing_active").first()).n, evm);

const failed = results.filter((x) => !x.ok);
console.log(`\nrouting-revisions: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
