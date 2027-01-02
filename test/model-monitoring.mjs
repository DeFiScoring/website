/* #526 tiers, review-by, retirement conditions and monitoring indicators
 * (worker/lib/model-monitoring.js), on the real registry, lineage and
 * snapshot code over the node:sqlite D1 shim, plus the proposed tables in
 * test/fixtures/model-monitoring/proposed-model-monitoring.sql.
 * Synthetic series for one model: stable; a band step change under one
 * version; rising abstention from one reason code; a shifted input feature;
 * a version past review-by; indicators with no limit.
 * Standalone: `node test/model-monitoring.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels, LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, CARD_HEADINGS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob } from "../worker/lib/snapshot.js";
import { promote, publishMonitored } from "../worker/lib/model-change.js";
import { createItem, ITEM_TYPES } from "../worker/lib/review-queue.js";
import * as M from "../worker/lib/model-monitoring.js";
import { recordValidation } from "../worker/lib/model-validation.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
// The tables are migration 0045 (slot allocated by S03 on #200), so the real migrations create them.
const fresh = () => new D1(path.join(root, "migrations"));
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk", CLASS = "stablecoin";
const EVAL = { [FAM]: evaluator };
const MON_CARD = "## Monitoring and review\nIndicators: band distribution shift, band-change share, abstention by reason, coverage, stale or conflicting inputs, feature shift. " +
  "Review interval: to be set after baseline measurement. Retirement conditions: as recorded with the version.\n";

// ── rubric, refused words, review records (pure) ────────────────────────────
check("rubric: published and calibrated → tier_1", M.tierFor({ published: true, calibrated: true, feeds_alerts: false }) === "tier_1");
check("rubric: published, ordinal, no alerts → tier_2", M.tierFor({ published: true, calibrated: false, feeds_alerts: false }) === "tier_2");
check("rubric: not published → tier_3", M.tierFor({ published: false, calibrated: false, feeds_alerts: true }) === "tier_3");
{ let e = null; try { M.tierFor({ published: true }); } catch (x) { e = x.message; } check("rubric: an unanswered question is refused, never assumed", /must be answered/.test(String(e)), e); }
check("every review interval is marked 'to be set after baseline measurement'",
  M.TIERS.every((t) => M.REVIEW_INTERVALS[t].value === null && M.REVIEW_INTERVALS[t].pending === "to be set after baseline measurement"));
const REVIEW = (version_id, extra = {}) => ({ version_id, tier: "tier_2", rubric: { published: true, calibrated: false, feeds_alerts: false },
  review_by: T(2), retirement_conditions: ["Retire when a replacement version is promoted."], interval: M.PENDING,
  reference_window: { from: T(0), to: T(1, 23) }, actor_role: "model_owner", ...extra });
check("a complete review record has no problems", M.reviewProblems(REVIEW("x")).length === 0, M.reviewProblems(REVIEW("x")));
check("no retirement condition → refused", M.reviewProblems(REVIEW("x", { retirement_conditions: [] })).includes("retirement_condition_required"));
check("a tier that disagrees with the rubric → refused", M.reviewProblems(REVIEW("x", { tier: "tier_1" })).includes("tier_disagrees_with_rubric"));
check("a measured interval needs its source", M.reviewProblems(REVIEW("x", { interval: { value: "P90D" } })).includes("interval_without_source"));
check("a review presented as certification is refused", M.reviewProblems(REVIEW("x", { retirement_conditions: ["Retire when no longer certified compliant."] })).some((p) => p.startsWith("refused_word:")));
check("review states: overdue after review-by, current before, retired when retired",
  M.versionReviewState({ review_by: T(2) }, "active", T(3)) === "overdue" && M.versionReviewState({ review_by: T(2) }, "active", T(1)) === "current" &&
  M.versionReviewState({ review_by: T(2) }, "retired", T(3)) === "retired");
check("due_soon only once a notice period is set (unset → never due_soon)",
  M.versionReviewState({ review_by: T(2) }, "active", T(1, 12)) === "current" && M.versionReviewState({ review_by: T(2) }, "active", T(1, 12), { notice_ms: 86400_000 }) === "due_soon");
check("card section: missing heading is reported", M.monitoringSectionProblems(GATE_ARTIFACTS.model_card.markdown).includes("card_heading_missing:Monitoring and review"));
check("card section: present and filled → no problems", M.monitoringSectionProblems(GATE_ARTIFACTS.model_card.markdown + "\n" + MON_CARD).length === 0);

// ── registry: v1 through the gate with a review; activation rule for new versions ──
const db = fresh();
await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function newVersion(version, at, { card = MON_CARD } = {}) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: CLASS, subject_types: ["asset"],
    // Each version needs its own parameter hash (the registry refuses duplicates), so later versions vary hysteresis.
    params: version === "1.0.0" ? PARAMS : { ...PARAMS, hysteresis: Number(version.split(".")[0]) },
    author_role: "risk_research", author_ref: "sha256:" + "a".repeat(64), card_ref: "docs/models/cards/stablecoin.md" }, at);
  const md = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n${card}\nVersion ${version}: synthetic fixture.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? md : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
db.db.prepare("INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES (1, ?, 'model_owner', 'fixture cutover', ?)").run(T(0), T(0));
const cutover_at = await M.governanceCutover(db);
const GATE = M.reviewGateFor(db, gateFor(db), { cutover_at });
const v1 = await newVersion("1.0.0", T(0));
for (const s of ["shadow", "canary"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: GATE });
{
  let e = null;
  try { await transition(db, v1, "active", { actor_role: "model_owner", reason: "fixture", at: T(0), gate: GATE }); } catch (x) { e = x; }
  check("a new version without tier, review-by and retirement conditions cannot become active", e?.code === "gate_not_passed" && /governance_review_missing/.test(String(e?.message)), e?.message);
}
await M.recordVersionReview(db, REVIEW(v1), { at: T(0) });
{
  let e = null;
  try { await transition(db, v1, "active", { actor_role: "model_owner", reason: "around promote()", at: T(0), gate: GATE }); } catch (x) { e = x; }
  check("after the cutover a direct transition to active is refused even when its gate passes", e?.code === "change_control_required" && /only through promote\(\)/.test(e.message), e?.message);
  e = null;
  try { await transition(db, v1, "active", { actor_role: "model_owner", reason: "a gate that always passes", at: T(0), gate: async () => [] }); } catch (x) { e = x; }
  check("…and so is one with a gate that checks nothing; the version stays in canary", e?.code === "change_control_required" && (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(v1).first()).state === "canary");
  // promote() alone is not enough: #527 needs a validation record as well.
  e = null;
  try { await promote(db, { version_id: v1, changelog: { what: "first version", why: "synthetic fixture", expected_effect: "none; first publication" }, actor_role: "model_owner", actor_ref: "sha256:" + "d".repeat(64), at: T(0) }); } catch (x) { e = x; }
  check("#527: with the review but no validation record, promote() is refused and the version stays in canary", /validation_missing|no current independent validation/.test(`${e?.code} ${e?.message} ${JSON.stringify(e?.detail ?? e?.reasons ?? "")}`)
    && (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(v1).first()).state === "canary", e?.message);
  const hx = (c) => "sha256:" + c.repeat(64);
  await recordValidation(db, { version_id: v1, params_hash: `sha256:${db.db.prepare("SELECT params_hash h FROM model_versions WHERE version_id = ?").get(v1).h}`,
    author_ref: hx("a"), author_role: "risk_research", validator_ref: hx("b"), validator_role: "independent_validator", independence: "separate_person",
    scopes: ["conceptual_soundness", "implementation_check"], evidence: [{ kind: "independent_oracle", ref: "synthetic/oracle", sha256: hx("e") }],
    outcome: "passed", findings: [], statement: "Synthetic fixture review.", at: T(0), valid_until: T(30) });
}
await promote(db, { version_id: v1, changelog: { what: "first version", why: "synthetic fixture", expected_effect: "none; first publication" }, actor_role: "model_owner", actor_ref: "sha256:" + "d".repeat(64), at: T(0) });
check("the first version of a class is promoted with a changelog entry", (await db.prepare("SELECT previous_version_id, changelog_json FROM model_promotions WHERE version_id = ?").bind(v1).first())?.changelog_json.includes("first version"));
await recordGateEvent(db, CLASS, "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
check("with a review record it becomes active", (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(v1).first()).state === "active");
{
  // Two ways around that rule: a family that calls itself outside the gate, and a version that claims to be older than the cutover.
  const refused = async (f) => { try { await f(); return null; } catch (x) { return x; } };
  const outside = (d, family_id, at) => registerFamily(d, { family_id, quantity: "risk_severity", description: "synthetic", outside_gate: 1 }, at);
  const draft = (d, family_id, at, version = "1.0.0") => registerVersion(d, { family_id, version, class_label: CLASS, subject_types: ["asset"], params: { ...PARAMS, hysteresis: 7 }, author_role: "risk_research", author_ref: d.cutover === false ? undefined : "sha256:" + "a".repeat(64) }, at);
  const activate = (d, id, at) => transition(d, id, "active", { actor_role: "model_owner", reason: "fixture", at });
  await outside(db, "side-door", T(0, 2));
  const side = (await draft(db, "side-door", T(0, 2), "legacy-2026")).version_id;
  const e = await refused(() => activate(db, side, T(0, 2)));
  check("after the cutover a new family registered outside the gate cannot go from draft to active",
    e?.code === "change_control_required" && (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(side).first()).state === "draft", e?.message);
  const back = await refused(() => draft(db, FAM, T(-1), "8.0.0"));
  check("a rated version registered after the cutover cannot carry an earlier date, which would exempt it from review and validation",
    back?.code === "registration_backdated" && !(await db.prepare("SELECT 1 FROM model_versions WHERE version_id = ?").bind(`${FAM}@8.0.0`).first()), back?.message);
  check("…whatever its family: promote() applies the same exemption outside the gate", (await refused(() => draft(db, "side-door", T(-1), "legacy-2025")))?.code === "registration_backdated");
  check("…nor a date that cannot be read", (await refused(() => draft(db, FAM, "yesterday", "8.0.0")))?.code === "registration_backdated");

  // A cutover recorded today for a later day: versions registered in between are really older than it.
  const ahead = fresh();
  await registerFamily(ahead, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  ahead.db.prepare("INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES (1, ?, 'model_owner', 'fixture cutover', ?)").run(T(10), T(5));
  check("a version registered between the recording and a later cutover date is accepted; one dated before the recording is not",
    (await refused(() => draft(ahead, FAM, T(6)))) === null && (await refused(() => draft(ahead, FAM, T(4), "2.0.0")))?.code === "registration_backdated");

  // Unchanged: the legacy models, and everything while no cutover is recorded.
  check("the legacy models can still be registered after the cutover", (await refused(() => registerLegacyModels(db, T(0, 3)))) === null);
  const open = Object.assign(fresh(), { cutover: false });
  await outside(open, "side-door", T(0));
  check("without a cutover an outside-gate family still activates directly, and any date is accepted",
    (await refused(async () => activate(open, (await draft(open, "side-door", T(-9), "legacy-2026")).version_id, T(0)))) === null);
}
{
  const v9 = await newVersion("9.0.0", T(0, 1), { card: "" });
  await M.recordVersionReview(db, REVIEW(v9), { at: T(0, 1) });
  const miss = await M.activationMissing(db, v9, { cutover_at });
  check("a new version whose card lacks 'Monitoring and review' cannot become active", miss.some((m) => m.includes("card_heading_missing:Monitoring and review")), miss);
  let e = null;
  try { db.db.exec("UPDATE model_version_reviews SET tier = 'tier_3'"); } catch (x) { e = x.message; }
  check("review records are append-only (schema trigger)", /append-only/.test(String(e)), e);
}
{
  // Legacy versions (created before the cutover) are exempt; the back-fill gives them a record.
  const ldb = fresh();
  await registerLegacyModels(ldb, T(-30));
  const active = LEGACY_MODELS.filter((m) => m.target_state === "active").map((m) => `${m.family.family_id}@${m.version}`);
  const miss = await Promise.all(active.map((id) => M.activationMissing(ldb, id, { cutover_at: T(0) })));
  check("legacy versions created before the cutover are exempt", miss.every((m) => m.length === 0), miss);
  const noCut = await M.activationMissing(ldb, active[0], { cutover_at: null });
  check("without a recorded cutover every version is checked (fail closed)", noCut.length > 0, noCut);
}

{
  // The back-fill plan: reviewed answers become records; a version without answers stays pending.
  const active = LEGACY_MODELS.filter((m) => m.target_state === "active").map((m) => ({ version_id: `${m.family.family_id}@${m.version}` }));
  const answers = { [active[0].version_id]: { rubric: { published: true, calibrated: false, feeds_alerts: true }, review_by: T(90), retirement_conditions: ["Retire when the replacement model is promoted."], actor_role: "model_owner" } };
  const plan = M.backfillPlan(active, answers);
  check("back-fill: answered legacy version → ready record with tier from the rubric; others pending, never defaulted",
    plan[0].status === "ready" && plan[0].record.tier === "tier_1" && plan[0].record.interval === M.PENDING && plan.slice(1).every((p) => p.status === "pending_owner_answers" && p.record === null), plan);
}

// ── the series ──────────────────────────────────────────────────────────────
// Peg is 1.0000 everywhere (severity 0), so the band is the concentration band:
// subjects 1–15 share 0.30 (moderate), 16–25 share 0.50 (elevated).
// Day 3: subjects 1–10 step to 0.70 (high). Day 4: subjects 21–25 also get a
// conflicting feed_b price (sources_in_conflict).
function inputs(i, d) {
  let share = i < 15 ? "0.30" : "0.50";
  if (d >= 3 && i < 10) share = "0.70";
  const b = d >= 4 && i >= 20 ? "0.9000" : "1.0000";
  return { price: [["feed_a", "1.0000"], ["feed_b", b]], share };
}
async function ingest(d) {
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i], inp = inputs(i, d);
    for (const [src, val] of inp.price) await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
      value_text: val, status: "observed", observed_at: T(d, 11), ingested_at: T(d, 11) });
    await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      value_text: inp.share, status: "observed", observed_at: T(d, 11), ingested_at: T(d, 11) });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(db, { ...S, metric_key: metric }, T(d, 12))).filter((o) => o.observed_at === T(d, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: T(d, 11), window_end: T(d, 11), computed_at: T(d, 11), required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(db, feature, input_observation_ids);
    }
  }
  return T(d, 12);
}
const contextFor = async () => ({ class: CLASS, coverage: 1, sources: 2, history_days: 60 });
const snaps = [];
for (let d = 0; d <= 4; d++) {
  const as_of = await ingest(d);
  snaps.push((await runPublicationJob(db, { cohort_id: COHORT, family_id: FAM, class_label: CLASS, subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor })).snapshot_id);
}

// Limits for the fixture only. Each carries a source; none is a published value.
const SRC = "synthetic fixture limit for test/model-monitoring.mjs; not a published value";
const LIMITS = {
  band_change_share: { max: "0.25", source: SRC }, band_distribution_shift: { max: "0.25", source: SRC },
  "abstention_rate:sources_in_conflict": { max: "0.10", source: SRC }, coverage: { min: "0.90", source: SRC },
  "feature_shift:top10_share": { max: "0.25", source: SRC },
  stale_or_conflicting_input_share: M.PENDING,
  // feature_shift:price_consensus: no entry at all
};
const review = await M.latestReview(db, v1);
const hashes = () => JSON.stringify([db.db.prepare("SELECT snapshot_id, content_hash FROM risk_snapshots ORDER BY snapshot_id").all(),
  db.db.prepare("SELECT snapshot_id, subject_id, state, item_hash, item_json FROM risk_snapshot_items ORDER BY snapshot_id, subject_id").all(),
  db.db.prepare("SELECT version_id, state FROM model_versions ORDER BY version_id").all()]);
const before = hashes();
const sink = M.memorySink();
const runs = [];
for (const [d, snapshot_id] of snaps.entries()) {
  const ind = await M.computeIndicators(db, { snapshot_id, version_id: v1, reference_window: review.reference_window, feature_keys: ["price_consensus", "top10_share"] });
  const ev = M.evaluateIndicators(ind, LIMITS);
  await M.recordIndicators(db, ev, { at: T(d, 13) });
  const sent = await M.submitReviewRequests(M.breachRequests(ev), sink);
  runs.push({ d, ev, sent, by: Object.fromEntries(ev.map((x) => [x.indicator, x])) });
}
const val = (d, k) => runs[d].by[k] && [runs[d].by[k].value, runs[d].by[k].numerator, runs[d].by[k].denominator, runs[d].by[k].status];

check("day 0: no previous snapshot → band indicators are insufficient history",
  runs[0].by.band_change_share.status === "insufficient_history" && runs[0].by.band_distribution_shift.status === "insufficient_history" && runs[0].by.band_change_share.value === null);
check("stable day 1: band change 0/25, distribution shift 0, coverage 1, all within limits",
  JSON.stringify([val(1, "band_change_share"), val(1, "band_distribution_shift"), val(1, "coverage")]) ===
  JSON.stringify([["0.000000", 0, 1, "within_limits"], ["0.000000", 0, 1, "within_limits"], ["1.000000", 1, 1, "within_limits"]]), [val(1, "band_change_share"), val(1, "band_distribution_shift"), val(1, "coverage")]);
check("stable days create no review item", runs.slice(0, 3).every((r) => r.sent.length === 0), runs.slice(0, 3).map((r) => r.sent));
check("step change day 3: band change 10/25 = 2/5, distribution shift 2/5, top10_share KS 2/5, all breached",
  JSON.stringify([val(3, "band_change_share"), val(3, "band_distribution_shift"), val(3, "feature_shift:top10_share")]) ===
  JSON.stringify([["0.400000", 2, 5, "breached"], ["0.400000", 2, 5, "breached"], ["0.400000", 2, 5, "breached"]]),
  [val(3, "band_change_share"), val(3, "band_distribution_shift"), val(3, "feature_shift:top10_share")]);
check("unchanged feature: price_consensus KS 0 against the promotion window, and it has no limit → 'limit not set'",
  JSON.stringify(val(3, "feature_shift:price_consensus")) === JSON.stringify(["0.000000", 0, 1, "limit_not_set"]) && runs[3].by["feature_shift:price_consensus"].status_text === "limit not set", val(3, "feature_shift:price_consensus"));
check("day 4 abstention: sources_in_conflict 5/25 = 1/5 breached; coverage 20/25 = 4/5 breached",
  JSON.stringify([val(4, "abstention_rate:sources_in_conflict"), val(4, "coverage")]) === JSON.stringify([["0.200000", 1, 5, "breached"], ["0.800000", 4, 5, "breached"]]),
  [val(4, "abstention_rate:sources_in_conflict"), val(4, "coverage")]);
check("day 4: band distribution shift over rated items 3/20 within limits; no rated subject changed band (0/20)",
  JSON.stringify([val(4, "band_distribution_shift"), val(4, "band_change_share")]) === JSON.stringify([["0.150000", 3, 20, "within_limits"], ["0.000000", 0, 1, "within_limits"]]),
  [val(4, "band_distribution_shift"), val(4, "band_change_share")]);
check("day 4: stale or conflicting inputs 5/50 = 1/10, pending limit → 'limit not set', never pass",
  JSON.stringify(val(4, "stale_or_conflicting_input_share")) === JSON.stringify(["0.100000", 1, 10, "limit_not_set"]), val(4, "stale_or_conflicting_input_share"));
const statuses = runs.flatMap((r) => r.ev.map((x) => x.status));
check("no indicator ever reads 'pass'", !statuses.includes("pass") && !JSON.stringify(runs).includes('"pass"') && statuses.every((s) => s in M.INDICATOR_STATUS));
check("each breach opens exactly one item: day 3 three, day 4 two new (top10_share still open, not repeated)",
  runs[3].sent.filter((s) => s.created).length === 3 && runs[4].sent.filter((s) => s.created).length === 2 && runs[4].sent.filter((s) => !s.created).length === 1 && sink.items.length === 5,
  runs.map((r) => r.sent));
check("each item names indicator, window and version", sink.items.every((i) => i.links.indicator && i.links.window && i.links.version_id === v1 && i.type === M.BREACH_ITEM_TYPE),
  sink.items.map((i) => i.links));
{
  // Re-running the same publication: same rows, no new items.
  const again = M.evaluateIndicators(await M.computeIndicators(db, { snapshot_id: snaps[3], version_id: v1, reference_window: review.reference_window, feature_keys: ["price_consensus", "top10_share"] }), LIMITS);
  const sent = await M.submitReviewRequests(M.breachRequests(again), sink);
  check("re-running a publication creates no new item", sent.every((s) => !s.created) && sink.items.length === 5, sent);
  check("indicators are reproducible: recomputed equals the first run", JSON.stringify(again) === JSON.stringify(runs[3].ev));
  const stored = await M.storedIndicators(db, snaps[3]);
  const fromRun = runs[3].ev.map((x) => [x.indicator, x.window, x.value, x.status]).sort();
  check("stored indicator rows equal the computed values", JSON.stringify(stored.map((r) => [r.indicator, r.window, r.value_text, r.status]).sort()) === JSON.stringify(fromRun), stored);
  await M.recordIndicators(db, again, { at: T(9) });
  check("storing again adds no row (append-only, keyed by snapshot, version, indicator, window)", (await M.storedIndicators(db, snaps[3])).length === stored.length);
}
check("no rating, band, snapshot hash or registry state changed", hashes() === before);

{
  // One cohort, two classes, each with its own model: nothing moves, so neither model may show a shift.
  const mixed = fresh();
  const FAMS = { [CLASS]: FAM, native_crypto: "native-crypto-risk" };
  const ids = {};
  for (const [cls, family_id] of Object.entries(FAMS)) {
    await registerFamily(mixed, { family_id, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
    const v = await registerVersion(mixed, { family_id, version: "1.0.0", class_label: cls, subject_types: ["asset"], params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
    ids[cls] = v.version_id;
    for (const a of ARTIFACTS) await recordArtifact(mixed, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
    for (const st of ["shadow", "canary", "active"]) await transition(mixed, v.version_id, st, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(mixed) });
    await recordGateEvent(mixed, cls, "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  }
  const classOf = (id) => (Number(id.split("_").pop()) <= 5 ? CLASS : "native_crypto");
  // Subjects 1 to 5 rate moderate, 6 to 20 rate elevated; on day 2 one of the 15 moves to high.
  const members = Array.from({ length: 20 }, (_, k) => ({ subject_type: "asset", subject_id: `mixed_${k + 1}` }));
  const out = [];
  for (let d = 0; d <= 2; d++) {
    for (const [k, S] of members.entries()) for (const [key, value_text, unit] of [["price_consensus", "1.0000", "USD"], ["top10_share", k < 5 ? "0.30" : d === 2 && k === 19 ? "0.70" : "0.50", "ratio"]]) {
      const o = await recordObservation(mixed, { ...S, metric_key: key, unit, source_id: "feed", source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text, status: "observed", observed_at: T(d, 11), ingested_at: T(d, 11) });
      await recordFeature(mixed, { ...S, feature_key: key, definition_version: "1", value_text, unit, status: "observed", window_start: T(d, 11), window_end: T(d, 11), sampling: {}, computed_at: T(d, 11), age_seconds: 0, missingness: [], disagreement: null }, [o.observation_id]);
    }
    const { snapshot_id } = await runPublicationJob(mixed, { cohort_id: COHORT, familyFor: (c) => FAMS[c], subjects: members, as_of: T(d, 12), published_at: T(d, 12), evaluators: { [FAM]: EVAL[FAM], "native-crypto-risk": EVAL[FAM] },
      contextFor: async (x) => ({ class: classOf(x.subject_id), coverage: 1, sources: 2, history_days: 60 }) });
    const row = {};
    for (const [cls, version_id] of Object.entries(ids)) row[cls] = Object.fromEntries((await M.computeIndicators(mixed, { snapshot_id, version_id })).map((i) => [i.indicator, [i.numerator, i.denominator]]));
    out.push(row);
  }
  check("two classes in one cohort: with every band unchanged, neither model shows a band shift",
    out[1][CLASS].band_distribution_shift.join("/") === "0/1" && out[1].native_crypto.band_distribution_shift.join("/") === "0/1" && out[1][CLASS].coverage.join("/") === "1/1", out[1]);
  check("…and a move of 1 in 15 shows as 1/15 for its own model only",
    out[2][CLASS].band_distribution_shift.join("/") === "0/1" && out[2].native_crypto.band_distribution_shift.join("/") === "1/15" && out[2].native_crypto.band_change_share.join("/") === "1/15", out[2]);
}

// ── review queue (S14) ──────────────────────────────────────────────────────
{
  const queue = [];
  const s14 = M.reviewQueueSink(queue, createItem, Date.parse(T(5)));
  const due = M.reviewDueRequests([review], T(5));
  const r1 = await M.submitReviewRequests(due, s14), r2 = await M.submitReviewRequests(M.reviewDueRequests([review], T(6)), s14);
  check("a version past review-by opens one model_card_review_due item in S14's queue (and not again)",
    r1.length === 1 && r1[0].created && !r2[0].created && queue.length === 1 && queue[0].type === "model_card_review_due" && queue[0].links.version_id === v1, [r1, r2, queue]);
  check("before review-by: no item", M.reviewDueRequests([review], T(1)).length === 0);
  // The review queue itself takes a breach, through the monitoring step, with its own one-open-item rule.
  const q = [], real = M.reviewQueueSink(q, createItem, Date.parse(T(5)));
  const out = [];
  for (const snapshot_id of snaps) out.push(await M.monitorPublication(db, { snapshot_id, limits: LIMITS, sink: real, at: T(13) }));
  check("the review queue lists the breach type and opens exactly one item per breached indicator and version", ITEM_TYPES.includes(M.BREACH_ITEM_TYPE) && q.length === 5 && new Set(q.map((i) => i.cause_key)).size === 5 &&
    q.every((i) => i.type === M.BREACH_ITEM_TYPE && i.links.version_id === v1 && i.links.indicator && i.links.window && i.links.snapshot_id), q.map((i) => i.cause_key));
  check("the monitoring step finds the model versions and features itself and gives the same figures", out.every((o, i) => o.versions.length === 1 && JSON.stringify(o.versions[0].indicators) === JSON.stringify(runs[i].ev)));
  await M.monitorPublication(db, { snapshot_id: snaps[3], limits: LIMITS, sink: real, at: T(14) });
  check("running it again opens nothing new", q.length === 5);
  const none = await M.monitorPublication(db, { snapshot_id: snaps[3], sink: M.memorySink(), at: T(14) });
  check("with no limits every value reads limit_not_set or insufficient_history, and nothing is queued", none.versions[0].items.length === 0 && none.versions[0].indicators.every((x) => ["limit_not_set", "insufficient_history"].includes(x.status)));
  const refused = async (o) => { try { await M.monitorPublication(db, { snapshot_id: snaps[3], sink: M.memorySink(), at: T(14), ...o }); return null; } catch (x) { return x.code; } };
  check("a missing sink, time or snapshot is refused, not skipped", (await refused({ sink: undefined })) === "review_sink_required" && (await refused({ at: undefined })) === "at_required" && (await refused({ snapshot_id: "0".repeat(64) })) === "snapshot_not_published");
  // Publish and monitor in one step. A broken queue is reported and the snapshot stands.
  const as_of = await ingest(5), publish = { cohort_id: COHORT, family_id: FAM, class_label: CLASS, subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor };
  const broken = await publishMonitored(db, { publish, limits: { coverage: { min: "1.1", source: SRC } }, sink: { submit() { throw new Error("queue_down"); } }, at: T(15) });
  check("a queue failure is returned, and the published snapshot stays current", broken.state === "published" && broken.monitoring === null && broken.monitoring_error === "queue_down" &&
    (await db.prepare("SELECT state FROM risk_snapshots WHERE snapshot_id = ?").bind(broken.snapshot_id).first()).state === "published", broken);
  const q2 = [], retry = await publishMonitored(db, { publish, limits: { coverage: { min: "1.1", source: SRC } }, sink: M.reviewQueueSink(q2, createItem, Date.parse(T(5))), at: T(16) });
  check("repeating the step completes it on the same snapshot", retry.snapshot_id === broken.snapshot_id && retry.monitoring_error === null && q2.length === 1, retry);
}

// ── refused words over every output ─────────────────────────────────────────
{
  const out = JSON.stringify({ runs: runs.map((r) => r.ev), items: sink.items, review, gov: await M.governanceFor(db, v1, "active", T(5)) });
  check("no output presents a tier or review as certification or compliance", M.refusedWordHits(out).length === 0, M.refusedWordHits(out));
  const doc = fs.readFileSync(path.join(root, "docs/models/tiers-and-review.md"), "utf8");
  const prose = doc.replace(/<!-- refused-words -->[\s\S]*?<!-- \/refused-words -->/, "");
  check("the tiers doc uses none of the refused words outside the list itself", M.refusedWordHits(prose).length === 0, M.refusedWordHits(prose));
  check("the doc lists every refused word", M.REFUSED_WORDS.every((w) => doc.includes(`\`${w}\``)));
  check("the doc marks every interval and limit 'to be set after baseline measurement'", /to be set after baseline measurement/.test(doc) && !/\b(max|min)\s+0\.\d/.test(prose));
  const gov = await M.governanceFor(db, v1, "active", T(5));
  check("governance fields for the model history: tier, review-by, overdue, conditions, interval pending",
    gov.tier === "tier_2" && gov.review_by === T(2) && gov.review_state === "overdue" && gov.retirement_conditions.length === 1 && gov.review_interval === "to be set after baseline measurement", gov);
  check("the card template is unchanged here (class-gate CARD_HEADINGS owns it; heading requested)", !CARD_HEADINGS.includes("Monitoring and review"));
}

const failedN = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failedN}/${results.length} passed`);
if (failedN) process.exit(1);
