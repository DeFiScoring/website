// #247 adapter and #254 calibration worksheet. Both run on reproducible
// local samples: the real GET /api/protocols handler is driven offline,
// with a stubbed upstream, an in-memory KV and a fixed clock. No network,
// no third-party calls, no production data. The worksheet sets no objective.
import { REQUEST_FIELDS, validateRequestRecord } from "../validation/lib/ops-metrics.js";
import { toRequestRecord, adaptSamples } from "../validation/lib/ops-adapter.js";
import { calibrationWorksheet, worksheetMarkdown } from "../validation/lib/calibration-worksheet.js";
import { createHash } from "node:crypto";
const contentHash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

// Any real network call fails the suite: the samplers must stub fetch themselves.
let leaked = 0;
globalThis.fetch = async () => { leaked++; throw new Error("network disabled in this suite"); };
const { collectSamples, collectSeries } = await import("../validation/fixtures/ops-metrics/protocols-samples.mjs");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}

// ── adapter on the six scenarios ──
const { samples, upstream_calls } = await collectSamples();
const BUDGET = { stale_after_s: 3600 }; // fixture budget, pending baseline (#254)
const a = adaptSamples(samples, BUDGET);
const byId = Object.fromEntries(a.records.map((r) => [r.request_id, r]));
check("handler: cold fetch calls upstream once per catalog entry and once for the list; the warm and aged cache reads make no calls", upstream_calls[0] === 16 && upstream_calls[1] === 0 && upstream_calls[2] === 0, upstream_calls);
check("adapter: cold fetch → fresh, observed_at = fetched_at, served_at = body timestamp",
  byId["s1-cold"].data_state === "fresh" && byId["s1-cold"].observed_at === samples[0].body.timestamp, byId["s1-cold"]);
check("adapter: a cached read keeps the original observation time (age 600 s → fresh under a 3600 s budget)",
  byId["s2-warm"].observed_at === byId["s1-cold"].observed_at && byId["s2-warm"].data_state === "fresh");
check("adapter: a 3 h old cached catalog is stale under a 1 h budget, not fresh", byId["s3-aged"].data_state === "stale");
check("adapter: a catalog with a failed upstream lookup is partial", byId["s4-partial"].data_state === "partial" && samples[3].body.protocols.filter((p) => p.defillama == null).length === 2);
check("adapter: a legacy cache without fetched_at is a measurement gap (null), never fresh",
  byId["s5-legacy"].data_state === null && byId["s5-legacy"].observed_at === null && a.coverage.observation_time_missing === 1, byId["s5-legacy"]);
check("adapter: a 404 is failed", byId["s6-404"].data_state === "failed" && byId["s6-404"].http_status === 404);
check("adapter: every record has only the closed #247 fields (no addresses, users or IPs)",
  a.records.every((r) => validateRequestRecord(r).ok && Object.keys(r).every((k) => REQUEST_FIELDS.includes(k))) && !JSON.stringify(a.records).includes("0x"));
check("adapter: an endpoint with no mapping is reported unmapped, not guessed",
  toRequestRecord({ endpoint: "/api/score/x", http_status: 200, body: {} }, BUDGET).status === "unmapped");
check("adapter: the budget is an argument; the same sample under a 10-minute budget is stale",
  toRequestRecord(samples[1], { stale_after_s: 599 }).record.data_state === "stale");

// #580 (was a recorded limitation on #247): an upstream answer without `tvl` is now
// unknown — tvlUsd null with `missing: ["tvl"]` — and the adapter reports the catalog as partial.
{
  const env = { CACHE: { _m: new Map(), get: async function (k) { return this._m.get(k) ?? null; }, put: async function (k, v) { this._m.set(k, v); } } };
  const prev = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ chainTvls: {} }), { status: 200 });
  const { handleProtocols } = await import("../worker/handlers/protocols.js");
  const body = await (await handleProtocols(new Request("https://fixture.invalid/api/protocols"), env)).json();
  const { getRecommendations } = await import("../worker/lib/recommendations.js");
  const recs = await getRecommendations(env, {});
  globalThis.fetch = prev;
  const unknown = body.protocols.filter((p) => p.defillama && p.defillama.tvlUsd === null && JSON.stringify(p.defillama.missing) === '["tvl"]').length;
  const zeroed = body.protocols.filter((p) => p.defillama && p.defillama.tvlUsd === 0).length;
  check("missing upstream tvl is served as null with the input named, never as 0", unknown === 15 && zeroed === 0, { unknown, zeroed });
  check("adapter: a catalog with a missing required input is partial, not fresh",
    toRequestRecord({ request_id: "z", endpoint: "/api/protocols", http_status: 200, body }, BUDGET).record.data_state === "partial");
  const recRows = recs.recommendations || [];
  check("recommendations: unknown tvl stays null and no rationale claims a TVL figure",
    recRows.length > 0 && recRows.every((r) => r.tvlUsd === null && r.audits === null && !/TVL/.test(r.rationale)), recRows.slice(0, 2));
}
{
  const { tvlOrNull } = await import("../worker/lib/protocols.js");
  const cases = [[undefined, null], [null, null], ["", null], [true, null], [[], null], [[5], null], ["abc", null], [-1, null], [Infinity, null], [0, 0], ["0", 0], [1234.5, 1234.5], ["987", 987]];
  const bad = cases.filter(([v, want]) => tvlOrNull(v) !== want);
  check("tvlOrNull: observed 0 stays 0; absent, non-numeric, negative and non-finite are unknown", bad.length === 0, bad);
  const env = { CACHE: { _m: new Map(), get: async function (k) { return this._m.get(k) ?? null; }, put: async function (k, v) { this._m.set(k, v); } } };
  const prev = globalThis.fetch;
  globalThis.fetch = async () => Response.json(0);
  const { getCatalogWithMeta } = await import("../worker/lib/protocols.js");
  const { protocols } = await getCatalogWithMeta(env, { enrich: true });
  globalThis.fetch = prev;
  const ok = protocols.every((p) => p.defillama.tvlUsd === 0 && p.defillama.missing.length === 0);
  check("an observed upstream tvl of 0 is kept as 0 with nothing missing (adapter sees fresh)", ok &&
    toRequestRecord({ request_id: "z0", endpoint: "/api/protocols", http_status: 200, body: { success: true, enriched: true, protocols, fetched_at: new Date().toISOString(), timestamp: new Date().toISOString() } }, BUDGET).record.data_state === "fresh");
}

// ── calibration worksheet on the 48 h series ──
const s1 = await collectSeries(), s2 = await collectSeries();
const r1 = adaptSamples(s1.samples, BUDGET), r2 = adaptSamples(s2.samples, BUDGET);
check("series: reproducible (same seed → identical adapted records)", contentHash(r1.records) === contentHash(r2.records));
// #198: inside the hour, a protocol whose read failed is read again on its own; the others are not.
const reread = s1.samples.slice(1).reduce((n, x, i) => n + (x.body.cached ? s1.samples[i].body.protocols.filter((p) => p.defillama === null).length : 0), 0);
check("series: one request every 15 min for 48 h, one upstream cycle per hour plus one read per failed protocol", s1.samples.length === 192 && reread > 0 && s1.upstream_calls === 48 * 16 + reread, { n: s1.samples.length, up: s1.upstream_calls, reread });
const ws = calibrationWorksheet(r1.records, { window: s1.window, candidates: [600, 1800, 3600], min_samples: 100, source: "local_sample" });
const row = ws.rows[0];
check("worksheet: reports sample size, answered and gaps per class", ws.rows.length === 1 && row.sample_size === 192 && row.answered === 192 && row.measurement_gaps.no_observation_time === 0, row);
check("worksheet: data states sum to the sample", Object.values(row.data_states).reduce((x, y) => x + y, 0) === row.sample_size, row.data_states);
check("worksheet: the handler's 1 h cache bounds served age (max 2700 s at a 15-min cadence)", row.serve_latency_s.max === 2700 && row.serve_latency_s.median === 900, row.serve_latency_s);
check("worksheet: attainment is a sweep over candidates, with exact shares", JSON.stringify(row.attainment.map((x) => x.share)) === '["0.2500","0.7500","1.0000"]', row.attainment);
check("worksheet: no objective is set; status says pending owner decision", row.objective === null && row.objective_status === "pending_owner_decision");
const small = calibrationWorksheet(r1.records.slice(0, 20), { window: s1.window, candidates: [600], min_samples: 100, source: "local_sample" });
check("worksheet: below min_samples no rate is shown (baseline_in_progress)", small.rows[0].status === "baseline_in_progress" && small.rows[0].attainment[0].share === null);
check("worksheet: refuses without a stated source or min_samples",
  calibrationWorksheet([], { window: s1.window, candidates: [], min_samples: 10 }).reason === "source_not_stated" &&
  calibrationWorksheet([], { window: s1.window, candidates: [], source: "fixture" }).reason === "min_samples_not_set");
const narrow = calibrationWorksheet(r1.records, { window: { from: s1.window.from, to: "2026-12-01T23:59:59.999Z" }, candidates: [600], min_samples: 10, source: "local_sample" });
check("worksheet: records outside the window are counted, not used", narrow.records_in_window === 96 && narrow.records_outside_window === 96, narrow);
const gapWs = calibrationWorksheet(a.records, { window: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" }, candidates: [3600], min_samples: 1, source: "fixture" });
check("worksheet: gaps and failures count against attainment (unknown is not fresh)", gapWs.rows[0].attainment[0].within === 3 && gapWs.rows[0].attainment[0].of === 6, gapWs.rows[0].attainment);
const md = worksheetMarkdown(ws);
check("worksheet: markdown shows the same numbers and 'pending owner decision'", md.includes("| 192 | 192 | 0 |") && md.includes("144/192 = 0.7500") && md.includes("pending owner decision") && md.includes("local_sample"));
check("no network: the real fetch was never called", leaked === 0, leaked);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
