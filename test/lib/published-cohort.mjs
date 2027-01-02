/* A synthetic published cohort on the real migrations, for tests that need
 * snapshots made by the real publication job with recorded lineage. Every
 * value is invented. The model is the fixture of snapshot-cohort-25.mjs.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { registerFamily, registerVersion, transition } from "../../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../../worker/lib/lineage.js";
import { reviewChange, runShadow, startCanary, promote } from "../../worker/lib/model-change.js";
import { runPublicationJob } from "../../worker/lib/snapshot.js";
import { syntheticEvidence } from "../fixtures/lineage/evidence.mjs";
import { COHORT, PARAMS, evaluator, GATE_ARTIFACTS } from "../fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FAM = "stablecoin-risk";
export const EVALUATORS = { [FAM]: evaluator };
export { COHORT };
const DAY0 = Date.UTC(2026, 11, 1);
export const T = (d, h = 0) => new Date(DAY0 + d * 86400_000 + h * 3600_000).toISOString();

export async function publishedCohort(subjectIds) {
  const db = new D1(path.join(root, "migrations"));
  const subjects = subjectIds.map((subject_id) => ({ subject_type: "asset", subject_id }));
  await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const version = async (v, params, at) => {
    const r = await registerVersion(db, { family_id: FAM, version: v, class_label: "stablecoin", subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
    for (const a of ARTIFACTS) await recordArtifact(db, r.version_id, a, a === "model_card" ? { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${v}\n` } : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
    return r.version_id;
  };
  const v1 = await version("1.0.0", PARAMS, T(0));
  for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
  await recordGateEvent(db, "stablecoin", "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  const contextFor = (coverage = {}) => async (s) => ({ class: "stablecoin", coverage: coverage[s.subject_id] ?? 1, sources: 2, history_days: 60 });
  /** A corrected share for the day's cutoff, each on record a quarter of an hour after the one before. */
  const restated = {};
  const restate = async (d, inputs) => {
    const at = new Date(Date.parse(T(d, 11)) + (restated[d] = (restated[d] || 0) + 1) * 15 * 60_000).toISOString();
    for (const [subject_id, { share }] of Object.entries(inputs)) {
      const S = { subject_type: "asset", subject_id };
      await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: share, status: "observed", observed_at: T(d, 11), ingested_at: at });
      const old = db.db.prepare("SELECT feature_id FROM features WHERE subject_id = ? AND feature_key = 'top10_share' ORDER BY computed_at DESC").get(subject_id);
      const o = (await observationsAsOf(db, { ...S, metric_key: "top10_share" }, T(d, 12))).filter((x) => x.observed_at === T(d, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "top10_share", definition_version: "1", unit: "ratio", window_start: T(d, 11), window_end: T(d, 11), computed_at: at, required_sources: ["indexer_a"], min_sources: 1, tolerance: 0.01 }, o);
      await recordFeature(db, { ...feature, supersedes_id: old.feature_id }, input_observation_ids);
    }
  };
  const w = {
    db, v1, subjects, evaluators: EVALUATORS,
    /** inputs: { [subject_id]: { price, share } }; a null price is recorded as unavailable. */
    async publish(d, inputs = {}, { coverage, only = subjects, cohort_id = COHORT, published_at, revision_of = null, revision_reason = null } = {}) {
      if (revision_of) await restate(d, inputs);
      else for (const S of cohort_id === COHORT ? subjects : []) {
        const { price = "0.9990", share = "0.10" } = inputs[S.subject_id] || {};
        const observe = (metric_key, unit, source_id, source_class, value_text) => recordObservation(db, { ...S, metric_key, unit, source_id, source_class, evidence: syntheticEvidence(source_class), value_text,
          status: value_text == null ? "unavailable" : "observed", observed_at: T(d, 11), ingested_at: T(d, 11) });
        for (const feed of ["feed_a", "feed_b"]) await observe("price_usd", "USD", feed, "market_feed", price);
        await observe("top10_share", "ratio", "indexer_a", "indexer", share);
        for (const [metric, feature_key, unit, sources, min_sources] of [["price_usd", "price_consensus", "USD", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", "ratio", ["indexer_a"], 1]]) {
          const o = (await observationsAsOf(db, { ...S, metric_key: metric }, T(d, 12))).filter((x) => x.observed_at === T(d, 11));
          const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit, window_start: T(d, 11), window_end: T(d, 11), computed_at: T(d, 11), required_sources: sources, min_sources, tolerance: 0.01 }, o);
          await recordFeature(db, feature, input_observation_ids);
        }
      }
      const r = await runPublicationJob(db, { cohort_id, family_id: FAM, class_label: "stablecoin", subjects: only, as_of: T(d, 12), published_at: published_at || T(d, 12), evaluators: EVALUATORS, contextFor: contextFor(coverage), ...(revision_of ? { revision_of, revision_reason, revision: { revision_kind: "data_correction", actor_role: "data_steward" } } : {}) });
      if (r.state !== "published") throw new Error("the fixture did not publish: " + JSON.stringify(r).slice(0, 400));
      return r.snapshot_id;
    },
    /** A second model version, taken through review, shadow, canary and promotion. */
    async promote(params, d, cycle) {
      const v2 = await version("1.1.0", params, T(d));
      await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 1, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "fixture", at: T(d) });
      await transition(db, v2, "shadow", { actor_role: "model_owner", reason: "approved", at: T(d) });
      await runShadow(db, { version_id: v2, cycles: [T(cycle, 12)], subjects, contextFor: contextFor(), evaluators: EVALUATORS, at: T(d, 1) });
      await startCanary(db, { version_id: v2, subjects, fraction: 0.99, entry_criteria: { shadow_runs: 1 }, exit_criteria: { no_guardrail_breach: true },
        guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, actor_role: "model_owner", at: T(d, 2) });
      await promote(db, { version_id: v2, changelog: { what: "Fixture change.", why: "Synthetic fixture.", expected_effect: "Bands move." }, actor_role: "model_owner", at: T(d, 3) });
      return v2;
    },
  };
  return w;
}
