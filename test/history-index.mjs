// #1880: the Chain History index against a full reconstruction of an invented chain.
import { existsSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { appendBlocks, decodeTransfers, fillGap, emptyManifest, INDEX_METHODS, TOPICS } from "../tools/history/index-build.mjs";
import { createReader, READ_LIMITS } from "../tools/history/index-read.mjs";
import * as W from "./fixtures/history-index-world.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)?.slice(0, 900)}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const T0 = Date.parse("2027-01-02T12:00:00.000Z"), ME = { scope: "scope_a", entitlement: 1 }, KINDS = ["native", "erc20", "erc721", "erc1155"];
const SMALL = { page_bytes: 1024, fanout: 3 };

async function build(blocks, { store = W.memoryStore(), chain = "1", generation = "gen_1", batch = 20, start = 0, ...o } = {}) {
  let manifest = emptyManifest({ chain, generation, start, ...SMALL, ...o });
  for (let i = 0; i < blocks.length; i += batch) manifest = await appendBlocks({ store, manifest, blocks: blocks.slice(i, i + batch) });
  return { store, manifest };
}
function serve({ store, manifest }, limits) {
  const s = { manifest, now: T0 };
  s.read = createReader({ store, current: async (c) => (c === s.manifest.chain ? s.manifest : null), secret: "fixture", clock: () => s.now, limits });
  return s;
}
const code = async (p) => { try { await p; return "answered"; } catch (e) { return e.code ?? "crash: " + e.message; } };
/** Every page of a query, with a stop so that a cursor that never ends fails the test. */
async function pages(f, q) { const out = []; let cursor; for (let i = 0; i < 20000; i++) { const r = await f({ ...q, cursor }); out.push(r); cursor = r.page.next_cursor ?? undefined; if (!cursor) return out; } throw new Error("no end"); }
const rowsOf = (ps) => ps.flatMap((p) => p.data);

// What the contract must give for one intended movement.
const shown = (chain, world, who) => (m) => ({ kind: m.kind, direction: m.from === m.to ? "self" : m.from === who ? "out" : "in", block_number: String(m.block), block_hash: world.bh(m.block), timestamp: String(1_700_000_000 + m.block * 12), transaction_hash: m.hash, transaction_index: String(m.tx),
  log_index: m.log === null ? null : String(m.log), sub_index: String(m.sub), token: m.token, token_id: m.token_id, from: m.from, to: m.to, amount: m.amount });
const bare = ({ id, ...r }) => r;

const LAST = 299, world = W.createWorld({ plan: W.mixedPlan(1880) });
const covering = await build(world.blocks(0, LAST)), pointer = await build(world.blocks(0, LAST), { covering: false, batch: 7 });

console.log("against the full reconstruction");
for (const [name, built] of [["row under each key", covering], ["row stored once", pointer]]) {
  const s = serve(built), wrong = [], ids = new Set(); let queries = 0, most = 0;
  for (const who of [...W.USERS, W.ZERO, W.MADE, W.account(0x77)]) for (const kinds of [KINDS, ["native"], ["erc20"], ["erc721"], ["erc1155"], ["erc1155", "native"]]) for (const [from, to, limit] of [[undefined, undefined, 200], [0, LAST, 7], [57, 141, 1], [120, 120, 3]]) {
    const ps = await pages((q) => s.read.transfers("1", ME, q), { address: who, kinds, from, to, limit }), got = rowsOf(ps); queries++; most = Math.max(most, ps.length);
    const want = world.moves(from ?? 0, to ?? LAST).filter((m) => kinds.includes(m.kind) && (m.from === who || m.to === who)).map(shown("1", world, who));
    if (!same(got.map(bare), want) || new Set(got.map((r) => r.id)).size !== got.length || ps.some((p) => p.data.length > limit)) wrong.push([who, kinds, from, to, limit, got.length, want.length]);
    if (limit === 200 && kinds === KINDS) got.forEach((r) => ids.add(r.id));
  }
  check(`${name}: ${queries} transfer queries give exactly what happened, in order, once each`, !wrong.length && queries === 216 && most > 20, wrong.slice(0, 3));
  check(`${name}: every movement has an id of its own`, ids.size === world.moves(0, LAST).length, [ids.size, world.moves(0, LAST).length]);

  const bad = []; let n = 0;
  for (const [addresses, topics] of [[[W.COIN], []], [[W.BUSY], []], [[W.BUSY], [[W.TICK]]], [[W.COIN, W.MULTI, W.BUSY], []], [null, [[TOPICS.transfer]]], [null, [[TOPICS.batch, W.OTHER, W.TICK]]], [[W.COIN], [[W.OTHER], [W.hash("arg", 1)]]], [[W.ART], [null, null, ["0x" + W.USERS[2].slice(2).padStart(64, "0")]]], [[W.account(0x77)], []]]) for (const [from, to, limit] of [[0, LAST, 200], [0, LAST, 7], [99, 101, 1]]) {
    const got = rowsOf(await pages((q) => s.read.logs("1", ME, q), { addresses, topics, from, to, limit })); n++;
    const want = world.logs(from, to).filter((l) => (!addresses || addresses.includes(l.address)) && topics.every((t, i) => !t || t.includes(l.topics[i])));
    if (!same(got, want)) bad.push([addresses, topics, from, to, limit, got.length, want.length]);
  }
  check(`${name}: ${n} log queries give exactly the logs that match`, !bad.length && n === 27, bad.slice(0, 3));
  const lost = [];
  for (const t of world.txs(0, LAST)) { const r = await s.read.transaction("1", t.hash); if (!same(r.data, { block_number: t.block_number, block_hash: t.block_hash, transaction_index: t.transaction_index }) || r.absence) lost.push(t.hash); }
  const none = await s.read.transaction("1", W.hash("never sent"));
  check(`${name}: each transaction is found where it is, and an unknown one is a proven absence`, !lost.length && none.data === null && same(none.absence, { proven: true, searched: { from: "0", to: String(LAST) } }), [lost.length, none]);
}
{
  const all = world.moves(0, LAST), has = (f) => all.some(f);
  check("the invented chain holds every case: self, mint, burn, zero, above 2^53, batch, creation, failed, empty batch", has((m) => m.from === m.to) && has((m) => m.from === W.ZERO) && has((m) => m.to === W.ZERO) && has((m) => m.amount === "0" && m.kind !== "native") && has((m) => m.amount === "0" && m.kind === "native") && has((m) => m.amount === W.MAX256) && has((m) => m.token_id === W.MAX256) && has((m) => m.sub > 1) && has((m) => m.to === W.MADE)
    && world.blocks(0, LAST).some((b) => b.receipts.some((r) => r.status === "0")) && world.logs(0, LAST).some((l) => l.topics[0] === TOPICS.batch && l.data.length === 2 + 64 * 4));
  const again = await build(world.blocks(0, LAST));
  check("the same blocks give the same index, byte for byte", same(again.manifest, covering.manifest) && covering.manifest.runs.every((r) => again.store.objects.get(r.key).equals(covering.store.objects.get(r.key))));
  check("runs are merged: 15 batches leave 3 runs, and their ranges join", same(covering.manifest.runs.map((r) => [r.from, r.to, r.level]), [[0, 179, 2], [180, 239, 1], [240, 299, 1]]), covering.manifest.runs.map((r) => [r.from, r.to, r.level]));
}

console.log("decoding");
{
  const name = (t) => "0x" + Buffer.from(keccak_256(new TextEncoder().encode(t))).toString("hex");
  check("the event names are the hashes of their signatures", TOPICS.transfer === name("Transfer(address,address,uint256)") && TOPICS.single === name("TransferSingle(address,address,address,uint256,uint256)") && TOPICS.batch === name("TransferBatch(address,address,address,uint256[],uint256[])"));
  const [A, B] = W.USERS, good = W.batch(A, B, [["1", "2"], ["3", "4"]]), w = (v) => BigInt(v).toString(16).padStart(64, "0"), set = (i, v) => ({ ...good, data: good.data.slice(0, 2 + i * 64) + w(v) + good.data.slice(2 + (i + 1) * 64) });
  const odd = { "offset past the end": set(0, 4096), "offset not on a word": set(0, 65), "huge offset": set(1, 2n ** 255n), "length past the end": set(2, 99), "huge length": set(2, 2n ** 200n), "two lists of unequal length": set(5, 1), "data cut short": { ...good, data: good.data.slice(0, -2) },
    "an old NFT without indexed fields": { ...W.erc721(W.ART, A, B, "1"), topics: [TOPICS.transfer], data: "0x" + w(A) + w(B) + w(1) }, "bytes above an address": { ...W.erc20(W.COIN, A, B, "1"), topics: [TOPICS.transfer, "0x" + "f".repeat(64), good.topics[3]] }, "an amount of two words": { ...W.erc20(W.COIN, A, B, "1"), data: "0x" + w(1) + w(2) } };
  check("a transfer event that breaks its standard is not decoded and does not crash", Object.values(odd).every((l) => decodeTransfers(l) === null), Object.entries(odd).filter(([, l]) => decodeTransfers(l) !== null).map(([k]) => k));
  const s = serve(await build(W.createWorld({ plan: (n) => (n === 1 ? [{ from: A, to: W.ART, input: "0x01", logs: [{ ...odd["an old NFT without indexed fields"], moves: [] }] }] : []) }).blocks(0, 2)));
  check("it stays readable as a log and is counted in the coverage answer", (await s.read.logs("1", ME, { addresses: [W.ART], from: 0, to: 2 })).data.length === 1 && (await s.read.coverage("1")).undecoded === 1 && (await s.read.transfers("1", ME, { address: A })).data.length === 0);
}

console.log("what is not known");
{
  const all = world.blocks(0, 99), cut = structuredClone(all); cut[40] = { number: 40, missing: "source_pruned" }; cut[41] = { number: 41, missing: "source_pruned" };
  cut[60].receipts = null; cut[70].transactions = null;
  const s = serve(await build(cut)), ask = (q) => s.read.transfers("1", ME, { address: W.USERS[0], ...q });
  check("a range that touches a missing block is refused with the gap", await code(ask({})) === "history_unavailable" && await code(ask({ from: 41, to: 50 })) === "history_unavailable");
  check("the first and the last height of a gap are part of it", (await Promise.all([[30, 40], [41, 50], [40, 40], [41, 41]].map(([from, to]) => code(ask({ from, to }))))).every((c) => c === "history_unavailable") && (await Promise.all([[30, 39], [42, 50]].map(([from, to]) => code(ask({ from, to }))))).every((c) => c === "answered"));
  let e; try { await ask({ from: 10, to: 50, kinds: ["erc20"] }); } catch (x) { e = x; }
  check("the refusal names the kind, the heights and the reason", same(e.missing, [{ method: "transfers.erc20", from: "40", to: "41", reason: "source_pruned" }]), e?.missing);
  const fine = rowsOf(await pages((q) => ask(q), { from: 42, to: 59, limit: 3 }));
  check("a range beside the gap is complete", same(fine.map(bare), world.moves(42, 59).filter((m) => [m.from, m.to].includes(W.USERS[0])).map(shown("1", world, W.USERS[0]))), fine.length);
  check("logs are refused over the same gap", await code(s.read.logs("1", ME, { addresses: [W.COIN], from: 30, to: 45 })) === "history_unavailable");
  check("an unknown transaction is not a proven absence while blocks are missing; a known one is found", await code(s.read.transaction("1", W.hash("never sent"))) === "history_unavailable" && (await s.read.transaction("1", world.txs(0, 30)[0].hash)).data !== null);
  const c = await s.read.coverage("1"), m = Object.fromEntries(c.methods.map((x) => [x.method, x]));
  check("without receipts a block counts for transactions only; without bodies for nothing", same(m.transactions.gaps.map((g) => [g.from, g.to]), [["40", "41"], ["70", "70"]]) && same(m.logs.gaps.map((g) => [g.from, g.to]), [["40", "41"], ["60", "60"], ["70", "70"]]) && same(m["transfers.native"].gaps.length, 3), m);
  check("ranges and gaps of each view fill 0 to the checkpoint exactly", c.methods.length === INDEX_METHODS.length && c.methods.every((x) => { let at = 0; for (const r of [...x.ranges, ...x.gaps].sort((a, b) => a.from - b.from)) { if (+r.from !== at) return false; at = +r.to + 1; } return at === 100; }));

  const late = serve(await build(world.blocks(50, 99), { start: 50 }));
  check("an index that starts later says so, and is complete from there", await code(late.read.transfers("1", ME, { address: W.USERS[0] })) === "history_unavailable" && (await late.read.transfers("1", ME, { address: W.USERS[0], from: 50 })).page.searched.from === "50");

  const faults = {
    "a log hole": [(b) => b.receipts.find((r) => r.logs.length > 1).logs.splice(0, 1), "not_ingested"], "two logs at one index": [(b) => { const l = b.receipts.find((r) => r.logs.length).logs; l.push({ ...l[0], data: "0xff" }); }, "sources_disagree"],
    "a log of another block": [(b) => { b.receipts.find((r) => r.logs.length).logs[0].block_hash = W.hash("x"); }, "sources_disagree"], "a receipt missing": [(b) => b.receipts.pop(), "sources_disagree"],
    "receipts in the wrong order": [(b) => b.receipts.reverse(), "sources_disagree"], "a transaction missing": [(b) => b.transactions.pop(), "sources_disagree"],
  };
  const at = all.findIndex((b) => b.receipts.length > 1 && b.receipts.some((r) => r.logs.length > 1)), missed = [];
  for (const [k, [f, reason]] of Object.entries(faults)) { const bs = structuredClone(all.slice(0, at + 2)); f(bs[at]); const g = (await build(bs)).manifest.gaps.logs; if (!same(g, [[at, at, reason]])) missed.push([k, g]); }
  check("logs or receipts that are cut, mixed or contradictory make a gap, not a shorter list", !missed.length, missed);
  const twice = structuredClone(all); for (const b of twice) for (const r of b.receipts) r.logs = [...r.logs, ...structuredClone(r.logs)].reverse();
  check("logs delivered twice and out of order give the same index", same((await build(twice)).manifest, (await build(all)).manifest));
  const old = serve(await build(W.createWorld({ plan: (n) => (n === 3 ? [{ from: W.USERS[0], to: W.USERS[1], value: "5", old: true }] : []) }).blocks(0, 5)));
  check("before receipts had a status, a value is not known to have moved: native transfers are a gap there, logs are not", await code(old.read.transfers("1", ME, { address: W.USERS[0], kinds: ["native"] })) === "history_unavailable" && (await old.read.transfers("1", ME, { address: W.USERS[0], kinds: ["erc20"] })).data.length === 0);
  const broken = structuredClone(all.slice(0, 5)); broken[3].block.parent_hash = W.hash("x");
  const order = [all[0], all[2]], end = [all[0], { number: 1, missing: "not_ingested" }];
  check("blocks that do not connect, skip a height or end unknown are refused", (await Promise.all([broken, order, end].map((b) => code(build(b))))).every((x) => x.startsWith("crash: history-index:")));
}

console.log("cursors");
{
  const built = await build(world.blocks(0, 99)), s = serve(built), q = { address: W.USERS[1], limit: 5 }, ask = (o = {}, who = ME, chain = "1") => s.read.transfers(chain, who, { ...q, ...o });
  const first = await ask(), cursor = first.page.next_cursor;
  check("a cursor works again and gives the same page", same((await ask({ cursor })).data, (await ask({ cursor })).data) && same((await ask({ cursor, limit: 3 })).data, (await ask({ cursor })).data.slice(0, 3)));
  const other = { "another address": ask({ cursor, address: W.USERS[2] }), "other kinds": ask({ cursor, kinds: ["erc20"] }), "another range": ask({ cursor, from: 1 }), "another key": ask({ cursor }, { scope: "scope_b", entitlement: 1 }), "changed rights": ask({ cursor }, { scope: "scope_a", entitlement: 2 }),
    "another list": s.read.logs("1", ME, { addresses: [W.USERS[1]], from: 0, to: 9, cursor }), "a changed letter": ask({ cursor: (cursor[5] === "A" ? "B" : "A") + cursor.slice(1) }), "no signature": ask({ cursor: cursor.split(".")[0] }), "nonsense": ask({ cursor: "x" }), "a number": ask({ cursor: 5 }), "too long": ask({ cursor: "a".repeat(5000) + ".b" }) };
  const got = Object.fromEntries(await Promise.all(Object.entries(other).map(async ([k, p]) => [k, await code(p)])));
  check("a cursor of another query, kind, range, key, right or list is refused, and so is a changed one", Object.values(got).every((x) => x === "cursor_invalid"), got);
  const world2 = W.createWorld({ chain: "10", plan: W.mixedPlan(1880) }), s2 = serve(await build(world2.blocks(0, 99), { chain: "10" }));
  check("a cursor of another chain is refused, and an unknown chain too", await code(s2.read.transfers("10", ME, { ...q, cursor })) === "cursor_invalid" && await code(ask({}, ME, "5")) === "chain_not_supported");
  const open = JSON.parse(Buffer.from(cursor.split(".")[0], "base64url")), text = JSON.stringify(open);
  check("a cursor shows no caller and no address", !text.includes("scope_a") && !text.includes(W.USERS[1].slice(2)), open);

  s.now = T0 + 899_000; const later = await ask({ cursor });
  check("a later page keeps the end time of the first", later.page.cursor_expires_at === first.page.cursor_expires_at && first.page.cursor_expires_at === new Date(T0 + 900_000).toISOString(), [first.page, later.page]);
  s.now = T0 + 900_000; check("after 15 minutes it is expired", await code(ask({ cursor: later.page.next_cursor })) === "cursor_expired"); s.now = T0;

  // New blocks become final between two pages.
  const seen = [first]; let c = cursor, n = 100;
  while (c) { s.manifest = await appendBlocks({ store: built.store, manifest: s.manifest, blocks: world.blocks(n, n + 1) }); n += 2; const p = await ask({ cursor: c }); seen.push(p); c = p.page.next_cursor; }
  check("all pages are read at the first checkpoint while the chain grows", n > 110 && seen.every((p) => p.checkpoint.number === "99") && same(rowsOf(seen).map(bare), world.moves(0, 99).filter((m) => [m.from, m.to].includes(W.USERS[1])).map(shown("1", world, W.USERS[1]))) && (await ask()).checkpoint.number === String(n - 1), n);
  check("a height above the checkpoint is not final, and not empty", await code(ask({ to: 5000 })) === "height_not_final");

  // A reorganization: blocks from 80 are others, in a new generation. From 90 they hold the same movements as before.
  const forked = W.createWorld({ plan: (b) => W.mixedPlan(b < 80 || b > 89 ? 1880 : 7)(b), branch: (b) => (b < 80 ? "main" : "fork") }), next = await build(forked.blocks(0, 99), { store: built.store, generation: "gen_2" });
  const before = rowsOf(await pages((x) => serve(built).read.transfers("1", ME, x), { ...q, limit: 200 }));
  s.manifest = next.manifest;
  check("after the switch an old cursor is refused and not mixed", await code(ask({ cursor })) === "generation_replaced");
  const after = rowsOf(await pages((x) => s.read.transfers("1", ME, x), { ...q, limit: 9 }));
  check("the new generation gives its own history only", same(after.map(bare), forked.moves(0, 99).filter((m) => [m.from, m.to].includes(W.USERS[1])).map(shown("1", forked, W.USERS[1]))));
  const ids = (rows, f) => rows.filter((r) => f(+r.block_number)).map((r) => r.id);
  check("ids are equal where the block is the same, and never where it was replaced", same(ids(before, (b) => b < 80), ids(after, (b) => b < 80)) && !ids(before, (b) => b >= 80).some((i) => ids(after, (b) => b >= 80).includes(i)) && ids(before, (b) => b >= 80).length > 0);
  const objects = new Set(built.store.objects.keys());
  check("the earlier generation is still whole beside it", built.manifest.runs.every((r) => objects.has(r.key)) && same(rowsOf(await pages((x) => serve(built).read.transfers("1", ME, x), { ...q, limit: 200 })), before));
}

console.log("damage and limits");
{
  const built = await build(world.blocks(0, 99)), s = serve(built), ask = (o) => s.read.transfers("1", ME, { address: W.USERS[0], ...o });
  const wrong = [];
  for (const r of built.manifest.runs) for (let i = 0; i < r.bytes; i += 997) {
    const good = built.store.objects.get(r.key), bad = Buffer.from(good); bad[i] ^= 1; built.store.objects.set(r.key, bad);
    const got = []; for (const k of W.USERS) got.push(await code(s.read.transfers("1", ME, { address: k, limit: 200 })));
    built.store.objects.set(r.key, good);
    if (got.some((g) => !["answered", "inconsistent_source"].includes(g))) wrong.push([i, got]);
  }
  const root = built.manifest.runs[0], good = built.store.objects.get(root.key), bad = Buffer.from(good); bad[root.root.offset + 3] ^= 1; built.store.objects.set(root.key, bad);
  check("one changed byte is either not read or refused, never shown", !wrong.length && await code(ask()) === "inconsistent_source", wrong.slice(0, 2));
  built.store.objects.delete(root.key); check("a missing object is an outage, not an empty list", await code(ask()) === "source_unavailable"); built.store.objects.set(root.key, good);

  const V = READ_LIMITS, H = W.hash("t");
  const invalid = [ask({ limit: 0 }), ask({ limit: V.page_max + 1 }), ask({ limit: 1.5 }), ask({ address: "0x1" }), ask({ kinds: [] }), ask({ kinds: ["internal"] }), ask({ from: -1 }), ask({ from: 9, to: 3 }), ask({ from: "1" }),
    ...[{}, { topics: [null, [H]] }, { addresses: [] }, { addresses: [W.COIN], topics: [[]] }, { addresses: Array.from({ length: 11 }, (_, i) => W.account(i + 20)) }, { topics: [Array.from({ length: 11 }, (_, i) => W.hash(i))] }, { addresses: [W.COIN], topics: [[H], [H], [H], [H], [H]] }, { topics: [["0x1"]] }].map((o) => s.read.logs("1", ME, { from: 0, to: 9, ...o })), s.read.logs("1", ME, { addresses: [W.COIN], to: 9 }), s.read.transaction("1", "0x1")];
  const codes = await Promise.all(invalid.map(code));
  check("what the contract does not allow is refused before the store is asked", codes.every((c) => c === "invalid_params"), codes);
  check("a log range over 2,000 blocks is refused, and so is a caller without a scope", await code(s.read.logs("1", ME, { addresses: [W.COIN], from: 0, to: 2000 })) === "range_too_large" && await code(s.read.transfers("1", {}, { address: W.USERS[0] })) === "access_denied");
}
{
  // One contract with 30,000 events, and one rare event among them.
  const busy = W.createWorld({ plan: (n) => [{ from: W.USERS[0], to: W.BUSY, input: "0x01", logs: Array.from({ length: 300 }, (_, i) => (n === 77 && i === 150 ? W.event(W.BUSY, [W.TICK, W.hash("rare")]) : W.erc20(W.BUSY, W.USERS[1], W.USERS[2], String(n * 1000 + i)))) }] });
  const s = serve(await build(busy.blocks(0, 99), { page_bytes: 16384, fanout: 8 })), q = { address: W.USERS[1], limit: 200 };
  const ps = await pages((x) => s.read.transfers("1", ME, x), q), got = rowsOf(ps), worst = Math.max(...ps.map((p) => p.cost.reads));
  check("30,000 entries of one address: all pages together are complete, and no page reads more than 20 objects", got.length === 29999 && same(got.map(bare), busy.moves(0, 99).filter((m) => m.kind === "erc20").map(shown("1", busy, W.USERS[1]))) && worst <= 20, [got.length, worst]);
  const rare = await pages((x) => s.read.logs("1", ME, x), { addresses: [W.BUSY], topics: [null, [W.hash("rare")]], from: 0, to: 99 });
  check("a filter that matches almost nothing ends each page at its budget, goes on with the cursor and finds it", rowsOf(rare).length === 1 && rare.length >= 15 && rare.every((p) => p.cost.entries <= READ_LIMITS.scan_entries && p.cost.reads <= READ_LIMITS.page_reads), [rare.length, rowsOf(rare).length]);
  const tight = serve({ store: covering.store, manifest: covering.manifest }, { page_reads: 1, scan_entries: 1 }), slow = rowsOf(await pages((x) => tight.read.transfers("1", ME, x), { address: W.USERS[0], limit: 50 }));
  check("with the smallest budget every page still goes forward and nothing is lost", same(slow, rowsOf(await pages((x) => serve(covering).read.transfers("1", ME, x), { address: W.USERS[0] }))));
}

{
  // Older history that arrives later, in pieces and out of order, under the same generation.
  const store = W.memoryStore(); let { manifest } = await build(world.blocks(120, LAST), { store, start: 120, batch: 20 });
  const s = serve({ store, manifest }), ask = (q = {}) => s.read.transfers("1", ME, { address: W.USERS[1], from: 120, limit: 9, ...q }), first = await ask(), early = world.txs(0, 39)[0];
  check("before it is filled, the gap is named and an old transaction is not called absent", await code(ask({ from: 0 })) === "history_unavailable" && await code(s.read.transaction("1", early.hash)) === "history_unavailable");
  for (const [from, to] of [[40, 79], [100, 119], [0, 39], [80, 99]]) {
    const was = JSON.stringify(s.manifest), next = await fillGap({ store, manifest: s.manifest, blocks: world.blocks(from, to) });
    if (JSON.stringify(s.manifest) !== was) check("the manifest before stays as it was", false);
    s.manifest = next;
    const c = (await s.read.coverage("1")).methods[0], bad = s.manifest.runs.some((r, i, a) => i && r.from <= a[i - 1].to);
    if (from === 40) check("one filled piece is served between two gaps", same(c.ranges, [{ from: "40", to: "79" }, { from: "120", to: "299" }]) && same(c.gaps.map((g) => [g.from, g.to, g.reason]), [["0", "39", "not_ingested"], ["80", "119", "not_ingested"]]), c);
    if (bad) check("runs never overlap", false, s.manifest.runs);
  }
  const all = (await pages((q) => s.read.transfers("1", ME, q), { address: W.USERS[1], limit: 200 })), want = world.moves(0, LAST).filter((m) => [m.from, m.to].includes(W.USERS[1])).map(shown("1", world, W.USERS[1]));
  check("filled completely, every answer is that of an index built in one go", same(rowsOf(all).map(bare), want) && INDEX_METHODS.every((k) => !s.manifest.gaps[k].length) && (await s.read.transaction("1", early.hash)).data?.block_number === early.block_number && s.manifest.undecoded === covering.manifest.undecoded, s.manifest.gaps);
  const rest = [...first.data, ...rowsOf(await pages((q) => ask({ ...q, cursor: q.cursor ?? first.page.next_cursor }), {}))];
  check("a cursor from before goes on over the same rows", same(rest.map(bare), want.filter((m) => Number(m.block_number) >= 120)), rest.length);

  const hole = await build(world.blocks(40, 79), { store, start: 40 }), other = W.createWorld({ plan: W.mixedPlan(7), branch: () => "fork" }), no = async (f) => { try { await f; return "taken"; } catch (e) { return e.message; } };
  const join = await appendBlocks({ store, manifest: hole.manifest, blocks: world.blocks(80, 99) });
  check("blocks of another branch do not connect above", /do not connect/.test(await no(fillGap({ store, manifest: join, blocks: other.blocks(20, 39) }))));
  check("heights that are indexed, or above the last one, are not filled again", /not in a gap/.test(await no(fillGap({ store, manifest: join, blocks: world.blocks(30, 40) }))) && /not in a gap/.test(await no(fillGap({ store, manifest: join, blocks: world.blocks(100, 101) }))));
  const low = await fillGap({ store, manifest: join, blocks: world.blocks(0, 9) });
  check("nor below", /do not connect/.test(await no(fillGap({ store, manifest: low, blocks: other.blocks(10, 19) }))));
  check("a run never spans what is still missing", low.runs.every((r) => r.to < 10 || r.from >= 40), low.runs.map((r) => [r.from, r.to]));
  const old = await fillGap({ store, manifest: join, blocks: world.blocks(20, 39).map((x, i) => (i === 4 ? { ...x, receipts: null } : x)) });
  const strange = W.createWorld({ plan: (n) => (n < 2 ? [{ from: W.USERS[0], to: W.COIN, input: "0x01", logs: [W.event(W.COIN, [TOPICS.transfer])] }] : []) }), late = await build(strange.blocks(1, 3), { store, start: 1 });
  check("events that could not be read are counted in a filled gap too", (await fillGap({ store, manifest: late.manifest, blocks: strange.blocks(0, 0) })).undecoded === 2 && late.manifest.undecoded === 1);
  check("a filled block without receipts is a gap of its own", same(old.gaps.logs, [[0, 19, "not_ingested"], [24, 24, "not_ingested"]]) && same(old.gaps.transactions, [[0, 19, "not_ingested"]]), old.gaps);
}
{
  // The history may take its checkpoint back, and it may change while the pages are read.
  const built = await build(world.blocks(0, 99)), low = { ...built.manifest, checkpoint: { number: "49", hash: world.bh(49) } }, s = serve({ store: built.store, manifest: low });
  const above = world.txs(50, 99)[0], under = world.txs(0, 49).at(-1), r = await s.read.transaction("1", above.hash), list = rowsOf(await pages((q) => s.read.transfers("1", ME, q), { address: W.USERS[1], limit: 20 }));
  check("nothing above a checkpoint that went back is shown", r.data === null && r.absence.searched.to === "49" && (await s.read.transaction("1", under.hash)).data && list.length && list.every((m) => Number(m.block_number) < 50) && await code(s.read.transfers("1", ME, { address: W.USERS[1], to: 50 })) === "height_not_final", r);
  const turn = (to) => { let n = 0; return createReader({ store: built.store, secret: "fixture", clock: () => T0, current: async () => (n++ ? to : built.manifest) }); }, asks = [(x) => x.transfers("1", ME, { address: W.USERS[1], limit: 5 }), (x) => x.logs("1", ME, { addresses: [W.COIN], from: 0, to: 60 }), (x) => x.transaction("1", above.hash), (x) => x.transaction("1", W.hash("nobody"))];
  for (const [name, to] of [["another generation", { ...built.manifest, generation: "gen_2" }], ["a lower checkpoint", low]]) check(`${name} during the read: the answer is withdrawn`, same(await Promise.all(asks.map((f) => code(f(turn(to))))), Array(4).fill("generation_replaced")));
  check("a lower checkpoint above the range that was read changes nothing", await code(turn(low).transaction("1", under.hash)) === "answered" && await code(turn(low).logs("1", ME, { addresses: [W.COIN], from: 0, to: 49 })) === "answered");
}

{
  // Found in the independent check of #1907: two branches may never stand behind one query or in one index unseen.
  const store = W.memoryStore(), mixed = W.createWorld({ plan: (n) => W.mixedPlan(n < 12 ? 1880 : 7)(n), branch: (n) => (n < 12 ? "main" : "fork") });
  const a = (await build(world.blocks(0, 40), { store })).manifest, b = (await build(mixed.blocks(0, 60), { store })).manifest, s = serve({ store, manifest: a }), ask = (q = {}) => s.read.transfers("1", ME, { address: W.USERS[1], limit: 3, ...q });
  const cursor = (await ask()).page.next_cursor; s.manifest = b;
  check("replaced blocks under the same generation name: a cursor is refused", await code(ask({ cursor })) === "generation_replaced", await code(ask({ cursor })));
  s.manifest = (await build(mixed.blocks(0, 40), { store })).manifest;
  check("also when the height is the same", await code(ask({ cursor })) === "generation_replaced");
  s.manifest = await appendBlocks({ store, manifest: a, blocks: world.blocks(41, 90) });
  check("a cursor goes on when the same branch grew", await code(ask({ cursor })) === "answered");
  const swap = (from, to) => { let n = 0; return createReader({ store, secret: "fixture", clock: () => T0, current: async () => (n++ ? to : from) }); };
  check("replaced during the read under the same name: the answer is withdrawn", same(await Promise.all([b, { ...b, checkpoint: { number: "20", hash: mixed.bh(20) } }].map((m) => code(swap(a, m).transfers("1", ME, { address: W.USERS[1], to: 15 })))), ["generation_replaced", "generation_replaced"]));
  s.manifest = { ...a, checkpoint: { number: "20", hash: mixed.bh(20) } };
  check("a checkpoint that is not on the indexed branch is not served", await code(ask()) === "source_unavailable");

  const other = W.createWorld({ plan: W.mixedPlan(7), branch: () => "fork" }), no = async (f) => { try { await f; return "taken"; } catch (e) { return e.message; } };
  const holed = await appendBlocks({ store, manifest: emptyManifest({ chain: "1", generation: "gen_1", ...SMALL }), blocks: [...world.blocks(0, 10), { number: 11, missing: "source_pruned" }, ...other.blocks(12, 20)] });
  s.manifest = holed;
  {
    const t = (h, at) => h.read.transaction("1", at.hash), ask = (from, to) => s.read.logs("1", ME, { addresses: [W.COIN], from, to }), low = world.txs(0, 10)[0], high = other.txs(12, 20)[0];
    check("an answer below an unproven link names it, because its checkpoint is above", same([(await ask(5, 10)).unlinked, (await t(s, low)).unlinked], [["12"], ["12"]]), [(await ask(5, 10)).unlinked, (await t(s, low)).unlinked]);
    check("an answer above it has nothing to name", same([(await ask(12, 20)).unlinked, (await t(s, high)).unlinked], [[], []]));
    const back = serve({ store, manifest: { ...holed, checkpoint: { number: "9", hash: world.bh(9) } } });
    check("neither has one whose checkpoint is below it too, nor its coverage", same([(await t(back, low)).unlinked, (await back.read.coverage("1")).unlinked, (await back.read.logs("1", ME, { addresses: [W.COIN], from: 0, to: 9 })).unlinked], [[], [], []]));
    const edge = serve({ store, manifest: { ...holed, checkpoint: { number: "12", hash: other.bh(12) } } });
    check("a checkpoint exactly at that height counts", same((await t(edge, low)).unlinked, ["12"]));
  }
  check("after a missing height the link is named as not proven", same((await s.read.coverage("1")).unlinked, ["12"]), (await s.read.coverage("1")).unlinked);
  check("the missing height cannot be filled when the two sides are different branches", /do not connect/.test(await no(fillGap({ store, manifest: holed, blocks: world.blocks(11, 11) }))) && /do not connect/.test(await no(fillGap({ store, manifest: holed, blocks: other.blocks(11, 11) }))));
  const fair = await appendBlocks({ store, manifest: emptyManifest({ chain: "1", generation: "gen_1", ...SMALL }), blocks: [...world.blocks(0, 10), { number: 11, missing: "source_pruned" }, ...world.blocks(12, 20)] });
  s.manifest = await fillGap({ store, manifest: fair, blocks: world.blocks(11, 11) });
  check("when it is filled, the link is proven and the answers are whole", same((await s.read.coverage("1")).unlinked, []) && same(rowsOf(await pages((q) => s.read.transfers("1", ME, q), { address: W.USERS[1], limit: 9 })).map(bare), world.moves(0, 20).filter((m) => [m.from, m.to].includes(W.USERS[1])).map(shown("1", world, W.USERS[1]))), s.manifest.runs);
  const at = (anchor, w) => no(appendBlocks({ store, manifest: emptyManifest({ chain: "1", generation: "gen_1", start: 12, anchor, ...SMALL }), blocks: w.blocks(12, 14) }));
  check("a start above 0 takes the hash of the block before it", await at(world.bh(11), world) === "taken" && /does not follow/.test(await at(world.bh(11), other)));
}
{
  // What a page says it searched, letter case, and limits.
  const store = W.memoryStore(), tail = W.createWorld({ plan: (n) => W.mixedPlan(n < 30 ? 1880 : 7)(n), branch: (n) => (n < 30 ? "main" : "tail") }), one = (await build(world.blocks(0, 40), { store })).manifest, two = (await build(tail.blocks(0, 45), { store })).manifest;
  const low = { address: W.USERS[1], to: 15, limit: 2 }, h = serve({ store, manifest: one }), held = (await h.read.transfers("1", ME, low)).page.next_cursor; h.manifest = two;
  check("blocks replaced above the range: the cursor is refused, because its checkpoint is gone", await code(h.read.transfers("1", ME, { ...low, cursor: held })) === "generation_replaced");
  let turns = 0; const moving = createReader({ store, secret: "fixture", clock: () => T0, current: async () => (turns++ ? two : one) });
  check("the same during the read", await code(moving.transfers("1", ME, low)) === "generation_replaced");
  const side = W.createWorld({ plan: W.mixedPlan(7), branch: () => "side" }), hole = { number: 21, missing: "source_pruned" }, parts = (w) => appendBlocks({ store, manifest: emptyManifest({ chain: "1", generation: "gen_1", ...SMALL }), blocks: [...w.blocks(0, 20), hole, ...world.blocks(22, 40)] });
  h.manifest = await parts(world); const under = (await h.read.transfers("1", ME, low)).page.next_cursor; h.manifest = await parts(side);
  check("blocks replaced below a missing height, under the same checkpoint: the cursor is refused", await code(h.read.transfers("1", ME, { ...low, cursor: under })) === "generation_replaced");
  for (const layout of [covering, pointer]) check("each layout knows the hash of a block inside a run", await code(serve({ store: layout.store, manifest: { ...layout.manifest, checkpoint: { number: "150", hash: world.bh(150) } } }).read.coverage("1")) === "answered");
  const halves = (await build(world.blocks(0, 39), { store })).manifest, first = halves.runs[0], n = world.logs(0, first.to).filter((l) => l.address === W.COIN).length, full = await serve({ store, manifest: halves }).read.logs("1", ME, { addresses: [W.COIN], from: 0, to: 39, limit: n });
  check("a page that is full at the end of a run names that run's last block", full.data.length === n && full.page.next_cursor && full.page.searched.to === String(first.to), [n, first.to, full.page]);
  const nobody = await pages((x) => serve(covering, { page_reads: 2 }).read.transfers("1", ME, x), { address: W.account(0x77) });
  check("an address without entries is searched in steps too", nobody.length > 1 && !rowsOf(nobody).length && nobody.at(-1).page.searched.to === String(LAST), nobody.length);
  const s = serve(covering, { scan_entries: 5 }), q = { addresses: [W.COIN], topics: [null, [W.hash("no such thing")]], from: 10, to: 60 }, ps = await pages((x) => s.read.logs("1", ME, x), q);
  const spans = ps.map((p) => [Number(p.page.searched.from), Number(p.page.searched.to)]);
  check("an empty page with a cursor does not claim the blocks it did not reach", ps[0].data.length === 0 && ps.length > 3 && spans[0][0] === 10 && spans[0][1] < 60 && spans.at(-1)[1] === 60 && spans.every(([a, b], i) => a <= b && (!i || a === spans[i - 1][1] || a === spans[i - 1][1] + 1)), spans);
  const r = serve(covering), up = (h) => "0x" + h.slice(2).toUpperCase(), t = world.txs(0, LAST)[3];
  check("hashes and topics are accepted in any letter case", same((await r.read.transaction("1", up(t.hash))).data, (await r.read.transaction("1", t.hash)).data) && same((await r.read.logs("1", ME, { addresses: null, topics: [[up(TOPICS.transfer)]], from: 0, to: 50 })).data, (await r.read.logs("1", ME, { addresses: null, topics: [[TOPICS.transfer]], from: 0, to: 50 })).data));
  const few = serve(covering, { page_reads: 6 }), list = await pages((x) => few.read.transfers("1", ME, x), { address: W.USERS[0], limit: 200 });
  const free = await pages((x) => r.read.transfers("1", ME, x), { address: W.USERS[0], limit: 200 });
  // It is looked at between steps, so a page can go over it by the way down one run for each of the four kinds.
  check("the limit on page reads ends a page, and nothing is lost", list.length > 10 * free.length && list.every((p) => p.cost.reads <= 26) && same(rowsOf(list), rowsOf(free)), [list.length, free.length, Math.max(...list.map((p) => p.cost.reads))]);
  const c = (await r.read.transfers("1", ME, { address: W.USERS[0], limit: 3 })).page.next_cursor; r.manifest = { ...covering.manifest, checkpoint: { number: "100", hash: world.bh(100) } };
  check("a cursor above the current checkpoint is refused", await code(r.read.transfers("1", ME, { address: W.USERS[0], limit: 3, cursor: c })) === "source_unavailable");
  const wrong = structuredClone(world.blocks(0, 5)), k = wrong.findIndex((x) => x.transactions.length); wrong[k].transactions[0].block_hash = W.hash("elsewhere");
  check("a transaction that names another block is a gap", (await build(wrong)).manifest.gaps.transactions.some(([a]) => a === k));
}

// The contract of #1873 is in a pull request of its own. Its schemas are used as soon as they are there.
const spec = new URL("../scripts/chain-history-spec.mjs", import.meta.url);
if (existsSync(spec)) {
  const { SCHEMAS, LIMITS, ERRORS, TRANSFER_KINDS, COVERAGE_METHODS } = await import(spec), { makeValidator } = await import("./lib/schema-lite.mjs"), v = makeValidator({ $defs: SCHEMAS });
  const s = serve(covering), t = await s.read.transfers("1", ME, { address: W.USERS[0], limit: 200 }), l = await s.read.logs("1", ME, { addresses: [W.COIN], from: 0, to: 99 });
  const bad = [...t.data.flatMap((x) => v("Transfer", x)), ...l.data.flatMap((x) => v("Log", x)), ...v("Page", t.page), ...v("Page", l.page), ...v("Checkpoint", t.checkpoint)];
  check("rows, pages and checkpoints fit the proposed contract", !bad.length, bad.slice(0, 3));
  check("limits, kinds and methods are those of the contract", ["page_default", "page_max", "cursor_ttl_s", "log_range_blocks", "log_addresses", "topic_alternatives"].every((k) => LIMITS[k] === READ_LIMITS[k]) && same([...TRANSFER_KINDS], KINDS) && INDEX_METHODS.every((m) => COVERAGE_METHODS.includes(m)));
  check("each refusal has a code in the contract", ["invalid_params", "access_denied", "chain_not_supported", "source_unavailable", "inconsistent_source", "history_unavailable", "height_not_final", "cursor_invalid", "cursor_expired", "generation_replaced", "range_too_large"].every((c) => c in ERRORS));
} else console.log("  – contract schemas: not applicable yet (#1873 is not merged)");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
