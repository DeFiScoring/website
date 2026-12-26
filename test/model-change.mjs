/* Model change control (#185). Real migrations on the node:sqlite D1 shim;
 * the synthetic 25-subject cohort from #179. Two versions differ in one band
 * floor, so the band changes are known in advance.
 * Standalone: `node test/model-change.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, classReadiness, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, currentSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { bandFor, REFERENCE_BANDS, BAND_LABELS, ABSTENTION_CONTRACT, REASON_CODES } from "../worker/lib/asset-bands.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { migrationsWithout } from "./lib/migrations-without.mjs";
import { handleV1Models } from "../worker/handlers/v1/models.js";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { featuresAsOf, decideFor } from "../worker/lib/snapshot.js";
import { recordVersionReview, activationMissing } from "../worker/lib/model-monitoring.js";
import { recordValidation } from "../worker/lib/model-validation.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  paramDiff, reviewChange, runShadow, impactReport, canarySubset, startCanary, canaryPlan, checkGuardrails, canaryObservations, canaryVsControl,
  promote, rollback, listTransitionsPublic, changelog, candidateState, ChangeControlError,
  publishCanaryCycle, publishAfterPromotion, promotionObservations,
} from "../worker/lib/model-change.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
async function throwsCode(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }
async function throwsMsg(fn) { try { await fn(); return ""; } catch (e) { return String(e.message); } }
const EVAL = { "stablecoin-risk": evaluator };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk";
const db = new D1(path.join(root, "migrations"));
const env = { HEALTH_DB: db };

// ── v1 active through the readiness gate (first version of the class: no change control) ──
await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function newVersion(version, params, at, author_ref) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: "stablecoin", subject_types: ["asset"], params,
    author_role: "risk_research", author_ref, card_ref: "docs/models/cards/stablecoin.md" }, at);
  // Each version records its own card (the change is described in it); review refuses an unchanged card.
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}: synthetic fixture change.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
const v1 = await newVersion("1.0.0", PARAMS, T(0));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "first version via readiness gate", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, "stablecoin", "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
check("the first version of a class reaches active through the readiness gate alone", (await classReadiness(db, "stablecoin")).ready);

async function ingest(day) {
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i], inp = inputsFor(i, { day });
    for (const [src, val] of inp.price) await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
      value_text: val, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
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
const job = (as_of, extra = {}) => runPublicationJob(db, { cohort_id: COHORT, family_id: FAM, class_label: "stablecoin",
  subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });
const asOf0 = await ingest(0), asOf1 = await ingest(1);
const snap0 = await getSnapshot(db, (await job(asOf0)).snapshot_id);

// ── v2: one band floor moved (high 60 → 55) ────────────────────────────────
const P2 = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 55 } : { ...b })) };
const T2 = { ...REFERENCE_BANDS, bands: P2.bands };
const v2 = await newVersion("1.1.0", P2, T(2));
check("the parameter diff names the one changed leaf", JSON.stringify(paramDiff(PARAMS, P2)) === JSON.stringify([{ path: "bands.1.floor", from: 60, to: 55 }]), paramDiff(PARAMS, P2));
check("a new version starts as draft", (await candidateState(db, v2)) === "draft");

// reviewed change
check("draft → shadow without review is refused by the database", /change control/.test(await throwsMsg(() => transition(db, v2, "shadow", { actor_role: "model_owner", reason: "skip review", at: T(2) }))));
check("self-approval is rejected", (await throwsCode(() => reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { passed: 1 }, decision: "approved", reviewer_role: "risk_research", reason: "lgtm", at: T(2) }))) === "self_approval");
let rawSelf = null;
try { db.db.prepare("INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at) VALUES (?,?,?,?,?,?,?,?,?)")
  .run(v2, v1, "[]", "c", "a".repeat(64), "approved", "risk_research", "x", T(2)); } catch (e) { rawSelf = e.message; }
check("self-approval is also rejected by the database", /reviewer role must differ/.test(rawSelf || ""), rawSelf);
{
  // An unchanged card, and no card at all, are refused before any review is recorded.
  // (Each probe version carries its own hysteresis: byte-identical parameters are refused at registration, #176.)
  const same = await registerVersion(db, { family_id: FAM, version: "1.1.0-samecard", class_label: "stablecoin", subject_types: ["asset"], params: { ...P2, hysteresis: 7 },
    author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(2));
  const v1Card = JSON.parse(db.db.prepare("SELECT content_json FROM model_gate_artifacts WHERE version_id = ? AND artifact = 'model_card' ORDER BY artifact_row_id DESC LIMIT 1").get(v1).content_json);
  await recordArtifact(db, same.version_id, "model_card", v1Card, { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(2) });
  check("review refuses a candidate whose model card is identical to the replaced version's",
    (await throwsCode(() => reviewChange(db, { version_id: same.version_id, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "x", at: T(2) }))) === "card_not_updated");
  const none = await registerVersion(db, { family_id: FAM, version: "1.1.0-nocard", class_label: "stablecoin", subject_types: ["asset"], params: { ...P2, hysteresis: 8 },
    author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(2));
  check("review refuses a candidate with a card reference but no card artifact",
    (await throwsCode(() => reviewChange(db, { version_id: none.version_id, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "x", at: T(2) }))) === "card_required");
  check("neither refused candidate has a review row", db.db.prepare("SELECT COUNT(*) n FROM model_change_reviews WHERE version_id IN (?, ?)").get(same.version_id, none.version_id).n === 0);
}
const rv = await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 3, negative: 6, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "diff and card reviewed", at: T(2) });
check("an approved review records the parameter diff and card", rv.diff.length === 1 && (await candidateState(db, v2)) === "in_review");
await transition(db, v2, "shadow", { actor_role: "model_owner", reason: "approved change enters shadow", at: T(2) });

// never-shadowed candidate cannot reach canary
check("shadow → canary without a completed shadow run is refused", /change control/.test(await throwsMsg(() =>
  transition(db, v2, "canary", { actor_role: "model_owner", reason: "skip shadow", at: T(2), gate: gateFor(db) }))));

// shadow run and impact report
const before = (await currentSnapshot(db, COHORT, T(2))).snapshot.snapshot_id;
const impact = await runShadow(db, { version_id: v2, cycles: [asOf0, asOf1], subjects: SUBJECTS, contextFor, evaluators: EVAL, at: T(2, 6) });
{
  const shadowRows = db.db.prepare("SELECT evaluated_at, resolved_weights_json FROM model_evaluations WHERE version_id = ?").all(v2);
  const { resolvedWeightsFor } = await import("../worker/lib/lineage.js");
  const p2 = JSON.parse(db.db.prepare("SELECT params_json FROM model_versions WHERE version_id = ?").get(v2).params_json);
  check("shadow evaluations record when the shadow run evaluated them and the publication job's resolved weights",
    shadowRows.length === SUBJECTS.length * 2 && shadowRows.every((r) => r.evaluated_at === T(2, 6) && r.resolved_weights_json === JSON.stringify(resolvedWeightsFor(p2))),
    shadowRows[0]);
}
// Expected band changes, computed independently from the published v1 overall severities on the same features.
const expected = [];
for (const [as_of, snap] of [[asOf0, snap0], [asOf1, null]]) {
  const items = snap ? snap.items : (await getSnapshot(db, (await job(asOf1)).snapshot_id)).items;
  for (const it of items) if (it.overall != null && bandFor(it.overall.severity ?? it.overall, REFERENCE_BANDS) !== bandFor(it.overall.severity ?? it.overall, T2)) expected.push(`${as_of}|${it.subject.id}`);
}
const got = impact.band_changes.map((b) => `${b.as_of}|${b.subject_id}`).sort();
check("the impact report's band changes match the known set exactly", expected.length > 0 && JSON.stringify(got) === JSON.stringify(expected.sort()), { got, expected });
check("each band change names the labels before and after", impact.band_changes.every((b) => b.from === BAND_LABELS.elevated && b.to === BAND_LABELS.high), impact.band_changes[0]);
check("the impact report lists abstention and coverage changes (none for a band-floor change) and dimension moves (none)",
  impact.abstention_changes.length === 0 && impact.coverage_changes.length === 0 && impact.largest_dimension_moves.length === 0);
check("the impact report covers 2 cycles × 25 subjects", impact.decisions === 50 && impact.cycles.length === 2);
const sr = db.db.prepare("SELECT * FROM model_shadow_runs WHERE version_id = ?").get(v2);
check("the shadow run is stored with its impact hash and replay reference", sr && sr.impact_hash.length === 64 && sr.replay_ref === "pending" && sr.cycles === 2);
const shadowEvals = db.db.prepare("SELECT COUNT(*) n FROM model_evaluations WHERE version_id = ?").get(v2).n;
check("shadow evaluations are recorded in lineage", shadowEvals === 50, shadowEvals);
// Shadow outputs never public.
const latest = await (await handleSnapshots(new Request(`https://x/api/v1/snapshots/latest?cohort=${COHORT}`), env, { now: () => T(2, 7) })).text();
const byId = await (await handleSnapshots(new Request(`https://x/api/v1/snapshots/${JSON.parse(latest).snapshot.snapshot_id}`), env)).text();
const allSnaps = db.db.prepare("SELECT COUNT(*) n FROM risk_snapshot_items WHERE version_id = ?").get(v2).n;
check("shadow outputs appear in no public endpoint and no snapshot item", !latest.includes(v2) && !byId.includes(v2) && allSnaps === 0);
// Shadow outputs are private to the evaluation process: no public read model returns them (#185).
{
  const shadowIds = db.db.prepare("SELECT evaluation_id FROM model_evaluations WHERE version_id = ?").all(v2).map((r) => r.evaluation_id);
  const impactHash = db.db.prepare("SELECT impact_hash FROM model_shadow_runs WHERE version_id = ?").get(v2).impact_hash;
  const bodies = {};
  const v2e = encodeURIComponent(v2);
  for (const u of ["/api/v1/models", `/api/v1/models/${v2e}`, `/api/v1/models/${v2e}/transitions`, `/api/v1/models/changelog?family=${FAM}`]) {
    bodies[u] = await (await handleV1Models(new Request("https://x" + u), { HEALTH_DB: db }, { now: () => Date.parse(T(2, 7)) })).text();
  }
  const concrete = (p) => p.replace("{id}", encodeURIComponent(SUBJECTS[0].subject_id)).replace("{cohort}", COHORT);
  for (const { method, path: p } of V1_ROUTES.filter((r) => r.method === "GET")) {
    try { bodies[p] = await (await handleV1(new Request("https://x" + concrete(p)), { HEALTH_DB: db, DB: db }, { now: () => Date.parse(T(2, 7)) })).text(); }
    catch (e) { bodies[p] = `error: ${e.message}`; }
  }
  const sid = JSON.parse(latest).snapshot.snapshot_id;
  for (const u of [`/api/v1/snapshots/latest?cohort=${COHORT}`, `/api/v1/snapshots/${sid}`, ...SUBJECTS.slice(0, 3).map((S) => `/api/v1/snapshots/${sid}/items/asset/${encodeURIComponent(S.subject_id)}`),
    ...shadowIds.slice(0, 5).map((id) => `/api/v1/snapshots/${id}`)]) {
    bodies[u] = await (await handleSnapshots(new Request("https://x" + u), env, { now: () => T(2, 7) })).text();
  }
  const leaks = Object.entries(bodies).filter(([, b]) => shadowIds.some((id) => b.includes(id)) || b.includes(impactHash) || b.includes("model-impact/1") || b.includes("band_changes"));
  check(`shadow evaluations (${shadowIds.length} ids) and the impact report appear in no public read (${Object.keys(bodies).length} reads: models, every GET V1_ROUTES path, snapshots)`,
    shadowIds.length === 50 && leaks.length === 0, leaks.map(([u]) => u));
  const nonModel = Object.entries(bodies).filter(([u]) => !u.startsWith("/api/v1/models"));
  check("outside the registry listing, no public read names the shadow version", nonModel.every(([, b]) => !b.includes(v2)), nonModel.filter(([, b]) => b.includes(v2)).map(([u]) => u));
  const md = JSON.parse(bodies[`/api/v1/models/${v2e}`]).data;
  check("the parameter document of a version that was never active is withheld, with its hash still shown",
    md.params === null && md.params_withheld === "never_active" && /^[0-9a-f]{64}$/.test(md.params_hash), md);
  check("#178: the model read lists every abstention code, state and the absent label, for a version whose parameters are withheld too",
    JSON.stringify(md.abstention_contract) === JSON.stringify(ABSTENTION_CONTRACT) && md.abstention_contract.reasons.length === REASON_CODES.length, md.abstention_contract);
  {
    const active = JSON.parse(await (await handleV1Models(new Request(`https://x/api/v1/models/${encodeURIComponent(v1)}`), { HEALTH_DB: db }, { now: () => Date.parse(T(2, 7)) })).text()).data;
    check("#178: a version that has been active shows direction, horizon, band table and onboarding thresholds with their effective date",
      active.params.direction === "higher_is_more_risk" && active.params.horizon === "P30D" && active.params.bands.length === 5 && typeof active.params.onboarding.effective_from === "string" && !!active.abstention_contract, active.params);
  }
  check("the registry shows the shadow version's state and hash only (no evaluations, no impact)", md.state === "shadow" && !("evaluations" in md) && !("impact" in md) && md.transitions.every((t) => t.actor_role === "model_owner"), md);
}
check("running shadow publishes nothing new", (await currentSnapshot(db, COHORT, T(2, 7))).snapshot.snapshot_id !== undefined &&
  db.db.prepare("SELECT COUNT(*) n FROM risk_snapshots WHERE published_at > ?").get(asOf1).n === 0);

// canary
const subset = canarySubset(v2, SUBJECTS, 0.4);
check("the canary subset is deterministic and non-trivial", JSON.stringify(subset) === JSON.stringify(canarySubset(v2, SUBJECTS, 0.4)) && subset.length > 0 && subset.length < 25, subset.length);
check("guardrails must be declared before the canary starts", (await throwsCode(() => startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.4,
  entry_criteria: { shadow_runs: 1 }, exit_criteria: { cycles: 1 }, guardrails: { max_band_change_share: 0.5 }, actor_role: "model_owner", at: T(3) }))) === "guardrail_undeclared");
const GUARD = { max_band_change_share: 0.5, max_abstention_rate: 0.2, max_evaluation_failures: 0 };
const can = await startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.4, entry_criteria: { shadow_runs: 1, impact_reviewed: true },
  exit_criteria: { canary_cycles: 1, no_guardrail_breach: true }, guardrails: GUARD, actor_role: "model_owner", at: T(3) });
const plan = await canaryPlan(db, v2);
check("the plan records subset, rule, criteria and guardrails", JSON.stringify(plan.subject_ids) === JSON.stringify(subset) && /sha256/.test(plan.selection_rule) && plan.guardrails.max_abstention_rate === 0.2);
const asOf2 = await ingest(2);
const cs = await getSnapshot(db, (await job(asOf2, { canary: can })).snapshot_id);
const canaryItems = cs.items.filter((i) => i.model_role === "canary");
check("the canary snapshot serves the subset on the candidate and the rest on the active version",
  canaryItems.length === subset.length && canaryItems.every((i) => i.model_version === v2) && cs.items.filter((i) => i.model_role === "active").every((i) => i.model_version === v1));
{
  const rows0 = db.db.prepare("SELECT COUNT(*) n FROM risk_snapshots").get().n;
  const others = SUBJECTS.map((x) => x.subject_id).filter((id) => !subset.includes(id));
  const codes = [
    await throwsCode(() => job(asOf2, { canary: { version_id: v2, subject_ids: [...subset, others[0]] } })),
    await throwsCode(() => job(asOf2, { canary: { version_id: v2, subject_ids: subset.slice(1) } })),
    await throwsCode(() => job(asOf2, { canary: { version_id: v2, subject_ids: subset }, subjects: SUBJECTS.filter((x) => x.subject_id !== subset[0]) })),
    await throwsCode(() => job(asOf2, { canary: { version_id: v1, subject_ids: subset } })),
  ];
  check("#185 wiring: a canary publication whose subjects differ from the recorded plan (extra, missing, absent from the run, no plan) is refused with canary_plan_mismatch and writes nothing",
    codes.every((c) => c === "canary_plan_mismatch") && db.db.prepare("SELECT COUNT(*) n FROM risk_snapshots").get().n === rows0, codes);
  const { lineageChain } = await import("../worker/lib/lineage.js");
  const shadowId = db.db.prepare("SELECT evaluation_id FROM model_evaluations WHERE version_id = ? AND as_of = ? LIMIT 1").get(v2, asOf0).evaluation_id;
  const canaryId = db.db.prepare("SELECT evaluation_id FROM risk_snapshot_items WHERE snapshot_id = ? AND version_id = ? LIMIT 1").get(cs.snapshot.snapshot_id, v2).evaluation_id;
  check("#185 wiring: lineageChain with published_only refuses a shadow evaluation id and serves a published canary evaluation",
    (await throwsCode(() => lineageChain(db, shadowId, { published_only: true }))) === "evaluation_not_published" &&
    (await lineageChain(db, canaryId, { published_only: true }))?.evaluation_id === canaryId && (await lineageChain(db, shadowId))?.evaluation_id === shadowId);
}
const prevLabels = new Map((await getSnapshot(db, (await currentSnapshot(db, COHORT, T(1, 13))).snapshot.snapshot_id)).items.map((i) => [i.subject.id, i.label]));
const obs = canaryObservations(cs.items, prevLabels);
const g = await checkGuardrails(db, { version_id: v2, stage: "canary", observed: obs, snapshot_id: cs.snapshot.snapshot_id, at: T(3, 1) });
// S05-083: canary against an eligible control in the same snapshot
{
  const cmp = canaryVsControl(cs.items, prevLabels);
  check("S05-083: canary and control are the candidate- and active-served items of one snapshot, both eligible (previous label known)",
    cmp.comparable && cmp.canary.n === subset.length && cmp.canary.n + cmp.control.n + cmp.ineligible.length === cs.items.length, cmp);
  check("S05-083: the excess is the canary's band-change share minus the control's", Math.abs(cmp.excess_band_change_share - (cmp.canary.band_change_share - cmp.control.band_change_share)) < 1e-12, cmp);
  // Synthetic: a market move shifts every subject one band; the candidate adds nothing.
  const it = (id, role, label) => ({ subject: { id }, model_role: role, state: "rated", label });
  const prev = new Map(["a", "b", "c", "d"].map((x) => [x, "Low risk"]));
  const market = canaryVsControl([it("a", "canary", "Moderate risk"), it("b", "canary", "Moderate risk"), it("c", "active", "Moderate risk"), it("d", "active", "Moderate risk")], prev);
  check("S05-083: a market move seen equally in canary and control gives no excess (raw canary share alone would read 100%)",
    market.canary.band_change_share === 1 && market.excess_band_change_share === 0, market);
  const model = canaryVsControl([it("a", "canary", "Moderate risk"), it("b", "canary", "Low risk"), it("c", "active", "Low risk"), it("d", "active", "Low risk")], prev);
  check("S05-083: a change only in the canary shows as excess", model.excess_band_change_share === 0.5, model);
  const noControl = canaryVsControl([it("a", "canary", "Low risk"), it("e", "active", "Low risk")], prev);
  check("S05-083: without an eligible control the comparison is not comparable (null, never 0)", noControl.comparable === false && noControl.excess_band_change_share === null && noControl.ineligible.join() === "e", noControl);
}
// The figures behind a halt, on small synthetic groups with the answers worked out by hand.
{
  const LOW = "Low risk", MOD = "Moderate risk", not = "class_model_not_ready";
  const it = (id, model_role, label, o = {}) => ({ subject: { id }, model_role, state: "rated", label, class_label: "x", ...o });
  const off = (reasons) => ({ state: "withheld", label: "Not assessed", reasons });
  const prev = new Map([..."abcdefgh"].map((x) => [x, LOW]));
  // Canary: 5 items, 2 not rated, 1 because its model was not ready; 3 of the 4 with an earlier label changed.
  const canary = [it("a", "canary", LOW), it("b", "canary", MOD), it("c", "canary", null, off([not])), it("d", "canary", null, off(["input_stale"])), it("z", "canary", MOD)];
  // Control: 4 items, 1 not rated, 1 changed.
  const control = [it("e", "active", LOW), it("f", "active", LOW), it("g", "active", LOW), it("h", "active", null, off(undefined))];
  const o = canaryObservations([...canary, ...control], prev);
  check("canary figures by hand: 3 of 4 known labels changed, 2 of 5 not rated, 1 evaluation failure", o.band_change_share === 0.75 && o.abstention_rate === 0.4 && o.evaluation_failures === 1, o);
  const v = canaryVsControl([...canary, ...control], prev, { class_label: "x" });
  check("canary against control by hand: 3/4 against 1/4 changed, 2/4 against 1/4 not rated, one item without an earlier label left out",
    v.canary.n === 4 && v.control.n === 4 && v.excess_band_change_share === 0.5 && v.canary.abstention_rate === 0.5 && v.control.abstention_rate === 0.25 && v.excess_abstention_rate === 0.25 && v.ineligible.join() === "z", v);
  const mixed = canaryVsControl([it("a", "canary", LOW), it("e", "active", LOW), it("f", "active", MOD, { class_label: "y" }), it("g", "active", MOD, { class_label: undefined })], prev, { class_label: "x" });
  check("an item of another class is no control; one that states no class is", mixed.control.n === 2 && mixed.control.band_change_share === 0.5 && mixed.ineligible.join() === "f", mixed);

  const change = (comparable) => ({ attribution: { kind: "model_change", comparable } });
  const p = promotionObservations([it("a", "active", MOD, change(true)), it("b", "active", MOD, change(true)), it("c", "active", null, { ...off([not]), ...change(false) }), it("d", "active", MOD, change(false)),
    it("e", "active", null, off(["input_stale"])), it("f", "active", MOD, { attribution: { kind: "input_change", comparable: true } }), it("g", "active", LOW), it("h", "active", null, off(undefined))]);
  check("promotion figures by hand: 2 of 8 changed by the model, 1 of 8 withheld by the model, 1 evaluation failure", p.band_change_share === 0.25 && p.abstention_rate === 0.125 && p.evaluation_failures === 1, p);

  const dec = (state, label, ...sev) => ({ decision: { state, label, reasons: [], dimensions: sev.map((x) => ({ state: x === null ? "stale" : "assessed" })) },
    dims: sev.map((severity, i) => ({ key: `d${i}`, state: severity === null ? "stale" : "assessed", severity })) });
  const row = (subject_id, a, c) => ({ as_of: "2026-12-01", subject: { subject_type: "asset", subject_id }, a, c });
  const r = impactReport([row("a", dec("rated", LOW, 10, 20), dec("rated", MOD, 45, 12)), row("b", dec("withheld", "Not assessed", 10, null), dec("rated", LOW, 10, 30)),
    row("c", dec("withheld", "Not assessed", null, 5), dec("withheld", "Not assessed", null, 5)), row("d", dec("rated", LOW, 7, 7), dec("rated", LOW, 7, 9)),
    row("e", dec("rated", LOW, 3, 3), dec("rated", LOW, 3, 3))], { active: "v1", candidate: "v2" });
  check("impact report by hand: rates of each version, and only moves between two assessed values", r.shares.band_change === 0.4 && r.shares.abstention_rate_active === 0.4 && r.shares.abstention_rate_candidate === 0.2
    && r.coverage_changes.map((x) => [x.subject_id, x.from, x.to].join(":")).join() === "b:1:2" && r.largest_dimension_moves.map((m) => `${m.subject_id}${m.dimension}${m.delta}`).join() === "ad035,ad1-8,dd12", r);
  const share = (f) => { try { return canarySubset(v2, SUBJECTS, f).length; } catch (e) { return e.code; } };
  check("a canary never covers nobody or everybody by its stated fraction", [0, 1, -0.1, 1.5, NaN, undefined].every((f) => share(f) === "canary_fraction_out_of_range") && Number.isInteger(share(0.999)));
}
check("within the declared limits the canary is not halted", g.halted === false && (await candidateState(db, v2)) === "canary", { obs, g });

// promotion
check("promotion needs a complete changelog", (await throwsCode(() => promote(db, { version_id: v2, changelog: { what: "x" }, actor_role: "model_owner", at: T(4) }))) === "changelog_incomplete");
let rawActive = null;
try { db.db.prepare("INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)").run(v2, "canary", "active", "x", "x", T(4)); } catch (e) { rawActive = e.message; }
check("canary → active without a promotion record is refused by the database", /change control/.test(rawActive || ""), rawActive);
const pr = await promote(db, { version_id: v2, changelog: { what: "High band floor lowered from 60 to 55.", why: "Synthetic fixture change.", expected_effect: "Subjects at 55–59 move from Elevated to High." }, actor_role: "model_owner", at: T(4) });
check("promotion switches the active version atomically and retires the previous one",
  pr.previous_version_id === v1 && (await candidateState(db, v2)) === "promoted" && db.db.prepare("SELECT state FROM model_versions WHERE version_id = ?").get(v1).state === "retired");
check("the class stays ready under the new version", (await classReadiness(db, "stablecoin")).version_id === v2 && (await classReadiness(db, "stablecoin")).ready);
const asOf3 = await ingest(3);
const ps = await getSnapshot(db, (await job(asOf3)).snapshot_id);
check("the next snapshot records the new version", ps.items.every((i) => i.model_version === v2));
const attributed = ps.items.filter((i) => i.attribution);
const expectedAttr = ps.items.filter((i) => i.overall != null && bandFor(i.overall.severity ?? i.overall, REFERENCE_BANDS) !== bandFor(i.overall.severity ?? i.overall, T2)).map((i) => i.subject.id);
check("exactly the items whose band changed because of the model carry model_change attribution",
  attributed.length > 0 && JSON.stringify(attributed.map((i) => i.subject.id)) === JSON.stringify(expectedAttr) &&
  attributed.every((i) => i.attribution.kind === "model_change" && i.attribution.previous_version_id === v1 && i.attribution.previous_label === BAND_LABELS.elevated), { attributed: attributed.map((i) => i.subject.id), expectedAttr });
const allOk = [];
for (const it of ps.items) allOk.push((await reconstruct(db, ps.snapshot.snapshot_id, it.subject.type, it.subject.id, EVAL)).equal);
check("every post-promotion item still reconstructs", allOk.every(Boolean));
const cl = await changelog(db, FAM);
check("the promoted version has a public changelog entry linked to its card", cl.length === 1 && cl[0].version_id === v2 && cl[0].what && cl[0].why && cl[0].expected_effect && cl[0].card_ref);

// rollback rehearsal
const rb = await rollback(db, { family_id: FAM, class_label: "stablecoin", actor_role: "model_owner", reason: "rehearsal", at: T(5) });
{
  const back = JSON.parse(await (await handleV1Models(new Request(`https://x/api/v1/models/${encodeURIComponent(v1)}`), { HEALTH_DB: db }, { now: () => Date.parse(T(5)) })).text()).data;
  check("a version restored by rollback is in effect with no end date, and its parameters are public",
    back.state === "active" && back.effective.from !== null && back.effective.until === null && back.params !== null && !("params_withheld" in back), back.effective);
}
check("one rollback restores the previous version", rb.restored_version_id === v1 && db.db.prepare("SELECT state FROM model_versions WHERE version_id = ?").get(v1).state === "active" &&
  (await candidateState(db, v2)) === "rolled_back" && (await classReadiness(db, "stablecoin")).version_id === v1);
const asOf3b = (await job(asOf3)).snapshot_id;
const rs = await getSnapshot(db, asOf3b);
const v1Expect = ps.items.map((i) => ({ id: i.subject.id, label: i.attribution ? i.attribution.previous_label : i.label }));
check("the next snapshot equals what the previous version produces, with no deploy",
  rs.items.every((i) => i.model_version === v1) && JSON.stringify(rs.items.map((i) => ({ id: i.subject.id, label: i.label }))) === JSON.stringify(v1Expect));
const rbAttr = rs.items.filter((i) => i.attribution);
check("after rollback, exactly the items the promotion moved carry rollback attribution naming the withdrawn version and its label",
  JSON.stringify(rbAttr.map((i) => i.subject.id)) === JSON.stringify(attributed.map((i) => i.subject.id)) &&
  rbAttr.every((i) => i.attribution.kind === "model_change" && i.attribution.cause === "rollback" && i.attribution.previous_version_id === v2 &&
    i.attribution.previous_label === BAND_LABELS.high && i.attribution.comparable === true), rbAttr.map((i) => i.attribution));
check("promotion attribution names its cause and is comparable", attributed.every((i) => i.attribution.cause === "promotion" && i.attribution.comparable === true));
const old = await getSnapshot(db, ps.snapshot.snapshot_id);
check("snapshots produced by the withdrawn version stay readable and are marked", old.status === "ok" && old.items.every((i) => i.model_withdrawn === true) &&
  rs.items.every((i) => !i.model_withdrawn));
check("the changelog shows the withdrawn version", (await changelog(db, FAM))[0].withdrawn === true);
let rawRestore = null;
try { db.db.prepare("INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)").run(v2, "rolled_back", "active", "x", "x", T(5)); } catch (e) { rawRestore = e.message; }
check("a withdrawn version cannot be reactivated by hand", /not an allowed transition/.test(rawRestore || ""));

// guardrail trip
const P3 = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "elevated" ? { ...b, floor: 20 } : b.key === "moderate" ? { ...b, floor: 10 } : { ...b })) };
const v3 = await newVersion("1.2.0", P3, T(6));
await reviewChange(db, { version_id: v3, previous_version_id: v1, fixtures: { positive: 3 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed", at: T(6) });
await transition(db, v3, "shadow", { actor_role: "model_owner", reason: "shadow", at: T(6) });
const imp3 = await runShadow(db, { version_id: v3, cycles: [asOf3], subjects: SUBJECTS, contextFor, evaluators: EVAL, at: T(6, 1) });
check("a larger change shows a larger band-change share in shadow", imp3.shares.band_change > impact.shares.band_change, [imp3.shares, impact.shares]);
const can3 = await startCanary(db, { version_id: v3, subjects: SUBJECTS, fraction: 0.5, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles: 1 },
  guardrails: { max_band_change_share: 0.1, max_abstention_rate: 0.2, max_evaluation_failures: 0 }, actor_role: "model_owner", at: T(6, 2) });
const asOf4 = await ingest(4);
const prev4 = new Map(rs.items.map((i) => [i.subject.id, i.label]));
const cs3 = await getSnapshot(db, (await job(asOf4, { canary: can3 })).snapshot_id);
const g3 = await checkGuardrails(db, { version_id: v3, stage: "canary", observed: canaryObservations(cs3.items, prev4), snapshot_id: cs3.snapshot.snapshot_id, at: T(6, 3) });
check("the guardrail fixture halts the canary and records the reason", g3.halted && g3.breaches[0].metric === "band_change_share" &&
  (await candidateState(db, v3)) === "halted_by_guardrail" && db.db.prepare("SELECT COUNT(*) n FROM model_guardrail_events WHERE version_id = ?").get(v3).n === 1, g3);
check("a halted version cannot be promoted", (await throwsCode(() => promote(db, { version_id: v3, changelog: { what: "a", why: "b", expected_effect: "c" }, actor_role: "model_owner", at: T(7) }))) === "not_in_canary");

// rejected review
const v4 = await newVersion("1.3.0", { ...PARAMS, hysteresis: 2 }, T(8));
await reviewChange(db, { version_id: v4, previous_version_id: v1, fixtures: { positive: 1 }, decision: "rejected", reviewer_role: "model_reviewer", reason: "impact not justified", at: T(8) });
check("a rejected change is retired and reads as rejected", (await candidateState(db, v4)) === "rejected");

// #186: a shadow run applies each version's own exclusions, as publication does
{
  const v5 = await newVersion("1.3.5-exclusion", { ...PARAMS, hysteresis: 7 }, T(8));
  await recordArtifact(db, v5, "exclusions", { items: [{ id: "routed_elsewhere", description: "Wrapped representations (synthetic).", reason_code: "subject_model_mismatch", match: { field: "form", equals: "wrapped" } }] },
    { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(8) });
  await reviewChange(db, { version_id: v5, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed", at: T(8) });
  await transition(db, v5, "shadow", { actor_role: "model_owner", reason: "shadow", at: T(8) });
  const facts = async (x) => ({ ...(await contextFor(x)), facts: { form: x.subject_id === SUBJECTS[0].subject_id ? "wrapped" : "native" } });
  const imp = await runShadow(db, { version_id: v5, cycles: [asOf4], subjects: SUBJECTS, contextFor: facts, evaluators: EVAL, at: T(8, 1) });
  check("#186: a subject only the candidate excludes is reported in the shadow run as withheld with the exclusion's reason code, and no other subject is",
    imp.abstention_changes.length === 1 && imp.abstention_changes[0].subject_id === SUBJECTS[0].subject_id && imp.abstention_changes[0].to === "withheld" && imp.abstention_changes[0].reasons[0] === "subject_model_mismatch", imp.abstention_changes);
  await transition(db, v5, "retired", { actor_role: "model_owner", reason: "fixture done", at: T(8, 2) });
}

// S05-081: an approval is bound to the revision it reviewed
{
  const toCanary = async (vid, at) => {
    await transition(db, vid, "shadow", { actor_role: "model_owner", reason: "approved change enters shadow", at });
    await runShadow(db, { version_id: vid, cycles: [asOf4], subjects: SUBJECTS, contextFor, evaluators: EVAL, at });
    const plan = await startCanary(db, { version_id: vid, subjects: SUBJECTS, fraction: 0.4, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles: 1 },
      guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, actor_role: "model_owner", at });
    await job(await ingest(Math.floor((Date.parse(at) - Date.parse(T(0))) / 86400000)), { canary: { version_id: vid, subject_ids: plan.subject_ids } });
  };
  const CL = { what: "Hysteresis set.", why: "Synthetic fixture change.", expected_effect: "Fewer band flips." };
  const active = () => db.db.prepare("SELECT version_id FROM model_versions WHERE family_id = ? AND state = 'active'").get(FAM).version_id;
  check("S05-081 setup: v1 is active", active() === v1, active());

  // a. The card is replaced after approval: the approval no longer covers what would ship.
  const v5 = await newVersion("1.4.0", { ...PARAMS, hysteresis: 3 }, T(9));
  await reviewChange(db, { version_id: v5, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed", at: T(9) });
  await toCanary(v5, T(9, 1));
  await recordArtifact(db, v5, "model_card", { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion 1.4.0, edited after review.\n` }, { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(9, 2) });
  check("S05-081: a card recorded after the approval refuses promotion (card_changed_after_review)",
    (await throwsCode(() => promote(db, { version_id: v5, changelog: CL, actor_role: "model_owner", at: T(9, 3) }))) === "card_changed_after_review" && active() === v1);
  await reviewChange(db, { version_id: v5, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "re-reviewed with the edited card", at: T(9, 4) });
  const ok5 = await promote(db, { version_id: v5, changelog: CL, actor_role: "model_owner", at: T(9, 5) });
  check("S05-081: a fresh approval of the edited card allows the promotion", ok5.previous_version_id === v1 && active() === v5, ok5);

  // b. The approval was against a version that is no longer active.
  const v6 = await newVersion("1.5.0", { ...PARAMS, hysteresis: 4 }, T(10));
  await reviewChange(db, { version_id: v6, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed against v1", at: T(10) });
  await toCanary(v6, T(10, 1));
  const code = await throwsCode(() => promote(db, { version_id: v6, changelog: CL, actor_role: "model_owner", at: T(10, 2) }));
  check("S05-081: an approval against a version no longer active refuses promotion (review_base_changed)", code === "review_base_changed" && active() === v5, code);
  const rv6 = await reviewChange(db, { version_id: v6, previous_version_id: v5, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "re-reviewed against v5", at: T(10, 3) });
  const ok6 = await promote(db, { version_id: v6, changelog: CL, actor_role: "model_owner", at: T(10, 4) });
  check("S05-081: re-reviewed against the active version, with that diff, it promotes", JSON.stringify(rv6.diff) === JSON.stringify([{ path: "hysteresis", from: 3, to: 4 }]) && ok6.previous_version_id === v5 && active() === v6, rv6.diff);

  // #526 activation rule in promote(): every promotion above ran with no governance cutover recorded (rule not yet in force).
  db.db.prepare("INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES (1, ?, 'model_owner', 'fixture cutover', ?)").run(T(11), T(11));
  check("#526: a version created before the cutover still needs nothing more", (await activationMissing(db, v6, { cutover_at: T(11) })).length === 0);
  const hx = (c) => "sha256:" + c.repeat(64);
  const v7 = await newVersion("1.6.0", { ...PARAMS, hysteresis: 5 }, T(12), hx("a"));   // since the cutover the author is recorded (0088)
  await reviewChange(db, { version_id: v7, previous_version_id: v6, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reviewer_ref: hx("c"), reason: "reviewed", at: T(12) });
  await toCanary(v7, T(12, 1));
  const msg7 = await throwsMsg(() => promote(db, { version_id: v7, changelog: CL, actor_role: "model_owner", actor_ref: hx("d"), at: T(12, 2) }));
  check("#526: after the cutover, promote() refuses a version with no governance review and no 'Monitoring and review' card section",
    /^gate_not_passed/.test(msg7) && /governance_review_missing/.test(msg7) && /card_heading_missing:Monitoring and review/.test(msg7) && active() === v6, msg7);
  await recordVersionReview(db, { version_id: v7, tier: "tier_2", rubric: { published: true, calibrated: false, feeds_alerts: false }, review_by: T(40),
    retirement_conditions: ["Retire when a replacement version is promoted."], interval: { value: null, pending: "to be set after baseline measurement" },
    reference_window: { from: T(0), to: T(11) }, actor_role: "model_owner" }, { at: T(12, 3) });
  await recordArtifact(db, v7, "model_card", { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion 1.6.0: synthetic fixture change.\n\n## Monitoring and review\nIndicators: band distribution shift, band-change share, abstention by reason, coverage, stale or conflicting inputs, feature shift. Review interval: to be set after baseline measurement. Retirement conditions: as recorded with the version.\n` },
    { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(12, 4) });
  await reviewChange(db, { version_id: v7, previous_version_id: v6, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reviewer_ref: hx("c"), reason: "re-reviewed with the monitoring section", at: T(12, 5) });
  // #527: the cutover also puts independent validation in force (0065).
  const try7 = (at = T(12, 6)) => throwsMsg(() => promote(db, { version_id: v7, changelog: CL, actor_role: "model_owner", actor_ref: hx("d"), at }));
  const m0 = await try7();
  check("#527: governance review alone is not enough; promote() refuses with validation_missing", /^gate_not_passed/.test(m0) && /validation_missing \(separate_person/.test(m0) && !/governance_review_missing/.test(m0) && active() === v6, m0);
  // A promoter on file, so that the refusals below are about the validation (0088).
  db.db.prepare("INSERT INTO model_version_people (version_id, act, person_ref, at) VALUES (?, 'promote', ?, ?)").run(v7, hx("d"), T(12, 5));
  const rawEdge = (vid, at) => { try { db.db.prepare("INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?, 'canary', 'active', 'model_owner', 'raw', ?)").run(vid, at); return ""; } catch (e) { return e.message; } };
  check("#527: a raw transition row that skips promote() is refused by the database too", /no current independent validation/.test(rawEdge(v7, T(12, 6))) && active() === v6);
  const ph = `sha256:${db.db.prepare("SELECT params_hash h FROM model_versions WHERE version_id = ?").get(v7).h}`;
  const VAL = (extra = {}) => ({ version_id: v7, params_hash: ph, author_ref: hx("a"), author_role: "risk_research", validator_ref: hx("b"), validator_role: "independent_validator",
    independence: "separate_person", scopes: ["conceptual_soundness", "implementation_check"],
    evidence: [{ kind: "independent_oracle", ref: "synthetic/oracle", sha256: hx("e") }], outcome: "passed", findings: [], statement: "Synthetic fixture review.", at: T(12, 5), valid_until: T(30), ...extra });
  await recordValidation(db, VAL({ independence: "second_role" }));
  const m1 = await try7();
  check("#527: a second-role review does not meet the recorded policy", /independence_insufficient \(second_role < separate_person\)/.test(m1), m1);
  await recordValidation(db, VAL({ params_hash: hx("0") }));
  const m2 = await try7();
  check("#527: a validation of other parameters is stale, in code and in the database", /validation_stale_params/.test(m2) && /no current independent validation/.test(rawEdge(v7, T(12, 6))), m2);
  await recordValidation(db, VAL({ outcome: "failed", findings: [{ severity: "blocking", text: "synthetic" }] }));
  const m3 = await try7();
  check("#527: a failed validation blocks, in code and in the database", /validation_failed/.test(m3) && /no current independent validation/.test(rawEdge(v7, T(12, 6))), m3);
  await recordValidation(db, VAL({ valid_until: undefined }));
  const m4 = await try7(T(12 + 365, 6));
  check("#527: promote() refuses a validation older than the recorded 365 days, even with no expiry of its own", /validation_too_old/.test(m4) && active() === v6, m4);
  await recordValidation(db, VAL());
  const m5 = await try7(T(30));
  check("#527: at the exact expiry instant the validation no longer counts, in code and in the database", /validation_expired/.test(m5) && /no current independent validation/.test(rawEdge(v7, T(30))), m5);
  check("#527: nothing was activated by any refused attempt", active() === v6);
  const ok7 = await promote(db, { version_id: v7, changelog: CL, actor_role: "model_owner", actor_ref: hx("d"), at: T(12, 6) });
  check("#526/#527: with the review record, the card section and a current separate-person validation, the same version promotes", ok7.previous_version_id === v6 && active() === v7, ok7);
}

// role-only actors (#176/#185)
check("a change-control actor must be a role name, never a person",
  (await throwsCode(() => reviewChange(db, { version_id: v4, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "Jane Doe jane@example.com", reason: "x", at: T(11) }))) === "bad_role" &&
  (await throwsCode(() => rollback(db, { family_id: FAM, class_label: "stablecoin", actor_role: "Jane Doe", reason: "x", at: T(11) }))) === "bad_role");
check("a public rollback reason with contact details is refused before anything is written",
  (await throwsCode(() => rollback(db, { family_id: FAM, class_label: "stablecoin", actor_role: "model_owner", reason: "call jane@example.com", at: T(11) }))) === "reason_contains_contact" &&
  db.db.prepare("SELECT COUNT(*) n FROM model_rollbacks WHERE at = ?").get(T(11)).n === 0);

// attribution and immutability
const tr = await listTransitionsPublic(db, v2);
check("every transition is attributable to a role and carries a reason", tr.length >= 4 && tr.every((t) => t.actor_role && t.reason && t.at), tr);
let mut = 0;
for (const sql of ["UPDATE model_transitions SET actor_role = 'x'", "DELETE FROM model_promotions", "UPDATE model_change_reviews SET decision = 'approved'",
  "DELETE FROM model_shadow_runs", "UPDATE model_canary_plans SET guardrails_json = '{}'", "DELETE FROM model_guardrail_events", "DELETE FROM model_rollbacks"]) {
  try { db.db.exec(sql); } catch { mut++; }
}
check("transitions and every change-control record are immutable", mut === 7, mut);
check("errors are typed", (await throwsCode(() => promote(db, { version_id: "nope@1", changelog: {}, actor_role: "x" }))) === "unknown_version" && new ChangeControlError("x").code === "x");

// ── Rollback rehearsal without deployment (#185) ───────────────────────────
// Fixture versions only, in-memory D1, no deploy: v1 active → v2 reviewed, shadowed,
// canaried from its recorded plan (guardrails on the excess over control), promoted,
// published with the promotion-stage guardrail → rolled back → next publication.
// Then v3, whose promotion-stage guardrail breaches and rolls back by itself.
// Run once on the schema without migration 0046 and once on the full set.
const BEFORE_0046 = migrationsWithout(root, "0046_model_transition_guards.sql");
const sha = (x) => bytesToHex(sha256(new TextEncoder().encode(x)));
async function rehearse(label, dir) {
  const d = new D1(dir);
  const R = { label };
  await registerFamily(d, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const nv = async (version, params, at) => {
    const v = await registerVersion(d, { family_id: FAM, version, class_label: "stablecoin", subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
    const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}: rehearsal fixture.\n` };
    for (const a of ARTIFACTS) await recordArtifact(d, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
    return v.version_id;
  };
  const put = async (day) => {
    for (let i = 0; i < SUBJECTS.length; i++) {
      const S = SUBJECTS[i], inp = inputsFor(i, { day });
      for (const [src, val] of inp.price) await recordObservation(d, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"), value_text: val, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
      await recordObservation(d, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
      for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
        const obs = (await observationsAsOf(d, { ...S, metric_key: metric }, T(day, 12))).filter((o) => o.observed_at === T(day, 11));
        const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio", window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11), required_sources: sources, min_sources, tolerance: 0.01 }, obs);
        await recordFeature(d, feature, input_observation_ids);
      }
    }
    return T(day, 12);
  };
  const base = (as_of) => ({ cohort_id: COHORT, family_id: FAM, class_label: "stablecoin", subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor });
  const snapRows = () => d.db.prepare("SELECT s.snapshot_id, s.as_of, s.published_at, i.subject_id, i.version_id, i.item_json, i.item_hash FROM risk_snapshots s JOIN risk_snapshot_items i ON i.snapshot_id = s.snapshot_id ORDER BY s.snapshot_id, i.subject_id").all();
  const snapHash = () => sha(JSON.stringify(snapRows()));
  const active = () => d.db.prepare("SELECT version_id FROM model_versions WHERE family_id = ? AND state = 'active'").get(FAM)?.version_id;
  const toCanary = async (vid, prev, at, guardrails, fraction, cycle = T(1, 12)) => {
    await reviewChange(d, { version_id: vid, previous_version_id: prev, fixtures: { positive: 3, negative: 6, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "rehearsal review", at });
    await transition(d, vid, "shadow", { actor_role: "model_owner", reason: "approved change enters shadow", at });
    const impact = await runShadow(d, { version_id: vid, cycles: [cycle], subjects: SUBJECTS, contextFor, evaluators: EVAL, at });
    if (typeof fraction === "function") fraction = fraction(impact);
    return startCanary(d, { version_id: vid, subjects: SUBJECTS, fraction, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles: 1 }, guardrails, actor_role: "model_owner", at });
  };

  const v1 = await nv("1.0.0", PARAMS, T(0));
  for (const st of ["shadow", "canary", "active"]) await transition(d, v1, st, { actor_role: "model_owner", reason: "first version via readiness gate", at: T(0), gate: gateFor(d) });
  await recordGateEvent(d, "stablecoin", "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  await runPublicationJob(d, base(await put(0)));
  await runPublicationJob(d, base(await put(1)));

  // v2: canary from the recorded plan
  const P2r = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 55 } : { ...b })) };
  const v2 = await nv("1.1.0", P2r, T(2));
  const GUARD = { max_band_change_share: 0.5, max_abstention_rate: 0.2, max_evaluation_failures: 0 };
  const plan2 = await toCanary(v2, v1, T(2), GUARD, 0.4);
  R.caller_subset_refused = await throwsCode(() => publishCanaryCycle(d, { version_id: v2, publish: { ...base(T(2, 12)), canary: { version_id: v2, subject_ids: SUBJECTS.map((x) => x.subject_id) } }, at: T(2, 13) }));
  const c2 = await publishCanaryCycle(d, { version_id: v2, publish: base(await put(2)), at: T(2, 13) });
  const cs2 = await getSnapshot(d, c2.snapshot_id);
  R.canary = { basis: c2.basis, halted: c2.halted, subset: plan2.subject_ids.length, canary_items: cs2.items.filter((i) => i.model_role === "canary").length,
    canary_ids_match_plan: JSON.stringify(cs2.items.filter((i) => i.model_role === "canary").map((i) => i.subject.id).sort()) === JSON.stringify(plan2.subject_ids),
    observed: c2.observed, raw: c2.raw };

  // promote v2 and publish under the promotion-stage guardrail
  R.self_promotion = await throwsCode(() => promote(d, { version_id: v2, changelog: { what: "High floor 60 to 55.", why: "Rehearsal.", expected_effect: "55-59 move to High." }, actor_role: "risk_research", at: T(3) }));
  await promote(d, { version_id: v2, changelog: { what: "High floor 60 to 55.", why: "Rehearsal.", expected_effect: "55-59 move to High." }, actor_role: "model_owner", at: T(3) });
  const p3 = await publishAfterPromotion(d, { version_id: v2, publish: base(await put(3)), at: T(3, 13) });
  const s3 = await getSnapshot(d, p3.snapshot_id);
  R.after_promotion = { halted: p3.halted, active: active(), items_on_v2: s3.items.every((i) => i.model_version === v2), attributed: s3.items.filter((i) => i.attribution?.kind === "model_change").length, observed: p3.observed };

  // rollback v2 → v1, no deploy
  const hashBefore = snapHash(), rowsBefore = snapRows().length;
  const rb = await rollback(d, { family_id: FAM, class_label: "stablecoin", actor_role: "model_owner", reason: "rehearsal: withdraw 1.1.0", at: T(4) });
  const hashAfter = snapHash();
  const old3 = await getSnapshot(d, p3.snapshot_id);
  const n4 = await runPublicationJob(d, base(await put(4)));
  const s4 = await getSnapshot(d, n4.snapshot_id);
  // Independent v1 evaluation of the same stored features (not the attribution's previous_label).
  let indep = 0;
  for (const it of s4.items) {
    const S = SUBJECTS.find((x) => x.subject_id === it.subject.id);
    const feats = await featuresAsOf(d, S, T(4, 12));
    const own = decideFor({ params: PARAMS, features: feats, evaluator, subject: S, ctx: await contextFor(S), class_label: "stablecoin", as_of: T(4, 12), gate_passed: true, state: "active" });
    if (own.decision.label === it.label && own.decision.state === it.state) indep++;
  }
  const moved = s4.items.filter((i) => i.attribution?.kind === "model_change");
  R.rollback = { restored: rb.restored_version_id === v1, withdrawn: rb.withdrawn_version_id === v2, active: active(),
    old_snapshots_byte_identical: hashBefore === hashAfter && rowsBefore === snapRows().length - s4.items.length, old_snapshot_hash: hashBefore.slice(0, 16),
    v2_snapshot_readable_and_marked: old3.status === "ok" && old3.items.every((i) => i.model_withdrawn === true && i.model_version === v2),
    v2_snapshot_keeps_promotion_attribution: old3.items.filter((i) => i.attribution?.kind === "model_change").every((i) => i.attribution.cause === "promotion" && i.attribution.previous_version_id === v1) &&
      old3.items.filter((i) => i.attribution?.kind === "model_change").length === R.after_promotion.attributed,
    next_items_on_v1: s4.items.every((i) => i.model_version === v1 && !i.model_withdrawn),
    next_matches_independent_v1: indep === s4.items.length, items: s4.items.length,
    next_rollback_attribution: moved.length > 0 && moved.every((i) => i.attribution.cause === "rollback" && i.attribution.previous_version_id === v2), rollback_attributed: moved.length };
  R.guardrails_after_rollback = {
    v2_events: d.db.prepare("SELECT COUNT(*) n FROM model_guardrail_events WHERE version_id = ?").get(v2).n,
    v2_canary_cycle: await throwsCode(() => publishCanaryCycle(d, { version_id: v2, publish: base(T(4, 12)), at: T(4, 13) })),
    v2_promote: await throwsCode(() => promote(d, { version_id: v2, changelog: { what: "a", why: "b", expected_effect: "c" }, actor_role: "model_owner", at: T(4, 13) })),
    v1_post_promotion_check: await throwsCode(() => publishAfterPromotion(d, { version_id: v1, publish: base(T(4, 12)), at: T(4, 13) })),
  };

  // v3: wide change; canary limits on the excess pass, the promotion-stage guardrail breaches → automatic rollback
  const P3r = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "elevated" ? { ...b, floor: 20 } : b.key === "moderate" ? { ...b, floor: 10 } : { ...b })) };
  const v3 = await nv("1.2.0", P3r, T(5));
  // Fixture: a small canary whose subset under-represents the movers (picked from the shadow impact
  // report) passes the declared limit; the full cohort after promotion shows the breach the canary
  // could not see. The limit is declared before the canary starts, as always.
  const asOf5 = await put(5);
  const LIMIT3 = 0.3;
  let frac3 = null, cohortShare3 = null;
  await toCanary(v3, v1, T(5, 12), { max_band_change_share: LIMIT3, max_abstention_rate: 0.2, max_evaluation_failures: 0 }, (impact) => {
    const movers = new Set(impact.band_changes.map((b) => b.subject_id));
    cohortShare3 = movers.size / SUBJECTS.length;
    frac3 = [0.5, 0.4, 0.3, 0.2, 0.1].find((f) => { const sub = canarySubset(v3, SUBJECTS, f); return sub.length >= 3 && sub.filter((x) => movers.has(x)).length / sub.length < LIMIT3; });
    return frac3;
  }, asOf5);
  const c3 = await publishCanaryCycle(d, { version_id: v3, publish: base(asOf5), at: T(5, 13) });
  await promote(d, { version_id: v3, changelog: { what: "Lower elevated and moderate floors.", why: "Rehearsal.", expected_effect: "Many items move up." }, actor_role: "model_owner", at: T(6) });
  const p6 = await publishAfterPromotion(d, { version_id: v3, publish: base(await put(6)), at: T(6, 13) });
  const ev3 = d.db.prepare("SELECT stage, metric FROM model_guardrail_events WHERE version_id = ?").all(v3);
  const n7 = await getSnapshot(d, (await runPublicationJob(d, base(await put(7)))).snapshot_id);
  R.promotion_guardrail = { canary_fraction: frac3, shadow_cohort_share: cohortShare3, limit: LIMIT3, canary_observed: c3.observed.band_change_share, canary_basis: c3.basis, canary_halted: c3.halted, promotion_halted: p6.halted, breaches: p6.breaches.map((b) => `${b.metric} ${b.observed} > ${b.limit}`),
    event_stage: ev3.map((e) => e.stage).join(","), auto_rolled_back: p6.rolled_back?.restored_version_id === v1 && p6.rolled_back?.withdrawn_version_id === v3, active: active(),
    next_on_v1: n7.items.every((i) => i.model_version === v1), next_cause: [...new Set(n7.items.filter((i) => i.attribution?.kind === "model_change").map((i) => `${i.attribution.cause}:${i.attribution.previous_version_id}`))].join(","),
    v3_state: await candidateState(d, v3), v3_snapshot_marked: (await getSnapshot(d, p6.snapshot_id)).items.every((i) => i.model_withdrawn === true) };
  const rbReason = d.db.prepare("SELECT actor_role, reason FROM model_rollbacks ORDER BY rollback_id DESC LIMIT 1").get();
  R.promotion_guardrail.rollback_actor = rbReason.actor_role;

  // Stale rollback row: v4 promoted (v1 retired), then a raw retired → active for v1 reusing the last rollback row.
  const v4 = await nv("1.3.0", { ...PARAMS, hysteresis: 7 }, T(8));
  R.not_canary_cycle = await throwsCode(() => publishCanaryCycle(d, { version_id: v4, publish: base(T(7, 12)), at: T(8) }));
  await toCanary(v4, v1, T(8), { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, 0.4);
  await publishCanaryCycle(d, { version_id: v4, publish: base(await put(8)), at: T(8, 13) });
  await promote(d, { version_id: v4, changelog: { what: "Hysteresis 3.", why: "Rehearsal.", expected_effect: "Fewer flips." }, actor_role: "model_owner", at: T(9) });
  const raw = (st) => { try { d.db.prepare("INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)").run(v1, "retired", "active", "model_owner", st, T(10)); return "accepted"; } catch (e) { return /not an allowed transition/.test(e.message) ? "refused" : e.message; } };
  R.stale_rollback_while_v4_active = raw("stale reuse");
  await transition(d, v4, "retired", { actor_role: "model_owner", reason: "rehearsal: retire by hand", at: T(10) });
  R.stale_rollback_after_v4_retired = raw("stale reuse after retirement");
  R.transitions_attributable = d.db.prepare("SELECT actor_role FROM model_transitions").all().every((t) => /^[a-z][a-z0-9_]{0,47}$/.test(t.actor_role));
  return R;
}
// ── A suspension, thin evidence and a blind guardrail (#185, #186) ─────────
{
  const { recordGateEvent, classReadiness, gateFor: gate } = await import("../worker/lib/class-gate.js");
  const { judgedCanaryCycles } = await import("../worker/lib/model-change.js");
  const LIMITS = { max_band_change_share: 0.5, max_abstention_rate: 0.2, max_evaluation_failures: 0 };
  const LOG = { what: "Band floor moved.", why: "Synthetic fixture.", expected_effect: "Some items change band." };
  const floor = (f) => ({ ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: f } : { ...b })) });
  const world = async () => {
    const d = new D1(path.join(root, "migrations"));
    await registerFamily(d, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
    const nv = async (version, params, at) => {
      const v = await registerVersion(d, { family_id: FAM, version, class_label: "stablecoin", subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
      for (const a of ARTIFACTS) await recordArtifact(d, v.version_id, a, a === "model_card" ? { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}\n` } : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
      return v.version_id;
    };
    const put = async (day) => {
      for (let i = 0; i < SUBJECTS.length; i++) {
        const S = SUBJECTS[i], inp = inputsFor(i, { day }), seen = { observed_at: T(day, 11), ingested_at: T(day, 11), status: "observed" };
        for (const [src, val] of inp.price) await recordObservation(d, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"), value_text: val, ...seen });
        await recordObservation(d, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: inp.share, ...seen });
        for (const [metric, feature_key, required_sources, min_sources, unit] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2, "USD"], ["top10_share", "top10_share", ["indexer_a"], 1, "ratio"]]) {
          const obs = (await observationsAsOf(d, { ...S, metric_key: metric }, T(day, 12))).filter((o) => o.observed_at === T(day, 11));
          const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit, window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11), required_sources, min_sources, tolerance: 0.01 }, obs);
          await recordFeature(d, feature, input_observation_ids);
        }
      }
      return T(day, 12);
    };
    const v1 = await nv("1.0.0", PARAMS, T(0));
    for (const s of ["shadow", "canary", "active"]) await transition(d, v1, s, { actor_role: "model_owner", reason: "first version", at: T(0), gate: gate(d) });
    await recordGateEvent(d, "stablecoin", "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
    const pub = (as_of, cohort_id = COHORT) => ({ cohort_id, family_id: FAM, class_label: "stablecoin", subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor });
    const review = (v, prev, at) => reviewChange(d, { version_id: v, previous_version_id: prev, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed", at });
    const shadow = (v, cycles, at, subjects = SUBJECTS) => runShadow(d, { version_id: v, cycles, subjects, contextFor, evaluators: EVAL, at });
    const canary = async (v, prev, cycle, at, guardrails = LIMITS, canary_cycles = 1) => {
      await review(v, prev, at);
      await transition(d, v, "shadow", { actor_role: "model_owner", reason: "approved", at });
      await shadow(v, [cycle], at);
      return startCanary(d, { version_id: v, subjects: SUBJECTS, fraction: 0.4, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles }, guardrails, actor_role: "model_owner", at });
    };
    const cycle = async (v, day, cohort) => { const a = await put(day); return publishCanaryCycle(d, { version_id: v, publish: pub(a, cohort), at: a }); };
    const up = (v, at) => promote(d, { version_id: v, changelog: LOG, actor_role: "model_owner", at });
    const suspend = (v, at) => recordGateEvent(d, "stablecoin", "suspended", { version_id: v, actor_role: "model_reviewer", reason: "defect in a feature", at });
    const rated = async (a) => (await getSnapshot(d, (await runPublicationJob(d, pub(a))).snapshot_id)).items.filter((i) => i.state === "rated").length;
    return { d, nv, put, v1, pub, review, shadow, canary, cycle, up, suspend, rated };
  };

  { // a suspension outlives promotion, rollback and the guardrails
    const w = await world(), a0 = await w.put(0);
    check("setup: the class is rated before the suspension", (await w.rated(a0)) === 25);
    const v2 = await w.nv("1.1.0", floor(55), T(1));
    await w.canary(v2, w.v1, a0, T(1));
    await w.cycle(v2, 2);
    await w.suspend(w.v1, T(3));
    const n = () => w.d.db.prepare("SELECT COUNT(*) n FROM risk_snapshots").get().n, before = n();
    check("a suspended class refuses a promotion (class_suspended)", (await throwsCode(() => w.up(v2, T(3, 1)))) === "class_suspended");
    check("a suspended class refuses a canary cycle, and nothing is published", (await throwsCode(() => w.cycle(v2, 3))) === "class_suspended" && n() === before && (await candidateState(w.d, v2)) === "canary");
    await recordGateEvent(w.d, "stablecoin", "passed", { version_id: w.v1, actor_role: "model_reviewer", reason: "defect fixed", at: T(4) });
    await w.up(v2, T(4, 1));
    check("once a recorded gate decision ends the suspension the promotion goes through", (await classReadiness(w.d, "stablecoin")).ready);
    await w.suspend(v2, T(5));
    check("a suspended class refuses the post-promotion cycle, so the suspension is not read as a model failure",
      (await throwsCode(async () => publishAfterPromotion(w.d, { version_id: v2, publish: w.pub(await w.put(6)), at: T(6, 12) }))) === "class_suspended");
    const rb = await rollback(w.d, { family_id: FAM, class_label: "stablecoin", actor_role: "model_owner", reason: "withdraw the version", at: T(7) });
    const r = await classReadiness(w.d, "stablecoin");
    check("a rollback of a suspended class restores the version and keeps the suspension", rb.restored_version_id === w.v1 && !r.ready && r.gate_state === "suspended" && r.version_id === w.v1, r);
    check("the next publication after that rollback rates nothing", (await w.rated(await w.put(8))) === 0);
  }
  { // evidence that shows nothing
    const w = await world(), a0 = await w.put(0);
    await runPublicationJob(w.d, w.pub(a0));
    const v2 = await w.nv("1.1.0", floor(55), T(1));
    await w.review(v2, w.v1, T(1));
    await transition(w.d, v2, "shadow", { actor_role: "model_owner", reason: "approved", at: T(1) });
    const codes = [await throwsCode(() => w.shadow(v2, [a0], T(1), [])), await throwsCode(() => w.shadow(v2, [], T(1))), await throwsCode(() => w.shadow(v2, [a0, a0], T(1))),
      await throwsCode(() => w.shadow(v2, [T(2)], T(1))), await throwsCode(() => w.shadow(v2, ["zzz"], T(1)))];
    check("a shadow run over no subjects, no cycles, a repeated, future or unreadable cycle is refused and not recorded",
      codes.join() === "shadow_set_empty,shadow_set_empty,shadow_cycle_repeated,shadow_cycle_not_past,shadow_cycle_not_past" && w.d.db.prepare("SELECT COUNT(*) n FROM model_shadow_runs").get().n === 0, codes);
  }
  { // declared exit criteria
    const w = await world(), a0 = await w.put(0);
    await runPublicationJob(w.d, w.pub(a0));
    const v2 = await w.nv("1.1.0", floor(55), T(1));
    await w.canary(v2, w.v1, a0, T(1), LIMITS, 2);
    await w.cycle(v2, 2);
    const m = await throwsMsg(() => w.up(v2, T(2, 13)));
    check("a promotion with fewer canary cycles than its plan declares is refused", /^exit_criteria_not_met.*canary_cycles 1 of 2/.test(m), m);
    await w.cycle(v2, 3);
    check("with the declared cycles published it promotes", (await w.up(v2, T(3, 13))).version_id === v2);
  }
  { // a first cycle has nothing to compare with
    const w = await world(), a0 = await w.put(0);
    const v2 = await w.nv("1.1.0", floor(41), T(1));
    await w.canary(v2, w.v1, a0, T(1), { max_band_change_share: 0, max_abstention_rate: 1, max_evaluation_failures: 0 });
    const g = await w.cycle(v2, 2, "new-cohort");
    check("a canary cycle with no earlier snapshot reports the band change as unmeasured, not as 0",
      g.observed.band_change_share === null && JSON.stringify(g.unmeasured) === '["band_change_share"]' && !g.halted && g.basis === "canary_only", g.observed);
    check("and does not count towards the exit criteria", (await judgedCanaryCycles(w.d, v2)) === 0 && (await throwsCode(() => w.up(v2, T(2, 13)))) === "exit_criteria_not_met");
    check("a null metric nobody declared unmeasured is still refused", (await throwsCode(() => checkGuardrails(w.d, { version_id: v2, stage: "canary", observed: g.observed, at: T(3) }))) === "guardrail_metric_missing");
  }
  { // a band change only the new model causes halts the canary in the cycle itself
    const w = await world(), a0 = await w.put(0);
    await runPublicationJob(w.d, w.pub(a0));
    const v2 = await w.nv("1.1.0", floor(41), T(1));
    await w.canary(v2, w.v1, a0, T(1), { max_band_change_share: 0.1, max_abstention_rate: 1, max_evaluation_failures: 0 });
    const g = await w.cycle(v2, 2), x = g.comparison.excess_band_change_share;
    check("a canary that changes bands more than the control does is halted in its own cycle, on that excess",
      g.basis === "excess_over_control" && x > 0.1 && g.observed.band_change_share === x && g.halted && g.breaches.map((b) => b.metric).join() === "band_change_share" && (await candidateState(w.d, v2)) === "halted_by_guardrail", g);
    check("…and can then neither run another cycle nor be promoted", (await throwsCode(() => w.cycle(v2, 3))) === "not_in_canary" && (await throwsCode(() => w.up(v2, T(3, 1)))) === "not_in_canary");
  }
  { // the shadow run must be against the version being replaced
    const w = await world(), a0 = await w.put(0);
    await runPublicationJob(w.d, w.pub(a0));
    const v2 = await w.nv("1.1.0", floor(55), T(1)), v3 = await w.nv("1.2.0", floor(50), T(1));
    await w.canary(v2, w.v1, a0, T(1)); await w.canary(v3, w.v1, a0, T(1));
    const a2 = (await w.cycle(v2, 2), T(2, 12)); await w.cycle(v3, 3);
    await w.up(v2, T(4));
    await w.review(v3, v2, T(5));
    check("a new review does not replace a shadow run against a version that is no longer active", (await throwsCode(() => w.up(v3, T(5, 1)))) === "shadow_base_changed");
    await w.shadow(v3, [a2], T(6));
    check("a shadow run repeated from canary against the active version lets it promote", (await w.up(v3, T(6, 1))).previous_version_id === v2);
  }
}

const R1 = await rehearse("before 0046", BEFORE_0046);
const R2 = await rehearse("with 0046", path.join(root, "migrations"));
console.log("REHEARSAL " + JSON.stringify([R1, R2]));
for (const R of [R1, R2]) {
  const L = `[${R.label}]`;
  check(`${L} canary publication refuses a caller-supplied subset; the plan's subset is used`, R.caller_subset_refused === "canary_subset_from_plan_only" && R.canary.canary_ids_match_plan && R.canary.canary_items === R.canary.subset, R.canary);
  check(`${L} canary guardrails are judged on the excess over the eligible control and stay within limits`, R.canary.basis === "excess_over_control" && R.canary.halted === false, R.canary);
  check(`${L} a version not in canary (draft) cannot be published as a canary`, R.not_canary_cycle === "not_in_canary", R.not_canary_cycle);
  check(`${L} the authoring role cannot promote its own change`, R.self_promotion === "self_promotion", R.self_promotion);
  check(`${L} after promotion the publication is on v2, attributed, and the promotion-stage guardrail holds`, R.after_promotion.items_on_v2 && R.after_promotion.attributed > 0 && R.after_promotion.halted === false && /1\.1\.0$/.test(R.after_promotion.active), R.after_promotion);
  check(`${L} rollback restores v1 in one step with no deploy`, R.rollback.restored && R.rollback.withdrawn && /1\.0\.0$/.test(R.rollback.active), R.rollback);
  check(`${L} every snapshot published before the rollback is byte-identical after it`, R.rollback.old_snapshots_byte_identical, R.rollback);
  check(`${L} the v2 snapshot stays readable, marked withdrawn, and keeps its promotion attribution`, R.rollback.v2_snapshot_readable_and_marked && R.rollback.v2_snapshot_keeps_promotion_attribution, R.rollback);
  check(`${L} the next publication names v1 and equals an independent v1 evaluation of the same features`, R.rollback.next_items_on_v1 && R.rollback.next_matches_independent_v1, R.rollback);
  check(`${L} the next publication attributes reverted bands to the rollback of v2`, R.rollback.next_rollback_attribution, R.rollback);
  check(`${L} after rollback: no guardrail event is invented for v2, v2 cannot canary or be promoted, v1 is not under a promotion guardrail`,
    R.guardrails_after_rollback.v2_events === 0 && R.guardrails_after_rollback.v2_canary_cycle === "not_in_canary" && R.guardrails_after_rollback.v2_promote === "not_in_canary" && R.guardrails_after_rollback.v1_post_promotion_check === "no_promotion_record", R.guardrails_after_rollback);
  check(`${L} a promotion-stage breach records a promotion event and rolls back by itself; the next publication is on v1, attributed to the rollback of v3`,
    R.promotion_guardrail.promotion_halted && R.promotion_guardrail.event_stage.split(",").every((x) => x === "promotion") && R.promotion_guardrail.auto_rolled_back &&
    /1\.0\.0$/.test(R.promotion_guardrail.active) && R.promotion_guardrail.next_on_v1 && R.promotion_guardrail.next_cause === `rollback:${FAM}@1.2.0` &&
    R.promotion_guardrail.v3_state === "halted_by_guardrail" && R.promotion_guardrail.v3_snapshot_marked && R.promotion_guardrail.rollback_actor === "guardrail", R.promotion_guardrail);
  check(`${L} every transition in the rehearsal names a role`, R.transitions_attributable);
}
check("[before 0046] a stale rollback row can still be reused by raw SQL (the gap)", R1.stale_rollback_after_v4_retired === "accepted", R1);
check("[with 0046] a stale rollback row is refused while another version is active and after it is retired",
  R2.stale_rollback_while_v4_active === "refused" && R2.stale_rollback_after_v4_retired === "refused", R2);

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
