// Finality policy and hash-anchored checkpointing (#208), driven by the #206
// fixture chain (session 13, test/sim/) through the #205 interface adapter.
// Offline: no network, no wall clock in the simulator, no real node.
//
// Scenarios from the #208 issue: reorganization above the finalized pointer;
// reorganization deeper than the configured depth (halts and alerts);
// endpoint disconnect mid-range, then reconnect and failback; fallback lagging
// behind the checkpoint; fallback with a different hash at the checkpoint;
// rebuild from block N; flapping endpoint. Plus: equal results at the same
// checkpoint from different sources, and the policy gate for published data.
import { fileURLToPath } from "node:url";
import * as iface from "../worker/lib/chain/interface.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { validatePolicy, publishable, coverage, targetPointer, FinalityError } from "../worker/lib/chain/finality.js";
import { createCheckpointer, createMemoryStore, logDataset, headerDataset, lineage, canonicalRows, rebuildFrom } from "../worker/lib/chain/checkpoint.js";

import { HASHED, tinyAdapter, tinyPolicy } from "./lib/tiny-chain.mjs";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);
const APPROVED = { method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture: network documentation reference", status: "approved", approved_by: "u_fixture", approved_at: 1 };
const policy = (chain, extra = {}) => validatePolicy({ chain_id: chain, ...APPROVED, ...extra });

// A chain with token traffic in most blocks.
function world(seed, { blocks = 40, finalized = 30 } = {}) {
  const chain = createChain({ profile: "evm", seed });
  chain.fund(A, 1000n).mint(A, 10_000n).mint(B, 10_000n).advance(1);
  for (let i = 0; i < blocks; i++) chain.transfer(i % 2 ? B : A, i % 2 ? C : B, BigInt(1 + (i % 7))).advance(1);
  chain.finalize(finalized);
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const ep = (id, opts = {}) => { const e = createEndpoint(chain, { id, ...opts }); return { id, e, adapter: createSimulator205Adapter(iface, e, { expected }) }; };
  return { chain, expected, ep, dataset: logDataset({ address: chain.token.address }) };
}
async function runUntil(cp, pred, max = 200) {
  let s;
  for (let i = 0; i < max; i++) { s = await cp.round(); if (pred(s)) return s; }
  return s;
}
const events = (store, type) => store.events.filter((e) => e.type === type);

// ===== policy ==========================================================================
{
  const err = (p) => { try { validatePolicy(p); return null; } catch (e) { return e instanceof FinalityError ? e.detail : String(e); } };
  check("policy: method, depth, max_reorg_depth and source reference are required",
    /method/.test(err({ chain_id: "x", max_reorg_depth: 1, source_ref: "doc" })) && /depth/.test(err({ chain_id: "x", method: "confirmation_depth", max_reorg_depth: 1, source_ref: "doc" }))
    && /source_ref/.test(err({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1 })) && /max_reorg_depth/.test(err({ chain_id: "x", method: "finalized_tag", source_ref: "doc" })));
  check("policy: approved needs an approver and time", /approval/.test(err({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1, source_ref: "doc", status: "approved" })));
  check("policy: a version that is not a positive integer is refused", /version/.test(err({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1, source_ref: "doc", version: 0 }))
    && /version/.test(err({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1, source_ref: "doc", version: "2" })));
  check("policy: the version is kept (1 when not given)", validatePolicy({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1, source_ref: "doc", version: 3 }).version === 3
    && validatePolicy({ chain_id: "x", method: "finalized_tag", max_reorg_depth: 1, source_ref: "doc" }).version === 1);
  check("policy: a tag policy carries no depth", /depth_not_used_with_tag/.test(err({ chain_id: "x", method: "finalized_tag", depth: 3, max_reorg_depth: 1, source_ref: "doc" })));
  const cov = coverage([{ id: "fx-a" }, { id: "fx-b" }, { id: "fx-c" }, { id: "fx-old", status: "retired" }],
    [policy("fx-a"), validatePolicy({ chain_id: "fx-b", method: "finalized_tag", max_reorg_depth: 2, source_ref: "doc" })]);
  check("coverage: every active chain listed; without an approved policy → unavailable",
    cov.length === 3 && cov.find((c) => c.chain_id === "fx-a").published === "available"
    && cov.find((c) => c.chain_id === "fx-b").reason === "policy_draft" && cov.find((c) => c.chain_id === "fx-c").reason === "no_policy", cov);
  check("publishable: suspended policy → unavailable", publishable({ ...policy("x"), status: "suspended" }).status === "unavailable");

  // #208 on the real registry seed (0017), not only fixture chains: no chain has an
  // approved policy yet, so every seeded active chain is excluded as unavailable/no_policy.
  const { D1 } = await import("./d1.mjs");
  const { CHAINS } = await import("../worker/lib/chains.js");
  const reg = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  const seeded = reg.db.prepare("SELECT id, status, finality_policy_ref FROM chains ORDER BY id").all();
  const seedCov = coverage(seeded, []);
  check("coverage on the seeded registry: all 11 chains.js chains listed, each unavailable with no_policy until an approved policy exists",
    seeded.length === CHAINS.length && seedCov.length === seeded.filter((c) => (c.status || "active") === "active").length
    && seedCov.every((c) => c.published === "unavailable" && c.reason === "no_policy"), { seeded: seeded.length, seedCov });
  check("seeded registry carries no finality policy reference yet (approving one is an owner action)",
    seeded.every((c) => c.finality_policy_ref == null));

  // Real per-chain policy values are owner-only (#208): nothing shipped may carry one,
  // and the tests use fixture chains with fixture values only.
  const fsm = await import("node:fs"), pathm = await import("node:path");
  const walk = (d) => fsm.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(pathm.join(d, e.name)) : [pathm.join(d, e.name)]);
  const shipped = [...walk("worker").filter((f) => /\.(m?js|ts)$/.test(f)), ...walk("migrations").filter((f) => f.endsWith(".sql"))];
  const POLICY_VALUE = /\b(?:(?:max_reorg_depth|confirmation_depth|rollup_notion)["']?\s*[:=,]\s*["']?(?:\d+|l[12]_finalized|sequencer_soft)|depth["']?\s*:\s*\d+)\b/;
  const carriers = shipped.filter((f) => fsm.readFileSync(f, "utf8").split("\n").some((l) => !/^\s*(\/\/|\*|--)/.test(l) && POLICY_VALUE.test(l)));
  check("owner-only values: no worker module or migration ships a finality policy value (depth, max reorg depth, rollup notion)", carriers.length === 0, carriers);
  const self = fsm.readFileSync(new URL(import.meta.url), "utf8");
  const realIds = CHAINS.map((c) => c.id).filter((id) => new RegExp(`(policy\\(|chain_id:\\s*)"${id}"`).test(self));
  check("owner-only values: every policy in this suite is on a fixture chain, never a chains.js chain", realIds.length === 0, realIds);
}

// ===== published data only up to the finalized pointer ===================================
{
  const w = world("pub");
  const p = w.ep("primary");
  const draft = createCheckpointer({ chainId: "fx", policy: validatePolicy({ chain_id: "fx", method: "finalized_tag", max_reorg_depth: 4, source_ref: "doc" }), sources: [p], expected: w.expected, dataset: w.dataset });
  const ds = await draft.round();
  check("gate: a chain without an approved policy feeds nothing (halted, unavailable)", ds.status === "halted" && ds.halt_reason === "policy_not_approved" && draft.store.observations.size === 0, ds);

  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [p], expected: w.expected, dataset: w.dataset, batch: 8 });
  let s = await runUntil(cp, (x) => x.status === "waiting_for_finality");
  const fin = w.chain.finalizedNumber;
  const rows = [...cp.store.observations.values()];
  check("published: checkpoint stops at the finalized pointer, never above", s.checkpoint.number === fin && rows.length > 0 && rows.every((o) => o.number <= fin), { s, fin });
  const tp = await targetPointer(p.adapter, policy("fx"), "interactive");
  check("read class: interactive reads are labelled latest", tp.ok && tp.method === "latest" && /latest/.test(tp.label) && tp.number > fin);
  const before = canonicalRows(cp.store).join("\n");
  w.chain.reorg(3, [[{ type: "transfer", from: A, to: C, amount: 5n }]]);   // above finalized
  s = await cp.round();
  check("reorganization above the finalized pointer leaves published rows untouched", canonicalRows(cp.store).join("\n") === before && cp.store.orphaned.length === 0 && events(cp.store, "reorg").length === 0, s);
  w.chain.advance(4); w.chain.finalize(fin + 5);
  s = await runUntil(cp, (x) => x.status === "waiting_for_finality" && x.checkpoint.number === fin + 5);
  check("published: follows the pointer forward, still only finalized blocks", s.checkpoint.number === fin + 5 && [...cp.store.observations.values()].every((o) => o.number <= fin + 5), s);
  const lin = lineage(cp.store);
  check("lineage: one range from the one source, no gap or overlap, every row attributed", lin.ranges.length === 1 && lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0, lin);
  check("exactly once: re-applying the canonical range changes nothing", (await cp.reapply(1)) === 0);

  // Confirmation-depth policy: head − depth.
  const cd = createCheckpointer({ chainId: "fx", policy: policy("fx", { method: "confirmation_depth", depth: 6 }), sources: [p], expected: w.expected, dataset: w.dataset });
  s = await runUntil(cd, (x) => x.status === "waiting_for_finality");
  check("confirmation_depth: checkpoint at head − depth", s.checkpoint.number === w.chain.head.number - 6, { s, head: w.chain.head.number });
}

// ===== interactive: reorg replaced exactly once; too deep halts ===========================
{
  const w = world("inter", { finalized: 10 });
  const p = w.ep("primary");
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx", { max_reorg_depth: 4 }), readClass: "interactive", sources: [p], expected: w.expected, dataset: w.dataset });
  let s = await runUntil(cp, (x) => x.checkpoint && x.checkpoint.number === w.chain.head.number);
  const head = w.chain.head.number;
  const affected = [...cp.store.observations.values()].filter((o) => o.number > head - 2).length;
  const applied0 = cp.store.applyCount;
  w.chain.reorg(2, [[{ type: "transfer", from: A, to: C, amount: 3n }], [{ type: "transfer", from: A, to: B, amount: 4n }]]);
  w.chain.advance(1);
  s = await runUntil(cp, (x) => x.checkpoint.number === w.chain.head.number && x.checkpoint.hash === w.chain.head.hash);
  const rg = events(cp.store, "reorg");
  check("reorg: detected by parent-hash continuity, depth recorded", rg.length === 1 && rg[0].depth === 2, rg);
  check("reorg: the replaced block's observations are orphaned, not deleted", cp.store.orphaned.length === affected && affected > 0, { orphaned: cp.store.orphaned.length, affected });
  check("reorg: every canonical row now matches the canonical chain", [...cp.store.observations.values()].every((o) => w.chain.isCanonical(o.blockHash)));
  const applied1 = cp.store.applyCount;
  await cp.round(); await cp.round();
  check("reorg: a second run changes nothing", cp.store.applyCount === applied1 && (await cp.reapply(1)) === 0 && applied1 > applied0);

  const deep = createCheckpointer({ chainId: "fx", policy: policy("fx", { max_reorg_depth: 2 }), readClass: "interactive", sources: [w.ep("p2")], expected: w.expected, dataset: w.dataset });
  await runUntil(deep, (x) => x.checkpoint && x.checkpoint.number === w.chain.head.number);
  const rowsBefore = canonicalRows(deep.store).join("\n");
  w.chain.reorg(4, [[{ type: "transfer", from: A, to: C, amount: 9n }]], { length: 5 });
  for (let i = 0; i < 4; i++) s = await deep.round();
  const al = events(deep.store, "alert");
  check("deep reorg: halts (does not continue silently) with one operator alert", s.status === "halted" && s.halt_reason === "reorg_too_deep" && al.length === 1 && al[0].max === 2, { s, al });
  check("deep reorg: nothing rewritten while halted", canonicalRows(deep.store).join("\n") === rowsBefore && deep.store.orphaned.length === 0);
}

{
  const w = world("inter-floor", { finalized: 3 });
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx", { method: "confirmation_depth", depth: 1, max_reorg_depth: 10 }), readClass: "interactive", sources: [w.ep("p")], expected: w.expected, dataset: w.dataset });
  await runUntil(cp, (x) => x.checkpoint && x.checkpoint.number === w.chain.head.number);
  w.chain.reorg(3, [[{ type: "transfer", from: A, to: C, amount: 1n }]], { length: 4 });
  let s; for (let i = 0; i < 3; i++) s = await cp.round();
  check("interactive: a rewind across the policy's finalized block halts even within max_reorg_depth", s.status === "halted" && s.halt_reason === "reorg_too_deep" && cp.store.orphaned.length === 0, s);
}

// ===== published, depth policy violated by a deeper reorg → halt ==========================
{
  const w = world("pub-deep", { finalized: 5 });
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx", { method: "confirmation_depth", depth: 2 }), sources: [w.ep("only")], expected: w.expected, dataset: w.dataset });
  await runUntil(cp, (x) => x.status === "waiting_for_finality");
  w.chain.reorg(5, [[{ type: "transfer", from: A, to: C, amount: 2n }]], { length: 6 });   // deeper than depth 2
  let s; for (let i = 0; i < 3; i++) s = await cp.round();
  check("published: a reorganization deeper than the policy depth halts with one alert", s.status === "halted" && s.halt_reason === "reorg_below_final" && events(cp.store, "alert").length === 1, s);
}

// ===== disconnect mid-range → failover → reconnect → failback ============================
{
  const w = world("failover", { blocks: 60, finalized: 55 });
  const P = w.ep("primary"), S = w.ep("standby");
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P, S], expected: w.expected, dataset: w.dataset, batch: 10, healthyRounds: 3 });
  await cp.round(); await cp.round();
  const mid = cp.status().checkpoint.number;
  P.e.disconnect();
  let s = await cp.round();
  const fo = events(cp.store, "failover");
  check("disconnect mid-range: fails over to the standby and records the switch at the checkpoint", s.serving === "standby" && fo.length === 1 && fo[0].from === "primary" && fo[0].at.number === mid, { s, fo });
  s = await runUntil(cp, (x) => x.checkpoint.number === w.chain.finalizedNumber);
  P.e.reconnect();
  const r1 = await cp.round(), r2 = await cp.round();
  check("failback: not before the preferred source re-passes verification for 3 rounds", r1.serving === "standby" && r2.serving === "standby");
  s = await cp.round();
  check("failback: after 3 healthy rounds, back on the preferred source", s.serving === "primary" && events(cp.store, "failback").length === 1, s);
  w.chain.advance(10); w.chain.finalize(65);
  s = await runUntil(cp, (x) => x.checkpoint.number === 65);
  const lin = lineage(cp.store);
  check("lineage after failover and failback: every block names its endpoint; no gap, no overlap", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0
    && lin.ranges.map((r) => r.endpoint_id).join(",") === "primary,standby,primary" && lin.ranges[0].to === mid, lin.ranges);
  check("lineage: every observation carries the endpoint and attempt that supplied it", [...cp.store.observations.values()].every((o) => o.endpoint_id && o.attempt_id));
}

// ===== failback waits for the preferred source to catch up past the checkpoint ============
{
  const w = world("catchup", { blocks: 60, finalized: 55 });
  const P = w.ep("primary"), S = w.ep("standby");
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P, S], expected: w.expected, dataset: w.dataset, batch: 10, healthyRounds: 2 });
  await cp.round();
  P.e.disconnect();
  let s = await runUntil(cp, (x) => x.checkpoint.number === w.chain.finalizedNumber);
  check("catch-up: the standby carries the range to the finalized pointer", s.serving === "standby", s);
  P.e.setLag(40); P.e.reconnect();          // back, verified identity, but its head is below our checkpoint
  for (let i = 0; i < 6; i++) s = await cp.round();
  check("catch-up: a reconnected preferred source still behind the checkpoint is not failed back to, however many rounds pass",
    s.serving === "standby" && events(cp.store, "failback").length === 0, { s, failbacks: events(cp.store, "failback") });
  P.e.setLag(0);
  for (let i = 0; i < 4 && s.serving !== "primary"; i++) s = await cp.round();
  const lin = lineage(cp.store);
  check("catch-up: once caught up and healthy for the configured rounds, failback happens exactly once",
    s.serving === "primary" && events(cp.store, "failback").length === 1, s);
  check("catch-up: lineage has no gap or overlap across the lagging period", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0, lin);
}

// ===== fallback lagging behind the checkpoint; fallback with a different hash ============
{
  const w = world("fallbacks", { blocks: 40, finalized: 35 });
  const P = w.ep("primary"), LAG = w.ep("lagging", { lag: 30 });
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P, LAG], expected: w.expected, dataset: w.dataset });
  await runUntil(cp, (x) => x.status === "waiting_for_finality");
  P.e.disconnect();
  let s = await cp.round();
  check("lagging fallback (head below the checkpoint) is not used: halted no_eligible_endpoint + alert", s.status === "halted" && s.halt_reason === "no_eligible_endpoint" && events(cp.store, "alert").length === 1, s);
  s = await cp.round();
  check("alert is not repeated for the same incident", events(cp.store, "alert").length === 1);
  LAG.e.setLag(0);
  s = await cp.round();
  check("once the fallback catches up past the checkpoint, it serves", s.status !== "halted" && s.serving === "lagging", s);

  const w2 = world("divergent", { blocks: 40, finalized: 35 });
  const P2 = w2.ep("primary"), DIV = w2.ep("divergent", { divergeFrom: 20 }), OK = w2.ep("third");
  const cp2 = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P2, DIV, OK], expected: w2.expected, dataset: w2.dataset });
  await runUntil(cp2, (x) => x.status === "waiting_for_finality");
  P2.e.disconnect();
  s = await cp2.round();
  const ref = events(cp2.store, "source_refused");
  check("fallback with a different hash at the checkpoint is refused; the next verified source serves", s.serving === "third" && ref.length === 1 && ref[0].source === "divergent" && ref[0].reason === "checkpoint_hash_mismatch", { s, ref });
  check("the refused source is not retried", (await cp2.round()).refused.divergent === "checkpoint_hash_mismatch");

  const w3 = world("wrongnet", { blocks: 10, finalized: 8 });
  const P3 = w3.ep("primary"), WN = w3.ep("wrongnet", { wrongNetwork: true });
  const cp3 = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P3, WN], expected: w3.expected, dataset: w3.dataset });
  await runUntil(cp3, (x) => x.status === "waiting_for_finality");
  P3.e.disconnect();
  s = await cp3.round();
  check("a wrong-network fallback is refused, never used", s.status === "halted" && s.refused.wrongnet === "wrong_network", s);
}

// ===== unhealthy signal from #209 ==========================================================
{
  const w = world("health", { blocks: 20, finalized: 15 });
  const health = { primary: "healthy" };
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [w.ep("primary"), w.ep("standby")], expected: w.expected, dataset: w.dataset, health: () => health });
  await cp.round();
  health.primary = "unhealthy";
  const s = await cp.round();
  check("health: an unhealthy serving source (#209 signal) triggers failover", s.serving === "standby" && events(cp.store, "failover")[0].reason === "unhealthy", s);
}

// ===== flapping endpoint: bounded switches ================================================
{
  const w = world("flap", { blocks: 80, finalized: 5 });
  const P = w.ep("primary"), S = w.ep("standby");
  const cp = createCheckpointer({ chainId: "fx", policy: policy("fx"), sources: [P, S], expected: w.expected, dataset: w.dataset, batch: 1, healthyRounds: 2, maxSwitches: 4, windowRounds: 1000 });
  let fin = 5;
  for (let r = 0; r < 70; r++) {
    if (r % 3 === 0) P.e.disconnect(); else P.e.reconnect();   // up two rounds, down one
    if (fin < 75) w.chain.finalize(++fin);
    await cp.round();
  }
  const sw = events(cp.store, "failover").length + events(cp.store, "failback").length;
  check("flapping: at most maxSwitches (4) switches", sw <= 4 && sw >= 1, sw);
  const lin = lineage(cp.store);
  check("flapping: lineage still has no gap or overlap", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0, lin);
  check("flapping: suppressed failbacks are recorded", events(cp.store, "failback_suppressed").length >= 1);
}

// ===== rebuild from block N and equality at the same checkpoint ===========================
{
  const w = world("rebuild", { blocks: 50, finalized: 45 });
  const mk = (sources) => (store) => createCheckpointer({ chainId: "fx", policy: policy("fx"), sources, expected: w.expected, dataset: w.dataset, store });
  const P = w.ep("primary"), S = w.ep("standby");
  const cp = mk([P])(createMemoryStore());
  await runUntil(cp, (x) => x.status === "waiting_for_finality");
  const knownGood = { checkpoint: { ...cp.store.checkpoint }, rows: canonicalRows(cp.store).join("\n"), blocks: cp.store.blocks.size };
  const r = await rebuildFrom(cp.store, 20, mk([S]));
  check("checkpoint status names the chain-specific policy it follows: chain, version and cited source",
    JSON.stringify(cp.status().policy) === JSON.stringify({ chain_id: "fx", version: policy("fx").version, source_ref: policy("fx").source_ref, status: "approved" }), cp.status().policy);
  check("rebuild from block N (from another source) is byte-equal to the original run", r.equal && r.rows.current === r.rows.rebuilt && r.rows.current > 0, r.rows);
  const resolved = canonicalRows(r.store).join("\n") === canonicalRows(cp.store).join("\n");
  check("rebuild: canonical rows identical; lineage names the rebuild source from N", resolved && lineage(r.store, { from: 20 }).ranges.every((x) => x.endpoint_id === "standby"));

  const D = w.ep("divergent", { divergeFrom: 25 });
  const bad = await rebuildFrom(cp.store, 20, mk([D]));
  check("rebuild from a divergent source is not equal (must not be promoted)", !bad.equal, bad.rows);
  check("rebuild keeps the previous known-good checkpoint: after a good and a divergent rebuild the original store's checkpoint, blocks and rows are unchanged",
    cp.store.checkpoint.number === knownGood.checkpoint.number && cp.store.checkpoint.hash === knownGood.checkpoint.hash
    && cp.store.blocks.size === knownGood.blocks && canonicalRows(cp.store).join("\n") === knownGood.rows && r.store !== cp.store && bad.store !== cp.store,
    { before: knownGood.checkpoint, after: cp.store.checkpoint });

  // Same checkpoint, different sources → equal results.
  const one = mk([P])(createMemoryStore()), two = mk([S])(createMemoryStore());
  await runUntil(one, (x) => x.status === "waiting_for_finality");
  await runUntil(two, (x) => x.status === "waiting_for_finality");
  check("same checkpoint from two sources: equal checkpoint hash and byte-equal rows",
    one.status().checkpoint.hash === two.status().checkpoint.hash && canonicalRows(one.store).join("\n") === canonicalRows(two.store).join("\n")
    && lineage(one.store).ranges[0].endpoint_id === "primary" && lineage(two.store).ranges[0].endpoint_id === "standby");
}

// ===== non-EVM profile (headers dataset, depth finality) ====================================
{
  const chain = createChain({ profile: "utxo", seed: "utxo-cp", confirmations: 3 });
  chain.fund("addr1", 50n).advance(12);
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const ad = createSimulator205Adapter(iface, createEndpoint(chain, { id: "u1" }), { expected });
  const cp = createCheckpointer({ chainId: "fx-utxo", policy: validatePolicy({ chain_id: "fx-utxo", ...APPROVED, method: "confirmation_depth", depth: 3 }), sources: [{ id: "u1", adapter: ad }], expected, dataset: headerDataset });
  const s = await runUntil(cp, (x) => x.status === "waiting_for_finality");
  check("non-EVM profile: depth policy and header dataset work unchanged", s.checkpoint.number === chain.head.number - 3 && cp.store.observations.size === s.checkpoint.number, s);
}

// Restart with a stored checkpoint: the serving source is re-verified before use (S08-044).
{
  const w = world("restart-identity");
  const good = w.ep("G");
  const first = createCheckpointer({ chainId: "restart-identity", policy: policy("restart-identity"), sources: [{ id: "G", adapter: good.adapter }], expected: w.expected, dataset: w.dataset });
  await runUntil(first, (s) => s.status === "waiting_for_finality");
  const WRONG = { networkId: w.expected.networkId, genesisHash: "0x" + "ee".repeat(32) };
  const badEp = createEndpoint(w.chain, { id: "B", wrongNetwork: WRONG });
  const bad = createSimulator205Adapter(iface, badEp, { expected: WRONG });   // the adapter trusts its own claim
  const again = createCheckpointer({ chainId: "restart-identity", policy: policy("restart-identity"), sources: [{ id: "B", adapter: bad }, { id: "G", adapter: good.adapter }], expected: w.expected, dataset: w.dataset, store: first.store });
  const s = await again.round();
  check("restart: a wrong-genesis source listed first is re-verified and refused (wrong_network) before it serves; the follower fails over",
    s.serving === "G" && s.refused.B === "wrong_network" && again.store.events.some((e) => e.type === "source_refused" && e.source === "B" && e.reason === "wrong_network"), s);
}

// Restart after a reorg above the stored checkpoint while down: identity passes, the hash
// mismatch is a reorg (rewind and orphan), not a reason to refuse honest sources.
{
  const w = world("restart-reorg", { blocks: 40, finalized: 20 });
  const Q = w.ep("Q"), R = w.ep("R");
  const mk = (store) => createCheckpointer({ chainId: "restart-reorg", policy: policy("restart-reorg"), readClass: "interactive", sources: [{ id: "Q", adapter: Q.adapter }, { id: "R", adapter: R.adapter }], expected: w.expected, dataset: w.dataset, store, batch: 8 });
  const first = mk(createMemoryStore());
  await runUntil(first, (s) => first.store.checkpoint && first.store.checkpoint.number >= w.chain.head.number);
  w.chain.reorg(3, [[{ type: "transfer", from: A, to: C, amount: 6n }]]);
  w.chain.advance(2);
  const again = mk(first.store);
  const s = await runUntil(again, (x) => again.store.checkpoint.number >= w.chain.head.number);
  const canon = (n) => w.chain.blockByNumber(n).hash;
  check("restart after a reorg while down: no source refused, the follower rewinds, orphans the replaced rows and ends canonical",
    events(again.store, "source_refused").length === 0 && events(again.store, "reorg").length > 0 && again.store.orphaned.length > 0
    && again.store.checkpoint.hash === canon(again.store.checkpoint.number) && s.serving === "Q", { s, refused: events(again.store, "source_refused") });
}

// Interactive: a reorg that replaces the tip with a SHORTER chain is rewound now,
// not left on a replaced block until the chain grows back past the old height.
{
  const w = world("shorter-reorg", { blocks: 40, finalized: 20 });
  const Q = w.ep("Q");
  const cp = createCheckpointer({ chainId: "shorter-reorg", policy: policy("shorter-reorg"), readClass: "interactive", sources: [{ id: "Q", adapter: Q.adapter }], expected: w.expected, dataset: w.dataset, batch: 8 });
  await runUntil(cp, () => cp.store.checkpoint && cp.store.checkpoint.number >= w.chain.head.number);
  const oldHead = w.chain.head.number;
  w.chain.reorg(4, [[{ type: "transfer", from: A, to: C, amount: 3n }]], { length: 1 });
  const s = await runUntil(cp, () => cp.store.checkpoint.number === w.chain.head.number && cp.store.checkpoint.hash === w.chain.head.hash, 6);
  const canon = (n) => w.chain.blockByNumber(n).hash;
  check("interactive: a reorg to a shorter chain is rewound at once (canonical tip, replaced rows orphaned, depth recorded)",
    cp.store.checkpoint.number === w.chain.head.number && cp.store.checkpoint.number < oldHead && [...cp.store.blocks.values()].every((b) => b.hash === canon(b.number))
    && cp.store.orphaned.length > 0 && events(cp.store, "reorg").some((e) => e.depth === 4), { s, oldHead, head: w.chain.head.number });
  // A source that only lags (its head below the checkpoint, same hashes) is not a reorg.
  const w2 = world("lag-not-reorg", { blocks: 40, finalized: 20 });
  const L = w2.ep("L");
  const c2 = createCheckpointer({ chainId: "lag-not-reorg", policy: policy("lag-not-reorg"), readClass: "interactive", sources: [{ id: "L", adapter: L.adapter }], expected: w2.expected, dataset: w2.dataset, batch: 8 });
  await runUntil(c2, () => c2.store.checkpoint && c2.store.checkpoint.number >= w2.chain.head.number);
  const at = c2.store.checkpoint.number;
  L.e.configure({ lag: 3 });
  for (let i = 0; i < 3; i++) await c2.round();
  check("interactive: a source that merely lags below the checkpoint causes no rewind", c2.store.checkpoint.number === at && events(c2.store, "reorg").length === 0, c2.status());
}

check("worker library imports nothing from test/sim", !(await import("node:fs")).readFileSync("worker/lib/chain/checkpoint.js", "utf8").includes("test/sim")
  && !(await import("node:fs")).readFileSync("worker/lib/chain/finality.js", "utf8").includes("test/sim"));

// Per-chain finality (S08-14): a checkpointer only accepts its own chain's
// policy; each chain's checkpoint follows that chain's own rule.
{
  const w = world("per-chain-finality");
  let code = null, err = null;
  try { createCheckpointer({ chainId: "fx-a", policy: policy("fx-b", { method: "confirmation_depth", depth: 6 }), sources: [w.ep("p")], expected: w.expected, dataset: w.dataset }); }
  catch (e) { code = e.code; err = e; }
  check("per-chain: another chain's approved policy is refused (policy_chain_mismatch)", code === "policy_chain_mismatch", code);
  check("per-chain (S08-N12): the refusal is a typed FinalityError whose detail names both chains",
    err instanceof FinalityError && err.message === "policy_chain_mismatch" && /fx-b/.test(err.detail) && /fx-a/.test(err.detail), err && { message: err.message, detail: err.detail });
  const a = createCheckpointer({ chainId: "fx-a", policy: policy("fx-a", { method: "confirmation_depth", depth: 6 }), sources: [w.ep("pa")], expected: w.expected, dataset: w.dataset });
  const b = createCheckpointer({ chainId: "fx-b", policy: policy("fx-b", { method: "confirmation_depth", depth: 2 }), sources: [w.ep("pb")], expected: w.expected, dataset: w.dataset });
  const sa = await runUntil(a, (s) => s.status !== "advancing"), sb = await runUntil(b, (s) => s.status !== "advancing");
  check("per-chain: on one head, each chain's checkpoint follows its own depth (6 vs 2)",
    sa.checkpoint.number === w.chain.head.number - 6 && sb.checkpoint.number === w.chain.head.number - 2, { a: sa.checkpoint, b: sb.checkpoint, head: w.chain.head.number });
}

// ---- hand-written chain: return to a branch, replay, missing policy, start anchor ----
{
  const mk = (ref, o = {}) => createCheckpointer({ chainId: "fx", policy: tinyPolicy, sources: [{ id: "s", adapter: tinyAdapter(ref) }], readClass: "interactive", ...o });
  const ref = { c: HASHED(8) }, cp = mk(ref);
  const go = async () => { for (let i = 0; i < 4; i++) await cp.round(); };
  await go(); ref.c = HASHED(9, "b", 6); await go();
  const onB = cp.store.observations.get("6:0")?.blockHash;
  ref.c = HASHED(10); await go();
  const rows = [6, 7, 8, 9].map((n) => cp.store.observations.get(n + ":0")?.blockHash);
  check("reorg A→B→A: blocks the chain returns to get their observations back", onB === "b6" && rows.join() === "a6,a7,a8,a9", { onB, rows });
  await go();
  check("reorg A→B→A: each block still has exactly one live row", cp.store.observations.size === 9, cp.store.observations.size);

  const before = { cp: { ...cp.store.checkpoint }, blocks: JSON.stringify([...cp.store.blocks]) };
  await cp.reapply(1);
  check("reapply from an old block leaves the checkpoint and the block lineage unchanged",
    cp.store.checkpoint.number === before.cp.number && cp.store.checkpoint.hash === before.cp.hash && JSON.stringify([...cp.store.blocks]) === before.blocks && cp.store.observations.size === 9, cp.store.checkpoint);
  cp.store.observations.delete("3:0");
  await cp.reapply(1);
  check("reapply restores a missing row", cp.store.observations.get("3:0")?.blockHash === "a3");

  const r2 = { c: HASHED(8) }, np = mk(r2, { policy: null });
  await np.round(); r2.c = HASHED(9, "b", 6);
  const st = await np.round().catch((e) => ({ threw: String(e) }));
  check("a reorg with no finality policy halts instead of throwing", st.status === "halted" && st.halt_reason === "reorg_too_deep", st);

  const anchored = (q) => createCheckpointer({ chainId: "fx", policy: tinyPolicy, start: { number: 5, hash: "a5" },
    sources: [{ id: "p", adapter: tinyAdapter({ c: HASHED(8, "b", 4), f: 7 }, "p") }, { id: "q", adapter: tinyAdapter({ c: q, f: 7 }, "q") }] });
  const good = await anchored(HASHED(8)).round(), none = await anchored(HASHED(8, "b", 4)).round();
  check("start anchor: a divergent first source is replaced by the source that agrees with the anchor", good.serving === "q" && good.status !== "halted", good);
  check("start anchor: when no source agrees with the anchor, it halts", none.status === "halted", none);
}

// ---- interactive follower: a reorg that lands while a source is down ----
{
  const net = { networkId: "eip155:9", genesisHash: "h0.0" };
  const mkChain = () => { const c = [{ number: 0, hash: "h0.0", parentHash: "0x0", timestamp: 0 }]; c.fin = 0; c.grow = (to, v) => { while (c.length <= to) c.push({ number: c.length, hash: `h${c.length}.${v}`, parentHash: c.at(-1).hash, timestamp: c.length }); }; return c; };
  const source = (id, chain) => {
    const s = { id, chain, up: true };
    const no = { ok: false, error: { code: "unavailable" } }, ok = (value) => ({ ok: true, value, attemptId: "a", endpointId: id });
    s.adapter = { id, identifyNetwork: async () => (s.up ? ok(net) : no), getHead: async ({ tag }) => (s.up ? ok(s.chain[tag === "finalized" ? s.chain.fin : s.chain.length - 1]) : no), getBlock: async ({ block }) => (s.up && s.chain[block] ? ok(s.chain[block]) : no) };
    return s;
  };
  const follow = (sources, max_reorg_depth = 4) => createCheckpointer({ chainId: "fx-i", policy: validatePolicy({ chain_id: "fx-i", ...APPROVED, max_reorg_depth }), sources: sources.map(({ id, adapter }) => ({ id, adapter })), expected: net, readClass: "interactive" });
  const settle = async (c, n = 4) => { let r; for (let i = 0; i < n; i++) r = await c.round(); return r; };

  // Blocks 9 and 10 are replaced, and the new ones are final before the next round.
  const chain = mkChain(); chain.grow(10, 0); chain.fin = 6;
  const one = follow([source("A", chain)]); await settle(one);
  chain.length = 9; chain.grow(14, 1); chain.fin = 12;
  const r1 = await settle(one);
  check("interactive: a shallow reorg whose new blocks are already final rewinds, it does not halt", r1.status !== "halted" && r1.checkpoint.hash === "h14.1" && events(one.store, "reorg")[0]?.depth === 2, r1);

  // The same reorg while the serving source is down: the backup is honest.
  const c2 = mkChain(); c2.grow(10, 0); c2.fin = 6;
  const A = source("A", c2), B = source("B", c2), two = follow([A, B]); await settle(two);
  A.up = false; c2.length = 9; c2.grow(12, 1);
  const r2 = await settle(two);
  check("interactive: a reorg during an outage does not refuse the honest backup", r2.serving === "B" && r2.checkpoint.hash === "h12.1" && !Object.keys(r2.refused).length && events(two.store, "reorg").length === 1, r2);

  // A backup that rewrites a block already final is still refused, and nothing is rewound.
  const c3 = mkChain(); c3.grow(10, 0); c3.fin = 6;
  const forged = mkChain(); forged.grow(4, 0); forged.grow(12, 9); forged.fin = 10;
  const P = source("P", c3), three = follow([P, source("X", forged)], 50); await settle(three);
  P.up = false;
  const r3 = await settle(three);
  check("interactive: a backup that disagrees below the final block is refused and nothing is rewound", r3.status === "halted" && r3.refused.X === "checkpoint_hash_mismatch" && r3.checkpoint.hash === "h10.0" && !events(three.store, "reorg").length, r3);

  // Two backups, one on the follower's branch: that one serves.
  const c4 = mkChain(); c4.grow(10, 0); c4.fin = 6;
  const other = mkChain(); other.grow(8, 0); other.grow(12, 5); other.fin = 6;
  const S = source("S", c4), four = follow([S, source("O", other), source("T", c4)]); await settle(four);
  S.up = false;
  check("interactive: a backup that agrees with the checkpoint is preferred to one that does not", (await settle(four)).serving === "T" && !events(four.store, "reorg").length, four.status());
}

const failed = results.filter((x) => !x.ok);
console.log(`\nfinality-checkpoint: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
