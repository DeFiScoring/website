// worker/lib/chain/reader.js
// ----------------------------------------------------------------------------
// Runtime chain reader (NODE-02, #212). Contract: docs/data-contracts/chain-reader.md
//
// The one place that puts the registry (#204), the active routing revision
// (#258), egress (#210) and the endpoint adapters (#212) together, so that a
// handler can read a chain through the router. Off unless three plain Worker
// variables say otherwise:
//
//   CHAIN_READER_MODE      off | shadow | on   (absent or anything else = off)
//   CHAIN_READER_FAMILIES  comma list of rating families   (empty = none)
//   CHAIN_READER_CHAINS    comma list of chains.js ids     (empty = none)
//
// The decision record docs/decisions/rating-source-modes.json caps the flag: a
// family and chain it does not permit stays off, and nothing goes past
// `shadow` until the owner has approved the record and the row.
//
//   off     nothing here runs and no database read is made;
//   shadow  the caller gets the legacy value. The routed reads run only after
//           the whole legacy answer is ready, for a bounded time, and are logged;
//   on      the routed value is used; any failure gives the legacy value and a reason.
//
// Logs carry the chain, a function selector, an endpoint id and reason codes:
// never a wallet, call data, an answer, a URL or a credential.
// ----------------------------------------------------------------------------

import { AsyncLocalStorage } from "node:async_hooks";
import { MANAGED_PROVIDERS, createManagedAdapter, managedKey } from "./adapters/managed.js";
import RECORD from "../../../docs/decisions/rating-source-modes.json" with { type: "json" };
import { candidates, loadRegistry } from "../provider-registry.js";
import { ALL_CHAIN_IDS } from "../chains.js";
import { scoringFetch } from "../scoring-fetch.js";
import { capabilityFor } from "./interface.js";
import { attemptOrder, createPolicyCache, createPolicyRouter, resolveEffective } from "./routing-policy.js";
import { resolveCredential } from "./credentials.js";
import { rpcCall } from "./egress.js";
import { createLimits } from "./request-limits.js";
import { createCompatAdapter } from "./adapters/https-rpc.js";
import { publishable, targetPointer } from "./finality.js";
import { traceInput, valueDigest } from "./input-trace.js";

export const READER_LIMITS = Object.freeze({
  loadMs: 500,          // registry load, before the first read
  readMs: 2500,         // one routed read
  totalMs: 8000,        // all routed reads of one reader, in `on`
  maxReads: 300,        // routed reads of one reader, in `on`
  shadowMs: 1000,       // all routed reads of one reader together, in `shadow`
  maxShadowReads: 24,
});
// The sources of the record this reader may use. The strict gateway is not one:
// it has its own reader (strict-gateway.js).
const DEFAULT_SOURCES = Object.freeze(["managed_provider", "external_rpc", "self_hosted_node"]);
// From the weakest up. A row that mixes sources names the weakest one.
const LEGACY_TIERS = Object.freeze(["legacy_public", "legacy_etherscan", "legacy_moralis"]);

// Reads that are not made at the block of the chain's other reads.
const OWN_BLOCK = new Set(["getHead", "getLogs", "getFeeData"]);

// The request limits of the registry rows, for every reader of this instance. Limits only, never an answer.
const LIMITS = createLimits();

// Finality rules by chain. None is stored yet (#208), so no chain can serve a
// published read: the depth of a chain is a decision, not a default.
const NO_POLICIES = new Map();

const TIMED_OUT = Symbol("timed out");
function within(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms)); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// The end of the routed read that is running. What it started is not waited for after its time limit, so its
// requests have to end with it: they would hold their slots, and more would be sent for an answer nobody reads.
const reading = new AsyncLocalStorage();
const both = (...signals) => { const s = signals.filter(Boolean); return s.length > 1 ? AbortSignal.any(s) : s[0] ?? null; };
/** `start` within `ms`. Once that is over, for any reason, every request it started is ended and no further one is sent. */
function bounded(start, ms) {
  const end = new AbortController();
  return reading.run(both(reading.getStore(), end.signal), () => within((async () => start())(), ms).finally(() => end.abort()));
}

const listOf = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const writeLog = (line) => console.log(JSON.stringify(line));
const isMissingTable = (e) => /no such table/i.test(String((e && e.message) || e));
const refused = (reason) => ({ ok: false, error: { code: "unavailable", detail: reason }, reason, endpointId: null });

/** What the record allows for one family and chain under the asked mode, or null when nothing. */
export function permittedPlan(record, family, chainId, asked) {
  const row = (record && Array.isArray(record.rows) ? record.rows : []).find((r) => r.family === family && r.chain === chainId);
  if (!row || !row.uses) return null;
  const having = (...uses) => DEFAULT_SOURCES.filter((s) => uses.includes(row.uses[s]));
  const approved = record.status === "approved" && row.approved === true;
  const publish = having("publish");
  if (asked === "on" && approved && publish.length) return { mode: "on", sources: publish, reason: null };
  const any = having("publish", "shadow");
  if (!any.length) return null;
  return { mode: "shadow", sources: any, reason: asked !== "on" ? null : approved ? "shadow_only" : "record_not_approved" };
}

/**
 * The record's name for where an endpoint's answers come from. A node of the
 * owner is one by its provider's owner class or by where it runs (migration
 * 0038), so one attached through a binding such as RPC_URL_<chainId>, whose
 * provider row says third_party, still counts as the owner's.
 */
export function sourceClass(provider, endpoint) {
  if (provider.owner_class === "designated_owner" || ["on_prem", "private_vm"].includes(endpoint.hosting)) return "self_hosted_node";
  return provider.kind === "managed" ? "managed_provider" : "external_rpc";
}

/**
 * Compare a legacy read with a routed one. Always answers what `legacyFn`
 * answers, and throws what it throws. The routed read starts only after that:
 * with `defer` it is handed over, to run later; without, it is waited for at
 * most `boundMs`. Writes one `chain_reader_shadow` line and never throws.
 */
export async function shadowCompare(label, legacyFn, readerFn, { defer = null, boundMs = READER_LIMITS.shadowMs, fields = {}, log = writeLog, now = () => Date.now() } = {}) {
  const value = await legacyFn();
  const text = (v) => JSON.stringify(v ?? null);
  const compare = async (ms) => {
    const started = now();
    let line;
    try {
      const legacy = text(value), r = await within(Promise.resolve().then(readerFn), ms);
      if (r === TIMED_OUT) line = { match: null, reason: "timeout" };
      else if (r && r.ok) line = { match: text(r.value) === legacy, legacy_answered: value != null, endpoint_id: r.endpointId ?? null };
      else line = { match: null, reason: (r && (r.reason || r.error?.code)) || "reader_error" };
    } catch { line = { match: null, reason: "reader_error" }; }
    try { log({ event: "chain_reader_shadow", label, ...fields, ...line, latency_ms: now() - started }); } catch { /* a log that fails changes nothing */ }
  };
  if (defer) defer(compare); else await compare(boundMs);
  return value;
}

/** Where each named input came from, on the chains whose reads the reader serves (`on`): [{ input, chain, ...inputOf }]. */
export function inputSources(reader, inputs, chains) {
  return inputs.flatMap((input) => chains.map((c) => ({ input, chain: c.id, from: reader.input(input).inputOf(c.id) })))
    .filter((r) => r.from).map(({ from, ...r }) => ({ ...r, ...from }));
}

/**
 * chainReader(env, { family, readClass, now }) → { mode: "off", reason } or
 *   { mode, reason, modeOf(chainId), read(chainId, op, request),
 *     callLatest(chainId, to, data), adapterFor(chainId, capability),
 *     call(chainId, to, data, legacy), callMany(chainId, calls, legacy),
 *     logs(chainId, { address, topics }, pick, legacy),
 *     sourceOf(chainId), input(name), logRange(chainId), trace(), settle() }
 *
 * One reader serves one request. `call` and `callMany` are what the rating
 * readers use: `legacy(served)` is the present path, which names its tier
 * through `served`. The remaining options are for tests; none is read from env.
 */
export async function chainReader(env, {
  family, readClass = "interactive", now = () => Date.now(), record = RECORD, profile = "production",
  isHealthy = () => true, fetch: via = scoringFetch, buildAdapter = null, limits: limitsIn = {}, log: logIn = writeLog,
  routingKey: keyIn = null, random = Math.random, finalityPolicies = NO_POLICIES,
  requestLimits = LIMITS, requestCounter = null,
} = {}) {
  const off = (reason) => Object.freeze({ mode: "off", reason });
  const asked = env && env.CHAIN_READER_MODE;
  if (asked !== "on" && asked !== "shadow") return off(asked == null || asked === "off" ? "flag_off" : "unknown_mode");
  if (!listOf(env.CHAIN_READER_FAMILIES).includes(family)) return off("family_not_listed");
  const listed = listOf(env.CHAIN_READER_CHAINS).filter((c) => ALL_CHAIN_IDS.includes(c));
  if (!listed.length) return off("no_chain_listed");
  const plans = new Map();
  for (const c of listed) { const p = permittedPlan(record, family, c, asked); if (p) plans.set(c, p); }
  if (!plans.size) return off("not_permitted");
  if (!env.ENVIRONMENT) return off("environment_unset"); // a routing revision belongs to one named environment
  const db = env.HEALTH_DB;
  if (!db) return off("no_database");

  const limits = { ...READER_LIMITS, ...limitsIn };
  const routingKey = keyIn ?? crypto.randomUUID();
  const log = (line) => { try { logIn(line); } catch { /* a log that fails changes nothing */ } };
  const started = now();
  let registry;
  try {
    const loaded = await within(Promise.all([
      loadRegistry(db),
      // In a function of its own, so that a handle that throws at once leaves no promise behind that nobody waits for.
      (async () => db.prepare("SELECT a.revision_id FROM routing_active a JOIN routing_revisions r ON r.id = a.revision_id LIMIT 1").first())(),
    ]), limits.loadMs);
    if (loaded === TIMED_OUT) return off("registry_timeout");
    registry = loaded[0];
  } catch (e) { return off(isMissingTable(e) ? "migration_not_applied" : "registry_unavailable"); }

  const modes = [...plans.values()].map((p) => p.mode);
  const mode = modes.includes("on") ? "on" : "shadow";
  const capped = mode === "shadow" && asked === "on" ? [...plans.values()][0].reason : null;
  const policies = createPolicyCache({ db, clock: now });
  const adaptersByChain = new Map(), routes = new Map(), heads = new Map();
  const down = new Map();       // chain, or chain|capability → reason: no further such routed read in this request
  const deferred = [];
  let reads = 0;

  const acquire = (endpoint, signal) => requestLimits.acquire(endpoint, { counter: requestCounter, signal: both(signal, reading.getStore()) });
  const send = async (url, init) => {
    const signal = both(init?.signal, reading.getStore());
    signal?.throwIfAborted();
    return via(url, signal ? { ...init, signal } : init);
  };
  // A managed provider names no final block, so it has no adapter for a published read.
  const managed = (endpoint, provider, chain) => (readClass !== "interactive" || !MANAGED_PROVIDERS.includes(provider.id) ? null
    : createManagedAdapter(env, { provider: provider.id, chain, fetch: send, endpointId: endpoint.id, acquire: (signal) => acquire(endpoint, signal), head: () => read(chain.id, "getHead", { tag: "latest" }) }));
  const build = buildAdapter || ((endpoint, provider, chain) => (provider.kind === "managed" ? managed(endpoint, provider, chain) : provider.kind !== "https_rpc" || !endpoint.locator_ref || chain.family !== "evm" ? null
    : createCompatAdapter(env, { endpoint_id: endpoint.id, read_class: readClass }, {
      rpcCall, fetch: send, budget: { acquire: (row, { signal } = {}) => acquire(row, signal) }, expected: { networkId: chain.expected_network_id, genesisHash: chain.expected_genesis_hash },
    }).adapter));

  /** Egress takes an endpoint without credential rows for a keyless one. Here it is not, when its provider declares a credential. */
  async function hasItsCredential(endpoint, provider) {
    if (!provider.credential_ref) return true;
    try {
      const c = await resolveCredential(env, endpoint.id, { now: now() });
      // A managed request goes out with the provider's own key, so that must be the enrolled one.
      return c !== null && (provider.kind !== "managed" || c.value === managedKey(env, provider.id));
    } catch { return false; }
  }

  /**
   * Adapters of the endpoints on a chain whose source the record permits. An
   * endpoint this reader cannot speak to, or that lacks its credential, has none.
   */
  function adaptersOf(chainId) {
    if (!adaptersByChain.has(chainId)) adaptersByChain.set(chainId, makeAdapters(chainId));
    return adaptersByChain.get(chainId);
  }
  async function makeAdapters(chainId) {
    const out = {}, chain = registry.chains.find((c) => c.id === chainId), allowed = plans.get(chainId).sources;
    for (const e of registry.endpoints) {
      if (!chain || e.chain_id !== chainId) continue;
      const provider = registry.providers.find((p) => p.id === e.provider_id);
      if (!provider || !allowed.includes(sourceClass(provider, e))) continue;
      if (provider.kind === "managed" && !["canary", "serving"].includes(e.enrollment_state)) continue; // every chain has such rows; most take no traffic
      try { const a = build(e, provider, chain); if (a && await hasItsCredential(e, provider)) out[e.id] = a; } catch { /* a row that cannot be read stays out */ }
    }
    return out;
  }

  /** Router for one chain and capability, or the reason there is none. */
  async function resolveRoute(chainId, capability, fits = () => true) {
    const adapters = await adaptersOf(chainId), usable = (id) => isHealthy(id) && fits(id);
    if (!candidates(registry, chainId, [capability], {}, { profile }).some((e) => adapters[e.id] && usable(e.id))) return { reason: "no_routable_endpoint" };
    const { revision } = await policies.get({ env: env.ENVIRONMENT, chainId, capability, workload: family });
    if (!revision) return { reason: "no_routing_revision" };
    const revocation = { asOf: started };
    const onWrongNetwork = (id) => log({ event: "chain_reader_wrong_network", family, chain: chainId, endpoint_id: id });
    return { adapters, revision, revocation, router: createPolicyRouter({ registry, adapters, revision, revocation, now, profile, isHealthy: usable, onWrongNetwork }) };
  }
  function routeFor(chainId, capability) {
    const k = chainId + "|" + capability;
    if (!routes.has(k)) routes.set(k, resolveRoute(chainId, capability));
    return routes.get(k);
  }

  const read = (chainId, op, request = {}) => readBy(chainId, op, request, (capability) => routeFor(chainId, capability));
  async function readBy(chainId, op, request, routeOf) {
    const plan = plans.get(chainId);
    if (!plan) return refused("not_permitted");
    const capability = capabilityFor(op, request), part = chainId + "|" + capability;
    const stopped = down.get(chainId) || down.get(part);
    if (stopped) return refused(stopped);
    // Shadow reads have their own clock, in settle().
    const left = plan.mode === "on" ? limits.totalMs - (now() - started) : limits.shadowMs;
    if (left <= 0) return refused("time_limit");
    if (reads >= (plan.mode === "on" ? limits.maxReads : limits.maxShadowReads)) return refused("read_limit");
    reads++;
    let r;
    try {
      r = await bounded(async () => {
        const route = await routeOf(capability);
        return route.router ? route.router.read(op, request, { routingKey }) : refused(route.reason);
      }, Math.min(limits.readMs, left));
    } catch { r = refused("reader_error"); }
    if (r === TIMED_OUT) r = refused("timeout");
    if (r.ok) return r;
    const status = r.routing && r.routing.effectiveStatus;
    const reason = r.reason || (status === "no_eligible_endpoint" || r.error.detail === "no_attempt" ? "no_routable_endpoint"
      : status === "fail_closed" ? "registry_state_stale" : r.error.code);
    // These hold for the rest of the request, so the next reads do not wait for them again. A chain without
    // an index source can still read its contracts, so most of them stop one capability and not the chain.
    if (["timeout", "wrong_network", "no_routable_endpoint", "no_routing_revision", "registry_state_stale", "reader_error"].includes(reason)) down.set(["wrong_network", "registry_state_stale"].includes(reason) ? chainId : part, reason);
    return { ...r, reason };
  }

  /**
   * The block all contract reads of a chain use: the newest one for an
   * interactive reader, and for a published one the block the chain's approved
   * finality rule names. Without such a rule a published read is refused.
   */
  async function pointer(chainId) {
    const policy = finalityPolicies.get(chainId) || null;
    if (readClass === "published") {
      const may = publishable(policy);
      if (!may.ok || policy.chain_id !== chainId) return refused(may.ok ? "policy_of_another_chain" : may.reason);
    }
    let failure = null;
    const keep = async (r) => { r = await r; if (!r.ok) failure = r; return r; };
    const p = await targetPointer({ getHead: (q) => keep(read(chainId, "getHead", q)), getBlock: (q) => keep(read(chainId, "getBlock", q)) }, policy, readClass);
    return p.ok ? { ok: true, value: { number: p.number, hash: p.hash }, finality: p.method } : failure || refused("finality_unavailable");
  }

  /** One state read at that block. */
  async function atHead(chainId, op, params) {
    if (!heads.has(chainId)) heads.set(chainId, pointer(chainId));
    const head = await heads.get(chainId);
    if (!head.ok) return head;
    const r = await read(chainId, op, { ...params, block: head.value.number });
    // A block number is not a block. After a reorg, or from an endpoint on another
    // fork, the same number holds other state, so the answer may not join the rest.
    if (r.ok && String(r.block?.hash).toLowerCase() !== String(head.value.hash).toLowerCase()) {
      down.set(chainId, "block_replaced");
      return refused("block_replaced");
    }
    return r;
  }
  async function callLatest(chainId, to, data) {
    const r = await atHead(chainId, "callAt", { to, data });
    // No contract view the ratings read answers with nothing, so the present path is asked instead.
    return r.ok && r.value === "0x" ? refused("empty_answer") : r;
  }
  /**
   * Every event of a contract that matches the topics, from the first block up
   * to the block of the contract reads. A node without the old events answers
   * with fewer, or with none, and that looks like a true answer. So only an
   * endpoint is asked whose registry row declares events from block 0 and a
   * range that is wide enough.
   */
  async function allLogs(chainId, { address, topics }) {
    if (!heads.has(chainId)) heads.set(chainId, pointer(chainId));
    const head = await heads.get(chainId);
    if (!head.ok) return head;
    const toBlock = head.value.number;
    const whole = (id) => registry.capabilities.some((c) => c.endpoint_id === id && c.capability === "logs" && c.earliest_block != null && Number(c.earliest_block) === 0
      && (c.max_log_range == null || Number(c.max_log_range) > toBlock));
    if (!routes.has(chainId + "|all logs")) routes.set(chainId + "|all logs", resolveRoute(chainId, "logs", whole));
    const r = await readBy(chainId, "getLogs", { fromBlock: 0, toBlock, address, topics }, () => routes.get(chainId + "|all logs"));
    if (r.ok && String(r.block?.hash).toLowerCase() !== String(head.value.hash).toLowerCase()) {
      down.set(chainId, "block_replaced");
      return refused("block_replaced");
    }
    return r;
  }
  /** Every answer, or the first failure: a batch is never part routed and part legacy. */
  async function callAll(chainId, calls) {
    const rs = await Promise.all(calls.map((c) => callLatest(chainId, c.to, c.data)));
    return rs.find((r) => !r.ok) || { ok: true, value: rs.map((r) => r.value), endpointId: rs[0]?.endpointId ?? null, endpointIds: rs.map((r) => r.endpointId), reads: rs };
  }

  /** A state read at that block, or an answer that names its own block: of an index, a head, a fee or logs. `adapt` gives the form the caller uses. */
  async function readAs(chainId, op, params, adapt) {
    const own = op.startsWith("index") || OWN_BLOCK.has(op), r = await (own ? read(chainId, op, params) : atHead(chainId, op, params));
    if (!r.ok) return r;
    const value = adapt(r.value);
    return value === undefined ? refused("unusable_answer") : { ...r, value, reads: [r], ...(own ? { at: { ...r.block, finality: r.finality } } : {}) };
  }

  const add = (map, chainId, v) => { if (!map.has(chainId)) map.set(chainId, new Set()); map.get(chainId).add(v); };
  const blockOf = async (chainId) => { const { value, finality } = await heads.get(chainId); return { number: value.number, hash: value.hash, finality }; };

  /** Who answered what. `name` is the score input the reads belong to, or null for a reader that has one use. */
  function recorder(name) {
    const served = new Map();     // chain → set of sources that answered
    const reasons = new Map();    // chain → set of reasons for a legacy value
    const blocks = new Map();     // chain → the block every routed answer was read at
    const unanswered = new Set(); // chains with a read that neither path answered
    const routedReads = new Map(); // chain → set of routed answers, for the trace of a named input
    async function serve(chainId, label, routed, legacy) {
      const plan = plans.get(chainId);
      if (!plan) return legacy(() => {});
      if (plan.mode === "shadow") {
        return shadowCompare(label, () => legacy(() => {}), routed, { defer: (compare) => deferred.push(compare), fields: { family, chain: chainId, ...(name ? { input: name } : {}) }, log, now });
      }
      const r = await routed();
      if (r.ok) {
        for (const id of r.endpointIds || [r.endpointId]) add(served, chainId, id);
        if (r.at || heads.has(chainId)) blocks.set(chainId, r.at || await blockOf(chainId));
        if (name) for (const one of r.reads || [r]) add(routedReads, chainId, one);
        return r.value;
      }
      if (!reasons.get(chainId)?.has(r.reason)) {
        add(reasons, chainId, r.reason);
        log({ event: "chain_reader_fallback", family, chain: chainId, ...(name ? { input: name } : {}), label, reason: r.reason });
      }
      let answered = false;
      try {
        const value = await legacy((tier) => { answered = true; add(served, chainId, tier); });
        // A batch of the present path holds null for each call that failed.
        if (Array.isArray(value) && value.some((v) => v == null)) answered = false;
        return value;
      } catch (e) { answered = false; throw e; } finally { if (!answered) unanswered.add(chainId); }
    }
    /**
     * What the contract reads of a chain in `on` amount to: `complete` (the reader
     * answered all of them, at one block), `mixed` (some or all came from the
     * present path, which names no block), `partial` or `failed` (some or none
     * were answered), `not_read`.
     */
    function readStatus(chainId) {
      const by = [...(served.get(chainId) || [])];
      if (unanswered.has(chainId)) return by.length ? "partial" : "failed";
      return !by.length ? "not_read" : by.some((t) => LEGACY_TIERS.includes(t)) ? "mixed" : "complete";
    }

    /** Which source answered the contract reads of a chain in `on`; null for any other chain. */
    function sourceOf(chainId) {
      if (plans.get(chainId)?.mode !== "on") return null;
      const by = [...(served.get(chainId) || [])], why = [...(reasons.get(chainId) || [])];
      const effective = LEGACY_TIERS.find((t) => by.includes(t)) || by[0] || "none";
      return {
        source: { requested: "chain_reader", effective, ...(by.length > 1 ? { mixed: true } : {}), ...(why.length ? { reason: why[0] } : {}) },
        ...(by.includes("legacy_public") ? { unverified_source: true } : {}),
      };
    }

    /**
     * One input of a score on one chain in `on`: its source, read status, block and
     * `trace`, a digest over the trace records (input-trace.js) of its routed reads.
     * Null for any other chain. A digest only: a record holds the address that was read.
     */
    function inputOf(chainId) {
      if (plans.get(chainId)?.mode !== "on") return null;
      let records = [];
      try { records = [...(routedReads.get(chainId) || [])].map((routed) => traceInput({ inputId: name, chainId, routed, readClass, registry })); } catch { /* a trace that cannot be built is null; the score stands */ }
      return { ...sourceOf(chainId), read_status: readStatus(chainId), block: blocks.get(chainId) || null, trace: records.length ? valueDigest(records) : null };
    }

    return {
      sourceOf, readStatus, inputOf, reasonsOf: (chainId) => [...(reasons.get(chainId) || [])], blockOf: (chainId) => blocks.get(chainId) || null,
      call: (chainId, to, data, legacy) => serve(chainId, "eth_call " + String(data).slice(0, 10), () => callLatest(chainId, to, data), legacy),
      callMany: (chainId, calls, legacy) => serve(chainId, `eth_call batch ${calls.length} ${String(calls[0]?.data).slice(0, 10)}`, () => callAll(chainId, calls), legacy),
      /** Every matching event since the first block. `pick` turns the events into what `legacy` answers, so that both can be compared. */
      logs: (chainId, request, pick, legacy) => serve(chainId, "eth_getLogs " + String(request.topics[0]).slice(0, 10), async () => {
        const r = await allLogs(chainId, request);
        return r.ok ? { ...r, value: pick(r.value), reads: [r] } : r;
      }, legacy),
      readAs: (chainId, op, params, adapt, legacy) => serve(chainId, op, () => readAs(chainId, op, params, adapt), legacy),
    };
  }
  const all = recorder(null), inputs = new Map();

  return Object.freeze({
    mode, reason: capped,
    modeOf: (chainId) => plans.get(chainId)?.mode || "off",
    read, callLatest,
    /** The adapter the active revision would ask first, or null. Only where the chain is `on`. */
    async adapterFor(chainId, capability) {
      if (plans.get(chainId)?.mode !== "on") return null;
      try {
        const { router, adapters, revision, revocation } = await routeFor(chainId, capability);
        if (!router) return null;
        const order = attemptOrder(resolveEffective({ revision, registry, revocation, now: now(), profile }), routingKey);
        const first = order.find((a) => adapters[a.endpoint_id] && isHealthy(a.endpoint_id));
        return first ? adapters[first.endpoint_id] : null;
      } catch { return null; }
    },
    /** The widest log range that every endpoint of the active revision is known to serve, or null when one has none on record. */
    async logRange(chainId) {
      try {
        const { revision } = await routeFor(chainId, "logs");
        const ranges = revision.content.allocations.map((a) => registry.capabilities.find((c) => c.endpoint_id === a.endpoint_id && c.capability === "logs")?.max_log_range);
        return ranges.length && ranges.every((n) => Number.isSafeInteger(n) && n > 0) ? Math.min(...ranges) : null;
      } catch { return null; }
    },
    call: all.call, callMany: all.callMany, logs: all.logs, sourceOf: all.sourceOf,
    /** The same reader for one named input of a score: { modeOf, call, callMany, readAs, inputOf }. Blocks and limits are shared. */
    input(name) {
      if (!inputs.has(name)) inputs.set(name, Object.freeze({ modeOf: this.modeOf, ...recorder(name) }));
      return inputs.get(name);
    },
    trace: () => Object.fromEntries([...plans].map(([c, p]) => [c, { mode: p.mode, mode_reason: p.reason, ...(all.sourceOf(c) || {}), reasons: all.reasonsOf(c),
      ...(p.mode === "on" ? { read_status: all.readStatus(c), block: all.blockOf(c) } : {}) }])),
    /**
     * Run the deferred shadow reads, a few at a time, for at most limits.shadowMs
     * together. In random order: the limits leave most of them out, and a fixed
     * order would leave out the same ones each time. Never throws.
     */
    async settle() {
      const queue = deferred.splice(0), end = now() + limits.shadowMs;
      for (let i = queue.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [queue[i], queue[j]] = [queue[j], queue[i]]; }
      const lane = async () => { while (queue.length && now() < end && reads < limits.maxShadowReads) await queue.shift()(end - now()); };
      try { await bounded(() => Promise.all([lane(), lane(), lane(), lane()]), limits.shadowMs); } catch { /* a comparison never throws */ }
      const skipped = queue.splice(0).length;
      if (skipped) log({ event: "chain_reader_shadow_skipped", family, skipped, reason: reads >= limits.maxShadowReads ? "read_limit" : "time_limit" });
    },
  });
}
