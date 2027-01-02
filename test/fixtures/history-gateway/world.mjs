// A whole offline gateway for test/history-gateway.mjs (#1881).
import { CHAINS } from "../../../scripts/chain-history-spec.mjs";
import { createGateway } from "../../../tools/history/gateway/gateway.js";
import { createLimiter } from "../../../tools/history/gateway/limits.js";
import { METHODS } from "../../../tools/history/gateway/request.js";
import { storeChain, storeSource } from "../../../tools/history/gateway/store-source.js";
import { newLedger, tariff } from "../history-ledger/support.mjs";
import { T0, createService } from "../chain-history/service.mjs";
import { DAY, IDS, KEYS, LIMITS, NAMES, all, record, rights, sha, storeParts } from "./parts.mjs";

/** A whole gateway. `on(name, fn)` runs before a step: authority, head, source:<id>, reserve, capture, release, reverse, cache. */
export function world({ limits = {}, switches = {}, environment = "sandbox", credits = 1000, caps, doc, cached = false, stored = false, second = false, parts = {} } = {}) {
  const service = createService(), clock = { at: T0 }, steps = [], hooks = {}, secret = new Uint8Array(32).fill(7);
  const state = { policy: rights(), records: new Map([[sha(KEYS.a), record("a")], [sha(KEYS.b), record("b")]]), cache: new Map(), seen: [], pools: { user_reads: 3, scoring: 4 } };
  const step = async (name, ...a) => { steps.push(name); return hooks[name]?.(...a); };
  const methods = Object.fromEntries(METHODS.map((m) => [m, { units: 1, credits_per_unit: 1 }]));
  const ledgers = new Map(["a", "b"].map((o) => { const t = newLedger({ credits, caps: caps ?? { org: 1e6, [`prj_${o}`]: 1e6 }, doc: doc ?? tariff({ methods }) }); t.L.now = () => clock.at; return [`org_${o}`, t.L]; }));
  const config = { environment, switches: { on: true, paid: true, chains: all(IDS), methods: all(METHODS), ...switches }, limits: { ...LIMITS, ...limits } };
  const chains = Object.fromEntries(CHAINS.map((c) => {
    const s = storeParts(service, c.id), chain = storeChain(s), source = (id, name, artifact) => { const x = storeSource({ id, source: name, live: artifact ? undefined : true, artifact, ...s }); return { ...x, read: async (...a) => { const early = await step("source:" + id, ...a); return early === undefined ? x.read(...a) : early; } }; };
    const TYPES = { block: ["block"], transaction: ["transaction"], receipt: ["receipt", "log"], logs: ["log"], transfers: ["transfer"], state: ["state"] };
    const made = (op) => ({ parts: [...TYPES[op.kind], ...(op.full ? ["transaction"] : [])].map((data_type) => ({ source: "store", method: op.method, data_type })), store: "raw_history", environment, chain: NAMES[c.id], stored_at: T0 - DAY, grants: ["client", "snapshot"].map((k) => ({ grant_id: `store.${NAMES[c.id]}.${k}`, version: 1 })) });
    return [c.id, { finality: { method: "finalized_tag", rollup_notion: c.rollup, policy_version: "1" }, head: async () => { const early = await step("head"); return early ?? chain.head(); }, coverage: async () => (await step("coverage")) ?? chain.coverage(),
      sources: [stored ? source("store", "store", made) : source("live", "live", null), ...(second ? [source("second", "second", null)] : [])] }];
  }));
  const take = (name) => { state.pools.asked = [...(state.pools.asked ?? []), name]; if (!(state.pools[name] > 0)) return null; state.pools[name]--; return () => { state.pools[name]++; }; };
  let n = 0;
  const fetch = createGateway({ config, now: () => clock.at, randomId: () => (++n).toString(16).padStart(8, "0"), cursorSecret: secret, policy: () => state.policy, chains, pools: { take },
    authority: { resolve: async (d) => { const early = await step("authority", d); return early === undefined ? structuredClone(state.records.get(d) ?? null) : early; /* as over a binding: each answer is its own copy */ } },
    ledgerFor: (org) => Object.fromEntries(["reserve", "capture", "release", "reverse", "status"].map((op) => [op, async (a) => { const early = await step(op, a); return early === undefined ? ledgers.get(org)[op](op === "status" ? a.key : a) : early; }])),
    limiter: createLimiter({ limits: config.limits, now: () => clock.at }), cache: cached ? { get: async (k) => { await step("cache"); return structuredClone(state.cache.get(k)) ?? null; }, put: async (k, v) => { state.cache.set(k, structuredClone(v)); } } : null,
    observe: (e) => state.seen.push(e), ...parts });
  const ask = async (path, { key = KEYS.a, body, method, headers = {} } = {}) => {
    const r = await fetch(new Request("https://history.invalid" + path, { method: method ?? (body === undefined ? "GET" : "POST"), body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...headers } }));
    const text = await r.text();
    return { status: r.status, headers: Object.fromEntries(r.headers), text, body: text ? JSON.parse(text) : null };
  };
  const spent = (o = "a") => { const a = ledgers.get(`org_${o}`).account(); return { used: a.captured, held: a.held }; };
  return { service, clock, steps, parts: { chains }, hooks, state, ledgers, ask, spent, fetch, edit: (key, change) => change(state.records.get(sha(KEYS[key]))), put: (key, r) => state.records.set(sha(KEYS[key]), r),
    rpc: (method, params, o) => ask("/rpc/v1/1", { body: { jsonrpc: "2.0", id: 1, method, params }, ...o }), sources: () => steps.filter((s) => s.startsWith("source:")).length };
}
