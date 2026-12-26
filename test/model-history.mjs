/* #252 records from the real registry and snapshots (worker/lib/model-history.js),
 * checked with session 10's validators (validation/lib/history.js).
 * Synthetic: the 25-subject cohort from #179 on real migrations (node:sqlite D1 shim).
 * Standalone: `node test/model-history.mjs`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrationsWithout } from "./lib/migrations-without.mjs";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels, LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, publishCohort, getSnapshot } from "../worker/lib/snapshot.js";
import { reviewChange, runShadow, startCanary, checkGuardrails, canaryObservations, canaryPlan, promote, rollback } from "../worker/lib/model-change.js";
import { modelPeriods, coverageRows, revisionRecords, recordRevisionKind, versionsWithoutPeriod, historyPayload, historyRouteBody, payloadShapeProblems, REVISION_KINDS, HISTORY_ROUTES } from "../worker/lib/model-history.js";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { recordVersionReview, PENDING } from "../worker/lib/model-monitoring.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";
import fs from "node:fs";
import vm from "node:vm";
import { CLASS_TRACKS } from "../worker/lib/class-gate.js";
import { VALIDATION_REPORTS, validationReportProblems, publishedReportFor } from "../worker/lib/validation-reports.js";
import { walletDocumentedHistory } from "../worker/lib/wallet-model-history.js";
import { renderDashboard, PAGE } from "../scripts/validation-dashboard.mjs";
import { checkTiling, checkCoverage, checkRevisions, renderHistory, parseTables, PERIOD_STATUS_LABEL, REVISION_REASONS, walletHistoryFromMethodology, lintHistoryCopy } from "../validation/lib/history.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const EVAL = { "stablecoin-risk": evaluator };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk", CLASS = "stablecoin", CHAIN = "eip155:1";
const db = new D1(path.join(root, "migrations"));
const count = (t) => db.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;

// ── registry: v1 through the gate, v2 promoted, then rolled back ─────────────
await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function newVersion(version, params, at) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: CLASS, subject_types: ["asset"], params,
    author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}: synthetic fixture change.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
const v1 = await newVersion("1.0.0", PARAMS, T(0));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_owner", reason: "first version via readiness gate", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, CLASS, "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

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
const contextFor = async () => ({ class: CLASS, coverage: 1, sources: 2, history_days: 60 });
const job = (as_of, extra = {}) => runPublicationJob(db, { cohort_id: COHORT, family_id: FAM, class_label: CLASS,
  subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });

// day 0 and day 1 publish
const asOf0 = await ingest(0), asOf1 = await ingest(1);
const s0 = await job(asOf0), s1 = await job(asOf1);
// day 2: an incomplete cohort fails validation; day 1 stays published
const snap1 = await getSnapshot(db, s1.snapshot_id);
const failed = await publishCohort(db, { cohort_id: COHORT, as_of: T(2, 12), published_at: T(2, 12), subjects: SUBJECTS,
  items: snap1.items.slice(1).map((x) => ({ subject_type: x.subject.type, subject_id: x.subject.id, version_id: x.model_version, evaluation_id: null,
    decision: { state: x.state, reasons: x.reasons, overall: x.overall, dimensions: x.dimensions } })) });
// a correction of day 0, published on day 2: subject 5's feed_b price restated
{
  const S = SUBJECTS[5];
  await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: "feed_b", source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
    value_text: "0.9850", status: "observed", observed_at: T(0, 11), ingested_at: T(0, 12) });
  const old = db.db.prepare("SELECT feature_id FROM features WHERE subject_id = ? AND feature_key = 'price_consensus' AND computed_at = ?").get(S.subject_id, T(0, 11));
  const obs = (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, T(0, 12))).filter((o) => o.observed_at === T(0, 11));
  const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD",
    window_start: T(0, 11), window_end: T(0, 11), computed_at: T(0, 12), required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.01 }, obs);
  // Computed after the restatement was ingested: lineage refuses a feature that uses an input ingested after computed_at (#175).
  await recordFeature(db, { ...feature, supersedes_id: old.feature_id }, input_observation_ids);
}
const REASON_TEXT = "feed_b restated its 1 Dec price for stable-06";
const rev = await job(asOf0, { revision_of: s0.snapshot_id, revision_reason: REASON_TEXT, published_at: T(2, 18), revision: { revision_kind: "data_correction", actor_role: "data_steward" } });

// v2: band floor change, reviewed, shadowed, canaried, promoted on day 4, rolled back on day 5
const P2 = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 55 } : { ...b })) };
const v2 = await newVersion("1.1.0", P2, T(3));
await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 3, negative: 6, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "diff and card reviewed", at: T(3) });
await transition(db, v2, "shadow", { actor_role: "model_owner", reason: "approved change enters shadow", at: T(3) });
await runShadow(db, { version_id: v2, cycles: [asOf0, asOf1], subjects: SUBJECTS, contextFor, evaluators: EVAL, at: T(3, 1) });
const can = await startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.4, entry_criteria: { shadow_runs: 1, impact_reviewed: true },
  exit_criteria: { canary_cycles: 1, no_guardrail_breach: true }, guardrails: { max_band_change_share: 0.5, max_abstention_rate: 0.2, max_evaluation_failures: 0 }, actor_role: "model_owner", at: T(3, 2) });
const asOf3 = await ingest(3);
const cs = await getSnapshot(db, (await job(asOf3, { canary: can })).snapshot_id);
const prevLabels = new Map(snap1.items.map((i) => [i.subject.id, i.label]));
await checkGuardrails(db, { version_id: v2, stage: "canary", observed: canaryObservations(cs.items, prevLabels), snapshot_id: cs.snapshot.snapshot_id, at: T(3, 13) });
const WHAT = "High band floor lowered from 60 to 55.";
await promote(db, { version_id: v2, changelog: { what: WHAT, why: "Synthetic fixture change.", expected_effect: "Subjects at 55–59 move from Elevated to High." }, actor_role: "model_owner", at: T(4) });
const asOf4 = await ingest(4);
const s4 = await job(asOf4);
await rollback(db, { family_id: FAM, class_label: CLASS, actor_role: "model_owner", reason: "rehearsal", at: T(5) });
const asOf5 = await ingest(5);
await job(asOf5);

// ── model history ─────────────────────────────────────────────────────────────
const tables = ["model_versions", "model_transitions", "model_promotions", "risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events"];
const before = tables.map(count);
const periods = await modelPeriods(db, { family_id: FAM, class_label: CLASS });
const coverage = await coverageRows(db, { cohort_id: COHORT, chain: CHAIN });
// The records as they read where 0050 is not applied, so no reason code is stored.
const without0050 = { prepare: (q) => { if (/risk_snapshot_revision_kinds/.test(q)) throw new Error("no such table: risk_snapshot_revision_kinds"); return db.prepare(q); } };
const revisions = await revisionRecords(without0050, { cohort_id: COHORT });
check("the adapter writes nothing", JSON.stringify(tables.map(count)) === JSON.stringify(before));

const shape = periods.map((p) => [p.version, p.status, p.effective_from, p.effective_to]);
check("periods: v1 until the promotion, v2 until the rollback, v1 again (reinstated) and open",
  JSON.stringify(shape) === JSON.stringify([["1.0.0", "retired", "2026-12-01", "2026-12-05"], ["1.1.0", "rolled_back", "2026-12-05", "2026-12-06"], ["1.0.0", "active", "2026-12-06", null]]), shape);
check("every period's status is a #176 lifecycle word S10 labels", periods.every((p) => p.status in PERIOD_STATUS_LABEL));
check("the promoted period's summary is the promotion changelog's `what`", periods[1].summary === WHAT, periods[1].summary);
check("the other summaries are the recorded transition reasons", periods[0].summary === "first version via readiness gate" && periods[2].summary === `restored by rollback of ${v2}`, periods.map((p) => p.summary));
check("no validation report is invented", periods.every((p) => p.validation_report === null));
check("periods name the subject type and class from the registry", periods.every((p) => p.subject_type === "asset" && p.class === CLASS));
const tiling = checkTiling(periods);
check("S10 checkTiling passes on the registry's periods", tiling.ok && tiling.dated === 3 && tiling.undated === 0, tiling);
check("canary is not a period (it served a subset beside v1)", !periods.some((p) => p.status === "canary"));

// ── coverage history ──────────────────────────────────────────────────────────
const dates = coverage.map((r) => [r.snapshot_date, r.status]);
check("one coverage row per as-of date; the failed day is unknown",
  JSON.stringify(dates) === JSON.stringify([["2026-12-01", "complete"], ["2026-12-02", "complete"], ["2026-12-03", "unknown"], ["2026-12-04", "complete"], ["2026-12-05", "complete"], ["2026-12-06", "complete"]]), dates);
const cov = checkCoverage(coverage);
check("S10 checkCoverage passes on the snapshot rows", cov.ok, cov);
const unknown = coverage.find((r) => r.status === "unknown");
check("the failed day has null counts, a reason, and names the last complete date", failed.state === "failed" && unknown.eligible === null && unknown.reason === "publication_failed" && unknown.served_cohort_date === "2026-12-02", unknown);
const d0 = coverage[0];
check("a revised date uses the revision's snapshot", d0.snapshot_id === rev.snapshot_id && rev.state === "published", d0.snapshot_id);
check("complete rows count every cohort member (eligible = 25)", coverage.filter((r) => r.status === "complete").every((r) => r.eligible === SUBJECTS.length));
check("cap-weighted coverage is null, not invented (#111 owns it)", coverage.every((r) => r.cap_weighted_coverage === null));
{
  // Counts agree with the snapshot's own stored coverage.
  const stored = JSON.parse(db.db.prepare("SELECT coverage_json FROM risk_snapshots WHERE snapshot_id = ?").get(coverage[1].snapshot_id).coverage_json);
  const w = Object.values(coverage[1].withheld).reduce((s, n) => s + n, 0);
  check("rated and withheld agree with the snapshot's stored coverage", coverage[1].rated === stored.rated &&
    w + coverage[1].excluded === stored.partially_assessed + stored.withheld + stored.pending_review + stored.not_applicable, { row: coverage[1], stored });
}

// ── revision log ──────────────────────────────────────────────────────────────
check("the correction yields revision records only for subject 5", revisions.length > 0 && revisions.every((r) => r.subject === `${SUBJECTS[5].subject_type}:${SUBJECTS[5].subject_id}`), revisions);
check("each keeps the superseded value and the new value, both non-null and different", revisions.every((r) => r.superseded_value != null && r.new_value != null && r.superseded_value !== r.new_value));
check("dates: revised on day 2, correcting the day-0 snapshot", revisions.every((r) => r.revised_at === "2026-12-03" && r.snapshot_date === "2026-12-01"));
check("explanation is the stored revision_reason", revisions.every((r) => r.explanation === REASON_TEXT));
check("no reason code is guessed from the prose", revisions.every((r) => r.reason === null && r.reason_status === "not_recorded"));
const rc = checkRevisions(revisions, periods);
check("S10 checkRevisions reports exactly the recorded gap: bad_reason, once per record (#252, S05-098)",
  !rc.ok && rc.failures.length === revisions.length && rc.failures.every((f) => f.kind === "bad_reason"), rc.failures);

// ── one renderer ──────────────────────────────────────────────────────────────
const r = renderHistory({ periods, coverage, revisions, recording_started: "2026-12-01" });
const back = parseTables(r.html);
check("S10 renderHistory renders the real records; HTML rows equal JSON rows",
  back.length === 3 && JSON.stringify(back[0].rows) === JSON.stringify(r.json.model_history.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v)])))) &&
  back[1].rows.length === coverage.length && back[2].rows.length === revisions.length, back[0].rows[0]);
check("the rendering is deterministic", renderHistory({ periods, coverage, revisions, recording_started: "2026-12-01" }).records_hash === r.records_hash);

// ── #252 residual gaps: revision kinds, report links, canonical payload ─────
check("REVISION_KINDS are S10's REVISION_REASONS", JSON.stringify(REVISION_KINDS) === JSON.stringify(REVISION_REASONS));
const hashesBefore = JSON.stringify(db.db.prepare("SELECT snapshot_id, content_hash FROM risk_snapshots ORDER BY snapshot_id").all());
check("publishing the revision stored its kind and role with it", JSON.stringify(db.db.prepare("SELECT revision_kind, actor_role, recorded_at FROM risk_snapshot_revision_kinds WHERE snapshot_id = ?").get(rev.snapshot_id)) ===
  JSON.stringify({ revision_kind: "data_correction", actor_role: "data_steward", recorded_at: T(2, 18) }));
{
  // Refused before anything is written: no kind, an unknown kind, no role, a rollback naming an active version.
  const n = count("risk_snapshots"), codes = [];
  for (const revision of [undefined, { revision_kind: "typo", actor_role: "data_steward" }, { revision_kind: "data_correction" }, { revision_kind: "model_rollback", actor_role: "model_owner", rolled_back_version_id: v1 }]) {
    try { await job(asOf1, { revision_of: s1.snapshot_id, revision_reason: "x", published_at: T(6), revision }); codes.push(null); } catch (x) { codes.push(x.code); }
  }
  check("a revision without a valid reason code is not published", JSON.stringify(codes) === JSON.stringify(["revision_kind_required", "unknown_revision_kind", "actor_role_required", "rollback_needs_a_rolled_back_version"]) && count("risk_snapshots") === n, codes);
}
// A revision from before 0050 has no kind: taken away here, behind the append-only guard, then recorded afterwards.
db.db.exec("DROP TRIGGER risk_snapshot_revision_kinds_no_delete; DELETE FROM risk_snapshot_revision_kinds");
check("with the table present but no kind recorded, the gap is unchanged (no code guessed)", (await revisionRecords(db, { cohort_id: COHORT })).every((r) => r.reason === null && r.reason_status === "not_recorded"));
await recordRevisionKind(db, { snapshot_id: rev.snapshot_id, revision_kind: "data_correction", actor_role: "data_steward", at: T(2, 19) });
// The rollback, as a revision: the day-4 snapshot (served by v2) republished under the restored v1.
const ROLLBACK_TEXT = "1.1.0 withdrawn by rollback; 5 Dec republished under 1.0.0";
const rb = await job(asOf4, { revision_of: s4.snapshot_id, revision_reason: ROLLBACK_TEXT, published_at: T(5, 18),
  revision: { revision_kind: "model_rollback", rolled_back_version_id: v2, actor_role: "model_owner" } });
{
  let e1 = null, e2 = null, e3 = null, e3b = null;
  try { await recordRevisionKind(db, { snapshot_id: s1.snapshot_id, revision_kind: "data_correction", actor_role: "data_steward", at: T(6) }); } catch (x) { e1 = x.code; }
  try { db.db.prepare("INSERT INTO risk_snapshot_revision_kinds VALUES (?, 'data_correction', NULL, 'data_steward', ?)").run(s1.snapshot_id, T(6)); } catch (x) { e2 = x.message; }
  try { db.db.exec("UPDATE risk_snapshot_revision_kinds SET revision_kind = 'source_restatement'"); } catch (x) { e3 = x.message; }
  try { db.db.exec("INSERT OR REPLACE INTO risk_snapshot_revision_kinds SELECT snapshot_id, 'source_restatement', NULL, actor_role, recorded_at FROM risk_snapshot_revision_kinds"); } catch (x) { e3b = x.message; }
  check("INSERT OR REPLACE cannot change the recorded kind of a revision", /append-only/.test(String(e3b)), e3b);
  check("a kind is refused on a snapshot that is not a revision (library and schema), and kinds are append-only",
    e1 === "not_a_published_revision" && /only a published revision/.test(String(e2)) && /append-only/.test(String(e3)), [e1, e2, e3]);
  let e4 = null;
  try { await recordRevisionKind(db, { snapshot_id: rev.snapshot_id, revision_kind: "model_rollback", rolled_back_version_id: v1, actor_role: "model_owner", at: T(6) }); } catch (x) { e4 = x.code; }
  check("a model_rollback must name a rolled-back version", e4 === "rollback_needs_a_rolled_back_version", e4);
}
check("recording kinds changes no snapshot hash", JSON.stringify(db.db.prepare("SELECT snapshot_id, content_hash FROM risk_snapshots WHERE snapshot_id IN (" +
  JSON.parse(hashesBefore).map(() => "?").join(",") + ") ORDER BY snapshot_id").all(...JSON.parse(hashesBefore).map((r) => r.snapshot_id))) === hashesBefore);
const periods2 = await modelPeriods(db, { family_id: FAM, class_label: CLASS });
const revisions2 = await revisionRecords(db, { cohort_id: COHORT });
const corr = revisions2.filter((r) => r.snapshot_id === rev.snapshot_id), rbr = revisions2.filter((r) => r.snapshot_id === rb.snapshot_id);
check("the correction's records carry reason data_correction (recorded), superseded value kept", corr.length === revisions.length && corr.every((r) => r.reason === "data_correction" && r.reason_status === "recorded" && r.superseded_value != null), corr[0]);
check("the rollback revision's records carry model_rollback and name the withdrawn version 1.1.0",
  rbr.length > 0 && rbr.every((r) => r.reason === "model_rollback" && r.rolled_back_version === "1.1.0" && r.explanation === ROLLBACK_TEXT), rbr[0]);
check("model_version is among the revised fields (v2 → v1)", rbr.some((r) => r.field === "model_version" && r.superseded_value === v2 && r.new_value === v1));
const rc2 = checkRevisions(revisions2, periods2);
check("S10 checkRevisions now passes: every revision has a reason, and the rollback appears in both logs", rc2.ok, rc2.failures.slice(0, 3));
check("the promoted period carries the recorded expected effect and the card reference",
  periods2[1].expected_effect === "Subjects at 55–59 move from Elevated to High." && periods2[1].expected_effect_status === "recorded" &&
  periods2[0].expected_effect === null && periods2[0].expected_effect_status === "not_recorded" && periods2.every((p) => p.card_ref === "docs/models/cards/stablecoin.md"), periods2.map((p) => [p.expected_effect, p.card_ref]));
check("every version that served a published item has a period", (await versionsWithoutPeriod(db, { family_id: FAM, class_label: CLASS, cohort_id: COHORT, periods: periods2 })).length === 0);
check("a version that served items but has no period is reported, not filled",
  JSON.stringify((await versionsWithoutPeriod(db, { family_id: FAM, class_label: CLASS, cohort_id: COHORT, periods: periods2.filter((p) => p.version_id !== v2) })).map((m) => m.version_id)) === JSON.stringify([v2]));

// Report links (S09 report records, injected) and #526 governance fields.
const REPORT_V1 = { data_range: "2026-06-01..2026-11-30", event_count: 3, model_version: "1.0.0", report_hash: "f".repeat(64), status: "insufficient", metric: null };
const reportFor = async (id) => (id === v1 ? REPORT_V1 : null);
await recordVersionReview(db, { version_id: v1, tier: "tier_2", rubric: { published: true, calibrated: false, feeds_alerts: false }, review_by: "2027-06-01",
  retirement_conditions: ["Retire when a replacement version is promoted."], interval: PENDING, reference_window: null, actor_role: "model_owner" }, { at: T(6) });
const methodology = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
const wallet = walletHistoryFromMethodology(methodology, SCORE_MODEL_VERSION);
const ARGS = { families: [{ family_id: FAM, class_label: CLASS }], cohorts: [{ cohort_id: COHORT, chain: CHAIN }], static_periods: wallet.periods, reportFor, as_of: T(6) };
const payload = await historyPayload(db, ARGS);
check("payload shape: every record has every field with an allowed type", payloadShapeProblems(payload).length === 0, payloadShapeProblems(payload).slice(0, 5));
check("payload: a broken record is caught by the shape check", payloadShapeProblems({ ...payload, revisions: [{ ...payload.revisions[0], superseded_value: null }] }).includes("revisions[0].superseded_value:null"));
const reg = payload.model_history.filter((p) => p.class === CLASS);
check("payload: S10 checkTiling passes on the registry periods; checkCoverage and checkRevisions pass",
  checkTiling(reg).ok && checkCoverage(payload.coverage_history).ok && checkRevisions(payload.revisions, payload.model_history).ok);
check("payload: the wallet history is carried without loss (undated, not invented)",
  wallet.lossless && payload.model_history.filter((p) => p.class === "wallet").length === wallet.periods.length &&
  payload.model_history.filter((p) => p.class === "wallet").every((p, i) => p.summary === wallet.periods[i].summary && p.effective_from === null && p.effective_date_status === "not_recorded") &&
  payload.checks.undated_periods === wallet.periods.length);
check("payload: recording began at the first stored date", payload.recording_started === "2026-12-01");
check("payload: an insufficient validation report stays insufficient, with its data range and event count",
  payload.model_history.filter((p) => p.version_id === v1).every((p) => p.validation_report.status === "insufficient" && p.validation_report.event_count === 3) &&
  payload.model_history.filter((p) => p.version_id === v2).every((p) => p.validation_report === null));
check("payload: governance fields from #526 (tier, review-by, state) on recorded versions, not_recorded otherwise",
  payload.model_history.filter((p) => p.version_id === v1).every((p) => p.governance.tier === "tier_2" && p.governance.review_by === "2027-06-01" && p.governance.review_state === "current") &&
  payload.model_history.filter((p) => p.version_id === v2).every((p) => p.governance.governance_status === "not_recorded" && p.governance.review_state === "retired"));
const rh = renderHistory({ periods: payload.model_history, coverage: payload.coverage_history, revisions: payload.revisions, recording_started: payload.recording_started });
const back2 = parseTables(rh.html);
check("page and API render from the same payload: HTML rows equal JSON rows in all three tables",
  ["model_history", "coverage_history", "revisions"].every((k, i) => JSON.stringify(back2[i].rows) === JSON.stringify(rh.json[k].map((x) => Object.fromEntries(Object.entries(x).map(([a, b]) => [a, String(b)]))))));
check("the rendered validation column reads Insufficient for v1 and 'No validation report yet' for v2",
  rh.json.model_history.some((r) => r.version === "1.0.0" && /^Insufficient/.test(r.validation)) && rh.json.model_history.some((r) => r.version === "1.1.0" && r.validation === "No validation report yet"));
check("copy lint finds no guarantee or forecast wording in the rendered page", lintHistoryCopy(rh.html.replace(/<[^>]+>/g, " ")).length === 0, lintHistoryCopy(rh.html.replace(/<[^>]+>/g, " ")));
for (const [route, section] of Object.entries(HISTORY_ROUTES)) {
  const b = historyRouteBody(payload, route);
  check(`route body ${route}: its section, the payload's hash and version`, b[section] === payload[section] && b.records_hash === payload.records_hash && b.history_payload_version === "1");
}
check("the payload is deterministic", JSON.stringify(await historyPayload(db, ARGS)) === JSON.stringify(payload));
{
  // The canonical payload handed to S11 is recorded as a fixture.
  const FIXTURE = path.join(root, "test/fixtures/model-history/payload.json");
  if (process.env.UPDATE_FIXTURES === "1") fs.writeFileSync(FIXTURE, JSON.stringify(payload, null, 1) + "\n");
  const fixed = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  check("test/fixtures/model-history/payload.json equals the payload built from stored rows", JSON.stringify(fixed) === JSON.stringify(payload));
  check("the fixture passes the shape check", payloadShapeProblems(fixed).length === 0);
}

// ── the routes serve the same records, page by page (#252) ────────────────────
{
  const env = { HEALTH_DB: db }, at = Date.parse(T(6));
  const get = async (u, e = env, method = "GET") => {
    const res = await handleV1(new Request("https://defiscoring.test" + u, { method }), e, { now: () => at });
    return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
  };
  const walk = async (u, key) => {
    const pages = []; let url = u;
    while (url && pages.length < 20) { const r = await get(url); pages.push(r.body); url = r.body.links.next; }
    return { pages, records: pages.toReversed().flatMap((p) => p.data[key]) };
  };
  const mh = await get(`/api/v1/models/history?family=${FAM}`);
  check("GET /api/v1/models/history: the payload's registry periods, without a report link",
    mh.status === 200 && mh.body.status === "populated" && mh.body.data.recording_started === "2026-12-01" &&
    JSON.stringify(mh.body.data.model_history) === JSON.stringify(reg.map((p) => ({ ...p, validation_report: null }))), mh.body);
  check("GET /api/v1/models/history: the rolled-back version keeps its closed period", mh.body.data.model_history.some((p) => p.version_id === v2 && p.status === "rolled_back" && p.effective_to));
  const all = payload.coverage_history.map((r) => ({ ...r, chain: "*" }));
  const one = await get(`/api/v1/coverage/history?cohort=${COHORT}`), cw = await walk(`/api/v1/coverage/history?cohort=${COHORT}&limit=1`, "coverage_history");
  check("GET /api/v1/coverage/history: the payload's rows, and no next page when all fit", JSON.stringify(one.body.data.coverage_history) === JSON.stringify(all) && one.body.links.next === null, one.body);
  check("coverage pages of one date join to the same rows (the failed date still names the last complete one) and end exactly",
    cw.pages.length === all.length && JSON.stringify(cw.records) === JSON.stringify(all) && cw.pages.every((p) => p.data.recording_started === "2026-12-01"), cw.pages.length);
  const nRev = new Set(payload.revisions.map((r) => r.snapshot_id)).size;
  const rw = await walk(`/api/v1/revisions?cohort=${COHORT}&limit=1`, "revisions"), r1 = await get(`/api/v1/revisions?cohort=${COHORT}`);
  check("GET /api/v1/revisions: the payload's records, whole and one revision per page",
    nRev > 1 && rw.pages.length === nRev && JSON.stringify(rw.records) === JSON.stringify(payload.revisions) && JSON.stringify(r1.body.data.revisions) === JSON.stringify(payload.revisions), [nRev, rw.pages.length]);
  for (const [u, code] of [["/api/v1/models/history", "invalid_parameter"], ["/api/v1/coverage/history?cohort=A%27", "invalid_parameter"],
    [`/api/v1/coverage/history?cohort=${COHORT}&limit=32`, "invalid_parameter"], [`/api/v1/coverage/history?cohort=${COHORT}&limit=0`, "invalid_parameter"],
    [`/api/v1/coverage/history?cohort=${COHORT}&before=yesterday`, "invalid_parameter"], [`/api/v1/revisions?cohort=${COHORT}&before=${"0".repeat(64)}`, "invalid_parameter"]]) {
    const r = await get(u);
    check(`refused with ${code}: ${u.slice(0, 80)}`, r.status === 400 && r.body.data.error.code === code, r.body);
  }
  const none = await get("/api/v1/revisions?cohort=no-such-cohort");
  check("a cohort with nothing recorded answers none-yet with an empty list", none.status === 200 && none.body.status === "none-yet" && none.body.data.revisions.length === 0 && none.body.data.recording_started === null, none.body);
  const down = await get(`/api/v1/revisions?cohort=${COHORT}`, {});
  check("without a database the answer is 503 and not stored, never an empty history", down.status === 503 && down.cache === "no-store" && down.body.data.error.code === "registry_unavailable", down);
  check("a write method is refused", (await get(`/api/v1/coverage/history?cohort=${COHORT}`, env, "POST")).status === 405);
}

// ── honest gaps ───────────────────────────────────────────────────────────────
{
  // Legacy families (outside the gate): a retired legacy version never served, so it has no period.
  const ldb = new D1(path.join(root, "migrations"));
  await registerLegacyModels(ldb, T(0));
  const legacy = [];
  for (const m of LEGACY_MODELS) {
    const ps = await modelPeriods(ldb, { family_id: m.family.family_id, class_label: m.class_label });
    const mine = ps.filter((p) => p.version_id === `${m.family.family_id}@${m.version}`);
    legacy.push({ id: `${m.family.family_id}@${m.version}`, target: m.target_state, periods: mine.map((p) => [p.status, p.effective_from, p.effective_to]) });
  }
  check("legacy models: an active one has one open period, a retired one (never active) has none",
    legacy.some((l) => l.target === "active") && legacy.some((l) => l.target === "retired") &&
    legacy.every((l) => JSON.stringify(l.periods) === JSON.stringify(l.target === "active" ? [["active", "2026-12-01", null]] : [])), legacy);
  // A gap with no active version is reported, not filled.
  // Rows from before 0046, which lets only the first legacy version skip change control.
  const gdb = new D1(migrationsWithout(root, "0046_model_transition_guards.sql"));
  const LP = LEGACY_MODELS[0];
  await registerFamily(gdb, { ...LP.family, family_id: "gap-fam" }, T(0));
  const reg = async (version) => (await registerVersion(gdb, { family_id: "gap-fam", version, class_label: "gap", subject_types: LP.subject_types, params: LP.params, author_role: "maintainer" }, T(0))).version_id;
  const a = await reg("1"), b = await reg("2");
  await transition(gdb, a, "active", { actor_role: "migration", reason: "legacy", at: T(0) });
  await transition(gdb, a, "retired", { actor_role: "migration", reason: "withdrawn", at: T(2) });
  await transition(gdb, b, "active", { actor_role: "migration", reason: "legacy", at: T(3) });
  const gp = await modelPeriods(gdb, { family_id: "gap-fam", class_label: "gap" });
  const gt = checkTiling(gp);
  check("time with no active version stays a gap that checkTiling reports", !gt.ok && gt.failures.length === 1 && gt.failures[0].kind === "gap" && gt.failures[0].from === "2026-12-03" && gt.failures[0].to === "2026-12-04", gt);
  // Same-day transitions keep an empty period that checkTiling reports.
  const c = await reg("3");
  await transition(gdb, b, "retired", { actor_role: "migration", reason: "withdrawn", at: T(6, 1) });
  await transition(gdb, c, "active", { actor_role: "migration", reason: "legacy", at: T(6, 2) });
  await transition(gdb, c, "retired", { actor_role: "migration", reason: "withdrawn", at: T(6, 3) });
  const sp = (await modelPeriods(gdb, { family_id: "gap-fam", class_label: "gap" })).find((p) => p.version === "3");
  const st = checkTiling(await modelPeriods(gdb, { family_id: "gap-fam", class_label: "gap" }));
  check("a same-day period is kept with its exact times and reported as empty", sp && sp.effective_from === sp.effective_to && sp.from_at === T(6, 2) && sp.to_at === T(6, 3) &&
    st.failures.some((f) => f.kind === "empty_or_negative_period" && f.version === "3"), st);
}

// ── the public pages (#252) ───────────────────────────────────────────────────
{
  const env = { HEALTH_DB: db }, get = async (u) => (await handleV1(new Request("https://defiscoring.test" + u), env, { now: () => Date.parse(T(6)) })).json();
  // A version that ran as a canary and was withdrawn: it rated published items but was never the active one.
  const v3 = await newVersion("1.2.0", { ...P2, bands: P2.bands.map((b) => (b.key === "high" ? { ...b, floor: 57 } : { ...b })) }, T(3));
  // A complete snapshot takes no more items (0047), so the canary's item gets a one-subject snapshot of its own.
  const canarySnap = "c".repeat(64), snapCols = db.db.prepare("PRAGMA table_info(risk_snapshots)").all().map((c) => c.name);
  db.db.prepare(`INSERT INTO risk_snapshots (${snapCols.join(",")}) SELECT ${snapCols.map((c) => ({ snapshot_id: "?", cohort_id: "'canary-cohort'", coverage_json: "json_set(coverage_json, '$.subjects', 1)", predecessor_id: "NULL" }[c] ?? c)).join(",")} FROM risk_snapshots WHERE snapshot_id = ?`).run(canarySnap, s1.snapshot_id);
  db.db.prepare("INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash) SELECT ?, subject_type, 'canary-only', NULL, ?, as_of, 'withheld', item_json, evidence_json, item_hash FROM risk_snapshot_items WHERE snapshot_id = ? LIMIT 1").run(canarySnap, v3, s1.snapshot_id);
  const withV3 = (await get(`/api/v1/models/history?family=${FAM}`)).data;
  check("the route names a version that rated published items without a period, with its dates",
    JSON.stringify(withV3.versions_without_period) === JSON.stringify([{ version_id: v3, version: "1.2.0", class: CLASS, state: "draft", snapshots: 1, first_snapshot_date: "2026-12-02", last_snapshot_date: "2026-12-02" }]), withV3.versions_without_period);
  check("a family without documented history says so with an empty list", withV3.documented_history.length === 0);

  const cur = LEGACY_MODELS.find((m) => m.family.family_id === "wallet-credit").version;
  check("the wallet history the worker serves equals methodology.md, word for word",
    cur === SCORE_MODEL_VERSION && JSON.stringify(walletDocumentedHistory(cur)) === JSON.stringify(wallet.periods));
  const wd = (await get("/api/v1/models/history?family=wallet-credit")).data;
  check("GET /api/v1/models/history?family=wallet-credit serves those versions, undated", JSON.stringify(wd.documented_history) === JSON.stringify(wallet.periods) && wd.documented_history.length === 4);

  // The page's own script, against the rows S10's renderer makes from the same records.
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  for (const f of ["data-table.js", "model-history.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), sandbox);
  const Page = sandbox.window.DefiModelHistory;
  const same = (a, b) => a.length === b.length && a.every((r, i) => Object.keys(b[i]).every((k) => r[k] === String(b[i][k])));
  for (const k of ["model_history", "coverage_history", "revisions"]) {
    check(`page rows equal the shared renderer's, field by field: ${k}`, payload[k].length > 0 && same(Page.rows(k, payload[k]), rh.json[k]), [Page.rows(k, payload[k])[0], rh.json[k][0]]);
  }
  const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  const cells = (html) => [...html.matchAll(/<tr>(<t[hd][^>]* data-field=[\s\S]*?)<\/tr>/g)].map(([, tr]) => Object.fromEntries([...tr.matchAll(/data-field="([^"]+)">([\s\S]*?)<\/t[hd]>/g)].map(([, a, b]) => [a, unesc(b)])));
  const cov = (await get(`/api/v1/coverage/history?cohort=${COHORT}`)).data, revs = (await get(`/api/v1/revisions?cohort=${COHORT}`)).data;
  const blank = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === "" ? "—" : /_value$/.test(k) ? Page.readable(v) : v]));
  for (const [k, html, d] of [["model_history", Page.models(withV3), withV3], ["coverage_history", Page.coverage(cov), cov], ["revisions", Page.revisions(revs), revs]]) {
    const shown = cells(html).slice(0, d[k].length);
    check(`the HTML shows every record the route served: ${k}`, same(shown, Page.rows(k, d[k]).map(blank)), shown[0]);
  }
  check("a revised overall rating reads as its label and severity; an unreadable value is shown as stored",
    Page.readable('{"label":"High risk","severity":58,"band":"high"}') === "High risk (severity 58)" && ['{"label":"High risk"}', "{x", "30"].every((v) => Page.readable(v) === v) && !/\{/.test(cells(Page.revisions(revs)).map((r) => r.superseded_value + r.new_value).join("")));
  check("a failed date shows Unknown, never 0", Page.rows("coverage_history", payload.coverage_history).some((r) => r.eligible === "Unknown" && r.rated === "Unknown" && r.withheld === "Unknown"));
  check("the insufficient report shows its data range and event count", Page.rows("model_history", payload.model_history).some((r) => /^Insufficient.*2026-06-01\.\.2026-11-30; 3 events$/.test(r.validation)));
  check("a withdrawn trial version is in its own table", Page.models(withV3).includes("mh-trial") && Page.models(withV3).includes("1.2.0"));
  const none = [Page.coverage({ coverage_history: [] }), Page.revisions({ revisions: [] }), Page.models({ model_history: [], versions_without_period: [], documented_history: [] })];
  check("empty lists say so and draw no table", none.every((h) => /data-empty/.test(h) && !/<table/.test(h)));
  check("record text is escaped", !Page.models({ ...withV3, model_history: [{ ...withV3.model_history[0], summary: "<img src=x>" }] }).includes("<img"));

  // Validation reports: the list the route and the dashboard share.
  const part = (o = {}) => ({ status: "complete", data_range: "2026-01-01..2026-06-30", event_count: 40, model_version: "1.0.0", report_hash: "a".repeat(64), metric: { name: "missed-event share", value: "0.220", horizon: "30 days" }, ...o });
  const few = { status: "insufficient", event_count: 3, metric: null };
  const report = (o = {}) => ({ version_id: v1, class_label: CLASS, published_on: "2026-12-02", walk_forward: part(), outcomes: part(few), stability: [{ test: "reordered inputs", ...part() }],
    baselines: { ...part(), comparisons: [{ baseline: "market cap rank", result: "worse" }, { baseline: "constant rating", result: "better" }] }, ...o });
  const classes = CLASS_TRACKS.map((t) => t.class_label), bad = (o) => validationReportProblems([report(o)], classes);
  check("a complete report passes, and the published list is valid", validationReportProblems([report()], classes).length === 0 && validationReportProblems(VALIDATION_REPORTS, classes).length === 0);
  for (const [name, o, want] of [
    ["a metric on too few events", { outcomes: part({ ...few, metric: part().metric }) }, "outcomes:metric_on_insufficient"],
    ["a complete part without a metric", { walk_forward: part({ metric: null }) }, "walk_forward:metric"],
    ["no data range", { walk_forward: part({ data_range: null }) }, "walk_forward:data_range"],
    ["no event count", { outcomes: part({ event_count: null }) }, "outcomes:event_count"],
    ["another version's result", { walk_forward: part({ model_version: "9" }) }, "walk_forward:model_version"],
    ["no report hash", { baselines: { ...report().baselines, report_hash: "" } }, "baselines:report_hash"],
    ["no baseline comparisons", { baselines: part() }, "baselines:comparisons"],
    ["no stability tests", { stability: [] }, "stability:missing"],
    ["an unknown class", { class_label: "wallet" }, ":class_label"],
  ]) check(`report refused: ${name}`, bad(o).length === 1 && bad(o)[0].endsWith(want), bad(o));

  const dash = renderDashboard();
  check("the committed validation page is the generated one", fs.readFileSync(path.join(root, PAGE), "utf8") === dash);
  check("every class without a report reads 'No validation report yet'", (dash.match(/No validation report yet/g) || []).length === classes.length - new Set(VALIDATION_REPORTS.map((r) => r.class_label)).size);
  const filled = renderDashboard([report(), report({ version_id: `${FAM}@1.1.0`, published_on: "2026-12-09", ...Object.fromEntries(["walk_forward", "outcomes"].map((k) => [k, part({ model_version: "1.1.0" })])),
    stability: [{ test: "reordered inputs", ...part({ model_version: "1.1.0" }) }], baselines: { ...part({ model_version: "1.1.0" }), comparisons: report().baselines.comparisons } })]);
  check("the dashboard shows the class's newest report", filled.includes(`${FAM}@1.1.0`) && !filled.includes(`${FAM}@1.0.0`));
  const one = renderDashboard([report()]);
  check("a report shows all four parts, the unfavourable baseline, and no metric for the insufficient one",
    ["Walk-forward", "Baseline comparison", "Stability: reordered inputs", "Outcomes"].every((s) => one.includes(`<th scope="row">${s}</th>`)) && one.includes("worse than market cap rank") &&
    /data-status="insufficient"><th scope="row">Outcomes<\/th><td data-label="Result">Insufficient: too few events for a metric<\/td>/.test(one) && (one.match(/2026-01-01 to 2026-06-30/g) || []).length === 4);
  let threw = null; try { renderDashboard([report({ stability: [] })]); } catch (e) { threw = e.message; }
  check("an unpublishable report stops the page from being generated", /stability:missing/.test(threw || ""), threw);
  check("the route links the same report", JSON.stringify(publishedReportFor(v1, [report()])) === JSON.stringify(part()) && publishedReportFor(v2, [report()]) === null);
  const histPage = fs.readFileSync(path.join(root, "methodology/history/index.html"), "utf8");
  const plain = (h) => h.replace(/\{%-? comment[\s\S]*?endcomment -?%\}/g, " ").replace(/<[^>]+>/g, " ");
  const copy = [histPage, dash, one, Page.models(withV3), Page.models(wd), Page.coverage(cov), Page.revisions(revs), ...none].map(plain).join(" ");
  check("copy lint: no guarantee or forecast wording on either page", lintHistoryCopy(copy).length === 0, lintHistoryCopy(copy));
  const offered = [...histPage.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  const gated = ["native", "protocol-token", "stablecoin", "rwa", "derivative", "nft"].map((d) => JSON.parse(fs.readFileSync(path.join(root, `docs/models/classes/${d}/params.draft.json`), "utf8")).family_id);
  check("the history page offers every registered model", [...LEGACY_MODELS.map((m) => m.family.family_id), ...gated].every((f) => offered.includes(f)), offered);

  // test/model-history-a11y.cjs serves these answers from a stubbed API.
  const GOLD = path.join(root, "test/fixtures/model-history/page-answers.json");
  const answers = { model: await get(`/api/v1/models/history?family=${FAM}`), wallet: await get("/api/v1/models/history?family=wallet-credit"),
    coverage: await get(`/api/v1/coverage/history?cohort=${COHORT}`), coverage_new: await get(`/api/v1/coverage/history?cohort=${COHORT}&limit=2`), revisions: await get(`/api/v1/revisions?cohort=${COHORT}`), none: await get("/api/v1/revisions?cohort=nft") };
  const txt = JSON.stringify(answers, null, 1) + "\n";
  if (process.env.UPDATE_FIXTURES === "1") fs.writeFileSync(GOLD, txt);
  check("the browser suite's answers equal what the routes serve", fs.readFileSync(GOLD, "utf8") === txt);
}

// ── coverage counts and shape problems, by hand ───────────────────────────────
{
  const it = (state, ...reasons) => ({ state, item_json: JSON.stringify(reasons.length ? { reasons } : {}) });
  const rows = async (items) => coverageRows({ prepare: (q) => ({ bind: () => ({ all: async () => ({ results: /risk_snapshot_items/.test(q) ? items
    : [{ snapshot_id: "s", as_of: T(0), published_at: T(0), state: "published", failure_json: null }] }) }) }) }, { cohort_id: "c", chain: "*" });
  const [c] = await rows([it("rated"), it("rated"), it("not_applicable"), it("not_applicable", "class_not_covered"), it("withheld", "subject_excluded"), it("withheld", "input_stale", "other"),
    it("withheld", "input_stale"), it("withheld"), it("partially_assessed", "input_missing"), it("pending_review")]);
  check("coverage by hand: 10 members, 2 rated, 3 excluded, 5 withheld under their first reason or, without one, their state",
    c.eligible === 10 && c.rated === 2 && c.excluded === 3 && JSON.stringify(Object.entries(c.withheld).sort()) === JSON.stringify([["input_missing", 1], ["input_stale", 2], ["pending_review", 1], ["withheld", 1]]), c);
  check("a payload that is no object is one named problem, not a crash", [null, undefined, "text", 5].every((p) => payloadShapeProblems(p).join() === "payload:not_an_object"));
  const broken = payloadShapeProblems({ model_history: [{}], coverage_history: [{}], revisions: [{ reason: "model_rollback" }] });
  check("the shape check reads every list, and a rollback must name its version", broken.some((p) => p.startsWith("model_history[0].")) && broken.some((p) => p.startsWith("coverage_history[0].")) && broken.includes("revisions[0].rolled_back_version:missing"), broken.slice(0, 4));
  let e = null;
  try { await recordRevisionKind(db, { snapshot_id: "no-such-snapshot", revision_kind: "data_correction", actor_role: "data_steward", at: T(6) }); } catch (x) { e = x.code; }
  check("a kind for a snapshot that does not exist is refused by name", e === "not_a_published_revision", e);
}

const failedN = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failedN}/${results.length} passed`);
if (failedN) process.exit(1);
