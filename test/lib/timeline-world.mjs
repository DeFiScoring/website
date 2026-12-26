/* One synthetic database with an asset history for the timeline route (#218): three registry
 * assets rated daily by a synthetic stablecoin model whose version changes and is rolled back.
 *   input  rated, moved by its inputs, left out of one day's snapshot, then an override
 *   model  same inputs every day; only the model version moves it
 *   thin   never has a price, so it is never rated
 * Days are December 2026; each day's snapshot is as of 12:00. Nothing here describes a real asset.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { mintRegistryId, applyEvent } from "../../worker/lib/registry-lifecycle.js";
import { registerFamily, registerVersion, transition } from "../../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../../worker/lib/class-gate.js";
import { recordObservation, recordFeature } from "../../worker/lib/lineage.js";
import { runPublicationJob } from "../../worker/lib/snapshot.js";
import { reviewChange, runShadow, startCanary, promote, rollback } from "../../worker/lib/model-change.js";
import { syntheticEvidence } from "../fixtures/lineage/evidence.mjs";
import { PARAMS, evaluator, GATE_ARTIFACTS } from "../fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const T = (d, h = 0) => new Date(Date.UTC(2026, 11, d) + h * 3600000).toISOString();
const FAM = "stablecoin-risk", CL = "stablecoin", COHORT = "timeline-synthetic", EVAL = { [FAM]: evaluator };
export const NOW = Date.parse(T(12));

export async function buildTimelineWorld() {
  const db = new D1(path.join(root, "migrations"));
  let seed = 0x71e;
  const random = () => Uint8Array.from({ length: 16 }, () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24));
  const at0 = Date.parse(T(1)), prov = { sourceRef: "steward", observedAt: at0, recordedAt: at0 + 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture:timeline", evidenceHash: null };
  const ids = {};
  for (const n of ["input", "model", "thin"]) {
    ids[n] = await mintRegistryId(db, "asset", { random });
    await applyEvent(db, { eventKey: `tl:create:${n}`, op: "create-asset", reason: "fixture", args: { id: ids[n], effectiveAt: at0 }, prov });
  }
  const S = Object.fromEntries(Object.entries(ids).map(([n, id]) => [n, { subject_type: "asset", subject_id: id }])), all = Object.values(S);
  await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(1));
  const version = async (v, params, at) => {
    const r = await registerVersion(db, { family_id: FAM, version: v, class_label: CL, subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
    const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${v}: synthetic fixture change.\n` };
    for (const a of ARTIFACTS) await recordArtifact(db, r.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
    return r.version_id;
  };
  const v1 = await version("1.0.0", PARAMS, T(1));
  for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "fixture", at: T(1), gate: gateFor(db) });
  await recordGateEvent(db, CL, "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(1) });
  const contextFor = async () => ({ class: CL, coverage: 1, sources: 2, history_days: 60 });
  const put = async (s, day, price, share, hour = 11) => {
    for (const [metric_key, feature_key, unit, value] of [["price_usd", "price_consensus", "USD", price], ["top10_share", "top10_share", "ratio", share]]) {
      const status = value == null ? "unavailable" : "observed";
      const o = await recordObservation(db, { ...s, metric_key, unit, source_id: "feed_a", source_class: "market_feed", evidence: syntheticEvidence("market_feed"), value_text: value, status, observed_at: T(day, hour), ingested_at: T(day, hour) });
      await recordFeature(db, { ...s, feature_key, definition_version: "1", value_text: value, unit, status, window_start: T(day, hour), window_end: T(day, hour), sampling: {},
        computed_at: T(day, hour), age_seconds: 0, missingness: value == null ? [{ source_id: "feed_a", status }] : [], disagreement: null }, [o.observation_id]);
    }
  };
  const snapshots = {};
  const day = async (d, inputShare, { subjects = all, ...more } = {}) => {
    await put(S.input, d, "1.0000", inputShare); await put(S.model, d, "1.0000", "0.30"); await put(S.thin, d, null, "0.30");
    snapshots[d] = await publish(d, { subjects, ...more });
  };
  const publish = async (d, { subjects = all, published_at = T(d, 12), ...more } = {}) => {
    const r = await runPublicationJob(db, { cohort_id: COHORT, family_id: FAM, class_label: CL, subjects, as_of: T(d, 12), published_at, evaluators: EVAL, contextFor, ...more });
    if (r.state !== "published") throw new Error(JSON.stringify(r));
    return r.snapshot_id;
  };
  await day(2, "0.30");
  await day(3, "0.70"); // the inputs move `input`
  await day(4, "0.70", { subjects: [S.model, S.thin] }); // `input` is left out
  await day(5, "0.70");
  // Version 1.1.0 requires a dimension that is never assessed: everything v1 rates is withheld by the model.
  const v2 = await version("1.1.0", { ...PARAMS, dimensions: { ...PARAMS.dimensions, required: [...PARAMS.dimensions.required, "redemption"] } }, T(6));
  await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 1, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "fixture", at: T(6) });
  await transition(db, v2, "shadow", { actor_role: "model_owner", reason: "fixture", at: T(6) });
  await runShadow(db, { version_id: v2, cycles: [T(5, 12)], subjects: all, contextFor, evaluators: EVAL, at: T(6, 1) });
  await startCanary(db, { version_id: v2, subjects: all, fraction: 0.99, entry_criteria: { shadow_runs: 1 }, exit_criteria: { reviewed: true }, // no canary cycle is published here, so none is declared
    guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, actor_role: "model_owner", at: T(6, 2) });
  await promote(db, { version_id: v2, changelog: { what: "Redemption becomes required.", why: "Synthetic fixture.", expected_effect: "Items without it are not rated." }, actor_role: "model_owner", at: T(6, 3) });
  await day(6, "0.70");
  await rollback(db, { family_id: FAM, class_label: CL, actor_role: "model_owner", reason: "fixture", at: T(7) });
  await day(7, "0.70");
  await day(8, "0.30"); // same version as day 7; the stored attribution still names the rollback
  return { db, ids, S, v1, v2, snapshots, publish, put, cohort: COHORT };
}
