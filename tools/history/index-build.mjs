// Chain History index, builder (#1880, parent #1871). Design: docs/architecture/history-index.md.
//
// Turns final blocks into immutable index runs: transaction hash, transfers by
// address, and logs by contract and by first topic. One run covers one unbroken
// block range and is one object, stored under its own digest. Runs of equal level
// are merged, so a lookup opens a few runs and never all of them.
//
// The store is injected: { put(key, bytes), getRange(key, offset, length) }.
// Stored history, forks and generations are #1879's. This module takes blocks that are
// already final and checks that they connect. Replaced history is a new generation
// with a manifest of its own. A gap is filled with `fillGap` in the same generation.
//
// A block: { block: Block, transactions: [Transaction] | null, receipts: [Receipt] | null }
// in the REST shapes of the Chain History contract (#1873), or
// { number, missing: reason } for a height that nobody could read.

import { createHash } from "node:crypto";

export const INDEX_SCHEMA = "history-index/1";
export const INDEX_METHODS = Object.freeze(["transactions", "logs", "transfers.native", "transfers.erc20", "transfers.erc721", "transfers.erc1155"]);
export const DEFAULTS = Object.freeze({ page_bytes: 16384, fanout: 8, covering: true, max_gaps: 1000 });
export const TOPICS = Object.freeze({
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  single: "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62",
  batch: "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb",
});
const GAP_REASONS = new Set(["not_ingested", "source_pruned", "sources_disagree", "no_right", "expired"]);

const HASH = /^0x[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/, DATA = /^0x([0-9a-f]{2})*$/, INT = /^(0|[1-9][0-9]*)$/;
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pad = (n, width) => String(n).padStart(width, "0");

/** Sorts as block, transaction, log, place in the log. What has no log comes before the logs of its transaction. */
export const position = (block, tx = 0, log = null, sub = 0) => `${pad(block, 12)}.${pad(tx, 7)}.${log === null ? "-------" : pad(log, 7)}.${pad(sub, 6)}`;
/** Everything in lower blocks sorts before this, and everything in the block after it. */
export const before = (block) => pad(block, 12);
/** Each indexed block has its hash here, so a reader can tell on which branch a manifest stands. */
export const blockKey = (block) => `b/${pad(block, 12)}`;

/* ---------- decoding ---------- */

const words = (data) => ((data.length - 2) % 64 ? null : (data.slice(2).match(/.{64}/g) ?? []));
const whole = (w) => BigInt("0x" + w).toString();
const account = (topic) => (/^0x0{24}/.test(topic) ? "0x" + topic.slice(26) : null);

/**
 * The movements that one log states: a list, empty for any other event, or null when
 * it has the name of a transfer but not the standard form.
 */
export function decodeTransfers(log) {
  const [name, a, b, c] = log.topics, n = log.topics.length;
  if (name === TOPICS.transfer) {
    const from = n > 2 && account(a), to = n > 2 && account(b), w = words(log.data);
    if (!from || !to || !w) return null;
    if (n === 3 && w.length === 1) return [{ kind: "erc20", from, to, token_id: null, amount: whole(w[0]) }];
    if (n === 4 && w.length === 0) return [{ kind: "erc721", from, to, token_id: BigInt(c).toString(), amount: "1" }];
    return null;
  }
  if (name !== TOPICS.single && name !== TOPICS.batch) return [];
  const from = n === 4 && account(b), to = n === 4 && account(c), w = words(log.data);
  if (!from || !to || !w) return null;
  if (name === TOPICS.single) return w.length === 2 ? [{ kind: "erc1155", from, to, token_id: whole(w[0]), amount: whole(w[1]) }] : null;
  const list = (k) => {
    const at = w.length > k ? BigInt("0x" + w[k]) : -1n;
    if (at < 0n || at % 32n || at / 32n >= BigInt(w.length)) return null;
    const i = Number(at / 32n), size = BigInt("0x" + w[i]);
    return size > BigInt(w.length - i - 1) ? null : w.slice(i + 1, i + 1 + Number(size)).map(whole);
  };
  const ids = list(0), amounts = list(1);
  return ids && amounts && ids.length === amounts.length ? ids.map((token_id, i) => ({ kind: "erc1155", from, to, token_id, amount: amounts[i] })) : null;
}

/** The logs of a block, once each and complete, or a gap reason. */
function logsOf(b, receipts) {
  const seen = new Map();
  for (const r of receipts) for (const l of r.logs) {
    const same = l.block_hash === b.hash && l.block_number === b.number && l.transaction_hash === r.transaction_hash && l.transaction_index === r.transaction_index;
    if (!same || !INT.test(l.log_index) || !ADDRESS.test(l.address) || !DATA.test(l.data) || !l.topics.every((t) => HASH.test(t))) return "sources_disagree";
    const text = JSON.stringify([l.transaction_hash, l.address, l.topics, l.data]), old = seen.get(l.log_index);
    if (old && old.text !== text) return "sources_disagree";
    seen.set(l.log_index, { text, l });
  }
  const logs = [...seen.values()].map((x) => x.l).sort((x, y) => x.log_index - y.log_index);
  // A receipt that was cut short leaves a hole, except at the end of the block. There the
  // receipts root is the only proof, and the one who stored the block has to check it.
  if (logs.some((l, i) => Number(l.log_index) !== i)) return "not_ingested";
  return logs.every((l, i) => !i || Number(l.transaction_index) >= Number(logs[i - 1].transaction_index)) ? logs : "sources_disagree";
}

/** One block → { entries: [[key, position, row]], gaps: { method: reason }, undecoded } */
function indexBlock(chain, x) {
  const b = x.block, n = Number(b.number), entries = [[blockKey(n), position(n), b.hash]], gaps = {};
  const lose = (reason, ...methods) => { for (const m of methods) gaps[m] ??= reason; };
  const [, ...fromReceipts] = INDEX_METHODS;
  const txs = x.transactions;
  if (!txs) { lose("not_ingested", ...INDEX_METHODS); return { entries, gaps, undecoded: 0 }; }
  if (txs.length !== b.transactions.length || txs.some((t, i) => t.hash !== b.transactions[i] || Number(t.transaction_index) !== i || t.block_hash !== b.hash)) {
    lose("sources_disagree", ...INDEX_METHODS); return { entries, gaps, undecoded: 0 };
  }
  txs.forEach((t, i) => entries.push(["x/" + t.hash, position(n, i), { block_number: b.number, block_hash: b.hash, transaction_index: t.transaction_index }]));
  const receipts = x.receipts;
  if (!receipts) { lose("not_ingested", ...fromReceipts); return { entries, gaps, undecoded: 0 }; }
  if (receipts.length !== txs.length || receipts.some((r, i) => r.transaction_hash !== txs[i].hash || Number(r.transaction_index) !== i || r.block_hash !== b.hash)) {
    lose("sources_disagree", ...fromReceipts); return { entries, gaps, undecoded: 0 };
  }

  const move = (t, log, sub, m) => {
    const row = {
      id: [chain, b.number, b.hash.slice(2, 18), t.transaction_index, log?.log_index ?? "n", sub].join("-"), kind: m.kind, block_number: b.number, block_hash: b.hash, timestamp: b.timestamp,
      transaction_hash: t.hash, transaction_index: t.transaction_index, log_index: log?.log_index ?? null, sub_index: String(sub), token: log?.address ?? null, token_id: m.token_id, from: m.from, to: m.to, amount: m.amount,
    };
    // A transfer to oneself is one entry.
    for (const who of new Set([m.from, m.to])) entries.push([`m/${who}/${m.kind}`, position(n, t.transaction_index, log ? log.log_index : null, sub), row]);
  };
  const native = [];
  txs.forEach((t, i) => {
    const r = receipts[i], to = t.to ?? r.contract_address;
    if (r.status === "0") return;                                // a failed transaction moves nothing
    if (t.value === "0" && (t.to === null || t.input !== "0x")) return;   // a call or a creation without value is no payment
    // Before the status field nobody can tell from a receipt whether the value moved.
    if (r.status !== "1" || !to) return lose("not_ingested", "transfers.native");
    native.push([t, to]);
  });
  if (!gaps["transfers.native"]) for (const [t, to] of native) move(t, null, 0, { kind: "native", from: t.from, to, token_id: null, amount: t.value });

  const logs = logsOf(b, receipts);
  if (typeof logs === "string") { lose(logs, "logs", "transfers.erc20", "transfers.erc721", "transfers.erc1155"); return { entries, gaps, undecoded: 0 }; }
  let undecoded = 0;
  for (const l of logs) {
    const at = position(n, l.transaction_index, l.log_index);
    entries.push(["a/" + l.address, at, l]);
    if (l.topics.length) entries.push(["t/" + l.topics[0], at, l]);
    const moves = decodeTransfers(l);
    if (!moves) undecoded++;
    else moves.forEach((m, k) => move(txs[Number(l.transaction_index)], l, k, m));
  }
  return { entries, gaps, undecoded };
}

/* ---------- a run: one object holding a search tree ---------- */

const cmp = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/**
 * Entries → { bytes, root }. Leaves hold [key, position, row]; each page above holds
 * [first key, first position, offset, length, digest] of the page below, so every page
 * that is read is checked against its parent, up to the root in the manifest.
 */
function buildTree(entries, pageBytes) {
  const parts = []; let size = 0, level = entries, height = 0;
  for (;;) {
    const up = []; let page = [], bytes = 2;
    const close = () => {
      if (!page.length) return;
      const raw = Buffer.from("[" + page.map((p) => p.text).join(",") + "]");
      up.push([page[0].e[0], page[0].e[1], size, raw.length, digest(raw)]);
      parts.push(raw); size += raw.length; page = []; bytes = 2;
    };
    for (const e of level) {
      const text = JSON.stringify(e);
      if (page.length > 1 && bytes + text.length + 1 > pageBytes) close();   // at least two to a page, so a level always shrinks
      page.push({ e, text }); bytes += text.length + 1;
    }
    close(); height++;
    if (up.length <= 1) return { bytes: Buffer.concat(parts), root: up.length ? { offset: up[0][2], length: up[0][3], digest: up[0][4], height } : null };
    level = up;
  }
}

/** With `covering` the row sits under each of its keys. Without it each key holds a position, and the row is stored once. */
function layOut(entries, covering) {
  const out = [], rows = new Map();
  for (const [key, at, row] of entries) {
    if (covering || key[0] === "x" || key[0] === "b") { out.push([key, at, row]); continue; }
    out.push([key, at]);
    rows.set(`${key[0] === "m" ? "rm" : "rl"}/|${at}`, [key[0] === "m" ? "rm/" : "rl/", at, row]);
  }
  return [...out, ...rows.values()].sort(cmp);
}

/** `parent` is the hash of the block before the run and `last` that of its last block. */
async function writeRun(store, entries, { from, to, level, parent, last }, options) {
  const { bytes, root } = buildTree(entries.sort(cmp), options.page_bytes);
  const key = `index/${digest(bytes)}`;
  if (root) await store.put(key, bytes);
  return { key, from, to, level, parent, last, entries: entries.length, bytes: bytes.length, root };
}

/** Reads one page and checks it. Any difference is an error, never an empty page. */
export async function readPage(store, run, { offset, length, digest: want }) {
  const raw = await store.getRange(run.key, offset, length);
  if (!raw) throw Object.assign(new Error("index page missing"), { code: "source_unavailable" });
  if (raw.length !== length || digest(raw) !== want) throw Object.assign(new Error("index page differs from its digest"), { code: "inconsistent_source" });
  return JSON.parse(Buffer.from(raw).toString("utf8"));
}

async function allEntries(store, run) {
  const out = [];
  const walk = async (ptr, height) => {
    const page = await readPage(store, run, ptr);
    if (height === 1) { for (const e of page) out.push(e); return; }
    for (const [, , offset, length, d] of page) await walk({ offset, length, digest: d }, height - 1);
  };
  if (run.root) await walk(run.root, run.root.height);
  return out;
}

/* ---------- the manifest ---------- */

/** `start` is the first height that will be indexed. Everything below it is a gap. `anchor` is the hash of the block before it, when that is known. */
export function emptyManifest({ chain, generation, start = 0, anchor = null, ...options }) {
  if (!INT.test(chain) || !/^gen_[a-z0-9]+$/.test(generation) || !Number.isSafeInteger(start) || start < 0) throw new TypeError("history-index: chain, generation and start required");
  const o = { ...DEFAULTS, ...options };
  if (!(o.fanout >= 2) || !(o.page_bytes >= 256)) throw new TypeError("history-index: fanout of 2 and pages of 256 bytes at least");
  return { schema: INDEX_SCHEMA, chain, generation, options: o, next: start, checkpoint: null, tip: anchor, undecoded: 0, runs: [],
    gaps: Object.fromEntries(INDEX_METHODS.map((m) => [m, start ? [[0, start - 1, "not_ingested"]] : []])) };
}

function addGap(m, k, from, to, reason) {
  const list = m.gaps[k], last = list.at(-1);
  if (last && last[1] === from - 1 && last[2] === reason) last[1] = to; else list.push([from, to, reason]);
  if (list.length > m.options.max_gaps) throw new Error(`history-index: more than ${m.options.max_gaps} gaps for ${k}`);
}

/** Goes on at a later height. What lies between is a gap that `fillGap` can fill, and its link stays unproven until then. */
export function skipTo(manifest, height) {
  const m = structuredClone(manifest);
  if (!Number.isSafeInteger(height) || height <= m.next) throw new Error("history-index: a skip goes up");
  for (const k of INDEX_METHODS) addGap(m, k, m.next, height - 1, "not_ingested");
  m.next = height; m.tip = null;
  return m;
}

/**
 * Adds final blocks in order and returns the next manifest. The old one stays valid: nothing
 * it points to is changed. Objects are written first, so a crash leaves at most unused objects.
 */
export async function appendBlocks({ store, manifest, blocks }) {
  const m = structuredClone(manifest), parts = []; let part = null;
  if (!blocks.length) return m;
  for (const x of blocks) {
    const n = x.missing ? x.number : Number(x.block?.number);
    if (n !== m.next) throw new Error(`history-index: expected block ${m.next}, got ${n}`);
    let gaps;
    if (x.missing) {
      if (!GAP_REASONS.has(x.missing)) throw new Error("history-index: unknown gap reason");
      gaps = Object.fromEntries(INDEX_METHODS.map((k) => [k, x.missing])); m.tip = part = null;
    } else {
      if (!HASH.test(x.block.hash)) throw new Error(`history-index: block ${n} has no hash`);
      // Blocks that do not connect are two histories. That is for the fork rules, not for an index.
      if (m.tip && x.block.parent_hash !== m.tip) throw new Error(`history-index: block ${n} does not follow the block before it`);
      const r = indexBlock(m.chain, x);
      // A run never spans a missing height. What is on both sides may be two branches until it is filled.
      if (!part) parts.push(part = { from: n, parent: x.block.parent_hash, entries: [] });
      for (const e of r.entries) part.entries.push(e);
      part.to = n; part.last = x.block.hash;
      gaps = r.gaps; m.undecoded += r.undecoded; m.tip = x.block.hash;
      m.checkpoint = { number: x.block.number, hash: x.block.hash };
    }
    for (const [k, reason] of Object.entries(gaps)) addGap(m, k, n, n, reason);
    m.next = n + 1;
  }
  // The checkpoint is a block that was read. The last height cannot be unknown.
  if (blocks.at(-1).missing) throw new Error("history-index: the last block of a batch must be known");
  for (const { entries, ...p } of parts) m.runs.push(await writeRun(store, layOut(entries, m.options.covering), { ...p, level: 0 }, m.options));
  return compact(store, m);
}

/** Merges neighbours of one level. A run never spans a gap between runs, so the gap can still be filled. */
async function compact(store, m) {
  const size = m.options.fanout;
  for (let i = 0; i + size <= m.runs.length;) {
    const some = m.runs.slice(i, i + size);
    if (some.some((r, k) => r.level !== some[0].level || (k && r.from !== some[k - 1].to + 1))) { i++; continue; }
    const merged = [];
    for (const r of some) for (const e of await allEntries(store, r)) merged.push(e);
    m.runs.splice(i, size, await writeRun(store, merged, { from: some[0].from, to: some.at(-1).to, level: some[0].level + 1, parent: some[0].parent, last: some.at(-1).last }, m.options));
    i = 0;
  }
  return m;
}

/**
 * Adds older blocks that were not there before, and returns the next manifest. They have to lie
 * between the runs and connect to the run on each side that they touch. The generation stays: no
 * answer that was given before changes, because a range with a gap was refused.
 */
export async function fillGap({ store, manifest, blocks }) {
  if (!blocks.length || blocks.some((x) => x.missing)) throw new Error("history-index: a gap is filled with known blocks");
  const from = Number(blocks[0].block.number), to = from + blocks.length - 1, { chain, generation, options } = manifest;
  if (to >= manifest.next || manifest.runs.some((r) => r.from <= to && r.to >= from)) throw new Error("history-index: these heights are not in a gap between runs");
  const part = await appendBlocks({ store, manifest: emptyManifest({ chain, generation, start: from, ...options }), blocks });
  const below = manifest.runs.find((r) => r.to === from - 1), above = manifest.runs.find((r) => r.from === to + 1);
  if ((below && below.last !== blocks[0].block.parent_hash) || (above && above.parent !== part.tip)) throw new Error("history-index: these blocks do not connect to the blocks beside them");
  const m = structuredClone(manifest);
  for (const k of INDEX_METHODS) {
    const rest = m.gaps[k].flatMap(([a, b, why]) => (b < from || a > to ? [[a, b, why]] : [[a, from - 1, why], [to + 1, b, why]].filter(([x, y]) => x <= y)));
    m.gaps[k] = [...rest, ...part.gaps[k].filter(([a]) => a >= from)].sort((a, b) => a[0] - b[0]);
    if (m.gaps[k].length > options.max_gaps) throw new Error(`history-index: more than ${options.max_gaps} gaps for ${k}`);
  }
  m.undecoded += part.undecoded;
  m.runs = [...m.runs, ...part.runs].sort((a, b) => a.from - b.from);
  return compact(store, m);
}
