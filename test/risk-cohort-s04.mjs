/* Mixed-class risk snapshot over session 04's frozen first-25 manifest (S05-N38).
 * The 25 ranked subject ids of test/fixtures/cohort/first-25-manifest.json
 * (S04-N40) are the cohort; the manifest has no asset class, so each id takes
 * the class, outcome and synthetic features of a #183 member template from
 * test/fixtures/risk-cohort/cohort.mjs, round-robin in rank order. Every item
 * must have one outcome and reconstruct; ids S04 did not rank must not appear.
 * Synthetic and offline. Standalone: `node test/risk-cohort-s04.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, NEGATIVE_FIXTURE_KINDS } from "../worker/lib/class-gate.js";
import { recordObservation, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { PT_FEATURES, protocolTokenFeatureEvaluator, cohortOutcomes, evidenceExport, recomputeFromExport } from "../worker/lib/risk-cohort.js";
import { FIXTURE_PARAMS, DECIDE_PARAMS } from "./fixtures/class-protocol-token/dossiers.mjs";
import { AS_OF, FRESH, MEMBERS } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

// ── S04's frozen manifest, read as is ───────────────────────────────────────
const MANIFEST_PATH = "test/fixtures/cohort/first-25-manifest.json";
const manifestText = read(MANIFEST_PATH);
const manifestHash = crypto.createHash("sha256").update(manifestText).digest("hex");
const S04 = JSON.parse(manifestText);
const ranked = S04.ranked.slice().sort((a, b) => a.rank - b.rank);
const notRanked = S04.not_ranked.map((r) => r.subject_id);
check("the S04 manifest ranks 25 distinct subjects and lists the others as not ranked",
  ranked.length === 25 && new Set(ranked.map((r) => r.subject_id)).size === 25 && S04.counts.ranked === 25 && notRanked.every((id) => !ranked.some((r) => r.subject_id === id)), S04.counts);

// Templates: every #183 member kind; the round-robin gives a mix of all four classes.
const TEMPLATES = MEMBERS.filter((m) => !m.dropped_in_second);
const assigned = ranked.map((r, i) => ({ subject_id: r.subject_id, rank: r.rank, tpl: TEMPLATES[i % TEMPLATES.length] }));
const classOf = Object.fromEntries(assigned.map((a) => [a.subject_id, a.tpl.class]));
check("the cohort mixes classes", new Set(Object.values(classOf)).size >= 4, [...new Set(Object.values(classOf))]);

// ── registry: protocol_token ready (fixture sign-off), the others draft ─────
const T0 = "2026-11-01T00:00:00.000Z";
const db = new D1(path.join(root, "migrations"));
await registerLegacyModels(db, T0);
const FAMILY = { protocol_token: "protocol-token-risk", stablecoin: "stablecoin-risk", native_crypto: "native-crypto-risk", derivative_position: "derivative-risk" };
const versionClass = {};
for (const [cls, fam] of Object.entries(FAMILY)) {
  await registerFamily(db, { family_id: fam, quantity: "risk_severity", description: `S05-N38 fixture ${cls}`, outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: fam, version: "0.1.0-draft", class_label: cls, subject_types: ["asset"],
    params: cls === "protocol_token" ? { ...DECIDE_PARAMS, class_params: FIXTURE_PARAMS } : DECIDE_PARAMS, author_role: "risk_research", card_ref: `docs/models/cards/${cls.replace("_", "-")}.md` }, T0);
  versionClass[`${fam}@0.1.0-draft`] = cls;
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "fixture", at: T0 });
  if (cls === "protocol_token") {
    const art = JSON.parse(read("docs/models/classes/protocol-token/artifacts.json"));
    const content = { model_card: { markdown: read("docs/models/cards/protocol-token.md") }, exclusions: art.exclusions, source_hierarchy: art.source_hierarchy, confidence_rules: art.confidence_rules,
      fixtures: { positive: { count: 8, passed: 8, failed: 0 }, negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])) } };
    for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, content[a], { author_role: "risk_research", reviewer_role: "synthetic_fixture_reviewer", at: T0 });
    for (const s of ["canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) });
    await recordGateEvent(db, cls, "passed", { version_id: v.version_id, actor_role: "synthetic_fixture_reviewer", reason: "fixture only", at: T0 });
  }
}

// ── stored features, per S04 id ─────────────────────────────────────────────
for (const a of assigned) {
  for (const [key, [value, t]] of Object.entries(a.tpl.features(FRESH))) {
    const o = await recordObservation(db, { subject_type: "asset", subject_id: a.subject_id, metric_key: key, unit: PT_FEATURES[key], source_id: "synthetic_collector",
      source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: value, status: "observed", observed_at: t, ingested_at: t });
    await recordFeature(db, { subject_type: "asset", subject_id: a.subject_id, feature_key: key, definition_version: "1", value_text: value, unit: PT_FEATURES[key], status: "observed",
      window_start: t, window_end: t, sampling: {}, computed_at: t, age_seconds: 0, missingness: [], disagreement: null }, [o.observation_id]);
  }
}
const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
for (const f of Object.values(FAMILY)) if (!EVAL[f]) EVAL[f] = () => { throw new Error(`evaluator for ${f} must not run`); };
const subjects = assigned.map((a) => ({ subject_type: "asset", subject_id: a.subject_id }));
const job = () => runPublicationJob(db, { cohort_id: `s04:${S04.cohort_id}:${S04.selection_version}`, familyFor: (c) => FAMILY[c], subjects, as_of: AS_OF, published_at: AS_OF,
  evaluators: EVAL, contextFor: async (s) => ({ class: classOf[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } }) });

// ── publish, outcomes, reconstruction ───────────────────────────────────────
const p = await job();
check("the snapshot over S04's ranked ids publishes", p.state === "published", p);
const snap = await getSnapshot(db, p.snapshot_id);
const ids = snap.items.map((it) => it.subject.id).sort();
check("its items are exactly S04's 25 ranked ids", JSON.stringify(ids) === JSON.stringify(ranked.map((r) => r.subject_id).sort()));
check("no id S04 did not rank appears", !snap.items.some((it) => notRanked.includes(it.subject.id)));
const out = cohortOutcomes(snap, classOf, versionClass);
check("every subject has exactly one outcome", out.members === 25 && out.distinct_members === 25, out);
const wrong = assigned.filter((a) => out.outcomes.find((o) => o.subject_id === a.subject_id)?.outcome !== a.tpl.expect);
check("each subject's outcome is its template's expected outcome", !wrong.length, wrong.map((a) => [a.rank, a.tpl.subject_id]));
check("no subject is rated by another class's model", out.cross_class_ratings.length === 0);
check("only protocol tokens with complete, fresh inputs are rated; the draft classes are withheld as class_model_not_ready",
  snap.items.every((it) => (it.state === "rated") === (classOf[it.subject.id] === "protocol_token" && it.reasons.length === 0)) &&
  snap.items.filter((it) => classOf[it.subject.id] !== "protocol_token").every((it) => it.reasons[0] === "class_model_not_ready"));
const bad = [];
for (const a of assigned) {
  const r = await reconstruct(db, p.snapshot_id, "asset", a.subject_id, EVAL);
  if (!(r.status === "ok" && r.equal)) bad.push({ rank: a.rank, r: r.status, equal: r.equal });
}
check("all 25 items reconstruct to the published value (lineage chain, or withheld before evaluation)", !bad.length, bad);
const rated = assigned.filter((a) => a.tpl.class === "protocol_token");
const rc = [];
for (const a of rated) rc.push((recomputeFromExport(JSON.parse(JSON.stringify(await evidenceExport(db, p.snapshot_id, "asset", a.subject_id))), protocolTokenFeatureEvaluator)).equal);
check("every protocol-token item recomputes from its export alone, without the database", rc.length > 0 && rc.every(Boolean), rc);
const again = await job();
check("re-running the same cutoff yields the same snapshot", again.snapshot_id === p.snapshot_id && again.created === false);
check("the S04 manifest is read, never written (hash unchanged)", crypto.createHash("sha256").update(read(MANIFEST_PATH)).digest("hex") === manifestHash);

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
