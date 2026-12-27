// Durable store for the #259 HA controller over the tables of migration 0083,
// with every real migration applied in the node:sqlite D1 shim. The controller runs unchanged
// over a memory store; after each action the store is committed to D1 in one
// batch, and a restarted controller loads the last commit. Checks:
//   - the migration only creates;
//   - round-trip: a loaded store equals the committed one;
//   - restart from D1 keeps the fencing epoch, session sequence, disabled
//     routing after a restore, and an in-force drain (never promoted);
//   - a drain is cancellable across a restart; each state change is in the
//     append-only history with its reason and forced flag;
//   - the database itself refuses a lower epoch or session sequence and a
//     finished drain moving to another finished state;
//   - a second writer that loaded the same version writes nothing;
//   - a failed batch leaves the previous commit intact;
//   - unknown keys, invalid drain states and dropped drains are refused.
// Offline; fixture chain and simulated connectors only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as iface from "../worker/lib/chain/interface.js";
import { createHaController, createMemoryStore } from "../worker/lib/chain/ha-controller.js";
import { createD1HaStore, HaStoreError, HA_STORE_KEYS } from "../worker/lib/chain/ha-store-d1.js";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { steady, HOLDERS } from "./sim/scenarios/node-acceptance.mjs";
import { D1 } from "./d1.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.join(here, "../migrations/0083_ha_controller_state.sql");
const topology = JSON.parse(fs.readFileSync(path.join(here, "sim/scenarios/ha/topology.json"), "utf8"));

let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
const word = (a) => "0x70a08231" + a.slice(2).toLowerCase().padStart(64, "0");
const rejects = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const freshDb = () => new D1(path.join(here, "../migrations"));

function controller(chain, store, credentials = new Map()) {
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const nodes = topology.nodes.map((n) => ({ ...n, adapter: createSimulator205Adapter(iface, createEndpoint(chain, { id: n.id }), { expected }) }));
  return createHaController({
    nodes, instances: topology.instances, expected, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, store,
    checkpoint: () => ({ number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }),
    credentialState: (ref) => credentials.get(ref) || "active",
    readValue: async (adapter, key, block) => {
      const r = await adapter.callAt({ to: chain.token.address, data: word(key), block });
      return r.ok ? { ...r, value: BigInt(r.value).toString() } : r;
    },
    clock: () => chain.clock.now(),
  });
}

// ---- migration -----------------------------------------------------------------------------------
{
  const sql = fs.readFileSync(MIGRATION, "utf8").replace(/--.*$/gm, "");
  check("migration 0083 only creates (no drop, rename, alter or data change)",
    !/\b(DROP|RENAME|ALTER|UPDATE\s+\w+\s+SET|INSERT\s+INTO|DELETE\s+FROM)\b/i.test(sql), null);
}

// ---- construction --------------------------------------------------------------------------
{
  const e1 = (() => { try { createD1HaStore(null, "c"); } catch (e) { return e; } })();
  const e2 = (() => { try { createD1HaStore(freshDb(), ""); } catch (e) { return e; } })();
  check("a store needs a database and a chain id", e1?.code === "db_required" && e2?.code === "chain_id_required", { e1: e1?.code, e2: e2?.code });
  const s = createD1HaStore(freshDb(), "ha-chain");
  const e3 = await rejects(() => s.commit(createMemoryStore()));
  check("commit before load is refused (load_first)", e3?.code === "load_first", e3?.code);
  const st = await s.load();
  check("a chain with no commit loads as an empty store at version 0", JSON.stringify(st.dump()) === "{}" && s.version === 0, st.dump());
}

// ---- the evidence of a replica that comes back (owner decision, #259) ----
{
  const db = freshDb(), durable = createD1HaStore(db, "ha-back"), store = await durable.load();
  const { chain } = steady("ha-store-back"), co = controller(chain, store);
  for (const id of ["a1", "b1"]) await co.connect(id);
  await co.startDrain("a1", { reason: "disk" }); await durable.commit(store);
  co.completeDrain("a1"); await durable.commit(store);
  store.put("drains", { ...store.get("drains"), a1: { ...store.get("drains").a1, refused: "not_caught_up" } }); await durable.commit(store);
  const said = (await createD1HaStore(db, "ha-back").load()).dump().drains.a1;
  check("a refusal alone is a change, and is stored", said.refused === "not_caught_up" && said.state === "complete", said);
  await co.tick(); await durable.commit(store);
  const cp = chain.finalizedNumber, hash = chain.blockByNumber(cp).hash, hist = await durable.drainHistory();
  check("the evidence is stored with the state and in the history", hist.map((e) => e.state).join() === "draining,complete,complete,returned" && hist[2].refused === "not_caught_up" && hist[3].checkpoint_number === cp && hist[3].checkpoint_hash === hash && hist[0].checkpoint_hash === null, hist);
  const back = (await createD1HaStore(db, "ha-back").load()).dump();
  check("…and is read back unchanged", JSON.stringify(back) === JSON.stringify(store.dump()), { back, mem: store.dump() });
  const sql = async (q) => { try { await db.prepare(q).run(); return null; } catch (e) { return String(e.message); } };
  const wrong = [await sql("UPDATE ha_drains SET checkpoint_hash = NULL"), await sql("UPDATE ha_drains SET state = 'complete', checkpoint_number = NULL, checkpoint_hash = NULL"), await sql("UPDATE ha_drains SET refused = ''"),
    await sql("UPDATE ha_drains SET state = 'draining'"), await sql("INSERT INTO ha_drain_events (chain_id, seq, instance_id, state, reason, forced, at) VALUES ('ha-back', 9, 'a1', 'returned', 'x', 0, 1)")];
  check("the database refuses a return without evidence, evidence without a return, and undoing a return", wrong.every(Boolean), wrong);
  const codes = [];
  for (const d of [{ state: "returned" }, { state: "returned", checkpoint: 1, hash: "" }, { state: "complete", checkpoint: 1, hash: "0x1" }, { state: "draining", refused: "x" }, { state: "complete", refused: "" }]) {
    const s2 = createD1HaStore(db, "ha-back"), st = await s2.load();
    st.put("drains", { a1: { reason: "disk", requested: 1, forced: false, ...d } });
    codes.push((await rejects(() => s2.commit(st)))?.code);
  }
  check("…and the store refuses the same before writing", codes.every((c) => c === "invalid_drain"), codes);
  await co.startDrain("a1", { reason: "again" }); await durable.commit(store);
  const re = (await createD1HaStore(db, "ha-back").load()).dump().drains.a1;
  check("a new drain clears the old evidence", re.state === "draining" && !("hash" in re) && !("checkpoint" in re), re);
}

// ---- round trip, restart, drains --------------------------------------------------------------
{
  const { chain } = steady("ha-store-restart");
  const db = freshDb();
  const durable = createD1HaStore(db, "ha-chain", { clock: () => chain.clock.now() });
  const store = await durable.load();
  const co = controller(chain, store);
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  await durable.commit(store);
  const r1 = await co.read(HOLDERS.C);
  const drain = await co.startDrain("a1", { reason: "os-update" });
  await durable.commit(store);
  check("the controller serves and drains over a D1-backed store", r1.ok && drain.ok && co.route.serving !== "a1", { r1, drain, route: co.route });

  const reloaded = await createD1HaStore(db, "ha-chain").load();
  check("round-trip: the loaded store equals the committed one (route, drains, session sequence)",
    JSON.stringify(reloaded.dump()) === JSON.stringify(store.dump()), { db: reloaded.dump(), mem: store.dump() });
  check("the store persists exactly the controller's keys", JSON.stringify(Object.keys(store.dump()).sort()) === JSON.stringify([...HA_STORE_KEYS].sort()), Object.keys(store.dump()));

  // Snapshot and restore: routing starts disabled; then the process "dies".
  await co.restore(co.snapshot());
  await durable.commit(store);
  const epoch = co.route.epoch, seq = store.get("session_seq");

  const d2 = createD1HaStore(db, "ha-chain", { clock: () => chain.clock.now() });
  const s2 = await d2.load();
  const again = controller(chain, s2);
  check("restart from D1 keeps the fencing epoch (never reused)", again.route.epoch === epoch && epoch > 0, { epoch, after: again.route.epoch });
  check("restart from D1 keeps routing disabled after a restore", again.route.routing === "disabled" && again.route.serving === null, again.route);
  await again.connect("a1"); await again.connect("a2");
  check("restart from D1 never reissues a session id", s2.get("session_seq") === seq + 2 && again.instances.get("a1").session.id === `a1/s${seq + 1}`, { before: seq, after: s2.get("session_seq") });
  const en = await again.enableRouting();
  await d2.commit(s2);
  check("restart from D1 keeps the drain in force: a1 is not promoted when routing is enabled", en === "a2" && again.route.epoch > epoch, { en, route: again.route });

  // Cancel across the restart, then a second drain, then complete.
  const c = again.cancelDrain("a1");
  await d2.commit(s2);
  const s3 = await createD1HaStore(db, "ha-chain").load();
  check("a drain is cancellable after a restart and the cancellation is durable", c.ok && s3.dump().drains.a1.state === "cancelled", s3.dump().drains);
  await again.connect("b1");
  await again.startDrain("b1", { reason: "disk-swap" });
  await d2.commit(s2);
  const done = again.completeDrain("b1");
  await d2.commit(s2);
  const hist = await d2.drainHistory();
  check("drain history keeps every state change in order with its reason",
    JSON.stringify(hist.map((e) => [e.seq, e.instance_id, e.state, e.reason])) === JSON.stringify([[0, "a1", "draining", "os-update"], [1, "a1", "cancelled", "os-update"], [2, "b1", "draining", "disk-swap"], [3, "b1", "complete", "disk-swap"]]) && done.ok,
    hist);
  const noop = await d2.commit(s2);
  check("a commit with no drain change appends no history", noop.statements === 1 && (await d2.drainHistory()).length === 4, noop);

  // A second writer that loaded an older version writes nothing.
  const stale = createD1HaStore(db, "ha-chain");
  const staleStore = await stale.load();
  await d2.commit(s2);                                  // the first writer moves on
  staleStore.put("route", { ...staleStore.get("route"), serving: "b1" });
  const e = await rejects(() => stale.commit(staleStore));
  const now = await createD1HaStore(db, "ha-chain").load();
  check("a second writer that loaded an older version gets version_conflict and writes nothing",
    e?.code === "version_conflict" && now.get("route").serving === s2.get("route").serving, { e: e?.code, serving: now.get("route").serving });

  // A batch that fails part-way leaves the previous commit intact.
  const before = JSON.stringify((await createD1HaStore(db, "ha-chain").load()).dump());
  const histBefore = (await d2.drainHistory()).length;
  const realBatch = db.batch.bind(db);
  db.batch = async (stmts) => realBatch([...stmts, db.prepare("INSERT INTO ha_drain_events (chain_id, seq, instance_id, state, reason, forced, at) VALUES ('ha-chain', 0, 'x', 'draining', 'r', 0, 0)")]);
  await again.startDrain("a2", { reason: "upgrade", force: true });
  const failed = await rejects(() => d2.commit(s2));
  db.batch = realBatch;
  check("a failed batch leaves the previous commit and history intact",
    !!failed && JSON.stringify((await createD1HaStore(db, "ha-chain").load()).dump()) === before && (await d2.drainHistory()).length === histBefore, failed?.message);
}

// ---- database guards -----------------------------------------------------------------------
{
  const { chain } = steady("ha-store-guards");
  const db = freshDb();
  const durable = createD1HaStore(db, "g", { clock: () => chain.clock.now() });
  const store = await durable.load();
  const co = controller(chain, store);
  for (const id of ["a1", "a2", "b1"]) await co.connect(id);
  await co.startDrain("a1", { reason: "upgrade" });
  co.cancelDrain("a1");
  await durable.commit(store);
  const raw = async (sql) => { try { await db.prepare(sql).run(); return null; } catch (e) { return e.message; } };
  check("the database refuses a lower fencing epoch", /never decreases/.test(await raw("UPDATE ha_routes SET epoch = epoch - 1 WHERE chain_id = 'g'") || ""), null);
  check("the database refuses a lower session sequence", /never decreases/.test(await raw("UPDATE ha_routes SET session_seq = 0 WHERE chain_id = 'g'") || ""), null);
  check("the database refuses a cancelled drain becoming complete", /only reopens/.test(await raw("UPDATE ha_drains SET state = 'complete' WHERE chain_id = 'g' AND instance_id = 'a1'") || ""), null);
  check("drain history is append-only (UPDATE refused)", /append-only/.test(await raw("UPDATE ha_drain_events SET reason = 'x' WHERE chain_id = 'g'") || ""), null);
  check("drain history is append-only (DELETE refused)", /append-only/.test(await raw("DELETE FROM ha_drain_events WHERE chain_id = 'g'") || ""), null);
  check("drain history cannot be replaced (INSERT OR REPLACE refused)", /append-only/.test(await raw("INSERT OR REPLACE INTO ha_drain_events (chain_id, seq, instance_id, state, reason, forced, at) VALUES ('g', 0, 'x', 'complete', 'rewritten', 0, 0)") || ""), null);
  {
    const row = async () => JSON.stringify(await db.prepare("SELECT * FROM ha_routes WHERE chain_id = 'g'").first());
    const kept = await row();
    const del = await raw("DELETE FROM ha_routes WHERE chain_id = 'g'");
    await raw("INSERT OR REPLACE INTO ha_routes (chain_id, serving, epoch, preferred, routing, session_seq, version, commit_id, updated_at) VALUES ('g', 'b1', 0, 'b1', 'enabled', 0, 1, 'c', 0)");
    check("the epoch cannot be reset by deleting or replacing the row", /keeps its fencing epoch/.test(del || "") && (await row()) === kept, { del, row: await row() });
  }
  {
    // Two controllers start on a chain with no row; both loaded version 0.
    const x = createD1HaStore(db, "first"), y = createD1HaStore(db, "first");
    const sx = await x.load(), sy = await y.load();
    const route = (serving) => ({ serving, epoch: 1, preferred: "a1", routing: "enabled" });
    sx.put("route", route("a1")); sy.put("route", route("b1"));
    await x.commit(sx);
    const lost = await rejects(() => y.commit(sy));
    check("two first commits for one chain: one is stored, the other gets version_conflict",
      lost?.code === "version_conflict" && (await createD1HaStore(db, "first").load()).get("route").serving === "a1", lost?.code);
  }
  check("a reopened drain is allowed (cancelled → draining)", (await raw("UPDATE ha_drains SET state = 'draining' WHERE chain_id = 'g' AND instance_id = 'a1'")) === null, null);
  check("the database refuses an unknown drain state (CHECK)", /CHECK/.test(await raw("UPDATE ha_drains SET state = 'paused' WHERE chain_id = 'g' AND instance_id = 'a1'") || ""), null);

  const s = await createD1HaStore(db, "g").load();
  const d = createD1HaStore(db, "g"); await d.load();
  const bad = createMemoryStore({ ...s.dump(), extra: 1 });
  check("a key the store does not know is refused (unknown_key)", (await rejects(() => d.commit(bad)))?.code === "unknown_key", null);
  for (const [what, seed] of [["route", { route: { ...s.get("route"), region: "eu" } }], ["drain", { drains: { a1: { ...s.get("drains").a1, ticket: "x" } } }]]) {
    const err = await rejects(() => d.commit(createMemoryStore({ ...s.dump(), ...seed })));
    check(`a ${what} field the tables cannot hold is refused (unknown_field)`, err?.code === "unknown_field", err?.code);
  }
  const badDrain = createMemoryStore({ ...s.dump(), drains: { a1: { state: "paused", reason: "x", requested: 0 } } });
  check("an invalid drain state is refused before writing (invalid_drain)", (await rejects(() => d.commit(badDrain)))?.code === "invalid_drain", null);
  const dropped = createMemoryStore({ ...s.dump(), drains: {} });
  check("a store that dropped a drain record is refused (drain_removed)", (await rejects(() => d.commit(dropped)))?.code === "drain_removed", null);
  check("errors are typed HaStoreError", (await rejects(() => d.commit(dropped))) instanceof HaStoreError, null);

  // Chains are independent.
  const other = createD1HaStore(db, "g2");
  const os = await other.load();
  check("another chain's store is independent (empty)", JSON.stringify(os.dump()) === "{}", os.dump());
}

const src = fs.readFileSync(path.join(here, "../worker/lib/chain/ha-store-d1.js"), "utf8");
check("the store imports no test fixture and makes no network call", !/from\s+["'][^"']*test\//.test(src) && !/fetch\(/.test(src), null);
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
