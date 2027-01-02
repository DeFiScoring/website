// Traffic and cost harness for the Chain History API (#1884, parent #1871).
//
// Offline and repeatable. A seeded request stream runs through a small model of
// the planned path (customer ledger, cache, source with retries, index, bill).
// It counts operations; it measures no latency and calls nothing. The same
// seed and profile always give the same counts.
//
//   simulate()        operations of one sample under one condition
//   monthlyUsage()    those operations scaled to a monthly volume
//   requestCost()     list price of that usage, from dated prices only (#793)
//   compareSources()  managed against owned over 12 and 36 months
//   sensitivity()     what one changed assumption does to the cost
//
// A price nobody has read at its source is unknown, never 0: the known part is
// then a lower bound and the unknown names stand beside it. The result is a
// cost. It is not a price, and no margin is assumed.
import { add, cmp, div, mul, sub, sum } from "../../worker/lib/decimal.js";
import { priceOf } from "../../worker/lib/cost-model.js";

export const TYPES = Object.freeze(["simple_lookup", "historical_state", "dense_log_page", "transfer_index_page", "bulk_job"]);
export const CONDITIONS = Object.freeze(["cold_cache", "warm_cache", "one_large_payer", "duplicate_deliveries", "upstream_throttled", "on_standby"]);
/** Meters the model counts. `rpc_calls` is the source and has its own comparison. */
export const PLATFORM_METERS = Object.freeze(["worker_requests", "worker_cpu_ms", "do_requests", "do_duration_gb_s", "do_rows_written", "queue_operations", "d1_rows_read", "kv_reads", "kv_writes", "r2_class_a", "r2_class_b", "batch_compute_s", "bandwidth_gb"]);
const MONTH_S = 30 * 24 * 3600;

const rate = (v) => typeof v === "number" && v >= 0 && v <= 1;
const count = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
/** Problems in a profile document (strings; [] when valid). */
export function profileProblems(doc) {
  const p = [];
  if (doc?.schema !== "history-cost-profiles/1") return ["schema"];
  const types = doc.request_types || {};
  if (Object.keys(types).join() !== TYPES.join()) p.push("request_types");
  for (const [k, t] of Object.entries(types)) if (!rate(t.share) || ["cpu_ms", "upstream_calls", "index_rows", "r2_reads", "r2_writes", "response_kb", "batch_s"].some((f) => !count(t[f]))) p.push(`request type ${k}`);
  if (Math.abs(Object.values(types).reduce((a, t) => a + t.share, 0) - 1) > 1e-9) p.push("shares do not add up to 1");
  if (Object.keys(doc.conditions || {}).join() !== CONDITIONS.join()) p.push("conditions");
  for (const [k, c] of Object.entries(doc.conditions || {})) if (["repeat_share", "top_payer_share", "duplicate_rate", "throttle_rate", "standby_rate"].some((f) => !rate(c[f]))) p.push(`condition ${k}`);
  if (!count(doc.ledger_rows_written?.charged) || !count(doc.ledger_rows_written?.released)) p.push("ledger_rows_written");
  const s = doc.sample || {};
  if (["requests", "payers", "hot_keys", "max_attempts"].some((f) => !Number.isSafeInteger(s[f]) || s[f] < 1) || !Number.isSafeInteger(s.seed) || !(s.burst_factor >= 1)) p.push("sample");
  if (!Array.isArray(doc.volumes_per_month) || doc.volumes_per_month.some((v) => !Number.isSafeInteger(v) || v < 1)) p.push("volumes_per_month");
  return p;
}

// mulberry32: small, seeded, the same on every machine.
function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Run one sample. Counts per request: arrived, answered, failed, duplicates,
 * charged; and operations per meter. `settle` exists for tests: it stands for
 * the ledger's booking of one answered request.
 */
export function simulate(doc, condition, { settle = (book, id) => book.set(id, (book.get(id) || 0) + 1), type = null } = {}) {
  const problems = profileProblems(doc);
  if (problems.length) throw new TypeError(`profile: ${problems.join("; ")}`);
  if (!Object.hasOwn(doc.conditions, condition)) throw new TypeError(`condition ${condition}`);
  const c = doc.conditions[condition], s = doc.sample, next = random(s.seed);
  const ops = Object.fromEntries([...PLATFORM_METERS, "rpc_calls"].map((k) => [k, 0]));
  const r = { condition, requests: s.requests, answered: 0, failed: 0, duplicates: 0, cache_hits: 0, source_calls_first: 0, standby_calls: 0, by_type: Object.fromEntries(TYPES.map((t) => [t, 0])) };
  const seen = new Set(), cache = new Set(), book = new Map(), perPayer = new Map(), answered = new Set();
  let bytesKb = 0;
  const pick = () => { if (type) return type; let x = next(); for (const t of TYPES) { x -= doc.request_types[t].share; if (x < 0) return t; } return TYPES[0]; };

  const deliver = (q) => {
    ops.worker_requests++;
    ops.do_requests++; // the customer's ledger: known id? money left? reserve
    if (seen.has(q.id)) { r.duplicates++; return; }
    seen.add(q.id);
    const t = doc.request_types[q.type];
    ops.worker_cpu_ms += t.cpu_ms;
    ops.kv_reads++;
    const hit = cache.has(q.key);
    if (hit) r.cache_hits++;
    else {
      const standby = next() < c.standby_rate;
      for (let call = 0; call < t.upstream_calls; call++) {
        r.source_calls_first++;
        let done = false;
        for (let attempt = 1; attempt <= s.max_attempts && !done; attempt++) {
          ops.rpc_calls++;
          if (standby) r.standby_calls++;
          done = next() >= c.throttle_rate;
        }
        if (!done) { r.failed++; ops.do_requests++; ops.do_rows_written += doc.ledger_rows_written.released; return; } // reservation released, nothing charged
      }
      ops.d1_rows_read += t.index_rows; ops.r2_class_b += t.r2_reads; ops.r2_class_a += t.r2_writes; ops.batch_compute_s += t.batch_s;
      cache.add(q.key); ops.kv_writes++;
    }
    r.answered++; answered.add(q.id); bytesKb += t.response_kb;
    ops.do_requests++; settle(book, q.id); ops.do_rows_written += doc.ledger_rows_written.charged; // the charge
    ops.queue_operations += 3;                      // usage event: write, read, delete
  };

  for (let i = 0; i < s.requests; i++) {
    const payer = next() < c.top_payer_share ? 0 : Math.floor(next() * s.payers), t = pick();
    r.by_type[t]++;
    perPayer.set(payer, (perPayer.get(payer) || 0) + 1);
    const q = { id: `r${i}`, type: t, key: next() < c.repeat_share ? `${t}|hot${Math.floor(next() * s.hot_keys)}` : `${t}|u${i}` };
    deliver(q);
    if (next() < c.duplicate_rate) deliver(q);
  }
  ops.do_duration_gb_s = null;                      // depends on how long a ledger stays in memory: to be measured
  ops.bandwidth_gb = div(String(bytesKb), "1000000", 9);
  const charged = [...book.values()].reduce((a, b) => a + b, 0);
  return { ...r, charged, wrongly_charged: [...book].filter(([id, n]) => n !== 1 || !answered.has(id)).length + [...answered].filter((id) => !book.has(id)).length,
    top_payer_share: Math.max(...perPayer.values()) / s.requests, retry_amplification: r.source_calls_first ? ops.rpc_calls / r.source_calls_first : null, ops };
}

/** Operations of a sample scaled to a monthly volume: scaled first, rounded up last, so that a small use never becomes none. null stays null. */
export function monthlyUsage(sim, perMonth) {
  return Object.fromEntries(Object.entries(sim.ops).map(([k, v]) => {
    if (v === null) return [k, null];
    if (k === "bandwidth_gb") { const gb = div(mul(String(v), String(perMonth)), String(sim.requests), 6); return [k, cmp(gb, "0") === 0 && cmp(String(v), "0") > 0 ? "0.000001" : gb]; }
    const millionths = v > 0 ? Math.max(1, Math.round(v * 1e6)) : 0;
    const n = BigInt(millionths) * BigInt(perMonth), d = BigInt(sim.requests) * 1000000n;
    return [k, String((n + d - 1n) / d)];
  }));
}
/** The busiest customer's requests per second at `burst` times the average. One ledger object has to take them all. */
export const peakPayerPerSecond = (sim, perMonth, burst) => (perMonth / MONTH_S) * burst * sim.top_payer_share;

const amount = (s) => typeof s === "string" && /^\d+(\.\d+)?$/.test(s);
/** A real day that is not in the future. */
export function readOn(s) {
  const t = typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s && t <= Date.now();
}
/** Price of a meter (#793), or null when it is missing, negative or not a number, or its source or date is not usable. */
export function datedPrice(prices, meter) {
  const p = priceOf(prices, meter), from = prices.units?.[meter];
  if (!p || !amount(p.price) || !readOn(from.read_on) || !/^https:\/\/\S+$/.test(from.source_url)) return null;
  return p.round_up_to == null || (Number.isSafeInteger(p.round_up_to) && p.round_up_to > 0) ? p : null;
}

/**
 * List price of a month's platform usage. Usage billed in steps counts as full steps. Free allowances are left out: scoring
 * uses the same account, so the allowance may already be gone.
 */
export function requestCost(prices, usage, perMonth) {
  const unknown = [], lines = {};
  for (const m of PLATFORM_METERS) {
    const used = usage[m];
    if (used === "0") { lines[m] = "0"; continue; }
    const p = used == null ? null : datedPrice(prices, m);
    if (!p) { unknown.push(m); lines[m] = null; continue; }
    const step = p.round_up_to ? BigInt(p.round_up_to) : null, billed = step ? String(((BigInt(used) + step - 1n) / step) * step) : used;
    lines[m] = div(mul(billed, p.price), p.per, 12);
  }
  const known = sum(Object.values(lines).filter((v) => v !== null));
  return { known_usd: known, per_1000_requests_usd: div(mul(known, "1000"), String(perMonth), 9), lines, unknown, is_lower_bound: unknown.length > 0 };
}

// A business input counts once it names where and when it was read. A 0 must also say why.
const input = (v, name, missing, valid = () => true) => {
  const ok = v && typeof v === "object" && amount(v.value) && typeof v.source === "string" && v.source && readOn(v.read_on) && (cmp(v.value, "0") > 0 || (typeof v.why_zero === "string" && v.why_zero.trim())) && valid(v.value);
  if (!ok) missing.push(name);
  return ok ? v.value : "0";
};
const total = (missing, value) => (missing.length ? { usd: null, missing } : { usd: value(), missing });

/**
 * Managed provider against own hosts for one network. doc = { source_costs,
 * collection }. Collecting the history calls the source all day, also without a
 * customer: a provider charges for those calls, own hosts do not. Unknown inputs are named, and no winner is given
 * without both totals.
 */
export function compareSources({ source_costs: costs, collection }, callsPerMonth, months = [12, 36]) {
  const mm = [], mo = [], m = costs.managed || {}, o = costs.owned || {};
  const perMillion = input(m.usd_per_million_calls, "managed.usd_per_million_calls", mm), fee = add(input(m.usd_per_month, "managed.usd_per_month", mm), input(m.standby_usd_per_month, "managed.standby_usd_per_month", mm));
  const following = input(collection?.source_calls_per_month, "collection.source_calls_per_month", mm), backfill = input(collection?.backfill_source_calls, "collection.backfill_source_calls", mm);
  const usdFor = (calls) => div(mul(String(calls), perMillion), "1000000", 6);
  const v = Object.fromEntries(["hardware_usd_per_host", "hosts_with_redundancy", "hosting_and_network_usd_per_host_month", "operator_usd_per_month", "rebuild_usd_each", "rebuilds_per_year"].map((k) => [k, input(o[k], `owned.${k}`, mo, k === "hosts_with_redundancy" ? (n) => /^\d+$/.test(n) && cmp(n, "2") >= 0 : undefined)]));
  const once = mul(v.hardware_usd_per_host, v.hosts_with_redundancy);
  const running = add(add(mul(v.hosting_and_network_usd_per_host_month, v.hosts_with_redundancy), v.operator_usd_per_month), div(mul(v.rebuild_usd_each, v.rebuilds_per_year), "12", 6));
  const rows = months.map((n) => {
    const managed = total(mm, () => add(usdFor(backfill), mul(String(n), add(fee, usdFor(add(String(callsPerMonth), following))))));
    const owned = total(mo, () => add(once, mul(String(n), running)));
    const both = managed.usd !== null && owned.usd !== null;
    // Calls a month by customers at which both cost the same over n months.
    const gap = both ? sub(add(div(once, String(n), 6), running), add(add(fee, usdFor(following)), div(usdFor(backfill), String(n), 6))) : null;
    return { months: n, managed, owned, cheaper: !both ? null : cmp(managed.usd, owned.usd) === 0 ? "equal" : cmp(managed.usd, owned.usd) < 0 ? "managed" : "owned",
      break_even_calls_per_month: gap === null || cmp(perMillion, "0") === 0 ? null : cmp(gap, "0") <= 0 ? "0" : div(mul(gap, "1000000"), perMillion, 0) };
  });
  return rows;
}

/** Cost of keeping the data for `months`: what is there at the start plus each month's growth, all kept. */
export function storageCost(storage, prices, months) {
  const missing = [], v = Object.fromEntries(["raw_history_start", "raw_history_per_month", "index_start", "index_per_month"].map((k) => [k, input(storage?.[k], `storage_gb.${k}`, missing)]));
  const p = datedPrice(prices, "r2_storage_gb");
  if (!p) missing.push("price of r2_storage_gb");
  const n = BigInt(months), gbMonths = add(mul(String(n), add(v.raw_history_start, v.index_start)), mul(String((n * (n + 1n)) / 2n), add(v.raw_history_per_month, v.index_per_month)));
  return total(missing, () => mul(gbMonths, p.price));
}

/** Everything one network costs over `months` with one source, or the names of what is missing. */
export function fullCost({ doc, prices, usage, perMonth, months, source }) {
  const platform = requestCost(prices, usage, perMonth), missing = platform.unknown.map((u) => `price or measurement of ${u}`), b = doc.business_costs || {}, c = doc.collection || {};
  const monthly = sum([platform.known_usd, input(b.support_usd_per_month, "business.support_usd_per_month", missing), input(b.payment_usd_per_month, "business.payment_usd_per_month", missing), input(c.writes_usd_per_month, "collection.writes_usd_per_month", missing)]);
  const once = input(c.backfill_writes_usd, "collection.backfill_writes_usd", missing);
  const src = compareSources(doc, usage.rpc_calls, [months])[0][source], store = storageCost(doc.storage_gb, prices, months);
  missing.push(...src.missing, ...store.missing);
  return total(missing, () => sum([mul(String(months), monthly), once, src.usd, store.usd]));
}

/** What each changed assumption does to the cost of 1,000 requests, one at a time, from the warm cache. */
export function sensitivity(doc, prices, perMonth) {
  const run = (change) => {
    const d = structuredClone(doc); change?.(d);
    const sim = simulate(d, "warm_cache"), cost = requestCost(prices, monthlyUsage(sim, perMonth), perMonth);
    return { per_1000_requests_usd: cost.per_1000_requests_usd, source_calls_per_1000: (sim.ops.rpc_calls * 1000) / sim.requests, unknown: cost.unknown };
  };
  const warm = (k, v) => (d) => { d.conditions.warm_cache[k] = v; };
  // More of the heavy types, taken from the simple lookups.
  const shift = (to, by) => (d) => { d.request_types[to].share += by; d.request_types.simple_lookup.share -= by; };
  return [
    ["as assumed", null], ["no repeated requests", warm("repeat_share", 0)], ["90% repeated requests", warm("repeat_share", 0.9)], ["10% delivered twice", warm("duplicate_rate", 0.1)],
    ["30% of source calls throttled", warm("throttle_rate", 0.3)], ["twice as many log pages", shift("dense_log_page", 0.15)], ["ten times as many bulk jobs", shift("bulk_job", 0.009)],
  ].map(([name, change]) => ({ name, ...run(change) }));
}
