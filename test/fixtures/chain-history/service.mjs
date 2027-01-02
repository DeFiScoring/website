// An offline service that answers the proposed Chain History contract (#1873)
// from invented chains. It exists to prove the contract can be met and to make
// the examples. It is not the service: no route, key, price or node.
import { createHash } from "node:crypto";
import { makeValidator } from "../../lib/schema-lite.mjs";
import { API_VERSION, CHAINS, COVERAGE_METHODS, ERRORS, LIMITS, NOT_INCLUDED, RETRY_AFTER, RPC_METHODS, SCHEMAS, TRANSFER_KINDS } from "../../../scripts/chain-history-spec.mjs";

export const T0 = Date.parse("2027-01-02T12:00:00.000Z");
const HEAD = 1000, TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const MAX256 = (2n ** 256n - 1n).toString();
const sha = (...x) => createHash("sha256").update(x.join("|")).digest("hex");
const hash = (...x) => "0x" + sha(...x);
export const account = (pair) => "0x" + pair.repeat(20);   // repeated-byte addresses belong to nobody
export const [ALICE, BOB, TOKEN, NFT, MULTI, CODE, EMPTY] = ["a1", "b2", "c3", "d4", "e5", "f6", "99"].map(account);
const ZERO = account("00"), word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0"), pad = (a) => "0x" + a.slice(2).padStart(64, "0");
const hex = (d) => "0x" + BigInt(d).toString(16);
const iso = (ms) => new Date(ms).toISOString();
const validate = makeValidator({ $defs: SCHEMAS });
const fits = (schema, v) => { const d = makeValidator({ $defs: { ...SCHEMAS, It: schema } }); return d("It", v).length === 0; };

// Addresses and hashes may arrive in any case; everything after this line is lower case.
const lower = (v) => (Array.isArray(v) ? v.map(lower) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, lower(x)])) : typeof v === "string" && /^0x([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(v) ? v.toLowerCase() : v);

class Refused extends Error { constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; } }
const refuse = (code, extra) => { throw new Refused(code, extra); };

// Gaps per chain and method, invented. Everything else from 0 to the checkpoint is covered.
const GAPS = {
  1: { logs: [[500, 599, "not_ingested"]], state: [[0, 899, "source_pruned"]] },
  10: { transactions: [[0, 99, "not_ingested"]], receipts: [[0, 199, "source_pruned"]], state: [[0, HEAD, "not_ingested"]] },
  8453: { bodies: [[900, 949, "not_checked"]], logs: [[499, 499, "not_checked"]], "transfers.erc1155": [[300, 399, "sources_disagree"]], state: [[0, HEAD, "not_ingested"]] },
  42161: { receipts: [[0, 99, "not_ingested"]], logs: [[0, 99, "not_ingested"]], state: [[0, HEAD, "not_ingested"]] },
  137: { "transfers.native": [[0, HEAD, "no_right"]], state: [[0, HEAD, "not_ingested"]] },
};

function buildChain(c) {
  const bh = (n) => hash(c.id, "block", n), blocks = new Map();
  const add = (n, ...txs) => blocks.set(n, txs);
  const ev = (token, topics, data = "0x") => ({ token, topics, data });
  const erc20 = (from, to, v) => ev(TOKEN, [TRANSFER, pad(from), pad(to)], word(v));
  const single = hash("TransferSingle"), batch = hash("TransferBatch");   // invented topic values
  add(0);
  add(100, { from: ALICE, to: BOB, value: "5000000000000000000", old: c.id === "1" });
  add(101, { from: ALICE, to: TOKEN, value: "0", logs: [erc20(ALICE, BOB, MAX256), erc20(ALICE, ALICE, 7)] });
  add(250, { from: BOB, to: MULTI, value: "0", logs: [{ ...ev(MULTI, [batch, pad(BOB), pad(BOB), pad(ALICE)], "0x01"), moves: [["1", "10"], ["2", "20"], ["3", "0"]], kind: "erc1155" }] },
    { from: BOB, to: NFT, value: "0", logs: [ev(NFT, [TRANSFER, pad(ZERO), pad(ALICE), word(42)])] });
  add(400, { from: ALICE, to: BOB, value: "9", failed: true }, { from: ALICE, to: BOB, value: "0" });
  add(499, { from: ALICE, to: TOKEN, value: "0", logs: [erc20(ALICE, BOB, 499)] });
  add(600, { from: BOB, to: TOKEN, value: "0", logs: [erc20(BOB, ALICE, 600)] });
  add(HEAD, { from: ALICE, to: null, value: "0", logs: [ev(MULTI, [single], "0x")] });
  add(HEAD + 1, { from: BOB, to: TOKEN, value: "0", logs: [erc20(BOB, ALICE, 1001)] });
  const txs = new Map(), logs = [], transfers = [];
  for (const [n, list] of blocks) {
    let logIndex = 0;
    list.forEach((t, i) => {
      const h = hash(c.id, "tx", n, i), at = { block_number: String(n), block_hash: bh(n), transaction_hash: h, transaction_index: String(i) };
      const own = (t.logs || []).map((l) => ({ ...at, log_index: String(logIndex++), address: l.token, topics: l.topics, data: l.data, src: l }));
      const move = (kind, from, to, rest) => transfers.push({ id: [c.id, n, i, rest.log_index ?? "n", rest.sub_index ?? 0].join("-"), kind, block_number: String(n), block_hash: bh(n), timestamp: String(1_600_000_000 + n * 12),
        transaction_hash: h, transaction_index: String(i), log_index: null, sub_index: "0", token: null, token_id: null, from, to, ...rest });
      // A failed transaction moves nothing. A zero amount is an entry of its own.
      if (!t.failed && t.to && !t.logs) move("native", t.from, t.to, { amount: t.value });
      for (const l of own) {
        const a = (k) => "0x" + l.topics[k].slice(26);
        if (l.src.moves) l.src.moves.forEach(([id, amount], k) => move("erc1155", a(2), a(3), { log_index: l.log_index, sub_index: String(k), token: l.address, token_id: id, amount }));
        else if (l.topics[0] === TRANSFER) move(l.topics[3] ? "erc721" : "erc20", a(1), a(2), { log_index: l.log_index, token: l.address, token_id: l.topics[3] ? BigInt(l.topics[3]).toString() : null, amount: l.topics[3] ? "1" : BigInt(l.data).toString() });
        delete l.src; logs.push(l);
      }
      txs.set(h, { n, i, h, t, logs: own });
    });
  }
  return { ...c, bh, blocks, txs, logs, transfers, orphan: hash(c.id, "orphaned", 700) };
}

// An answer needs every method that it carries.
const BLOCK = ["headers", "bodies"], FULL = [...BLOCK, "transactions"], CARRIES = { transactions: ["transactions"], receipts: ["receipts", "logs"] };

/**
 * `fault(name, index)` may return an error code for one call or batch member.
 * `stall(n)` makes the next n pages end before they find anything.
 * `advance()` makes one more block final; `replace(chain)` replaces stored history.
 */
export function createService({ now = T0, fault = () => null, keys = { "sample-key": "scope_a", "other-key": "scope_b" } } = {}) {
  const world = new Map(CHAINS.map((c) => [c.id, buildChain(c)]));
  const gen = new Map(CHAINS.map((c) => [c.id, 1])), secret = sha("fixture");
  let clock = now, head = HEAD, seq = 0;
  let stalls = 0;
  const dispatched = [];

  const checkpoint = (c, n = head) => ({ number: String(n), hash: c.bh(n) });
  const gapsOf = (c, m, top = head) => (GAPS[c.id][m] || []).map(([from, to, reason]) => ({ from: String(from), to: String(to === HEAD ? top : to), reason }));
  function coverageOf(c, m) {
    const gaps = gapsOf(c, m), ranges = []; let at = 0;
    for (const g of gaps) { if (+g.from > at) ranges.push({ from: String(at), to: String(+g.from - 1) }); at = +g.to + 1; }
    if (at <= head) ranges.push({ from: String(at), to: String(head) });
    return { method: m, status: !ranges.length ? "none" : gaps.length ? "partial" : "complete", ranges, gaps,
      measured: ranges.length ? { basis: "every_block_checked", independent_source: true, evidence_id: "ev_" + sha(c.id, m).slice(0, 12), observed_at: iso(now) } : null };
  }
  const need = (c, m, from, to, top = head) => {
    const missing = [m].flat().flatMap((x) => gapsOf(c, x, top)).filter((g) => +g.from <= to && +g.to >= from);
    if (missing.length) refuse("history_unavailable", { missing, checkpoint: checkpoint(c, top) });
  };
  const final = (c, n) => { if (n > head) refuse("height_not_final", { checkpoint: checkpoint(c) }); };
  const meta = (c, usage, top) => ({ chain_id: c.id, caip2: "eip155:" + c.id, generation: "gen_" + gen.get(c.id), checkpoint: checkpoint(c, top),
    finality: { method: "finalized_tag", rollup_notion: c.rollup, policy_version: "1" }, observed_at: iso(clock), request_id: "req_" + seq, usage });

  const block = (c, n) => ({ number: String(n), hash: c.bh(n), parent_hash: n ? c.bh(n - 1) : "0x" + "0".repeat(64), timestamp: String(1_600_000_000 + n * 12), producer: ZERO,
    gas_limit: "30000000", gas_used: String(21000 * (c.blocks.get(n)?.length || 0)), base_fee_per_gas: n < 200 ? null : "7", transactions: (c.blocks.get(n) || []).map((_, i) => hash(c.id, "tx", n, i)) });
  const transaction = (c, x) => ({ hash: x.h, type: x.t.old ? "0" : "2", block_number: String(x.n), block_hash: c.bh(x.n), transaction_index: String(x.i), from: x.t.from, to: x.t.to, value: x.t.value,
    nonce: String(x.n), gas_limit: "90000", gas_price: "1000000007", input: x.t.to ? "0x" : "0x6001" });
  const receipt = (c, x) => ({ transaction_hash: x.h, block_number: String(x.n), block_hash: c.bh(x.n), transaction_index: String(x.i), type: x.t.old ? "0" : "2", status: x.t.old ? null : x.t.failed ? "0" : "1",
    status_reason: x.t.old ? "predates_status_field" : null, from: x.t.from, to: x.t.to, contract_address: x.t.to ? null : CODE, gas_used: "21000", cumulative_gas_used: String(21000 * (x.i + 1)), effective_gas_price: x.t.old ? null : "1000000007",
    logs: x.logs, chain_fields: c.rollup && c.id !== "42161" ? { l1_fee: "12345" } : c.id === "42161" ? { gas_used_for_l1: "321" } : {} });

  // JSON-RPC answers keep the field names of the chain; numbers become canonical hex.
  const HEXED = new Set(["number", "timestamp", "gas_limit", "gas_used", "base_fee_per_gas", "block_number", "transaction_index", "type", "value", "nonce", "gas_price", "log_index", "cumulative_gas_used", "effective_gas_price", "status", "l1_fee", "gas_used_for_l1"]);
  const NAME = { producer: "miner", gas_used_for_l1: "gasUsedForL1" };
  const camel = (k) => NAME[k] || k.replace(/_([a-z0-9])/g, (_, x) => x.toUpperCase());
  const raw = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !(v === null && ["base_fee_per_gas", "status", "effective_gas_price"].includes(k)) && !["status_reason", "chain_fields"].includes(k)).map(([k, v]) => [camel(k), HEXED.has(k) && v !== null ? hex(v) : v]));
  const rawLog = (l) => ({ ...raw(l), removed: false });
  const rawTx = (c, x) => { const { gasLimit, ...o } = raw(transaction(c, x)); return { ...o, gas: gasLimit }; };
  const rawReceipt = (c, x) => { const r = receipt(c, x); return { ...raw(r), logs: r.logs.map(rawLog), ...raw(r.chain_fields), ...(x.t.old ? { root: hash(c.id, "root", x.n) } : {}) }; };
  const rawBlock = (c, n, full) => { const b = block(c, n); return { ...raw(b), transactions: full ? [...c.txs.values()].filter((x) => x.n === n).map((x) => rawTx(c, x)) : b.transactions }; };

  /** A transaction that is final and known, or null when its absence is proven. */
  function lookup(c, m, h, top = head) {
    const x = c.txs.get(h);
    if (x && x.n <= top) { need(c, m, x.n, x.n); return x; }
    if (x) refuse("height_not_final", { checkpoint: checkpoint(c) });
    need(c, m[0], 0, head); return null;   // an absence carries no logs
  }
  const hasTopics = (l, want) => want.every((t, i) => t === null || [t].flat().includes(l.topics[i]));
  function findLogs(c, { from, to, addresses, topics }, top = head) {
    need(c, "logs", from, to, top);
    return c.logs.filter((l) => +l.block_number >= from && +l.block_number <= to && (!addresses || addresses.includes(l.address)) && hasTopics(l, topics));
  }

  // ---- cursors: opaque to the caller, bound to the query, chain, generation, checkpoint and key
  const sign = (o) => { const b = Buffer.from(JSON.stringify(o)).toString("base64url"); return b + "." + sha(secret, b).slice(0, 32); };
  function open(cursor, c, q, scope) {
    const [b, mac] = String(cursor).split(".");
    if (!b || mac !== sha(secret, b).slice(0, 32)) refuse("cursor_invalid");
    const o = JSON.parse(Buffer.from(b, "base64url"));
    if (o.q !== q || o.c !== c.id || o.s !== scope) refuse("cursor_invalid");
    if (clock >= o.e) refuse("cursor_expired");
    if (o.g !== gen.get(c.id)) refuse("generation_replaced");
    return o;
  }
  function page(c, rows, { limit, offset, top, q, scope, from, to, expires }) {
    // A page can end early, because one request may only examine so much.
    const size = stalls > 0 ? (stalls--, 0) : limit, more = offset + size < rows.length, e = expires ?? clock + LIMITS.cursor_ttl_s * 1000;
    return { api_version: API_VERSION, data: rows.slice(offset, offset + size),
      page: { limit: String(limit), searched: more ? null : { from: String(from), to: String(to) }, next_cursor: more ? sign({ q, c: c.id, s: scope, g: gen.get(c.id), t: top, o: offset + size, e }) : null, cursor_expires_at: more ? iso(e) : null },
      meta: meta(c, { charged: true, units: "1" }, top) };
  }

  // ---- REST
  const INT = /^(0|[1-9][0-9]{0,15})$/;
  const height = (v) => (INT.test(v) ? Number(v) : refuse("invalid_params"));
  function query(url, allowed) {
    const seen = {};
    for (const [k, v] of url.searchParams) { if (!allowed.includes(k) || k in seen) refuse("invalid_request"); seen[k] = /^(address|topic\d)$/.test(k) ? v.split(",").map(lower).join(",") : v; }
    return seen;
  }
  const answer = (c, data, searched) => ({ api_version: API_VERSION, data, absence: data ? null : { proven: true, searched }, meta: meta(c, { charged: true, units: "1" }) });
  function rest(url, scope) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1" || parts[1] !== "chains") refuse("method_not_supported");
    if (parts.length === 2) { query(url, []); return { api_version: API_VERSION, data: CHAINS.map((c) => ({ chain_id: c.id, caip2: "eip155:" + c.id, name: c.name, native: { symbol: c.symbol, decimals: "18" }, status: "sample_data" })), request_id: "req_" + seq, usage: { charged: false, units: "0" } }; }
    const c = world.get(parts[2]) || refuse("chain_not_supported"), [what, id, sub] = parts.slice(3).map(lower), all = { from: "0", to: String(head) };
    if (what === "coverage" && !id) {
      query(url, []);
      return { api_version: API_VERSION, data: { methods: COVERAGE_METHODS.map((m) => coverageOf(c, m)), quote: { units_per_call: "1", counted_per: "call", price: null, price_reason: "no_tariff_approved" }, cursor_ttl_s: String(LIMITS.cursor_ttl_s), not_included: [...NOT_INCLUDED] }, meta: meta(c, { charged: false, units: "0" }) };
    }
    const wanted = (re) => (re.test(id || "") ? id : refuse("invalid_params"));
    if (what === "blocks" && id && !sub) { query(url, []); const n = height(id); final(c, n); need(c, BLOCK, n, n); return answer(c, block(c, n)); }
    if (["transactions", "receipts"].includes(what) && id && !sub) { query(url, []); const x = lookup(c, CARRIES[what], wanted(/^0x[0-9a-f]{64}$/)); return answer(c, x && (what === "receipts" ? receipt : transaction)(c, x), all); }
    const paged = (names, run) => {
      const q = query(url, [...names, "limit", "cursor"]), limit = q.limit === undefined ? LIMITS.page_default : height(q.limit);
      if (limit < 1 || limit > LIMITS.page_max) refuse("invalid_params");
      const { cursor, limit: _, ...rest } = q, norm = JSON.stringify([what, id ?? null, ...Object.entries(rest).sort()]);
      const o = cursor === undefined ? null : open(cursor, c, norm, scope), top = o ? o.t : head;
      const { rows, from, to } = run(q, top);
      return page(c, rows, { limit, offset: o ? o.o : 0, top, q: norm, scope, from, to, expires: o?.e });
    };
    if (what === "logs" && !id) return paged(["from_block", "to_block", "address", "topic0", "topic1", "topic2", "topic3"], (q, top) => {
      if (q.from_block === undefined || q.to_block === undefined) refuse("invalid_params");
      const from = height(q.from_block), to = height(q.to_block), A = q.address;
      if (from > to || (A !== undefined && !fits(SCHEMAS.Address, A)) || (A === undefined && q.topic0 === undefined)) refuse("invalid_params");
      const topics = [0, 1, 2, 3].map((i) => (q["topic" + i] === undefined ? null : q["topic" + i].split(",")));
      if (topics.some((t) => t && (t.length > LIMITS.topic_alternatives || !t.every((x) => fits(SCHEMAS.Hash, x))))) refuse("invalid_params");
      if (to - from + 1 > LIMITS.log_range_blocks) refuse("range_too_large");
      if (to > top) refuse("height_not_final", { checkpoint: checkpoint(c, top) });
      return { rows: findLogs(c, { from, to, addresses: A && [A], topics }, top), from, to };
    });
    if (what === "addresses" && sub === "transfers" && parts.length === 6) return paged(["kind", "from_block", "to_block"], (q, top) => {
      const who = id, kinds = q.kind === undefined ? [...TRANSFER_KINDS] : q.kind.split(",");
      if (!fits(SCHEMAS.Address, who) || !kinds.every((k) => TRANSFER_KINDS.includes(k))) refuse("invalid_params");
      const from = q.from_block === undefined ? 0 : height(q.from_block), to = q.to_block === undefined ? top : height(q.to_block);
      if (from > to) refuse("invalid_params");
      if (to > top) refuse("height_not_final", { checkpoint: checkpoint(c, top) });
      for (const k of kinds) need(c, "transfers." + k, from, to, top);
      const rows = c.transfers.filter((t) => kinds.includes(t.kind) && +t.block_number >= from && +t.block_number <= to && (t.from === who || t.to === who))
        .map((t) => { const { id: tid, kind, ...x } = t; return { id: tid, kind, direction: t.from === t.to ? "self" : t.from === who ? "out" : "in", ...x }; });
      return { rows, from, to };
    });
    return refuse("method_not_supported");
  }

  // ---- JSON-RPC
  const tag = (c, v) => { const n = v === "earliest" ? 0 : v === "finalized" ? head : BigInt(v) > 2n ** 53n ? refuse("height_not_final", { checkpoint: checkpoint(c) }) : Number(BigInt(v)); final(c, n); return n; };
  function rpcCall(c, { method, params = [] }) {
    const m = Object.hasOwn(RPC_METHODS, method) ? RPC_METHODS[method] : refuse("method_not_supported");
    for (const v of [params].flat(1).concat(Object.values(params[0] && typeof params[0] === "object" ? params[0] : {}))) if (["latest", "safe", "pending"].includes(v)) refuse("unsupported_block_tag");
    if (params.length !== m.params.length || !m.params.every((x, i) => fits(x.schema, params[i]))) refuse("invalid_params");
    const [a, b] = lower(params);
    switch (method) {
      case "eth_chainId": return hex(c.id);
      case "eth_getBlockByNumber": { const n = tag(c, a); need(c, b ? FULL : BLOCK, n, n); return rawBlock(c, n, b); }
      case "eth_getBlockByHash": {
        if (a === c.orphan) refuse("not_canonical");
        for (let n = 0; n <= head + 1; n++) if (c.bh(n) === a) { final(c, n); need(c, b ? FULL : BLOCK, n, n); return rawBlock(c, n, b); }
        need(c, BLOCK, 0, head); return null;
      }
      case "eth_getTransactionByHash": { const x = lookup(c, CARRIES.transactions, a); return x && rawTx(c, x); }
      case "eth_getTransactionReceipt": { const x = lookup(c, CARRIES.receipts, a); return x && rawReceipt(c, x); }
      case "eth_getLogs": {
        const addresses = a.address && [a.address].flat(), topics = a.topics ?? [];
        if (a.topics && (!a.topics.length || a.topics.length > 4 || a.topics.some((t) => Array.isArray(t) && (!t.length || t.length > LIMITS.topic_alternatives)))) refuse("invalid_params");
        if (addresses && (!addresses.length || addresses.length > LIMITS.log_addresses)) refuse("invalid_params");
        if (!addresses && !topics[0]) refuse("invalid_params");
        let from, to;
        if (a.blockHash !== undefined) {
          if (a.fromBlock !== undefined || a.toBlock !== undefined) refuse("invalid_params");
          if (a.blockHash === c.orphan) refuse("not_canonical");
          from = [...Array(head + 1).keys()].find((n) => c.bh(n) === a.blockHash) ?? refuse("history_unavailable", { missing: [], checkpoint: checkpoint(c) }); to = from;
        } else {
          if (a.fromBlock === undefined || a.toBlock === undefined) refuse("invalid_params");
          from = tag(c, a.fromBlock); to = tag(c, a.toBlock);
          if (from > to) refuse("invalid_params");
          if (to - from + 1 > LIMITS.log_range_blocks) refuse("range_too_large");
        }
        const rows = findLogs(c, { from, to, addresses, topics });
        if (rows.length > LIMITS.log_results) refuse("result_too_large");
        return rows.map(rawLog);
      }
      default: {
        const n = tag(c, params[params.length - 1]); need(c, "state", n, n);
        if (method === "eth_getBalance") return a === EMPTY ? "0x0" : hex(MAX256);
        if (method === "eth_getTransactionCount") return hex(a === EMPTY ? 0 : 3);
        if (method === "eth_getCode") return a === CODE ? "0x6001" : "0x";
        return "0x" + "0".repeat(64);
      }
    }
  }

  const detail = (code, extra = {}) => ({ code, message: ERRORS[code].meaning, retryable: ERRORS[code].retryable, retry_after_s: RETRY_AFTER.includes(code) ? "5" : null, missing: extra.missing ?? [], checkpoint: extra.checkpoint ?? null });
  const rpcFail = (id, code, extra) => ({ jsonrpc: "2.0", id, error: { code: ERRORS[code].rpc, message: ERRORS[code].meaning, data: detail(code, extra) } });
  const caught = (e) => (e instanceof Refused ? e : (() => { throw e; })());

  /** { method, path, body?, key? } → { status, headers, body } */
  function handle({ method = "GET", path, body, key = "sample-key" }) {
    seq++;
    const headers = { "cache-control": "no-store", "x-request-id": "req_" + seq }, url = new URL(path, "https://history.invalid"), rpc = url.pathname.startsWith("/rpc/");
    const stop = (e) => {
      const http = ERRORS[e.code].http;
      if (detail(e.code).retry_after_s) headers["retry-after"] = detail(e.code).retry_after_s;
      return { status: http, headers, body: rpc ? rpcFail(null, e.code, e.extra) : { api_version: API_VERSION, error: detail(e.code, e.extra), request_id: "req_" + seq, usage: ERRORS[e.code].charged === null ? null : { charged: false, units: "0" } } };
    };
    try {
      const scope = Object.hasOwn(keys, key ?? "") ? keys[key] : refuse("unauthenticated");
      if (!rpc) {
        if (method !== "GET") refuse("method_not_supported");
        const f = fault(url.pathname, 0); if (f) refuse(f);
        dispatched.push(url.pathname);
        return { status: 200, headers, body: rest(url, scope) };
      }
      const c = /^\/rpc\/v1\/[0-9]+$/.test(url.pathname) ? world.get(url.pathname.slice(8)) || refuse("chain_not_supported") : refuse("method_not_supported");
      if (method !== "POST" || url.search) refuse("method_not_supported");
      if (Buffer.byteLength(body ?? "") > LIMITS.body_bytes) refuse("request_too_large");
      let msg; try { msg = JSON.parse(body); } catch { refuse("parse_error"); }
      const batch = Array.isArray(msg), members = batch ? msg : [msg];
      if (!members.length) refuse("invalid_request");
      if (members.length > LIMITS.batch_members) refuse("batch_too_large");
      const units = [];
      const out = members.map((r, i) => {
        const idOk = r && typeof r === "object" && (r.id === undefined || r.id === null || typeof r.id === "string" || Number.isSafeInteger(r.id)), id = idOk ? r.id ?? null : null;
        try {
          if (!idOk || validate("RpcRequest", r).length) refuse("invalid_request");
          if (r.id === undefined) { units.push("0"); return null; }   // a notification gets no answer, so it is not run
          const f = fault(r.method, i); if (f) refuse(f);
          dispatched.push(r.method);
          const result = rpcCall(c, r); units.push(RPC_METHODS[r.method].coverage ? "1" : "0");
          return { jsonrpc: "2.0", id, result };
        } catch (e) { const x = caught(e); units.push(ERRORS[x.code].charged === null ? "unknown" : "0"); return rpcFail(id, x.code, x.extra); }
      });
      Object.assign(headers, { "x-history-generation": "gen_" + gen.get(c.id), "x-history-checkpoint": head + ":" + c.bh(head), "x-history-units": units.join(",") });
      const sent = out.filter(Boolean);
      return sent.length ? { status: 200, headers, body: batch ? sent : sent[0] } : { status: 204, headers, body: null };
    } catch (e) { return stop(caught(e)); }
  }
  return { handle, world, dispatched, advance: () => { head++; }, stall: (pages) => { stalls = pages; }, replace: (id) => gen.set(id, gen.get(id) + 1), wait: (ms) => { clock += ms; },
    head: () => head, tx: (id, n, i = 0) => hash(id, "tx", n, i), unknown: hash("nobody sent this") };
}
