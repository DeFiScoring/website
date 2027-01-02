// The proposed Chain History contract (#1873): documents, examples, errors and
// the copyable client, against an offline fixture service. No service exists.
import { readFileSync } from "node:fs";
import { makeValidator } from "./lib/schema-lite.mjs";
import * as C from "../scripts/chain-history-spec.mjs";
import { documents } from "../scripts/chain-history-contract.mjs";
import { ALICE, BOB, CODE, EMPTY, MAX256, NFT, TOKEN, createService } from "./fixtures/chain-history/service.mjs";
import { HistoryError, historyClient } from "../docs/api/chain-history/client.mjs";
import { ERROR_CODES } from "../worker/lib/chain/interface.js";
import { CHAINS_BY_CHAINID } from "../worker/lib/chains.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok ? "" : "  → " + JSON.stringify(detail)?.slice(0, 600)}`); };
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const dir = "docs/api/chain-history/";
const api = JSON.parse(read(dir + "openapi.json")), rpcDoc = JSON.parse(read(dir + "rpc-methods.json")), errors = JSON.parse(read(dir + "errors.json")).errors, examples = JSON.parse(read(dir + "examples.json")).chains;
const validate = makeValidator({ $defs: api.components.schemas });
const IDS = ["1", "10", "8453", "42161", "137"];
const get = (s, path, key) => s.handle({ path, ...(key === undefined ? {} : { key }) });
const post = (s, id, body, key) => s.handle({ method: "POST", path: "/rpc/v1/" + id, body: typeof body === "string" ? body : JSON.stringify(body), ...(key === undefined ? {} : { key }) });
const call = (id, method, ...params) => ({ jsonrpc: "2.0", id, method, params });
const rpc = (s, method, ...params) => post(s, "1", call(1, method, ...params)).body;
const rpcCode = (...a) => rpc(...a).error?.data.code;
const restCode = (s, path, key) => get(s, path, key).body.error?.code;
const at1 = "/v1/chains/1";

console.log("Documents");
for (const [name, text] of Object.entries(documents())) check(`${name} is what the generator writes`, read(dir + name) === text);
eq("the five chains, and no other", [api.components.schemas.ChainId.enum.slice().sort(), Object.keys(examples).sort()], [IDS.slice().sort(), IDS.slice().sort()]);
check("each chain number and coin agrees with the chain list of the Worker", C.CHAINS.every((c) => CHAINS_BY_CHAINID[c.id]?.nativeSymbol === c.symbol));
eq("the paths of the contract", Object.keys(api.paths), ["/v1/chains", "/v1/chains/{id}/coverage", "/v1/chains/{id}/blocks/{height}", "/v1/chains/{id}/transactions/{hash}", "/v1/chains/{id}/receipts/{hash}", "/v1/chains/{id}/logs", "/v1/chains/{id}/addresses/{address}/transfers", "/rpc/v1/{id}"]);
const refs = (o, out = new Set()) => { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) k === "$ref" ? out.add(v.split("/").pop()) : refs(v, out); return out; };
check("every reference in both documents resolves", [...refs(api), ...refs(rpcDoc)].every((r) => r in api.components.schemas));
check("every document says that no service exists", [api.info.description, rpcDoc.notice, read(dir + "README.md")].every((t) => /No service exists/i.test(t)) && api.servers.every((s) => new URL(s.url).hostname.endsWith(".invalid")));
check("no price and no live status anywhere", IDS.every((id) => { const q = examples[id][0].response.body.data.quote; return q.price === null && q.price_reason === "no_tariff_approved"; }) && JSON.stringify(api.components.schemas.Chain).includes('"enum":["sample_data"]'));
check("nothing in the Worker knows these paths", !/chain-history|\/rpc\/v1/.test(read("worker/index.js") + read("docs/worker-routes.json") + read("wrangler.jsonc")));

console.log("Examples");
const badFor = (row) => [].concat(validate(row.schema, row.response.body));
for (const id of IDS) {
  const bad = examples[id].filter((r) => r.response.status !== 200 || badFor(r).length).map((r) => [r.name, badFor(r)]);
  check(`chain ${id}: all ${examples[id].length} examples fit their schema`, examples[id].length === 10 && !bad.length, bad);
  check(`chain ${id}: every answer names chain ${id}`, examples[id].every((r) => !r.response.body.meta || (r.response.body.meta.chain_id === id && r.response.body.meta.caip2 === "eip155:" + id)));
}
const copy = (o) => structuredClone(o), sample = (n) => copy(examples["1"].find((r) => r.name === n));
const breaks = (name, n, change) => { const r = sample(n); change(r.response.body); check("the schema refuses " + name, badFor(r).length > 0); };
breaks("a JavaScript number as an amount", "transfers with the largest possible amount, first page", (b) => { b.data[0].amount = 5; });
breaks("an amount in exponent form", "transfers with the largest possible amount, first page", (b) => { b.data[0].amount = "1e18"; });
breaks("an absence without a searched range", "first block", (b) => { b.data = null; b.absence = { proven: true }; });
breaks("an unproven absence", "first block", (b) => { b.data = null; b.absence = { proven: false, searched: { from: "0", to: "1" } }; });
breaks("a page without the range it searched", "valid empty page", (b) => { delete b.page.searched; });
breaks("a range that rests on one source", "coverage", (b) => { b.data.methods[0].measured.independent_source = false; });
breaks("a soft rollup head as finality", "first block", (b) => { b.meta.finality.rollup_notion = "sequencer_soft"; });
breaks("an unknown field", "first block", (b) => { b.data.price_usd = "1"; });
for (const [v, ok] of [["0x0", true], ["0x" + "f".repeat(64), true], ["0x", false], ["0x00", false], ["0x01", false], ["0xA", false], [null, false], [0, false], ["1", false]]) eq(`hex quantity ${JSON.stringify(v)?.slice(0, 12)} is ${ok ? "accepted" : "refused"}`, validate("Quantity", v).length === 0, ok);

console.log("Coverage");
for (const id of IDS) {
  const { methods } = examples[id][0].response.body.data;
  const bad = methods.filter((m) => {
    const all = [...m.ranges, ...m.gaps].sort((a, b) => a.from - b.from);
    return all[0].from !== "0" || all.at(-1).to !== "1000" || all.some((r, i) => i && +r.from !== +all[i - 1].to + 1) || (m.status === "none") !== (m.measured === null) || (m.status === "complete") !== !m.gaps.length;
  });
  check(`chain ${id}: ranges and gaps of each method fill 0 to the checkpoint without overlap`, methods.length === C.COVERAGE_METHODS.length && !bad.length, bad);
}
check("one method says nothing about another: receipts have a gap where headers have none", (() => { const m = examples["10"][0].response.body.data.methods; return m.find((x) => x.method === "headers").status === "complete" && m.find((x) => x.method === "receipts").status === "partial"; })());

console.log("Errors");
eq("each code has an entry, and no code more", errors.map((e) => e.code), Object.keys(C.ERRORS));
for (const e of errors) {
  const r = e.rest_example?.response, j = e.rpc_example?.response;
  const restOk = !r || (r.status === e.http && !validate("ErrorAnswer", r.body).length && r.body.error.code === e.code && (e.charged === null ? r.body.usage === null : r.body.usage.charged === false && r.body.usage.units === "0") && !("data" in r.body));
  const rpcOk = !j || (!validate("RpcFailure", j.body).length && j.body.error.code === e.rpc && j.body.error.data.code === e.code && !("result" in j.body) && (j.headers["x-history-units"] ?? "0") === (e.charged === null ? "unknown" : "0"));
  check(`${e.code}: has an example, fits, charges nothing and returns no data`, (r || j) && restOk && rpcOk, { r, j });
}
check("every failure of the chain interface has a counterpart", ["method_not_supported", "source_unavailable", "rate_limited", "inconsistent_source", "range_too_large", "timeout"].every((c) => c in C.ERRORS) && ERROR_CODES.length === 7, ERROR_CODES);
eq("only an unconfirmed charge leaves the usage open", errors.filter((e) => e.charged !== false).map((e) => e.code), ["charge_unconfirmed"]);
check("a full or throttled service says when to come back, on both transports", C.RETRY_AFTER.length === 3 && errors.filter((e) => C.RETRY_AFTER.includes(e.code)).every((e) => e.rest_example.response.headers["retry-after"] === "5" && e.rpc_example.response.body.error.data.retry_after_s === "5"));

console.log("Absent, unknown, not final, replaced, throttled");
{
  const s = createService();
  const gone = get(s, `${at1}/receipts/${s.unknown}`).body;
  check("a hash nobody sent, with full history: null and the range searched", gone.data === null && gone.absence.proven && gone.absence.searched.to === "1000" && !validate("ReceiptAnswer", gone).length, gone);
  const unknown = get(s, `/v1/chains/10/receipts/${s.unknown}`).body;
  check("the same question with a gap: unknown, with the gap named", unknown.error?.code === "history_unavailable" && unknown.error.missing[0].to === "199", unknown);
  eq("JSON-RPC answers null only for the proven case", [rpc(s, "eth_getTransactionReceipt", s.unknown).result, post(s, "10", call(1, "eth_getTransactionReceipt", s.unknown)).body.error?.data.code], [null, "history_unavailable"]);
  eq("one above the checkpoint is not final, the checkpoint itself is served", [restCode(s, at1 + "/blocks/1001"), get(s, at1 + "/blocks/1000").status], ["height_not_final", 200]);
  eq("a transaction above the checkpoint is not reported as absent", restCode(s, `${at1}/receipts/${s.tx("1", 1001)}`), "height_not_final");
  eq("heights beyond exact numbers, in both notations", [restCode(s, at1 + "/blocks/9007199254740993"), rpcCode(s, "eth_getBlockByNumber", "0x" + "f".repeat(64), false)], ["height_not_final", "height_not_final"]);
  eq("a replaced block is named as replaced", rpcCode(s, "eth_getBlockByHash", s.world.get("1").orphan, false), "not_canonical");
  const un = [899, 900, 949, 950].map((n) => get(s, `/v1/chains/8453/blocks/${n}`));
  eq("a stored block that no second source has checked is not served, with that reason", un.map((r) => [r.status, r.body.error?.missing[0]?.reason ?? null]), [[200, null], [422, "not_checked"], [422, "not_checked"], [200, null]]);
  const txOf = (o, ...p) => s.handle({ method: "POST", path: "/rpc/v1/" + o, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: p[0], params: p.slice(1) }) }).body, why = (r) => r.error?.data.missing[0]?.reason ?? "served";
  eq("an answer needs every method it carries: whole transactions in a block, the logs in a receipt", [why(txOf("10", "eth_getBlockByNumber", "0x5", false)), why(txOf("10", "eth_getBlockByNumber", "0x5", true)), why(txOf("8453", "eth_getTransactionReceipt", s.tx("8453", 600))), why(txOf("8453", "eth_getTransactionByHash", s.tx("8453", 600)))], ["served", "not_ingested", "not_checked", "served"]);
  const lost = s.handle({ method: "POST", path: "/rpc/v1/8453", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByHash", params: ["0x" + "9".repeat(64), false] }) }).body;
  eq("and while such a gap exists, an unknown block hash is not called absent", ["result" in lost, lost.error?.data.code, lost.error?.data.missing[0]?.reason], [false, "history_unavailable", "not_checked"]);
  eq("the block of a gap's edge is served, the gap is not", ["499", "500", "599", "600"].map((n) => get(s, `${at1}/logs?from_block=${n}&to_block=${n}&address=${TOKEN}`).status), [200, 422, 422, 200]);
  const page = get(s, `${at1}/addresses/${EMPTY}/transfers`).body;
  check("an empty page is a full answer: it is charged and names its range", page.data.length === 0 && page.page.next_cursor === null && page.page.searched.to === "1000" && page.meta.usage.charged, page);
  const z = createService(), path = `${at1}/addresses/${ALICE}/transfers?limit=200`; z.stall(2);
  const early = get(z, path).body, next = get(z, `${path}&cursor=${early.page.next_cursor}`).body, last = get(z, `${path}&cursor=${next.page.next_cursor}`).body;
  eq("a page that ends early is empty, has a cursor and claims no range", [early, next].map((p) => [p.data.length, !!p.page.next_cursor, p.page.searched, validate("TransfersAnswer", p).length]), Array(2).fill([0, true, null, 0]));
  check("the last page names the whole range", last.data.length > 2 && last.page.next_cursor === null && last.page.searched.from === "0" && last.page.searched.to === "1000", last.page);
  eq("no refusal that needs a new start is marked as worth repeating", ["generation_replaced", "cursor_expired", "cursor_invalid"].map((c) => C.ERRORS[c].retryable), [false, false, false]);
  const before = s.tx("1", 100), r0 = get(s, `${at1}/receipts/${before}`).body, r1 = rpc(s, "eth_getTransactionReceipt", before).result;
  eq("a gas price that the node did not report is null, and no field in JSON-RPC", [r0.data.effective_gas_price, "effectiveGasPrice" in r1, validate("ReceiptAnswer", r0).length, validate("RpcReceipt", r1).length], [null, false, 0, 0]);
  eq("transfers of all kinds need all kinds covered", [restCode(s, `/v1/chains/137/addresses/${ALICE}/transfers`), get(s, `/v1/chains/137/addresses/${ALICE}/transfers?kind=erc20`).status], ["history_unavailable", 200]);
  eq("state at a pruned height is unknown, zero is a value", [rpcCode(s, "eth_getBalance", EMPTY, "0x1"), rpc(s, "eth_getBalance", EMPTY, "finalized").result, rpc(s, "eth_getCode", EMPTY, "finalized").result, rpc(s, "eth_getCode", CODE, "finalized").result], ["history_unavailable", "0x0", "0x", "0x6001"]);
  const old = get(s, `${at1}/receipts/${s.tx("1", 100)}`).body.data, raw = rpc(s, "eth_getTransactionReceipt", s.tx("1", 100)).result;
  eq("a receipt from before the status field does not claim success", [old.status, old.status_reason, "status" in raw, /^0x[0-9a-f]{64}$/.test(raw.root)], [null, "predates_status_field", false, true]);
}

console.log("JSON-RPC");
{
  const s = createService();
  const good = { eth_chainId: [], eth_getBlockByNumber: ["finalized", true], eth_getBlockByHash: [s.world.get("1").bh(101), false], eth_getTransactionByHash: [s.tx("1", 101)], eth_getTransactionReceipt: [s.tx("1", 101)],
    eth_getLogs: [{ fromBlock: "0x65", toBlock: "0x65", address: TOKEN }], eth_getBalance: [ALICE, "finalized"], eth_getTransactionCount: [ALICE, "finalized"], eth_getCode: [CODE, "finalized"], eth_getStorageAt: [CODE, "0x0", "finalized"] };
  eq("there is a case for each method", Object.keys(good).sort(), rpcDoc.methods.map((m) => m.name).sort());
  for (const m of rpcDoc.methods) {
    const r = rpc(s, m.name, ...good[m.name]), V = makeValidator({ $defs: { ...api.components.schemas, It: m.result } });
    check(`${m.name}: the result fits its schema`, r.result !== undefined && !V("It", r.result).length, [r, r.result !== undefined && V("It", r.result)]);
    eq(`${m.name}: one parameter too many is refused`, rpcCode(s, m.name, ...good[m.name], "0x0"), "invalid_params");
  }
  for (const x of rpcDoc.excluded) eq(`refused: ${x.methods.join(", ")}`, [...new Set(x.methods.map((m) => rpcCode(s, m)))], ["method_not_supported"]);
  eq("a method name from the object prototype is refused", rpcCode(s, "constructor"), "method_not_supported");
  const before = s.dispatched.length;
  eq("unfinished heads are refused by name", ["latest", "safe", "pending"].map((t) => rpcCode(s, "eth_getBlockByNumber", t, false)), Array(3).fill("unsupported_block_tag"));
  const F = (o) => rpcCode(s, "eth_getLogs", o), r = { fromBlock: "0x1", toBlock: "0x2" };
  for (const [name, f] of Object.entries({ "no address and no topic": r, "an empty topic list": { ...r, address: TOKEN, topics: [] }, "an empty OR group": { ...r, address: TOKEN, topics: [[]] }, "five topic positions": { ...r, address: TOKEN, topics: [null, null, null, null, null] },
    "only an open first topic": { ...r, topics: [null, s.unknown] }, "an empty address list": { ...r, address: [] }, "a range without an end": { fromBlock: "0x1", address: TOKEN }, "a range backwards": { fromBlock: "0x2", toBlock: "0x1", address: TOKEN },
    "a range together with a block hash": { ...r, blockHash: s.world.get("1").bh(1), address: TOKEN }, "an unknown key": { ...r, address: TOKEN, topcis: [] }, "a leading zero": { fromBlock: "0x01", toBlock: "0x2", address: TOKEN } })) eq("log filter refused: " + name, F(f), "invalid_params");
  check("(those calls reached the method, not the transport)", s.dispatched.length > before);
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad = (a) => "0x" + a.slice(2).padStart(64, "0"), n = (topics) => rpc(s, "eth_getLogs", { fromBlock: "0x64", toBlock: "0x12c", topics }).result.length;
  eq("topics: one value, an OR group, an open position, no match", [n([T]), n([T, [pad(ALICE), pad(BOB)]]), n([T, null, pad(BOB)]), n([s.unknown])], [3, 2, 1, 0]);
  const up = (h) => "0x" + h.slice(2).toUpperCase(), same = (x, y) => JSON.stringify(x) === JSON.stringify(y) && !!x;
  check("addresses and hashes in any case give the same answer, in lower case", same(rpc(s, "eth_getLogs", { fromBlock: "0x65", toBlock: "0x65", address: up(TOKEN), topics: [up(T)] }).result, rpc(s, "eth_getLogs", { fromBlock: "0x65", toBlock: "0x65", address: TOKEN, topics: [T] }).result)
    && same(rpc(s, "eth_getTransactionReceipt", up(s.tx("1", 101))).result, rpc(s, "eth_getTransactionReceipt", s.tx("1", 101)).result) && rpc(s, "eth_getCode", up(CODE), "finalized").result === "0x6001"
    && same(get(s, `${at1}/addresses/${up(ALICE)}/transfers`).body.data, get(s, `${at1}/addresses/${ALICE}/transfers`).body.data) && same(get(s, `${at1}/receipts/${up(s.tx("1", 101))}`).body.data, get(s, `${at1}/receipts/${s.tx("1", 101)}`).body.data)
    && same(get(s, `${at1}/logs?from_block=101&to_block=101&address=${up(TOKEN)}&topic0=${up(T)}`).body.data, get(s, `${at1}/logs?from_block=101&to_block=101&address=${TOKEN}&topic0=${T}`).body.data));
  const amount = rpc(s, "eth_getLogs", { fromBlock: "0x65", toBlock: "0x65", address: TOKEN }).result[0].data;
  eq("the largest amount is exact in hex", BigInt(amount).toString(), MAX256);
  const ids = ["text", "", 0, 7, Number.MAX_SAFE_INTEGER, null], back = post(s, "1", ids.map((id) => call(id, "eth_chainId"))).body;
  eq("request ids come back as sent, in order", back.map((x) => x.id), ids);
  eq("an id that a number cannot hold is refused, not rounded", post(s, "1", '{"jsonrpc":"2.0","id":9007199254740993,"method":"eth_chainId","params":[]}').body.error?.data.code, "invalid_request");
}

console.log("Batches");
{
  const s = createService({ fault: (name, i) => (i === 2 ? "timeout" : null) });
  const r = post(s, "1", [call("a", "eth_chainId"), call("b", "eth_sendRawTransaction", "0x"), call("c", "eth_chainId"), call("d", "eth_getTransactionReceipt", s.tx("1", 101)), 5, { jsonrpc: "2.0", method: "eth_chainId", params: [] }]);
  eq("members succeed and fail one by one", r.body.map((x) => [x.id, x.error?.data.code ?? "ok"]), [["a", "ok"], ["b", "method_not_supported"], ["c", "timeout"], ["d", "ok"], [null, "invalid_request"]]);
  eq("each member is counted by itself, and only an answer that asked a source counts", r.headers["x-history-units"], "0,0,0,1,0,0");
  check("the mixed answer fits its schema", !validate("RpcBatch", r.body).length, validate("RpcBatch", r.body));
  const many = (n) => Array.from({ length: n }, (_, i) => call(i, "eth_chainId"));
  eq("batch limit: the last allowed size and one more", [post(createService(), "1", many(C.LIMITS.batch_members)).body.length, post(createService(), "1", many(C.LIMITS.batch_members + 1)).status, post(createService(), "1", []).status], [C.LIMITS.batch_members, 413, 400]);
  const t = createService(); post(t, "1", many(C.LIMITS.batch_members + 1));
  eq("a refused batch runs nothing", t.dispatched, []);
  eq("only notifications: no answer, and nothing is run", [post(t, "1", { jsonrpc: "2.0", method: "eth_chainId", params: [] }).status, t.dispatched], [204, []]);
}

console.log("Cursors");
{
  const base = `${at1}/addresses/${ALICE}/transfers?kind=erc20&limit=1`, next = (s, key) => get(s, base, key).body.page.next_cursor;
  const s = createService(), c = next(s);
  eq("a cursor works for its own query", get(s, `${base}&cursor=${c}`).status, 200);
  for (const [name, path, key] of [["another address", `${at1}/addresses/${BOB}/transfers?kind=erc20&limit=2&cursor=${c}`], ["another kind", `${at1}/addresses/${ALICE}/transfers?kind=native&limit=2&cursor=${c}`], ["another chain", base.replace("/1/", "/42161/") + "&cursor=" + c],
    ["another key", `${base}&cursor=${c}`, "other-key"], ["a changed character", `${base}&cursor=${(c[0] === "A" ? "B" : "A") + c.slice(1)}`], ["an empty cursor", `${base}&cursor=`]]) eq("a cursor is refused for " + name, restCode(s, path, key), "cursor_invalid");
  eq("a cursor survives the same address in another case", get(s, `${base.replace(ALICE, "0x" + ALICE.slice(2).toUpperCase())}&cursor=${c}`).status, 200);
  s.wait(C.LIMITS.cursor_ttl_s * 1000 - 1);
  const last = get(s, `${base}&cursor=${c}`);
  eq("it lives to its last millisecond, and a later page does not extend it", [last.status, typeof last.body.page.next_cursor, last.body.page.cursor_expires_at], [200, "string", "2027-01-02T12:15:00.000Z"]);
  s.wait(1); eq("then it has expired", restCode(s, `${base}&cursor=${c}`), "cursor_expired");
  const g = createService(), d = next(g); g.replace("1"); eq("replaced history ends the paging", restCode(g, `${base}&cursor=${d}`), "generation_replaced");
  eq("a misspelled or repeated parameter is refused, not ignored", [restCode(s, base + "&form_block=5"), restCode(s, base + "&kind=native")], ["invalid_request", "invalid_request"]);
  eq("page size: 0, the limit, one more", [0, C.LIMITS.page_max, C.LIMITS.page_max + 1].map((l) => get(s, `${at1}/addresses/${ALICE}/transfers?limit=${l}`).status), [422, 200, 422]);
}

console.log("The copyable client");
const clientOf = (s, chain, before = () => {}) => historyClient({ base: "https://history.invalid", key: "sample-key", chain, fetchImpl: async (url, init) => {
  before(); const u = new URL(url), r = s.handle({ path: u.pathname + u.search, key: init.headers.authorization.slice(7) });
  return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
} });
const drain = async (it) => { const out = []; for await (const x of it) out.push(x); return out; };
for (const id of IDS) {
  const s = createService(), got = await clientOf(s, id).receipt(s.tx(id, 250));
  const kind = { 137: "erc20", 8453: "native,erc20,erc721" }[id];
  // A block becomes final between the pages. The pages must not move.
  let calls = 0;
  const paged = await drain(clientOf(s, id, () => { if (calls++ === 1) s.advance(); }).transfers(ALICE, { kind, limit: 2 })).catch((e) => [{ id: e.code }]);
  const all = s.world.get(id).transfers.filter((t) => (!kind || kind.split(",").includes(t.kind)) && +t.block_number <= 1000 && [t.from, t.to].includes(ALICE)).map((t) => t.id);
  check(`chain ${id}: fetches a receipt, and pages ${all.length} transfers once each at one checkpoint`, got.kind === "value" && got.value.block_number === "250" && calls >= 2 && all.length > 2 && paged.map((t) => t.id).join() === all.join(), { got, all, paged: paged.map((t) => t.id) });
}
{
  const s = createService(), c = clientOf(s, "1"), list = await drain(c.transfers(ALICE, { limit: 3 }));
  eq("absent and unknown stay apart", [(await c.receipt(s.unknown)).kind, (await clientOf(s, "10").receipt(s.unknown)).kind], ["absent", "unknown"]);
  check("the largest amount arrives exactly", list.some((t) => t.amount === MAX256));
  eq("a transfer to oneself is one entry", list.filter((t) => t.direction === "self").length, 1);
  eq("the parts of a batch event keep their place, zero included", list.filter((t) => t.kind === "erc1155").map((t) => [t.sub_index, t.token_id, t.amount]), [["0", "1", "10"], ["1", "2", "20"], ["2", "3", "0"]]);
  eq("a mint comes from the zero address", list.filter((t) => t.token === NFT).map((t) => [t.from, t.token_id]), [["0x" + "0".repeat(40), "42"]]);
  check("a failed transaction moves nothing", !list.some((t) => t.amount === "9"));
  const z = createService(); z.stall(2);
  eq("the client reads on past an empty page that has a cursor", (await drain(clientOf(z, "1").transfers(ALICE, { limit: 3 }))).map((t) => t.id), list.map((t) => t.id));
  for (const [what, change] of Object.entries({ checkpoint: (m) => { m.checkpoint.hash = "0x" + "9".repeat(64); }, generation: (m) => { m.generation = "gen_9"; } })) {
    let n = 0; const one = createService(), mixed = historyClient({ base: "https://history.invalid", key: "sample-key", chain: "1", fetchImpl: async (url) => { const u = new URL(url), b = structuredClone(one.handle({ path: u.pathname + u.search, key: "sample-key" }).body); if (n++ === 1) change(b.meta); return Response.json(b); } });
    eq(`the client refuses a second page of another ${what}`, await drain(mixed.transfers(ALICE, { limit: 2 })).then((x) => x.length, (e) => e.code), "checkpoint_moved");
  }
  let calls = 0; const g = createService();
  const moved = await drain(clientOf(g, "1", () => { if (calls++ === 1) g.replace("1"); }).transfers(ALICE, { limit: 2 })).catch((e) => e);
  check("the client stops when history is replaced", moved instanceof HistoryError && moved.code === "generation_replaced", moved);
}

console.log("Nothing else changed");
check("the /v2 sandbox contract still describes /v2 alone", Object.keys(JSON.parse(read("docs/api/v2/openapi.json")).paths).every((p) => p.startsWith("/v2/")));

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
