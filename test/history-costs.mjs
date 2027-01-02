// Cost harness and rollout gates of the Chain History API (#1884).
//
//   node test/history-costs.mjs
//
// Offline. Synthetic traffic and synthetic prices; none is a quote or a decision.
import fs from "node:fs";
import * as M from "../scripts/history-costs/model.mjs";
import * as G from "../scripts/history-costs/gates.mjs";
import { PRICE_FILE, PROFILE_FILE, REPORT_FILE, renderReport } from "../scripts/history-costs/run.mjs";

const results = [];
function check(name, cond, detail) { results.push(!!cond); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`); }
const doc = JSON.parse(fs.readFileSync(PROFILE_FILE, "utf8")), prices = JSON.parse(fs.readFileSync(PRICE_FILE, "utf8"));
const change = (f) => { const d = structuredClone(doc); f(d); return d; };
const sims = Object.fromEntries(M.CONDITIONS.map((c) => [c, M.simulate(doc, c)]));
const { cold_cache: cold, warm_cache: warm, one_large_payer: large, duplicate_deliveries: twice, upstream_throttled: slow, on_standby: standby } = sims;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- committed files ----
check("the profile is valid", M.profileProblems(doc).length === 0, M.profileProblems(doc));
check("the report is current", fs.readFileSync(REPORT_FILE, "utf8") === renderReport(doc, prices));
check("no source, collection, storage or business cost is filled in", [doc.source_costs.managed, doc.source_costs.owned, doc.collection, doc.storage_gb, doc.business_costs].every((o) => Object.values(o).every((v) => v === null)) && doc.accepted_margin === null);
check("every platform price used has a source and a date", M.PLATFORM_METERS.every((m) => !prices.units[m] || (prices.units[m].read_on && prices.units[m].source_url)));

// ---- repeatable traffic ----
check("the same seed gives the same counts", M.CONDITIONS.every((c) => same(M.simulate(doc, c), sims[c])));
check("another seed gives others", !same(M.simulate(change((d) => { d.sample.seed = 7; }), "warm_cache"), warm));
check("every request is answered or failed, in every condition", Object.values(sims).every((s) => s.answered + s.failed === s.requests));
check("the mix is close to the stated shares", M.TYPES.every((t) => Math.abs(cold.by_type[t] / cold.requests - doc.request_types[t].share) < 0.015), cold.by_type);
check("a cold cache has no hit, a warm one has many and calls the source less", cold.cache_hits === 0 && warm.cache_hits > 0.5 * warm.requests && warm.ops.rpc_calls < cold.ops.rpc_calls / 2);
check("one large customer is seen as one", large.top_payer_share > 0.75 && warm.top_payer_share < 0.1);
check("its peak rate follows volume, burst and share", Math.abs(M.peakPayerPerSecond({ top_payer_share: 0.5 }, 2592000, 2) - 1) < 1e-9);
check("retries appear only when the source is throttled", slow.retry_amplification > 1.3 && [cold, warm, large, twice, standby].every((s) => s.retry_amplification === 1), slow.retry_amplification);
check("a source that never answers: all fail after the last attempt, nothing is charged", (() => { const s = M.simulate(change((d) => { d.conditions.upstream_throttled.throttle_rate = 1; }), "upstream_throttled", { type: "simple_lookup" }); return s.answered === 0 && s.charged === 0 && s.ops.rpc_calls === s.requests * doc.sample.max_attempts && s.ops.queue_operations === 0; })());
check("on standby every source call goes there", standby.standby_calls === standby.ops.rpc_calls && warm.standby_calls === 0);

// ---- charges ----
check("charged exactly once for each answered request, in every condition", Object.values(sims).every((s) => s.charged === s.answered && s.wrongly_charged === 0));
check("a repeated delivery costs a request, and no source call, charge or usage event", twice.duplicates > 1500 && twice.ops.worker_requests === twice.requests + twice.duplicates && twice.charged === twice.requests && twice.ops.queue_operations === 3 * twice.answered);
check("a failed request is not charged", slow.failed > 0 && slow.charged === slow.requests - slow.failed);
for (const [name, settle] of [["charges twice", (b, id) => b.set(id, 2)], ["forgets every tenth", (b, id) => { if (!id.endsWith("0")) b.set(id, 1); }], ["charges a stranger", (b, id) => b.set("x" + id, 1)]])
  check(`a ledger that ${name} is noticed`, M.simulate(doc, "warm_cache", { settle }).wrongly_charged > 0);

check("each charge and each release writes ledger rows, and their missing price is named", slow.ops.do_rows_written === 11 * slow.answered + 13 * slow.failed && M.requestCost(prices, M.monthlyUsage(slow, 1000000), 1000000).unknown.includes("do_rows_written"));

// ---- scaling and prices ----
check("usage grows with the volume", doc.volumes_per_month.every((v) => M.monthlyUsage(warm, v).worker_requests === String(v)));
check("a part of an operation is rounded up", M.monthlyUsage({ requests: 3, ops: { kv_reads: 1 } }, 10).kv_reads === "4");
check("a very small use is scaled first and never becomes none", M.monthlyUsage({ requests: 20000, ops: { batch_compute_s: 0.18 } }, 100000000).batch_compute_s === "900" && M.monthlyUsage({ requests: 20000, ops: { batch_compute_s: 1e-9, bandwidth_gb: "0.000000001" } }, 1).batch_compute_s === "1" && M.monthlyUsage({ requests: 20000, ops: { bandwidth_gb: "0.000000001" } }, 1).bandwidth_gb === "0.000001" && M.monthlyUsage({ requests: 20000, ops: { batch_compute_s: 0 } }, 1e8).batch_compute_s === "0");
check("so its missing price is still named", M.requestCost(prices, M.monthlyUsage({ requests: 20000, ops: { ...warm.ops, batch_compute_s: 0.18 } }, 100000000), 100000000).unknown.includes("batch_compute_s"));
check("what was not measured stays unmeasured", M.monthlyUsage(warm, 1000000).do_duration_gb_s === null);
const sheet = (units) => ({ units: Object.fromEntries(Object.entries(units).map(([k, v]) => [k, { usd_per_million: v, read_on: "2027-01-01", source_url: "https://prices.example/" }])) });
{
  const use = { worker_requests: "2000000", kv_reads: "1000000" }, rest = Object.fromEntries(M.PLATFORM_METERS.filter((m) => !(m in use)).map((m) => [m, "0"]));
  const full = M.requestCost(sheet({ worker_requests: 0.3, kv_reads: 0.5 }), { ...rest, ...use }, 2000000);
  check("hand-checked: 2M × 0.30 + 1M × 0.50 = 1.10, or 0.00055 per 1,000", full.known_usd === "1.1" && full.per_1000_requests_usd === "0.00055" && !full.is_lower_bound, full);
  const part = M.requestCost(sheet({ worker_requests: 0.3 }), { ...rest, ...use }, 2000000);
  check("a missing price makes a lower bound and is named", part.known_usd === "0.6" && part.is_lower_bound && part.unknown.join() === "kv_reads", part);
  const undated = sheet({ worker_requests: 0.3, kv_reads: 0.5 }); delete undated.units.kv_reads.read_on;
  check("a price without a date does not count", M.requestCost(undated, { ...rest, ...use }, 2000000).unknown.join() === "kv_reads");
  check("usage nobody measured is unknown too", M.requestCost(sheet({ kv_reads: 0.5 }), { ...rest, worker_requests: "0", kv_reads: null }, 1).unknown.join() === "kv_reads");
  for (const [name, bad] of [["below 0", { usd_per_million: -1 }], ["of text", { usd_per_million: "cheap" }], ["with the date 'tbd'", { read_on: "tbd" }], ["with a day that does not exist", { read_on: "2026-02-30" }], ["read in the future", { read_on: "2999-01-01" }], ["without a link", { source_url: "a colleague" }]]) {
    const s = sheet({ worker_requests: 0.3, kv_reads: 0.5 }); Object.assign(s.units.kv_reads, bad); const c = M.requestCost(s, { ...rest, ...use }, 2000000);
    check(`a price ${name} does not count and is named`, c.known_usd === "0.6" && c.unknown.join() === "kv_reads", c);
  }
  const steps = sheet({ do_requests: 1 }); steps.units.do_requests.round_up_to = 1000000;
  check("usage billed in steps counts as full steps", M.requestCost(steps, { ...rest, do_requests: "1000001" }, 1).known_usd === "2" && M.requestCost(steps, { ...rest, do_requests: "1000000" }, 1).known_usd === "1" && M.requestCost(steps, { ...rest, do_requests: "0" }, 1).known_usd === "0");
  const allowance = sheet({ worker_requests: 0.3 }); allowance.units.worker_requests.included_per_month = 10000000;
  check("free allowances are not used up again", M.requestCost(allowance, { ...rest, worker_requests: "1000000" }, 1000000).known_usd === "0.3");
}
check("today's result is a lower bound with the missing prices named", (() => { const c = M.requestCost(prices, M.monthlyUsage(warm, 1000000), 1000000); return c.is_lower_bound && ["worker_cpu_ms", "do_duration_gb_s", "bandwidth_gb"].every((u) => c.unknown.includes(u)); })());

// ---- managed or owned ----
const v = (value) => ({ value, source: "synthetic", read_on: "2027-01-01" });
const costs = { collection: { source_calls_per_month: v("10000000"), backfill_source_calls: v("120000000"), writes_usd_per_month: v("4"), backfill_writes_usd: v("30") }, source_costs: { managed: { usd_per_million_calls: v("10"), usd_per_month: v("100"), standby_usd_per_month: v("50") },
  owned: { hardware_usd_per_host: v("6000"), hosts_with_redundancy: v("2"), hosting_and_network_usd_per_host_month: v("200"), operator_usd_per_month: v("300"), rebuild_usd_each: v("600"), rebuilds_per_year: v("2") } } };
{
  const [y1, y3] = M.compareSources(costs, 50000000);
  // Managed 150 + (50 + 10 collecting) × 10 = 750 a month, and 120 × 10 = 1,200 once for the backfill. Owned 12,000 once, then 400 + 300 + 100 = 800 a month.
  check("hand-checked over 12 months: 10,200 and 21,600", y1.managed.usd === "10200" && y1.owned.usd === "21600" && y1.cheaper === "managed", y1);
  check("hand-checked over 36 months: 28,200 and 40,800", y3.managed.usd === "28200" && y3.owned.usd === "40800", y3);
  check("break-even: 145 million calls a month over one year", y1.break_even_calls_per_month === "145000000", y1);
  const at = M.compareSources(costs, 145000000)[0];
  check("at the break-even both cost the same", at.managed.usd === at.owned.usd && at.cheaper === "equal", at);
  check("above it own hosts are cheaper", M.compareSources(costs, 200000000)[0].cheaper === "owned");
  for (const [side, key] of [["managed", "usd_per_million_calls"], ["owned", "rebuilds_per_year"], ["owned", "hosts_with_redundancy"]]) for (const [name, bad] of [["missing", null], ["without a source", { value: "1", read_on: "2027-01-01" }], ["without a date", { value: "1", source: "x" }], ["a bare number", 5], ["0 without a reason", v("0")], ["with the date 2099-99-99", { ...v("3"), read_on: "2099-99-99" }], ["negative", v("-1")]]) {
    const d = structuredClone(costs); d.source_costs[side][key] = bad; const r = M.compareSources(d, 1)[0];
    check(`${side}.${key} ${name}: no total, no winner, no break-even`, r[side].usd === null && r[side].missing.join() === `${side}.${key}` && r.cheaper === null && r.break_even_calls_per_month === null, r);
  }
}
for (const hosts of ["0", "1", "2.5"]) check(`own hosts with ${hosts} of them: no total`, M.compareSources({ ...costs, source_costs: { ...costs.source_costs, owned: { ...costs.source_costs.owned, hosts_with_redundancy: { ...v(hosts), why_zero: "rented" } } } }, 1)[0].owned.usd === null);
check("a 0 with a reason counts", M.compareSources({ ...costs, source_costs: { ...costs.source_costs, owned: { ...costs.source_costs.owned, hardware_usd_per_host: { ...v("0"), why_zero: "rented" } } } }, 1)[0].owned.usd === "9600");
for (const k of ["source_calls_per_month", "backfill_source_calls"]) check(`without collection.${k} a provider has no total and nobody wins`, (() => { const r = M.compareSources({ ...costs, collection: { ...costs.collection, [k]: null } }, 1)[0]; return r.managed.usd === null && r.managed.missing.join() === `collection.${k}` && r.owned.usd !== null && r.cheaper === null; })());
{
  const stored = { raw_history_start: v("1000"), raw_history_per_month: v("10"), index_start: v("100"), index_per_month: v("5") };
  const p = { units: { r2_storage_gb: { usd_per_unit: "0.01", read_on: "2027-01-01", source_url: "https://prices.example/" } } };
  // 12 × 1,100 + 15 × 78 = 14,370 GB-months.
  check("hand-checked storage with growth: 143.70 in the first year", M.storageCost(stored, p, 12).usd === "143.7", M.storageCost(stored, p, 12));
  check("storage without sizes or a price is unknown", M.storageCost(doc.storage_gb, prices, 12).usd === null && M.storageCost(stored, { units: {} }, 12).missing.join() === "price of r2_storage_gb");
  const all = { units: { ...sheet(Object.fromEntries(M.PLATFORM_METERS.map((m) => [m, 0]))).units, ...p.units, bandwidth_gb: { ...p.units.r2_storage_gb, usd_per_unit: "0" }, worker_requests: sheet({ worker_requests: 1 }).units.worker_requests } };
  const d = { ...costs, storage_gb: stored, business_costs: { support_usd_per_month: v("20"), payment_usd_per_month: v("3") } };
  const usage = { ...M.monthlyUsage(warm, 1000000), do_duration_gb_s: "0", rpc_calls: "50000000" };
  // 12 × (1 + 20 + 3 + 4 collecting) + 30 once + 10,200 + 143.70
  check("hand-checked full cost: 10,709.70", M.fullCost({ doc: d, prices: all, usage, perMonth: 1000000, months: 12, source: "managed" }).usd === "10709.7", M.fullCost({ doc: d, prices: all, usage, perMonth: 1000000, months: 12, source: "managed" }));
  for (const k of ["writes_usd_per_month", "backfill_writes_usd"]) check(`without collection.${k} there is no full cost`, (() => { const f = M.fullCost({ doc: { ...d, collection: { ...d.collection, [k]: null } }, prices: all, usage, perMonth: 1000000, months: 12, source: "owned" }); return f.usd === null && f.missing.join() === `collection.${k}`; })());
  check("today's full cost is unknown, with names", (() => { const f = M.fullCost({ doc, prices, usage: M.monthlyUsage(warm, 1000000), perMonth: 1000000, months: 12, source: "owned" }); return f.usd === null && ["writes_usd_per_month", "backfill_writes_usd"].every((k) => f.missing.includes(`collection.${k}`)) && f.missing.includes("owned.hardware_usd_per_host") && f.missing.includes("business.support_usd_per_month"); })());
}
{
  const s = Object.fromEntries(M.sensitivity(doc, prices, 10000000).map((r) => [r.name, r]));
  check("sensitivity: fewer repeats and more bulk jobs cost more, more repeats cost less", Number(s["no repeated requests"].per_1000_requests_usd) > Number(s["as assumed"].per_1000_requests_usd) && Number(s["ten times as many bulk jobs"].per_1000_requests_usd) > Number(s["as assumed"].per_1000_requests_usd) && Number(s["90% repeated requests"].per_1000_requests_usd) < Number(s["as assumed"].per_1000_requests_usd));
  check("sensitivity: throttling shows in the source calls", s["30% of source calls throttled"].source_calls_per_1000 > 1.3 * s["as assumed"].source_calls_per_1000);
}
for (const [name, f] of [["shares above 1", (d) => { d.request_types.simple_lookup.share = 0.9; }], ["a negative count", (d) => { d.request_types.bulk_job.r2_reads = -1; }], ["a rate above 1", (d) => { d.conditions.warm_cache.throttle_rate = 2; }], ["a condition missing", (d) => { delete d.conditions.on_standby; }], ["no seed", (d) => { delete d.sample.seed; }], ["no ledger rows", (d) => { delete d.ledger_rows_written; }], ["no attempts", (d) => { d.sample.max_attempts = 0; }]])
  check(`invalid profile (${name}) is refused`, M.profileProblems(change(f)).length > 0 && (() => { try { M.simulate(change(f), "warm_cache"); return false; } catch { return true; } })());

// ---- gates ----
const good = { kind: "test_service", results: Object.fromEntries(G.GATES.map((g) => [g.id, { value: g.yes ? true : g.at_least ?? 0, samples: 5000 }])) };
const withResult = (id, r, kind = "test_service") => ({ kind, results: { ...good.results, [id]: r } });
check("complete evidence from a test service passes every gate", Object.values(G.gateReport(good)).every((x) => x === "passed"), G.gateReport(good));
check("the same figures from fixtures pass none", Object.values(G.gateReport({ ...good, kind: "fixture" })).every((x) => x === "fixture_only"));
check("no evidence: nothing is measured", Object.values(G.gateReport(null)).every((x) => x === "not_measured"));
for (const g of G.GATES) {
  const bad = g.yes ? false : g.at_least !== undefined ? g.at_least - 0.1 : g.at_most + 1, edge = g.yes ? true : g.at_least ?? g.at_most;
  check(`${g.id}: the limit itself passes, just past it fails`, G.gateResult(g, withResult(g.id, { value: edge, samples: 5000 })) === "passed" && G.gateResult(g, withResult(g.id, { value: bad, samples: 5000 })) === "failed");
}
const p95 = G.GATES.find((g) => g.id === "p95_cached_lookup_ms");
check("a limit needs enough samples; text, NaN and null are no measurement", G.gateResult(p95, withResult(p95.id, { value: 10, samples: 999 })) === "too_few_samples" && G.gateResult(p95, withResult(p95.id, { value: 10 })) === "too_few_samples" && ["10", NaN, null].every((value) => G.gateResult(p95, withResult(p95.id, { value, samples: 5000 })) === "not_measured"));

// ---- stages ----
const ok = { by: "role:test-owner", on: "2027-01-01", reference: "#1884" };
const row = (stage, over = {}) => ({ stage, approvals: Object.fromEntries(G.STAGES.map((s) => [s, ok])), evidence: good, ...Object.fromEntries(G.ROW_FIELDS.map((f) => [f, "x"])), ...over });
check("with approval, evidence and fields each next step is allowed", G.STAGES.slice(1).every((s, i) => G.stageDecision(row(G.STAGES[i]), s).allowed));
check("a step cannot be skipped, repeated or taken back here", ["ten_percent", "test_service", "fixture_baseline"].every((s) => G.stageDecision(row("test_service"), s).reason === "one_step_at_a_time"));
check("approval of one step is not approval of the next", G.stageDecision(row("one_percent", { approvals: { one_percent: ok } }), "ten_percent").reason === "not_approved");
check("an approval needs a role, a date and a reference", ["by", "on", "reference"].every((k) => G.stageDecision(row("one_percent", { approvals: { ten_percent: { ...ok, [k]: "" } } }), "ten_percent").reason === "not_approved"));
check("the test service may start without evidence, the shadow may not", G.stageDecision(row("fixture_baseline", { evidence: null }), "test_service").allowed && G.stageDecision(row("test_service", { evidence: null }), "internal_shadow").reason === "gates_open");
check("one failed gate stops the next step", same(G.stageDecision(row("ten_percent", { evidence: withResult("accounting_variance", { value: 1, samples: 5000 }) }), "expansion").detail, ["accounting_variance"]));
for (const f of G.ROW_FIELDS) check(`no customer stage without ${f}`, G.stageDecision(row("internal_shadow", { [f]: null }), "invited_capped_pilot").reason === "fields_missing");

// ---- stop ----
const calm = Object.fromEntries(G.STOP_SIGNALS.map((s) => [s, false]));
check("all signals good: the chain may stay on", G.stopReasons(calm).length === 0);
for (const s of G.STOP_SIGNALS) check(`${s}: stop, also when the signal is missing`, same(G.stopReasons({ ...calm, [s]: true }), [s]) && same(G.stopReasons({ ...calm, [s]: undefined }), [s]));
check("no signals at all: stop for every reason", G.stopReasons(null).length === G.STOP_SIGNALS.length);

// ---- template ----
const template = JSON.parse(fs.readFileSync(new URL("../docs/architecture/history-evidence-template.json", import.meta.url), "utf8"));
check("the template has one row per chain and method group", same(template.rows.map((r) => `${r.chain}|${r.method_group}`), doc.networks.flatMap((c) => M.TYPES.map((t) => `${c}|${t}`))));
check("nothing in it is approved, measured or filled in, so no row can move", template.rows.every((r) => r.stage === "fixture_baseline" && same(r.approvals, {}) && same(r.evidence.results, {}) && G.ROW_FIELDS.every((f) => r[f] === null) && !G.stageDecision(r, "test_service").allowed));

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
