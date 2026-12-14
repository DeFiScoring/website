/* Model change control (#185). Real migrations on the node:sqlite D1 shim;
 * the synthetic 25-subject cohort from #179. Two versions differ in one band
 * floor, so the band changes are known in advance.
 * Standalone: `node test/model-change.mjs`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, classReadiness, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, currentSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { bandFor, REFERENCE_BANDS, BAND_LABELS } from "../worker/lib/asset-bands.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import {
  paramDiff, reviewChange, runShadow, canarySubset, startCanary, canaryPlan, checkGuardrails, canaryObservations, canaryVsControl,
  promote, rollback, listTransitionsPublic, changelog, candidateState, ChangeControlError,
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
const env = { DB: db };

// ── v1 active through the readiness gate (first version of the class: no change control) ──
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

// S05-081: an approval is bound to the revision it reviewed
{
  const toCanary = async (vid, at) => {
    await transition(db, vid, "shadow", { actor_role: "model_owner", reason: "approved change enters shadow", at });
    await runShadow(db, { version_id: vid, cycles: [asOf4], subjects: SUBJECTS, contextFor, evaluators: EVAL, at });
    await startCanary(db, { version_id: vid, subjects: SUBJECTS, fraction: 0.4, entry_criteria: { shadow_runs: 1 }, exit_criteria: { canary_cycles: 1 },
      guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 0 }, actor_role: "model_owner", at });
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
}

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

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
