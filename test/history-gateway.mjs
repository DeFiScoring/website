// The Chain History gateway (#1881): keys, limits, rights, charges and cache of
// one request, over Request and Response. Offline, fixed clock, invented data.
//
//   node test/history-gateway.mjs
import { readFileSync, readdirSync } from "node:fs";
import { makeValidator } from "./lib/schema-lite.mjs";
import * as C from "../scripts/chain-history-spec.mjs";
import { answers } from "../tools/history/gateway/answers.js";
import { createLimiter, LIMIT_NAMES, limitProblems } from "../tools/history/gateway/limits.js";
import { METHODS } from "../tools/history/gateway/request.js";
import { storeSource } from "../tools/history/gateway/store-source.js";
import { RIGHTS, policyProblems } from "../worker/lib/history/commercial-policy.js";
import { PUBLIC_CODE } from "../worker/lib/history/credit-ledger.js";
import { ALICE, BOB, EMPTY, TOKEN, createService } from "./fixtures/chain-history/service.mjs";
import { tariff } from "./fixtures/history-ledger/support.mjs";
import { KEYS, LIMITS, record, rights } from "./fixtures/history-gateway/parts.mjs";
import { world } from "./fixtures/history-gateway/world.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok ? "" : "  → " + JSON.stringify(detail)?.slice(0, 700)}`); };
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8"), json = (p) => JSON.parse(read(p));
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const validate = makeValidator({ $defs: json("docs/api/chain-history/openapi.json").components.schemas });
const code = (r) => r.body?.error?.data?.code ?? r.body?.error?.code ?? null;
const call = (id, method, ...params) => ({ jsonrpc: "2.0", id, method, params });
const batch = (w, members, o) => w.ask("/rpc/v1/1", { body: members, ...o });
const one = "/v1/chains/1", block = one + "/blocks/250", once = (k) => ({ headers: { "idempotency-key": k } });
const never = () => new Promise(() => {}), down = () => { throw new Error("https://origin.example/secret-path is down"); };
const clean = (w, o = "a") => w.ledgers.get("org_" + o).audit({ full: true }).ok && w.spent(o).held === 0;

console.log("The contract");
{
  // Ids, times and cursors belong to one answer. Everything else has to be the same.
  const own = (r) => sorted(JSON.parse(JSON.stringify(r).replace(/"(request_id|observed_at|next_cursor|root)":"[^"]*",?/g, "").replace(/,}/g, "}")));
  for (const { id } of C.CHAINS) {
    const w = world(), bad = [];
    let cursor = null;
    for (const x of json("docs/api/chain-history/examples.json").chains[id]) {
      const r = await w.ask(cursor && x.request.path.includes("cursor=") ? x.request.path.replace(/cursor=.*/, "cursor=" + cursor) : x.request.path, { body: x.request.body });
      cursor = r.body.page?.next_cursor ?? cursor;
      const same = JSON.stringify(own(r.body)) === JSON.stringify(own(x.response.body)), heads = ["x-history-units", "x-history-generation", "x-history-checkpoint"].every((h) => r.headers[h] === x.response.headers[h]);
      if (r.status !== 200 || validate(x.schema, r.body).length || !same || !heads) bad.push([x.name, r.status, validate(x.schema, r.body), own(r.body), own(x.response.body)]);
    }
    check(`chain ${id}: all 10 examples get the answer of the contract`, !bad.length, bad[0]);
  }
  const bad = [], natural = ["invalid_request", "unauthenticated", "chain_not_supported", "method_not_supported", "height_not_final", "invalid_params", "range_too_large", "history_unavailable", "parse_error", "unsupported_block_tag", "batch_too_large", "not_canonical"];
  for (const e of json("docs/api/chain-history/errors.json").errors) for (const t of ["rest", "rpc"]) {
    const x = e[t + "_example"]; if (!x || !natural.includes(e.code)) continue;
    const w = world(); while (w.service.head() < 2000 && e.code === "range_too_large") w.service.advance();
    const r = await w.ask(x.request.path, { body: x.request.body, key: x.request.key === null ? null : KEYS.a });
    if (r.status !== x.response.status || code(r) !== e.code || validate(t === "rest" ? "ErrorAnswer" : "RpcFailure", r.body).length || w.spent().used) bad.push([e.code, t, r]);
  }
  check("each refusal that a request causes by itself is the one of the contract, and free", !bad.length, bad[0]);
  const w = world(), all = { eth_getBlockByNumber: ["finalized", true], eth_getBlockByHash: [w.service.world.get("1").bh(101), true], eth_getTransactionByHash: [w.service.tx("1", 101)], eth_getTransactionReceipt: [w.service.tx("1", 101)], eth_getLogs: [{ blockHash: w.service.world.get("1").bh(101), address: [TOKEN.toUpperCase().replace("0X", "0x")] }],
    eth_getBalance: [ALICE, "finalized"], eth_getTransactionCount: [EMPTY, "finalized"], eth_getCode: [EMPTY, "finalized"], eth_getStorageAt: [ALICE, "0x0", "finalized"] };
  eq("every method has a case", Object.keys(all).sort(), Object.keys(C.RPC_METHODS).filter((m) => m !== "eth_chainId").sort());
  for (const [m, params] of Object.entries(all)) {
    const r = await w.rpc(m, params), want = w.service.handle({ method: "POST", path: "/rpc/v1/1", body: JSON.stringify(call(1, m, ...params)) }).body;
    eq(`${m}: the same result as the contract`, sorted(r.body), sorted(want));
  }
}

console.log("Off unless everything says on");
{
  const off = async (o, path = block) => { const w = world(o), r = await w.ask(path); return [r.status, code(r), w.sources(), w.spent().used]; };
  eq("the main switch, paid reads, the chain and the method each stop it alone", [await off({ switches: { on: false } }), await off({ switches: { paid: false } }), await off({ switches: { chains: { 10: true } } }), await off({ switches: { methods: {} } })], Array(4).fill([503, "not_enabled", 0, 0]));
  eq("a switch has to be exactly true", await off({ switches: { on: "true" } }), [503, "not_enabled", 0, 0]);
  eq("one chain that is off leaves the others on", (await off({ switches: { chains: { 1: true } } }))[0], 200);
  eq("a missing limit keeps it off", [await off({ limits: { response_bytes: undefined } }), await off({ limits: { global_open: 0 } }), await off({ environment: "staging" })], Array(3).fill([503, "not_enabled", 0, 0]));
  eq("no limit has a default", limitProblems({}), [...LIMIT_NAMES]);
  check("a request may not outlive the hold of the ledger", limitProblems({ ...LIMITS, deadline_ms: 99_000 }).includes("deadline_ms"));
  eq("nor may a limit that counts running work be below the places of one customer", limitProblems({ ...LIMITS, organization_open: 51 }), ["peer_refused_per_minute"]);
  const w = world({ switches: { on: false } }); await w.ask(block);
  eq("when it is off, not even the key is looked up", w.steps, []);
  const src = readdirSync(new URL("../tools/history/gateway/", import.meta.url)).map((f) => read("tools/history/gateway/" + f)).join("\n");
  check("no module reads a setting, opens a connection or names a host", !/\benv\.|process\.|globalThis\.fetch|(?<!function )\bfetch\(|https?:\/\/|\bimport\(/.test(src));
  check("the Worker, its routes and its settings do not know it", !/history\/gateway|chain-history|\/rpc\/v1/.test(read("worker/index.js") + read("docs/worker-routes.json") + read("wrangler.jsonc")));
  check("the synthetic rights are valid, and the committed ones refuse everything", !policyProblems(rights()).length);
  const real = world(); real.state.policy = json("docs/decisions/commercial-history-rights.json");
  const r = await real.ask(block); eq("with the committed rights nobody gets an answer, and no source or checkpoint is asked", [r.status, code(r), real.steps.filter((s) => s !== "authority")], [403, "rights_denied", []]);
}

console.log("Keys and members");
{
  const w = world();
  const ways = { "a revoked key": (r) => { r.key.state = "revoked"; }, "a key past its end": (r) => { r.key.expires_at = w.clock.at; }, "a key without an end": (r) => { delete r.key.expires_at; }, "a deleted member": (r) => { r.member.state = "deleted"; }, "no member": (r) => { r.member = null; },
    "a closed organization": (r) => { r.organization.state = "suspended"; }, "a closed project": (r) => { r.project.state = "archived"; }, "a project name that could reach another ledger key": (r) => { r.project.id = "prj_a:own:x"; } };
  const seen = new Set();
  for (const [name, change] of Object.entries(ways)) { w.put("a", record("a")); w.edit("a", change); const r = await w.ask(block); eq(`${name} is refused`, [r.status, code(r)], [401, "unauthenticated"]); seen.add(r.text.replace(/req_\w+/, "")); }
  const r = await w.ask(block, { key: KEYS.nobody }); seen.add(r.text.replace(/req_\w+/, ""));
  check("they all get the same words, so nobody learns that a key exists", seen.size === 1 && r.status === 401, [...seen]);
  eq("none of them reached a source", w.sources(), 0);
  const n = w.steps.length;
  for (const k of [null, "dfs_live_" + "1".repeat(40), "dfs_sbx_" + "1".repeat(40), "dfs_prd_" + "1".repeat(40), KEYS.a.toUpperCase(), KEYS.a + "0"]) eq(`${k ? k.slice(0, 9) + "…" : "no key"} is refused by its form`, (await w.ask(block, { key: k })).status, 401);
  eq("and no one is asked about them", w.steps.length, n);
}
{
  const w = world(), late = { ...record("a").key, id: "key_old", expires_at: w.clock.at + 60_000 };
  w.put("a_old", record("a", { key: late }));
  eq("a rotated key works until the end of its overlap", [(await w.ask(block, { key: KEYS.a_old })).status, (w.clock.at += 60_000, (await w.ask(block, { key: KEYS.a_old })).status), (await w.ask(block)).status], [200, 401, 200]);
}
{
  const grants = { "no grant": (r) => { r.grant = null; }, "only the daily allowance of the scoring API": (r) => { r.grant = { "bulk_api.requests.day": 1e6, tier: "enterprise", scopes: ["ratings:read"] }; }, "a sandbox right of /v2": (r) => { r.grant = { ...r.grant, product: "ratings-v2" }; }, "a free plan": (r) => { r.grant.paid = false; },
    "a grant that says paid in words": (r) => { r.grant.paid = "true"; }, "a grant of another environment": (r) => { r.grant.environment = "production"; }, "a grant past its end": (r) => { r.grant.expires_at = 1; }, "no agreed price version": (r) => { r.grant.tariff_version = null; }, "another chain": (r) => { r.grant.chains = ["10"]; }, "another method": (r) => { r.grant.methods = ["eth_getLogs"]; } };
  for (const [name, change] of Object.entries(grants)) { const w = world(); w.edit("a", change); const r = await w.ask(block); eq(`${name} gives no access`, [r.status, code(r), w.sources(), w.spent().used], [403, "access_denied", 0, 0]); }
  const w = world(); w.edit("a", (r) => { r.grant.chains = ["10"]; });
  eq("the list shows only what the key covers", (await w.ask("/v1/chains")).body.data.map((c) => c.chain_id), ["10"]);
}

console.log("Rights");
for (const [name, change] of Object.entries({ "a purpose nobody granted": (w) => w.edit("a", (r) => { r.grant.tenant_use = "customer_redistribution"; }), "an unknown purpose": (w) => w.edit("a", (r) => { r.grant.tenant_use = "anything"; }), "another country": (w) => w.edit("a", (r) => { r.grant.territory = "US"; }),
  "no rights record": (w) => { w.state.policy = null; }, "a withdrawn grant": (w) => { for (const g of w.state.policy.grants) g.state = "withdrawn"; } })) {
  const w = world(); w.state.policy = rights((g) => ({ ...g, rights: { ...Object.fromEntries(RIGHTS.map((r) => [r, "permitted"])), redistribution: "refused" } })); change(w);
  const r = await w.ask(block); eq(`${name}: refused before the checkpoint, a source or a charge`, [r.status, code(r), w.steps.some((s) => s === "head" || s === "reserve" || s.startsWith("source")), w.spent().used], [403, "rights_denied", false, 0]);
}

console.log("Permission that ends during a request");
for (const [when, hook] of [["before the source is asked", "head"], ["while the source answers", "source:live"], ["while the charge is booked", "capture"]]) {
  for (const [what, change, want] of [["the key is revoked", (w) => w.edit("a", (r) => { r.key.state = "revoked"; }), "unauthenticated"], ["the member leaves", (w) => w.edit("a", (r) => { r.member.state = "deleted"; }), "unauthenticated"], ["the plan ends", (w) => w.edit("a", (r) => { r.grant.paid = false; }), "access_denied"],
    ["the key moves to another organization", (w) => w.put("a", { ...record("b"), key: record("a").key }), "unauthenticated"], ["the right is withdrawn", (w) => { for (const g of w.state.policy.grants) g.state = "withdrawn"; }, "rights_denied"]]) {
    const w = world(); w.hooks[hook] = () => { change(w); };
    const r = await w.ask(block);
    eq(`${what} ${when}: nothing is sent, nothing stays charged`, [code(r), "data" in r.body, r.body.usage, w.spent(), w.sources(), clean(w)], [want, false, { charged: false, units: "0" }, { used: 0, held: 0 }, hook === "head" ? 0 : 1, true]);
  }
}
{
  const w = world(); let n = 0; w.hooks["source:live"] = () => { if (++n === 3) w.edit("a", (r) => { r.key.state = "revoked"; }); };
  const r = await batch(w, [1, 2, 3, 4].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)));
  eq("in a batch the two finished answers are held back too, and given back", [r.status, code(r), Array.isArray(r.body), r.headers["x-history-units"], w.spent(), clean(w)], [401, "unauthenticated", false, "0,0,0,0", { used: 0, held: 0 }, true]);
  const g = world(); n = 0; g.hooks["source:live"] = () => { if (++n === 2) g.edit("a", (x) => { x.grant.methods = ["eth_getBlockByNumber"]; }); };
  const s = await batch(g, [call(1, "eth_getTransactionReceipt", g.service.tx("1", 101)), call(2, "eth_getBlockByNumber", "0x1", false)]);
  eq("a method taken away only stops its own member", [s.status, s.body[0].error?.data.code, s.body[1].result?.number, s.headers["x-history-units"], g.spent().used], [200, "access_denied", "0x1", "0,1", 1]);
  const d = world(); n = 0; d.hooks["source:live"] = () => { if (++n === 2) for (const x of d.state.policy.grants) x.state = "withdrawn"; };
  const e = await batch(d, [1, 2].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)));
  eq("a right withdrawn during the second member holds back the first as well", [e.body.map((x) => x.error?.data.code), d.spent(), clean(d)], [["rights_denied", "rights_denied"], { used: 0, held: 0 }, true]);
  const u = world(); u.hooks.capture = () => { u.edit("a", (x) => { x.key.state = "revoked"; }); }; u.hooks.reverse = down;
  const t = await u.ask(block); eq("if the charge cannot be given back, the usage is open and not zero", [t.status, t.body.usage, u.spent().used], [401, null, 1]);
  const a = world(); n = 0; a.hooks.authority = () => { if (++n > 2) down(); };
  const q = await a.ask(block); eq("if the last check cannot be made, nothing is sent", [q.status, code(q), a.spent().used], [503, "authority_unavailable", 0]);
}

console.log("Cache");
{
  const w = world({ cached: true }), path = `${one}/receipts/${w.service.tx("1", 101)}`, a = await w.ask(path, once("k1")), b = await w.ask(path, { key: KEYS.b, ...once("k1") });
  eq("the second organization gets the same data from the cache, and pays by itself", [JSON.stringify(a.body.data) === JSON.stringify(b.body.data), w.sources(), w.spent("a").used, w.spent("b").used], [true, 1, 1, 1]);
  check("request id and usage are its own", a.body.meta.request_id !== b.body.meta.request_id && b.body.meta.request_id === b.headers["x-request-id"]);
  const kept = JSON.stringify([...w.state.cache]);
  check("the cache holds no key, organization, project, request id or cursor", w.state.cache.size === 1 && !/dfs_hst|org_|prj_|mem_|req_|k1|cursor/.test(kept), kept.slice(0, 300));
  w.edit("b", (r) => { r.key.state = "revoked"; }); eq("a revoked key gets nothing from the cache", (await w.ask(path, { key: KEYS.b })).status, 401);
  w.put("b", record("b")); w.hooks.cache = () => { w.edit("b", (r) => { r.member.state = "deleted"; }); };
  const c = await w.ask(path, { key: KEYS.b }); eq("nor one that ends while the cache is read", [c.status, w.spent("b").used, w.sources()], [401, 1, 1]);
  w.hooks.cache = null; w.put("b", record("b")); w.service.replace("1");
  eq("replaced history is not read from the cache", [(await w.ask(path, { key: KEYS.b })).body.meta.generation, w.sources()], ["gen_2", 2]);
  for (const g of w.state.policy.grants) g.rights.cache = "refused";
  await w.ask(path); eq("without the right to keep answers, the source is asked", w.sources(), 3);
}
{
  const w = world({ cached: true }), path = `${one}/receipts/${w.service.unknown}`;
  await w.ask(path); await w.ask(path); eq("an absence is never cached: it holds only up to one checkpoint", [w.state.cache.size, w.sources()], [0, 2]);
  await w.ask(block); const [k, v] = [...w.state.cache][0]; v.value.data.block.number = "251"; w.state.cache.set(k, v);
  const r = await w.ask(block); eq("a cached answer to another question counts as a miss", [r.status, r.body.data.number, w.sources()], [200, "250", 4]);
  const n = w.sources(); await w.rpc("eth_getBlockByNumber", ["0xfa", true]); await w.rpc("eth_getBlockByNumber", ["0xfa", false]);
  eq("a block with and without its transactions are two entries; both notations share one", w.sources() - n, 1);
}

console.log("Organizations stay apart");
{
  const w = world(), path = `${one}/addresses/${ALICE}/transfers?kind=erc20&limit=2`, a = await w.ask(path, once("same")), b = await w.ask(path, { key: KEYS.b, ...once("same") });
  eq("the same Idempotency-Key in two organizations is two requests", [a.status, b.status, w.spent("a").used, w.spent("b").used], [200, 200, 1, 1]);
  const stolen = await w.ask(path + "&cursor=" + a.body.page.next_cursor, { key: KEYS.b });
  eq("a cursor of one is worth nothing to the other", [stolen.status, code(stolen), stolen.text.includes("org_a")], [422, "cursor_invalid", false]);
  const mine = await w.ask(path + "&cursor=" + a.body.page.next_cursor); eq("its owner reads on", [mine.status, mine.body.data.length > 0], [200, true]);
  w.put("a_old", record("a", { key: { ...record("a").key, id: "key_2" } })); eq("also with a rotated key of the same project", (await w.ask(path + "&cursor=" + a.body.page.next_cursor, { key: KEYS.a_old })).status, 200);
  const receipts = [...w.ledgers.values()].map((L) => L.rows("SELECT key, project FROM holds"));
  check("each ledger holds only its own receipts", receipts[0].every((h) => h.project === "prj_a") && receipts[1].every((h) => h.project === "prj_b"), receipts);
}

console.log("Pages");
{
  const w = world(), base = `${one}/addresses/${ALICE}/transfers?limit=3`, want = [...w.service.world.get("1").transfers].filter((t) => +t.block_number <= 1000 && (t.from === ALICE || t.to === ALICE)).map((t) => t.id), got = []; let cursor = null, ends = new Set(), tops = new Set();
  do { const r = await w.ask(base + (cursor ? "&cursor=" + cursor : "")); got.push(...r.body.data.map((t) => t.id)); tops.add(r.body.meta.checkpoint.number); if (r.body.page.next_cursor) ends.add(r.body.page.cursor_expires_at); cursor = r.body.page.next_cursor; w.service.advance(); } while (cursor);
  eq("all pages together are the full list, once each, also while the chain grows", got, want);
  eq("all at the first checkpoint, and no page extends the lifetime", [[...tops], ends.size], [["1000"], 1]);
  const c = (await w.ask(base)).body.page.next_cursor, next = `${base}&cursor=${c}`;
  const flip = (i) => c.slice(0, i) + (c[i] === "A" ? "B" : "A") + c.slice(i + 1);
  eq("a changed or cut cursor, or one of another query, is refused", await (async () => { const s = []; for (const x of [flip(0), flip(c.length - 3), c.split(".")[0], "", c + "." + c, "x".repeat(5000)]) s.push((await w.ask(`${base}&cursor=${x}`)).status); return s; })(), Array(6).fill(422));
  eq("another limit on the next page is fine, another kind is not", [(await w.ask(next.replace("limit=3", "limit=1"))).status, (await w.ask(next + "&kind=erc20")).status], [200, 422]);
  w.service.replace("1"); eq("after history was replaced the client starts again", code(await w.ask(next)), "generation_replaced");
  const d = (await w.ask(base)).body.page.next_cursor; w.clock.at += C.LIMITS.cursor_ttl_s * 1000; eq("a cursor ends after its lifetime", (await w.ask(`${base}&cursor=${d}`)).status, 410);
}

console.log("Limits");
{
  const w = world(), many = (n) => Array.from({ length: n }, (_, i) => call(i, "eth_getBlockByNumber", "0x1", false));
  const big = await batch(w, many(C.LIMITS.batch_members + 1)); eq("a batch over the limit runs nothing", [big.status, code(big), w.sources()], [413, "batch_too_large", 0]);
  const fat = await w.ask("/rpc/v1/1", { body: " ".repeat(C.LIMITS.body_bytes + 1) }); eq("a body over the limit is refused", [fat.status, code(fat)], [413, "request_too_large"]);
  let sent = 0; const drip = new ReadableStream({ pull(x) { sent += 8192; x.enqueue(new Uint8Array(8192).fill(32)); } });
  const s = await w.fetch(new Request("https://history.invalid/rpc/v1/1", { method: "POST", body: drip, duplex: "half", headers: { authorization: "Bearer " + KEYS.a } }));
  check("an endless body without a length is cut off at the limit", s.status === 413 && sent < 4 * C.LIMITS.body_bytes, [s.status, sent]);
  const bad = { jsonrpc: "2.0", id: 9, method: "eth_getBlockByNumber", params: ["0x1", false], from: "x" }, r = await batch(w, [bad, null, 7, call({ a: 1 }, "eth_chainId"), call(4, "constructor"), call(5, "eth_sendRawTransaction", "0x"), { jsonrpc: "2.0", method: "eth_getBlockByNumber", params: ["0x1", false] }]);
  eq("members are refused one by one; one without an id is not run", [r.body.map((x) => x.error?.data.code), w.sources(), r.headers["x-history-units"]], [["invalid_request", "invalid_request", "invalid_request", "invalid_request", "method_not_supported", "method_not_supported"], 0, "0,0,0,0,0,0,0"]);
  eq("only notifications: 204 and no body", await batch(w, [{ jsonrpc: "2.0", method: "eth_chainId" }]).then((x) => [x.status, x.text]), [204, ""]);
  eq("another verb is refused", [(await w.ask(block, { method: "POST", body: "{}" })).status, (await w.ask("/rpc/v1/1")).status, (await w.ask("/rpc/v1/1?key=x", { body: call(1, "eth_chainId") })).status], [404, 404, 404]);
  eq("an address of a source cannot be given", [(await w.ask(block + "?source=https://elsewhere.example")).status, (await w.ask("/rpc/v1/1/https://elsewhere.example", { body: call(1, "eth_chainId") })).status], [400, 404]);
}
{
  const w = world({ limits: { response_bytes: 300 } }), r = await w.ask(block);
  eq("an answer over the byte limit is refused and free", [r.status, code(r), w.spent()], [422, "result_too_large", { used: 0, held: 0 }]);
  const b = world({ limits: { response_bytes: 900 } }), s = await batch(b, [1, 2, 3].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)));
  check("in a batch the bytes of all members count, and only those that fit are charged", s.body.filter((x) => x.result).length === b.spent().used && b.spent().used > 0 && s.body.at(-1).error?.data.code === "result_too_large", [s.headers, b.spent()]);
  const l = world(), logs = Array.from({ length: C.LIMITS.log_results + 1 }, (_, i) => i); l.hooks["source:live"] = (op) => ({ generation: "gen_1", checkpoint: { number: "1000" }, value: { data: [], next: logs.length > op.limit ? "more" : null } });
  eq("logs that do not fit one JSON-RPC answer are refused, not cut", [code(await l.rpc("eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x2", address: TOKEN }])), l.spent().used], ["result_too_large", 0]);
}
{
  const w = world({ limits: { project_per_minute: 3 } }), s = []; for (let i = 0; i < 4; i++) s.push(await w.ask(block));
  eq("requests per minute end with 429 and the seconds to wait", [s.map((r) => r.status), s[3].headers["retry-after"], s[3].body.error.retry_after_s, w.spent().used], [[200, 200, 200, 429], "60", "60", 3]);
  eq("the other organization is not held up", (await w.ask(block, { key: KEYS.b })).status, 200);
  w.clock.at += 60_000; eq("the next minute is free again", (await w.ask(block)).status, 200);
  eq("a batch counts each member", code(await batch(w, [1, 2, 3].map((i) => call(i, "eth_chainId")))), "rate_limited");
  const j = world({ limits: { project_per_minute: 2 } }); await j.ask("/rpc/v1/1", { body: "{" }); await j.ask(block + "?x=1"); eq("a broken request counts too", (await j.ask(block)).status, 429);
  const f = world({ limits: { organization_open: 2, organization_failed_per_minute: 2 } }); f.hooks["source:live"] = down; const t = []; for (let i = 0; i < 4; i++) t.push((await f.ask(block)).status);
  eq("free failures are limited, because each costs a source read", [t, f.sources(), f.spent().used], [[503, 503, 429, 429], 2, 0]);
  const p = world({ limits: { organization_open: 2, peer_refused_per_minute: 2 } }), from = (ip) => ({ key: KEYS.nobody, headers: { "cf-connecting-ip": ip } }), u = []; for (let i = 0; i < 3; i++) u.push((await p.ask(block, from("192.0.2.1"))).status);
  eq("guessing keys from one address is stopped before the key is looked up", [u, p.steps.length, (await p.ask(block, from("192.0.2.2"))).status], [[401, 401, 429], 2, 401]);
  const g = world({ limits: { global_per_minute: 1 } }); await g.ask(block); const q = await g.ask(block, { key: KEYS.b }); eq("a full service says so, and does not blame the customer", [q.status, code(q), "retry-after" in q.headers], [503, "at_capacity", true]);
}

console.log("Capacity");
{
  const w = world({ limits: { organization_open: 9, global_open: 9 } }); let free; const gate = new Promise((ok) => { free = ok; }); w.hooks["source:live"] = () => gate;
  const open = [1, 2, 3].map(() => w.ask(block)); await new Promise((ok) => setTimeout(ok, 20));
  const fourth = await w.ask(block);
  eq("with every customer slot in use the next one gets 503 with Retry-After", [fourth.status, code(fourth), fourth.headers["retry-after"], w.state.pools.user_reads], [503, "at_capacity", "1", 0]);
  eq("the slots of ratings and alerts are never asked for, also when customers wait", [w.state.pools.scoring, [...new Set(w.state.pools.asked)]], [4, ["user_reads"]]);
  eq("what needs no source is still answered", (await w.rpc("eth_chainId", [])).body.result, "0x1");
  free(); eq("the three are served and their slots come back", [(await Promise.all(open)).map((r) => r.status), w.state.pools.user_reads], [[200, 200, 200], 3]);
  const o = world({ limits: { organization_open: 1 } }); let go; const wait = new Promise((ok) => { go = ok; }); o.hooks["source:live"] = () => wait; const first = o.ask(block); await new Promise((ok) => setTimeout(ok, 10)); const second = await o.ask(block), other = o.ask(block, { key: KEYS.b }); go();
  eq("one organization cannot take every place", [second.status, (await other).status, (await first).status, (await o.ask(block)).status], [429, 200, 200, 200]);
  const x = world(); x.hooks["source:live"] = down; for (let i = 0; i < 5; i++) await x.ask(block); x.hooks.head = down; await x.ask(block); eq("failures give every slot back", x.state.pools.user_reads, 3);
  const L = createLimiter({ limits: LIMITS, now: () => 0 }), a = await L.open({ organization: "o" }); a.back(); a.back(); const b = await L.open({ organization: "o" }), c = await L.open({ organization: "o" }); b.back(); b.back(); const all = []; for (let i = 0; i < 4; i++) all.push((await L.open({ organization: "o" })).ok); eq("a place given back twice counts once", [c.ok, ...all], [true, true, true, true, false]);
}

console.log("Time");
{
  const quick = { deadline_ms: 60, settle_ms: 30 };
  for (const [name, hook, want] of [["a source", "source:live", [504, "timeout"]], ["the checkpoint", "head", [504, "timeout"]], ["the key check", "authority", [503, "authority_unavailable"]], ["the ledger", "reserve", [503, "billing_unavailable"]]]) {
    const w = world({ limits: quick }); w.hooks[hook] = never; const t = Date.now(), r = await w.ask(block);
    check(`${name} that never answers ends the request in time, free`, r.status === want[0] && code(r) === want[1] && w.spent().used === 0 && w.spent().held === 0 && Date.now() - t < 1500, [r.status, code(r), w.spent(), Date.now() - t]);
  }
  const w = world({ limits: quick }); let n = 0; w.hooks["source:live"] = () => (++n === 2 ? never() : undefined);
  const r = await batch(w, [1, 2, 3].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)));
  eq("in a batch the finished member is answered and the rest time out", [r.status, r.body.map((x) => x.error?.data.code ?? "ok"), w.spent(), w.state.pools.user_reads], [200, ["ok", "timeout", r.body[2].error?.data.code], { used: 1, held: 0 }, 3]);
  const s = world({ limits: quick }), slow = await s.fetch(new Request("https://history.invalid/rpc/v1/1", { method: "POST", body: new ReadableStream({ pull: never }), duplex: "half", headers: { authorization: "Bearer " + KEYS.a } }));
  eq("a body that never ends its sentence is given up", slow.status, 504);
}

console.log("Sources that fail or lie");
{
  const w = world(); w.hooks["source:live"] = down; const r = await w.ask(block);
  eq("a source that is down", [r.status, code(r), r.body.usage.charged, w.spent().held], [503, "source_unavailable", false, 0]);
  check("its address and message never reach the customer or the log", !/origin|secret/.test(r.text + JSON.stringify(w.state.seen)), r.text);
  const t = world(); t.hooks["source:live"] = () => { throw Object.assign(new Error("429"), { code: "rate_limited" }); }; eq("the limit of a source is not reported as the customer's", code(await t.ask(block)), "source_unavailable");
  const s = world({ second: true }); s.hooks["source:live"] = down; const o = await s.ask(block); eq("another permitted source answers, at one price", [o.status, s.sources(), s.spent().used], [200, 2, 1]);
  const n = world({ second: true }); n.hooks["source:live"] = down; for (const g of n.state.policy.grants) if (g.source === "second") g.state = "withdrawn"; eq("one without a right is not asked", [(await n.ask(block)).status, n.steps.includes("source:second")], [503, false]);
  const lies = { "another block": (v) => { v.data.block.number = "251"; }, "no hash": (v) => { delete v.data.block.hash; }, "an absence at a final height": (v) => { v.data = null; }, "a surprise page": (v) => { v.next = "1"; } };
  const honest = { data: { block: (await world().ask(block)).body.data } };
  for (const [name, change] of Object.entries(lies)) { const x = world(), v = structuredClone(honest); change(v); x.hooks["source:live"] = () => ({ generation: "gen_1", checkpoint: { number: "1000" }, searched: { from: "0", to: "1000" }, value: v }); const a = await x.ask(block); eq(`${name}: refused as inconsistent, free`, [a.status, code(a), x.spent()], [502, "inconsistent_source", { used: 0, held: 0 }]); }
  const h = world(); eq("a height above the checkpoint is refused without asking the source", [code(await h.ask(one + "/blocks/1001")), h.sources()], ["height_not_final", 0]);
  const g = world(); g.hooks["source:live"] = () => ({ generation: "gen_9", checkpoint: { number: "1000" }, value: honest }); eq("an answer of another generation is refused, and worth asking again, because no cursor is involved", code(await g.ask(block)), "source_unavailable");
  const st = world({ stored: true }); eq("stored history is served under its own right", (await st.ask(block)).status, 200); for (const x of st.state.policy.grants) x.version = 2; eq("and not after the grant it was built under has changed", code(await st.ask(block)), "rights_denied");
}
{
  const logs = createService().world.get("1").logs.filter((l) => l.address === TOKEN && +l.block_number <= 1000), op = { kind: "logs", from: 0, to: 1000, addresses: [TOKEN], topics: [], limit: 50 }, top = { number: "1000" }, v = (data, next = null) => answers(op, { data, next }, top);
  eq("a log list: in order passes; reversed, doubled, of another contract, above the checkpoint or too long does not", [v(logs), v([...logs].reverse()), v([logs[0], logs[0]]), v([{ ...logs[0], address: BOB }]), v([{ ...logs[0], block_number: "1001" }]), answers({ ...op, limit: 1 }, { data: logs, next: null }, top), answers({ ...op, topics: [["0x" + "1".repeat(64)]] }, { data: logs, next: null }, top)], [true, false, false, false, false, false, false]);
  const moves = createService().world.get("1").transfers.filter((t) => t.from === ALICE).map((t) => ({ ...t, direction: t.from === t.to ? "self" : "out" })).filter((t) => +t.block_number <= 1000), q = { kind: "transfers", address: ALICE, kinds: [...C.TRANSFER_KINDS], from: 0, to: 1000, limit: 50 };
  eq("a transfer list: right direction passes, the wrong one or a stranger's does not", [answers(q, { data: moves, next: null }, top), answers(q, { data: [{ ...moves[0], direction: "in" }], next: null }, top), answers(q, { data: [{ ...moves[0], from: BOB, to: BOB, direction: "self" }], next: null }, top)], [true, false, false]);
  const w = world(); w.hooks.coverage = () => ({ generation: "gen_1", checkpoint: { number: "1000", hash: "0x" + "1".repeat(64) }, methods: Object.fromEntries(C.COVERAGE_METHODS.map((m) => [m, { ranges: [{ from: "0", to: "1000" }], gaps: [], measured: null }])) });
  const r = await w.ask(one + "/coverage"); eq("a range without a measurement is shown as a gap that nobody checked", r.body.data.methods.map((m) => [m.status, m.ranges.length, m.measured, ...m.gaps.map((g) => [g.from, g.to, g.reason].join())].join("|")), C.COVERAGE_METHODS.map(() => "none|0||0,1000,not_checked"));
}

console.log("Charges");
{
  const w = world(), a = await w.ask(block, once("k")), b = await w.ask(block, once("k"));
  eq("the same key and request: the answer again, charged once", [a.body.meta.usage, JSON.stringify(a.body.data) === JSON.stringify(b.body.data), w.spent().used], [{ charged: true, units: "1" }, true, 1]);
  const c = await w.ask(one + "/blocks/251", once("k")); eq("the same key, another request: a conflict", [c.status, code(c), w.spent().used], [409, "idempotency_conflict", 1]);
  await w.ask(block, once("k")); await w.ask(block, once("k")); const d = await w.ask(block, once("k")); eq("free repeats end", [d.status, code(d), d.body.usage.charged, w.spent().used], [409, "repeat_ended", true, 1]);
  eq("a key with # or a space, or a long one, is refused", await Promise.all(["k#0", "a b", "x".repeat(65)].map(async (k) => code(await w.ask(block, once(k))))), Array(3).fill("invalid_request"));
  await w.ask(block); await w.ask(block); eq("without a key each request is its own", w.spent().used, 3);
}
{
  const w = world(), m = [call(1, "eth_getBlockByNumber", "0x1", false), call(2, "eth_getBalance", ALICE, "0x1"), call(3, "eth_getBlockByNumber", "0x1", false)], r = await batch(w, m, once("b"));
  eq("a batch charges the answered members, each once", [r.headers["x-history-units"], w.spent()], ["1,0,1", { used: 2, held: 0 }]);
  const again = await batch(w, m.map((x) => ({ ...x, id: "new" + x.id })), once("b")); eq("repeated with new ids: no second charge, and the new ids", [again.body.map((x) => x.id), w.spent().used], [["new1", "new2", "new3"], 2]);
  eq("one member changed: the whole batch conflicts, and the one that is not covered stays refused", (await batch(w, [m[0], m[1], call(3, "eth_getBlockByNumber", "0x2", false)], once("b"))).body.map((x) => x.error?.data.code), ["idempotency_conflict", "history_unavailable", "idempotency_conflict"]);
}
{
  const p = world({ credits: 2 }), s = []; for (let i = 0; i < 3; i++) s.push(await p.ask(block)); eq("the credits are used up: 402, and the source is not asked", [s.map((r) => r.status), code(s[2]), p.sources()], [[200, 200, 402], "spend_limit_reached", 2]);
  const k = world({ caps: { org: 100, prj_a: 1, prj_b: 1 } }); await k.ask(block); eq("the project's ceiling holds", code(await k.ask(block)), "spend_limit_reached");
  const n = world({ doc: tariff({ version: 2, methods: { eth_getBlockByNumber: { units: 1, credits_per_unit: 1 } } }) }); eq("a price the customer has not agreed to is refused", [code(await n.ask(block)), n.sources()], ["price_changed", 0]);
  const u = world({ doc: tariff() }); eq("a method without a price is not given away", [code(await u.ask(block)), u.sources()], ["billing_unavailable", 0]);
  for (const [name, hook] of [["down", "reserve"]]) { const w = world(); w.hooks[hook] = down; const r = await w.ask(block); eq(`billing that is ${name}: no answer and no source`, [r.status, code(r), w.sources()], [503, "billing_unavailable", 0]); }
  const l = world(); let n1 = 0; l.hooks.capture = (a) => { if (++n1 <= 2) { l.ledgers.get("org_a").capture(a); down(); } }; const r = await l.ask(block, once("lost"));
  eq("nobody confirms the charge: nothing is sent, and the usage is open", [r.status, code(r), r.body.usage, validate("ErrorAnswer", r.body)], [503, "charge_unconfirmed", null, []]);
  const t = await l.ask(block, once("lost")); eq("the same key then gets the answer, charged once", [t.status, l.spent(), clean(l)], [200, { used: 1, held: 0 }, true]);
  const two = world(); let go; const wait = new Promise((ok) => { go = ok; }); two.hooks["source:live"] = () => wait; const first = two.ask(block, once("x")); await new Promise((ok) => setTimeout(ok, 10)); const second = await two.ask(block, once("x")); go();
  eq("the same key twice at once: the second waits, one charge, and its usage is open", [second.body.usage, second.status, code(second), Number(second.headers["retry-after"]) > 0, (await first).status, two.spent().used], [null, 409, "request_in_progress", true, 200, 1]);
  const c = world({ credits: 10, limits: { organization_open: 200, global_open: 200, peer_refused_per_minute: 200 } }); c.state.pools.user_reads = 200; const all = await Promise.all(Array.from({ length: 100 }, () => c.ask(block)));
  eq("100 requests at once with 10 credits: 10 answers", [all.filter((x) => x.status === 200).length, all.filter((x) => x.status === 402).length, c.spent(), clean(c)], [10, 90, { used: 10, held: 0 }, true]);
  check("every refusal of the ledger has a code of the contract", Object.keys(PUBLIC_CODE).every((k) => ["spend_limit_reached", "access_denied", "idempotency_conflict", "request_in_progress", "price_changed", "repeat_ended", "billing_unavailable"].some((c2) => c2 in C.ERRORS)));
  eq("a chain number is free and asks nobody", await (async () => { const w = world(); const x = await w.rpc("eth_chainId", []); return [x.body.result, x.headers["x-history-units"], w.sources(), w.spent().used]; })(), ["0x1", "0", 0, 0]);
}

// Found by the independent review of 2 January. Each part runs alone, so that one that throws does not hide the next.
const part = async (name, run) => { try { await run(); } catch (e) { check(`${name}: runs to its end`, false, String(e?.stack ?? e).slice(0, 400)); } };
const refuseType = (...types) => rights((g) => ({ ...g, data_types: g.data_types.filter((t) => !types.includes(t)) }));
const coverage = one + "/coverage", tx = (w, n = 101) => w.service.tx("1", n);

console.log("Every kind of data in an answer needs its own right");
await part("coverage", async () => {
  const w = world(); w.state.policy = json("docs/decisions/commercial-history-rights.json");
  const r = await w.ask(coverage); eq("without any right coverage is refused, and the store is not asked", [r.status, code(r), w.steps.filter((s) => s !== "authority")], [403, "rights_denied", []]);
  const p = world(); p.state.policy = refuseType("log"); const q = await p.ask(coverage), of = (m) => q.body.data?.methods.find((x) => x.method === m);
  eq("without a right for logs, logs and receipts are shown as not available, and the rest as before", [of("logs"), of("receipts")?.status, of("headers")?.status, validate("CoverageAnswer", q.body)], [{ method: "logs", status: "none", ranges: [], gaps: [{ from: "0", to: "1000", reason: "no_right" }], measured: null }, "none", "complete", []]);
  const e = world(); e.hooks.coverage = () => { for (const g of e.state.policy.grants) g.state = "withdrawn"; }; eq("a right that ends while coverage is read", code(await e.ask(coverage)), "rights_denied");
});
await part("types", async () => {
  const f = async (type, ask) => { const w = world(); w.state.policy = refuseType(type); const r = await ask(w); return [code(r), w.sources(), w.spent().used]; };
  eq("a block with its transactions needs the right for transactions; one with their hashes does not", [await f("transaction", (w) => w.rpc("eth_getBlockByNumber", ["0x65", true])), await f("transaction", (w) => w.rpc("eth_getBlockByNumber", ["0x65", false]))], [["rights_denied", 0, 0], [null, 1, 1]]);
  eq("a receipt needs the right for its logs", [await f("log", (w) => w.ask(`${one}/receipts/${tx(w)}`)), await f("log", (w) => w.ask(`${one}/transactions/${tx(w)}`))], [["rights_denied", 0, 0], [null, 1, 1]]);
  const s = world({ stored: true }); eq("stored: a full block and a receipt are served under the rights of what was stored", [(await s.rpc("eth_getBlockByNumber", ["0x65", true])).body.result?.number, (await s.ask(`${one}/receipts/${tx(s)}`)).status], ["0x65", 200]);
});
await part("changed grant", async () => {
  for (const [what, change] of [["country", (r) => { r.grant.territory = "US"; }], ["permitted use", (r) => { r.grant.tenant_use = "anything"; }]]) for (const hook of ["head", "source:live", "capture"]) {
    const w = world(); w.hooks[hook] = () => w.edit("a", change); const r = await w.ask(block);
    eq(`the ${what} of the grant changes during ${hook}: judged by the new one`, [code(r), r.body.usage, w.spent().used, w.sources()], ["rights_denied", { charged: false, units: "0" }, 0, hook === "head" ? 0 : 1]);
  }
});

console.log("A checkpoint that goes back");
await part("freeze", async () => {
  // The store froze at 500 after the gateway had read 1000. Its generation stays the same.
  const low = { number: "500", hash: "0x" + "5".repeat(64) }, frozen = (data) => () => ({ generation: "gen_1", checkpoint: low, searched: { from: "0", to: "500" }, value: { data } });
  const w = world(); w.hooks["source:live"] = frozen(null); const r = await w.ask(`${one}/transactions/${w.service.unknown}`);
  eq("an absence that was searched to 500 is not called absent to 1000", [r.status, code(r), w.spent().used], [503, "source_unavailable", 0]);
  const b = world(), data = { block: (await world().ask(one + "/blocks/250")).body.data }; b.hooks["source:live"] = frozen(data); eq("nor is another answer given at a checkpoint that no longer holds", code(await b.ask(block)), "source_unavailable");
  const u = world(); u.hooks["source:live"] = () => ({ generation: "gen_1", checkpoint: { number: "1000", hash: low.hash }, value: { data: null } }); eq("an absence that does not say how far it searched is refused", code(await u.ask(`${one}/transactions/${u.service.unknown}`)), "inconsistent_source");
  for (const searched of [{ from: "0", to: "999" }, { from: "1", to: "1000" }]) { u.hooks["source:live"] = () => ({ generation: "gen_1", checkpoint: { number: "1000", hash: low.hash }, searched, value: { data: null } }); eq(`or that searched only ${searched.from} to ${searched.to}`, code(await u.ask(`${one}/transactions/${u.service.unknown}`)), "inconsistent_source"); }
  const c = world(), base = `${one}/addresses/${ALICE}/transfers?limit=2`, next = (await c.ask(base)).body.page.next_cursor; c.hooks.head = () => ({ generation: "gen_1", checkpoint: low });
  const d = await c.ask(`${base}&cursor=${next}`); eq("a cursor above the lowered checkpoint ends", [code(d), d.body.error.retryable, c.sources()], ["generation_replaced", false, 1]);
  const s = world(); let n = 0; s.hooks.head = () => (n++ ? undefined : { generation: "gen_1", checkpoint: { ...low, number: "200" } }); eq("a transaction that became final a moment later is not an error of the source", code(await s.ask(`${one}/transactions/${tx(s, 250)}`)), "source_unavailable");
});

console.log("A charge that exists is never denied");
await part("earlier charge", async () => {
  const lost = async (o) => { const w = world(o); let n = 0; w.hooks.capture = (a) => { if (++n <= 2) { w.ledgers.get("org_a").capture(a); down(); } }; const r = await w.ask(block, once("k")); eq("…the charge is booked and its reply lost", [code(r), r.body.usage, w.spent().used], ["charge_unconfirmed", null, 1]); return w; };
  const PAID = { charged: true, units: "1" };
  for (const [name, change, want] of [["the right has ended", (w) => { for (const g of w.state.policy.grants) g.state = "withdrawn"; }, "rights_denied"], ["the source is down", (w) => { w.hooks["source:live"] = down; }, "source_unavailable"], ["the plan lost the method", (w) => w.edit("a", (r) => { r.grant.methods = ["eth_getLogs"]; }), "access_denied"],
    ["the checkpoint is not readable", (w) => { w.hooks.head = down; }, "source_unavailable"], ["the answer is another one", (w) => { w.hooks["source:live"] = async (op, c) => { const v = JSON.parse(JSON.stringify((await world().ask(block)).body.data)); v.gas_used = "1"; return { generation: "gen_1", checkpoint: c.pin.checkpoint, value: { data: { block: v } } }; }; }, "answer_changed"], ["no place is free", (w) => { w.state.pools.user_reads = 0; }, "at_capacity"]]) {
    const w = await lost(); change(w); const r = await w.ask(block, once("k")); eq(`repeated while ${name}: the refusal names the earlier charge`, [code(r), r.body.usage, w.spent().used, validate("ErrorAnswer", r.body)], [want, PAID, 1, []]);
  }
  const q = await lost(); q.hooks["source:live"] = down; q.hooks.status = down; eq("if the ledger cannot say, the usage is unknown", (await q.ask(block, once("k"))).body.usage, null);
  q.hooks.status = () => ({ ok: false, code: "no_account" }); eq("also when it answers with a problem of its own", (await q.ask(block, once("k"))).body.usage, null);
  const l = await lost({ limits: { project_per_minute: 1 } }), r = await l.ask(block, once("k")); eq("a request that is over its limit does not cost a question to the ledger, and is unknown too", [code(r), r.body.usage, l.steps.includes("status")], ["rate_limited", null, false]);
  eq("the same without a key of its own is free", (await l.ask(block)).body.usage, { charged: false, units: "0" });
  const b = world(), m = [call(1, "eth_getBlockByNumber", "0x1", false)]; await batch(b, m, once("b")); b.hooks["source:live"] = down; const t = await batch(b, m, once("b")); eq("in a batch the header says it", [t.body[0].error?.data.code, t.headers["x-history-units"]], ["source_unavailable", "1"]);
  const e = world(); await e.ask(block, once("k")); let n = 0; e.hooks.authority = () => { if (++n === 3) e.edit("a", (x) => { x.grant.paid = false; }); };
  const z = await e.ask(block, once("k")); eq("a permission that ends during a free repeat does not give back what was delivered before", [code(z), z.body.usage, e.spent().used], ["access_denied", PAID, 1]);
  const y = world(); await y.ask(block, once("k")); n = 0; y.hooks["source:live"] = () => { for (const g of y.state.policy.grants) g.state = "withdrawn"; };
  const held = [];
  for (let at = 0; at < 14; at++) {
    const v = world(); await v.ask(block, once("k")); const good = v.state.policy, bad = structuredClone(good); for (const g of bad.grants) g.state = "withdrawn";
    let asked = 0; Object.defineProperty(v.state, "policy", { get: () => (asked++ < at ? good : bad) }); const r = await v.ask(block, once("k")); held.push([r.status === 200 || JSON.stringify(r.body.usage) === JSON.stringify(PAID), v.spent().used]);
  }
  check("at whatever step the right ends during a free repeat, the earlier charge stays and is named", held.every(([ok, used]) => ok && used === 1), held);
  const x = await y.ask(block, once("k")); eq("nor does a right that ends then", [code(x), x.body.usage, y.spent().used], ["rights_denied", PAID, 1]);
});
await part("shapes", async () => {
  const w = world(), a = await w.rpc("eth_getBlockByNumber", ["0x1", false], once("k")), b = await batch(w, [call(1, "eth_getBlockByNumber", "0x1", false)], once("k"));
  eq("one key for a call and for a batch of one is a conflict, not a second charge", [a.body.result?.number, b.body[0].error?.data.code, w.spent().used], ["0x1", "idempotency_conflict", 1]);
  const c = world(), m = [call(1, "eth_sendRawTransaction", "0x"), call(2, "eth_getBlockByNumber", "0x1", false)]; await batch(c, m, once("k")); eq("also when another member stands before it", [code(await c.rpc("eth_getBlockByNumber", ["0x1", false], once("k"))), c.spent().used], ["idempotency_conflict", 1]);
  const h = world({ limits: { deadline_ms: 60, settle_ms: 30 } }); h.hooks.reserve = () => new Promise((ok) => setTimeout(ok, 90)); const r = await h.ask(block); await new Promise((ok) => setTimeout(ok, 80)); eq("a hold whose reply came too late is given back", [code(r), h.spent(), clean(h)], ["billing_unavailable", { used: 0, held: 0 }, true]);
  const l = world(); l.hooks.reserve = () => ({ ok: false, code: "wrong_mode" }); eq("test credits for production data: no access", code(await l.ask(block)), "access_denied");
});

console.log("Limits that could be passed");
await part("limits", async () => {
  const none = world({ limits: { organization_open: 2, peer_refused_per_minute: 2, project_per_minute: 3 } }); none.edit("a", (r) => { r.grant = null; }); const s = []; for (let i = 0; i < 6; i++) s.push((await none.ask(block)).status);
  eq("a valid key without a plan is counted like a wrong one", [s, none.steps.length], [[403, 403, 429, 429, 429, 429], 2]);
  const many = world({ limits: { organization_open: 2, peer_refused_per_minute: 2 } }); many.hooks.authority = () => new Promise((ok) => setTimeout(ok, 15)); const r = await Promise.all(Array.from({ length: 50 }, () => many.ask(block, { key: KEYS.nobody })));
  eq("50 wrong keys at the same moment are two lookups", [many.steps.length, r.filter((x) => x.status === 429).length], [2, 48]);
  const good = world({ limits: { organization_open: 2, peer_refused_per_minute: 2 } }), g = []; for (let i = 0; i < 5; i++) g.push((await good.ask(block)).status); eq("a key that works uses nothing of that limit", g, Array(5).fill(200));
  const out = world({ limits: { organization_open: 2, peer_refused_per_minute: 2 } }); out.hooks.authority = down; for (let i = 0; i < 3; i++) await out.ask(block); out.hooks.authority = null; eq("nor does a key check that is down", (await out.ask(block)).status, 200);
  const b = world({ limits: { organization_open: 2, organization_failed_per_minute: 2 } }); b.hooks["source:live"] = down; const t = await batch(b, Array.from({ length: 20 }, (_, i) => call(i, "eth_getBlockByNumber", "0x1", false)));
  eq("one batch cannot pass the limit of free failures", [b.sources(), t.body.map((x) => x.error?.data.code).slice(0, 4), t.body[3].error?.data.retry_after_s, b.spent()], [2, ["source_unavailable", "source_unavailable", "rate_limited", "rate_limited"], "60", { used: 0, held: 0 }]);
  const ok = world({ limits: { organization_open: 2, organization_failed_per_minute: 2 } }); eq("answers use nothing of it", (await batch(ok, Array.from({ length: 5 }, (_, i) => call(i, "eth_getBlockByNumber", "0x1", false)))).body.filter((x) => x.result).length, 5);
});
await part("parts that wait", async () => {
  const quick = { deadline_ms: 60, settle_ms: 30 }, L = createLimiter({ limits: { ...LIMITS, ...quick }, now: () => 0 });
  for (const name of Object.keys(L)) { const w = world({ limits: quick, parts: { limiter: { ...L, [name]: never } } }); const t = Date.now(), r = await Promise.race([w.ask(block), new Promise((ok) => setTimeout(ok, 900, { status: "hangs" }))]); check(`a limiter whose "${name}" never answers ends the request in time, free`, r.status === 503 && code(r) === "at_capacity" && Date.now() - t < 800 && w.spent().used === 0, [r.status, code(r), w.spent()]); }
  for (const [name, take, want] of [["a promise of a place", async () => () => {}, 200], ["a promise of null", async () => null, 503], ["something else", () => true, 503], ["nothing, ever", never, 503]]) { const w = world({ limits: quick, parts: { pools: { take } } }); const r = await Promise.race([w.ask(block), new Promise((ok) => setTimeout(ok, 900, { status: "hangs" }))]); eq(`a pool that gives ${name}`, [r.status, want === 200 ? null : code(r), w.sources()], [want, want === 200 ? null : "at_capacity", want === 200 ? 1 : 0]); }
  let back = 0; const w = world({ limits: quick, parts: { pools: { take: () => new Promise((ok) => setTimeout(ok, 90, () => { back++; })) } } }); await w.ask(block); await new Promise((ok) => setTimeout(ok, 60)); eq("a place that comes too late is given back", back, 1);
  const slow = world({ limits: quick, parts: { pools: { take: () => never } } }); eq("a pool that never takes its place back does not hold the answer", (await Promise.race([slow.ask(block), new Promise((ok) => setTimeout(ok, 900, { status: "hangs" }))])).status, 200);
});

console.log("Faults that no test had noticed");
await part("unnoticed", async () => {
  const w = world({ cached: true }), x = await w.ask(block), y = await w.ask("/v1/chains/10/blocks/250"); await w.ask(block); eq("the cache keeps two chains apart, and neither replaces the other", [x.body.data.hash === w.service.world.get("1").bh(250), y.body.data?.hash === w.service.world.get("10").bh(250), w.sources()], [true, true, 2]);
  const p = world({ cached: true }), base = `${one}/addresses/${ALICE}/transfers?limit=2`, a = await p.ask(base), b = await p.ask(`${base}&cursor=${a.body.page.next_cursor}`); eq("and two pages of one query", [a.body.data[0].id === b.body.data?.[0].id, p.sources()], [false, 2]);
  for (const path of [coverage, "/v1/chains"]) { const v = world(); let n = 0; v.hooks.authority = () => { if (++n === 2) v.edit("a", (r) => { r.key.state = "revoked"; }); }; const r = await v.ask(path); eq(`${path}: a key that ends during the request gets nothing`, [r.status, "data" in r.body], [401, false]); }
  const q = world(), two = record("a", { project: { id: "prj_2", state: "active" } }); q.put("a_old", two); q.ledgers.get("org_a").setCap({ project: "prj_2", credits: 100 });
  const c = (await q.ask(base, once("k"))).body.page.next_cursor, r = await q.ask(`${base}&cursor=${c}`, { key: KEYS.a_old }); eq("a cursor of another project in the same organization is refused", [r.status, code(r)], [422, "cursor_invalid"]);
  const s = await q.ask(base, { key: KEYS.a_old, ...once("k") }); eq("the same key of two projects is two requests", [s.status, q.spent().used], [200, 2]);
  const m = world(); m.hooks.head = () => m.edit("a", (z) => { z.grant.methods = ["eth_getLogs"]; }); eq("a method taken away before the source is read", [code(await m.ask(block)), m.sources(), m.steps.includes("reserve")], ["access_denied", 0, false]);
  const f = world(), full = { block: (await f.ask(one + "/blocks/101")).body.data }; const t = f.service.handle({ path: `${one}/transactions/${tx(f)}` }).body.data, bad = (v) => { f.hooks["source:live"] = (op, ctx) => ({ generation: "gen_1", checkpoint: ctx.pin.checkpoint, value: { data: v } }); };
  bad({ ...full, transactions: full.block.transactions.map((h) => ({ ...t, hash: h, block_hash: "0x" + "9".repeat(64) })) }); eq("a full block with transactions of another block", code(await f.rpc("eth_getBlockByNumber", ["0x65", true])), "inconsistent_source");
  const rec = f.service.handle({ path: `${one}/receipts/${tx(f)}` }).body.data; for (const k of ["transaction_hash", "block_hash"]) { bad({ ...rec, logs: [{ ...rec.logs[0], [k]: "0x" + "9".repeat(64) }] }); eq(`a receipt with a log of another ${k}`, code(await f.ask(`${one}/receipts/${tx(f)}`)), "inconsistent_source"); }
  const d = world(); eq("a parameter given twice is refused", [code(await d.ask(`${base}&limit=3`)), d.sources()], ["invalid_request", 0]);
  const i = storeSource({ id: "s", source: "s", live: true, reader: {} }); eq("without an index, lists are not switched on, and never empty", await Promise.all(["logs", "transfers"].map((kind) => i.read({ kind, topics: [] }, { pin: {}, after: null }).then(() => "answered", (e) => e.code))), ["not_enabled", "not_enabled"]);
});

console.log("What is written down");
{
  const w = world(); await w.ask(`${one}/addresses/${ALICE}/transfers?kind=erc20`, once("mine")); await w.ask(block, { key: KEYS.nobody });
  eq("a log line has codes and times only", w.state.seen.map((e) => Object.keys(e).join()), Array(2).fill("request_id,transport,status,code,ms"));
  const s = JSON.stringify(w.state.seen); check("no key, address, organization or own key in it", !new RegExp([ALICE, "dfs_hst", "org_", "mine"].join("|")).test(s), s);
  const r = await w.ask(block); eq("answers are never kept by others", [r.headers["cache-control"], r.headers["x-content-type-options"]], ["no-store", "nosniff"]);
  eq("grants, prices and switches use the same names for methods", METHODS.length, 10);
}

console.log("History that no second source has checked");
{
  // The source has everything and would serve it. Only the coverage says what was checked.
  const only = (x, change) => { const real = x.parts.chains[1].coverage; x.parts.chains[1].coverage = async () => { const c = structuredClone(await real()); change(c.methods, c); return c; }; return x; };
  const unchecked = (...names) => (ms) => { for (const k of names.length ? names : C.COVERAGE_METHODS) ms[k].measured = null; };
  const reason = (r) => [code(r), (r.body.error?.data ?? r.body.error)?.missing?.[0]?.reason ?? null];
  const free = { used: 0, held: 0 }, gap = ["history_unavailable", "not_checked"];
  const reads = { "a block by height": [(w) => w.ask(block), 0], "a block by hash": [(w) => w.rpc("eth_getBlockByHash", [w.service.world.get("1").bh(250), false]), 1], "a block hash nobody knows": [(w) => w.rpc("eth_getBlockByHash", ["0x" + "9".repeat(64), false]), 1],
    "a transaction": [(w) => w.ask(`${one}/transactions/${w.service.tx("1", 101)}`), 1], "a receipt nobody knows": [(w) => w.ask(`${one}/receipts/${w.service.unknown}`), 1], "an empty log range": [(w) => w.ask(`${one}/logs?from_block=1&to_block=2&address=${TOKEN}`), 0],
    "the logs of a block by hash": [(w) => w.rpc("eth_getLogs", [{ blockHash: w.service.world.get("1").bh(250), address: TOKEN }]), 1], "transfers": [(w) => w.ask(`${one}/addresses/${ALICE}/transfers`), 0], "a balance": [(w) => w.rpc("eth_getBalance", [ALICE, "0x3e8"]), 0] };
  for (const [name, [read, sources]] of Object.entries(reads)) {
    const open = world(), good = await read(open), w = only(world(), unchecked()), r = await read(w);
    eq(`${name}: answered when checked, otherwise a named gap, free`, [good.status, "error" in good.body, reason(r), "result" in r.body || "data" in r.body, w.sources(), w.spent()], [200, false, gap, false, sources, free]);
  }
  const s = only(world(), (ms) => { ms.bodies.ranges = [{ from: "0", to: "249" }, { from: "251", to: "1000" }]; ms.bodies.gaps = [{ from: "250", to: "250", reason: "not_checked" }]; }), at = async (n) => (await s.ask(`${one}/blocks/${n}`)).status;
  eq("one unchecked block: its neighbours are served, it is not", [await at(249), await at(250), await at(251)], [200, 422, 200]);
  eq("and an unknown hash is not called absent while it is there", reason(await s.rpc("eth_getBlockByHash", ["0x" + "9".repeat(64), false])), gap);
  const m = only(world(), unchecked("receipts")); eq("one method does not vouch for another", [(await m.ask(`${one}/transactions/${m.service.tx("1", 101)}`)).status, ...reason(await m.ask(`${one}/receipts/${m.service.tx("1", 101)}`))], [200, ...gap]);
  // Each method an answer carries, one at a time.
  const hashOf = (w) => w.service.tx("1", 101), carried = { "a block": [(w) => w.ask(`${one}/blocks/101`), "headers,bodies"], "a block with its transactions": [(w) => w.rpc("eth_getBlockByNumber", ["0x65", true]), "headers,bodies,transactions"],
    "the same by hash": [(w) => w.rpc("eth_getBlockByHash", [w.service.world.get("1").bh(101), true]), "headers,bodies,transactions"], "a transaction": [(w) => w.ask(`${one}/transactions/${hashOf(w)}`), "transactions"], "a receipt": [(w) => w.ask(`${one}/receipts/${hashOf(w)}`), "receipts,logs"],
    "logs": [(w) => w.ask(`${one}/logs?from_block=101&to_block=101&address=${TOKEN}`), "logs"], "an unknown receipt": [(w) => w.ask(`${one}/receipts/${w.service.unknown}`), "receipts"], "an unknown block with transactions": [(w) => w.rpc("eth_getBlockByHash", ["0x" + "9".repeat(64), true]), "headers,bodies"],
    "transfers of two kinds": [(w) => w.ask(`${one}/addresses/${ALICE}/transfers?kind=erc20,erc721`), "transfers.erc20,transfers.erc721"] };
  for (const [name, [read, want]] of Object.entries(carried)) { const need = []; for (const k of C.COVERAGE_METHODS) { const r = await read(only(world(), unchecked(k))); if (reason(r).join() === gap.join()) need.push(k); else if (code(r)) need.push(`${k}:${code(r)}`); } eq(`${name} needs ${want}, and nothing else`, need.join(), want); }
  const b = world(), three = [1, 2, 3].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)); await batch(b, three); eq("a batch asks for the coverage once", b.steps.filter((x) => x === "coverage").length, 1);
  const mv = world(); let heads = 0; mv.hooks.head = () => { if (++heads === 2) mv.service.advance(); }; const rm = await batch(mv, three); eq("and again only when the chain has moved between two members", [rm.body.map((x) => x.error?.data.code ?? "ok"), mv.steps.filter((x) => x === "coverage").length], [["ok", "ok", "ok"], 2]);
  let gone = false; const c = only(world({ cached: true }), (ms) => { if (gone) unchecked()(ms); }), hash = ["eth_getTransactionByHash", [c.service.tx("1", 101)]]; await c.rpc(...hash); gone = true; const before = c.spent().used, rc = await c.rpc(...hash);
  eq("when the evidence ends, a cached copy is not served either", [reason(rc), c.spent().used - before], [gap, 0]);
  const k = only(world(), (ms) => { if (gone) unchecked()(ms); }); gone = false; await k.ask(block, once("p")); gone = true; const rk = await k.ask(block, once("p")); eq("a repeat after that is refused, and names what was paid before", [reason(rk), rk.body.usage], [gap, { charged: true, units: "1" }]);
  for (const [name, change, want] of [["of another generation", (_, x) => { x.generation = "gen_2"; }, "source_unavailable"], ["that ends below the checkpoint", (_, x) => { x.checkpoint.number = "999"; }, "source_unavailable"], ["without a row for the method", (ms) => { delete ms.bodies; }, "inconsistent_source"], ["with a hole", (ms) => { ms.bodies.ranges = [{ from: "0", to: "9" }]; }, "inconsistent_source"]]) {
    const x = only(world(), change), r = await x.ask(block); eq(`coverage ${name}: nothing is served`, [code(r), x.sources(), x.spent()], [want, 0, free]);
  }
  const d = world(); d.hooks.coverage = down; eq("coverage that is down: nothing is served", [code(await d.ask(block)), d.sources()], ["source_unavailable", 0]);
  const q = world(), src = q.parts.chains[1].sources[0], old = src.read; src.read = async (...a) => { const r = await old(...a); delete r.value.height; return r; };
  eq("logs of a block by hash from a source that does not say its height", [code(await q.rpc("eth_getLogs", [{ blockHash: q.service.world.get("1").bh(250), address: TOKEN }])), q.spent()], ["inconsistent_source", free]);
}

console.log("One fault of the ledger or of a source, in a batch (second review)");
{
  const quick = { deadline_ms: 200, settle_ms: 100 }, twenty = Array.from({ length: 20 }, (_, i) => call(i, "eth_getBlockByNumber", "0x1", false));
  const w = world({ limits: quick }); let asked = 0, most = 0; w.hooks["source:live"] = never; w.hooks.status = () => { most = Math.max(most, ++asked); return never().finally(() => asked--); };
  const t = Date.now(), r = await batch(w, twenty, once("b")), ms = Date.now() - t;
  check("20 members and a ledger that hangs: all charges are asked for at once, and the pool place is free in time", ms < 1200 && most === 20 && r.body.length === 20 && r.body.every((x) => x.error?.data.code === "timeout") && r.headers["x-history-units"] === Array(20).fill("unknown").join() && w.state.pools.user_reads === 3, [ms, most, r.headers["x-history-units"], w.state.pools]);

  const four = [1, 2, 3, 4].map((i) => call(i, "eth_getBlockByNumber", "0x" + i, false)), said = (x) => x.body.map?.((m) => m.error?.data.code ?? "ok") ?? [code(x)];
  const broken = (bad) => { let real, n = 0; const x = world({ parts: { ledgerFor: (org) => { if (bad(++n)) throw new Error("https://ledger.example/secret"); return real(org); } } }); const ok = (org) => Object.fromEntries(["reserve", "capture", "release", "reverse", "status"].map((op) => [op, async (a) => x.ledgers.get(org)[op](op === "status" ? a.key : a)])); real = ok; return x; };
  const a = broken((n) => n === 3), ra = await batch(a, four, once("b"));
  eq("no ledger for one member: only that one is refused, and the others are answered and charged", [ra.status, said(ra), ra.headers["x-history-units"], a.spent(), /secret/.test(ra.text)], [200, ["ok", "ok", "billing_unavailable", "ok"], "1,1,0,1", { used: 3, held: 0 }, false]);
  const b = broken((n) => n >= 3), rb = await batch(b, four, once("b"));
  eq("and where the ledger cannot be asked about the charge either, it is unknown", [said(rb), rb.headers["x-history-units"], b.spent()], [["ok", "ok", "billing_unavailable", "billing_unavailable"], "1,1,unknown,unknown", { used: 2, held: 0 }]);

  const c = world({ second: true, credits: 100 });
  const s = world({ stored: true }); const src = s.parts.chains[1].sources[0], made = src.artifact; src.artifact = (op) => { if (op.height === 2) throw new Error("https://origin.example/secret"); return made(op); };
  const rs = await batch(s, four); eq("a source that fails to say what it is: that member is refused, free, and can be asked again", [said(rs), rs.headers["x-history-units"], s.spent(), /secret/.test(rs.text)], [["ok", "source_unavailable", "ok", "ok"], "1,0,1,1", { used: 3, held: 0 }, false]);
  c.parts.chains[1].sources[0].artifact = down; const rc = await c.ask(block); eq("the next source still answers then", [rc.status, c.steps.filter((x) => x.startsWith("source:")), c.spent().used], [200, ["source:second"], 1]);
  let once2 = 0; const late = world({ stored: true }), lsrc = late.parts.chains[1].sources[0], lmade = lsrc.artifact; lsrc.artifact = (op) => { if (++once2 === 2) down(); return lmade(op); };
  eq("also when it fails at the second look, before the hold", [code(await late.ask(block)), late.sources(), late.spent()], ["source_unavailable", 0, { used: 0, held: 0 }]);
  const odd = world(); let n = 0; odd.parts.chains[1].head = async () => { if (++n === 2) return { checkpoint: { get number() { throw new Error("https://origin.example/secret"); } } }; return { generation: "gen_1", checkpoint: { number: "1000", hash: "0x" + "1".repeat(64) } }; };
  const ro = await batch(odd, four); check("an error nobody expected stays with its member, without its text, and never as 'not charged'", said(ro).join() === "ok,source_unavailable,ok,ok" && ro.headers["x-history-units"] === "1,unknown,1,1" && !/secret/.test(ro.text), [said(ro), ro.headers["x-history-units"]]);
}
{
  let at = 0; const L = createLimiter({ limits: { ...LIMITS, organization_failed_per_minute: 2, organization_open: 2 }, now: () => at });
  const old = await L.reading({ organization: "o" }); at = 60_000; await L.reading({ organization: "o" }); await L.reading({ organization: "o" }); old.back();
  eq("a place given back in the next minute does not lower the count of that minute", (await L.reading({ organization: "o" })).ok, false);
  const w = world(); let n = 0; w.hooks.authority = () => { if (++n === 2) w.edit("a", (r) => { r.grant.territory = "US"; }); };
  const r = await w.ask(coverage); eq("coverage goes by the grant as it is at the end", [r.status, code(r)], [403, "rights_denied"]);
  const y = world(); let k = 0; y.hooks.authority = () => { if (++k === 2) y.edit("a", (r) => { r.grant.methods = r.grant.methods.filter((m) => m !== "eth_getLogs"); }); };
  const ry = await y.ask(coverage); eq("and a method that left the grant meanwhile is shown as a gap", ry.body.data?.methods.filter((m) => m.gaps[0]?.reason === "no_right").map((m) => m.method), ["logs"]);
  const x = world(); x.parts.chains[1].sources[0].live = undefined; eq("a source that does not say what it is has no coverage to show", [code(await x.ask(coverage)), x.steps.includes("coverage")], ["rights_denied", false]);
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
