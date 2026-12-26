// #508 control-event store on D1: the same scenarios run against the
// in-memory store and the D1 store, and every observable result must match.
// The D1 tables come from the real migrations (0043_control_events.sql), and
// the migration must be CONTROL_EVENTS_SCHEMA unchanged. The scheduled job
// (control-events-job.js) is checked here too: inert by default, refusing
// each missing precondition by name. Offline and synthetic.
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { isDeepStrictEqual } from "node:util";
import { D1 } from "./d1.mjs";
import { collectControlEvents, createMemoryControlEventStore, protocolEventsForAlerts, protocolCoverage, topicOf } from "../worker/lib/control-events.js";
import { d1ControlEventStore, CONTROL_EVENTS_SCHEMA } from "../worker/lib/control-events-d1.js";
import { runControlEventCollection, catalogueFromEnv, catalogueProblems, missingControlEventTables, CONTROL_EVENTS_TABLES, SKIP_REASONS } from "../worker/lib/control-events-job.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const PROXY = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const T0 = 1_765_000_000; // seconds
const h32 = (s) => "0x" + Buffer.from(keccak_256(new TextEncoder().encode(s))).toString("hex");
const word = (addr) => "0x" + "0".repeat(24) + addr.slice(2);

// A synthetic chain: blocks 0..n, each { number, hash, parentHash, timestamp }
// and its logs. reorg(k) replaces every block from k with new hashes and logs.
function chain() {
  const blocks = [];
  let salt = "main";
  const add = (logs = []) => {
    const n = blocks.length;
    const parent = n ? blocks[n - 1].hash : "0x" + "0".repeat(64);
    const hash = h32(`${salt}:${n}:${parent}`);
    blocks.push({ number: n, hash, parentHash: parent, timestamp: T0 + n * 12, logs: logs.map((l, i) => ({ blockNumber: n, blockHash: hash, logIndex: i, transactionHash: h32(`tx:${salt}:${n}:${i}`), ...l })) });
  };
  const faults = { logs: null, head: false, dupe: false };
  const ok = (value) => ({ ok: true, value, attemptId: "a" });
  const err = (code) => ({ ok: false, error: { code } });
  const adapter = {
    async getHead() { return faults.head ? err("timeout") : ok({ number: blocks.length - 1, hash: blocks.at(-1).hash }); },
    async getBlock({ block }) { const b = blocks[block]; return b ? ok({ number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp }) : err("not_found"); },
    async getLogs({ fromBlock, toBlock, address }) {
      if (faults.logs && faults.logs(fromBlock, toBlock)) return err("rate_limited");
      const out = [];
      for (let n = fromBlock; n <= toBlock && n < blocks.length; n++) out.push(...blocks[n].logs.filter((l) => !address || l.address === address).map((l) => ({ ...l })));
      if (faults.dupe && out.length) out.push({ ...out[0] });
      return ok(out);
    },
  };
  return {
    blocks, adapter, faults, add,
    empty(k) { for (let i = 0; i < k; i++) add([]); },
    reorg(from, replacement) { blocks.length = from; salt = "fork" + from; for (const logs of replacement) add(logs); },
  };
}
const ev = (sig, address = PROXY, topics = []) => ({ address, topics: [topicOf(sig), ...topics], data: "0x" });
const DEPLOY = [{ id: "dep:aave-pool", protocol: "aave-v3", chain_id: 1, address: PROXY, start_block: 1 }];
const OPTS = { source_id: "node:fixture", licence_id: "lic:fixture" };


const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
async function d1Store() {
  const db = new D1(MIGRATIONS); // 0043 carries the tables; nothing is added by hand
  return { db, store: d1ControlEventStore(db, { now: () => "2026-12-14T00:00:00.000Z" }) };
}

// One scenario: collect, replay, a reorg, a fault, and two consumers.
async function scenario(store) {
  const c = chain();
  const out = {};
  c.empty(1);
  c.add([ev("Upgraded(address)", PROXY, [word(OTHER)])]);
  c.add([ev("AdminChanged(address,address)")]);
  c.empty(1);
  c.add([ev("RoleGranted(bytes32,address,address)", PROXY, [h32("RISK_ADMIN"), word(OTHER), word(PROXY)])]);
  out.run1 = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 100) * 1000, maxRange: 2, ...OPTS });
  out.cursor1 = await store.getCursor("dep:aave-pool");
  out.fed1 = await protocolEventsForAlerts(store);
  out.fed1b = await protocolEventsForAlerts(store);
  // Replay from scratch over the same chain: no new rows, all duplicates.
  await store.setCursor("dep:aave-pool", { block: 0, hash: null, recent: [] });
  out.replay = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 110) * 1000, ...OPTS });
  const first = c.blocks.map((b) => b);
  // Reorg from block 2: AdminChanged and RoleGranted are replaced by a pause.
  c.reorg(2, [[], [ev("Paused(address)")], []]);
  out.run2 = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 200) * 1000, ...OPTS });
  out.fed2 = await protocolEventsForAlerts(store);
  out.other = await protocolEventsForAlerts(store, "other-consumer");
  // The first branch returns, one block longer: its events are on the chain again.
  const forked = c.blocks.splice(0);
  c.blocks.push(...first);
  c.empty(1);
  out.back = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 210) * 1000, ...OPTS });
  out.backEvents = (await store.listEvents()).map((e) => [e.family, e.state, e.superseded_at ?? null]);
  out.fedBack = await protocolEventsForAlerts(store);
  out.fedBackAgain = await protocolEventsForAlerts(store);
  // The fork wins again, so the rest of the scenario is unchanged.
  c.blocks.splice(0, c.blocks.length, ...forked);
  c.empty(3);
  out.forward = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 220) * 1000, ...OPTS });
  // A head fault: coverage records it, cursor unchanged.
  c.faults.head = true;
  out.run3 = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 300) * 1000, ...OPTS });
  out.cov = await protocolCoverage(store, "aave-v3", DEPLOY);
  out.cursor3 = await store.getCursor("dep:aave-pool");
  out.events = await store.listEvents();
  out.runs = await store.listRuns();
  return out;
}

const mem = await scenario(createMemoryControlEventStore());
const { db, store } = await d1Store();
const d1 = await scenario(store);

for (const k of Object.keys(mem)) check(`conformance: ${k} is identical on the memory and D1 stores`, same(mem[k], d1[k]), { memory: mem[k], d1: d1[k] });

check("D1: the first run stores three events and hands each to a consumer exactly once",
  d1.run1.new_events === 3 && d1.fed1.length === 3 && d1.fed1b.length === 0, { run1: d1.run1, fed1b: d1.fed1b });
{
  const storedRun = (await store.listRuns())[0];
  check("D1: the stored run's delay_ms deep-equals the run summary's delay_ms",
    storedRun !== undefined && isDeepStrictEqual(storedRun.delay_ms, d1.run1.delay_ms), { stored: storedRun?.delay_ms, summary: d1.run1.delay_ms });
}
check("D1: a replay over the same blocks writes nothing and counts every log as a duplicate",
  d1.replay.new_events === 0 && d1.replay.duplicates === 3, d1.replay);
check("D1: a reorg supersedes the two removed events, keeps their rows, and hands over only the new pause",
  d1.run2.superseded === 2 && d1.events.filter((e) => e.state === "superseded_by_reorg").length === 2 &&
  d1.fed2.length === 1 && d1.fed2[0].kind === "pause", { run2: d1.run2, fed2: d1.fed2 });
check("D1: when a removed block returns, its events are observed again and every consumer gets them once more",
  d1.back.restored === 2 && d1.back.new_events === 0 && d1.backEvents.filter(([, s]) => s === "observed").length === 3 && d1.backEvents.every(([, s, at]) => (s === "observed") === (at === null))
  && d1.fedBack.map((e) => e.kind).sort().join() === "admin_change,role_change" && d1.fedBackAgain.length === 0, { back: d1.back, events: d1.backEvents, fed: d1.fedBack });
check("D1: and superseded again when the fork wins", d1.forward.superseded === 2 && d1.forward.restored === 1 && d1.events.filter((e) => e.state === "superseded_by_reorg").length === 2, d1.forward);
check("D1: a consumer that never read sees only events still observed",
  d1.other.length === 2 && d1.other.every((e) => e.kind !== "role_change"), d1.other);
check("D1: a head fault is source_unavailable and leaves the cursor where it was",
  d1.run3.coverage["dep:aave-pool"] === "source_unavailable" && same(d1.cursor3, (await store.getCursor("dep:aave-pool"))) && d1.cov.state === "source_unavailable", d1.cov);

// Create-only rows: a second putEvent with the same key changes nothing.
{
  const e = (await store.listEvents())[0];
  const again = await store.putEvent({ ...e, family: "tampered", envelope: { ...e.envelope, block_number: 999 } });
  const after = (await store.listEvents())[0];
  check("D1: putEvent on an existing key returns false and leaves the stored row untouched", again === false && same(after, e), after);
}

// Two runs racing for one consumer cannot both take the same events.
{
  const { store: s } = await d1Store();
  const c = chain();
  c.empty(1);
  c.add([ev("Paused(address)")]);
  c.add([ev("Unpaused(address)")]);
  await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store: s, now: (T0 + 100) * 1000, ...OPTS });
  const [a, b] = await Promise.all([s.takeNew("alert-scan"), s.takeNew("alert-scan")]);
  check("D1: two concurrent hand-offs to one consumer deliver each event once in total",
    a.length + b.length === 2 && new Set([...a, ...b].map((e) => e.key)).size === 2, { a: a.length, b: b.length });
}

// The schema is idempotent (IF NOT EXISTS) and constrains states.
{
  await db.exec(CONTROL_EVENTS_SCHEMA);
  let threw = false;
  try { await db.prepare("UPDATE control_events SET state = 'deleted' WHERE seq = 1").run(); } catch { threw = true; }
  check("schema: re-applying is a no-op, and an unknown event state is refused by CHECK", threw);
}

// ---- migration 0043 is CONTROL_EVENTS_SCHEMA, unchanged ----
{
  const master = (sql) => {
    const x = new DatabaseSync(":memory:");
    x.exec(sql);
    return x.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r }));
  };
  const file = readFileSync(path.join(MIGRATIONS, "0043_control_events.sql"), "utf8");
  const fromFile = master(file), fromLib = master(CONTROL_EVENTS_SCHEMA);
  check("0043: the migration file creates exactly CONTROL_EVENTS_SCHEMA (same tables, columns, constraints and index)",
    fromFile.length === 6 && isDeepStrictEqual(fromFile, fromLib), { file: fromFile.map((r) => r.name), lib: fromLib.map((r) => r.name) });
  check("0043: the real migrations create all five control-event tables", (await missingControlEventTables(new D1(MIGRATIONS))).length === 0);
  const strip = (t) => t.replace(/--[^\n]*\n/g, "").trim();
  check("0043: the file body is the schema text itself, not a re-typed copy", strip(file) === CONTROL_EVENTS_SCHEMA.trim());
}

// ---- scheduled job: inert unless every precondition holds ----
{
  const ON = { CONTROL_EVENTS_ENABLED: "1" };
  const touched = [];
  const spyDb = { prepare(sql) { touched.push(sql); throw new Error("must not be read"); } };
  const off = await runControlEventCollection({ HEALTH_DB: spyDb }, { deployments: DEPLOY });
  check("job: off by default (no flag): skipped `disabled`, and the database is never touched",
    off.outcome === "skipped" && off.skipped === "disabled" && off.ok === true && touched.length === 0, off);
  const offExplicit = await runControlEventCollection({ CONTROL_EVENTS_ENABLED: "true", HEALTH_DB: spyDb }, { deployments: DEPLOY });
  check("job: only the exact value \"1\" enables it (\"true\" stays disabled)", offExplicit.skipped === "disabled" && touched.length === 0, offExplicit);
  const none = await runControlEventCollection({ ...ON, HEALTH_DB: spyDb }, {});
  const emptyCat = await runControlEventCollection({ ...ON, HEALTH_DB: spyDb }, { deployments: [] });
  check("job: no catalogue (missing or empty) is skipped `no_catalogue` before any read",
    none.skipped === "no_catalogue" && emptyCat.skipped === "no_catalogue" && touched.length === 0, { none, emptyCat });
  const bad = [
    { id: "dep:a", protocol: "p", chain_id: 1, address: PROXY, start_block: 1 },
    { id: "dep:a", protocol: "p", chain_id: 1, address: PROXY, start_block: 1 },
    { id: "dep:b", protocol: "", chain_id: 0, address: "0x12", start_block: -1 },
    null,
  ];
  const inv = await runControlEventCollection({ ...ON, HEALTH_DB: spyDb }, { deployments: bad });
  check("job: a malformed catalogue is skipped `invalid_catalogue` with every problem named",
    inv.skipped === "invalid_catalogue" && touched.length === 0 && ["duplicate dep:a", "protocol: missing", "chain_id", "address", "start_block", "not an object"].every((w) => inv.problems.some((p) => p.includes(w))), inv);
  const unset = await runControlEventCollection({ ...ON, HEALTH_DB: spyDb }, { deployments: catalogueFromEnv({}) });
  const junk = await runControlEventCollection({ ...ON, HEALTH_DB: spyDb }, { deployments: catalogueFromEnv({ CONTROL_EVENTS_CATALOGUE: "{not json" }) });
  check("job: catalogueFromEnv: unset is no_catalogue, unreadable text is invalid_catalogue, a JSON array parses",
    unset.skipped === "no_catalogue" && junk.skipped === "invalid_catalogue" && touched.length === 0
    && isDeepStrictEqual(catalogueFromEnv({ CONTROL_EVENTS_CATALOGUE: JSON.stringify(DEPLOY) }), DEPLOY) && catalogueFromEnv({ CONTROL_EVENTS_CATALOGUE: "  " }) === null, { unset, junk });
  check("job: catalogueProblems accepts the fixture catalogue and refuses a non-array", catalogueProblems(DEPLOY).length === 0 && catalogueProblems({}).length === 1);
  const nobind = await runControlEventCollection(ON, { deployments: DEPLOY });
  check("job: no D1 binding is skipped `no_binding`", nobind.skipped === "no_binding", nobind);
  const emptyDir = mkdtempSync(path.join(tmpdir(), "ce-nomig-"));
  try {
    const bare = new D1(emptyDir);
    const nomig = await runControlEventCollection({ ...ON, HEALTH_DB: bare }, { deployments: DEPLOY, adapterFor: () => chain().adapter });
    check("job: before 0043 is applied it is skipped `migration_not_applied`, naming all five tables, and writes nothing",
      nomig.skipped === "migration_not_applied" && isDeepStrictEqual(nomig.missing, [...CONTROL_EVENTS_TABLES]) && (await missingControlEventTables(bare)).length === 5, nomig);
    const partial = new D1(MIGRATIONS);
    await partial.exec("DROP TABLE control_event_consumers");
    const part = await runControlEventCollection({ ...ON, HEALTH_DB: partial }, { deployments: DEPLOY });
    check("job: a partly applied schema names the missing table", part.skipped === "migration_not_applied" && isDeepStrictEqual(part.missing, ["control_event_consumers"]), part);
  } finally { rmSync(emptyDir, { recursive: true, force: true }); }
  check("job: every skip reason is one of SKIP_REASONS", [off, none, inv, nobind].every((r) => SKIP_REASONS.includes(r.skipped)));

  // Runs: the same collection as the library, persisted in the 0043 tables.
  const c = chain();
  c.empty(1);
  c.add([ev("Upgraded(address)", PROXY, [word(OTHER)])]);
  c.add([ev("Paused(address)")]);
  const jdb = new D1(MIGRATIONS);
  const cat = [...DEPLOY, { id: "dep:op-pool", protocol: "aave-v3", chain_id: 10, address: OTHER, start_block: 0 }];
  const adapterFor = (id) => (id === 1 ? c.adapter : null);
  const r1 = await runControlEventCollection({ ...ON, HEALTH_DB: jdb }, { deployments: cat, adapterFor, now: (T0 + 100) * 1000, ...OPTS });
  const rows = (await jdb.prepare("SELECT event_key, family, state FROM control_events ORDER BY seq").all()).results;
  check("job: enabled with a catalogue and the migration, it collects into D1 (outcome ok, 2 events stored)",
    r1.outcome === "ok" && r1.ok && r1.new_events === 2 && rows.length === 2 && rows.map((r) => r.family).join() === "implementation_change,pause", { r1, rows });
  const cov = await d1ControlEventStore(jdb).getCoverage("dep:op-pool");
  check("job: a chain with no log source is not read; its deployment is recorded not_monitored / no_log_source",
    cov && cov.state === "not_monitored" && cov.reason === "no_log_source" && r1.chains.find((x) => x.chain_id === 10).log_source === false, cov);
  const runRows = (await jdb.prepare("SELECT COUNT(*) AS n FROM control_event_runs").first()).n;
  check("job: one control_event_runs row per chain per pass", runRows === 2, { runRows });
  const r2 = await runControlEventCollection({ ...ON, HEALTH_DB: jdb }, { deployments: cat, adapterFor, now: (T0 + 110) * 1000, ...OPTS });
  const after = (await jdb.prepare("SELECT COUNT(*) AS n FROM control_events").first()).n;
  check("job: a second pass over the same chain adds nothing (create-only)", r2.outcome === "ok" && r2.new_events === 0 && after === 2, { r2, after });
  const libStore = createMemoryControlEventStore();
  const lib = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store: libStore, now: (T0 + 100) * 1000, ...OPTS });
  check("job: chain 1's run equals the library's own collection over the same chain", isDeepStrictEqual(r1.chains.find((x) => x.chain_id === 1).run, lib), { job: r1.chains[0].run, lib });

  // Failures are returned, never thrown into the scheduler.
  const boom = async () => { throw new Error("rpc exploded"); };
  const allFail = await runControlEventCollection({ ...ON, HEALTH_DB: new D1(MIGRATIONS) }, { deployments: cat, adapterFor, collect: boom });
  let mixed;
  let n = 0;
  const once = async (a) => { if (n++ === 0) throw new Error("first chain fails"); return collectControlEvents(a); };
  mixed = await runControlEventCollection({ ...ON, HEALTH_DB: new D1(MIGRATIONS) }, { deployments: cat, adapterFor, collect: once, ...OPTS });
  check("job: a collector error is returned as outcome failed (all chains) or partial (some), never thrown",
    allFail.outcome === "failed" && !allFail.ok && allFail.chains.every((x) => x.error === "rpc exploded") && mixed.outcome === "partial" && mixed.chains.filter((x) => x.error).length === 1, { allFail, mixed });
  const throwingFor = await runControlEventCollection({ ...ON, HEALTH_DB: new D1(MIGRATIONS) }, { deployments: DEPLOY, adapterFor: () => { throw new Error("no"); }, ...OPTS });
  check("job: an adapter factory that throws counts as no log source", throwingFor.outcome === "ok" && throwingFor.chains[0].log_source === false, throwingFor);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\ncontrol-events-d1: ${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
