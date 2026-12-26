// 36-month pilot economics (#793, pilot #712).
//
//   node test/cost-model.mjs
//
// Offline. Synthetic usage profiles; prices only from the dated
// docs/architecture/load-prices.json. Unpriced units stay variables.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { add, cmp, mul, sum } from "../worker/lib/decimal.js";
import { METERED_UNITS, MONTHS, PROFILES, monthCost, projection, reconcile, storageWorkload, unitCost, usageAt } from "../worker/lib/cost-model.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));
const prices = read("docs/architecture/load-prices.json");
const doc = read("docs/architecture/pilot-cost-profiles.json");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const profile = (id) => doc.profiles.find((p) => p.id === id);
// A fully priced synthetic price sheet for arithmetic checks (never published as real).
const synthetic = {
  plan: { base_fee_usd_per_month: 5, read_on: "2026-12-16" },
  units: { worker_requests: { usd_per_million: 1, included_per_month: 1000000, source_url: "synthetic", read_on: "2026-12-16" } },
};
const simple = { id: "initial", monthly_growth: "0", usage: { worker_requests: "3000000" } };

check("four editable profiles: development, initial, medium, high", JSON.stringify(doc.profiles.map((p) => p.id)) === JSON.stringify(PROFILES));
check("the profile file holds synthetic usage only (no amount, account or bill fields)", !/(invoice|account_id|bill_)/i.test(JSON.stringify(doc)));

// ---- arithmetic: monthly, annual, three-year, credits ----
{
  const p = projection({ prices: synthetic, profile: simple });
  check("a month: base 5 + (3M − 1M included) × $1/M = 7", p.months[0].gross === "7" && p.months[0].net === "7", p.months[0]);
  check("annual sum is 12 × 7 = 84 and three-year total 252", p.years.every((y) => y.gross === "84") && p.total.gross === "252", p.years);
  check("36 months, reconciled", p.months.length === MONTHS && reconcile(p).length === 0, reconcile(p));
  const g = projection({ prices: synthetic, profile: simple, grant: { amount_usd: "50", expires_after_month: 12 } });
  check("a $50 grant covers 7 + 7 + … until spent: 7 months × 7 = 49, then 1 in month 8", g.months[6].credit === "7" && g.months[7].credit === "1" && g.months[8].credit === "0", g.months.slice(6, 9).map((m) => m.credit));
  check("gross − credit = net, monthly, yearly and in total", reconcile(g).length === 0 && g.total.net === "202" && g.total.credit === "50", g.total);
  const e = projection({ prices: synthetic, profile: simple, grant: { amount_usd: "500", expires_after_month: 3 } });
  check("a grant expires: nothing credited after month 3, the unused remainder is reported", e.months[3].credit === "0" && e.total.credit === "21" && e.grant.unused_at_expiry === "479", e.grant);
  const z = projection({ prices: synthetic, profile: { ...simple, usage: {} } });
  check("zero volume costs the base fee only (5 × 36 = 180), no negative or missing month", z.total.gross === "180" && z.months.every((m) => m.gross === "5"), z.total);
  const zc = projection({ prices: synthetic, profile: simple, grant: null });
  check("the zero-credit case has no credit anywhere", zc.total.credit === "0" && zc.grant === null);
  const delayed = projection({ prices: synthetic, profile: { ...simple, ramp_start_month: 7 } });
  check("a delayed ramp bills usage from month 7 only", delayed.months[5].gross === "5" && delayed.months[6].gross === "7", delayed.months.slice(5, 7).map((m) => m.gross));
  const grow = { ...simple, monthly_growth: "0.1", usage: { worker_requests: "1000000" } };
  check("growth compounds monthly on whole units", usageAt(grow, "worker_requests", 3) === "1210000" && usageAt(grow, "worker_requests", 1) === "1000000");
  const broken = structuredClone(g); broken.months[0].net = "6";
  check("a tampered month fails reconciliation", reconcile(broken).includes("months_net"));
  check("no float creeps in: every amount is a decimal string", g.months.every((m) => typeof m.gross === "string" && typeof m.net === "string"));
}

// ---- usage a profile does not state is unknown, not zero ----
{
  const all = Object.fromEntries(METERED_UNITS.map((u) => [u, "0"])), sheet = { plan: { base_fee_usd_per_month: "5", read_on: "2026-12-16" }, units: {} };
  const run = (usage, replay_usage) => projection({ prices: sheet, profile: { id: "initial", usage, replay_usage }, grant: null, fx: null });
  const stated = run(all), { r2_storage_gb: _gone, ...rest } = all, partial = run(rest);
  check("every meter stated as 0: the total is exact", !stated.total_is_lower_bound && stated.unstated_units.length === 0 && stated.months[0].lines.r2_storage_gb.cost === "0");
  check("a meter left out is named, its line is null and the total is a lower bound",
    partial.total_is_lower_bound && partial.months[0].gross_is_lower_bound && partial.unstated_units.join() === "r2_storage_gb" && partial.months[0].lines.r2_storage_gb.cost === null && reconcile(partial).length === 0, partial.unstated_units);
  check("a meter stated only as replay usage is stated", run(rest, { r2_storage_gb: "0" }).unstated_units.length === 0);
  check("the category that holds an unstated meter is a lower bound too, per month, year and total; the others are exact",
    [partial.months[0].categories, partial.years[0].categories, partial.total.categories].every((c) => c.storage.lower_bound && c.storage.unstated.join() === "r2_storage_gb" && !c.api.lower_bound && !c.platform.lower_bound), partial.total.categories);
  const feeless = [{ units: {} }, { plan: { base_fee_usd_per_month: 5 }, units: {} }, { plan: { read_on: "2026-12-16" }, units: {} }].map((prices) => projection({ prices, profile: { id: "initial", usage: all }, grant: null, fx: null }));
  check("a plan fee that is missing or undated is named and makes the total a lower bound; it is not $0", feeless.every((p) => p.total_is_lower_bound && p.unknown_units.join() === "plan_base_fee" && p.total.categories.platform.lower_bound && reconcile(p).length === 0), feeless[0].total);
  const free = projection({ prices: { plan: { base_fee_usd_per_month: 0, read_on: "2026-12-16" }, units: {} }, profile: { id: "initial", usage: all }, grant: null, fx: null });
  check("a stated fee of 0 is exact", !free.total_is_lower_bound && free.total.gross === "0");
  check("the committed profiles state no storage, CPU or log usage, and say so", PROFILES.every((id) => ["d1_storage_gb", "r2_storage_gb", "worker_cpu_ms", "logs_events"].every((u) => projection({ prices, profile: profile(id), grant: null, fx: null }).unstated_units.includes(u))));
}

// ---- per-unit meters (storage GB-month, transfer GB) ----
{
  const sheet = { units: { r2_storage_gb: { usd_per_unit: "0.015", included_per_month: 10, source_url: "synthetic", read_on: "2026-12-16" } } };
  const store = { id: "initial", monthly_growth: "0", usage: { r2_storage_gb: "110" } };
  const m = monthCost({ prices: sheet, profile: store, month: 1 });
  check("storage is priced per GB-month: (110 − 10 included) × $0.015 = 1.5 (not divided by a million)", m.lines.r2_storage_gb.cost === "1.5" && m.gross === "1.5", m.lines.r2_storage_gb);
  const part = { units: { r2_storage_gb: { usd_per_unit: "0.015", included_per_month: 0, source_url: "synthetic", read_on: "2026-12-16" } } };
  const small = (usage, monthly_growth = "0", month = 1) => monthCost({ prices: part, profile: { id: "initial", monthly_growth, usage: { r2_storage_gb: usage } }, month }).lines.r2_storage_gb;
  check("a fraction of a GB-month is billed: 0.9 × $0.015 = 0.0135, and it grows", small("0.9").cost === "0.0135" && small("0.9", "0.1", 2).usage === "0.99", [small("0.9"), small("0.9", "0.1", 2)]);
  check("a per-unit meter's unit cost is per unit: 100 GB × $0.015 = 1.5", unitCost(sheet, { r2_storage_gb: 100 }).usd === "1.5", unitCost(sheet, { r2_storage_gb: 100 }));
  const ambiguous = { units: { r2_storage_gb: { usd_per_million: "0.015", source_url: "synthetic", read_on: "2026-12-16" } } };
  const a = monthCost({ prices: ambiguous, profile: store, month: 1 });
  check("a storage meter given only usd_per_million is unpriced (lower bound), never silently ÷1e6", a.lines.r2_storage_gb.cost === null && a.unknown.includes("r2_storage_gb") && a.gross_is_lower_bound, a);
  check("operation meters still price per million", monthCost({ prices: synthetic, profile: simple, month: 1 }).lines.worker_requests.cost === "2");
}

// ---- currency ----
{
  const p = projection({ prices: synthetic, profile: simple, fx: { usd_chf: "0.9", read_on: "2026-12-16", source: "synthetic" } });
  check("USD/CHF applies a dated rate exactly", p.chf.rate === "0.9" && p.chf.gross === "226.8", p.chf);
  const q = projection({ prices: synthetic, profile: simple, fx: doc.fx });
  check("without a dated rate CHF is not computed (the committed file has none)", q.chf.rate === null && q.chf.reason === "no_dated_rate");
}

// ---- the real dated prices: unknowns stay variables ----
for (const id of PROFILES) {
  const p = projection({ prices, profile: profile(id), grant: null, fx: doc.fx });
  check(`${id}: reconciles, and unknown RPC fees are named, total marked a lower bound`,
    reconcile(p).length === 0 && p.total_is_lower_bound && p.unknown_units.join() === "rpc_calls", p.unknown_units);
}
{
  const m = monthCost({ prices, profile: profile("medium"), month: 1 });
  check("an unpriced line has cost null, never 0", m.lines.rpc_calls.cost === null && m.lines.worker_requests.cost !== null);
  const publicRates = monthCost({ prices, month: 1, profile: { id: "medium", usage: {
    do_requests: "1500000", do_duration_gb_s: "400001", queue_operations: "2000000",
    r2_class_a: "2000000", r2_class_b: "11000000",
  } } });
  check("dated monthly rates apply account allowances and round Durable Objects overages to full billable units",
    publicRates.lines.do_requests.cost === "0.15" && publicRates.lines.do_duration_gb_s.cost === "12.5" &&
    publicRates.lines.queue_operations.cost === "0.4" && publicRates.lines.r2_class_a.cost === "4.5" &&
    publicRates.lines.r2_class_b.cost === "0.36", publicRates.lines);
  const gr = projection({ prices, profile: profile("initial"), grant: doc.cases.grant_example });
  check("the synthetic grant example reconciles against dated prices", reconcile(gr).length === 0);
  const ceiling = String(prices.ceiling.approved_monthly_usd);
  const dev = projection({ prices, profile: profile("development") });
  check("the development profile's known monthly cost is compared with the approved ceiling (lower bound only)",
    dev.months.every((x) => cmp(x.gross, ceiling) <= 0) && dev.total_is_lower_bound);
}

// ---- unit costs ----
{
  const u = Object.fromEntries(Object.entries(doc.unit_vectors).map(([k, v]) => [k, unitCost(prices, v)]));
  check("four unit costs are defined: 1,000 wallet scores, protocol assessment, monitored wallet-month, Pro report",
    ["wallet_scores_1000", "protocol_assessment", "monitored_wallet_month", "pro_report"].every((k) => k in u));
  check("a unit using an unpriced meter is unknown, with its known part and the unknown units", u.wallet_scores_1000.status === "unknown" && u.wallet_scores_1000.unknown_units.includes("rpc_calls"), u.wallet_scores_1000);
  const priced = unitCost(synthetic, { worker_requests: 2_000_000 });
  check("a fully priced unit is exact (2M requests at $1/M = 2)", priced.status === "priced" && cmp(priced.usd, "2") === 0, priced);
}

// ---- storage comparison counts ----
{
  for (const rows of [10_000, 100_000, 1_000_000]) {
    const w = storageWorkload({ rows, rowBytes: 200, partitionRows: 10_000, queryRows: 1_000 });
    const again = storageWorkload({ rows, rowBytes: 200, partitionRows: 10_000, queryRows: 1_000 });
    check(`input ${rows} rows: counts are repeatable and the bounded query touches at most 2 partitions`,
      JSON.stringify(w) === JSON.stringify(again) && w.r2_partitioned.objects_read <= 2 && w.d1_projection.rows_read === 1_000, w);
  }
  check("measurements at each scale are not_measured until the isolated run (#80/#203)",
    Object.values(doc.measurements).every((v) => PROFILES.every((p) => v[p] === "not_measured")));
  check("pause and shard thresholds are proposals with a rollback condition", doc.thresholds.status === "proposed" && doc.thresholds.rollback_when.length > 0);
}

// ---- impossible inputs ----
{
  const plan = { plan: prices.plan, units: { rpc_calls: { usd_per_million: "1", read_on: "2026-01-01", source_url: "https://example.com" } } };
  const run = (o) => { try { return projection({ prices: plan, profile: { id: "initial", usage: {}, ...o.profile }, grant: o.grant }); } catch (e) { return String(e.message); } };
  const spent = run({ grant: { amount_usd: "100", expires_after_month: 0 } });
  check("a grant that expired before month 1 gives no credit and is reported unused", spent.total?.credit === "0" && spent.grant.unused_at_expiry === "100", spent.grant ?? spent);
  check("negative usage is refused, also where replay usage would cancel it", run({ profile: { usage: { rpc_calls: "-5000000" }, replay_usage: { rpc_calls: "5000000" } } }) === "negative_usage:rpc_calls" && run({ profile: { replay_usage: { rpc_calls: "-1" } } }) === "negative_usage:rpc_calls");
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
