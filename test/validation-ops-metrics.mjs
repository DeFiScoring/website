// #247 operating-metric definitions computed from recorded-shape SYNTHETIC
// fixtures with hand-computed expected values. No target number is set here.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REQUEST_FIELDS, validateRequestRecord, latencyByClass, availabilityByEndpoint, costPerThousand, taskTime, scanTargets,
} from "../validation/lib/ops-metrics.js";
import { REQUESTS, RUN, PRICES, PROTOCOL, SESSIONS } from "../validation/fixtures/ops-metrics/fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- latency ---------------------------------------------------------------------
const lat = latencyByClass(REQUESTS);
const p = lat.find((x) => x.class === "protocol");
const w = lat.find((x) => x.class === "wallet");
check("latency is reported per class and dataset", lat.length === 2 && p.dataset === "tvl" && w.dataset === "balances");
check("serve latency is a distribution (median, p90, p99, max, n), not a mean",
  eq(p.serve_latency_s, { n: 10, median: 300, p90: 540, p99: 6000, max: 6000 }) && !("mean" in p.serve_latency_s), p.serve_latency_s);
check("ingest latency is measured separately (ingest - observation)", eq(p.ingest_latency_s, { n: 10, median: 30, p90: 30, p99: 30, max: 30 }), p.ingest_latency_s);
check("wallet latency distribution", eq(w.serve_latency_s, { n: 4, median: 20, p90: 40, p99: 40, max: 40 }), w.serve_latency_s);
check("a record without an observation time is a measurement gap: excluded and counted, not zero", p.measurement_gaps === 1 && p.serve_latency_s.n === 10);

// --- availability vs complete-and-fresh --------------------------------------------
const av = availabilityByEndpoint(REQUESTS);
const ap = av.find((x) => x.endpoint === "/api/protocol-score");
const aw = av.find((x) => x.endpoint === "/api/wallet-score");
check("availability counts successful responses (9/10)", ap.availability === "0.9000" && ap.measured === 10, ap);
check("degraded-but-200 responses are counted separately from fully fresh ones", ap.complete_fresh_share === "0.8000" && ap.counts.degraded.stale === 1 && ap.counts.errors === 1, ap);
check("wallet: 100% available but only 50% complete and fresh (2 partial)", aw.availability === "1.0000" && aw.complete_fresh_share === "0.5000" && aw.counts.degraded.partial === 2, aw);
check("a request with no recorded status is a gap, excluded from both shares", ap.measurement_gaps === 1);
check("a 2xx with no stated data state is never counted as fresh",
  availabilityByEndpoint([{ endpoint: "/x", http_status: 200, data_state: null }])[0].complete_fresh_share === "0.0000");

// --- cost per 1,000 scored assets ----------------------------------------------------
const cost = costPerThousand(RUN, PRICES);
check("cost per 1,000 scored assets reproduces the synthetic run to 6 dp (12.527000)", cost.status === "complete" && cost.total_usd === "3.131750" && cost.per_1000_usd === "12.527000", cost);
const byName = Object.fromEntries(cost.components.map((c) => [c.component, c.cost_usd]));
check("components listed separately: requests, compute, queue, database reads and writes, KV, external data",
  eq(byName, { cpu_ms: "0.150000", d1_rows_read: "0.008000", d1_rows_written: "0.100000", external_data_calls: "2.500000", kv_reads: "0.060000", queue_ops: "0.001250", requests: "0.312500" }), byName);
check("the result names its price source and capture date", cost.prices_source.startsWith("fixture:") && cost.prices_captured_at === "2026-12-01");
const noR2 = costPerThousand({ ...RUN, usage: { ...RUN.usage, r2_class_a: "10" } }, PRICES);
check("a used component without a price makes the total incomplete (null), never priced at zero",
  noR2.status === "incomplete" && noR2.per_1000_usd === null && noR2.components.some((c) => c.component === "r2_class_a" && c.status === "price_missing"));
check("prices without a source or capture date are refused", costPerThousand(RUN, { unit_prices: PRICES.unit_prices }).status === "refused");
check("no unit price is hard-coded in the module", !/price_usd:\s*"\d/.test(fs.readFileSync(path.join(root, "validation/lib/ops-metrics.js"), "utf8")));

// --- task time -----------------------------------------------------------------------
const tt = taskTime(PROTOCOL, SESSIONS);
const t1 = tt.tasks.find((x) => x.task === "find_rating_and_top_driver");
const t2 = tt.tasks.find((x) => x.task === "compare_two_peers");
const t3 = tt.tasks.find((x) => x.task === "reconstruct_dated_score");
check("task time: n, successes, success share, median and p90 of successes",
  t1.n === 5 && t1.succeeded === 4 && t1.success_share === "0.8000" && t1.median_s === 60 && t1.p90_s === 100 && t1.status === "baseline_complete", t1);
check("task time: below the planned sample the task is baseline_in_progress, with n shown",
  t2.n === 3 && t2.status === "baseline_in_progress" && t3.n === 0 && t3.median_s === null && t3.status === "baseline_in_progress");
check("task time: results carry the planned sample size and participant profile", tt.sample_size_planned === 5 && /analyst/.test(tt.participant_profile));
check("task time: a protocol written after the first session is refused",
  taskTime({ ...PROTOCOL, written_at: "2026-11-15T00:00:00.000Z" }, SESSIONS).status === "refused");

// --- no personal data ------------------------------------------------------------------
check("stored request record shape has no wallet/address/user/IP/account field", !REQUEST_FIELDS.some((f) => /wallet|address|user|email|ip|account/i.test(f)));
check("fixture records validate against the closed shape", REQUESTS.every((r) => validateRequestRecord(r).ok));
check("a record carrying a wallet address field is rejected", validateRequestRecord({ ...REQUESTS[0], wallet: "0xabc" }).reason === "unknown_fields");

// --- no numeric target without a baseline ----------------------------------------------
check("target scan flags unlinked targets", ["99.9% uptime", "Uptime target | 99.5%", "SLO: availability 99.95%", "scores updated within 5 minutes"].every((s) => scanTargets(s).length === 1));
check("target scan accepts a target linked to its baseline report",
  scanTargets("99.9% uptime [baseline: bl_2027_q1_worker]").length === 0 && scanTargets("Deliveries time out after 10 seconds.").length === 0);
// Repository copy: published pages plus docs/. Pre-existing unlinked targets are
// listed as KNOWN findings (reported on #247, not edited here); any new one fails.
const KNOWN = new Set(["docs/pricing-strategy.md:107", "docs/pricing-strategy.md:278", "docs/pricing-strategy.md:280"]);
const SKIP = new Set(["node_modules", "test", "validation", "worker", "migrations", "scripts", "_site", ".git", ".github", "vendor"]);
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f); else if (/\.(md|html)$/.test(e.name)) files.push(f);
  }
})(root);
const found = files.flatMap((f) => scanTargets(fs.readFileSync(f, "utf8"), { file: path.relative(root, f) }));
const fresh = found.filter((h) => !KNOWN.has(`${h.file}:${h.line}`));
check(`no new numeric service target without a linked baseline (${files.length} files scanned)`, fresh.length === 0, fresh);
console.log(`INFO  known unbaselined targets (reported, not failing): ${found.filter((h) => KNOWN.has(`${h.file}:${h.line}`)).map((h) => `${h.file}:${h.line} "${h.text}"`).join("; ") || "none"}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
