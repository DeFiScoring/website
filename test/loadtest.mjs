/* Offline capacity/cost baseline (#203). Runs the replay driver against
 * synthetic datasets only: no network, no bindings, no prices invented.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RUN_STATE, LIMIT_STATUS, stripJsonc, productionIdentifiers, guardTarget, costModel, run,
} from "../scripts/loadtest/driver.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/* ---------- JSONC parsing ---------- */
const jsonc = `{
  // comment with "quotes" and /* marker
  "routes": [{ "pattern": "example.test/*", "zone_name": "example.test" }], /* block */
  "url": "https://a.test//x", // trailing
  "list": [1, 2,],
}`;
let parsed = null;
try { parsed = JSON.parse(stripJsonc(jsonc)); } catch (e) { parsed = String(e); }
check("stripJsonc keeps '/*' and '//' inside strings", parsed?.routes?.[0]?.pattern === "example.test/*" && parsed.url === "https://a.test//x", parsed);
check("stripJsonc drops trailing commas", Array.isArray(parsed?.list) && parsed.list.length === 2, parsed);

/* ---------- production guard ---------- */
const prod = productionIdentifiers();
check("production identifiers read from wrangler.jsonc", prod.worker && prod.hosts.length > 0 && prod.ids.length > 0, prod);
const refused = (t) => guardTarget(t, prod).ok === false;
const reason = (t) => guardTarget(t, prod).reason || "";
for (const h of prod.hosts) check(`guard refuses production host ${h} as production`, reason({ mode: "live", base_url: `https://${h}/` }).startsWith("production_host:"));
check("guard refuses a subdomain of a production host", reason({ mode: "live", base_url: `https://api.${prod.hosts[0]}/x` }).startsWith("production_host:"));
check("guard refuses the production workers.dev name", reason({ mode: "live", base_url: `https://${prod.worker}.someone.workers.dev/` }).startsWith("production_workers_dev:"));
for (const id of prod.ids) check(`guard refuses production binding ${id.slice(0, 8)}…`, reason({ mode: "live", base_url: "http://localhost:8787", bindings: [id] }).startsWith("production_binding:"));
check("guard allows localhost with no production bindings", guardTarget({ mode: "live", base_url: "http://localhost:8787", bindings: ["local-only"] }, prod).ok === true);
check("guard refuses any other live host (no isolated env, #80)", /live_mode_not_available/.test(guardTarget({ mode: "live", base_url: "https://staging.example.test" }, prod).reason || ""));
check("guard refuses a malformed base_url", refused({ mode: "live", base_url: "not a url" }));
check("guard allows the offline replay baseline", guardTarget({ mode: "replay-baseline" }, prod).ok === true);
const invalid = await run({ mode: "live", base_url: `https://${prod.hosts[0]}/` });
check("run() against production is INVALID and does no work", invalid.state === RUN_STATE.INVALID && !invalid.workloads, invalid);

/* ---------- baseline run ---------- */
const a = await run({ mode: "replay-baseline" });
const b = await run({ mode: "replay-baseline" });
check("baseline completes", a.state === RUN_STATE.COMPLETED, a.state);
check("baseline is deterministic (two runs byte-identical)", JSON.stringify(a) === JSON.stringify(b));
check("no third-party requests", a.requests.third_party === 0 && a.requests.total > 0, a.requests);
const w = a.workloads;
check("ingestion: one subrequest per subject at every cohort size", w.ingestion.every((x) => x.subrequests === x.cohort && x.subrequests_per_subject === 1), w.ingestion);
check("ingestion: every cohort promoted, no unmatched requests", w.ingestion.every((x) => x.cohort_promoted && x.unmatched === 0), w.ingestion);
check("backfill rerun writes nothing (idempotent)", w.backfill.rerun_rows_written === 0 && w.backfill.rows_written === w.backfill.days * w.backfill.cohort, w.backfill);
check("cold cache rebuilds identically from D1", w.cache_cold.rebuilt_identical === true, w.cache_cold);
check("public reads are served from KV, not D1", w.public_reads.d1_reads_per_1000 <= 1 && w.public_reads.served_fresh === w.public_reads.reads, w.public_reads);
check("failure: no fabricated values", w.failure.fabricated_values === 0, w.failure);
check("failure: strict crawl abandoned below min coverage", w.failure.strict_crawl_state === "abandoned" && w.failure.strict_crawl_reason === "below_min_coverage", w.failure);
check("failure: last complete cohort still served, marked stale", w.failure.served_unchanged === true && w.failure.served_view === "stale", w.failure);

check("partial outage: no fabricated values, last complete cohort still served", w.outage_partial.fabricated_values === 0 && w.outage_partial.served_unchanged === true && w.outage_partial.strict_crawl_state === "abandoned", w.outage_partial);

/* ---------- limits and cost ---------- */
const statuses = new Set(Object.values(LIMIT_STATUS));
check("every limit row has a known status", a.limits.every((l) => statuses.has(l.status)), a.limits);
check("no limit claimed as measured in offline mode", a.limits.every((l) => l.status !== LIMIT_STATUS.MEASURED && l.status !== LIMIT_STATUS.REACHED), a.limits);
check("not_exercised limits carry no value", a.limits.filter((l) => l.status === LIMIT_STATUS.NOT_EXERCISED).every((l) => l.value == null), a.limits);
const dpPath = path.join(root, "docs/architecture/data-plane.json");
if (fs.existsSync(dpPath)) {
  const dpIds = new Set(JSON.parse(fs.readFileSync(dpPath, "utf8")).limits.map((l) => l.id));
  const missing = a.limits.filter((l) => l.data_plane_id && !dpIds.has(l.data_plane_id)).map((l) => l.data_plane_id);
  check("every limit maps to a #193 data-plane limit id", missing.length === 0, missing);
} else {
  console.log("SKIP  limit ids vs docs/architecture/data-plane.json (#193, PR #341 not merged)");
}
const prices = JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/load-prices.json"), "utf8")).units;
check("committed price table has no unsourced numbers", Object.values(prices).every((p) => p.usd_per_million == null || (p.read_on && p.source_url)), prices);
check("cost is unpriced while prices are unfilled", a.cost.status === "unpriced" && a.cost.per_1000_assets === null && a.cost.missing.length > 0, a.cost);
const filled = Object.fromEntries(Object.keys(prices).map((k) => [k, { usd_per_million: 1, read_on: "2000-01-01", source_url: "x" }]));
const priced = costModel(w, filled);
check("cost model prices only when every unit is dated", priced.status === "priced" && priced.per_1000_assets > 0 && priced.missing.length === 0, priced);
const undated = { ...filled, kv_reads: { usd_per_million: 1, read_on: null } };
check("an undated price stays unpriced", costModel(w, undated).missing.includes("kv_reads"));

/* ---------- committed baseline ---------- */
const committed = JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/load-results/replay-baseline.json"), "utf8"));
const strip = (r) => ({ ...r, commit: undefined });
check("committed replay-baseline.json matches a fresh run (except commit)", JSON.stringify(strip(committed)) === JSON.stringify(strip(a)),
  "regenerate: node scripts/loadtest/driver.mjs --out docs/architecture/load-results/replay-baseline.json");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
