// The request limits of an endpoint at run time (#212, scope 5), through the real reader, router, egress and
// adapters. The registry has no field for a daily ceiling yet: the fixture database adds it. Synthetic only.
//   node --no-warnings test/chain-request-limits.mjs
import { seedRegistry, addManaged, approvedRecord, bindingOf, NOW } from "./lib/chain-reader-registry.mjs";
import { createChain, createClock } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";
import { chainReader } from "../worker/lib/chain/reader.js";
import { createLimits, limitsOf } from "../worker/lib/chain/request-limits.js";
import { createManagedAdapter } from "../worker/lib/chain/adapters/managed.js";
import { createHttpsRpcAdapter, egressTransport } from "../worker/lib/chain/adapters/https-rpc.js";
import { endpointSummary } from "../worker/lib/chain/enrollment.js";
import { classifyFailure } from "../worker/lib/chain/strict-gateway.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`); };
const A = "0x" + "aa".repeat(20), DAY = 86_400_000;
const chain = createChain({ profile: "evm", seed: "limits-212", networkId: "eip155:1", clock: createClock(1_790_000_000) });
chain.fund(A, 700n).advance(5); chain.finalize(3);
const chains = new Map([["ethereum", chain]]), KEYS = { ETHERSCAN_API_KEY: "synthetic-explorer-key", MORALIS_KEY: "synthetic-index-key" };
const db = await addManaged(await seedRegistry({ chains }), { chains, keys: KEYS, family: "lending" });
await db.prepare("ALTER TABLE provider_endpoints ADD COLUMN daily_request_ceiling INTEGER").run();
const set = (id, values) => db.prepare(`UPDATE provider_endpoints SET ${Object.keys(values).map((k) => k + " = ?").join(", ")} WHERE id = ?`).bind(...Object.values(values), id).run();
const FREE = { rate_requests: null, rate_interval_s: null, rate_burst: null, rate_concurrency: null, daily_request_ceiling: null };

/** One counter that every instance shares; `broken` changes how it answers. */
const counterOf = (broken = null) => { const days = new Map(); return { days, calls: 0, async add({ endpointId, day, n }) { this.calls++; if (broken) return broken(); const k = `${endpointId}|${day}`; days.set(k, (days.get(k) || 0) + n); return days.get(k); } }; };
let sent = [];
const host = (p) => `${p}.node.test.invalid`;
const nodes = Object.fromEntries(["fx-a", "fx-b"].map((p) => [host(p), createEndpoint(chain, { id: p })]));
const J = (v) => Response.json(v);
async function fetchStub(url, init) {
  const u = new URL(String(url)); sent.push(u.hostname);
  if (nodes[u.hostname]) return J(handleRpc(nodes[u.hostname], JSON.parse(init.body)));
  if (u.hostname.includes("moralis")) return J([{ token_address: "0x" + "70".repeat(20), balance: "5", decimals: 2, symbol: "SYN", name: "Synthetic" }]);
  const action = u.searchParams.get("action");
  if (action === "txlist") return J({ status: "1", message: "OK", result: [{ blockNumber: "2", timeStamp: String(chain.blockByNumber(2).timestamp) }] });
  return J(handleRpc(nodes[host("fx-a")], { id: 1, jsonrpc: "2.0", method: action, params: action === "eth_getBlockByNumber" ? [u.searchParams.get("tag"), false] : [] }));
}
const env = { ...KEYS, HEALTH_DB: db, ENVIRONMENT: "production", CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "lending", CHAIN_READER_CHAINS: "ethereum",
  ...Object.fromEntries(["fx-a", "fx-b"].map((p) => [bindingOf(`${p}:ethereum`), `https://${host(p)}/`])) };
let at = NOW;
const instance = () => createLimits({ clock: () => at, counterMs: 30 });
const reader = (opts) => chainReader(env, { family: "lending", record: approvedRecord({ uses: { external_rpc: "publish", managed_provider: "publish" } }), now: () => NOW, log: () => {}, fetch: fetchStub, ...opts });
const balance = (r) => r.read("ethereum", "getBalanceAt", { address: A, block: 3 });
const to = (p) => sent.filter((h) => h === host(p)).length;
/** One balance with fx-a limited as given. */
async function one(limits, opts) { await set("fx-a:ethereum", { ...FREE, ...limits }); sent = []; return balance(await reader({ requestLimits: instance(), ...opts })); }

/* ---------- not set ---------- */
{
  const counter = counterOf(), r = await one({}, { requestCounter: counter });
  check("no limit set: the first node serves, and the counter is not asked", r.ok && r.value === "700" && r.endpointId === "fx-a:ethereum" && to("fx-b") === 0 && counter.calls === 0, r);
  const row = await db.prepare("SELECT * FROM provider_endpoints WHERE id = 'fx-a:ethereum'").first();
  check("limitsOf names every limit that is not set, and gives no number", JSON.stringify(limitsOf(row)) === JSON.stringify({ rate: null, concurrency: null, batch: null, daily: null, unset: ["rate", "concurrency", "batch", "daily"] }), limitsOf(row));
  const half = limitsOf({ rate_requests: 5, rate_concurrency: 2 });
  check("a rate without its interval is not a rate", half.rate === null && half.concurrency === 2 && half.unset.join() === "rate,batch,daily", half);
  await set("fx-a:ethereum", { ...FREE, daily_request_ceiling: 9 });
  const s = await endpointSummary(db, "fx-a:ethereum");
  check("the endpoint's status names its limits and the ones not set", s.limits.daily === 9 && s.limits.unset.join() === "rate,concurrency,batch", s.limits);
}

/* ---------- a daily ceiling ---------- */
{
  const counter = counterOf(), lim = instance();
  const first = await one({ daily_request_ceiling: 100 }, { requestLimits: lim, requestCounter: counter }), cost = to("fx-a");
  check("under the ceiling the node serves, and every request is counted", first.ok && first.endpointId === "fx-a:ethereum" && [...counter.days.values()].join() === String(cost) && cost > 2, { first, cost, days: [...counter.days] });

  const exact = counterOf(), e = await one({ daily_request_ceiling: cost }, { requestCounter: exact });
  check("the last request the ceiling allows is still sent", e.ok && e.endpointId === "fx-a:ethereum", e);
  const mid = counterOf(), m = await one({ daily_request_ceiling: cost - 1 }, { requestCounter: mid });
  check("spent in the middle of a read: the next node serves, and the first got no more than its ceiling", m.ok && m.value === "700" && m.endpointId === "fx-b:ethereum" && to("fx-a") === cost - 1, { m, a: to("fx-a") });

  // Two Worker instances and many readers share one ceiling.
  const shared = counterOf(), two = [instance(), instance()];
  await set("fx-a:ethereum", { ...FREE, daily_request_ceiling: 7 }); sent = [];
  const all = [];
  for (let i = 0; i < 6; i++) all.push(await balance(await reader({ requestLimits: two[i % 2], requestCounter: shared })));
  check("six readers in two instances never pass one ceiling, and every read has an answer", to("fx-a") <= 7 && to("fx-a") > 0 && all.every((r) => r.ok && r.value === "700"), { a: to("fx-a"), all: all.map((r) => r.endpointId) });
  const asked = shared.calls;
  await balance(await reader({ requestLimits: two[0], requestCounter: shared })); await balance(await reader({ requestLimits: two[1], requestCounter: shared }));
  check("an instance that knows the day is spent does not ask the counter again", shared.calls === asked, [asked, shared.calls]);
  sent = []; at = NOW + DAY;
  const next = await balance(await reader({ requestLimits: two[0], requestCounter: shared }));
  check("the next day the node serves again", next.ok && next.endpointId === "fx-a:ethereum", next);
  at = NOW;
  await set("fx-a:ethereum", { daily_request_ceiling: 1000 }); sent = [];
  const raised = await balance(await reader({ requestLimits: two[0], requestCounter: shared }));
  check("a raised ceiling holds at once", raised.ok && raised.endpointId === "fx-a:ethereum", raised);

  // At once: no lost count, no extra request.
  const par = counterOf(), pl = instance();
  await set("fx-a:ethereum", { daily_request_ceiling: 5 }); sent = [];
  const many = await Promise.all(Array.from({ length: 8 }, async () => balance(await reader({ requestLimits: pl, requestCounter: par }))));
  check("eight readers at once: the ceiling holds and all get an answer", to("fx-a") <= 5 && many.every((r) => r.ok), { a: to("fx-a"), many: many.map((r) => r.endpointId ?? r.reason) });
}

/* ---------- a counter that cannot be read ---------- */
{
  const cases = { "no counter": null, "an error": counterOf(() => { throw new Error("synthetic"); }), "no number": counterOf(() => undefined), zero: counterOf(() => 0), "a text": counterOf(() => "3"), "a fraction": counterOf(() => 1.5), "no answer in time": counterOf(() => new Promise(() => {})) };
  for (const [name, requestCounter] of Object.entries(cases)) {
    const r = await one({ daily_request_ceiling: 1000 }, { requestCounter });
    check(`${name}: counts as spent, nothing is sent to the node, and the next one serves`, r.ok && r.endpointId === "fx-b:ethereum" && to("fx-a") === 0, { r, sent });
  }
  for (const bad of [0, -1, 1.5]) { const c = counterOf(), r = await one({ daily_request_ceiling: bad }, { requestCounter: c }); check(`a ceiling of ${bad} is no ceiling that can be kept: nothing is sent to that node`, r.ok && r.endpointId === "fx-b:ethereum" && to("fx-a") === 0 && c.calls === 0, r); }
  await set("fx-b:ethereum", { daily_request_ceiling: 10 });
  const none = await one({ daily_request_ceiling: 10 }, { requestCounter: null });
  check("both spent: the read fails as rate_limited, with no value", !none.ok && none.error.code === "rate_limited" && none.error.detail === "daily_ceiling" && !("value" in none) && sent.length === 0, none);
  check("the strict reader calls that an exhausted budget and does not try again", classifyFailure(none.error) === "budget_exhausted");
  await set("fx-b:ethereum", FREE);
}

/* ---------- rate and concurrency ---------- */
{
  const r = await one({ rate_concurrency: 1 });
  check("a node limited to one request at a time can be identified and read", r.ok && r.endpointId === "fx-a:ethereum", r);
  const order = [], slow = egressTransport(async (_e, q) => { order.push("+" + q.method); await new Promise((d) => setTimeout(d, 5)); order.push("-" + q.method); return { result: null }; }, {}, "e");
  await slow.send([{ id: 1, method: "a" }, { id: 2, method: "b" }]);
  check("the egress transport sends a batch one after the other", order.join() === "+a,-a,+b,-b", order);
  const limited = await one({ rate_requests: 3, rate_interval_s: 3600 });
  check("a spent rate: the next node serves", limited.ok && limited.endpointId === "fx-b:ethereum" && to("fx-a") === 3, { limited, a: to("fx-a") });
  const lim = instance(), ep = { id: "x", rate_concurrency: 1, daily_request_ceiling: 5 };
  for (let i = 0; i < 3; i++) await lim.acquire(ep).catch(() => {});
  check("a refused request gives its slot back", lim.inflight("x") === 0);
}

/* ---------- managed providers ---------- */
{
  await set("fx-a:ethereum", FREE);
  const index = async (id, op, limits, opts = {}) => { await set(id, { ...FREE, ...limits }); sent = []; const r = await (await reader({ requestLimits: instance(), ...opts })).read("ethereum", op, { address: A }); await set(id, FREE); return { r, n: sent.filter((h) => !h.endsWith(".invalid")).length }; };
  for (const [id, op] of [["etherscan:ethereum", "indexFirstTransaction"], ["moralis:ethereum", "indexTokenHoldings"]]) {
    const free = await index(id, op, {}), counter = counterOf(), counted = await index(id, op, { daily_request_ceiling: 50 }, { requestCounter: counter });
    check(`${id}: served without a limit, and its requests are counted with one`, free.r.ok && counted.r.ok && counted.n >= 1 && [...counter.days.keys()].every((k) => k.startsWith(id)) && [...counter.days.values()][0] === counted.n, { free: free.r, counted: counted.r, days: [...counter.days], n: counted.n });
    const spent = await index(id, op, { daily_request_ceiling: 50 });
    check(`${id}: with a ceiling that cannot be counted, nothing is sent to it`, !spent.r.ok && spent.n === 0, spent);
  }
  const rate = await index("etherscan:ethereum", "indexFirstTransaction", { rate_requests: 1, rate_interval_s: 3600 });
  check("etherscan: a spent rate stops it too", !rate.r.ok && rate.n === 1, rate);
  let out = 0;
  const genesis = { id: "ethereum", expected_network_id: "eip155:1", expected_genesis_hash: chain.genesisHash };
  const ad = (acquire) => createManagedAdapter(env, { provider: "etherscan", chain: genesis, fetch: fetchStub, acquire, verified: new Map() });
  const ok = await ad(async () => { out++; return () => { out--; }; }).getHead({ tag: "latest" }), no = await ad(async () => { throw new Error("synthetic text"); }).getHead({ tag: "latest" });
  check("every slot is given back, and a limit that fails otherwise is rate_limited without its text", ok.ok && out === 0 && no.error.code === "rate_limited" && no.error.detail === "limit_unreadable", { ok, no, out });
}

/* ---------- the adapter keeps its own ceiling ---------- */
{
  const t = { async send(q) { return handleRpc(nodes[host("fx-a")], q); } };
  const { adapter } = createHttpsRpcAdapter({ endpointId: "own", expected: { networkId: "eip155:1", genesisHash: chain.genesisHash }, readClass: "interactive", transport: t, budget: { dailyCeiling: 1 } });
  const r = await adapter.getHead({ tag: "latest" });
  check("a ceiling given to the adapter itself still holds", !r.ok && r.error.detail === "daily_ceiling", r);
}
console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
