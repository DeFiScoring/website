/* Model-change attribution beyond band moves (#185): a change that withholds
 * items, its rollback, and items that are not comparable. Real migrations on the
 * node:sqlite D1 shim; the synthetic 25-subject cohort from #179.
 * v2 adds a required dimension the evaluator does not report: each item v1 rated
 * is then withheld by the model, not by the market. Two subjects lack prices on the
 * day and are withheld under both versions.
 * Standalone: `node test/model-attribution.mjs`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { ABSENT_LABEL } from "../worker/lib/asset-bands.js";
import { reviewChange, runShadow, startCanary, promote, rollback } from "../worker/lib/model-change.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const EVAL = { "stablecoin-risk": evaluator };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk";
const db = new D1(path.join(root, "migrations"));
const MISSING = new Set([0, 1]);

await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function newVersion(version, params, at) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: "stablecoin", subject_types: ["asset"], params,
    author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
  // Each version records its own card (the change is described in it); review refuses an unchanged card.
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}: synthetic fixture change.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
const v1 = await newVersion("1.0.0", PARAMS, T(0));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "first version via readiness gate", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, "stablecoin", "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

async function ingest(day) {
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i], inp = inputsFor(i, { day, unavailable: MISSING });
    for (const [src, val] of inp.price) await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed",
      value_text: val, status: val == null ? "unavailable" : "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer",
      value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(db, { ...S, metric_key: metric }, T(day, 12))).filter((o) => o.observed_at === T(day, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11), required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(db, feature, input_observation_ids);
    }
  }
  return T(day, 12);
}
const contextFor = async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 });
const job = async (as_of) => getSnapshot(db, (await runPublicationJob(db, { cohort_id: COHORT, family_id: FAM, class_label: "stablecoin",
  subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor })).snapshot_id);
const idOf = (i) => i.subject.id;
const missingIds = [...MISSING].map((i) => SUBJECTS[i].subject_id);

// ── baseline under v1 ──────────────────────────────────────────────────────
const a1 = await ingest(1);
const s1 = await job(a1);
const ratedV1 = s1.items.filter((i) => i.state === "rated").map(idOf);
check("baseline: v1 rates every subject with prices; the two without are withheld", ratedV1.length === 23 && missingIds.every((id) => !ratedV1.includes(id)), ratedV1.length);
check("baseline: the first version carries no attribution (nothing replaced)", s1.items.every((i) => !i.attribution));

// ── v2 promoted: one more required dimension, never reported ───────────────
const P2 = { ...PARAMS, dimensions: { ...PARAMS.dimensions, required: [...PARAMS.dimensions.required, "redemption"] } };
const v2 = await newVersion("1.1.0", P2, T(2));
await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 1, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "fixture", at: T(2) });
await transition(db, v2, "shadow", { actor_role: "model_owner", reason: "approved", at: T(2) });
await runShadow(db, { version_id: v2, cycles: [a1], subjects: SUBJECTS, contextFor, evaluators: EVAL, at: T(2, 1) });
await startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.2, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles: 1 },
  guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, actor_role: "model_owner", at: T(2, 2) });
await promote(db, { version_id: v2, changelog: { what: "Redemption becomes a required dimension.", why: "Synthetic fixture.", expected_effect: "Items without a redemption assessment are not rated." }, actor_role: "model_owner", at: T(3) });
const s2 = await job(await ingest(3));
check("after promotion no item is rated (the new required dimension is never assessed)", s2.items.every((i) => i.state !== "rated"), s2.items.map((i) => i.state));
const attr2 = s2.items.filter((i) => i.attribution);
check("exactly the items v1 rates on the same features carry attribution", JSON.stringify(attr2.map(idOf)) === JSON.stringify(ratedV1), attr2.map(idOf));
check("a model-caused withholding is attributed as model_change, cause promotion, not comparable",
  attr2.every((i) => i.attribution.kind === "model_change" && i.attribution.cause === "promotion" && i.attribution.previous_version_id === v1 && i.attribution.comparable === false), attr2[0]?.attribution);
check("the attribution keeps v1's band label as the previous label", attr2.every((i) => i.attribution.previous_label && i.attribution.previous_label !== ABSENT_LABEL));
check("items withheld under both versions carry no attribution (no change to attribute)", s2.items.filter((i) => missingIds.includes(idOf(i))).every((i) => !i.attribution));
check("a withheld item never shows a band or an overall value because of its attribution", attr2.every((i) => i.overall == null && i.label === ABSENT_LABEL));
const rc2 = [];
for (const it of s2.items) rc2.push((await reconstruct(db, s2.snapshot.snapshot_id, it.subject.type, it.subject.id, EVAL)).equal);
check("every attributed item still reconstructs", rc2.every(Boolean));

// ── rollback: v1 restored; the same items are rated again, attributed to the rollback ─
const rb = await rollback(db, { family_id: FAM, class_label: "stablecoin", actor_role: "model_owner", reason: "rehearsal", at: T(4) });
check("rollback restores v1", rb.restored_version_id === v1 && rb.withdrawn_version_id === v2);
const s3 = await job(await ingest(4));
const attr3 = s3.items.filter((i) => i.attribution);
check("after rollback v1 rates the same subjects again", JSON.stringify(s3.items.filter((i) => i.state === "rated").map(idOf)) === JSON.stringify(ratedV1));
check("exactly those items carry rollback attribution naming the withdrawn version", JSON.stringify(attr3.map(idOf)) === JSON.stringify(ratedV1) &&
  attr3.every((i) => i.attribution.cause === "rollback" && i.attribution.previous_version_id === v2 && i.attribution.comparable === false && i.attribution.previous_label === ABSENT_LABEL), attr3[0]?.attribution);
check("a rollback-attributed item is not read as a band move (previous label is the absent label)", attr3.every((i) => i.attribution.previous_label === ABSENT_LABEL));
const old = await getSnapshot(db, s2.snapshot.snapshot_id);
check("the withdrawn version's snapshot keeps its own attribution and is marked withdrawn", old.items.every((i) => i.model_withdrawn === true) &&
  old.items.filter((i) => i.attribution).every((i) => i.attribution.cause === "promotion"));

// ── a later ordinary cycle: no model change since the last publication's version ─
const s4 = await job(await ingest(5));
check("later cycles keep comparing against the withdrawn version while the restored one stays active (same rule as after a promotion)",
  s4.items.filter((i) => i.attribution).every((i) => i.attribution.cause === "rollback"));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
