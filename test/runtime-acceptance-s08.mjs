// Session 08 queue acceptance on the runtime chain stack (#381 → #384 → #388 → #446).
//   S08-035 restart from the last validated checkpoint after an interruption:
//           the store survives a serialize/restore, a round that dies mid-batch
//           leaves no partial block, and the resumed follower converges on the
//           same canonical rows as an uninterrupted one, applying each once.
//   S08-039 lag and reorg thresholds are per chain: the same lag reads
//           differently under two chains' registry thresholds, and each chain's
//           policy carries its own reorg depth.
//   S08-044 a wrong-genesis source stays ineligible after a local restart.
//   S08-047 a rollback cannot re-enable an endpoint quarantined independently.
//   S08-050 a deterministic incident record Session 13 can replay offline
//           (test/fixtures/incidents/s08-failover-stale-standby.json).
//   S08-040 a chain with no eligible reference source: exactly what provenance
//           is lost is observable (no corroboration, no failover, and a finalized
//           mismatch halts instead of being attributed to a source).
// Simulator only (Session 13's test/sim); offline.
import * as iface from "../worker/lib/chain/interface.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createCheckpointer, createMemoryStore, logDataset, canonicalRows, lineage } from "../worker/lib/chain/checkpoint.js";
import { createHealthRecorder, adminHealthView, probeEndpoint } from "../worker/lib/chain/health.js";
import { compareAtCheckpoint, traceInput } from "../worker/lib/chain/input-trace.js";
import { D1 } from "./d1.mjs";
import fs from "node:fs";
import { loadRegistry, updateEndpoint } from "../worker/lib/provider-registry.js";
import { propose, approve, apply, proposeRollback, rollbackCandidates, loadActive, resolveEffective, getRevision } from "../worker/lib/chain/routing-policy.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);
const APPROVED = { method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture: network documentation reference", status: "approved", approved_by: "u_fixture", approved_at: 1 };
function world(seed, { blocks = 60, finalized = 50 } = {}) {
  const chain = createChain({ profile: "evm", seed });
  chain.fund(A, 1000n).mint(A, 10_000n).mint(B, 10_000n).advance(1);
  for (let i = 0; i < blocks; i++) chain.transfer(i % 2 ? B : A, i % 2 ? C : B, BigInt(1 + (i % 7))).advance(1);
  chain.finalize(finalized);
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const ep = (id, opts = {}) => { const e = createEndpoint(chain, { id, ...opts }); return { id, e, adapter: createSimulator205Adapter(iface, e, { expected }) }; };
  return { chain, expected, ep, dataset: logDataset({ address: chain.token.address }), policy: validatePolicy({ chain_id: seed, ...APPROVED }) };
}
async function runUntil(cp, pred, max = 300) { let s; for (let i = 0; i < max; i++) { s = await cp.round(); if (pred(s)) return s; } return s; }

// Storage stand-in: what a durable store would hold, through JSON and back.
function persist(store) {
  return JSON.stringify({
    checkpoint: store.checkpoint, blocks: [...store.blocks], observations: [...store.observations], orphaned: store.orphaned,
    applied: [...store.applied], applyCount: store.applyCount, events: store.events,
  });
}
function restore(text) {
  const o = JSON.parse(text);
  const s = createMemoryStore();
  s.checkpoint = o.checkpoint; s.blocks = new Map(o.blocks); s.observations = new Map(o.observations); s.orphaned = o.orphaned;
  s.applied = new Set(o.applied); s.applyCount = o.applyCount; s.events = o.events;
  return s;
}
// An adapter that dies (throws, like a killed isolate) on the Nth dataset read.
function dying(adapter, n) {
  let calls = 0;
  return { ...adapter, getLogs: async (...a) => { if (++calls === n) throw new Error("interrupted"); return adapter.getLogs(...a); } };
}

// ===== S08-035 ============================================================================
{
  const w = world("s08-restart");
  const P = w.ep("P"), R = w.ep("R");
  const reference = createCheckpointer({ chainId: "s08-restart", policy: w.policy, sources: [{ id: "P", adapter: P.adapter }, { id: "R", adapter: R.adapter }], expected: w.expected, dataset: w.dataset, batch: 8 });
  const ref = await runUntil(reference, (s) => s.status === "waiting_for_finality");
  const target = reference.store.checkpoint.number;

  const store1 = createMemoryStore();
  const first = createCheckpointer({ chainId: "s08-restart", policy: w.policy, sources: [{ id: "P", adapter: dying(P.adapter, 13) }, { id: "R", adapter: R.adapter }], expected: w.expected, dataset: w.dataset, store: store1, batch: 8 });
  let died = null;
  for (let i = 0; i < 50 && !died; i++) { try { await first.round(); } catch (e) { died = String(e.message); } }
  const atDeath = store1.checkpoint.number;
  const partial = [...store1.observations.values()].filter((o) => o.number > atDeath);
  check("S08-035: the follower dies mid-batch, after validated progress and before the target", died === "interrupted" && atDeath > 0 && atDeath < target, { died, atDeath, target });
  check("S08-035: no observation exists above the last validated checkpoint (no partial block)", partial.length === 0 && ![...store1.blocks.keys()].some((n) => n > atDeath), partial.length);
  const saved = persist(store1);
  const store2 = restore(saved);
  check("S08-035: the restored store resumes at the last validated checkpoint", store2.checkpoint.number === atDeath && store2.checkpoint.hash === store1.checkpoint.hash);
  const second = createCheckpointer({ chainId: "s08-restart", policy: w.policy, sources: [{ id: "P", adapter: P.adapter }, { id: "R", adapter: R.adapter }], expected: w.expected, dataset: w.dataset, store: store2, batch: 8 });
  await runUntil(second, (s) => s.status === "waiting_for_finality");
  const a = canonicalRows(reference.store, { to: target }), b = canonicalRows(store2, { to: target });
  check("S08-035: the resumed follower reaches the same checkpoint and the same canonical rows as an uninterrupted run",
    store2.checkpoint.number === target && store2.checkpoint.hash === reference.store.checkpoint.hash && a.length === b.length && a.every((x, i) => x === b[i]), { rows: [a.length, b.length] });
  check("S08-035: every observation was applied exactly once across the interruption", store2.applyCount === reference.store.applyCount && store2.applied.size === reference.store.applied.size, { resumed: store2.applyCount, reference: reference.store.applyCount });
  const lin = lineage(store2);
  check("S08-035: lineage across the restart has no gap and no overlap", Array.isArray(lin) ? lin.every((s, i) => i === 0 || s.from === lin[i - 1].to + 1) : !!lin, lin);

  // Torn write: the durable store kept block N's observations but not the checkpoint move to N.
  const torn = restore(persist(reference.store));
  const n = torn.checkpoint.number;
  const prev = torn.blocks.get(n - 1);
  torn.checkpoint = { number: prev.number, hash: prev.hash };
  torn.blocks.delete(n);
  const countBefore = torn.applyCount;
  const third = createCheckpointer({ chainId: "s08-restart", policy: w.policy, sources: [{ id: "P", adapter: P.adapter }, { id: "R", adapter: R.adapter }], expected: w.expected, dataset: w.dataset, store: torn, batch: 8 });
  await runUntil(third, (s) => s.status === "waiting_for_finality");
  check("S08-035: a torn write (observations stored, checkpoint not moved) re-reads block N on resume but applies nothing twice",
    torn.checkpoint.number === n && torn.applyCount === countBefore && canonicalRows(torn, { to: target }).length === a.length, { n, before: countBefore, after: torn.applyCount });

  // Restart after the chain reorganized above the checkpoint while the follower was down.
  const w2 = world("s08-restart-reorg", { blocks: 60, finalized: 40 });
  const Q = w2.ep("Q"), S = w2.ep("S");
  const mk = (store, rc = "interactive") => createCheckpointer({ chainId: "s08-restart-reorg", policy: w2.policy, readClass: rc, sources: [{ id: "Q", adapter: Q.adapter }, { id: "S", adapter: S.adapter }], expected: w2.expected, dataset: w2.dataset, store, batch: 8 });
  const s3 = createMemoryStore();
  const c3 = mk(s3);
  await runUntil(c3, (s) => s3.checkpoint && s3.checkpoint.number >= w2.chain.head.number);
  const before = s3.checkpoint.number;
  const down = persist(s3);
  w2.chain.reorg(3);
  w2.chain.advance(2);
  const s4 = restore(down);
  const c4 = mk(s4);
  await runUntil(c4, (s) => s4.checkpoint.number >= w2.chain.head.number);
  const canonicalHash = (n) => w2.chain.blockByNumber(n).hash;
  check("S08-035: after a reorg while down, the restarted follower rewinds and ends on the canonical chain",
    s4.checkpoint.hash === canonicalHash(s4.checkpoint.number) && [...s4.blocks.values()].every((b) => b.hash === canonicalHash(b.number)) && s4.events.some((e) => e.type === "reorg"), { before, after: s4.checkpoint, events: s4.events.filter((e) => e.type === "reorg") });
  check("S08-035: replaced observations are kept as orphaned for audit, not silently dropped", s4.orphaned.length > 0, s4.orphaned.length);
}

// ===== S08-039 ============================================================================
{
  const t0 = 1_700_000_000_000;
  let now = t0;
  const rec = createHealthRecorder({ clock: () => now });
  const fast = world("s08-fast"), slow = world("s08-slow");
  const F = fast.ep("F", { lag: 12 }), Sl = slow.ep("SL", { lag: 12 }), F0 = fast.ep("F0"), S0 = slow.ep("S0");
  for (const [e, c, w] of [[F0, "s08-fast", fast], [F, "s08-fast", fast], [S0, "s08-slow", slow], [Sl, "s08-slow", slow]]) await probeEndpoint(rec, e.adapter, { chainId: c, expected: w.expected, at: now });
  const rows = [
    { id: "F", chain_id: "s08-fast", max_head_lag_blocks: 60, degraded_head_lag_blocks: 30 },   // short block time: 12 blocks is seconds
    { id: "SL", chain_id: "s08-slow", max_head_lag_blocks: 6, degraded_head_lag_blocks: 2 },    // long block time: 12 blocks is hours
  ];
  const view = adminHealthView(rec, rows, (r) => r, now);
  const st = Object.fromEntries(view.map((v) => [v.id || v.endpoint_id, v.state || v.health]));
  check("S08-039: the same 12-block lag is healthy under one chain's thresholds and unhealthy under another's", st.F === "healthy" && st.SL === "unhealthy", { view: view.map((v) => [v.id || v.endpoint_id, v.state || v.health, v.metrics && v.metrics.head_lag_blocks]) });
  const pA = validatePolicy({ chain_id: "fx-fast", ...APPROVED, max_reorg_depth: 64 }), pB = validatePolicy({ chain_id: "fx-utxo", method: "confirmation_depth", depth: 6, max_reorg_depth: 6, source_ref: "fixture doc", status: "approved", approved_by: "u", approved_at: 1 });
  check("S08-039: each chain's policy carries its own method, depth and reorg bound (no global constant)", pA.max_reorg_depth === 64 && pB.depth === 6 && pB.method === "confirmation_depth" && pA.method === "finalized_tag");
}

// ===== S08-040 ============================================================================
{
  const w = world("s08-single", { blocks: 40, finalized: 30 });
  const only = w.ep("ONLY");
  const solo = createCheckpointer({ chainId: "s08-single", policy: w.policy, sources: [{ id: "ONLY", adapter: only.adapter }], expected: w.expected, dataset: w.dataset });
  await runUntil(solo, (s) => s.status === "waiting_for_finality");
  const routed = await only.adapter.getBalanceAt({ address: A, block: solo.store.checkpoint.number });
  const rec = traceInput({ inputId: "in-1", chainId: "s08-single", checkpoint: solo.store.checkpoint,
    routed: { ...routed, routing: { servedAs: "primary", attempts: [{ endpointId: "ONLY", ok: true }],
      trace: { revisionId: "rev-1", contentHash: "h", endpointId: "ONLY", endpointVersion: 1, op: "getBalanceAt", request: { address: A, block: solo.store.checkpoint.number }, block: routed.block } } } });
  const cmp = await compareAtCheckpoint(rec, { ONLY: only.adapter }, []);
  check("S08-040 (lost 1): with no reference source, a published input has no corroboration: agree, disagree and unknown are all empty", cmp.agree.length === 0 && cmp.disagree.length === 0 && cmp.results.length === 0, cmp);
  only.e.configure({ connected: false });
  const r = await solo.round();
  check("S08-040 (lost 2): when the only source fails there is no failover; the follower halts no_eligible_endpoint and publishes nothing new", r.status === "halted" && r.halt_reason === "no_eligible_endpoint" && solo.store.checkpoint.number === 30, solo.status());
  // A finalized mismatch on a fresh single-source follower: the source's block at the checkpoint changes.
  const w2 = world("s08-single-b", { blocks: 40, finalized: 30 });
  const only2 = w2.ep("ONLY2");
  const solo2 = createCheckpointer({ chainId: "s08-single-b", policy: w2.policy, sources: [{ id: "ONLY2", adapter: only2.adapter }], expected: w2.expected, dataset: w2.dataset });
  await runUntil(solo2, (s) => s.status === "waiting_for_finality");
  only2.e.configure({ divergeFrom: solo2.store.checkpoint.number });
  w2.chain.finalize(35);
  await solo2.round(); await solo2.round();
  const st2 = solo2.status();
  check("S08-040 (lost 3): a finalized mismatch cannot be attributed to the source: the follower halts reorg_below_final and alerts, rather than refusing the source and switching",
    st2.status === "halted" && st2.halt_reason === "reorg_below_final" && solo2.store.events.some((e) => e.type === "alert") && !solo2.store.events.some((e) => e.type === "source_refused"), { st2, ev: solo2.store.events.slice(-4) });

  // The same scenario with a reference source keeps all three.
  const w3 = world("s08-pair", { blocks: 40, finalized: 30 });
  const X = w3.ep("X"), Y = w3.ep("Y");
  const pair = createCheckpointer({ chainId: "s08-pair", policy: w3.policy, sources: [{ id: "X", adapter: X.adapter }, { id: "Y", adapter: Y.adapter }], expected: w3.expected, dataset: w3.dataset });
  await runUntil(pair, (s) => s.status === "waiting_for_finality");
  X.e.configure({ divergeFrom: pair.store.checkpoint.number });
  w3.chain.finalize(35);
  await pair.round(); await pair.round();
  check("S08-040 (contrast): with a reference source the same mismatch is attributed: the source is refused and the follower switches, without halting",
    pair.status().status !== "halted" && pair.store.events.some((e) => e.type === "source_refused" && e.source === "X" && e.reason === "finalized_mismatch") && pair.serving === "Y", { status: pair.status(), ev: pair.store.events.slice(-4) });
}

// ===== S08-044 ============================================================================
{
  const w = world("s08-genesis");
  const good = w.ep("GOOD");
  // No adapter-side identity guard: only the checkpointer's own check stands between it and serving.
  const WRONG = { networkId: w.expected.networkId, genesisHash: "0x" + "ee".repeat(32) };
  const badEp = createEndpoint(w.chain, { id: "BAD", wrongNetwork: WRONG });
  const bad = { id: "BAD", e: badEp, adapter: createSimulator205Adapter(iface, badEp, { expected: WRONG }) };
  const mk = () => createCheckpointer({ chainId: "s08-genesis", policy: w.policy, sources: [{ id: "GOOD", adapter: good.adapter }, { id: "BAD", adapter: bad.adapter }], expected: w.expected, dataset: w.dataset });
  const c1 = mk();
  await runUntil(c1, (s) => s.status === "waiting_for_finality");
  good.e.configure({ connected: false });
  await c1.round();
  const s1 = c1.status();
  check("S08-044: failover never lands on the wrong-genesis source; it is refused (wrong_network) and the follower halts", s1.status === "halted" && s1.refused && s1.refused.BAD === "wrong_network", s1);
  // Local recovery: the process restarts (a fresh follower, refusal map empty) while the good source is still down.
  const mark = c1.store.events.length;
  const c2 = createCheckpointer({ chainId: "s08-genesis", policy: w.policy, sources: [{ id: "BAD", adapter: bad.adapter }, { id: "GOOD", adapter: good.adapter }], expected: w.expected, dataset: w.dataset, store: c1.store });
  await c2.round(); await c2.round();
  const s2 = c2.status();
  const evs2 = c2.store.events.slice(mark);
  check("S08-044: after a local restart the wrong-genesis source is still refused by identity, not trusted from memory: nothing advances and nothing is attributed to it",
    s2.status === "halted" && c2.store.checkpoint.number === c1.store.checkpoint.number && ![...c2.store.blocks.values()].some((b) => b.endpoint_id === "BAD")
    && evs2.some((e) => (e.cause === "wrong_network" || e.reason === "wrong_network")), { s2, evs2 });
}

// ===== S08-047 ============================================================================
{
  const w = world("s08-rollback");
  const db = new D1("./migrations");
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-rb','evm',?,?,'FXR',0,0)`, w.expected.networkId, w.expected.genesisHash);
  for (const [prov, kind, cls] of [["own", "connector", "designated_owner"], ["ext", "https_rpc", "third_party"], ["ext2", "managed", "third_party"]]) await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)`, prov, prov, kind, cls);
  for (const [id, prov, fd] of [["RA", "own", "home-1"], ["RB", "ext", "cloud-1"], ["RC", "ext2", "cloud-2"]]) {
    await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
      VALUES (?, ?, 'fx-rb', 10, 'serving', 10000, ?, ?, 'pass', ?, 0, 0)`, id, prov, w.expected.networkId, w.expected.genesisHash, fd);
    await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, id);
  }
  let registry = await loadRegistry(db);
  const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
  const S = { env: "staging", chainId: "fx-rb", capability: "state_at_block", workload: "scoring" };
  let T = 3_000_000;
  const ship = async (allocations, key, expectedActiveId) => {
    const p = await propose(db, registry, { scope: S, content: { allocations }, actor: { id: "op:fixture-a" }, reason: key, idempotencyKey: "s08-idem-" + key, now: ++T });
    await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: { id: "op:fixture-b" }, evidence: "fixture", now: ++T });
    await apply(db, registry, { revisionId: p.revision.id, expectedActiveId, actor: { id: "op:fixture-b" }, reason: key, now: ++T });
    return p.revision.id;
  };
  const r1 = await ship([{ endpoint_id: "RA", endpoint_version: ver("RA"), traffic_bps: 10000, standby_rank: null, failure_domain: "home-1" },
    { endpoint_id: "RB", endpoint_version: ver("RB"), traffic_bps: 0, standby_rank: 1, failure_domain: "cloud-1" }], "r1", null);
  const r2 = await ship([{ endpoint_id: "RB", endpoint_version: ver("RB"), traffic_bps: 10000, standby_rank: null, failure_domain: "cloud-1" },
    { endpoint_id: "RC", endpoint_version: ver("RC"), traffic_bps: 0, standby_rank: 1, failure_domain: "cloud-2" }], "r2", r1);
  // A rollback to r1 is proposed and approved while RA is still healthy...
  const rb = await proposeRollback(db, registry, { scope: S, toRevisionId: r1, actor: { id: "op:fixture-a" }, reason: "back to owner node", idempotencyKey: "s08-idem-rb-1", now: ++T });
  await approve(db, { revisionId: rb.revision.id, contentHash: rb.revision.content_hash, actor: { id: "op:fixture-b" }, evidence: "fixture", now: ++T });
  // ...then RA is quarantined independently (a guard or an operator, not the routing workflow).
  await updateEndpoint(db, { id: "RA", baseVersion: ver("RA"), patch: { enrollment_state: "quarantined", traffic_bps: 0 }, actor: { id: "system:guard" }, reason: "finalized_divergence", now: ++T });
  registry = await loadRegistry(db);
  let applyErr = null;
  try { await apply(db, registry, { revisionId: rb.revision.id, expectedActiveId: r2, actor: { id: "op:fixture-b" }, reason: "apply rollback", now: ++T }); } catch (e) { applyErr = e.code; }
  check("S08-047: an approved rollback is refused at apply once its endpoint was quarantined independently", applyErr === "not_valid_at_apply", applyErr);
  check("S08-047: the active revision is unchanged (still r2)", (await loadActive(db, S)).revision.id === r2);
  const cands = await rollbackCandidates(db, registry, S);
  let proposeErr = null;
  try { await proposeRollback(db, registry, { scope: S, toRevisionId: r1, actor: { id: "op:fixture-a" }, reason: "again", idempotencyKey: "s08-idem-rb-2", now: ++T }); } catch (e) { proposeErr = e.code; }
  check("S08-047: r1 is listed as an ineligible rollback target and a new rollback proposal is refused", cands.find((c) => c.revisionId === r1)?.eligible === false && proposeErr === "rollback_target_ineligible", { cands, proposeErr });
  const eff = resolveEffective({ revision: await getRevision(db, r1), registry, revocation: { asOf: T }, now: T });
  check("S08-047: even evaluated directly, r1's effective set excludes the quarantined endpoint (never routed)", !eff.primaries.some((a) => a.endpoint_id === "RA") && !eff.standbys.some((a) => a.endpoint_id === "RA") && eff.excluded.some((x) => x.endpoint_id === "RA"), eff);
}

// ===== S08-050 ============================================================================
const FIXTURE = new URL("./fixtures/incidents/s08-failover-stale-standby.json", import.meta.url);
async function incident() {
  const w = world("s08-incident", { blocks: 30, finalized: 24 });
  const OWN = w.ep("OWN"), STB = w.ep("STB");
  const cp = createCheckpointer({ chainId: "s08-incident", policy: w.policy, sources: [{ id: "OWN", adapter: OWN.adapter }, { id: "STB", adapter: STB.adapter }], expected: w.expected, dataset: w.dataset, batch: 8 });
  await runUntil(cp, (s) => s.status === "waiting_for_finality");
  const stall = w.chain.head.number - 4;
  STB.e.stallAt(stall);
  OWN.e.configure({ connected: false });
  for (let i = 0; i < 3; i++) { w.chain.advance(3); w.chain.finalize(w.chain.finalizedNumber + 3); await cp.round(); }
  const finalizedDuring = w.chain.finalizedNumber;
  const during = cp.status();
  OWN.e.configure({ connected: true });
  STB.e.configure({ stalledAt: null });
  for (let i = 0; i < 6; i++) await cp.round();
  const after = cp.status();
  const strip = ({ round, type, reason, cause, from, to, source, at, incident }) => ({ round, type, reason, cause, from, to, source, at, incident });
  return {
    schema: "s08-incident/1", seed: "s08-incident",
    scenario: "owner endpoint disconnects; the only standby is stalled 4 blocks behind head; finality keeps advancing past the stall; the owner returns",
    standby_stalled_at: stall,
    finalized_during_outage: finalizedDuring,
    expected: { networkId: w.expected.networkId, genesisHash: w.expected.genesisHash },
    during: { status: during.status, halt_reason: during.halt_reason, checkpoint: during.checkpoint, serving: during.serving },
    after: { status: after.status, halt_reason: after.halt_reason, checkpoint: after.checkpoint, serving: after.serving },
    events: cp.store.events.map(strip).map((e) => JSON.parse(JSON.stringify(e))),
    lineage: lineage(cp.store),
    rows: canonicalRows(cp.store).length,
  };
}
{
  const a = JSON.stringify(await incident(), null, 2), b = JSON.stringify(await incident(), null, 2);
  check("S08-050: the incident record is byte-identical across two runs (deterministic: no wall clock, no random ids)", a === b);
  if (process.argv.includes("--write-fixture")) { fs.mkdirSync(new URL("./fixtures/incidents/", import.meta.url), { recursive: true }); fs.writeFileSync(FIXTURE, a + "\n"); }
  const committed = fs.existsSync(FIXTURE) ? fs.readFileSync(FIXTURE, "utf8").trimEnd() : null;
  check("S08-050: the committed fixture matches what the current code produces", committed === a, committed ? "differs" : "missing");
  const rec = JSON.parse(a);
  check("S08-050: during the outage the follower fails over to the standby but publishes nothing past the standby's stall, although finality moved on",
    rec.during.serving === "STB" && rec.during.checkpoint.number <= rec.standby_stalled_at && rec.finalized_during_outage > rec.standby_stalled_at && rec.events.some((e) => e.type === "failover" && e.to === "STB"), rec.during);
  check("S08-050: after the owner returns, the follower fails back to the owner and catches up to finality", rec.after.status !== "halted" && rec.after.serving === "OWN" && rec.after.checkpoint.number === rec.finalized_during_outage, rec.after);
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nruntime-acceptance-s08: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
