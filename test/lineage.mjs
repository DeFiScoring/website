/* Risk lineage (#175). Real migrations on the node:sqlite D1 shim.
 * Standalone: `node test/lineage.mjs`.
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { REFERENCE_BANDS } from "../worker/lib/asset-bands.js";
import {
  recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature, recordEvaluation, lineageChain,
  samplingFor, LineageError,
} from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function rejects(fn, re) { try { await fn(); return false; } catch (e) { return re.test(e.message) || re.test(e.code || ""); } }
const LINEAGE_TABLES = ["observations", "features", "feature_inputs", "model_evaluations", "evaluation_inputs", "dimension_values"];

const S = { subject_type: "asset", subject_id: "asset:eip155:1/erc20:0xstable" };
const base = (over) => {
  const o = { ...S, metric_key: "price_usd", unit: "USD", source_class: "market_feed", ingested_at: "2026-12-01T00:05:00Z", ...over };
  return { ...o, evidence: syntheticEvidence(o.source_class) };
};

async function setup() {
  const db = new D1(path.join(root, "migrations"));
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, "2026-12-01T00:00:00Z");
  const params = {
    quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D", severity_scale: { min: 0, max: 100 },
    bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 2, dimensions: { required: ["liquidity"], optional: [] },
    aggregation: { method: "weighted_mean", weights: { liquidity: 1 } },
    onboarding: { min_required_assessed: null, min_coverage: null, min_sources: null, max_input_age_days: null, min_history_days: null, effective_from: null },
  };
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "0.1.0", class_label: "stablecoin", subject_types: ["asset"], params, author_role: "risk_research" }, "2026-12-01T00:00:00Z");
  return { db, v };
}

// ── 0. schema shape ─────────────────────────────────────────────────────────
{
  const { db } = await setup();
  for (const t of LINEAGE_TABLES) {
    const cols = db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    check(`${t}: has subject_type, subject_id and a timestamp column`,
      cols.includes("subject_type") && cols.includes("subject_id") && cols.some((c) => /_at$|^as_of$/.test(c)), cols);
    const types = db.db.prepare(`PRAGMA table_info(${t})`).all().filter((c) => /value|weight|spread/i.test(c.name)).map((c) => c.type);
    check(`${t}: no REAL columns for values`, !types.includes("REAL"), types);
  }
  const lib = await import("../worker/lib/lineage.js");
  check("the library exposes no update or delete path", !Object.keys(lib).some((k) => /update|delete|remove|edit|amend/i.test(k)), Object.keys(lib));
  const src = fs.readFileSync(path.join(root, "worker/lib/lineage.js"), "utf8");
  check("the library issues no UPDATE or DELETE statement", !/\b(UPDATE|DELETE)\s+(FROM\s+)?\w+/.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
}

// ── (a) two sources disagree beyond tolerance ───────────────────────────────
{
  const { db } = await setup();
  const o1 = await recordObservation(db, base({ source_id: "feed_a", value_text: "1.0000", status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
  const o2 = await recordObservation(db, base({ source_id: "feed_b", value_text: "0.9100", status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
  const obs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, "2026-12-02T00:00:00Z");
  const { feature, input_observation_ids } = buildCrossSourceFeature({
    ...S, feature_key: "peg_deviation_spot", definition_version: "1", unit: "USD", window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-01T00:00:00Z",
    computed_at: "2026-12-01T01:00:00Z", required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.02, on_disagreement: "withhold",
  }, obs);
  check("(a) disagreement beyond tolerance → status conflicting, no value", feature.status === "conflicting" && feature.value_text === null, feature);
  check("(a) the feature carries a disagreement record flagged unresolved",
    feature.disagreement?.resolution === "unresolved" && feature.disagreement.values.length === 2 && feature.disagreement.spread > 0.02, feature.disagreement);
  const fid = await recordFeature(db, feature, input_observation_ids);
  const row = await db.prepare("SELECT * FROM features WHERE feature_id = ?").bind(fid).first();
  check("(a) stored with value NULL and the disagreement JSON", row.value_text === null && JSON.parse(row.disagreement_json).resolution === "unresolved");
  check("(a) both observations linked as inputs", (await db.prepare("SELECT COUNT(*) n FROM feature_inputs WHERE feature_id = ?").bind(fid).first("n")) === 2 &&
    input_observation_ids.includes(o1.observation_id) && input_observation_ids.includes(o2.observation_id));
  const resolved = buildCrossSourceFeature({ ...feature, required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.02, on_disagreement: "flag_and_use_higher_rank", computed_at: "2026-12-01T01:00:00Z" }, obs).feature;
  check("(a′) the higher-rank rule resolves to the higher-ranked source's exact string", resolved.value_text === "1.0000" && resolved.disagreement.resolution === "resolved");
}

// ── (b) one of three required observations unavailable ─────────────────────
{
  const { db } = await setup();
  await recordObservation(db, base({ source_id: "feed_a", value_text: "1.0001", status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
  await recordObservation(db, base({ source_id: "feed_b", value_text: "0.9999", status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
  await recordObservation(db, base({ source_id: "feed_c", value_text: null, status: "unavailable", observed_at: "2026-12-01T00:00:00Z" }));
  const obs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, "2026-12-02T00:00:00Z");
  const { feature, input_observation_ids } = buildCrossSourceFeature({
    ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-01T00:00:00Z",
    computed_at: "2026-12-01T00:30:00Z", required_sources: ["feed_a", "feed_b", "feed_c"], min_sources: 2, tolerance: 0.01,
  }, obs);
  check("(b) missingness lists the unavailable source with its status",
    JSON.stringify(feature.missingness) === JSON.stringify([{ source_id: "feed_c", status: "unavailable" }]), feature.missingness);
  check("(b) the value is one of the observed strings, not a neutral placeholder", ["1.0001", "0.9999"].includes(feature.value_text) && feature.status === "partial", feature);
  await recordFeature(db, feature, input_observation_ids);
  const unavail = await db.prepare("SELECT value_text FROM observations WHERE source_id = 'feed_c'").first();
  check("(b) the unavailable observation is stored with no value", unavail.value_text === null);
  check("(b) schema refuses a value on an unavailable observation", await rejects(() =>
    db.prepare("INSERT INTO observations (observation_id,obs_key,series_key,revision,content_hash,state,late,envelope_json,subject_type,subject_id,metric_key,evidence_type,value_text,unit,status,source_id,source_class,observed_at,ingested_at,job_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind("f".repeat(64), "k", "s", 1, "h", "current", 0, "{}", "asset", "x", "m", "market_feed", "50", "USD", "unavailable", "s", "c", "t", "t", "r").run(), /CHECK constraint/));
  check("(b) library refuses a placeholder value for a missing input", await rejects(() =>
    recordObservation(db, base({ source_id: "feed_d", value_text: "50", status: "unavailable", observed_at: "2026-12-01T00:00:00Z" })), /missing_input_carries_value/));
  check("(b) fewer than min_sources → insufficient, no value", (() => {
    const f = buildCrossSourceFeature({ ...feature, required_sources: ["feed_a", "feed_b", "feed_c"], min_sources: 3, tolerance: 0.01, computed_at: "2026-12-01T00:30:00Z" }, obs).feature;
    return f.status === "insufficient" && f.value_text === null;
  })());
  check("(b) schema refuses a value on an insufficient feature", await rejects(() =>
    recordFeature(db, { ...feature, status: "insufficient" }, []), /feature_value_status_mismatch/));
  check("decimals must be exact strings, not floats", await rejects(() =>
    recordObservation(db, base({ source_id: "feed_e", value_text: 1.5, status: "observed", observed_at: "2026-12-01T00:00:00Z" })), /value_not_decimal_string/) &&
    await rejects(() => recordObservation(db, base({ source_id: "feed_e", value_text: "1e3", status: "observed", observed_at: "2026-12-01T00:00:00Z" })), /value_not_decimal_string/));
}

// ── (c) same observation twice, out of order ────────────────────────────────
{
  const { db } = await setup();
  const later = base({ source_id: "feed_a", value_text: "1.0000", status: "observed", observed_at: "2026-12-01T01:00:00Z", ingested_at: "2026-12-01T01:05:00Z" });
  const earlier = base({ source_id: "feed_a", value_text: "0.9990", status: "observed", observed_at: "2026-12-01T00:00:00Z", ingested_at: "2026-12-01T01:06:00Z" });
  const r1 = await recordObservation(db, later);
  await recordObservation(db, earlier);
  const r3 = await recordObservation(db, { ...later, ingested_at: "2026-12-01T02:00:00Z" }); // redelivery, different ingestion time
  const n = await db.prepare("SELECT COUNT(*) n FROM observations").first("n");
  check("(c) a duplicate delivered later is one row", n === 2 && r3.inserted === false && r3.observation_id === r1.observation_id, { n, r3 });
  check("(c) an out-of-order delivery is not treated as a restatement", (await db.prepare("SELECT COUNT(*) n FROM observations WHERE supersedes_id IS NOT NULL").first("n")) === 0);
}

// ── (d) restatement supersedes; both readable as-of ─────────────────────────
{
  const { db } = await setup();
  const orig = await recordObservation(db, base({ metric_key: "reserves_usd", source_id: "issuer", source_class: "issuer_filing", value_text: "1000000000.00", status: "observed", observed_at: "2026-11-30T00:00:00Z", ingested_at: "2026-12-01T00:00:00Z" }));
  const rest = await recordObservation(db, base({ metric_key: "reserves_usd", source_id: "issuer", source_class: "issuer_filing", value_text: "940000000.00", status: "observed", observed_at: "2026-11-30T00:00:00Z", ingested_at: "2026-12-05T00:00:00Z" }));
  check("(d) the restatement supersedes the original", rest.supersedes_id === orig.observation_id);
  const before = await observationsAsOf(db, { ...S, metric_key: "reserves_usd" }, "2026-12-03T00:00:00Z");
  const after = await observationsAsOf(db, { ...S, metric_key: "reserves_usd" }, "2026-12-06T00:00:00Z");
  check("(d) as of before the restatement, the original is current", before.length === 1 && before[0].value_text === "1000000000.00", before);
  check("(d) as of after, only the restatement is current", after.length === 1 && after[0].value_text === "940000000.00", after);
  check("(d) both rows remain readable", (await db.prepare("SELECT COUNT(*) n FROM observations WHERE metric_key = 'reserves_usd'").first("n")) === 2);
  check("(d) an observation cannot be updated in place", await rejects(() => db.prepare("UPDATE observations SET value_text = '1'").run(), /append-only/));
}

// ── (e) window with gaps records its sampling ───────────────────────────────
{
  const s = samplingFor("2026-12-01T00:00:00Z", "2026-12-01T06:00:00Z", 3600,
    ["2026-12-01T00:00:00Z", "2026-12-01T01:00:00Z", "2026-12-01T04:00:00Z", "2026-12-01T05:00:00Z", "2026-12-01T06:00:00Z"]);
  check("(e) sampling counts expected and present points", s.expected === 7 && s.present === 5, s);
  check("(e) sampling records the gap", JSON.stringify(s.gaps) === JSON.stringify([{ from: "2026-12-01T02:00:00.000Z", to: "2026-12-01T03:00:00.000Z" }]), s.gaps);
  const { db } = await setup();
  const f = { ...S, feature_key: "vol_6h", definition_version: "1", value_text: "0.012", unit: "ratio", status: "partial",
    window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-01T06:00:00Z", sampling: s, computed_at: "2026-12-01T06:10:00Z", age_seconds: 600,
    missingness: [{ metric_key: "price_usd@02:00", status: "unavailable" }, { metric_key: "price_usd@03:00", status: "unavailable" }], disagreement: null };
  const fid = await recordFeature(db, f, []);
  check("(e) stored sampling round-trips", JSON.parse((await db.prepare("SELECT sampling_json FROM features WHERE feature_id = ?").bind(fid).first()).sampling_json).gaps.length === 1);
}

// ── evaluation chain, replay idempotence, version FK ───────────────────────
{
  const { db, v } = await setup();
  const ingest = async () => {
    for (const [src, val] of [["feed_a", "1.0002"], ["feed_b", "0.9998"]]) {
      await recordObservation(db, base({ source_id: src, value_text: val, status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
    }
    const obs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, "2026-12-02T00:00:00Z");
    const { feature, input_observation_ids } = buildCrossSourceFeature({
      ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-01T00:00:00Z",
      computed_at: "2026-12-01T00:30:00Z", required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.01,
    }, obs);
    const fid = await recordFeature(db, feature, input_observation_ids);
    return recordEvaluation(db, {
      ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: "2026-12-02T00:00:00Z", status: "complete",
      resolved_weights: { liquidity: 1 }, confidence_level: "Medium confidence",
      coverage: { value: 1, observed: 2, required: 2, missing: [] }, feature_ids: [fid],
      dimensions: [{ key: "liquidity", state: "assessed", severity: 12, direction: "higher_is_more_risk", horizon: "P30D", top_features: ["price_consensus"] }],
    });
  };
  check("an evaluation against a draft version is refused by the schema", await rejects(ingest, /version must be registered, past draft/));
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "shadow run", at: "2026-12-01T00:00:00Z" });
  const dump = () => LINEAGE_TABLES.map((t) => JSON.stringify(db.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all())).join("\n");
  const e1 = await ingest();
  const snap1 = dump();
  const e2 = await ingest();
  check("replaying the recorded input set yields the same evaluation id and output hash", e1.evaluation_id === e2.evaluation_id && e1.output_hash === e2.output_hash && e2.inserted === false);
  check("replaying the recorded input set adds no rows and changes no bytes", dump() === snap1);
  check("an evaluation with a different output for the same inputs is refused as nondeterministic", await rejects(() => recordEvaluation(db, {
    ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: "2026-12-02T00:00:00Z", status: "complete",
    resolved_weights: { liquidity: 1 }, coverage: { value: 1, observed: 2, required: 2, missing: [] },
    feature_ids: [db.db.prepare("SELECT feature_id FROM features").get().feature_id],
    dimensions: [{ key: "liquidity", state: "assessed", severity: 13, direction: "higher_is_more_risk", horizon: "P30D" }],
  }), /nondeterministic_evaluation/));
  check("an evaluation referencing an unregistered version is refused", await rejects(() => db.prepare(
    "INSERT INTO model_evaluations (evaluation_id,subject_type,subject_id,version_id,params_hash,as_of,evaluated_at,status,resolved_weights_json,coverage_json,output_json,output_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind("e".repeat(64), "asset", "x", "nope@1", "0".repeat(64), "t", "t", "complete", "{}", "{}", "{}", "0".repeat(64)).run(), /version must be registered|FOREIGN KEY/));
  check("an evaluation whose params hash differs from the registry is refused", await rejects(() => recordEvaluation(db, {
    ...S, version_id: v.version_id, params_hash: "1".repeat(64), as_of: "2026-12-03T00:00:00Z", status: "abstained", abstention_reason: "class_model_not_ready",
    resolved_weights: {}, coverage: { value: 0, observed: 0, required: 1, missing: ["liquidity"] }, feature_ids: [], dimensions: [],
  }), /params hash must match/));

  const chain = await lineageChain(db, e1.evaluation_id);
  check("one query chain returns the evaluation's features", chain.features.length === 1 && chain.features[0].feature_key === "price_consensus");
  check("…their observations with sources and timestamps",
    chain.features[0].observations.map((o) => o.source_id).join() === "feed_a,feed_b" && chain.features[0].observations.every((o) => o.observed_at && o.ingested_at && o.source_class));
  check("…their ages and windows", chain.features[0].age_seconds === 1800 && chain.features[0].window.start === "2026-12-01T00:00:00Z");
  check("…and the resolved weights, not a reference", JSON.stringify(chain.resolved_weights) === '{"liquidity":1}');
  check("…and the dimension values with direction and horizon", chain.dimensions[0].severity === 12 && chain.dimensions[0].direction === "higher_is_more_risk" && chain.dimensions[0].horizon === "P30D");
  check("dimension severity requires the assessed state (schema)", await rejects(() => db.prepare(
    "INSERT INTO dimension_values (dimension_value_id,evaluation_id,subject_type,subject_id,dimension_key,state,severity,direction,horizon,top_features_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).bind("d".repeat(64), e1.evaluation_id, "asset", "x", "governance", "insufficient", 50, "higher_is_more_risk", "P30D", "[]", "t").run(), /CHECK constraint/));
  const abst = await recordEvaluation(db, {
    ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: "2026-12-04T00:00:00Z", status: "abstained", abstention_reason: "required_dimension_insufficient",
    resolved_weights: { liquidity: 1 }, coverage: { value: 0, observed: 0, required: 1, missing: ["liquidity"] }, feature_ids: [],
    dimensions: [{ key: "liquidity", state: "insufficient", severity: null, direction: "higher_is_more_risk", horizon: "P30D" }],
  });
  const ac = await lineageChain(db, abst.evaluation_id);
  check("an abstained evaluation records its reason and an insufficient dimension with no severity",
    ac.abstention_reason === "required_dimension_insufficient" && ac.dimensions[0].severity === null && ac.features.length === 0);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
