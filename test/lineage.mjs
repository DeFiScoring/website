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
    aggregation: { method: "weighted_mean", weights: { liquidity: 1 }, non_compensating: ["liquidity"] },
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

// ── (a″) the tolerance is compared exactly, and is never missing ────────────
{
  const at = "2026-12-01T00:00:00Z";
  const ob = (source_id, value_text, observed_at = at) => ({ source_id, value_text, status: "observed", observed_at, observation_id: `${source_id}-${observed_at}` });
  const build = (values, spec = {}, extra = []) => buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: at, window_end: at,
    computed_at: "2026-12-01T01:00:00Z", required_sources: ["feed_a", "feed_b", "feed_c"].slice(0, values.length), min_sources: 1, tolerance: 0.01, ...spec }, [...values.map((v, i) => ob(["feed_a", "feed_b", "feed_c"][i], v)), ...extra]).feature;
  for (const [values, tolerance, status] of [[["1.00", "1.01"], 0.01, "observed"], [["1.00", "1.0100000000000000001"], 0.01, "conflicting"], [["1.00", "1.29"], 0.29, "observed"], [["1", "1.0000001"], 1e-7, "observed"], [["1", "1.00000010000000001"], 1e-7, "conflicting"],
    [["-1.01", "-1.00"], 0.01, "observed"], [["0", "0.01"], 0.01, "observed"], [["0", "0.011"], 0.01, "conflicting"], [["5", "5.0"], 0, "observed"]])
    check(`(a″) ${values.join(" and ")} at tolerance ${tolerance} → ${status}`, build(values, { tolerance }).status === status, build(values, { tolerance }));
  const large = build(["9007199254740993", "9007199254740992", "9007199254740994"], { tolerance: 0.01 });
  check("(a″) the median of three long values is the middle one", large.value_text === "9007199254740993", large);
  for (const tolerance of [undefined, null, NaN, -0.01, "0.01", Infinity]) {
    let code = null; try { build(["1", "2"], { tolerance }); } catch (e) { code = e.code; }
    check(`(a″) two sources with the tolerance ${JSON.stringify(tolerance) ?? "left out"} (${typeof tolerance}) are refused`, code === "tolerance_required", code);
  }
  check("(a″) one source needs no tolerance", build(["1"], { tolerance: undefined }).value_text === "1");
  const later = build(["1", "1"], {}, [ob("feed_b", "9", "2026-12-02T00:00:00Z")]);
  check("(a″) an observation dated after computed_at is not used; the source's earlier one is", later.status === "observed" && later.value_text === "1" && later.age_seconds === 3600, later);
  const only = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: at, window_end: at, computed_at: at, required_sources: ["feed_a"], min_sources: 1 }, [ob("feed_a", "1", "2026-12-02T00:00:00Z")]);
  check("(a″) a source with only a later observation is missing, and nothing is linked", only.feature.status === "insufficient" && only.feature.missingness[0]?.status === "unavailable" && only.input_observation_ids.length === 0, only);
  for (const bad of ["not a date", undefined, null]) {
    const f = build(["1"], { required_sources: ["feed_a", "feed_b"], min_sources: 2 }, [{ ...ob("feed_b", "1"), observed_at: bad }]);
    check(`(a″) an observation dated ${JSON.stringify(bad) ?? "nothing"} is not used`, f.status === "insufficient" && f.missingness[0]?.source_id === "feed_b", f);
  }
  let code = null; try { build(["1"], { computed_at: "not a date" }); } catch (e) { code = e.code; }
  check("(a″) a computation time that cannot be read is refused", code === "bad_time", code);
  // 05:00+05:00 is midnight UTC, and 23:30-01:00 is half past midnight: as text the order is the other way round.
  const offsets = build([], { required_sources: ["feed_a"] }, [ob("feed_a", "5", "2026-12-01T05:00:00+05:00"), ob("feed_a", "1", "2026-11-30T23:30:00-01:00")]);
  check("(a″) the latest observation is the latest time, not the latest text", offsets.value_text === "1" && offsets.age_seconds === 1800, offsets);
  const twice = [{ ...ob("feed_b", "1"), observation_id: "b1" }, { ...ob("feed_b", "5"), observation_id: "b2" }];
  const both = [twice, [...twice].reverse()].map((t) => build(["1"], { required_sources: ["feed_a", "feed_b"], min_sources: 2 }, t));
  check("(a″) two values from one source for one time are a conflict, in either order", both.every((f) => f.status === "insufficient" && f.missingness[0]?.status === "conflicting") && JSON.stringify(both[0]) === JSON.stringify(both[1]), both);
  const same = build(["1"], { required_sources: ["feed_a", "feed_b"], min_sources: 2 }, [twice[0], { ...twice[1], value_text: "1.0" }, { ...twice[1], observation_id: "b0", value_text: null, status: "unavailable" }]);
  check("(a″) the same value twice for one time is one value", same.status === "observed" && same.missingness.length === 0, same);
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
  // A value with nothing behind it (#175): no input at all, or only inputs that are themselves missing.
  const missingOnly = await recordObservation(db, base({ source_id: "feed_z", value_text: null, status: "unavailable", observed_at: "2026-12-01T00:00:00Z" }));
  const zero = { ...feature, value_text: "0", status: "observed", missingness: [], disagreement: null, computed_at: "2026-12-01T00:30:00Z" };
  const rows = async () => (await db.prepare("SELECT COUNT(*) n FROM features").first("n"));
  const nBefore = await rows();
  for (const status of ["observed", "stale", "partial"]) {
    check(`(b) a ${status} value with no input observation is refused`, await rejects(() => recordFeature(db, { ...zero, status }, []), /feature_value_without_input/));
    check(`(b) a ${status} value whose only input is missing is refused, zero included`, await rejects(() => recordFeature(db, { ...zero, status }, [missingOnly.observation_id]), /feature_value_without_input/));
  }
  {
    // An unrelated input with a value does not make up for a missing one the feature itself lists.
    const other = await recordObservation(db, base({ source_id: "feed_y", value_text: "3.5", status: "observed", observed_at: "2026-12-01T00:00:00Z" }));
    const listed = { ...zero, value_text: "50", missingness: [{ metric_key: "depth", status: "unavailable" }] };
    check("(b) an observed value that lists a missing input is refused", await rejects(() => recordFeature(db, listed, [other.observation_id]), /feature_observed_with_missing_inputs/));
  }
  check("(b) …and no feature row was written by any refusal", (await rows()) === nBefore);
  check("(b) a feature that says its input is missing is still stored, without a value", /^[0-9a-f]{64}$/.test(await recordFeature(db, { ...zero, value_text: null, status: "insufficient" }, [missingOnly.observation_id])));
  const raw = (value, status) => db.prepare(`INSERT INTO features (feature_id, subject_type, subject_id, feature_key, definition_version, value_text, unit, status, window_start, window_end, sampling_json, computed_at, age_seconds, missingness_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind("e".repeat(64), "asset", "x", "k", "1", value, "USD", status, "t", "t", "{}", "t", 0, "[]").run();
  for (const status of ["insufficient", "conflicting"]) check(`(b) the schema itself refuses a value on a feature marked ${status} (raw insert)`, await rejects(() => raw("50", status), /CHECK constraint/));
  check("(b) the schema itself refuses an observed feature with no value (raw insert)", await rejects(() => raw(null, "observed"), /CHECK constraint/));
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
  const ids = [];
  for (const h of ["00", "01", "04", "05", "06"]) ids.push((await recordObservation(db, base({ source_id: "feed_a", value_text: "1.0001", status: "observed", observed_at: `2026-12-01T${h}:00:00Z`, ingested_at: `2026-12-01T${h}:05:00Z` }))).observation_id);
  const fid = await recordFeature(db, f, ids);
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

// ── order independence: every delivery order of original, replay, correction, second source ──
// Probe finding (#175 audit): the #197 contract numbers revisions in processing order, so a
// correction processed before its original used to leave the stale original as current.
{
  const at = (h) => `2026-12-01T0${h}:00:00Z`;
  const ob = (src, val, h) => base({ source_id: src, value_text: val, status: "observed", observed_at: at(0), ingested_at: at(h) });
  const D = { A1: ob("feed_a", "1.00", 1), A1r: ob("feed_a", "1.00", 1), A2: ob("feed_a", "0.98", 3), B1: ob("feed_b", "0.99", 1) };
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const seen = new Set();
  const orders = perms(Object.keys(D)).filter((o) => { const k = o.map((x) => (x === "A1r" ? "A1" : x)).join(); if (seen.has(k)) return false; seen.add(k); return true; });
  const asOf = at(5);
  const run = async (order) => {
    const { db, v } = await setup();
    await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "shadow run", at: at(0) });
    const refused = [];
    for (const k of order) {
      try { await recordObservation(db, D[k]); } catch (e) { if (e.code !== "out_of_order_restatement") throw e; refused.push(k); }
    }
    const obs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, asOf);
    const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD",
      window_start: at(0), window_end: at(0), computed_at: asOf, required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.05 }, obs);
    const fid = await recordFeature(db, feature, input_observation_ids);
    const e = await recordEvaluation(db, { ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: asOf, status: "complete",
      resolved_weights: { liquidity: 1 }, coverage: { value: 1 }, feature_ids: [fid],
      dimensions: [{ key: "liquidity", state: "assessed", severity: 10, direction: "higher_is_more_risk", horizon: "P30D" }] });
    const dump = LINEAGE_TABLES.map((t) => JSON.stringify(db.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all())).join("\n");
    return { order, refused, values: obs.map((o) => `${o.source_id}:${o.value_text}`).join(), feature: feature.value_text, output_hash: e.output_hash, dump };
  };
  const runs = [];
  for (const o of orders) runs.push(await run(o));
  const correctionFirst = (o) => o.indexOf("A2") < Math.min(o.indexOf("A1"), o.indexOf("A1r"));
  check(`order independence: ${orders.length} distinct delivery orders were run`, orders.length === 12, orders.length);
  check("as of after the correction, every order reads the corrected value and never the stale original",
    runs.every((r) => r.values === "feed_a:0.98,feed_b:0.99"), runs.map((r) => [r.order.join(), r.values]));
  check("every order yields the same feature value and the same evaluation output hash",
    new Set(runs.map((r) => r.feature + "|" + r.output_hash)).size === 1, runs.map((r) => r.feature));
  check("a correction processed before its original refuses the original deterministically (out_of_order_restatement), and only then",
    runs.every((r) => (r.refused.length > 0) === correctionFirst(r.order) && r.refused.every((k) => k === "A1" || k === "A1r")), runs.map((r) => [r.order.join(), r.refused]));
  const inOrder = runs.filter((r) => !correctionFirst(r.order)), reversed = runs.filter((r) => correctionFirst(r.order));
  check("all orders that deliver the original first give byte-identical tables", new Set(inOrder.map((r) => r.dump)).size === 1, inOrder.length);
  check("all orders that deliver the correction first give byte-identical tables (one outcome per class, never a third)",
    reversed.length > 0 && new Set(reversed.map((r) => r.dump)).size === 1, reversed.length);
}

// ── later corrections do not change an earlier evaluation's chain ───────────
{
  const at = (h) => `2026-12-01T0${h}:00:00Z`;
  const { db, v } = await setup();
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "shadow run", at: at(0) });
  const ob = (src, val, h) => base({ source_id: src, value_text: val, status: "observed", observed_at: at(0), ingested_at: at(h) });
  const evaluate = async (asOf) => {
    const obs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, asOf);
    const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD",
      window_start: at(0), window_end: at(0), computed_at: asOf, required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.05 }, obs);
    const fid = await recordFeature(db, feature, input_observation_ids);
    return recordEvaluation(db, { ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: asOf, status: "complete",
      resolved_weights: { liquidity: 1 }, coverage: { value: 1 }, feature_ids: [fid],
      dimensions: [{ key: "liquidity", state: "assessed", severity: 10, direction: "higher_is_more_risk", horizon: "P30D" }] });
  };
  await recordObservation(db, ob("feed_a", "1.00", 1));
  await recordObservation(db, ob("feed_b", "0.99", 1));
  const early = await evaluate(at(2));
  const chainBefore = JSON.stringify(await lineageChain(db, early.evaluation_id));
  const corr = await recordObservation(db, ob("feed_a", "0.98", 3));
  const late = await evaluate(at(5));
  check("after a later correction, the earlier evaluation's lineage chain is byte-identical", JSON.stringify(await lineageChain(db, early.evaluation_id)) === chainBefore);
  check("…as-of reads before the correction still return the original value",
    (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, at(2))).map((o) => o.value_text).join() === "1.00,0.99");
  const again = await evaluate(at(2));
  check("…re-running the earlier evaluation after the correction reproduces its id and output", again.evaluation_id === early.evaluation_id && again.output_hash === early.output_hash && again.inserted === false);
  check("…and the later evaluation chains to the correction", late.evaluation_id !== early.evaluation_id &&
    (await lineageChain(db, late.evaluation_id)).features[0].observations.some((o) => o.observation_id === corr.observation_id));
  const redelivered = await recordObservation(db, ob("feed_a", "1.00", 2));
  check("a redelivery of the original, stamped before the correction, is a no-op flagged out_of_order (no third revision)",
    redelivered.inserted === false && redelivered.out_of_order === true &&
    (await db.prepare("SELECT COUNT(*) n FROM observations WHERE source_id = 'feed_a'").first("n")) === 2);
  check("a new value stamped before the latest revision is refused, not stored as current", await rejects(() =>
    recordObservation(db, ob("feed_a", "0.97", 2)), /out_of_order_restatement/));
  const reverted = await recordObservation(db, ob("feed_a", "1.00", 6));
  check("a revert stamped after the correction is a new revision and reads as current from then on", reverted.inserted === true &&
    (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, at(7))).map((o) => o.value_text).join() === "1.00,0.99" &&
    (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, at(5))).map((o) => o.value_text).join() === "0.98,0.99");
}

// ── references are validated: subject, look-ahead, resolved weights (#175 audit probes Q3–Q5) ──
{
  const { db, v } = await setup();
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "shadow run", at: "2026-12-01T00:00:00Z" });
  const mine = await recordObservation(db, base({ source_id: "feed_a", value_text: "1.00", status: "observed", observed_at: "2026-12-01T00:00:00Z", ingested_at: "2026-12-02T00:00:00Z" }));
  const other = await recordObservation(db, base({ subject_id: "asset:other", source_id: "feed_a", value_text: "5.00", status: "observed", observed_at: "2026-12-01T00:00:00Z", ingested_at: "2026-12-02T00:00:00Z" }));
  const F = { ...S, feature_key: "price_consensus", definition_version: "1", value_text: "1.00", unit: "USD", status: "observed",
    window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-01T00:00:00Z", sampling: { interval_seconds: null, expected: 1, present: 1, gaps: [] },
    computed_at: "2026-12-03T00:00:00Z", age_seconds: 0, missingness: [], disagreement: null };
  check("Q4: a feature cannot link another subject's observation", await rejects(() => recordFeature(db, F, [other.observation_id]), /input_subject_mismatch/));
  check("a feature cannot link an observation that does not exist", await rejects(() => recordFeature(db, F, ["0".repeat(64)]), /input_observation_missing/));
  check("Q5: a feature cannot use an observation ingested after it was computed (no look-ahead)",
    await rejects(() => recordFeature(db, { ...F, computed_at: "2026-12-01T12:00:00Z" }, [mine.observation_id]), /input_after_computation/));
  const fid = await recordFeature(db, F, [mine.observation_id]);
  check("a superseding feature must name an existing feature of the same subject and key",
    await rejects(() => recordFeature(db, { ...F, computed_at: "2026-12-04T00:00:00Z", supersedes_id: "1".repeat(64) }, [mine.observation_id]), /superseded_feature_missing/) &&
    await rejects(() => recordFeature(db, { ...F, feature_key: "other_key", computed_at: "2026-12-04T00:00:00Z", supersedes_id: fid }, [mine.observation_id]), /superseded_feature_mismatch/));
  const E = { ...S, version_id: v.version_id, params_hash: v.params_hash, as_of: "2026-12-05T00:00:00Z", status: "complete",
    resolved_weights: { liquidity: 1 }, coverage: { value: 1 }, feature_ids: [fid],
    dimensions: [{ key: "liquidity", state: "assessed", severity: 10, direction: "higher_is_more_risk", horizon: "P30D" }] };
  check("Q3: a complete evaluation with weights the registry does not have is refused",
    await rejects(() => recordEvaluation(db, { ...E, resolved_weights: { liquidity: 7, made_up: 3 } }), /resolved_weights_not_registered/));
  check("Q3: a complete evaluation with no dimensions is refused", await rejects(() => recordEvaluation(db, { ...E, dimensions: [] }), /complete_without_dimensions/));
  check("Q3: a complete evaluation with empty resolved weights is refused", await rejects(() => recordEvaluation(db, { ...E, resolved_weights: {} }), /resolved_weights_required/));
  check("a weightless method form is refused when the registered aggregation has weights",
    await rejects(() => recordEvaluation(db, { ...E, resolved_weights: { method: "worst_of" } }), /resolved_weights_not_registered/));
  check("an evaluation cannot use another subject's feature, a missing feature, or one computed after its as-of",
    await rejects(() => recordEvaluation(db, { ...E, subject_id: "asset:other" }), /input_subject_mismatch/) &&
    await rejects(() => recordEvaluation(db, { ...E, feature_ids: ["2".repeat(64)] }), /input_feature_missing/) &&
    await rejects(() => recordEvaluation(db, { ...E, as_of: "2026-12-02T00:00:00Z" }), /input_after_as_of/));
  const ok = await recordEvaluation(db, E);
  check("a valid evaluation with registered weights, its own features and dimensions is recorded", ok.inserted === true);
  check("an abstained evaluation may carry empty resolved weights (nothing was combined)", (await recordEvaluation(db, { ...E, as_of: "2026-12-06T00:00:00Z", status: "abstained",
    abstention_reason: "required_dimension_insufficient", resolved_weights: {}, dimensions: [] })).inserted === true);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
