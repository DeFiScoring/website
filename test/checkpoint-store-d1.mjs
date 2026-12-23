// Durable checkpoint store (migration 0039) for the #381 checkpointer.
// The checkpointer runs unchanged over a memory store; after each round the
// store's delta is committed to D1 in one batch, and a restarted follower
// loads the last commit. This suite re-runs the restart cases against the
// database instead of a JSON round-trip:
//   - round-trip: a loaded store equals the committed one (rows, lineage,
//     applied set, orphaned rows, events, BigInt data);
//   - a follower killed mid-round resumes from the last COMMIT and converges
//     on the uninterrupted rows, applying each observation once;
//   - reorg while down: rewind, orphaned rows persisted, no source refused;
//   - a wrong-genesis source stays refused after a restart from D1;
//   - a second writer that loaded the same version writes nothing;
//   - a failed batch leaves the previous commit intact;
//   - append-only tables refuse UPDATE and DELETE.
// Batches run in a transaction here (TxD1 below); that D1's own batch is
// all-or-nothing is the deployment owner's to confirm (see the doc).
// Offline; simulator only.
import fs from "node:fs";
import * as iface from "../worker/lib/chain/interface.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createCheckpointer, createMemoryStore, logDataset, lineage, canonicalRows } from "../worker/lib/chain/checkpoint.js";
import { createD1CheckpointStore, CheckpointStoreError } from "../worker/lib/chain/checkpoint-store-d1.js";
import { D1 } from "./d1.mjs";
import { HASHED, tinyAdapter, tinyPolicy } from "./lib/tiny-chain.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v))?.slice(0, 500)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// The shared shim runs batch statements one by one; this one makes the batch a transaction.
class TxD1 extends D1 {
  constructor(dir, { failAt = null } = {}) { super(dir); this.failAt = failAt; this.batches = 0; }
  async batch(stmts) {
    this.batches++;
    this.db.exec("BEGIN");
    try {
      const out = [];
      for (let i = 0; i < stmts.length; i++) {
        if (this.failAt && this.failAt(this.batches, i, stmts.length)) throw new Error("injected batch failure");
        out.push(await stmts[i].run());
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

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
const mkCp = (w, chainId, sources, store, extra = {}) => createCheckpointer({ chainId, policy: w.policy, sources, expected: w.expected, dataset: w.dataset, store, batch: 8, ...extra });
async function runCommitting(cp, durable, pred, max = 300) {
  let s;
  for (let i = 0; i < max; i++) { s = await cp.round(); await durable.commit(cp.store); if (pred(s)) return s; }
  return s;
}
const dying = (adapter, n) => { let calls = 0; return { ...adapter, getLogs: async (...a) => { if (++calls === n) throw new Error("interrupted"); return adapter.getLogs(...a); } }; };
const same = (a, b) => JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? "big:" + v : v)) === JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? "big:" + v : v));

// ---- migration -------------------------------------------------------------------------------
{
  const files = fs.readdirSync("migrations").filter((f) => f.startsWith("0039_"));
  const sql = files.length === 1 ? fs.readFileSync("migrations/" + files[0], "utf8").replace(/--.*$/gm, "") : "";
  check("slot 0039 holds exactly one file, 0039_chain_checkpoints.sql", files.length === 1 && files[0] === "0039_chain_checkpoints.sql", files);
  check("0039 only creates (no drop, rename, alter or data change)", !/\b(DROP|RENAME|ALTER|UPDATE\s+\w+\s+SET|INSERT|DELETE\s+FROM)\b/i.test(sql.replace(/BEFORE (UPDATE|DELETE) ON/g, "")), null);
}

// ---- round-trip ------------------------------------------------------------------------------
{
  const db = new TxD1("migrations");
  const w = world("d1-roundtrip");
  const P = w.ep("P"), R = w.ep("R");
  const durable = createD1CheckpointStore(db, "d1-roundtrip", { clock: () => 1 });
  const store = await durable.load();
  check("a chain with no commit loads as a fresh store (version 0)", store.checkpoint === null && durable.version === 0 && store.blocks.size === 0);
  const cp = mkCp(w, "d1-roundtrip", [{ id: "P", adapter: P.adapter }, { id: "R", adapter: R.adapter }], store, { readClass: "interactive" });
  await runCommitting(cp, durable, () => store.checkpoint && store.checkpoint.number >= w.chain.head.number);
  w.chain.reorg(3, [[{ type: "transfer", from: A, to: C, amount: 5n }]]);
  w.chain.advance(2);
  await runCommitting(cp, durable, () => store.checkpoint.number >= w.chain.head.number);
  const loaded0 = await createD1CheckpointStore(db, "d1-roundtrip").load();
  const reloaded = await createD1CheckpointStore(db, "d1-roundtrip").load();
  check("a reorg happened and replaced rows were orphaned (so the round-trip covers rewinds)", store.events.some((e) => e.type === "reorg") && store.orphaned.length > 0, store.orphaned.length);
  check("loaded checkpoint, blocks and observations equal the committed store",
    same(reloaded.checkpoint, store.checkpoint) && same([...reloaded.blocks], [...store.blocks]) && canonicalRows(reloaded).join("\n") === canonicalRows(store).join("\n"), null);
  check("loaded applied set, apply count, orphaned rows and events equal the committed store",
    reloaded.applied.size === store.applied.size && [...store.applied].every((k) => reloaded.applied.has(k)) && reloaded.applyCount === store.applyCount
    && same(reloaded.orphaned, store.orphaned) && same(reloaded.events, store.events), { applied: [reloaded.applied.size, store.applied.size], events: [reloaded.events.length, store.events.length] });
  check("lineage of the loaded store equals the committed one", same(lineage(reloaded), lineage(store)));
  check("loading twice gives the same store (load is read-only)", same([...loaded0.observations], [...reloaded.observations]) && same(loaded0.events, reloaded.events));

  // BigInt round-trip through a fresh commit.
  const db2 = new TxD1("migrations");
  const d2 = createD1CheckpointStore(db2, "big", { clock: () => 1 });
  const s2 = await d2.load();
  s2.checkpoint = { number: 1, hash: "0x01" };
  s2.blocks.set(1, { number: 1, hash: "0x01", parentHash: "0x00", endpoint_id: "P", attempt_id: "a1" });
  s2.observations.set("1:0", { number: 1, index: 0, blockHash: "0x01", data: { value: 2n ** 70n, note: "x", nested: { n: 7n } }, endpoint_id: "P", attempt_id: "a1" });
  s2.applied.add("0x01:0"); s2.applyCount = 1;
  await d2.commit(s2);
  const back = (await createD1CheckpointStore(db2, "big").load()).observations.get("1:0").data;
  check("BigInt values in observation data round-trip exactly", back.value === 2n ** 70n && back.nested.n === 7n && back.note === "x", back);
}

// ---- killed mid-round, resumed from the last commit -------------------------------------------
{
  const w = world("d1-restart");
  const P = w.ep("P"), R = w.ep("R");
  const src = (a) => [{ id: "P", adapter: a }, { id: "R", adapter: R.adapter }];
  const reference = mkCp(w, "d1-restart", src(P.adapter), createMemoryStore());
  for (let i = 0; i < 200 && reference.status().status !== "waiting_for_finality"; i++) await reference.round();
  const target = reference.store.checkpoint.number;

  const db = new TxD1("migrations");
  const d1 = createD1CheckpointStore(db, "d1-restart", { clock: () => 1 });
  const first = mkCp(w, "d1-restart", src(dying(P.adapter, 13)), await d1.load());
  let died = null;
  for (let i = 0; i < 50 && !died; i++) { try { await first.round(); await d1.commit(first.store); } catch (e) { died = String(e.message); } }
  const committed = (await db.prepare("SELECT number FROM chain_checkpoints WHERE chain_id = 'd1-restart'").first()).number;
  check("the follower dies mid-round after committed progress and before the target", died === "interrupted" && committed > 0 && committed < target, { died, committed, target });
  check("the database holds nothing above the committed checkpoint (the dying round was never committed)",
    (await db.prepare("SELECT COUNT(*) n FROM chain_observations WHERE chain_id = 'd1-restart' AND number > ?").bind(committed).first()).n === 0
    && (await db.prepare("SELECT COUNT(*) n FROM chain_checkpoint_blocks WHERE chain_id = 'd1-restart' AND number > ?").bind(committed).first()).n === 0);

  const d1b = createD1CheckpointStore(db, "d1-restart", { clock: () => 2 });
  const resumed = await d1b.load();
  check("a new instance loads exactly the committed checkpoint", resumed.checkpoint.number === committed);
  const second = mkCp(w, "d1-restart", src(P.adapter), resumed);
  await runCommitting(second, d1b, (s) => s.status === "waiting_for_finality");
  const final = await createD1CheckpointStore(db, "d1-restart").load();
  const a = canonicalRows(reference.store, { to: target }), b = canonicalRows(final, { to: target });
  check("the resumed follower converges on the uninterrupted run's checkpoint and rows (from the database)",
    final.checkpoint.number === target && final.checkpoint.hash === reference.store.checkpoint.hash && a.join("\n") === b.join("\n"), { rows: [a.length, b.length] });
  check("every observation was applied exactly once across the kill (database apply count and applied set)",
    final.applyCount === reference.store.applyCount && final.applied.size === reference.store.applied.size, { db: final.applyCount, reference: reference.store.applyCount });
  const lin = lineage(final);
  check("lineage from the database has no gap, overlap or unattributed row", lin.gaps.length === 0 && lin.overlaps.length === 0 && lin.unattributed === 0, lin);
}

// ---- reorg while down ------------------------------------------------------------------------
{
  const w = world("d1-reorg", { blocks: 40, finalized: 20 });
  const Q = w.ep("Q"), S = w.ep("S");
  const db = new TxD1("migrations");
  const src = [{ id: "Q", adapter: Q.adapter }, { id: "S", adapter: S.adapter }];
  const d1 = createD1CheckpointStore(db, "d1-reorg", { clock: () => 1 });
  const first = mkCp(w, "d1-reorg", src, await d1.load(), { readClass: "interactive" });
  await runCommitting(first, d1, () => first.store.checkpoint && first.store.checkpoint.number >= w.chain.head.number);
  w.chain.reorg(3, [[{ type: "transfer", from: A, to: C, amount: 6n }]]);
  w.chain.advance(2);
  const d1b = createD1CheckpointStore(db, "d1-reorg", { clock: () => 2 });
  const again = mkCp(w, "d1-reorg", src, await d1b.load(), { readClass: "interactive" });
  await runCommitting(again, d1b, () => again.store.checkpoint.number >= w.chain.head.number);
  const final = await createD1CheckpointStore(db, "d1-reorg").load();
  const canon = (n) => w.chain.blockByNumber(n).hash;
  check("reorg while down: restarted from the database, rewound and ended canonical, with no source refused",
    final.checkpoint.hash === canon(final.checkpoint.number) && [...final.blocks.values()].every((b) => b.hash === canon(b.number))
    && final.events.some((e) => e.type === "reorg") && !final.events.some((e) => e.type === "source_refused"), final.checkpoint);
  const orphanRows = (await db.prepare("SELECT COUNT(*) n FROM chain_observations_orphaned WHERE chain_id = 'd1-reorg'").first()).n;
  check("the replaced observations are persisted as orphaned rows", orphanRows > 0 && orphanRows === final.orphaned.length, orphanRows);
}

// ---- reorg to a shorter chain: blocks above the new checkpoint must leave the database ---------
{
  const w = world("d1-shorter", { blocks: 40, finalized: 20 });
  const Q = w.ep("Q");
  const db = new TxD1("migrations");
  const d1 = createD1CheckpointStore(db, "d1-shorter", { clock: () => 1 });
  const cp = mkCp(w, "d1-shorter", [{ id: "Q", adapter: Q.adapter }], await d1.load(), { readClass: "interactive" });
  await runCommitting(cp, d1, () => cp.store.checkpoint && cp.store.checkpoint.number >= w.chain.head.number);
  const oldHead = w.chain.head.number;
  w.chain.reorg(4, [[{ type: "transfer", from: A, to: C, amount: 3n }]], { length: 1 });     // 3 blocks shorter
  await runCommitting(cp, d1, () => cp.store.checkpoint.number === w.chain.head.number && cp.store.checkpoint.hash === w.chain.head.hash);
  const cpNow = (await db.prepare("SELECT number FROM chain_checkpoints WHERE chain_id = 'd1-shorter'").first()).number;
  const above = (await db.prepare("SELECT COUNT(*) n FROM chain_checkpoint_blocks WHERE chain_id = 'd1-shorter' AND number > ?").bind(cpNow).first()).n
    + (await db.prepare("SELECT COUNT(*) n FROM chain_observations WHERE chain_id = 'd1-shorter' AND number > ?").bind(cpNow).first()).n;
  const loaded = await createD1CheckpointStore(db, "d1-shorter").load();
  check("reorg to a shorter chain: no block or observation above the new checkpoint stays in the database",
    cpNow < oldHead && above === 0 && same([...loaded.blocks], [...cp.store.blocks]), { cpNow, oldHead, above });
}

// ---- wrong genesis after a restart from the database (S08-044) ---------------------------------
{
  const w = world("d1-identity", { blocks: 30, finalized: 25 });
  const G = w.ep("G");
  const db = new TxD1("migrations");
  const d1 = createD1CheckpointStore(db, "d1-identity", { clock: () => 1 });
  const first = mkCp(w, "d1-identity", [{ id: "G", adapter: G.adapter }], await d1.load());
  await runCommitting(first, d1, (s) => s.status === "waiting_for_finality");
  const WRONG = { networkId: w.expected.networkId, genesisHash: "0x" + "ee".repeat(32) };
  const bad = createSimulator205Adapter(iface, createEndpoint(w.chain, { id: "BAD", wrongNetwork: WRONG }), { expected: WRONG });
  const d1b = createD1CheckpointStore(db, "d1-identity", { clock: () => 2 });
  const again = mkCp(w, "d1-identity", [{ id: "BAD", adapter: bad }, { id: "G", adapter: G.adapter }], await d1b.load());
  const s = await again.round();
  await d1b.commit(again.store);
  const persisted = (await createD1CheckpointStore(db, "d1-identity").load()).events.filter((e) => e.type === "source_refused");
  check("a wrong-genesis source listed first is refused after a restart from the database, and the refusal is persisted",
    s.serving === "G" && s.refused.BAD === "wrong_network" && persisted.some((e) => e.source === "BAD" && e.reason === "wrong_network"), { s, persisted });
}

// ---- a second writer, a failed batch, append-only --------------------------------------------
{
  const w = world("d1-fence", { blocks: 30, finalized: 25 });
  const P = w.ep("P");
  const db = new TxD1("migrations");
  const d1 = createD1CheckpointStore(db, "d1-fence", { clock: () => 1 });
  const base = mkCp(w, "d1-fence", [{ id: "P", adapter: P.adapter }], await d1.load());
  await base.round(); await d1.commit(base.store);
  const snap = async () => JSON.stringify(await Promise.all(["chain_checkpoints", "chain_checkpoint_blocks", "chain_observations", "chain_observations_applied", "chain_checkpoint_events"]
    .map((t) => db.prepare(`SELECT * FROM ${t} WHERE chain_id = 'd1-fence' ORDER BY 1, 2, 3`).all().then((r) => r.results))));

  const one = createD1CheckpointStore(db, "d1-fence", { clock: () => 2 }), two = createD1CheckpointStore(db, "d1-fence", { clock: () => 3 });
  const s1 = await one.load(), s2 = await two.load();
  const c1 = mkCp(w, "d1-fence", [{ id: "P", adapter: P.adapter }], s1), c2 = mkCp(w, "d1-fence", [{ id: "P", adapter: P.adapter }], s2);
  await c1.round(); await c2.round();
  await one.commit(s1);
  const afterWinner = await snap();
  const lost = await two.commit(s2).then(() => null, (e) => e);
  check("two instances that loaded the same version: the second commit is a version_conflict", lost instanceof CheckpointStoreError && lost.code === "version_conflict", lost && lost.code);
  check("the losing commit wrote nothing (every statement is fenced on the winner's commit id)", (await snap()) === afterWinner);

  const before = await snap();
  db.failAt = (_n, i, len) => len > 2 && i === len - 1;      // the last statement of the next batch fails
  await c1.round();
  const failed = await one.commit(s1).then(() => null, (e) => e);
  db.failAt = null;
  check("a batch that fails part-way leaves the previous commit intact (nothing partial)", failed && (await snap()) === before, failed && String(failed.message));
  const vBefore = one.version;
  const retry = await one.commit(s1).then((r) => r, (e) => e);
  check("the same instance can retry the commit after a failed batch", retry && retry.version === vBefore + 1, retry);

  s1.events.push({ type: "fixture_note", round: 0, chain_id: "d1-fence" });
  await one.commit(s1);
  const evRows = (await db.prepare("SELECT COUNT(*) n FROM chain_checkpoint_events WHERE chain_id = 'd1-fence'").first()).n;
  const ro = await Promise.all([
    db.prepare("UPDATE chain_observations_applied SET idx = idx + 1 WHERE chain_id = 'd1-fence'").run().then(() => "allowed", (e) => String(e.message)),
    db.prepare("DELETE FROM chain_observations_applied WHERE chain_id = 'd1-fence'").run().then(() => "allowed", (e) => String(e.message)),
    db.prepare("DELETE FROM chain_checkpoint_events WHERE chain_id = 'd1-fence'").run().then(() => "allowed", (e) => String(e.message)),
  ]);
  check("applied keys and events are append-only in the database", evRows > 0 && ro.every((m) => /append-only/.test(m)), { evRows, ro });
  const noLoad = await createD1CheckpointStore(db, "x").commit(createMemoryStore()).then(() => null, (e) => e.code);
  check("commit before load is refused (load_first)", noLoad === "load_first", noLoad);
}

// ---- a chain that leaves a branch and returns to it, across restarts ------------------------
{
  const db = new TxD1("./migrations"), ref = { c: HASHED(8) };
  const life = async () => {
    const d1 = createD1CheckpointStore(db, "fx", { clock: () => 1 }), store = await d1.load();
    const cp = createCheckpointer({ chainId: "fx", policy: tinyPolicy, sources: [{ id: "s", adapter: tinyAdapter(ref) }], readClass: "interactive", store });
    for (let i = 0; i < 4; i++) { await cp.round(); await d1.commit(store); }
  };
  await life(); ref.c = HASHED(9, "b", 6); await life(); ref.c = HASHED(10); await life();
  const rows = (await db.prepare("SELECT number, block_hash FROM chain_observations WHERE chain_id = 'fx' AND number >= 6 ORDER BY number").all()).results;
  check("A→B→A across restarts: the blocks returned to have their rows in the database", rows.map((r) => r.block_hash).join() === "a6,a7,a8,a9", rows);
  const gone = (await db.prepare("SELECT block_hash FROM chain_observations_orphaned WHERE chain_id = 'fx' ORDER BY seq").all()).results.map((r) => r.block_hash);
  check("A→B→A across restarts: both departures stay recorded as orphaned", ["a6", "a7", "b6", "b7", "b8"].every((h) => gone.includes(h)), gone);
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\ncheckpoint-store-d1: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
