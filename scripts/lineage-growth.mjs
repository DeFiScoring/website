/* Measured lineage and snapshot storage growth for a 25-subject daily cohort (#175, for #114).
 *
 *   node --no-warnings scripts/lineage-growth.mjs [--days N] [--json]
 *
 * Runs the synthetic 25-subject stablecoin cohort of test/snapshot.mjs
 * (test/fixtures/snapshot-cohort-25.mjs: per subject per day, three
 * observations and two features) through the real library and the real
 * migrations on the node:sqlite D1 shim, one publication per day, and reports
 * per table the rows added per day and the bytes added per day.
 *
 * Bytes are measured two ways, both from the shim:
 *   - pages: SQLite dbstat pages (table plus its indexes) x page size; what a
 *     SQLite file grows by, including page slack;
 *   - payload: the summed byte length of every stored column value
 *     (length(CAST(col AS BLOB))), with no index or page overhead; closer
 *     to row content, still not what D1 bills.
 * Per-day figures are the steady-state difference between the last day and
 * the first day divided by (days - 1), so the empty-database start is not
 * counted. Synthetic only: two features per subject, not #182's feature set.
 * No network; nothing is written outside memory.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../test/d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { runPublicationJob } from "../worker/lib/snapshot.js";
import { syntheticEvidence } from "../test/fixtures/lineage/evidence.mjs";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "../test/fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const DAYS = Number(arg("--days", "7"));
if (!Number.isInteger(DAYS) || DAYS < 2) throw new Error("--days must be an integer >= 2");

export const TABLES = ["observations", "observation_attempts", "observation_dead_letters", "features", "feature_inputs", "model_evaluations",
  "evaluation_inputs", "dimension_values", "risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events"];
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();

export async function measure(days = DAYS) {
  const db = new D1(path.join(root, "migrations"));
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
    params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
  await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

  const sizes = () => {
    const pageSize = db.db.prepare("PRAGMA page_size").get().page_size;
    const out = {};
    for (const t of TABLES) {
      const cols = db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      const rows = db.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
      const payload = db.db.prepare(`SELECT COALESCE(SUM(${cols.map((c) => `COALESCE(length(CAST("${c}" AS BLOB)),0)`).join("+")}),0) b FROM ${t}`).get().b;
      const idx = db.db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = ? AND type IN ('table','index')").all(t).map((r) => r.name);
      const pages = db.db.prepare(`SELECT COUNT(*) n FROM dbstat WHERE name IN (${idx.map(() => "?").join(",")})`).get(...idx).n;
      out[t] = { rows, payload, pages_bytes: pages * pageSize };
    }
    return out;
  };

  const snaps = [];
  for (let day = 0; day < days; day++) {
    const as_of = T(day, 12);
    for (let i = 0; i < SUBJECTS.length; i++) {
      const S = SUBJECTS[i];
      const inp = inputsFor(i, { day });
      for (const [src, val] of inp.price) {
        await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
          value_text: val, status: val == null ? "unavailable" : "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
      }
      await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
        value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
      for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
        const obs = (await observationsAsOf(db, { ...S, metric_key: metric }, as_of)).filter((o) => o.observed_at === T(day, 11));
        const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
          window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11), required_sources: sources, min_sources, tolerance: 0.01 }, obs);
        await recordFeature(db, feature, input_observation_ids);
      }
    }
    const r = await runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS, as_of, published_at: as_of,
      evaluators: { "stablecoin-risk": evaluator }, contextFor: async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 }) });
    if (r.state !== "published") throw new Error(`day ${day} did not publish: ${JSON.stringify(r.problems)}`);
    snaps.push(sizes());
  }
  const first = snaps[0], last = snaps[snaps.length - 1], n = days - 1;
  const perDay = {};
  for (const t of TABLES) {
    perDay[t] = { rows: (last[t].rows - first[t].rows) / n, payload: Math.round((last[t].payload - first[t].payload) / n),
      pages_bytes: Math.round((last[t].pages_bytes - first[t].pages_bytes) / n), first_day_rows: first[t].rows };
  }
  return { days, subjects: SUBJECTS.length, perDay, total: last };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const m = await measure();
  if (process.argv.includes("--json")) { console.log(JSON.stringify(m, null, 2)); process.exit(0); }
  const sum = (k, ts = TABLES) => ts.reduce((a, t) => a + m.perDay[t][k], 0);
  const LIN = TABLES.slice(0, 8), SNAP = TABLES.slice(8);
  const kb = (b) => (b / 1024).toFixed(1);
  console.log(`Synthetic ${m.subjects}-subject cohort, ${m.days} daily runs, steady state per day (days 2-${m.days}):\n`);
  console.log("| Table | Rows/day | Payload KiB/day | Pages KiB/day (incl. indexes) |");
  console.log("| :--- | ---: | ---: | ---: |");
  for (const t of TABLES) console.log(`| \`${t}\` | ${m.perDay[t].rows} | ${kb(m.perDay[t].payload)} | ${kb(m.perDay[t].pages_bytes)} |`);
  console.log(`| **lineage (0020)** | ${sum("rows", LIN)} | ${kb(sum("payload", LIN))} | ${kb(sum("pages_bytes", LIN))} |`);
  console.log(`| **snapshots (0021)** | ${sum("rows", SNAP)} | ${kb(sum("payload", SNAP))} | ${kb(sum("pages_bytes", SNAP))} |`);
  console.log(`| **total** | ${sum("rows")} | ${kb(sum("payload"))} | ${kb(sum("pages_bytes"))} |`);
}
