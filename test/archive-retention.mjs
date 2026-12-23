/* #245 A5 (retention half, provisional): the daily retention job leaves the
 * archive-class tables untouched, and none of them has a wallet, address or
 * user column.
 *
 * There is no durable #245 archive table yet (#114 owner decision). Until it
 * exists, the tables that hold point-in-time inputs and their published
 * outputs stand in for it: risk lineage (0020), evidence manifest (0032),
 * risk snapshots (0021), rank snapshots (0023) and cap observations (0027).
 * The database is populated by the real first-25 publication path
 * (scripts/risk-cohort-packet.mjs runOnce) plus explicitly old rows (2025),
 * well past DATA_RETENTION_DAYS. The cron is fired the way Cloudflare does
 * (worker.scheduled with "17 3 * * *", as test/billing-webhook.mjs does).
 * health_scores is the control: its old rows must be pruned, which proves
 * the job ran. When #114 adds the archive table it joins ARCHIVE_TABLES.
 * Synthetic and offline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { runOnce, assign } from "../scripts/risk-cohort-packet.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

const ARCHIVE_TABLES = Object.freeze([
  "observations", "features", "feature_inputs", "model_evaluations", "evaluation_inputs", "dimension_values",
  "evidence_objects",
  "risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events",
  "rank_snapshots", "rank_snapshot_rows",
  "price_observations", "supply_observations", "cap_observations",
]);

const M = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
const run = await runOnce(M, assign().members, "synthetic_fixture");
const db = run._db;

/* ---------- old rows (2025, > DATA_RETENTION_DAYS before now) ---------- */
const OLD_ISO = "2025-01-15T00:00:00.000Z";
const OLD_MS = Date.parse(OLD_ISO);
const hex = (c) => c.repeat(64);
await db.prepare(`INSERT INTO observations (observation_id, obs_key, series_key, revision, content_hash, state, late, envelope_json,
  subject_id, metric_key, evidence_type, value_text, unit, status, source_id, observed_at, ingested_at, job_run_id)
  VALUES (?, 'old-k', 'old-s', 1, 'h', 'current', 0, '{}', 'ast_retention_old', 'price_usd', 'market_feed', '1.0', 'USD', 'observed', 'synthetic_feed', ?, ?, 'old-run')`)
  .bind(hex("a"), OLD_ISO, OLD_ISO).run();
await db.prepare(`INSERT INTO evidence_objects (ref, key, cls, size, state, source_id, observed_at, ingested_at)
  VALUES (?, ?, 'evidence', 10, 'stored', 'synthetic_feed', ?, ?)`).bind("sha256:" + hex("b"), "evidence/sha256/bb/" + hex("b"), OLD_ISO, OLD_ISO).run();
await db.prepare(`INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, coverage_json, failure_json)
  VALUES (?, 'retention-old', ?, ?, 'failed', '[]', ?, '{}', '{"reason":"fixture"}')`).bind(hex("c"), OLD_ISO, OLD_ISO, hex("c")).run();
const version_id = (await db.prepare("SELECT version_id FROM model_versions LIMIT 1").first()).version_id;
await db.prepare(`INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, coverage_json)
  VALUES (?, 'retention-old', ?, ?, 'published', ?, ?, '{}')`).bind(hex("d"), OLD_ISO, OLD_ISO, JSON.stringify([version_id]), hex("d")).run();
await db.prepare(`INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, version_id, as_of, state, item_json, evidence_json, item_hash)
  VALUES (?, 'asset', 'ast_retention_old', ?, ?, 'withheld', '{}', '[{"rel":"fixture"}]', ?)`).bind(hex("d"), version_id, OLD_ISO, hex("e")).run();
await db.prepare(`INSERT INTO rank_snapshots (snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy,
  inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version,
  n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, content_hash, status, created_at)
  VALUES ('rank-retention-old', 'retention-old', 1, ?, 'circulating_market_cap_usd', 86400, '{}', '1', '1', '1', '1', '1', 1, 1, 0, 1, 0, 0, ?, 'building', ?)`)
  .bind(OLD_ISO, hex("f"), OLD_ISO).run();
await db.prepare(`INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, reason, inputs)
  VALUES ('rank-retention-old', 'asset', 'ast_retention_old', 'withheld', 'no-price', '[]')`).run();
await db.prepare("UPDATE rank_snapshots SET status = 'published', published_at = ? WHERE snapshot_id = 'rank-retention-old'").bind(OLD_ISO).run();
await db.prepare(`INSERT INTO price_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, reason, quote_currency, price, source_kind)
  VALUES ('price-retention-old', 'asset', 'ast_retention_old', ?, ?, 0, 'synthetic_feed', 'fixture:retention', 'observed', NULL, 'USD', '1.5', 'aggregator')`).bind(OLD_MS, OLD_MS).run();
await db.prepare(`INSERT INTO supply_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, reason, definition, amount_base, decimals, units, attribution, methodology_ref)
  VALUES ('supply-retention-old', 'asset', 'ast_retention_old', ?, ?, 0, 'synthetic_feed', 'fixture:retention', 'observed', NULL, 'circulating', '1000', 0, 'token', 'issuer_reported', 'fixture')`).bind(OLD_MS, OLD_MS).run();
await db.prepare(`INSERT INTO cap_observations (cap_id, subject_type, subject_id, effective_at, measure, arithmetic_version, status, exclusion_reason, recorded_at)
  VALUES ('cap-retention-old', 'asset', 'ast_retention_old', ?, 'circulating_market_cap', '1', 'withheld', 'no-price', ?)`).bind(OLD_MS, OLD_MS).run();

// Control: health_scores, which the job prunes past DATA_RETENTION_DAYS.
await db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES ('0x' || ?, 500, ?)").bind("1".repeat(40), OLD_MS).run();
await db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES ('0x' || ?, 500, ?)").bind("2".repeat(40), Date.now() - 86_400_000).run();

const counts = async () => Object.fromEntries(await Promise.all(ARCHIVE_TABLES.map(async (t) => [t, (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n])));
const digest = async () => Object.fromEntries(await Promise.all(ARCHIVE_TABLES.map(async (t) => [t, JSON.stringify((await db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()).results)])));
const before = await counts();
const beforeRows = await digest();
const hsBefore = (await db.prepare("SELECT COUNT(*) AS n FROM health_scores").first()).n;

check("setup: every archive-class table holds rows, including old ones", ARCHIVE_TABLES.every((t) => before[t] > 0), before);
check("setup: old rows are older than the retention window (DATA_RETENTION_DAYS default 180)", Date.now() - OLD_MS > 180 * 86_400_000);

/* ---------- fire the daily cron ---------- */
const env = { HEALTH_DB: db, DEFI_CACHE: new KV() };
const pending = [];
await worker.scheduled({ cron: "17 3 * * *" }, env, { waitUntil: (p) => pending.push(p) });
await Promise.all(pending);

const job = await db.prepare("SELECT outcome FROM job_runs WHERE job = 'retention-prune' ORDER BY rowid DESC LIMIT 1").first();
check("the retention-prune job ran to outcome ok (job_runs row)", job?.outcome === "ok", job);
const hsAfter = await db.prepare("SELECT computed_at FROM health_scores").all();
check("control: health_scores rows older than the window were pruned, recent kept",
  hsBefore === 2 && hsAfter.results.length === 1 && hsAfter.results[0].computed_at > OLD_MS, hsAfter.results);
const after = await counts();
const afterRows = await digest();
for (const t of ARCHIVE_TABLES) {
  check(`${t}: row count unchanged by the retention job (${before[t]} before, ${after[t]} after)`, before[t] === after[t] && beforeRows[t] === afterRows[t], { before: before[t], after: after[t] });
}

/* ---------- no wallet / address / user column ---------- */
for (const t of ARCHIVE_TABLES) {
  const cols = (await db.prepare(`PRAGMA table_info(${t})`).all()).results.map((c) => c.name);
  const bad = cols.filter((c) => /wallet|address|user/i.test(c));
  check(`${t}: no wallet, address or user column`, cols.length > 0 && bad.length === 0, bad);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
