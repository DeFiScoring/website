// The scheduled control-event collector reading through the chain reader
// (#508, #212): the job, the reader, its HTTPS adapter and the tables of the
// real migrations, against simulated chains. Offline and synthetic.
//   node --no-warnings test/control-events-schedule.mjs
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { D1 } from "./d1.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";
import { approvedRecord, bindingOf, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { TOPICS, topicOf } from "../worker/lib/control-events.js";
import { runScheduledControlEvents } from "../worker/lib/control-events-job.js";
import { PROTOCOLS } from "../worker/lib/protocols-data.js";
import { MORPHO_BLUE } from "../worker/lib/defi-protocols.js";
import { catalogue } from "../scripts/control-event-catalogue.mjs";
import { outcomeOf } from "../worker/lib/jobs.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => {
  total++; if (ok) pass++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`);
};

const NETWORKS = [["ethereum", 1], ["base", 8453]];
const POOL = "0x" + "11".repeat(20), VAULT = "0x" + "22".repeat(20);
const UPGRADED = topicOf("Upgraded(address)"), PAUSED = topicOf("Paused(address)");
const TRANSFER = "0x" + "dd".repeat(32); // a topic no family lists
const hex = (n) => "0x" + n.toString(16);

/** Two simulated chains, each behind two HTTPS endpoints, whose contracts emit the logs a test places. */
function world({ maxRange = null } = {}) {
  const chains = new Map(NETWORKS.map(([id, n]) => { const c = createChain({ seed: "control-" + id, networkId: "eip155:" + n }); c.advance(8); return [id, c]; }));
  const logs = new Map(), hits = [], down = new Set(), ends = new Map();
  const w = {
    chains, hits, down, maxRange,
    /** A log of `address` in the block that is now the head of the chain. */
    emit(id, address, topic) {
      const b = chains.get(id).head, list = logs.get(b.hash) || logs.set(b.hash, []).get(b.hash);
      list.push({ address, blockNumber: hex(b.number), blockHash: b.hash, logIndex: hex(list.length), topics: [topic], data: "0x" + "00".repeat(32), transactionHash: "0x" + "ab".repeat(32) });
    },
    async fetch(input, init) {
      const [label, id] = new URL(String(input?.url ?? input)).hostname.split("."), req = JSON.parse(init.body);
      hits.push({ id, label, method: req.method, topics: req.params?.[0]?.topics });
      const reply = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (down.has(id) || down.has(`${id}:${req.method}`)) return reply({}, 503);
      if (req.method !== "eth_getLogs") {
        if (!ends.has(id)) ends.set(id, createEndpoint(chains.get(id), { id }));
        return reply(handleRpc(ends.get(id), req));
      }
      const f = req.params[0], from = Number(f.fromBlock), to = Number(f.toBlock), result = [];
      if (w.maxRange && to - from + 1 > w.maxRange) return reply({ jsonrpc: "2.0", id: req.id, error: { code: -32005, message: "query returned more than 10000 results, block range too large" } });
      for (let n = from; n <= to; n++) result.push(...(logs.get(chains.get(id).blockByNumber(n)?.hash) || []).filter((l) => l.address === f.address && (w.ignoresTopics || !f.topics || f.topics[0].includes(l.topics[0]))));
      return reply({ jsonrpc: "2.0", id: req.id, result });
    },
  };
  return w;
}

const RECORD = approvedRecord({ family: "control_events" });
for (const row of RECORD.rows) if (row.family === "control_events" && NETWORKS.some(([id]) => id === row.chain)) Object.assign(row, { approved: true, uses: { ...row.uses, external_rpc: "publish" } });
const PROPOSED = structuredClone(RECORD); PROPOSED.status = "proposed"; PROPOSED.approval = null;

const DEPLOYMENTS = [
  { id: "dep:pool", protocol: "fixture-lender", chain_id: 1, address: POOL, start_block: 1 },
  { id: "dep:vault", protocol: "fixture-vaults", chain_id: 8453, address: VAULT, start_block: 1 },
];
const CAPABILITIES = ["latest_block", "state_at_block", "logs"];
const nodeUrls = Object.fromEntries(["fx-a", "fx-b"].flatMap((p) => NETWORKS.map(([id]) => [bindingOf(`${p}:${id}`), `https://${p}.${id}.test.invalid/`])));
const envOf = (db, extra = {}) => ({
  CONTROL_EVENTS_ENABLED: "1", CONTROL_EVENTS_CATALOGUE: JSON.stringify(DEPLOYMENTS), HEALTH_DB: db, ENVIRONMENT: "production",
  CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "control_events", CHAIN_READER_CHAINS: "ethereum,base", ...nodeUrls, ...extra,
});
const tick = (env, w, { record = RECORD } = {}) => runScheduledControlEvents(env, { readerOptions: { record, fetch: w.fetch, log: () => {} } });
const rows = async (db, sql) => (await db.prepare(sql).all()).results;
const events = (db) => rows(db, "SELECT deployment_id, family, state, block_number FROM control_events ORDER BY deployment_id, seq");
const coverage = async (db) => Object.fromEntries((await rows(db, "SELECT deployment_id, state, row_json FROM control_event_coverage")).map((r) => [r.deployment_id, { state: r.state, ...JSON.parse(r.row_json) }]));
const cursors = async (db) => Object.fromEntries((await rows(db, "SELECT deployment_id, cursor_json FROM control_event_cursors")).map((r) => [r.deployment_id, JSON.parse(r.cursor_json).block]));
const spied = (db) => { const seen = []; return { seen, prepare(sql) { seen.push(sql); return db.prepare(sql); } }; };
const fresh = (w, o = {}) => seedRegistry({ chains: w.chains, family: "control_events", capabilities: CAPABILITIES, ...o });

/* ---------- nothing is read until every condition holds ---------- */
{
  const w = world(), db = await fresh(w);
  const run = async (extra, o) => { const s = spied(db); w.hits.length = 0; const r = await tick(envOf(s, extra), w, o); return { r, sql: s.seen, requests: w.hits.length }; };
  const off = [];
  for (const v of [undefined, "0", "true", ""]) off.push(await run({ CONTROL_EVENTS_ENABLED: v }));
  check("the switch is off unless it is exactly \"1\": skipped as disabled, no database read and no request", off.every((x) => x.r.skipped === "disabled" && outcomeOf(x.r) === "skipped" && x.sql.length === 0 && x.requests === 0), off);
  const none = await run({ CONTROL_EVENTS_CATALOGUE: undefined }), junk = await run({ CONTROL_EVENTS_CATALOGUE: "{" });
  check("no catalogue, or one that does not parse: skipped by name before the reader is opened", none.r.skipped === "no_catalogue" && junk.r.skipped === "invalid_catalogue" && [none, junk].every((x) => x.sql.length === 0 && x.requests === 0), { none, junk });
  const bare = new D1("./migrations"); bare.db.exec("DROP TABLE control_event_cursors");
  const s = spied(bare), missing = await tick(envOf(s), w);
  check("a missing table: skipped as migration_not_applied, without an exception and without reading the node registry", missing.skipped === "migration_not_applied" && missing.missing.join() === "control_event_cursors" && s.seen.length === 1 && w.hits.length === 0, { missing, sql: s.seen });

  const offs = [];
  for (const [extra, why] of [[{ CHAIN_READER_MODE: undefined }, "flag_off"], [{ CHAIN_READER_FAMILIES: "lending" }, "family_not_listed"], [{ CHAIN_READER_CHAINS: undefined }, "no_chain_listed"], [{ ENVIRONMENT: undefined }, "environment_unset"]]) offs.push({ why, ...(await run(extra)) });
  check("the chain reader is off: skipped as reader_off with the reader's own reason, no request", offs.every((x) => x.r.skipped === "reader_off" && x.r.reader === x.why && x.requests === 0), offs);
  const today = await runScheduledControlEvents(envOf(db), { readerOptions: { fetch: w.fetch, log: () => {} } });
  check("with the committed record a third-party node is no source: nothing is asked and nothing counts as monitored",
    w.hits.length === 0 && (today.skipped === "reader_off" || Object.values(await coverage(db)).every((c) => c.state === "not_monitored" && c.reason === "no_log_source")), today);
  check("none of this stored an event or moved a cursor", (await events(db)).length === 0 && Object.keys(await cursors(db)).length === 0);
}
{
  const w = world(), db = await fresh(w); w.emit("ethereum", POOL, PAUSED);
  const r = await tick(envOf(db), w, { record: PROPOSED });
  check("a source in shadow is not asked: the deployments read not_monitored (no_log_source), never monitored without events",
    r.outcome === "ok" && w.hits.length === 0 && Object.values(await coverage(db)).every((c) => c.state === "not_monitored" && c.reason === "no_log_source") && (await events(db)).length === 0, { r, cov: await coverage(db) });
  const unpublished = await fresh(w, { publish: false }), r2 = await tick(envOf(unpublished), w);
  check("no routing revision for logs: the same", r2.chains.every((c) => c.log_source === false) && w.hits.length === 0, r2);
  const one = await fresh(w), r3 = await tick(envOf(one, { CHAIN_READER_CHAINS: "ethereum" }), w), cov = await coverage(one);
  check("a chain that is not listed is not_monitored while the listed one is read", r3.outcome === "ok" && cov["dep:pool"].state === "monitored" && cov["dep:vault"].reason === "no_log_source" && w.hits.every((h) => h.id === "ethereum"), { r3, cov });
}

{
  const committed = JSON.parse(readFileSync(new URL("../docs/decisions/rating-source-modes.json", import.meta.url), "utf8"));
  const w = world(), db = await fresh(w, { owner: "designated_owner" }); // fx-a is a third party, fx-b a node of the owner
  w.emit("ethereum", POOL, PAUSED); w.emit("base", VAULT, PAUSED);
  const r = await tick(envOf(db), w, { record: committed }), cov = await coverage(db);
  check("with the committed record only the owner's node is asked, and only on Ethereum", r.new_events === 1 && cov["dep:pool"].state === "monitored" && cov["dep:vault"].state === "not_monitored" && w.hits.length > 0 && w.hits.every((h) => h.label === "fx-b" && h.id === "ethereum"), { r, hits: w.hits.map((h) => h.label + h.id) });
  w.down.add("ethereum"); w.hits.length = 0;
  const gone = await tick(envOf(db), w, { record: committed });
  check("when the owner's node is down no other source fills in: source_unavailable", gone.ok === false && (await coverage(db))["dep:pool"].state === "source_unavailable" && w.hits.every((h) => h.label === "fx-b"), gone);
}

/* ---------- it collects, once ---------- */
{
  const w = world(), db = await fresh(w), env = envOf(db);
  w.emit("ethereum", POOL, UPGRADED); w.emit("ethereum", POOL, TRANSFER); w.chains.get("ethereum").advance(1);
  w.emit("base", VAULT, PAUSED);
  const r1 = await tick(env, w), e1 = await events(db);
  check("two chains, one control event each: both stored, both deployments monitored, outcome ok",
    r1.outcome === "ok" && r1.new_events === 2 && e1.map((e) => `${e.deployment_id}/${e.family}`).join() === "dep:pool/implementation_change,dep:vault/pause" && Object.values(await coverage(db)).every((c) => c.state === "monitored"), { r1, e1 });
  const sources = (await rows(db, "SELECT envelope_json FROM control_events ORDER BY deployment_id")).map((r) => JSON.parse(r.envelope_json));
  check("each event names the endpoint, block and block hash it was read from", sources.map((e) => e.source_id).join() === "fx-a:ethereum,fx-a:base" && sources.every((e) => w.chains.get(e.chain_id === 1 ? "ethereum" : "base").blockByNumber(e.block_number).hash === e.block_hash), sources);
  check("all reads of a chain go to one endpoint", w.hits.length > 0 && w.hits.every((h) => h.label === "fx-a"), w.hits);
  const again = await tick(env, w);
  check("a second run finds nothing new", again.outcome === "ok" && again.new_events === 0 && JSON.stringify(await events(db)) === JSON.stringify(e1), again);

  const eth = w.chains.get("ethereum");
  eth.advance(1); w.emit("ethereum", POOL, PAUSED); await tick(env, w);
  const gone = eth.head.number; eth.reorg(1); eth.advance(1);
  const r3 = await tick(env, w), after = await events(db);
  check("a block that the chain replaced: its event is kept, marked superseded_by_reorg", r3.outcome === "ok" && after.filter((e) => e.state === "superseded_by_reorg").map((e) => e.block_number).join() === String(gone) && after.length === 3, after);
}

/* ---------- a source that does not answer is never "no events" ---------- */
{
  const w = world(), db = await fresh(w), env = envOf(db);
  await tick(env, w);
  const before = await cursors(db);
  for (const id of ["ethereum", "base"]) { w.chains.get(id).advance(2); w.emit(id, id === "base" ? VAULT : POOL, PAUSED); }
  const seen = [];
  for (const fault of ["ethereum", "ethereum:eth_getLogs"]) {
    w.down.clear(); w.down.add(fault);
    const r = await tick(env, w), cov = (await coverage(db))["dep:pool"], at = await cursors(db);
    seen.push({ fault, outcome: r.outcome, ok: r.ok, state: cov.state, reason: cov.reason, moved: at["dep:pool"] !== before["dep:pool"] });
  }
  check("the source of one chain is down, or only its logs: source_unavailable with a reason, the cursor stays, and the run is recorded as partial",
    seen.every((x) => x.outcome === "partial" && !x.ok && x.state === "source_unavailable" && x.reason && !x.moved), seen);
  check("the other chain is still collected in the same run", (await events(db)).map((e) => e.deployment_id).join() === "dep:vault" && (await coverage(db))["dep:vault"].state === "monitored", await events(db));
  w.down.add("base");
  w.down.add("ethereum");
  const all = await tick(env, w);
  check("no source answers: the run is recorded as failed, not as ok", all.outcome === "failed" && all.ok === false && outcomeOf(all) === "failed", all);
  w.down.clear();
  const back = await tick(env, w);
  check("when the source is back, the event it missed is collected", back.outcome === "ok" && (await events(db)).map((e) => e.deployment_id).join() === "dep:pool,dep:vault", back);
}
{
  const w = world({ maxRange: 3 }), db = await fresh(w);
  w.emit("ethereum", POOL, PAUSED);
  const r = await tick(envOf(db), w);
  check("a source that takes only 3 blocks at a time is asked for fewer blocks, and the deployment is still read to the head", r.outcome === "ok" && r.new_events === 1 && (await coverage(db))["dep:pool"].state === "monitored", { r, cov: await coverage(db) });
}

/* ---------- only control events are asked for ---------- */
{
  const w = world(), db = await fresh(w), eth = w.chains.get("ethereum");
  for (let i = 0; i < 20; i++) { w.emit("ethereum", POOL, TRANSFER); eth.advance(1); }
  w.emit("ethereum", POOL, PAUSED);
  const r = await tick(envOf(db, { CHAIN_READER_CHAINS: "ethereum" }), w), asked = w.hits.filter((h) => h.method === "eth_getLogs"), n = w.hits.length;
  check("a busy contract: the node is asked for the listed events only, and no block of another event is read",
    r.new_events === 1 && asked.length === 1 && asked[0].topics[0].length === Object.keys(TOPICS).length && n < 12, { r, n, asked });
  const w2 = world(), db2 = await fresh(w2); w2.ignoresTopics = true; w2.emit("ethereum", POOL, TRANSFER);
  await tick(envOf(db2), w2);
  const cov = (await coverage(db2))["dep:pool"];
  check("a node that ignores the filter is not believed: source_unavailable, not monitored", cov.state === "source_unavailable" && cov.reason === "logs:malformed", cov);
}

/* ---------- the deployments the owner chose ---------- */
{
  const chosen = JSON.parse(readFileSync(new URL("../docs/decisions/control-event-deployments.json", import.meta.url), "utf8")), list = chosen.deployments;
  const at = (id) => list.find((d) => d.id === id)?.address.toLowerCase();
  check("chosen: Aave V3 and Morpho on Ethereum only, under the names alert rules use, each contract once and with a source",
    [...new Set(list.map((d) => d.protocol))].join() === "aave-v3,morpho-blue" && list.every((d) => d.chain_id === 1 && PROTOCOLS.some((p) => p.slug === d.protocol) && chosen.sources[d.source]) && new Set(list.map((d) => d.address.toLowerCase())).size === list.length, list);
  check("chosen: the pool and Morpho have the addresses the product already reads",
    at("aave-v3:ethereum:pool") === PROTOCOLS.find((p) => p.slug === "aave-v3").contracts.find((c) => c.chain_id === 1).address && at("morpho-blue:ethereum:morpho") === MORPHO_BLUE.ethereum.toLowerCase());
  check("chosen: every control event these contracts publish is one the collector knows", list.every((d) => d.emits.length && d.emits.every((s) => TOPICS[topicOf(s)]?.signature === s)), list.flatMap((d) => d.emits.filter((s) => !TOPICS[topicOf(s)])));

  const w = world(), db = await fresh(w), eth = w.chains.get("ethereum");
  for (const d of list) for (const s of d.emits) { eth.advance(1); w.emit("ethereum", d.address.toLowerCase(), topicOf(s)); }
  const r = await tick(envOf(db, { CONTROL_EVENTS_CATALOGUE: JSON.stringify(catalogue(chosen, 1)) }), w), got = await events(db), cov = await coverage(db);
  check("chosen: one of each event is collected from each contract, and all six are monitored",
    r.outcome === "ok" && got.length === list.reduce((n, d) => n + d.emits.length, 0) && list.every((d) => got.filter((e) => e.deployment_id === d.id).length === d.emits.length && cov[d.id].state === "monitored"), { r, got });

  const cli = (...a) => spawnSync(process.execPath, ["scripts/control-event-catalogue.mjs", ...a], { encoding: "utf8" });
  const good = cli("--start-block", "5"), bad = [cli(), cli("--start-block"), cli("--start-block", "0"), cli("--start-block", "-1"), cli("--start-block", "latest")];
  check("the script prints the list with the first block it is given, and refuses to choose one",
    good.status === 0 && JSON.parse(good.stdout).length === list.length && JSON.parse(good.stdout).every((d) => d.start_block === 5) && bad.every((b) => b.status === 2 && !b.stdout), { good: good.stderr, bad: bad.map((b) => b.status) });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
