/* Per-source trace through market ingestion (S07-N39), for S05 and S04.
 *
 * Over the shared 25-subject fixture (test/fixtures/ingest-market/run-25.json,
 * the one session 04's cohort and session 05's evidence work already use),
 * four runs, each traced PER SOURCE:
 *
 *   gated     recorded sources outside a test → disabled, no request
 *   healthy   both sources answer
 *   degraded  one source answers 503 for every request; the other is untouched
 *   replay    the same healthy responses again → nothing new written
 *
 * Each source's line: licence gate state and reason, requests, raw bodies
 * stored as evidence, rows written per table, and per-subject outcomes. The
 * trace is deterministic (fixed clock), so --json output can be diffed by the
 * sessions that consume it. Offline, synthetic data only.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { runMarketIngest } from "../worker/handlers/ingest-market.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/ingest-market/run-25.json"), "utf8"));
const T = FX.observed_base_unix_s * 1000;
const MIN = 60_000;
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  if (!process.argv.includes("--json")) console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const SOURCES = FX.sources.map((s) => s.source_id).sort();
const hostOf = Object.fromEntries(FX.sources.map((s) => [new URL(s.base_url).host, s.source_id]));
const adapters = () => FX.sources.map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price", "supply:circulating"] }));

function transport({ down = null } = {}) {
  const byUrl = new Map(FX.recorded.map((r) => [r.url, r]));
  const t = async (req) => {
    const src = hostOf[new URL(req.url).host] || "?";
    t.calls[src] = (t.calls[src] || 0) + 1;
    if (src === down) return { status: 503, text: "down" };
    const r = byUrl.get(req.url);
    if (!r) { t.unexpected.push(req.url); return { status: 599, text: "" }; }
    return r;
  };
  t.calls = {}; t.unexpected = [];
  return t;
}
function evidence() {
  const m = new Map();
  return { m, put: async (k, v) => { m.set(k, v); } };
}
const count = (db, table, src) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE source_id = ?`).get(src).n;

async function traceRun(db, label, opts, store, before) {
  const tr = transport(opts.transport || {});
  const r = await runMarketIngest({ HEALTH_DB: db, MARKET_INGEST_ENABLED: "1" }, {
    sources: adapters(), subjects: FX.subjects, transport: tr, evidence: store,
    allowRecorded: opts.allowRecorded !== false, now: () => opts.now,
  });
  const lines = SOURCES.map((src) => {
    const outcomes = {};
    for (const per of Object.values(r.outcomes || {})) {
      for (const [k, o] of Object.entries(per)) if (k.startsWith(src + "|")) outcomes[o] = (outcomes[o] || 0) + 1;
    }
    const rows = { price: count(db, "price_observations", src), supply: count(db, "supply_observations", src) };
    return {
      source_id: src,
      gate: r.sources?.[src] ?? null,
      requests: tr.calls[src] || 0,
      evidence_objects: [...store.m.keys()].filter((k) => k.startsWith(`market/${src}/`)).length,
      rows_total: rows,
      rows_written_this_run: { price: rows.price - (before?.[src]?.price || 0), supply: rows.supply - (before?.[src]?.supply || 0) },
      outcomes: Object.fromEntries(Object.entries(outcomes).sort()),
      // Subject × dataset pairs with no outcome this run: the source stopped
      // after a failed batch and resumes from its cursor next run. Counted
      // so that "no outcome" is never read as "nothing to report".
      not_attempted: FX.subjects.length * 2 - Object.values(outcomes).reduce((a, b) => a + b, 0),
    };
  });
  return { run: label, outcome: r.outcome, unexpected_requests: tr.unexpected.length, sources: lines };
}
const snapshot = (trace) => Object.fromEntries(trace.sources.map((s) => [s.source_id, s.rows_total]));

const trace = [];
{
  const db = new D1(path.join(root, "migrations"));
  const g = await traceRun(db, "gated", { allowRecorded: false, now: T + 1000 }, evidence());
  trace.push(g);
  check("gated: every source disabled with its reason, no request, no row, no evidence",
    g.sources.every((s) => s.gate?.state === "disabled" && s.gate.reason === "recorded-source-outside-test" && s.requests === 0 && s.rows_total.price === 0 && s.evidence_objects === 0),
    g.sources);
}
{
  const db = new D1(path.join(root, "migrations"));
  const store = evidence();
  const h = await traceRun(db, "healthy", { now: T + 1000 }, store);
  trace.push(h);
  check("healthy: both sources enabled, only recorded requests, 25 price and 25 supply rows each",
    h.unexpected_requests === 0 && h.sources.every((s) => s.gate?.state !== "disabled" && s.rows_total.price === 25 && s.rows_total.supply === 25), h.sources);
  check("healthy: each source's requests match its stored evidence bodies (one body per request)",
    h.sources.every((s) => s.requests > 0 && s.requests === s.evidence_objects), h.sources.map((s) => [s.source_id, s.requests, s.evidence_objects]));
  check("healthy: every subject has an outcome per source and dataset (50 per source)",
    h.sources.every((s) => Object.values(s.outcomes).reduce((a, b) => a + b, 0) === 50 && s.not_attempted === 0), h.sources.map((s) => s.outcomes));

  const replay = await traceRun(db, "replay", { now: T + 1000 + MIN }, store, snapshot(h));
  trace.push(replay);
  check("replay: same requests, nothing new written, no new evidence",
    replay.sources.every((s, i) => s.requests === h.sources[i].requests && s.rows_written_this_run.price === 0 && s.rows_written_this_run.supply === 0 && s.evidence_objects === h.sources[i].evidence_objects),
    replay.sources);
}
{
  const db = new D1(path.join(root, "migrations"));
  const down = SOURCES[1];
  const d = await traceRun(db, "degraded", { now: T + 1000, transport: { down } }, evidence());
  trace.push(d);
  const [up, dn] = [d.sources.find((s) => s.source_id !== down), d.sources.find((s) => s.source_id === down)];
  check(`degraded: ${down} answers 503 → degraded with a reason, no rows, no evidence`,
    dn.gate?.state === "degraded" && !!dn.gate.reason && dn.rows_total.price === 0 && dn.evidence_objects === 0 && dn.requests > 0, dn);
  check(`degraded: ${down} stops after the first failed batch per dataset: 20 http-error outcomes, 30 not attempted (resumed next run)`,
    dn.requests === 2 && dn.outcomes["http-error"] === 20 && dn.not_attempted === 30, dn);
  check(`degraded: ${up.source_id} is untouched by the other source's outage (25 + 25 rows)`,
    up.rows_total.price === 25 && up.rows_total.supply === 25 && up.gate?.state !== "degraded", up);
}

{
  const again = await traceRun(new D1(path.join(root, "migrations")), "healthy", { now: T + 1000 }, evidence());
  check("deterministic: the healthy trace on a fresh database is byte-identical",
    JSON.stringify(again) === JSON.stringify(trace.find((t) => t.run === "healthy")), again);
}

if (process.argv.includes("--json")) console.log(JSON.stringify({ fixture: "test/fixtures/ingest-market/run-25.json", trace }, null, 2));
const failed = results.filter((r) => !r.ok);
if (!process.argv.includes("--json")) console.log(`\nsource-trace: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
