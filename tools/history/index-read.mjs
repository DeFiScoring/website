// Chain History index, reader (#1880). Design: docs/architecture/history-index.md.
//
// Every answer is complete for the range it names, or it is refused. A range that
// touches a gap is `history_unavailable`, never a shorter list. Error codes and
// cursor rules are those of the Chain History contract (#1873).
//
// One request has a fixed budget. When the budget ends before the page is full, the
// page is short and has a cursor, so nobody can start an unbounded scan.

import { createHmac, timingSafeEqual } from "node:crypto";
import { before, blockKey, INDEX_METHODS, INDEX_SCHEMA, readPage } from "./index-build.mjs";

export const READ_LIMITS = Object.freeze({ page_default: 50, page_max: 200, cursor_ttl_s: 900, log_range_blocks: 2000, log_addresses: 10, topic_alternatives: 10, scan_entries: 2000, page_reads: 200 });
const KINDS = ["native", "erc20", "erc721", "erc1155"];
const HASH = /^0x[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/;

export class Refused extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; Object.assign(this, extra); }
}
const refuse = (code, extra) => { throw new Refused(code, extra); };
const natural = (n) => Number.isSafeInteger(n) && n >= 0;

/* ---------- cursors ---------- */

const mac = (secret, text) => createHmac("sha256", secret).update(text).digest("base64url");

export function sealCursor(secret, c) {
  const body = Buffer.from(JSON.stringify(c)).toString("base64url");
  return `${body}.${mac(secret, body)}`;
}
/** `want` is what the cursor has to belong to. The message never says which part differs. */
export function openCursor(secret, text, want, now) {
  const [body, sign, more] = typeof text === "string" && text.length < 2048 ? text.split(".") : [];
  if (!body || !sign || more !== undefined) refuse("cursor_invalid");
  const good = Buffer.from(mac(secret, body)), got = Buffer.from(sign);
  if (good.length !== got.length || !timingSafeEqual(good, got)) refuse("cursor_invalid");
  const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (c.b !== want.binding) refuse("cursor_invalid");
  if (c.e <= now) refuse("cursor_expired");
  if (c.g !== want.generation) refuse("generation_replaced");
  return c;
}

/* ---------- reading one run ---------- */

/** Pages are kept for one request, so four kinds of one address cost one way down the tree. */
function pager(store, meter, shared) {
  const own = new Map();
  return async (run, ptr) => {
    const key = `${run.key}:${ptr.offset}`;
    if (own.has(key)) return own.get(key);
    let page = shared?.get(key);
    if (!page) {
      meter.reads++; meter.bytes += ptr.length;
      try { page = await readPage(store, run, ptr); } catch (e) { refuse(e.code === "inconsistent_source" ? e.code : "source_unavailable"); }
      shared?.set(key, page);
    }
    own.set(key, page);
    return page;
  };
}

// The last child whose first entry is not after (key, at). Before the first one there is nothing.
function childFor(page, key, at) {
  let lo = 0, hi = page.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1, [k, p] = page[mid]; if (k < key || (k === key && p <= at)) lo = mid; else hi = mid - 1; }
  return lo;
}
const down = ([, , offset, length, digest]) => ({ offset, length, digest });

/** Entries of one key after `after` and before `until`, in order. */
async function* entriesOf(read, run, key, after, until) {
  if (!run.root) return;
  const path = []; let page = await read(run, run.root);
  for (let h = run.root.height; h > 1; h--) { const i = childFor(page, key, after); path.push({ page, i }); page = await read(run, down(page[i])); }
  for (;;) {
    for (const e of page) {
      if (e[0] < key || (e[0] === key && e[1] <= after)) continue;
      if (e[0] !== key || e[1] >= until) return;
      yield e;
    }
    let up = path.length - 1;
    while (up >= 0 && path[up].i === path[up].page.length - 1) up--;
    if (up < 0) return;
    const next = path[up].page[path[up].i + 1];
    if (next[0] > key || (next[0] === key && next[1] >= until)) return;   // the next page cannot hold any
    path[up].i++; page = await read(run, down(next));
    for (let k = up + 1; k < path.length; k++) { path[k] = { page, i: 0 }; page = await read(run, down(page[0])); }
  }
}

/** Several keys of one run as one ordered list. No row sits under two keys of one query, so nothing repeats. */
async function* merged(read, run, keys, after, until) {
  const heads = [];
  for (const k of keys) { const it = entriesOf(read, run, k, after, until), n = await it.next(); if (!n.done) heads.push({ it, e: n.value }); }
  while (heads.length) {
    let low = heads[0]; for (const h of heads) if (h.e[1] < low.e[1]) low = h;
    yield low.e;
    const n = await low.it.next();
    if (n.done) heads.splice(heads.indexOf(low), 1); else low.e = n.value;
  }
}

/* ---------- the reader ---------- */

/**
 * @param store    { getRange(key, offset, length) }
 * @param current  (chain) → the manifest that is served now, or null. #1879 decides which one that is. Its checkpoint may be
 *                 lower than the last indexed block. It is asked again before an answer leaves
 * @param secret   signs the cursors
 * @param clock    () → ms
 * @param cache    optional { get, set } for pages shared between requests. Pages never change
 * The caller is { scope, entitlement }: whose key it is, and which revision of its rights. Rights are checked before this is asked.
 */
export function createReader({ store, current, secret, clock, cache = null, limits = {} }) {
  if (!secret || typeof clock !== "function") throw new TypeError("history-index: secret and clock required");
  const L = { ...READ_LIMITS, ...limits };
  const served = async (chain) => {
    const m = await current(chain);
    if (!m) refuse("chain_not_supported");
    if (m.schema !== INDEX_SCHEMA || m.chain !== chain || !m.checkpoint || !(await holds(m, m.checkpoint))) refuse("source_unavailable");
    return m;
  };
  /** The hash that the index has for a height, or null. */
  async function hashAt(m, n, meter = { reads: 0, bytes: 0 }) {
    const run = m.runs.find((r) => r.from <= n && r.to >= n);
    if (!run || run.to === n) return run?.last ?? null;
    for await (const e of entriesOf(pager(store, meter, cache), run, blockKey(n), "", "~")) return e[2];
    return null;
  }
  const holds = async (m, { number, hash }, meter) => (await hashAt(m, Number(number), meter)) === hash;
  /**
   * A freeze or a replacement while the pages were read makes the answer old. `end` is the last block
   * of the answer. The name of the generation is not enough: its hash has to be in what is served now.
   */
  const still = async (chain, m, end) => {
    const now = await served(chain), top = Number(now.checkpoint.number);
    if (now === m) return;
    if (now.generation !== m.generation || top < Number(end.number) || !(await holds(now, end)) || (top >= Number(m.checkpoint.number) && !(await holds(now, m.checkpoint)))) refuse("generation_replaced");
  };
  const missing = (m, method, from, to) => m.gaps[method].filter(([a, b]) => a <= to && b >= from).map(([a, b, reason]) => ({ from: String(a), to: String(Math.min(b, to)), reason }));
  const need = (m, methods, from, to, checkpoint) => {
    const gaps = methods.flatMap((k) => missing(m, k, from, to).map((g) => ({ method: k, ...g })));
    if (gaps.length) refuse("history_unavailable", { missing: gaps, checkpoint });
  };

  /**
   * Heights after `end` and up to the checkpoint where a part begins whose link to the part below is not proven.
   * An answer that ends at `end` is only known to be on the branch of its checkpoint when there is none.
   */
  const unlinked = (m, top, end = 0) => m.runs.filter((r, i) => r.from > end && r.from <= top && m.runs[i - 1]?.to !== r.from - 1).map((r) => String(r.from));

  /** Ranges and gaps of each view. Together they fill 0 to the checkpoint. */
  function coverageOf(m, top) {
    return INDEX_METHODS.map((method) => {
      const gaps = missing(m, method, 0, top), ranges = []; let at = 0;
      for (const g of gaps) { if (Number(g.from) > at) ranges.push({ from: String(at), to: String(Number(g.from) - 1) }); at = Number(g.to) + 1; }
      if (at <= top) ranges.push({ from: String(at), to: String(top) });
      return { method, status: !ranges.length ? "none" : gaps.length ? "partial" : "complete", ranges, gaps };
    });
  }

  async function list(chain, caller, { what, query, limit = L.page_default, cursor }, plan) {
    if (!natural(limit) || limit < 1 || limit > L.page_max) refuse("invalid_params");
    if (!caller?.scope || caller.entitlement == null) refuse("access_denied");
    const m = await served(chain), now = clock();
    // The caller's part is inside the signed digest, so a cursor does not show whose it is.
    const binding = mac(secret, JSON.stringify([INDEX_SCHEMA, chain, what, query, caller.scope, caller.entitlement]));
    const c = cursor === undefined ? null : openCursor(secret, cursor, { binding, generation: m.generation }, now);
    const checkpoint = c ? c.t : m.checkpoint, top = Number(checkpoint.number);
    if (top > Number(m.checkpoint.number)) refuse("source_unavailable");
    const from = query.from ?? 0, to = query.to ?? top;
    if (from > to) refuse("invalid_params");
    if (to > top) refuse("height_not_final", { checkpoint });
    need(m, plan.methods, from, to, checkpoint);
    // No gap lies between from and to, so the hash of the last block stands for every block of the range.
    const proof = { reads: 0, bytes: 0 }, end = { number: String(to), hash: await hashAt(m, to, proof) };
    if (c && (c.h !== end.hash || !(await holds(m, checkpoint, proof)))) refuse("generation_replaced");

    const meter = { reads: 0, bytes: 0, entries: 0 }, read = pager(store, meter, cache);
    const until = before(to + 1), rows = []; let after = c ? c.p : before(from), done = true;
    runs: for (const run of m.runs) {
      if (run.to < from || run.from > to || before(run.to + 1) <= after) continue;
      if (rows.length === limit || (meter.reads >= L.page_reads)) { done = false; break; }
      for await (const e of merged(read, run, plan.keys, after, until)) {
        if (rows.length === limit || (meter.entries && (meter.entries >= L.scan_entries || meter.reads >= L.page_reads))) { done = false; break runs; }
        meter.entries++;
        let row = e[2];
        if (row === undefined) for await (const r of entriesOf(read, run, plan.rows, e[1].slice(0, -1), until)) { if (r[1] >= e[1]) { row = r[1] === e[1] ? r[2] : undefined; break; } }
        if (row === undefined) refuse("inconsistent_source");
        after = e[1];
        if (plan.keep(row)) rows.push(plan.show(row));
      }
      after = before(run.to + 1);
    }
    await still(chain, m, end);
    const e = c ? c.e : now + L.cursor_ttl_s * 1000;   // a later page does not extend the life
    // A page that ends early names only the blocks it reached. The last of them may go on with the next page.
    const height = (at) => (at.length > 12 ? Number(at.slice(0, 12)) : Number(at)), first = c ? height(c.p) : from, last = done ? to : after.length > 12 ? height(after) : height(after) - 1;
    meter.reads += proof.reads; meter.bytes += proof.bytes;
    return {
      data: rows, generation: m.generation, checkpoint, unlinked: unlinked(m, top, to), coverage: coverageOf(m, top).filter((x) => plan.methods.includes(x.method)),
      page: { limit: String(limit), searched: { from: String(first), to: String(last) }, next_cursor: done ? null : sealCursor(secret, { b: binding, g: m.generation, t: checkpoint, h: end.hash, e, p: after }), cursor_expires_at: done ? null : new Date(e).toISOString() },
      cost: meter,
    };
  }

  return {
    coverage: async (chain) => { const m = await served(chain); return { generation: m.generation, checkpoint: m.checkpoint, methods: coverageOf(m, Number(m.checkpoint.number)), unlinked: unlinked(m, Number(m.checkpoint.number)), undecoded: m.undecoded }; },

    /** Where a transaction is. null only when the whole history was searched. */
    async transaction(chain, given) {
      const hash = String(given).toLowerCase();
      if (!HASH.test(hash)) refuse("invalid_params");
      const m = await served(chain), meter = { reads: 0, bytes: 0, entries: 0 }, read = pager(store, meter, cache), top = Number(m.checkpoint.number);
      const answer = (data) => ({ data, absence: data ? null : { proven: true, searched: { from: "0", to: String(top) } }, generation: m.generation, checkpoint: m.checkpoint, unlinked: data ? unlinked(m, top, Number(data.block_number)) : [], cost: meter });
      for (const run of [...m.runs].reverse()) for await (const e of entriesOf(read, run, "x/" + hash, "", before(top + 1))) { await still(chain, m, { number: e[2].block_number, hash: e[2].block_hash }); return answer(e[2]); }
      need(m, ["transactions"], 0, top, m.checkpoint);
      await still(chain, m, m.checkpoint);
      return answer(null);
    },

    /** Transfers of one address. kinds: any of native, erc20, erc721, erc1155. */
    async transfers(chain, caller, { address, kinds = KINDS, from, to, limit, cursor }) {
      const who = String(address).toLowerCase(), want = KINDS.filter((k) => kinds.includes(k));
      if (!ADDRESS.test(who) || !want.length || !kinds.every((k) => KINDS.includes(k)) || ![from, to].every((n) => n === undefined || natural(n))) refuse("invalid_params");
      return list(chain, caller, { what: "transfers", query: { who, want, from, to }, limit, cursor }, {
        keys: want.map((k) => `m/${who}/${k}`), rows: "rm/", methods: want.map((k) => "transfers." + k), keep: () => true,
        show: ({ id, kind, ...r }) => ({ id, kind, direction: r.from === r.to ? "self" : r.from === who ? "out" : "in", ...r }),
      });
    },

    /** Logs of a bounded range. topics: up to four positions, each null or a list of alternatives. */
    async logs(chain, caller, { addresses = null, topics = [], from, to, limit, cursor }) {
      const A = addresses && [...new Set(addresses.map((a) => String(a).toLowerCase()))].sort(), T = topics.map((t) => t && [...new Set(t.map((x) => String(x).toLowerCase()))].sort());
      const bad = (A && (!A.length || A.length > L.log_addresses || !A.every((a) => ADDRESS.test(a)))) || T.length > 4
        || T.some((t) => t && (!t.length || t.length > L.topic_alternatives || !t.every((x) => HASH.test(x)))) || (!A && !T[0]) || !natural(from) || !natural(to) || from > to;
      if (bad) refuse("invalid_params");
      if (to - from + 1 > L.log_range_blocks) refuse("range_too_large");
      while (T.length && T.at(-1) === null) T.pop();
      return list(chain, caller, { what: "logs", query: { A, T, from, to }, limit, cursor }, {
        keys: A ? A.map((a) => "a/" + a) : T[0].map((t) => "t/" + t), rows: "rl/", methods: ["logs"],
        keep: (l) => T.every((t, i) => !t || t.includes(l.topics[i])), show: (l) => l,
      });
    },
  };
}
