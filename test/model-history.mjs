/* #252 records from the real registry and snapshots (worker/lib/model-history.js),
 * checked with session 10's validators (validation/lib/history.js).
 * Synthetic: the 25-subject cohort from #179 on real migrations (node:sqlite D1 shim).
 * Standalone: `node test/model-history.mjs`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels, LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, publishCohort, getSnapshot } from "../worker/lib/snapshot.js";
import { reviewChange, runShadow, startCanary, checkGuardrails, canaryObservations, canaryPlan, promote, rollback } from "../worker/lib/model-change.js";
import { modelPeriods, coverageRows, revisionRecords } from "../worker/lib/model-history.js";
import { checkTiling, checkCoverage, checkRevisions, renderHistory, parseTables, PERIOD_STATUS_LABEL } from "../validation/lib/history.js";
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
const rev = await job(asOf0, { revision_of: s0.snapshot_id, revision_reason: REASON_TEXT, published_at: T(2, 18) });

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
await job(asOf4);
await rollback(db, { family_id: FAM, class_label: CLASS, actor_role: "model_owner", reason: "rehearsal", at: T(5) });
const asOf5 = await ingest(5);
await job(asOf5);

// ── model history ─────────────────────────────────────────────────────────────
const tables = ["model_versions", "model_transitions", "model_promotions", "risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events"];
const before = tables.map(count);
const periods = await modelPeriods(db, { family_id: FAM, class_label: CLASS });
const coverage = await coverageRows(db, { cohort_id: COHORT, chain: CHAIN });
const revisions = await revisionRecords(db, { cohort_id: COHORT });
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
  const gdb = new D1(path.join(root, "migrations"));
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

const failedN = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failedN}/${results.length} passed`);
if (failedN) process.exit(1);
