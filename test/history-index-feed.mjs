// #1880 on #1879: the index fed by the real Chain History store, against what happened on an invented chain.
import { D1 } from "./d1.mjs";
import { BUDGETS, createHistoryStore, createReader as createHistory, independentDigest } from "../tools/history/store/index.js";
import { createReader } from "../tools/history/index-read.mjs";
import { appendBlocks, emptyManifest, skipTo } from "../tools/history/index-build.mjs";
import { bucketStore, followHistory, syncIndex } from "../tools/history/index-feed.mjs";
import * as W from "./fixtures/history-index-world.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)?.slice(0, 700)}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const code = async (p) => { try { await p; return "answered"; } catch (e) { return e.code ?? "crash: " + e.message; } };
const NOW = Date.parse("2027-01-02T12:00:00.000Z"), ME = { scope: "scope_a", entitlement: 1 }, WHO = W.USERS[1], ZERO = "0x" + "0".repeat(64);
const B = { ...BUDGETS, partition_blocks: 32, window_blocks: 8, windows_per_partition: 16 }, SMALL = { page_bytes: 1024, fanout: 3 };

/** A bucket with the two rules this code relies on: a conditional write and a ranged read. */
function bucket() {
  const m = new Map(), count = { writes: 0, whole: 0 };
  return { m, count,
    async put(k, v, o) { if (o?.onlyIf?.etagDoesNotMatch === "*" && m.has(k)) return null; count.writes++; m.set(k, Uint8Array.from(v)); return { key: k }; },
    async get(k, o) { const v = m.get(k); if (!v) return null; if (!o?.range) count.whole++; const part = o?.range ? v.slice(o.range.offset, o.range.offset + o.range.length) : v; return { arrayBuffer: async () => part.buffer }; },
    async list({ prefix }) { return { objects: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }; } };
}
const branchOf = (name, at, below = null) => { const w = W.createWorld({ plan: (n) => W.mixedPlan(n < at ? 1880 : 7)(n), branch: (n) => (n < at ? "main" : name) }); return below ?? w; };
const MAIN = branchOf("main", 0 + Infinity);

async function setup(start) {
  const lanes = { forward: [], backfill: [] }, queue = (l) => ({ send: async (b) => { lanes[l].push(structuredClone(b)); } }), journal = new Map();
  const x = { db: new D1(new URL("../tools/history/store", import.meta.url).pathname), history_r2: bucket(), index_r2: bucket(), saved: null, world: MAIN };
  x.s = createHistoryStore({ chain: "eip155:1", db: x.db, r2: x.history_r2, queues: { forward: queue("forward"), backfill: queue("backfill") }, clock: () => NOW, budgets: B,
    journal: { put: async (k, v) => { journal.set(k, v); }, delete: async (k) => { journal.delete(k); }, list: async () => [...journal] } });
  await x.s.start({ start_block: start, anchor_hash: start ? MAIN.bh(start - 1) : ZERO });
  x.lease = await x.s.acquire("forward", "ingest"); x.fill = await x.s.acquire("backfill", "fill");
  x.feed = async (world, from, to, generation, lease = x.lease) => { for (let a = from; a <= to;) { const b = Math.min(to, a - (a % 8) + 7); await x.s.ingest(lease, { generation, from: a, to: b, units: world.blocks(a, b) }); a = b + 1; } for (const l of Object.values(lanes)) await x.s.consume(l.splice(0).map((body) => ({ body, ack() {}, retry() { throw new Error("retry"); } }))); };
  x.final = (world, height, generation = null, lease = x.lease) => x.s.finalize(lease, { generation, height, hashAt: async (n) => world.bh(n) });
  x.publish = async (height) => { await x.final(x.world, height); await x.s.publish(x.lease); };
  x.backfill = async (from, to) => { const g = await x.s.openBackfill(x.fill, { from, to, anchor_hash: from ? MAIN.bh(from - 1) : ZERO }); await x.feed(MAIN, from, to, g.generation, x.fill); await x.final(MAIN, to, g.generation, x.fill); return () => x.s.attach(x.fill, { generation: g.generation, independentDigest: "" + digests.get(`${from}-${to}`) }); };
  x.rewind = async (world, ancestor, tip, final) => { const o = await x.s.openRewind(x.lease, { ancestor }); await x.feed(world, o.resume_from, tip, o.generation); await x.final(world, final, o.generation); const independent = await independentDigest(world.blocks(o.from, tip)); return async () => { await x.s.switchTo(x.lease, { generation: o.generation, independentDigest: independent }); x.world = world; }; };
  x.history = createHistory({ chain: "eip155:1", db: x.db, r2: x.history_r2, budgets: B });
  x.store = bucketStore(x.index_r2);
  x.sync = async (o = {}) => { const r = await syncIndex({ chain: "1", history: () => x.history, store: x.store, manifest: x.saved, options: SMALL, batch: 16, ...o }); x.saved = r.manifest; return r; };
  x.read = createReader({ store: x.store, current: followHistory({ history: (c) => (c === "1" ? x.history : null), load: async (c) => (c === "1" ? x.saved : null) }), secret: "fixture", clock: () => NOW });
  return x;
}
const digests = new Map(); for (const [a, b] of [[0, 31], [32, 63], [0, 63], [64, 127], [64, 95]]) digests.set(`${a}-${b}`, await independentDigest(MAIN.blocks(a, b)));
const all = async (x, q) => { const out = []; let cursor = q.cursor; for (let i = 0; i < 5000; i++) { const r = await x.read.transfers("1", ME, { address: WHO, limit: 50, ...q, cursor }); out.push(...r.data); cursor = r.page.next_cursor; if (!cursor) return out; } throw new Error("no end"); };
const key = (r) => [r.block_hash, r.transaction_hash, r.log_index, r.sub_index, r.kind, r.amount, r.token_id].join();
const truth = (world, from, to) => world.moves(from, to).filter((m) => m.from === WHO || m.to === WHO).map((m) => key({ block_hash: world.bh(m.block), transaction_hash: m.hash, log_index: m.log === null ? null : String(m.log), sub_index: String(m.sub), ...m }));
const flat = (l) => Object.entries(l).sort(([a], [b]) => (a < b ? -1 : 1)); // the store sorts the fields of a row
/** Everything the index says about `from..to` equals what happened. */
const right = async (x, world, from, to) => {
  const logs = []; let cursor; do { const r = await x.read.logs("1", ME, { addresses: [W.COIN], from, to, limit: 200, cursor }); logs.push(...r.data); cursor = r.page.next_cursor ?? undefined; } while (cursor);
  return same((await all(x, { from, to })).map(key), truth(world, from, to)) && same(logs.map(flat), world.logs(from, to).filter((l) => l.address === W.COIN).map(flat));
};

{
  const x = await setup(64); check("without published history nothing is indexed and nothing is served", (await x.sync()).state === "unavailable" && await code(x.read.transaction("1", W.hash("a"))) === "chain_not_supported");
  await x.feed(MAIN, 64, 127); await x.publish(111);
  const first = await x.sync({ max_blocks: 20 });
  check("a run stops at its budget and keeps what it has", first.state === "behind" && first.blocks === 20 && first.manifest.checkpoint.number === "83" && await right(x, MAIN, 64, 83), first.state);
  const rest = await x.sync();
  check("the next run goes on from there to the checkpoint, and not above it", rest.state === "current" && rest.blocks === 28 && x.saved.next === 112 && same(x.saved.checkpoint, { number: "111", hash: MAIN.bh(111) }) && await right(x, MAIN, 64, 111), rest.blocks);
  check("another run with nothing new reads no block", (await x.sync()).blocks === 0);
  const old = MAIN.txs(0, 31)[0], tip = MAIN.txs(112, 127)[0], cursor = (await x.read.transfers("1", ME, { address: WHO, from: 64, limit: 5 })).page.next_cursor;
  check("older history is a gap with its range, and an old transaction is not called absent", await code(x.read.transaction("1", old.hash)) === "history_unavailable" && same((await x.read.coverage("1")).methods[0].gaps, [{ from: "0", to: "63", reason: "not_ingested" }]));
  check("what is stored but not published is absent up to the checkpoint only", await code(x.read.transaction("1", tip.hash)) === "history_unavailable");

  const attach = await x.backfill(0, 31); await x.sync();
  check("a backfill that is not attached is not indexed", same((await x.read.coverage("1")).methods[0].gaps[0], { from: "0", to: "63", reason: "not_ingested" }));
  await attach(); await x.publish(127); const both = await x.sync({ max_blocks: 24 });
  check("new blocks come before older ones", both.state === "behind" && x.saved.next === 128 && same((await x.read.coverage("1")).methods[0].gaps, [{ from: "8", to: "63", reason: "not_ingested" }]), (await x.read.coverage("1")).methods[0]);
  await x.sync();
  check("the attached range is served beside the one that is still missing", same((await x.read.coverage("1")).methods[0].gaps, [{ from: "32", to: "63", reason: "not_ingested" }]) && await right(x, MAIN, 0, 31) && (await x.read.transaction("1", old.hash)).data.block_hash === old.block_hash);
  await (await x.backfill(32, 63))(); await x.sync();
  const none = await x.read.transaction("1", W.hash("nobody"));
  check("with everything there, all answers equal what happened and an unknown hash is a proven absence", await right(x, MAIN, 0, 127) && same(none.absence, { proven: true, searched: { from: "0", to: "127" } }) && x.saved.generation === "gen_1", none);
  const later = (await all(x, { from: 64, cursor })).map(key);
  check("a cursor from before all that goes on at the same place", same(later, truth(MAIN, 64, 111).slice(5)), later.length);
  const asked = createReader({ store: x.store, secret: "fixture", clock: () => NOW, current: followHistory({ load: async () => x.saved, history: () => ({ head: () => x.history.head() }) }) });
  check("a request asks the history for its head only", (await asked.transaction("1", old.hash)).data !== null);
  check("no answer read an index object whole", x.index_r2.count.whole === 0);
  const writes = x.index_r2.count.writes; x.saved = null; await x.sync();
  check("a rebuild from nothing gives the same answers", await right(x, MAIN, 0, 127) && x.index_r2.count.writes > writes);
}
{
  const x = await setup(0), fork = branchOf("fork", 50); await x.feed(MAIN, 0, 63); await x.publish(47); await x.sync();
  const ask = { address: WHO, limit: 5 }, cursor = (await x.read.transfers("1", ME, ask)).page.next_cursor;
  await (await x.rewind(fork, 49, 63, 47))();
  check("a fork above the checkpoint changes nothing for the index, and a cursor goes on", (await x.sync()).blocks === 0 && same((await all(x, { cursor })).map(key), truth(MAIN, 0, 47).slice(5)));
  await x.publish(63); await x.sync();
  check("the blocks of the new branch are added after it", await right(x, fork, 0, 63) && x.saved.generation === "gen_1", x.saved.generation);

  const other = branchOf("other", 20), deep = fork.txs(50, 63)[0], mid = MAIN.txs(16, 47)[0], page = (await x.read.transfers("1", ME, ask)).page.next_cursor;
  await x.s.freeze({ raised_by: "ingest", ancestor: 15 });
  check("a freeze takes the index back at once, before any run", (await x.read.coverage("1")).checkpoint.number === "15" && (await x.read.transaction("1", deep.hash)).data === null && (await x.read.transaction("1", mid.hash)).data === null && await right(x, MAIN, 0, 15) && await code(x.read.logs("1", ME, { addresses: [W.COIN], from: 0, to: 16 })) === "height_not_final");
  check("a page that began above it is not continued", await code(x.read.transfers("1", ME, { ...ask, cursor: page })) === "source_unavailable");
  const frozen = await x.sync(); check("a run during the freeze indexes nothing and keeps the manifest", frozen.blocks === 0 && frozen.manifest.checkpoint.number === "63");
  await x.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "source_stands", reason: "the held branch was replaced" });
  await (await x.rewind(other, 15, 63, 63))();
  check("after the switch the old index is not served any more", await code(x.read.transaction("1", deep.hash)) === "source_unavailable" && await code(x.read.transfers("1", ME, ask)) === "source_unavailable");
  const again = await x.sync();
  check("the next run builds the new generation from the start", again.state === "current" && again.blocks === 64 && x.saved.generation === "gen_3" && await right(x, other, 0, 63), [again.blocks, x.saved.generation]);
  check("the replaced transaction is absent, and an old cursor is refused", (await x.read.transaction("1", deep.hash)).absence?.proven === true && await code(x.read.transfers("1", ME, { ...ask, cursor: page })) === "generation_replaced");
}
for (const [name, act] of [["a freeze without an agreed height", (x) => x.s.freeze({ raised_by: "ingest" })], ["a freeze", (x) => x.s.freeze({ raised_by: "ingest", ancestor: 15 })], ["a switch", (x) => x.turn()]]) {
  const x = await setup(0); await x.feed(MAIN, 0, 63); await x.publish(31); await x.sync(); const before = JSON.stringify(x.saved); await x.publish(63);
  if (name === "a switch") { await x.s.freeze({ raised_by: "ingest", ancestor: 47 }); await x.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "source_stands", reason: "replaced" }); x.turn = await x.rewind(branchOf("late", 48), 47, 63, 63); }
  let n = 0; const real = x.history, history = { coverage: () => real.coverage(), async blocks(q) { if (++n === 2) await act(x); return real.blocks(q); } };
  const r = await x.sync({ history: () => history, batch: 8 });
  check(`${name} during a run: it gives back the manifest it got`, r.state === "moved" && JSON.stringify(r.manifest) === before, r.state);
}
{
  const x = await setup(0); await x.feed(MAIN, 0, 31); await x.publish(31); const real = x.history;
  check("a broken object of the history stops the run with its code", await code(x.sync({ history: () => ({ coverage: () => real.coverage(), blocks: async () => { throw Object.assign(new Error("x"), { code: "inconsistent_source" }); } }) })) === "inconsistent_source" && x.saved === null);
  await x.sync(); const k = [...x.index_r2.m.keys()][0]; x.index_r2.m.delete(k);
  check("a missing index object is an error and not an empty answer", await code(all(x, {})) === "source_unavailable");
}
{
  const x = await setup(96); await x.feed(MAIN, 96, 127); await x.publish(127); await (await x.backfill(0, 31))(); await x.sync();
  check("a first run with a gap in the history starts at its newest range and adds the older one", await right(x, MAIN, 0, 31) && await right(x, MAIN, 96, 127) && same((await x.read.coverage("1")).methods[0].gaps, [{ from: "32", to: "95", reason: "not_ingested" }]));
  const writes = x.index_r2.count.writes; x.saved = null; await x.sync();
  check("the same work again writes no object a second time", x.index_r2.count.writes === writes && await right(x, MAIN, 96, 127));
  x.saved = null; await x.sync({ max_blocks: 32 });
  await (await x.backfill(64, 95))(); await x.sync({ max_blocks: 32 });
  check("of the older blocks the newest range comes first", await right(x, MAIN, 64, 127) && await code(right(x, MAIN, 0, 31)) === "history_unavailable", (await x.read.coverage("1")).methods[0]);
  await x.s.freeze({ raised_by: "ingest" });
  check("a freeze without an agreed height: nothing is served and nothing is indexed", await code(x.read.coverage("1")) === "source_unavailable" && await code(x.read.transaction("1", MAIN.txs(0, 31)[0].hash)) === "source_unavailable" && (await x.sync()).state === "unavailable" && x.saved.next === 128);
}
{
  // A first run while a freeze holds the checkpoint below a gap.
  const x = await setup(96); await x.feed(MAIN, 96, 127); await x.publish(127); await (await x.backfill(0, 31))();
  await x.s.freeze({ raised_by: "ingest", ancestor: 95 }); const held = await x.sync();
  check("a first run during a freeze below a gap indexes what is served", held.state === "current" && x.saved.next === 32 && await right(x, MAIN, 0, 31), [held.state, x.saved?.next]);
  await x.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "held_stands", reason: "nothing was wrong" }); await x.publish(127);
  const part = await x.sync({ max_blocks: 10 });
  check("after the freeze it goes on above the gap, and keeps its budget", part.state === "behind" && part.blocks === 10 && x.saved.next === 106 && await right(x, MAIN, 96, 105), [part.state, part.blocks, x.saved.next]);
  const r = await x.sync();
  check("the heights between are a gap with an unproven link", r.state === "current" && await right(x, MAIN, 96, 127) && await right(x, MAIN, 0, 31) && same((await x.read.coverage("1")).methods.map((m) => m.gaps), Array(6).fill([{ from: "32", to: "95", reason: "not_ingested" }])) && same((await x.read.coverage("1")).unlinked, ["96"]), r.state);
  await (await x.backfill(64, 95))(); await x.sync(); await (await x.backfill(32, 63))(); await x.sync();
  check("and they can still be filled", await right(x, MAIN, 0, 127) && same((await x.read.coverage("1")).unlinked, []));
}
{
  // The same with an index that stops inside a middle range.
  const x = await setup(160); await x.feed(MAIN, 160, 191); await x.publish(191); await (await x.backfill(0, 31))(); await (await x.backfill(64, 127))();
  await x.s.freeze({ raised_by: "ingest", ancestor: 159 }); await x.sync({ max_blocks: 8 });
  check("a run that stops inside an older range", x.saved.next === 72 && await right(x, MAIN, 64, 71), x.saved.next);
  await x.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "held_stands", reason: "nothing was wrong" }); await x.publish(191); const r = await x.sync();
  check("the rest of that range is filled after the newest one", r.state === "current" && await right(x, MAIN, 64, 127) && await right(x, MAIN, 160, 191) && await right(x, MAIN, 0, 31) && same((await x.read.coverage("1")).methods[0].gaps.map((g) => [g.from, g.to]), [["32", "63"], ["128", "159"]]), (await x.read.coverage("1")).methods[0].gaps);
}
{
  const store = W.memoryStore(), m = await appendBlocks({ store, manifest: emptyManifest({ chain: "1", generation: "gen_1", ...SMALL }), blocks: [...MAIN.blocks(0, 3), { number: 4, missing: "source_pruned" }, { number: 5, missing: "not_ingested" }, ...MAIN.blocks(6, 7)] });
  check("gaps side by side keep their own reasons", same(m.gaps.logs, [[4, 4, "source_pruned"], [5, 5, "not_ingested"]]), m.gaps.logs);
  const up = (h) => { try { return skipTo(m, h).next; } catch (e) { return e.message; } };
  check("a skip only goes up, and the given manifest stays as it was", up(9) === 9 && m.next === 8 && [8, 2, 9.5, undefined].every((h) => /goes up/.test(up(h))), [up(8), up(2)]);
}
{
  // Two chains. Both begin with gen_1.
  const a = await setup(0), b = await setup(0); for (const x of [a, b]) { await x.feed(MAIN, 0, 31); await x.publish(31); }
  await a.sync(); const ten = (await syncIndex({ chain: "10", history: (c) => (c === "10" ? b.history : null), store: b.store, options: SMALL })).manifest;
  const read = createReader({ store: { getRange: async (...q) => (await a.store.getRange(...q)) ?? b.store.getRange(...q) }, secret: "fixture", clock: () => NOW, current: followHistory({ history: (c) => ({ 1: a.history, 10: b.history })[c] ?? null, load: async (c) => ({ 1: a.saved, 10: ten, 137: { ...ten, chain: "137" } })[c] ?? null }) });
  await b.s.freeze({ raised_by: "ingest", ancestor: 15 });
  check("a freeze of one chain takes back that chain only", same([(await read.coverage("10")).checkpoint.number, (await read.coverage("1")).checkpoint.number], ["15", "31"]));
  check("an index whose chain has no history is not served", await code(read.coverage("137")) === "source_unavailable");
  const stop = async (o) => { try { await a.sync(o); return "ran"; } catch (e) { return e.message; } };
  check("a manifest of another chain is refused, and so is a chain without history", /another chain/.test(await stop({ manifest: ten })) && /no history/.test(await stop({ history: () => null })), [await stop({ manifest: ten })]);
}
{
  const x = await setup(0); await x.feed(MAIN, 0, 31); await x.publish(31); await x.sync();
  for (const [k, v] of x.index_r2.m) x.index_r2.m.set(k, v.map((n) => n ^ 1));
  check("damaged index objects are an error", await code(all(x, {})) === "inconsistent_source"); x.saved = null; await x.sync();
  check("a rebuild replaces them", await right(x, MAIN, 0, 31));
  const gone = bucket(), s = bucketStore({ ...gone, put: async (k, v, o) => (o ? null : gone.put(k, v)) }); await s.put("index/x", Buffer.from("[]"));
  check("an object that vanished after its name was taken is written", gone.m.has("index/x"));
  x.saved = { ...x.saved, schema: "history-index/0" }; const r = await x.sync();
  check("a manifest of an older form is built anew", r.blocks === 32 && x.saved.schema === "history-index/1" && await right(x, MAIN, 0, 31), r.blocks);
}
{
  // Random lives: ingest, publish, forks above the checkpoint, backfills, and runs that stop anywhere.
  const tally = { answers: 0, refused: 0, forks: 0, filled: 0 }, wrong = [];
  for (let round = 0; round < 12; round++) {
    const R = W.random(900 + round), x = await setup(32); let tip = 31, filled = false;
    for (let step = 0; step < 26; step++) {
      const op = R(6);
      if (op <= 1 && tip < 120) { await x.feed(x.world, tip + 1, tip + 8); tip += 8; }
      else if (op === 2 && tip > 39) await x.publish(tip - R(3) * 8);
      else if (op === 3 && tip > 47) {
        const final = (await x.s.watermarks()).finalized, a = Math.max(final, tip - 1 - R(12)), was = x.world;
        if (a < tip && a >= 32) { const name = `f${round}.${step}`, seed = 7 + step, limits = [...(was.cuts ?? []), [a + 1, name, seed]], of = (n) => limits.findLast(([at]) => n >= at), next = W.createWorld({ plan: (n) => W.mixedPlan(of(n)?.[2] ?? 1880)(n), branch: (n) => of(n)?.[1] ?? "main" }); next.cuts = limits; await (await x.rewind(next, a, tip, final))(); tally.forks++; }
      } else if (op === 4 && !filled) { filled = true; await (await x.backfill(0, 31))(); tally.filled++; }
      else await x.sync({ max_blocks: 1 + R(40), batch: 1 + R(20) });
      if (!x.saved?.checkpoint) continue;
      const top = Number(x.saved.checkpoint.number), from = R(top + 1), to = from + R(top - from + 1);
      try { if (!(await right(x, x.world, from, to))) wrong.push([round, step, from, to]); tally.answers++; } catch (e) { if (e.code !== "history_unavailable" || from >= 32) wrong.push([round, step, from, to, e.code ?? e.message]); tally.refused++; }
    }
  }
  check("random lives: each answer equals what happened, or the gap is named", !wrong.length && tally.answers > 60 && tally.refused > 3 && tally.forks > 5 && tally.filled > 3, [wrong.slice(0, 4), tally]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
