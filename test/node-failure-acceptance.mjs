// Nine ways a node can fail, run against simulated nodes (#215, #212, #208).
//
// Every failure runs in both modes of the chain reader and through two kinds
// of adapter: the in-process simulator and the production HTTPS adapter over a
// local JSON-RPC server. Three promises must hold each time:
//   on      a rating gets a right value from a named source, or the present path's
//   shadow  the present value comes back, whatever the reader does
//   both    an answer with a gap is never reported as complete
// Reorgs and duplicate events also run through the event follower.
//
// Everything here is synthetic. A pass shows the code, not a node: it admits no
// network, endpoint or source.
import * as iface from "../worker/lib/chain/interface.js";
import { chainReader } from "../worker/lib/chain/reader.js";
import { canonicalRows, createCheckpointer, logDataset } from "../worker/lib/chain/checkpoint.js";
import { DEFAULT_MAX_REVOCATION_AGE_MS as MAX_REVOCATION_AGE_MS } from "../worker/lib/chain/routing-policy.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { build205, fixturePolicy } from "./sim/production-path.mjs";
import { D1 } from "./d1.mjs";
import { approvedRecord, seedRegistry } from "./lib/chain-reader-registry.mjs";

const results = [], report = {};
const check = (failure, name, ok, detail) => {
  results.push(!!ok); (report[failure] ||= []).push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${failure}: ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1200)}`);
};

const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20), RIGHT = 500n, PRESENT = "0x" + "9".padStart(64, "0");
const FLAGS = { CHAIN_READER_FAMILIES: "lending", CHAIN_READER_CHAINS: "ethereum", ENVIRONMENT: "production" };
const KINDS = ["simulator_205", "https_rpc"];
const wordOf = (a) => a.slice(2).padStart(64, "0");
const isRight = (v) => /^0x[0-9a-f]{1,64}$/i.test(v || "") && BigInt(v) === RIGHT;
let seq = 0;

/** A chain with two endpoints of one kind, and a request against it. `present` is the answer of the present path. */
async function world(kind, mode, { tables = true, wrap = (a) => a, options = {} } = {}) {
  const chain = createChain({ seed: `node-failure-${++seq}`, networkId: "eip155:1" });
  chain.fund(A, 1n).mint(A, RIGHT).advance(4);
  const db = tables ? await seedRegistry({ chains: new Map([["ethereum", chain]]) }) : new D1("./migrations");
  if (!tables) db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE routing_active; DROP TABLE provider_endpoints");
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash }, ends = {}, adapters = {}, closing = [], lines = [];
  for (const p of ["fx-a", "fx-b"]) {
    const id = `${p}:ethereum`;
    ends[p] = createEndpoint(chain, { id });
    const built = await build205({ kind, endpoint: ends[p], expected, readClass: "interactive" });
    adapters[id] = wrap(built.adapter, p); closing.push(built.close);
  }
  const reader = await chainReader({ ...FLAGS, CHAIN_READER_MODE: mode, HEALTH_DB: db }, { family: "lending", record: approvedRecord(), log: (l) => lines.push(l), buildAdapter: (e) => adapters[e.id], ...options });
  const call = { to: chain.token.address, data: "0x70a08231" + wordOf(A) };
  const present = async (served) => { served?.("legacy_etherscan"); return PRESENT; };
  return {
    chain, ends, reader, lines, call,
    ask: () => (reader.mode === "off" ? present() : reader.call("ethereum", call.to, call.data, present)),
    askMany: (n) => (reader.mode === "off" ? null : reader.callMany("ethereum", Array(n).fill(call), async (served) => { served("legacy_etherscan"); return Array(n).fill(PRESENT); })),
    trace: () => (reader.mode === "off" ? null : reader.trace().ethereum),
    async end() { if (reader.mode !== "off") await reader.settle(); for (const c of closing) await c(); },
  };
}

/**
 * break(w) runs after one good read. `standby`: the second endpoint must take
 * over with the right value; otherwise the present path answers with `reason`.
 */
const both = (w, cfg) => { w.ends["fx-a"].configure(cfg); w.ends["fx-b"].configure(cfg); };
const FAILURES = {
  "wrong chain identity, one node": { from: "start", break: (w) => w.ends["fx-a"].configure({ wrongNetwork: true }), standby: true },
  "wrong chain identity, both nodes": { from: "start", break: (w) => both(w, { wrongNetwork: true }), reason: "wrong_network" },
  "rate limit, one node": { from: "start", break: (w) => w.ends["fx-a"].configure({ errorRate: 1, errorKind: "rate_limited" }), standby: true },
  "rate limit, both nodes": { break: (w) => both(w, { errorRate: 1, errorKind: "rate_limited" }), reason: "rate_limited" },
  "reorg between two reads": { break: (w) => w.chain.reorg(2), reason: "block_replaced" },
  "nodes that disagree about the block": { break: (w) => { w.ends["fx-a"].disconnect(); w.ends["fx-b"].configure({ divergeFrom: 1, divergeDelta: "77" }); }, reason: "block_replaced" },
};

for (const kind of KINDS) {
  for (const [name, f] of Object.entries(FAILURES)) {
    const on = await world(kind, "on"), sh = await world(kind, "shadow");
    if (f.from !== "start") { const first = await on.ask(); if (!isRight(first)) check(name, `${kind}: the read before the failure is right`, false, first); }
    f.break(on); f.break(sh);
    const v = await on.ask(), t = on.trace();
    check(name, f.standby ? `on, ${kind}: the other node answers with the right value and is named` : `on, ${kind}: the present path answers and the reason is ${f.reason}`,
      f.standby ? isRight(v) && t.source.effective === "fx-b:ethereum" && t.read_status === "complete" : v === PRESENT && t.source.reason === f.reason && t.source.effective === "legacy_etherscan" && t.read_status === "mixed", [v, t]);
    const s = await sh.ask(); await sh.end(); await on.end();
    check(name, `shadow, ${kind}: the present value comes back and the comparison is logged`, s === PRESENT && sh.lines.some((l) => l.event === "chain_reader_shadow"), [s, sh.lines]);
  }

  /* ---------- stale revocation state ---------- */
  {
    const name = "stale revocation";
    for (const mode of ["on", "shadow"]) {
      let clock = 1_790_000_000_000;
      const w = await world(kind, mode, { options: { now: () => clock, limits: { totalMs: 10 * MAX_REVOCATION_AGE_MS } } });
      clock += MAX_REVOCATION_AGE_MS + 1;
      const v = await w.ask(), t = w.trace(); await w.end();
      check(name, `${mode}, ${kind}: once the list of revoked endpoints is too old, no node is asked and the present value stands`,
        v === PRESENT && Object.values(w.ends).every((e) => e.stats.requests === 0) && (mode === "on" ? t.source.reason === "registry_state_stale" : w.lines.some((l) => l.reason === "registry_state_stale")), [v, t, w.lines]);
    }
  }

  /* ---------- missing registry tables ---------- */
  for (const mode of ["on", "shadow"]) {
    const w = await world(kind, mode, { tables: false }), v = await w.ask(); await w.end();
    check("missing registry tables", `${mode}, ${kind}: the reader is off, says why, and asks no node`, w.reader.mode === "off" && w.reader.reason === "migration_not_applied" && v === PRESENT && Object.values(w.ends).every((e) => e.stats.requests === 0), w.reader);
  }

  /* ---------- incomplete batch ---------- */
  for (const mode of ["on", "shadow"]) {
    let n = 0;
    const lose = (a) => ({ ...a, callAt: async (q) => (++n % 3 ? a.callAt(q) : { ok: false, error: { code: "malformed", detail: "batch_shape" }, endpointId: a.id }) });
    const w = await world(kind, mode, { wrap: lose });
    const v = await w.askMany(5), t = w.trace(); await w.end();
    check("incomplete batch", `${mode}, ${kind}: one lost answer of five means that all five come from the present path`, v.length === 5 && v.every((x) => x === PRESENT) && (mode === "shadow" || (t.source.reason === "malformed" && t.block === null)), [v, t]);
  }

  /* ---------- index data a node does not have ---------- */
  {
    const w = await world(kind, "on"), out = [];
    for (const [op, req] of [["indexTokenHoldings", { address: A }], ["indexFirstTransaction", { address: A }], ["indexTransfers", { address: A }]]) out.push([op, await w.reader.read("ethereum", op, req)]);
    await w.end();
    check("index data unavailable", `${kind}: token lists, transfers and first transactions are refused with a reason, never answered as empty`, out.every(([, r]) => !r.ok && r.value === undefined && r.reason === "no_routable_endpoint"), out);
  }

  /* ---------- events: reorg, duplicates, replay ---------- */
  {
    const chain = createChain({ profile: "evm", seed: "node-failure-events" });
    chain.fund(A, 1000n).mint(A, 10_000n).advance(1);
    for (let i = 0; i < 12; i++) chain.transfer(A, B, BigInt(i + 1)).advance(1);
    chain.finalize(6);
    const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash }, policy = fixturePolicy("fx"), dataset = logDataset({ address: chain.token.address });
    const follow = async (id, wrap = (a) => a) => {
      const { adapter, close } = await build205({ kind, endpoint: createEndpoint(chain, { id }), expected, readClass: "interactive" });
      const cp = createCheckpointer({ chainId: "fx", policy, readClass: "interactive", sources: [{ id, adapter: wrap(adapter) }], expected, dataset });
      const run = async () => { let s; for (let i = 0; i < 60; i++) { s = await cp.round(); if (s.checkpoint?.hash === chain.head.hash || s.status === "halted") break; } return s; };
      return { cp, run, close, rows: () => canonicalRows(cp.store).join("\n") };
    };
    let doubled = 0;
    const plain = await follow("clean"), twice = await follow("double", (a) => ({ ...a, getLogs: async (q) => { const r = await a.getLogs(q); if (r.ok) doubled += r.value.length; return r.ok ? { ...r, value: [...r.value, ...r.value] } : r; } }));
    await plain.run(); await twice.run();
    check("duplicate events", `${kind}: a node that sends every event twice gives the same rows as one that sends each once`, doubled > 0 && plain.rows().length > 0 && plain.rows() === twice.rows() && plain.cp.store.applyCount === twice.cp.store.applyCount, [doubled, plain.cp.store.applyCount, twice.cp.store.applyCount]);
    const applied = plain.cp.store.applyCount, before = plain.rows();
    check("duplicate events", `${kind}: reading the same blocks again adds nothing`, (await plain.cp.reapply(1)) === 0 && plain.cp.store.applyCount === applied && plain.rows() === before);
    chain.reorg(2, [[{ type: "transfer", from: A, to: B, amount: 900n }], []]); chain.advance(1);
    const s = await plain.run(), kept = [...plain.cp.store.observations.values()];
    const fresh = await follow("fresh"); await fresh.run();
    check("reorg of followed events", `${kind}: the replaced events are set aside, and the rows equal those of a follower that never saw the old branch`, s.checkpoint.hash === chain.head.hash && plain.cp.store.orphaned.length > 0 && kept.every((o) => chain.isCanonical(o.blockHash)) && plain.rows() === fresh.rows(), s);
    for (const f of [plain, twice, fresh]) await f.close();
  }

  /* ---------- what one node alone cannot show ---------- */
  {
    const name = "a node that is wrong about a value";
    const on = await world(kind, "on"), sh = await world(kind, "shadow", { options: { random: () => 0.999 } });
    for (const w of [on, sh]) w.ends["fx-a"].configure({ divergeFrom: 1, divergeDelta: "77" });
    const v = await on.ask(); await sh.ask(); await sh.end(); await on.end();
    check(name, `${kind}: KNOWN LIMIT. \`on\` believes it and names it; only the comparison in shadow finds it`, BigInt(v) === RIGHT + 77n && on.trace().source.effective === "fx-a:ethereum" && sh.lines.some((l) => l.match === false), [v, on.trace(), sh.lines]);
  }
}

console.log("\nFailure                                 checks");
for (const [f, r] of Object.entries(report)) console.log(`${f.padEnd(40)}${r.filter(Boolean).length}/${r.length}`);
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} node failure checks passed (simulated nodes only)`);
process.exitCode = passed === results.length ? 0 : 1;
