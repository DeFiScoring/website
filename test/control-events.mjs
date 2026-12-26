// Protocol control-event collector (#508). Offline: a synthetic chain served
// through the #205 adapter operations (getHead, getBlock, getLogs), with
// reorganisation and fault injection. No live call.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  collectControlEvents, createMemoryControlEventStore, protocolEventsForAlerts, protocolCoverage,
  FAMILIES, TOPICS, topicOf, EVENT_CLASS, COVERAGE_STATES, CONTROL_EVENTS_VERSION,
} from "../worker/lib/control-events.js";
import { validateEnvelope } from "../worker/lib/evidence.js";
import { evaluateRule, formatAlertText } from "../worker/lib/alerts.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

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

/* ---------- topics ---------- */
check("topics: each family's signatures hash to their keccak topic (Upgraded = 0xbc7c…2d3b)",
  TOPICS["0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b"]?.family === "implementation_change" &&
  Object.values(FAMILIES).every((f) => f.signatures.every((s) => TOPICS[topicOf(s)])), Object.keys(TOPICS).length);

/* ---------- implementation change, role grant, pause then unpause ---------- */
{
  const c = chain();
  c.empty(1);
  c.add([ev("Upgraded(address)", PROXY, [word(OTHER)])]);
  c.empty(2);
  c.add([ev("RoleGranted(bytes32,address,address)", PROXY, [h32("RISK_ADMIN"), word(OTHER), word(PROXY)])]);
  c.add([ev("Paused(address)")]);
  c.add([ev("Unpaused(address)"), { address: PROXY, topics: [h32("Transfer(address,address,uint256)")], data: "0x" }]);
  c.add([ev("Upgraded(address)", OTHER)]); // another contract's log, not this deployment's
  const store = createMemoryControlEventStore();
  const now = (T0 + 200) * 1000;
  const run = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now, ...OPTS });
  const evs = await store.listEvents();
  check("fixtures: implementation change, role grant, pause and unpause yield exactly one observation each",
    evs.map((e) => `${e.family}:${e.envelope.value.event}`).join() === "implementation_change:Upgraded,role_change:RoleGranted,pause:Paused,pause:Unpaused" && run.new_events === 4, evs.map((e) => e.family));
  const up = evs[0].envelope;
  check("each observation carries block reference, source and as-of, as a valid #194 envelope (chain_state / event_log)",
    up.block_number === 1 && up.block_hash === c.blocks[1].hash && up.source_id === "node:fixture" && up.observed_at === new Date((T0 + 12) * 1000).toISOString() &&
    up.value.tx_hash === c.blocks[1].logs[0].transactionHash && validateEnvelope(up).result !== "rejected" && evs.every((e) => validateEnvelope(e.envelope).result !== "rejected"),
    { up, v: validateEnvelope(up) });
  check("every observation is classed observed_event, never anomaly, threat or incident",
    evs.every((e) => e.envelope.value.class === EVENT_CLASS && !/exploit|attack|incident|threat|anomal/i.test(JSON.stringify(e))), evs.map((e) => e.envelope.value.class));
  check("unclassified logs (a Transfer) are counted, not stored", run.unclassified_logs === 1, run);
  check("coverage: monitored, at the head; per-run delay recorded",
    (await store.getCoverage("dep:aave-pool")).state === "monitored" && run.coverage["dep:aave-pool"] === "monitored" &&
    run.delay_ms.count === 4 && run.delay_ms.max === now - (T0 + 12) * 1000 && store.runs.length === 1 && store.runs[0].version === CONTROL_EVENTS_VERSION, { run, cov: await store.getCoverage("dep:aave-pool") });
  const storedRun = (await store.listRuns())[0];
  check("the stored run's delay_ms deep-equals the run summary's delay_ms",
    isDeepStrictEqual(storedRun?.delay_ms, run.delay_ms), { stored: storedRun?.delay_ms, summary: run.delay_ms });

  // The existing evaluator fires once on the implementation change.
  const rule = { id: 1, kind: "protocol_event", wallet_address: "0x" + "ab".repeat(20), params: { protocol: "aave-v3", severity: "high" }, last_value: null };
  const first = evaluateRule(rule, { protocol_events: await protocolEventsForAlerts(store) });
  const second = evaluateRule(rule, { protocol_events: await protocolEventsForAlerts(store) });
  check("a protocol_event rule fires once through the existing evaluator, with the event's evidence reference",
    first.fire === true && first.reason === "protocol_event_implementation_change" && first.snapshot.events[0].evidence_ref === evs[0].key &&
    first.snapshot.events.every((e) => e.class === EVENT_CLASS) && second.fire === false, { first, second });
  const text = formatAlertText(rule, first);
  check("the alert produced is labelled an observed event with its evidence reference; it never says exploit, attack or incident",
    text.includes("observed_event") && text.includes(evs[0].key) && !/exploit|attack|incident/i.test(text), text);
  const medium = evaluateRule({ ...rule, params: { protocol: "aave-v3", severity: "medium" } }, { protocol_events: await protocolEventsForAlerts(store, "other-consumer") });
  check("each consumer gets each event once (a second consumer still sees all four)", medium.fire && medium.snapshot.events.length === 4, medium);

  // A run with nothing new writes nothing and stays monitored.
  const again = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: now + 1000, ...OPTS });
  check("a rerun at the same head adds no event (idempotent)", again.new_events === 0 && (await store.listEvents()).length === 4, again);
}

/* ---------- duplicate delivery ---------- */
{
  const c = chain();
  c.empty(1);
  c.add([ev("OwnershipTransferred(address,address)", PROXY, [word(PROXY), word(OTHER)])]);
  c.faults.dupe = true;
  const store = createMemoryControlEventStore();
  const r = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 100) * 1000, ...OPTS });
  check("the same log delivered twice yields one observation and one duplicate", r.new_events === 1 && r.duplicates === 1 && (await store.listEvents()).length === 1, r);
}

/* ---------- reorganisation ---------- */
{
  const c = chain();
  c.empty(1);
  c.add([]);
  c.add([ev("AdminChanged(address,address)", PROXY, [])]);       // block 2, reorged away below
  c.add([]);
  const store = createMemoryControlEventStore();
  await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 100) * 1000, ...OPTS });
  c.reorg(2, [[], [ev("Paused(address)")], []]);                  // block 2 empty, a pause at 3
  const r = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 200) * 1000, ...OPTS });
  const evs = await store.listEvents();
  const old = evs.find((e) => e.family === "admin_change"), neu = evs.find((e) => e.family === "pause");
  check("a log removed by a reorg is marked superseded_by_reorg and kept; the new branch's event is observed",
    r.superseded === 1 && old?.state === "superseded_by_reorg" && neu?.state === "observed" && neu.envelope.block_hash === c.blocks[3].hash, evs.map((e) => [e.family, e.state]));
  const fed = await protocolEventsForAlerts(store);
  check("…and the evaluator is fed only the observed event", fed.length === 1 && fed[0].kind === "pause", fed);
}

/* ---------- reorganisation deeper than the kept window ---------- */
{
  const c = chain();
  c.empty(12);
  const store = createMemoryControlEventStore();
  await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 300) * 1000, maxRange: 2, reorgWindow: 3, ...OPTS });
  const before = await store.getCursor("dep:aave-pool");
  c.reorg(2, Array.from({ length: 10 }, () => []));
  const r = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 400) * 1000, maxRange: 2, reorgWindow: 3, ...OPTS });
  check("a reorganisation below every kept hash, once the window has dropped some, is source_unavailable (reorg_deeper_than_window), cursor unchanged",
    before.truncated === true && r.coverage["dep:aave-pool"] === "source_unavailable" && (await store.getCoverage("dep:aave-pool")).reason === "reorg_deeper_than_window" &&
    (await store.getCursor("dep:aave-pool")).block === before.block, { before, r });
}

/* ---------- an adapter that throws, one contract listed twice, old coverage ---------- */
{
  const c = chain();
  c.empty(1);
  c.add([ev("Paused(address)")]);
  const store = createMemoryControlEventStore(), at = (T0 + 100) * 1000;
  const deps = [...DEPLOY, { id: "dep:other", protocol: "other", chain_id: 1, address: OTHER, start_block: 1 }];
  await collectControlEvents({ deployments: deps, adapter: c.adapter, store, now: at, ...OPTS });
  for (const op of ["getHead", "getBlock", "getLogs"]) {
    c.empty(1);
    let calls = 0;
    const broken = { ...c.adapter, [op]: async (q) => { if (calls++ === 0) throw new Error("socket"); return c.adapter[op](q); } };
    const r = await collectControlEvents({ deployments: deps, adapter: broken, store, now: at + 1000, ...OPTS });
    check(`a thrown ${op} is source_unavailable for that deployment, and the next one is still read`, r.coverage["dep:aave-pool"] === "source_unavailable" && r.coverage["dep:other"] === "monitored"
      && /:threw$/.test((await store.getCoverage("dep:aave-pool")).reason), r.coverage);
  }
  const twice = createMemoryControlEventStore();
  const r = await collectControlEvents({ deployments: [...DEPLOY, { ...DEPLOY[0], id: "dep:again", protocol: "other", address: PROXY.toUpperCase().replace("0X", "0x") }], adapter: c.adapter, store: twice, now: at, ...OPTS });
  check("one contract listed twice: the second entry says so, never monitored with no events", r.coverage["dep:again"] === "not_monitored" && (await twice.getCoverage("dep:again")).reason === "contract_listed_as:dep:aave-pool"
    && r.duplicates === 0 && r.new_events === 1 && (await protocolCoverage(twice, "other", [{ id: "dep:again", protocol: "other" }])).state === "not_monitored", r);
  const age = (o) => protocolCoverage(twice, "aave-v3", DEPLOY, o);
  const plain = await age(), fresh = await age({ now: at + 5000, max_age_ms: 5000 }), old = await age({ now: at + 5001, max_age_ms: 5000 });
  check("coverage says when it was checked, and past a stated age it is not monitored any more", plain.state === "monitored" && plain.checked_at === new Date(at).toISOString() && fresh.state === "monitored"
    && old.state === "source_unavailable" && old.reason === "coverage_stale" && (await twice.getCoverage("dep:aave-pool")).state === "monitored", { plain, fresh, old });
  let refused = false; try { await age({ max_age_ms: 0 }); } catch (e) { refused = e instanceof TypeError; }
  check("an age limit that is not a positive number is refused", refused);
}

/* ---------- provider failure mid-range ---------- */
{
  const c = chain();
  c.empty(1);
  for (let i = 0; i < 6; i++) c.add(i === 4 ? [ev("Paused(address)")] : []);
  const store = createMemoryControlEventStore();
  c.faults.logs = (from) => from >= 4;                              // the second range fails
  const r = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 100) * 1000, maxRange: 3, ...OPTS });
  const cur = await store.getCursor("dep:aave-pool");
  const cov = await store.getCoverage("dep:aave-pool");
  check("provider failure: the checkpoint stays at the last fully read range, coverage source_unavailable, never 'no events'",
    cur.block === 3 && cur.hash === c.blocks[3].hash && cov.state === "source_unavailable" && cov.reason === "logs:rate_limited" && r.new_events === 0, { cur, cov });
  c.faults.logs = () => true;
  const blocked = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 110) * 1000, maxRange: 3, ...OPTS });
  check("…a failure on the first range leaves the checkpoint unchanged", (await store.getCursor("dep:aave-pool")).block === 3 && blocked.coverage["dep:aave-pool"] === "source_unavailable");
  c.faults.logs = null;
  const rec = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 200) * 1000, maxRange: 3, ...OPTS });
  check("…and after recovery the missed event is collected once and coverage is monitored",
    rec.new_events === 1 && (await store.getCoverage("dep:aave-pool")).state === "monitored", rec);
  c.faults.head = true;
  const nohead = await collectControlEvents({ deployments: DEPLOY, adapter: c.adapter, store, now: (T0 + 300) * 1000, ...OPTS });
  check("a head read failure is source_unavailable, with the cursor reported", nohead.coverage["dep:aave-pool"] === "source_unavailable" && (await store.getCoverage("dep:aave-pool")).cursor_block === 6);
}

/* ---------- lagging and not monitored ---------- */
{
  const c = chain();
  c.empty(30);
  const store = createMemoryControlEventStore();
  const deps = [...DEPLOY, { id: "dep:comet", protocol: "compound-v3", chain_id: 1, address: OTHER, start_block: 1, monitored: false, reason: "no_event_source_registered" }];
  const r = await collectControlEvents({ deployments: deps, adapter: c.adapter, store, now: (T0 + 400) * 1000, maxRange: 5, maxRangesPerRun: 2, ...OPTS });
  check("a deployment behind the head after its per-run range cap is lagging, with the lag in blocks",
    r.coverage["dep:aave-pool"] === "lagging" && (await store.getCoverage("dep:aave-pool")).lag_blocks === 29 - 10, await store.getCoverage("dep:aave-pool"));
  const cov = await protocolCoverage(store, "compound-v3", deps);
  check("a rule on an unmonitored protocol reads not_monitored with a reason", cov.state === "not_monitored" && cov.reason === "no_event_source_registered", cov);
  const none = await protocolCoverage(store, "unknown-protocol", deps);
  check("a protocol with no catalogued deployment is not_monitored (no_deployment_in_catalog)", none.state === "not_monitored" && none.reason === "no_deployment_in_catalog", none);
  check("coverage vocabulary", COVERAGE_STATES.join() === "monitored,lagging,not_monitored,source_unavailable");
}

/* ---------- no real-time claim for this feed ---------- */
{
  const realtime = /real[- ]?time|instant|live (?:feed|monitoring)|as soon as|immediate/i;
  const texts = { doc: readFileSync(new URL("../docs/data-contracts/control-events.md", import.meta.url), "utf8"), mod: readFileSync(new URL("../worker/lib/control-events.js", import.meta.url), "utf8") };
  const flags = (l) => realtime.test(l) && !/not (?:be )?(?:called|described|claimed)|no .*claim|never/i.test(l);
  const claims = Object.entries(texts).flatMap(([k, t]) => t.split(/\n/).filter(flags).map((l) => `${k}: ${l.trim()}`));
  check("no copy describes this feed as real-time (a line that does fails this check)", claims.length === 0, claims);
  check("self-test: the same filter flags a synthetic line \"real-time protocol upgrade alerts\"",
    "real-time protocol upgrade alerts".split(/\n/).filter(flags).length === 1);
}

const failed = results.filter((r) => !r.ok);
console.log(`\ncontrol-events: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
