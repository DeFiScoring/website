// One visitor's sandbox (#1883): the real gateway (#1881), rights check (#1872),
// price code (#1882), key and account code (#1883) on invented chains, in this
// tab. Nothing is sent. Names, prices, limits, rights and amounts are samples.
import { CHAINS } from "../chain-history-spec.mjs";
import { ALICE, T0, createService } from "../../test/fixtures/chain-history/service.mjs";
import { DAY, IDS, LIMITS, all, rights, storeParts } from "../../test/fixtures/history-gateway/parts.mjs";
import { createAccount } from "../../tools/history/account/account.js";
import { coverageView } from "../../tools/history/account/coverage.js";
import { alertsOk, enoughLeft, limitView, newAlerts, previewCost } from "../../tools/history/account/spend.js";
import { buildStatement } from "../../tools/history/account/statement.js";
import { lookUp } from "../../tools/history/account/support.js";
import { createGateway } from "../../tools/history/gateway/gateway.js";
import { createLimiter } from "../../tools/history/gateway/limits.js";
import { METHODS } from "../../tools/history/gateway/request.js";
import { storeChain, storeSource } from "../../tools/history/gateway/store-source.js";
import { periodOf } from "../../worker/lib/history/credit-ledger.js";
import { createMemoryLedger } from "./memory-ledger.mjs";

/** An invented price list. Different numbers on purpose, so that nobody reads a flat price into it. */
export const SAMPLE_TARIFF = Object.freeze({
  schema: "chain-history-tariff/1", version: 1, state: "test", approval: null, cache_hits: "same_price", repeats: { free: 3, within_s: 86_400 },
  methods: Object.fromEntries(METHODS.map((m) => [m, { units: 1, credits_per_unit: { eth_getLogs: 5, transfers: 5, eth_getStorageAt: 2, eth_getBalance: 2, eth_getTransactionCount: 2, eth_getCode: 2 }[m] ?? 1 }])),
});
export const SAMPLE_ALERTS = Object.freeze([50, 80, 100]), SAMPLE_MAX_AGE_MS = DAY, OVERLAP_MS = 3_600_000;
export const MEMBERS = Object.freeze([{ id: "mem_owner", name: "Owner (sample)", role: "owner" }, { id: "mem_dev", name: "Developer (sample)", role: "developer" }, { id: "mem_fin", name: "Finance (sample)", role: "finance" }]);
export const PROJECTS = Object.freeze([{ id: "prj_app", name: "App" }, { id: "prj_reports", name: "Reports" }]);
const ORG = "org_sample", REVERSAL = "sample_support_reversal";
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** What the page offers to send. `says` is what a reader should expect, and the test holds each to it. */
export const examples = (service, chain) => {
  const rpc = (method, params) => ({ path: `/rpc/v1/${chain}`, body: { jsonrpc: "2.0", id: 1, method, params } });
  return [
    { id: "receipt", method: "eth_getTransactionReceipt", title: "Receipt of a transaction", path: `/v1/chains/${chain}/receipts/${service.tx(chain, 250)}` },
    { id: "absent", method: "eth_getTransactionByHash", title: "A transaction that does not exist", path: `/v1/chains/${chain}/transactions/${service.unknown}` },
    { id: "transfers", method: "transfers", title: "Token transfers of an address", path: `/v1/chains/${chain}/addresses/${ALICE}/transfers?kind=erc20&limit=2` },
    { id: "logs", method: "eth_getLogs", title: "Events over a range", ...rpc("eth_getLogs", [{ fromBlock: "0x64", toBlock: "0x1f3", address: "0x" + "c3".repeat(20) }]) },
    { id: "gap", method: "eth_getLogs", title: "Events over a longer range", ...rpc("eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x258", address: "0x" + "c3".repeat(20) }]) },
    { id: "balance", method: "eth_getBalance", title: "Balance at the newest final block", ...rpc("eth_getBalance", [ALICE, "finalized"]) },
    { id: "latest", method: "eth_getBalance", title: "Balance at “latest”, which is not final", ...rpc("eth_getBalance", [ALICE, "latest"]) },
    { id: "future", method: "eth_getBlockByNumber", title: "A block that is not final yet", path: `/v1/chains/${chain}/blocks/1001` },
  ];
};

export function createSession() {
  const service = createService(), clock = { at: T0 }, now = () => clock.at, requests = new Map(), sent = new Set();
  const flags = { conflict: false, old_coverage: false, ends_while_reading: false }, held = new Map(), doc = { policy: rights() };
  const ledger = createMemoryLedger({ payer: ORG, tariff: SAMPLE_TARIFF, now });
  ledger.fund({ payment_ref: "pay_sample_1", credits: 500, minor: 500, currency: "XTS" });   // XTS: the currency code kept for tests
  ledger.setCap({ credits: 200 }); ledger.setCap({ project: "prj_app", credits: 100 }); ledger.setCap({ project: "prj_reports", credits: 50 });
  const account = createAccount({ organization: { id: ORG, state: "active" }, members: MEMBERS, projects: PROJECTS, now, random: hex,
    grant: { product: "chain-history", paid: true, environment: "sandbox", chains: [...IDS], methods: [...METHODS], tenant_use: "personal", territory: "CH", tariff_version: SAMPLE_TARIFF.version, expires_at: T0 + 400 * DAY } });

  let alerts = [...SAMPLE_ALERTS];
  let charges = null, actor = "mem_owner", queue = Promise.resolve();
  const aged = (c) => (flags.old_coverage ? { ...c, methods: Object.fromEntries(Object.entries(c.methods).map(([k, m]) => [k, m.measured ? { ...m, measured: { ...m.measured, observed_at: new Date(clock.at - 3 * DAY).toISOString() } } : m])) } : c);
  const chains = Object.fromEntries(CHAINS.map((c) => {
    const parts = storeParts(service, c.id), chain = storeChain(parts), source = storeSource({ id: "live", source: "live", live: true, ...parts });
    return [c.id, { finality: { method: "finalized_tag", rollup_notion: c.rollup, policy_version: "1" }, head: chain.head, coverage: async () => aged(await chain.coverage()),
      sources: [{ ...source, read: async (...a) => { if (flags.conflict) throw Object.assign(new Error("conflict"), { code: "inconsistent_source" }); return source.read(...a); } }] }];
  }));
  const config = { environment: "sandbox", switches: { on: true, paid: true, chains: all(IDS), methods: all(METHODS) }, limits: LIMITS };
  const fetch = createGateway({ config, now, cursorSecret: crypto.getRandomValues(new Uint8Array(32)), policy: () => doc.policy, chains, pools: { take: () => () => {} }, limiter: createLimiter({ limits: LIMITS, now }),
    authority: { resolve: account.resolve },
    ledgerFor: () => ({
      reserve: async (a) => { charges?.push(a.key); return ledger.reserve(a); },
      // The key ends after the charge is booked and before the answer is sent.
      capture: async (a) => { const r = ledger.capture(a); if (flags.ends_while_reading && r.ok) { const k = held.get("current"); if (k) account.revokeKey("mem_owner", k); } return r; },
      release: async (a) => ledger.release(a), reverse: async (a) => ledger.reverse(a), status: async (a) => ledger.status(a.key),
    }) });

  /** One request after the other, because the gateway does not name the charge of a request yet (#1881). */
  const send = (input) => (queue = queue.then(() => run(input)));
  async function run({ path, body, key, idempotency, chain, method, project, key_id }) {
    charges = []; held.set("current", key_id);
    const r = await fetch(new Request("https://history.invalid" + path, { method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}), headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...(idempotency ? { "Idempotency-Key": idempotency } : {}) } }));
    const text = await r.text(), answer = text ? JSON.parse(text) : null, id = r.headers.get("x-request-id"), code = answer?.error?.code;
    const refused = typeof code === "number" ? answer.error.data.code : code ?? null, units = r.headers.get("x-history-units");
    const usage = answer?.meta?.usage ?? (answer && "usage" in answer ? answer.usage : units === "unknown" ? null : units === null ? undefined : { charged: units !== "0", units });
    const mine = [...new Set(charges)]; charges = null;
    requests.set(id, { request_id: id, at: now(), organization: ORG, project: project ?? null, chain, method, status: r.status, code: refused, charges: mine });
    clock.at += 1000;
    return { request_id: id, status: r.status, retry_after: r.headers.get("retry-after"), body: answer, code: refused, usage, receipt: mine.length ? ledger.status(mine[0]).receipt : null };
  }

  return {
    service, account, ledger, flags, now, SAMPLE_TARIFF,
    get actor() { return actor; },
    actAs(id) { if (!MEMBERS.some((m) => m.id === id)) throw new TypeError("no such sample member"); actor = id; },
    wait(ms) { clock.at += ms; },
    examples: (chain) => examples(service, chain),
    preview: (method, calls) => previewCost(SAMPLE_TARIFF, method, calls),
    send,
    async coverage(chain) {
      const c = chains[chain], r = await c.coverage();
      const answer = { data: { methods: Object.entries(r.methods).map(([method, m]) => ({ ...m, method })), not_included: service.handle({ path: `/v1/chains/${chain}/coverage` }).body.data.not_included }, meta: { checkpoint: r.checkpoint, generation: r.generation, finality: c.finality } };
      return { ...coverageView(answer, { now: now(), max_age_ms: SAMPLE_MAX_AGE_MS }), source_class: [...new Set(c.sources.map((s) => doc.policy.sources[s.source].class))], rights_revision: doc.policy.revision,
        retention_s: doc.policy.grants.find((g) => g.source === c.sources[0].source).retention_s.cache, latency_ms: null };
    },
    spending() {
      const s = ledger.spending(), scopes = s.scopes.map((x) => ({ scope: x.scope, view: limitView(x, { alerts, tariff: SAMPLE_TARIFF }) }));
      const due = scopes.flatMap((x) => newAlerts({ period: s.period, ...x }, sent));
      for (const a of due) sent.add(a.id);
      return { period: s.period, available: s.available, enough: enoughLeft(s.available, SAMPLE_TARIFF), scopes, alerts: due };
    },
    setBudget(project, credits) { return account.can(actor, "set_budget") ? ledger.setCap({ project, credits }) : { ok: false, code: "not_allowed" }; },
    alerts: () => [...alerts],
    setAlerts(list) { if (!account.can(actor, "set_budget")) return { ok: false, code: "not_allowed" }; if (!alertsOk(list)) return { ok: false, code: "invalid_alerts" }; alerts = [...list]; return { ok: true }; },
    /** What a person of our own support would do. A customer cannot do it alone. */
    reverse(id) { const r = requests.get(id); return r?.charges.length ? ledger.reverse({ key: r.charges[0], reason: REVERSAL }) : { ok: false, code: "not_found" }; },
    async statement(period = periodOf(now())) { return account.can(actor, "see_statement") ? buildStatement(async (p) => ledger.movements(p), period) : { ok: false, code: "not_allowed" }; },
    async lookUp(id) { return account.can(actor, "see_requests") ? lookUp({ find: async (x) => requests.get(x) ?? null, status: async (k) => ledger.status(k) }, { id, organization: ORG }) : { ok: false, code: "not_allowed" }; },
  };
}
