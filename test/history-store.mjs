// Chain History store (#1879): contiguous history, forks and isolated backfills.
//
//   node test/history-store.mjs
//
// Offline. The proposed tables run in memory; bucket, queues and journal are
// fakes with the semantics the code relies on. Chains come from a seed, and the
// clock is fixed.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { BUDGETS, CRASH_AT, Crash, createHistoryStore, createReader, independentDigest, runBackfill } from "../tools/history/store/index.js";
import { canonical, checkWindow, readSegment } from "../tools/history/store/segment.js";
import * as mem from "../worker/lib/chain/ingest-outbox.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const codeOf = async (f) => { try { await f(); return "no_refusal"; } catch (e) { return e.code ?? `${e.name}: ${e.message}`; } };
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const clone = (x) => structuredClone(x);
const ZERO = "0x" + "0".repeat(64);

// ---- fixtures ----
const B = { ...BUDGETS, partition_blocks: 32, window_blocks: 8, windows_per_partition: 16 };

/** Blocks 0..length-1; at or above `forkAt` they belong to `branch`. */
function makeChain(length, { forkAt = Infinity, branch = "b" } = {}) {
  const out = [];
  for (let n = 0; n < length; n++) {
    const tag = n >= forkAt ? branch : "main";
    const hash = h(`${tag}:${n}`), number = String(n), txs = n % 4;
    const transactions = [], receipts = [];
    let log = 0, gas = 0;
    for (let i = 0; i < txs; i++) {
      const th = h(`${tag}:${n}:tx${i}`), at = { block_number: number, block_hash: hash, transaction_index: String(i) };
      gas += 21000 + i;
      transactions.push({ hash: th, type: "2", ...at, from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20), value: "900719925474099312345", nonce: number, gas_limit: "50000", gas_price: "7", input: "0x" });
      receipts.push({
        transaction_hash: th, ...at, type: "2", status: "1", status_reason: null, from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20), contract_address: null,
        gas_used: String(21000 + i), cumulative_gas_used: String(gas), effective_gas_price: "7", chain_fields: {},
        logs: Array.from({ length: i }, () => ({ block_number: number, block_hash: hash, transaction_hash: th, transaction_index: String(i), log_index: String(log++), address: "0x" + "33".repeat(20), topics: [h("Transfer")], data: "0x01" })),
      });
    }
    out.push({ block: { number, hash, parent_hash: n ? out[n - 1].block.hash : ZERO, timestamp: String(1_700_000_000 + n * 12), producer: "0x" + "44".repeat(20), gas_limit: "30000000", gas_used: String(gas), base_fee_per_gas: "7", transactions: transactions.map((t) => t.hash) }, transactions, receipts });
  }
  return out;
}
const MAIN = makeChain(128);

function fakeR2() {
  const m = new Map();
  return {
    m,
    async put(k, v, { onlyIf } = {}) { if (onlyIf?.etagDoesNotMatch === "*" && m.has(k)) return null; m.set(k, v); return { key: k }; },
    async get(k) { const v = m.get(k); return v ? { arrayBuffer: async () => v } : null; },
    async list({ prefix, cursor }) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort(), at = Number(cursor ?? 0);
      return { objects: keys.slice(at, at + 3).map((key) => ({ key })), truncated: at + 3 < keys.length, cursor: String(at + 3) };
    },
  };
}
function fakeQueue(max = 5) {
  const q = { ready: [], dead: [], sent: 0 };
  q.send = async (body) => { q.sent += 1; q.ready.push({ body: clone(body), attempts: 1 }); };
  q.take = (n = 10) => q.ready.splice(0, n).map((m) => ({
    body: m.body, attempts: m.attempts, done: false,
    ack() { this.done = true; },
    retry() { this.done = true; if (m.attempts > max) q.dead.push(m); else q.ready.push({ ...m, attempts: m.attempts + 1 }); },
  }));
  return q;
}
function fakeJournal() {
  const m = new Map();
  return {
    m,
    async put(k, v, max) { if (!m.has(k) && m.size >= max) { const e = new Error("journal_full"); e.code = "journal_full"; throw e; } m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list() { return [...m.entries()]; },
  };
}
const DIR = ROOT + "tools/history/store";

/** One chain with its stores. `w.crashAt = point` crashes there once. */
async function world({ start = 0, anchor = ZERO, budgets = B, ...extra } = {}) {
  const w = { now: 1_800_000_000_000, db: new D1(DIR), r2: fakeR2(), queues: { forward: fakeQueue(), backfill: fakeQueue() }, journal: fakeJournal(), crashAt: null, budgets };
  w.make = () => createHistoryStore({ chain: "eip155:1", db: w.db, r2: w.r2, queues: w.queues, journal: w.journal, clock: () => w.now, budgets, crash: (p) => { if (w.crashAt === p) { w.crashAt = null; throw new Crash(p); } }, ...extra });
  w.s = w.make();
  w.reader = createReader({ chain: "eip155:1", db: w.db, r2: w.r2, budgets });
  await w.s.start({ start_block: start, anchor_hash: anchor });
  w.lease = await w.s.acquire("forward", "ingest-a");
  w.feed = async (units, from, to, opt = {}) => { for (let a = from; a <= to; a = a - (a % (opt.size ?? 8)) + (opt.size ?? 8)) { const b = Math.min(to, a - (a % (opt.size ?? 8)) + (opt.size ?? 8) - 1); await w.s.ingest(opt.lease ?? w.lease, { generation: opt.generation, from: a, to: b, units: units.slice(a, b + 1) }); } };
  w.drain = async (lane = "forward") => { const t = {}; while (w.queues[lane].ready.length) for (const [k, v] of Object.entries(await w.s.consume(w.queues[lane].take()))) t[k] = (t[k] ?? 0) + v; return t; };
  w.final = (units, height, generation = null, lease = w.lease) => w.s.finalize(lease, { generation, height, hashAt: async (n) => units[n]?.block.hash ?? null });
  w.q = (sql, ...b) => w.db.db.prepare(sql).all(...b);
  /** Everything a reader can get, with the index as it is stored: the canonical output. */
  w.output = async (from, to) => canonical({
    blocks: (await w.reader.blocks({ from, to })).data,
    index: w.q("SELECT i.tx_hash, i.block_number, i.position FROM history_index i JOIN history_view v ON v.chain = i.chain AND v.generation = i.generation AND v.partition = i.block_number / ? WHERE i.block_number BETWEEN ? AND ? ORDER BY i.block_number, i.position", budgets.partition_blocks, from, to).map((r) => [r.tx_hash, String(r.block_number), String(r.position)]),
  });
  return w;
}
const clean = async (units, to) => { const w = await world(); await w.feed(units, 0, to); await w.drain(); await w.final(units, to); await w.s.publish(w.lease); return w; };

// ---- segments ----
{
  const win = (edit) => { const units = clone(MAIN.slice(0, 8)); edit(units); return codeOf(() => checkWindow({ from: 0, to: 7, units })); };
  check("a whole window is accepted", await win(() => {}) === "no_refusal");
  const bad = [
    ["a dropped block", (u) => u.splice(3, 1), "block_missing"],
    ["a block too many", (u) => u.push(clone(MAIN[8])), "block_outside_window"],
    ["a block of another branch", (u) => { u[4].block.parent_hash = h("x"); }, "unlinked_branch"],
    ["a truncated receipt list", (u) => u[3].receipts.pop(), "receipt_count_mismatch"],
    ["a truncated body list", (u) => u[3].transactions.pop(), "transaction_count_mismatch"],
    ["bodies, receipts and count truncated together", (u) => { u[3].receipts.pop(); u[3].transactions.pop(); u[3].block.transactions.pop(); }, "gas_mismatch"],
    ["a receipt of another block", (u) => { u[3].receipts[1].block_hash = h("x"); }, "receipt_mismatch"],
    ["receipts in the wrong order", (u) => u[3].receipts.reverse(), "receipt_mismatch"],
    ["a log that is missing", (u) => u[3].receipts[1].logs.pop(), "log_mismatch"],
    ["a height as a JavaScript number", (u) => { u[0].block.number = 0; }, "invalid_height"],
  ];
  for (const [name, edit, code] of bad) { const got = await win(edit); check(`${name} is refused as ${code}`, got === code, got); }
  check("an amount as a JavaScript number is refused", await codeOf(() => canonical({ value: 1 })) === "value_not_exact");

  const w = await world();
  await w.feed(MAIN, 0, 7);
  const [[key, bytes]] = [...w.r2.m];
  const digest = w.q("SELECT digest FROM history_windows")[0].digest;
  check("a segment is gzip and named by the digest of its content", bytes[0] === 0x1f && bytes[1] === 0x8b && key === `segments/eip155:1/${digest}.json.gz` && bytes.length < canonical(MAIN.slice(0, 8)).length / 2, { key });
  check("the database holds no payload", !JSON.stringify(w.q("SELECT * FROM history_windows")).includes("900719925474099312345"));
  check("the queue carries a reference only", canonical(Object.keys(w.queues.forward.ready[0].body).sort()) === canonical([...mem.REF_FIELDS].sort()) && JSON.stringify(w.queues.forward.ready[0].body).length < 1024);
  const o = await world(); await o.feed(makeChain(8, { forkAt: 0 }), 0, 7).catch(() => {});
  w.r2.m.set(key, [...o.r2.m.values()][0]);
  check("a sound segment with other blocks is refused under this name", await codeOf(() => w.s.core && readSegment({ r2: w.r2, chain: "eip155:1", digest, maxBytes: B.segment_bytes })) === "segment_damaged");
  w.r2.m.set(key, bytes.slice(0, 40));
  await w.drain();
  check("a damaged segment never takes effect and ends as a dead letter", w.queues.forward.dead.length === 1 && w.q("SELECT * FROM history_effects").length === 0);
}

// ---- writers ----
{
  const w = await world();
  await w.feed(MAIN, 0, 15);
  check("a second writer waits for the lease", await codeOf(() => w.s.acquire("forward", "ingest-b")) === "lease_held");
  check("the backfill lane is free at the same time", (await w.s.acquire("backfill", "ingest-b")).fence === 1);
  w.now += 60_000;
  const b = await w.s.acquire("forward", "ingest-b");
  check("after the lease ends the next writer gets a higher fence", b.fence === w.lease.fence + 1, b);
  const before = JSON.stringify(w.q("SELECT * FROM history_windows"));
  check("the old writer is refused", await codeOf(() => w.feed(MAIN, 16, 23)) === "expired_writer");
  check("and wrote nothing", JSON.stringify(w.q("SELECT * FROM history_windows")) === before);

  // Two writers that planned on the same state: the fence and the version decide inside the batch.
  const v = await w.s.core.plan(b);
  await w.s.ingest(b, { from: 16, to: 23, units: MAIN.slice(16, 24) });
  check("a batch planned on an older state writes nothing", await codeOf(() => w.s.core.commit(b, v, (g, G) => [w.db.prepare(`DELETE FROM history_windows WHERE ${g}`).bind(...G)])) === "write_conflict" && w.q("SELECT * FROM history_windows").length === 3);
  const late = await w.s.core.plan(b);
  w.now += 60_000;
  check("a lease that ran out is refused inside the batch, also when nobody took it", await codeOf(() => w.s.core.commit(b, late, (g, G) => [w.db.prepare(`DELETE FROM history_windows WHERE ${g}`).bind(...G)])) === "expired_writer" && w.q("SELECT * FROM history_windows").length === 3);
  w.now -= 60_000;
  w.now += 60_000;
  const c = await w.s.acquire("forward", "ingest-c");
  check("a lease lost between plan and commit writes nothing", await codeOf(() => w.s.core.commit(b, late, (g, G) => [w.db.prepare(`DELETE FROM history_windows WHERE ${g}`).bind(...G)])) === "expired_writer" && w.q("SELECT * FROM history_windows").length === 3);
  check("a gap is refused with the height that is expected", await codeOf(() => w.feed(MAIN, 32, 39, { lease: c })) === "gap");
  check("a window over a partition boundary is refused", await codeOf(() => w.s.ingest(c, { from: 28, to: 35, units: MAIN.slice(28, 36) })) === "crosses_partition");
  check("another range over held heights is refused", await codeOf(() => w.s.ingest(c, { from: 20, to: 25, units: MAIN.slice(20, 26) })) === "overlapping_window");
  const other = clone(MAIN.slice(16, 24)); other[0].block.producer = "0x" + "55".repeat(20);
  check("the same blocks with other contents are refused and recorded", await codeOf(() => w.s.ingest(c, { from: 16, to: 23, units: other })) === "conflicting_payload" && w.q("SELECT kind FROM history_signals").some((x) => x.kind === "conflicting_payload"));
  const fork = makeChain(64, { forkAt: 20 });
  check("the same heights on another branch are refused", await codeOf(() => w.s.ingest(c, { from: 16, to: 23, units: fork.slice(16, 24) })) === "conflicting_duplicate");
  check("a window on another branch is a fork, not an extension", await codeOf(() => w.s.ingest(c, { from: 24, to: 31, units: fork.slice(24, 32) })) === "fork_detected");
}

// ---- crash after each write, duplicates, reordering ----
const reference = await (await clean(MAIN, 63)).output(0, 63);
{
  for (const point of CRASH_AT) {
    const w = await world();
    await w.feed(MAIN, 0, 23);
    let crashed = false;
    try { w.crashAt = point; await w.feed(MAIN, 24, 31); await w.drain(); } catch (e) { crashed = e instanceof Crash && e.point === point; }
    // The process is gone. A new one takes over when the lease ends; the queue delivers again.
    w.s = w.make(); w.now += 60_000; w.lease = await w.s.acquire("forward", "ingest-b");
    const wm = await w.s.watermarks();
    const rec = await w.s.recover(w.lease, { stuckMs: 0 });
    const next = (await w.s.watermarks()).decoded + 1;
    await w.feed(MAIN, next, 63);
    await w.drain(); await w.final(MAIN, 63); await w.s.publish(w.lease);
    const out = await w.output(0, 63);
    check(`crash ${point}: the output is identical and every effect happened once`,
      crashed && out === reference && w.q("SELECT COUNT(*) n FROM history_effects")[0].n === 8 && w.journal.m.size === 0, { crashed, wm, rec, same: out === reference });
    if (point === "after_journal") check("  the journal names the window that was under way", rec.unfinished.length === 1 && rec.unfinished[0].from === 24 && wm.received === 31 && wm.decoded === 23, { rec, wm });
    if (point === "after_object_write") check("  the segment without a manifest is reported and kept", rec.orphans.length === 1 && w.r2.m.has(rec.orphans[0]), rec);
    if (point === "before_enqueue") check("  the committed work is sent", rec.sent >= 1, rec);
  }
  // The database answered, and the answer was lost on the way.
  const w = await world();
  const batch = w.db.batch.bind(w.db);
  let lose = true;
  w.db.batch = async (s) => { const r = await batch(s); if (lose && s.length > 2) { lose = false; throw new Error("network"); } return r; };
  check("a lost answer of the database is an error", await codeOf(() => w.feed(MAIN, 0, 7)) === "Error: network");
  const again = await w.s.ingest(w.lease, { from: 0, to: 7, units: MAIN.slice(0, 8) });
  check("and the repeated call finds its own window", again.duplicate && w.q("SELECT * FROM history_windows").length === 1 && w.queues.forward.sent === 1, again);
}
{
  const w = await world();
  await w.feed(MAIN, 0, 63);
  const q = w.queues.forward;
  q.ready = [...q.ready, ...clone(q.ready), ...clone(q.ready)].map((m, i) => [((i * 7919 + 50) % 101), m]).sort((a, b) => a[0] - b[0]).map(([, m]) => m);
  const first = q.ready[0].body.range[0];
  await w.s.consume(q.take(3));
  const wm = await w.s.watermarks();
  const wins = w.q("SELECT from_block f, stage FROM history_windows ORDER BY from_block"), gap = wins.find((x) => x.stage < 2).f;
  check("out of order, the reconciled height stops at the first hole", wm.decoded === 63 && wm.reconciled === gap - 1 && first !== 0, { wm, gap, first });
  const t = await w.drain();
  check("24 deliveries of 8 windows have 8 effects", w.q("SELECT COUNT(*) n FROM history_effects")[0].n === 8 && t.duplicate >= 13, t);
  await w.final(MAIN, 63); await w.s.publish(w.lease);
  check("and the output is identical", await w.output(0, 63) === reference);

  // Two consumers hold the same message at once.
  const r = await world();
  await r.feed(MAIN, 0, 7);
  const [m] = r.queues.forward.take(), twin = { ...m, body: clone(m.body) };
  const [a, b] = await Promise.all([r.s.consume([m]), r.s.consume([twin])]);
  check("two consumers of one message have one effect", a.applied + b.applied === 1 && a.duplicate + b.duplicate === 1 && r.q("SELECT COUNT(*) n FROM history_index")[0].n === r.q("SELECT SUM(tx_count) n FROM history_windows")[0].n, { a, b });
  const forged = { body: { ...m.body, block_hash: h("x") }, ack() { this.acked = true; }, retry() {} };
  check("a message that differs from the stored reference does nothing", (await r.s.consume([forged])).refused === 1 && forged.acked);
}

// ---- dead letters ----
{
  const w = await world();
  await w.feed(MAIN, 0, 23);
  const seg = [...w.r2.m.keys()].find((k) => k.includes(w.q("SELECT digest FROM history_windows WHERE from_block = 8")[0].digest));
  const bytes = w.r2.m.get(seg); w.r2.m.delete(seg);
  const t = await w.drain();
  check("a window that cannot be read is tried six times and then set aside", t.retried === 6 && w.queues.forward.dead.length === 1, t);
  await w.s.consumeDead(w.queues.forward.dead.map((m) => ({ ...m, ack() {} })));
  const [d] = await w.s.dead();
  check("it holds back the reconciled height and nothing else", (await w.s.watermarks()).reconciled === 7 && d.op_id.includes(":8-15:"));
  check("a replay needs who and why", await codeOf(() => w.s.replay({ op_id: d.op_id, actor: "operator" })) === "receipt_incomplete");
  check("a replay that fails leaves a receipt and the dead letter", (await w.s.replay({ op_id: d.op_id, actor: "operator", reason: "first try" })).outcome === "failed:segment_missing" && (await w.s.dead()).length === 1);
  w.r2.m.set(seg, bytes);
  check("a replay after the repair applies it once", (await w.s.replay({ op_id: d.op_id, actor: "operator", reason: "segment restored" })).outcome === "applied" && (await w.s.dead()).length === 0);
  check("a second replay is refused", await codeOf(() => w.s.replay({ op_id: d.op_id, actor: "operator", reason: "again" })) === "no_dead_letter");
  check("both replays are on record, and a record cannot be changed", w.q("SELECT outcome FROM history_receipts").length === 2 && await codeOf(async () => w.db.db.exec("DELETE FROM history_receipts")) !== "no_refusal");
  await w.feed(MAIN, 24, 63); await w.drain(); await w.final(MAIN, 63); await w.s.publish(w.lease);
  check("the output after the replay is identical", await w.output(0, 63) === reference);
}

// ---- a reorganization across two partitions ----
const FORK = makeChain(72, { forkAt: 27 });
{
  const w = await world();
  await w.feed(MAIN, 0, 47);
  const undelivered = w.queues.forward.take(1);              // a message of the old branch that comes very late
  w.queues.forward.ready.push({ body: undelivered[0].body, attempts: 1 });
  await w.s.consume(w.queues.forward.take(4));
  await w.drain();
  await w.final(MAIN, 15); await w.s.publish(w.lease);
  const shown = await w.output(0, 15);
  const fork = await w.s.classify({ raised_by: "ingest-a", incoming: { number: 48, hash: FORK[48].block.hash, parentHash: FORK[48].block.parent_hash }, source: { header: async (n) => FORK[n] && { number: n, hash: FORK[n].block.hash, parentHash: FORK[n].block.parent_hash } } });
  check("the fork is classified from the stored headers", fork.kind === "shallow_reorg" && fork.ancestor === 26 && fork.replaced.length === 21, { kind: fork.kind, ancestor: fork.ancestor });
  const c = await w.s.openRewind(w.lease, { ancestor: fork.ancestor });
  check("the rewind starts at whole windows below the fork, in a generation of its own", c.generation === 2 && c.from === 0 && c.resume_from === 24 && c.kept === 3, c);
  check("a second rewind at the same time is refused", await codeOf(() => w.s.openRewind(w.lease, { ancestor: 20 })) === "rewind_open");
  await w.feed(FORK, 24, 63, { generation: 2 });
  check("while it is built, a reader sees what it saw before", await w.output(0, 15) === shown && (await w.reader.coverage()).generation === "gen_1");
  check("it is not switched before its index is whole", await codeOf(() => w.s.switchTo(w.lease, { generation: 2, independentDigest: "x" })) === "not_reconciled");
  await w.drain();
  const good = await independentDigest(FORK.slice(0, 64));
  check("it is not switched against a rebuild that differs", await codeOf(async () => w.s.switchTo(w.lease, { generation: 2, independentDigest: await independentDigest(MAIN.slice(0, 64)) })) === "digest_mismatch");
  w.db.db.exec("UPDATE history_index SET position = position + 1 WHERE generation = 2 AND block_number = 1");
  check("a wrong index row is found by the same comparison", await codeOf(() => w.s.switchTo(w.lease, { generation: 2, independentDigest: good })) === "digest_mismatch");
  w.db.db.exec("UPDATE history_index SET position = position - 1 WHERE generation = 2 AND block_number = 1");
  check("it is not switched while it is less final than what is served", await codeOf(() => w.s.switchTo(w.lease, { generation: 2, independentDigest: good })) === "behind_published");
  await w.final(FORK, 15, 2);
  const sw = await w.s.switchTo(w.lease, { generation: 2, independentDigest: good });
  check("the switch names both partitions in one step", sw.replaced === 1 && w.q("SELECT DISTINCT generation g FROM history_view").map((x) => x.g).join() === "2", sw);
  const old = w.q("SELECT state FROM history_generations WHERE generation = 1")[0].state;
  check("the replaced generation is kept and marked stale", old === "stale" && w.q("SELECT COUNT(*) n FROM history_windows WHERE generation = 1")[0].n === 6);
  const effects = w.q("SELECT COUNT(*) n FROM history_effects")[0].n;
  check("a writer of the old generation is refused", await codeOf(() => w.feed(MAIN, 48, 55, { generation: 1 })) === "stale_generation");
  await w.final(FORK, 63); await w.s.publish(w.lease);
  check("the served history is exactly that of a clean run of the new branch", await w.output(0, 63) === await (await clean(FORK, 63)).output(0, 63));
  check("no transaction of the orphaned branch is found", await codeOf(() => w.reader.transaction(MAIN[30].block.transactions[0])) === "no_refusal" && (await w.reader.transaction(MAIN[30].block.transactions[0])).data === null);
  check("one of the new branch is", (await w.reader.transaction(FORK[30].block.transactions[1])).data.receipt.block_hash === FORK[30].block.hash);
  check("a fork that touched nothing served ends no page", sw.served_changed === false && (await w.reader.blocks({ from: 8, to: 15, pin: { generation: "gen_1", checkpoint: { number: "15" } } })).data.length === 8);
  check("nothing new happened to the old one", w.q("SELECT COUNT(*) n FROM history_effects")[0].n === effects);
}
{
  // Old messages that arrive only after the switch.
  const w = await world();
  await w.feed(MAIN, 0, 47);
  const late = w.queues.forward.ready.splice(0);
  await w.s.openRewind(w.lease, { ancestor: 26 });
  await w.feed(FORK, 24, 47, { generation: 2 }); await w.drain();
  await w.s.switchTo(w.lease, { generation: 2, independentDigest: await independentDigest(FORK.slice(0, 48)) });
  w.queues.forward.ready.push(...late);
  const t = await w.drain();
  check("late messages of the replaced generation have no effect", t.retracted === 6 && w.q("SELECT COUNT(*) n FROM history_index WHERE generation = 1")[0].n === 0, t);
  check("and are not sent again by a later recovery", (await w.s.recover(w.lease, { stuckMs: 0 })).sent === 0);
  // The generation is given up while a consumer holds its message.
  const z = await world();
  await z.feed(MAIN, 0, 31); await z.drain(); await z.s.openRewind(z.lease, { ancestor: 20 });
  const batchZ = z.db.batch.bind(z.db);
  z.db.batch = async (x) => { z.db.batch = batchZ; await z.s.abandon(z.lease, { generation: 2 }); return batchZ(x); };
  const tz = await z.s.consume(z.queues.forward.take(1));
  check("a generation given up under a running consumer gets no effect", tz.retracted === 1 && z.q("SELECT COUNT(*) n FROM history_index WHERE generation = 2")[0].n === 0, tz);
  // The process dies while the rewind is being opened.
  const k = await world();
  await k.feed(MAIN, 0, 47); await k.drain();
  k.crashAt = "before_sent_mark";
  const died = await codeOf(() => k.s.openRewind(k.lease, { ancestor: 26 }));
  k.s = k.make();
  const rec = await k.s.recover(k.lease);
  check("a rewind that was cut off while it opened is found with its next height", died.includes("crash:") && canonical(rec.building.map((b) => [String(b.generation), b.kind, String(b.next)])) === canonical([["2", "rewind", "24"]]), { died, rec });
  await k.feed(FORK, 24, 63, { generation: 2 }); await k.drain();
  await k.s.switchTo(k.lease, { generation: 2, independentDigest: await independentDigest(FORK.slice(0, 64)) });
  await k.final(FORK, 63); await k.s.publish(k.lease);
  check("and ends in the same output", await k.output(0, 63) === await (await clean(FORK, 63)).output(0, 63));
  // The rewind touches the second partition only; the first stays as it is.
  const two = await world();
  await two.feed(MAIN, 0, 47); await two.drain();
  const f2 = makeChain(72, { forkAt: 41 });
  const o = await two.s.openRewind(two.lease, { ancestor: 40 });
  await two.feed(f2, o.resume_from, 47, { generation: 2 }); await two.drain();
  await two.s.switchTo(two.lease, { generation: 2, independentDigest: await independentDigest(f2.slice(32, 48)) });
  await two.feed(f2, 48, 63); await two.drain(); await two.final(f2, 63); await two.s.publish(two.lease);
  check("a rewind costs one partition, and the one below is not rebuilt", o.from === 32 && o.kept === 1 && two.q("SELECT generation g FROM history_view ORDER BY partition").map((x) => x.g).join() === "1,2" && await two.output(0, 63) === await (await clean(f2, 63)).output(0, 63), o);
  // A rewind that is given up.
  const g = await world();
  await g.feed(MAIN, 0, 31); await g.drain();
  await g.s.openRewind(g.lease, { ancestor: 20 });
  const pending = g.queues.forward.ready.length;
  await g.s.abandon(g.lease, { generation: 2 });
  check("messages of an abandoned rewind have no effect", pending === 2 && (await g.drain()).retracted === 2 && g.q("SELECT COUNT(*) n FROM history_index WHERE generation = 2")[0].n === 0);
  await g.feed(MAIN, 32, 63); await g.drain(); await g.final(MAIN, 63); await g.s.publish(g.lease);
  check("and the held branch goes on unharmed", await g.output(0, 63) === reference);
  // Something is written between the comparison and the switch.
  const s = await world();
  await s.feed(MAIN, 0, 31); await s.drain();
  await s.s.openRewind(s.lease, { ancestor: 20 }); await s.feed(FORK.slice(0, 0).concat(makeChain(40, { forkAt: 22 })), 16, 23, { generation: 2 }); await s.drain();
  const alt = makeChain(40, { forkAt: 22 }), dg = await independentDigest(alt.slice(0, 24));
  const batch = s.db.batch.bind(s.db);
  s.db.batch = async (x) => { s.db.batch = batch; s.db.db.exec("UPDATE history_generations SET revision = revision + 1 WHERE generation = 2"); return batch(x); };
  check("a generation that changed after its comparison is not switched", await codeOf(() => s.s.switchTo(s.lease, { generation: 2, independentDigest: dg })) === "write_conflict" && s.q("SELECT current_generation g FROM history_heads")[0].g === 1);
}

// ---- a disagreement about a final block ----
{
  // A freeze that falls while a segment is being read makes the answer old.
  const r = await clean(MAIN, 39);
  const get = r.r2.get.bind(r.r2);
  r.r2.get = async (k) => { r.r2.get = get; await r.s.freeze({ raised_by: "ingest-a", ancestor: 7 }); return get(k); };
  check("an answer that a freeze overtakes is not given", await codeOf(() => r.reader.blocks({ from: 16, to: 23 })) === "generation_replaced");
}
{
  const w = await clean(MAIN, 39);
  await w.feed(MAIN, 40, 47);
  const other = makeChain(72, { forkAt: 30 });
  check("finality on another branch stops the chain", await codeOf(() => w.final(other, 47)) === "finalized_conflict");
  const c = await w.reader.coverage();
  const p = await clean(MAIN, 15);
  p.db.db.exec("UPDATE history_windows SET stage = 2 WHERE from_block = 8");
  check("a window that is not final is not served, whatever the head says", await codeOf(() => p.reader.blocks({ from: 8, to: 15 })) === "history_unavailable");
  check("what is served goes back to the last height both agree on", c.checkpoint.number === "23" && c.checkpoint.hash === MAIN[23].block.hash, c.checkpoint);
  check("a height above it is refused, not answered", await codeOf(() => w.reader.blocks({ from: 24, to: 31 })) === "height_not_final");
  check("a page that began higher is not continued", await codeOf(() => w.reader.blocks({ from: 0, to: 7, pin: { generation: "gen_1", checkpoint: { number: "39" } } })) === "generation_replaced");
  check("ingestion, publication and rewind are refused", (await Promise.all([codeOf(() => w.feed(MAIN, 48, 55)), codeOf(() => w.s.publish(w.lease)), codeOf(() => w.s.openRewind(w.lease, { ancestor: 23 }))])).join() === "frozen,frozen,frozen");
  const sent = w.queues.forward.ready.length, t = await w.drain();
  check("a queued message keeps its work for later and uses no retries", sent === 1 && t.held === 1 && w.q("SELECT state FROM history_outbox WHERE op_id LIKE '%:40-47:%'")[0].state === "pending", t);
  const ask = { decision: "release", outcome: "source_stands", reason: "two other sources agree" };
  check("the writer who raised it cannot lift it", await codeOf(() => w.s.releaseFreeze({ ...ask, reviewer: "ingest-a" })) === "independent_reviewer_required");
  await w.s.releaseFreeze({ ...ask, reviewer: "reviewer" });
  check("after the review only a rewind may write", await codeOf(() => w.feed(MAIN, 48, 55)) === "frozen");
  check("and not from above the agreed height", await codeOf(() => w.s.openRewind(w.lease, { ancestor: 31 })) === "invalid_ancestor");
  const o = await w.s.openRewind(w.lease, { ancestor: 23 });
  await w.feed(other, o.resume_from, 63, { generation: o.generation }); await w.drain(); await w.final(other, 63, o.generation);
  await w.s.switchTo(w.lease, { generation: o.generation, independentDigest: await independentDigest(other.slice(0, 64)) });
  await w.s.publish(w.lease);
  check("the switch ends the freeze, and the output is that of a clean run", await w.output(0, 63) === await (await clean(other, 63)).output(0, 63));

  await w.feed(other, 64, 71);
  check("and ingestion goes on", (await w.s.watermarks()).decoded === 71);

  const k = await clean(MAIN, 39);
  await codeOf(() => k.final(other, 39));
  await k.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "held_stands", reason: "the source was on a stale branch" });
  await k.final(MAIN, 39); await k.s.publish(k.lease);
  check("when the held history stands, it is served again", (await k.reader.coverage()).checkpoint.number === "39" && k.q("SELECT subject FROM history_receipts")[0].subject === "freeze");

  const all = await clean(MAIN, 15);
  const alien = makeChain(16, { forkAt: 0 });
  await codeOf(() => all.final(alien, 15));
  check("without any agreed height nothing stays served", (await all.reader.coverage()).checkpoint === null && await codeOf(() => all.reader.blocks({ from: 0, to: 7 })) === "history_unavailable" && await codeOf(() => all.reader.transaction(h("none"))) === "history_unavailable");

  const d = await clean(MAIN, 39);
  check("a rewind below a final block freezes as well", await codeOf(() => d.s.openRewind(d.lease, { ancestor: 26 })) === "finalized_conflict" && (await d.reader.coverage()).checkpoint.number === "23");
  const u = await world();
  await u.feed(MAIN, 0, 15); await u.drain();
  const un = await u.s.finalize(u.lease, { height: 15, hashAt: async () => null });
  check("a source without the final hash makes nothing final", un.finalized === 0 && un.reason === "final_hash_unknown");
  const di = await u.final(makeChain(16, { forkAt: 12 }), 15);
  check("a held window on another branch than the final one is not marked", di.finalized === 1 && di.reason === "fork_detected" && di.at === 15, di);
}

// ---- backfill ----
const HEAD = makeChain(128);
{
  const w = await world({ start: 64, anchor: HEAD[63].block.hash });
  await w.feed(HEAD, 64, 95); await w.drain(); await w.final(HEAD, 95); await w.s.publish(w.lease);
  let c = await w.reader.coverage();
  check("before the backfill the lower half is a gap", canonical(c.methods.receipts) === canonical({ ranges: [{ from: "64", to: "95" }], gaps: [{ from: "0", to: "63", reason: "not_ingested" }], measured: null }), c.methods.receipts);
  check("a range that reaches into the gap is refused with the gap", await codeOf(async () => { try { await w.reader.blocks({ from: 60, to: 70 }); } catch (e) { throw canonical(e.detail.missing) === canonical([{ from: "60", to: "63", reason: "not_ingested" }]) ? e : new Error("gap"); } }) === "history_unavailable");
  check("an unknown transaction is then not called absent", await codeOf(() => w.reader.transaction(h("none"))) === "history_unavailable");
  const bl = await w.s.acquire("backfill", "backfill-a");
  check("a backfill covers whole partitions", await codeOf(() => w.s.openBackfill(bl, { from: 8, to: 63, anchor_hash: HEAD[7].block.hash })) === "not_a_partition_boundary");
  check("and nothing that forward ingestion holds", await codeOf(() => w.s.openBackfill(bl, { from: 64, to: 95, anchor_hash: HEAD[63].block.hash })) === "overlaps_forward");
  const g = await w.s.openBackfill(bl, { from: 0, to: 63, anchor_hash: ZERO });
  const asked = [];
  const source = (lim = 128, edit = (u) => u) => async (a, b) => { asked.push([a, b]); return b - a + 1 > lim ? { ok: false, error: "range_too_large" } : { ok: true, units: edit(clone(HEAD.slice(a, b + 1)), a) }; };
  const run = (o = {}) => runBackfill({ store: w.s, lease: bl, generation: g.generation, fetchRange: source(), headLag: () => 0, ...o });
  const r1 = await run({ maxWindows: 2 });
  check("a backfill can stop after a budget", r1.reason === "window_budget" && r1.next === 16, r1);
  check("under head pressure it reads nothing", (asked.length = 0, (await run({ headLag: () => 65 })).reason) === "head_pressure" && asked.length === 0);
  check("with an unknown lag neither", (await run({ headLag: () => undefined })).reason === "head_lag_unknown" && asked.length === 0);
  const gap = await run({ fetchRange: source(128, (u) => { u.splice(2, 1); return u; }) });
  check("a dropped block stops it at that height", gap.status === "stopped" && gap.reason === "unresolved_gap" && gap.at === 18, gap);
  const cut = await run({ fetchRange: source(128, (u) => { u[3].receipts.pop(); return u; }) });
  check("truncated receipts stop it at that height", cut.reason === "receipt_count_mismatch" && cut.at === 19, cut);
  check("forward ingestion goes on meanwhile", (await w.feed(HEAD, 96, 103), (await w.s.watermarks()).decoded) === 103);
  for (const point of ["after_object_write", "before_enqueue"]) { w.crashAt = point; await run().catch(() => {}); w.s = w.make(); }
  await w.s.recover(bl);
  asked.length = 0;
  const r2 = await run({ fetchRange: source(4) });
  check("interrupted, it goes on from its last window and halves a range that is too large", r2.status === "complete" && asked[0][0] >= 24 && asked.every(([a]) => a >= 24), { r2, first: asked[0] });
  check("its work went through its own queue", w.queues.backfill.sent === 8 && w.queues.forward.sent === 5, { b: w.queues.backfill.sent, f: w.queues.forward.sent });
  c = await w.reader.coverage();
  check("nothing of it is served before it is attached", c.methods.logs.ranges[0].from === "64");
  await w.drain("backfill");
  const dg = await independentDigest(HEAD.slice(0, 64));
  check("it is not attached before it is final", await codeOf(() => w.s.attach(bl, { generation: g.generation, independentDigest: dg })) === "not_finalized");
  await w.final(HEAD, 63, g.generation, bl);
  check("nor against a rebuild that differs", await codeOf(() => w.s.attach(bl, { generation: g.generation, independentDigest: "x" })) === "digest_mismatch");
  await w.s.attach(bl, { generation: g.generation, independentDigest: dg });
  await w.drain(); await w.final(HEAD, 103); await w.s.publish(w.lease);
  const n = await world(); await n.feed(HEAD, 0, 103); await n.drain(); await n.final(HEAD, 103); await n.s.publish(n.lease);
  check("history from a backfill equals history from the start", await w.output(0, 103) === await n.output(0, 103));
  check("coverage has a row for every method of the contract, and the store proves none of them",
    Object.keys(c.methods).join() === "headers,bodies,transactions,receipts,logs,transfers.native,transfers.erc20,transfers.erc721,transfers.erc1155,state" && Object.values(c.methods).every((m) => m.measured === null), c.methods);
  check("what other parts answer is one gap to the checkpoint", ["transfers.native", "state"].every((m) => canonical(c.methods[m]) === canonical({ ranges: [], gaps: [{ from: "0", to: c.checkpoint.number, reason: "not_ingested" }], measured: null })), c.methods.state);
  check("coverage is then whole, and an unknown transaction is absent", (await w.reader.coverage()).methods.headers.gaps.length === 0 && (await w.reader.transaction(h("none"))).absence.searched.to === "103");
  check("the same range cannot be filled twice", await codeOf(() => w.s.openBackfill(bl, { from: 0, to: 63, anchor_hash: ZERO })) === "already_served");

  const x = await world({ start: 64, anchor: HEAD[63].block.hash });
  const xl = await x.s.acquire("backfill", "backfill-a"), alien = makeChain(64, { forkAt: 40 });
  const xg = await x.s.openBackfill(xl, { from: 0, to: 63, anchor_hash: ZERO });
  await x.feed(alien, 0, 63, { lease: xl, generation: xg.generation }); await x.drain("backfill"); await x.final(alien, 63, xg.generation, xl);
  check("a backfill of another branch does not link and is not attached", await codeOf(async () => x.s.attach(xl, { generation: xg.generation, independentDigest: await independentDigest(alien) })) === "unlinked_branch");
}

// ---- an empty index, budgets, rollover ----
{
  const w = await clean(MAIN, 63);
  // Same segments and manifests, index and effects gone: a fresh database is filled from the bucket alone.
  const f = await world();
  for (const m of w.q("SELECT from_block a, to_block b, digest FROM history_windows ORDER BY from_block")) {
    await f.s.ingest(f.lease, { from: m.a, to: m.b, units: await readSegment({ r2: w.r2, chain: "eip155:1", digest: m.digest, maxBytes: B.segment_bytes }) });
  }
  await f.drain(); await f.final(MAIN, 63); await f.s.publish(f.lease);
  check("a rebuild from an empty database gives the same output and the same segments", await f.output(0, 63) === reference && canonical([...f.r2.m.keys()].sort()) === canonical([...w.r2.m.keys()].sort()));

  const next = await w.s.seal(w.lease);
  check("a database is closed at a boundary that is final and served", next.start_block === 64 && next.anchor_hash === MAIN[63].block.hash, next);
  check("a closed one takes no more windows and still answers", await codeOf(() => w.feed(MAIN, 64, 71)) === "sealed" && (await w.reader.blocks({ from: 60, to: 63 })).data.length === 4);
  const n = await world({ start: next.start_block, anchor: next.anchor_hash });
  await n.feed(MAIN, 64, 95);
  check("the next database goes on from its last hash", (await n.s.watermarks()).decoded === 95);
  check("and refuses another branch", await codeOf(async () => { const o = await world({ start: 64, anchor: h("x") }); await o.feed(MAIN, 64, 71); }) === "fork_detected");
  const open = await world(); await open.feed(MAIN, 0, 31);
  check("a database that is not final is not closed", await codeOf(() => open.s.seal(open.lease)) === "not_sealable");

  const hard = await world({ budgets: { ...B, shard_windows_soft: 16, shard_windows_hard: 20 } });
  const first = await hard.s.ingest(hard.lease, { from: 0, to: 7, units: MAIN.slice(0, 8) });
  await hard.feed(MAIN, 8, 31);
  const due = await hard.s.ingest(hard.lease, { from: 32, to: 39, units: MAIN.slice(32, 40) });
  await hard.feed(MAIN, 40, 63);
  check("a full database says so one partition ahead, then refuses a new one", !first.rollover_due && due.rollover_due && await codeOf(() => hard.feed(MAIN, 64, 71)) === "rollover_required", { first, due });
  const tiny = await world();
  let at = 0; const c = await codeOf(async () => { for (; at < 32; at++) await tiny.s.ingest(tiny.lease, { from: at, to: at, units: [MAIN[at]] }); });
  await tiny.s.ingest(tiny.lease, { from: at, to: at + 7 - (at % 8), units: MAIN.slice(at, at + 8 - (at % 8)) }); at += 8 - (at % 8);
  for (; at < 32; at += 8) await tiny.s.ingest(tiny.lease, { from: at, to: at + 7, units: MAIN.slice(at, at + 8) });
  check("windows that are too small are refused while the partition can still be finished", c === "window_too_small" && (await tiny.s.watermarks()).decoded === 31, c);
  const j = await world({ budgets: { ...B, journal_entries: 1 } });
  j.journal.m.set("1:999", { generation: 1, from: 999, to: 999 });
  check("a full journal stops ingestion before anything is stored", await codeOf(() => j.feed(MAIN, 0, 7)) === "journal_full" && j.r2.m.size === 0);
  const sm = await world({ budgets: { ...B, segment_bytes: 500 } });
  check("a segment over its size is refused", await codeOf(() => sm.feed(MAIN, 0, 7)) === "segment_too_large" && sm.r2.m.size === 0);
}

// ---- reads while the store moves (found by the review of Session 04) ----
{
  // `during` runs right after the nth statement of one read.
  const between = async (w, nth, during, ask) => {
    const prepare = w.db.prepare.bind(w.db);
    let n = 0;
    w.db.prepare = (sql) => { const wrap = (st) => ({ bind: (...b) => wrap(st.bind(...b)), first: (...a) => st.first(...a), run: () => st.run(), all: async () => { const r = await st.all(); if (++n === nth) { w.db.prepare = prepare; await during(); } return r; } }); return wrap(prepare(sql)); };
    try { return await ask(); } finally { w.db.prepare = prepare; }
  };
  const tried = async (make, during, ask) => { const out = []; for (const nth of [1, 2, 3]) { const w = await make(); out.push(await between(w, nth, () => during(w), () => ask(w)).catch((e) => e.code ?? String(e))); } return out; };
  const part = async () => { const w = await clean(MAIN, 15); await w.feed(MAIN, 16, 31); await w.drain(); await w.final(MAIN, 31); return w; };
  const hash = MAIN[21].block.transactions[0];
  const a = await tried(part, (w) => w.s.publish(w.lease), (w) => w.reader.transaction(hash));
  check("a transaction published during the read is found, or absent only up to the older checkpoint", a.every((r) => r.data?.transaction.hash === hash || (r.data === null && r.absence.searched.to === "15" && r.checkpoint.number === "15")), a);
  const c = await tried(part, (w) => w.s.publish(w.lease), (w) => w.reader.coverage());
  check("coverage during a publication shows no gap that does not exist", c.every((r) => r.methods.logs.gaps.length === 0), c);
  const lower = async () => {
    const w = await world({ start: 32, anchor: MAIN[31].block.hash });
    await w.feed(MAIN, 32, 63); await w.drain(); await w.final(MAIN, 63); await w.s.publish(w.lease);
    w.bl = await w.s.acquire("backfill", "backfill-a");
    w.bg = (await w.s.openBackfill(w.bl, { from: 0, to: 31, anchor_hash: ZERO })).generation;
    await w.feed(MAIN, 0, 31, { lease: w.bl, generation: w.bg }); await w.drain("backfill"); await w.final(MAIN, 31, w.bg, w.bl);
    return w;
  };
  const attach = async (w) => w.s.attach(w.bl, { generation: w.bg, independentDigest: await independentDigest(MAIN.slice(0, 32)) });
  const b = await tried(lower, attach, (w) => w.reader.transaction(hash));
  check("a backfill attached during the read never makes its transaction absent", b.every((r) => r === "history_unavailable" || r.data?.transaction.hash === hash), b);
  const lw = await lower();
  const before = await lw.reader.transaction(h("none")).catch((e) => e.detail.missing);
  check("the gaps of an unknown transaction are those of the coverage", canonical(before) === canonical((await lw.reader.coverage()).methods.transactions.gaps) && before.length === 1, before);
  await attach(lw);
  check("after the backfill it is proven absent", canonical((await lw.reader.transaction(h("none"))).absence) === canonical({ proven: true, searched: { from: "0", to: "63" } }));
  // Two halves, so that the order and the place of a gap matter.
  const halves = await world({ start: 64, anchor: MAIN[63].block.hash });
  await halves.feed(MAIN, 64, 95); await halves.drain(); await halves.final(MAIN, 95); await halves.s.publish(halves.lease);
  const hl = await halves.s.acquire("backfill", "backfill-a");
  for (const [from, to, anchor_hash, gap] of [[32, 63, MAIN[31].block.hash, [["0", "31"]]], [0, 31, ZERO, []]]) {
    const { generation } = await halves.s.openBackfill(hl, { from, to, anchor_hash });
    await halves.feed(MAIN, from, to, { lease: hl, generation }); await halves.drain("backfill"); await halves.final(MAIN, to, generation, hl);
    await halves.s.attach(hl, { generation, independentDigest: await independentDigest(MAIN.slice(from, to + 1)) });
    const m = await halves.reader.transaction(h("none")).then((r) => (r.absence.proven ? [] : null), (e) => e.detail.missing.map((g) => [g.from, g.to]));
    check(`backfill ${from}-${to}: the gaps that are left are named`, JSON.stringify(m) === JSON.stringify(gap), m);
  }

  // Final blocks that are not published, and blocks a freeze took back.
  const p = await part();
  check("a final block that is not published is not found", (await p.reader.transaction(hash)).data === null && (await p.reader.transaction(hash)).absence.searched.to === "15");
  const fz = await clean(MAIN, 31);
  await fz.s.freeze({ raised_by: "ingest-a", ancestor: 15 });
  check("nor one that a freeze took back", (await fz.reader.transaction(hash)).absence.searched.to === "15");
  const over = await clean(MAIN, 31), get = over.r2.get.bind(over.r2);
  over.r2.get = async (k) => { over.r2.get = get; await over.s.freeze({ raised_by: "ingest-a", ancestor: 7 }); return get(k); };
  check("a transaction that a freeze overtakes is not given", await codeOf(() => over.reader.transaction(hash)) === "generation_replaced");
  check("a hash is looked up by an index and not by a scan", (() => { const plan = w0plan(over); return plan.length > 0 && !plan.some((x) => /^SCAN (i|w|x)\b/.test(x)) && plan.some((x) => /i USING .*tx_hash=\?/.test(x)); })(), w0plan(over));

  // Pages.
  const g = await clean(MAIN, 15), first = await g.reader.blocks({ from: 0, to: 7 }), pin = { generation: first.generation, checkpoint: first.checkpoint };
  await g.feed(MAIN, 16, 31); await g.drain(); await g.final(MAIN, 31); await g.s.publish(g.lease);
  check("a later page keeps the checkpoint of the first", canonical((await g.reader.blocks({ from: 8, to: 15, pin })).checkpoint) === canonical(first.checkpoint) && (await g.reader.blocks({ from: 8, to: 15 })).checkpoint.number === "31");
  check("and does not go above it", await codeOf(() => g.reader.blocks({ from: 16, to: 23, pin })) === "height_not_final");
  const few = createReader({ chain: "eip155:1", db: g.db, r2: g.r2, budgets: { ...B, read_blocks: 16 } });
  check("one read has a limit", (await few.blocks({ from: 0, to: 15 })).data.length === 16 && await codeOf(() => few.blocks({ from: 0, to: 16 })) === "range_too_large");
  const key = [...g.r2.m.keys()].find((k) => k.includes(g.q("SELECT digest FROM history_windows WHERE from_block = 0")[0].digest)), bytes = g.r2.m.get(key);
  g.r2.m.set(key, bytes.slice(0, 40));
  const damaged = await codeOf(() => g.reader.blocks({ from: 0, to: 7 })); g.r2.m.delete(key);
  check("damaged and missing segments have codes of the contract", damaged === "inconsistent_source" && await codeOf(() => g.reader.blocks({ from: 0, to: 7 })) === "source_unavailable", damaged);

  // A rewind below the served checkpoint, also with windows of other sizes.
  for (const size of [8, 5]) {
    const r = await clean(MAIN, 31), other = makeChain(72, { forkAt: 8 });
    const old = { generation: "gen_1", checkpoint: { number: "31", hash: MAIN[31].block.hash } };
    await r.s.freeze({ raised_by: "ingest-a", ancestor: 15 });
    await r.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "source_stands", reason: "two other sources agree" });
    const o = await r.s.openRewind(r.lease, { ancestor: 7 });
    await r.feed(other, o.resume_from, 31, { generation: o.generation, size }); await r.drain(); await r.final(other, 31, o.generation);
    await r.s.switchTo(r.lease, { generation: o.generation, independentDigest: await independentDigest(other.slice(0, 32)) });
    const at = await r.reader.blocks({ from: 15, to: 15 });
    check(`windows of ${size}: right after the switch the checkpoint is a block of the new branch, and nothing below it is missing`,
      at.checkpoint.hash === other[Number(at.checkpoint.number)].block.hash && at.data[0].block.hash === other[15].block.hash && at.generation === "gen_2" && (await r.reader.coverage()).methods.logs.gaps.length === 0, at.checkpoint);
    check("  and a page of the replaced branch is not continued", await codeOf(() => r.reader.blocks({ from: 0, to: 7, pin: old })) === "generation_replaced");
  }
  // A freeze takes back what was served above the agreed height; a rewind from there replaces it.
  const t = await clean(MAIN, 31), o2 = makeChain(72, { forkAt: 16 }), old = { generation: "gen_1", checkpoint: { number: "31" } };
  await t.s.freeze({ raised_by: "ingest-a", ancestor: 15 });
  await t.s.releaseFreeze({ reviewer: "reviewer", decision: "release", outcome: "source_stands", reason: "two other sources agree" });
  const ro = await t.s.openRewind(t.lease, { ancestor: 15 });
  await t.feed(o2, ro.resume_from, 31, { generation: ro.generation }); await t.drain(); await t.final(o2, 31, ro.generation);
  await t.s.switchTo(t.lease, { generation: ro.generation, independentDigest: await independentDigest(o2.slice(0, 32)) });
  check("after a freeze every older page ends, also when the agreed blocks are the same", await codeOf(() => t.reader.blocks({ from: 16, to: 23, pin: old })) === "generation_replaced");
  // The cheap head says what coverage says, before and after a freeze and a switch.
  const hw = await clean(MAIN, 39), heads = [];
  const agree = async () => { const { methods, ...c } = await hw.reader.coverage(), x = await hw.reader.head(); heads.push(x.checkpoint.number); return canonical(x) === canonical(c); };
  const one = await agree();
  await codeOf(() => hw.s.openRewind(hw.lease, { ancestor: 31 }));
  check("head() gives generation and checkpoint at once, also after a freeze", one && await agree() && heads.join() === "39,31", heads);
  check("head() of an unknown chain is refused", await codeOf(() => createReader({ chain: "eip155:424242", db: hw.db, r2: hw.r2 }).head()) === "chain_not_supported");

  // The rewound partition is final, and the one below it is not yet.
  const y = await clean(MAIN, 15), f3 = makeChain(72, { forkAt: 41 });
  await y.feed(MAIN, 16, 47); await y.drain();
  const yo = await y.s.openRewind(y.lease, { ancestor: 40 });
  await y.feed(f3, yo.resume_from, 47, { generation: yo.generation }); await y.drain(); await y.final(f3, 47, yo.generation);
  await y.s.switchTo(y.lease, { generation: yo.generation, independentDigest: await independentDigest(f3.slice(32, 48)) });
  const yc = (await y.reader.coverage()).checkpoint.number;
  await y.final(f3, 47); await y.s.publish(y.lease);
  check("a switch does not publish over blocks that are not final", yo.from === 32 && yc === "15" && (await y.reader.coverage()).checkpoint.number === "47", yc);
  // The old branch became final and was served while the new one was being built, and then the source changed its mind.
  const v = await clean(MAIN, 15);
  await v.feed(MAIN, 16, 31); await v.drain();
  const vo = await v.s.openRewind(v.lease, { ancestor: 15 });
  await v.final(MAIN, 31); await v.s.publish(v.lease);
  await v.feed(o2, vo.resume_from, 31, { generation: vo.generation }); await v.drain(); await v.final(o2, 31, vo.generation);
  const vs = await v.s.switchTo(v.lease, { generation: vo.generation, independentDigest: await independentDigest(o2.slice(0, 32)) });
  check("served blocks that are replaced without a freeze end the pages as well", vs.served_changed && await codeOf(() => v.reader.blocks({ from: 16, to: 23, pin: old })) === "generation_replaced" && (await v.reader.blocks({ from: 31, to: 31 })).checkpoint.hash === o2[31].block.hash, vs);
}
function w0plan(w) {
  let sql; const prepare = w.db.prepare.bind(w.db);
  w.db.prepare = (s) => { sql = s; return prepare(s); };
  w.reader.transaction(h("none")).catch(() => {}); w.db.prepare = prepare;
  return w.q("EXPLAIN QUERY PLAN " + sql, h("none"), "eip155:1").map((r) => r.detail);
}

// ---- apart from scoring ----
{
  check("a resource of production is refused by name", await codeOf(() => world({ names: { db: "scoring-db" }, production: ["scoring-db"] })) === "production_binding");
  const q = fakeQueue();
  check("one queue for both lanes is refused", await codeOf(() => world({ queues: { forward: q, backfill: q } })) === "backfill_shares_queue");
  const files = readdirSync(ROOT + "worker", { recursive: true }).filter((f) => /\.m?js$/.test(f));
  const users = files.filter((f) => /tools\/history/.test(readFileSync(`${ROOT}worker/${f}`, "utf8")));
  check("no file of the scoring Worker uses the store", files.length > 100 && users.length === 0, users);
  const env = readdirSync(DIR).filter((f) => f.endsWith(".js")).filter((f) => /\benv\.|\bfetch\(|process\.|setInterval|setTimeout/.test(readFileSync(`${DIR}/${f}`, "utf8")));
  check("the store opens no binding, connection or timer by itself", env.length === 0, env);
}

// ---- the same story in the in-memory module (#788) ----
{
  const clock = () => 1_800_000_000_000;
  const coord = mem.createCoordinator({ chain: "eip155:1", clock }), stores = mem.createStores(), queue = mem.createQueue({ clock });
  const { token: fence } = coord.acquire("a");
  const w = await world();
  const story = [];
  for (let a = 0; a < 48; a += 8) {
    await mem.ingestWindow({ coord, stores, queue, fence, partition: "p", window: { from: a, to: a + 7, block_hash: MAIN[a + 7].block.hash } });
    await w.feed(MAIN, a, a + 7);
    if (a === 16) { mem.consumeBatch({ stores, queue, coord }); await w.drain(); mem.markFinalized(stores, "p", 15, { hashAt: (n) => MAIN[n].block.hash }); await w.final(MAIN, 15); }
    const m = mem.watermarks(stores, "p"), d = await w.s.watermarks();
    story.push(mem.STAGES.every((s) => m[s] === d[s]));
  }
  check("the watermarks are those of the in-memory module at every step", story.length === 6 && story.every(Boolean), story);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exit(passed === results.length ? 0 : 1);
