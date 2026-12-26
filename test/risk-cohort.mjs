/* First risk snapshot over a mixed-class synthetic cohort, and its reconstruction (#183).
 * Real migrations on the node:sqlite D1 shim. The protocol-token gate is signed here by
 * a synthetic reviewer role for the fixture only; the real gate (#400) is unsigned.
 * Standalone: `node test/risk-cohort.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, NEGATIVE_FIXTURE_KINDS, classReadiness, gateMissing } from "../worker/lib/class-gate.js";
import { REASONS } from "../worker/lib/asset-bands.js";
import { recordObservation, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, currentSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { PT_FEATURES, protocolTokenFeatureEvaluator, cohortOutcomes, evidenceExport, recomputeFromExport, snapshotArchiveDeliveries } from "../worker/lib/risk-cohort.js";
import { admitObservation, OBSERVATION_FIELDS } from "../validation/lib/pit-archive.js";
import { createHash } from "node:crypto";
import { FIXTURE_PARAMS, DECIDE_PARAMS } from "./fixtures/class-protocol-token/dossiers.mjs";
import { AS_OF, AS_OF_2, FRESH, FRESH_2, MEMBERS, SELECTION } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const T0 = "2026-11-01T00:00:00.000Z";
const db = new D1(path.join(root, "migrations"));
await registerLegacyModels(db, T0);

// ── registry: one ready class (fixture sign-off), three draft classes ───────
const PT_PARAMS = { ...DECIDE_PARAMS, class_params: FIXTURE_PARAMS };
const FAMILY = { protocol_token: "protocol-token-risk", stablecoin: "stablecoin-risk", native_crypto: "native-crypto-risk", derivative_position: "derivative-risk", rwa: "rwa-risk", nft_collection: "nft-collection-risk" };
const versionClass = {};
for (const [cls, fam] of Object.entries(FAMILY)) {
  await registerFamily(db, { family_id: fam, quantity: "risk_severity", description: `#183 fixture ${cls}`, outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: fam, version: "0.1.0-draft", class_label: cls, subject_types: ["asset"],
    params: cls === "protocol_token" ? PT_PARAMS : DECIDE_PARAMS, author_role: "risk_research", card_ref: `docs/models/cards/${cls.replace("_", "-")}.md` }, T0);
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

// ── stored features (what #182 collectors would write) ─────────────────────
async function store(fresh) {
  for (const m of MEMBERS) {
    for (const [key, [value, at]] of Object.entries(m.features(fresh))) {
      const t = at === fresh ? fresh : at;
      const o = await recordObservation(db, { subject_type: "asset", subject_id: m.subject_id, metric_key: key, unit: PT_FEATURES[key], source_id: "synthetic_collector",
        source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: value, status: "observed", observed_at: t, ingested_at: t });
      await recordFeature(db, { subject_type: "asset", subject_id: m.subject_id, feature_key: key, definition_version: "1", value_text: value, unit: PT_FEATURES[key], status: "observed",
        window_start: t, window_end: t, sampling: {}, computed_at: t, age_seconds: 0, missingness: [], disagreement: null }, [o.observation_id]);
    }
  }
}
const classOf = Object.fromEntries(MEMBERS.map((m) => [m.subject_id, m.class]));
const contextFor = async (s) => ({ class: classOf[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } });
const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
for (const f of Object.values(FAMILY)) if (!EVAL[f]) EVAL[f] = () => { throw new Error(`evaluator for ${f} must not run`); };
const subjectsOf = (sel) => sel.members.filter((m) => sel.selected.includes(m.subject_id)).map(({ subject_type, subject_id }) => ({ subject_type, subject_id }));
const run = (sel, as_of, extra = {}) => runPublicationJob(db, { cohort_id: "first-25-synthetic", familyFor: (c) => FAMILY[c], subjects: subjectsOf(sel), as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });

// ── 1. first snapshot: one outcome per member ───────────────────────────────
await store(FRESH);
const p1 = await run(SELECTION(), AS_OF);
check("first snapshot publishes", p1.state === "published", p1);
const s1 = await getSnapshot(db, p1.snapshot_id);
const o1 = cohortOutcomes(s1, classOf, versionClass);
check("every cohort member has exactly one outcome", o1.members === MEMBERS.length && o1.distinct_members === MEMBERS.length, o1);
for (const m of MEMBERS) {
  const got = o1.outcomes.find((o) => o.subject_id === m.subject_id)?.outcome;
  check(`${m.subject_id} (${m.class}) → ${m.expect}`, got === m.expect, got);
}
check("no member is rated by a model for another class", o1.cross_class_ratings.length === 0);
check("outcome counts are reported (rated 2; withheld by reason)",
  o1.counts.rated === 2 && o1.counts["withheld:class_model_not_ready"] === 3 && o1.counts["withheld:input_stale"] === 1 && o1.counts["withheld:required_dimension_insufficient"] === 1, o1.counts);
// S05-068: class, model and coverage fields survive into the public projection for every member.
{
  const bad = s1.items.filter((it) => it.class_label !== classOf[it.subject.id] || !it.model_version || versionClass[it.model_version] !== classOf[it.subject.id]
    || (it.reasons?.[0] !== "class_model_not_ready" && !(it.coverage && it.coverage.value === 1 && it.coverage.sources === 3 && it.coverage.history_days === 60))
    || (it.reasons?.[0] === "class_model_not_ready" && it.coverage !== null));
  check("S05-068: every public item names its class, its model version (of that class) and, once evaluated, its coverage",
    !bad.length, bad.map((it) => ({ id: it.subject.id, class_label: it.class_label, model_version: it.model_version, coverage: it.coverage })));
  check("S05-068: the snapshot projection keeps the pinned model versions and the coverage summary",
    Array.isArray(s1.snapshot.model_versions) || typeof s1.snapshot.model_versions === "object" ? Object.keys(s1.snapshot.model_versions).length > 0 && s1.snapshot.coverage.subjects === s1.items.length : false, s1.snapshot);
}
check("snapshot coverage summary agrees with the outcomes", s1.snapshot.coverage.subjects === 7 && s1.snapshot.coverage.rated === 2, s1.snapshot.coverage);
{
  const wrong = await runPublicationJob(db, { cohort_id: "misconfigured", familyFor: (c) => (c === "stablecoin" ? "protocol-token-risk" : FAMILY[c]),
    subjects: [{ subject_type: "asset", subject_id: "stb_1" }], as_of: AS_OF, published_at: AS_OF, evaluators: EVAL, contextFor });
  const it = (await getSnapshot(db, wrong.snapshot_id)).items[0];
  check("misrouting a stablecoin to the protocol-token family still never rates it", it.state !== "rated" && ["class_model_not_ready", "subject_model_mismatch"].includes(it.reasons[0]), it);
}

// ── 2. reconstruction: database path and export-only path ───────────────────
for (const id of ["tok_full", "tok_dropped"]) {
  const r = await reconstruct(db, p1.snapshot_id, "asset", id, EVAL);
  check(`reconstruct(${id}) from the lineage chain equals the published item`, r.status === "ok" && r.equal, r);
}
{
  const exp = await evidenceExport(db, p1.snapshot_id, "asset", "tok_full");
  check("export carries the published item, 16 input features, parameters and the card reference",
    exp.features.length === Object.keys(PT_FEATURES).length && exp.model.params.class_params && exp.model.card_ref === "docs/models/cards/protocol-token.md" && exp.published.state === "rated");
  const rc = recomputeFromExport(JSON.parse(JSON.stringify(exp)), protocolTokenFeatureEvaluator);
  check("independent recompute from the export alone (no database) equals the published rating", rc.equal, rc);
  const tampered = JSON.parse(JSON.stringify(exp));
  tampered.features.find((f) => f.feature_key === "pt.treasury_own_share").value_text = "0.95";
  check("a tampered export input does not reproduce the published value", recomputeFromExport(tampered, protocolTokenFeatureEvaluator).equal === false);
  const wx = await evidenceExport(db, p1.snapshot_id, "asset", "tok_missing");
  const wr = recomputeFromExport(JSON.parse(JSON.stringify(wx)), protocolTokenFeatureEvaluator);
  const publishedMissing = wx.published.dimensions.filter((d) => d.state !== "assessed").map((d) => `${d.key}:${d.state}`);
  check("withheld outcome: the missing inputs named by the recompute match the published item (treasury)",
    wr.equal && JSON.stringify(wr.missing_inputs) === JSON.stringify(publishedMissing) && publishedMissing[0] === "treasury:insufficient", { wr: wr.missing_inputs, publishedMissing });
  const nx = await evidenceExport(db, p1.snapshot_id, "asset", "stb_1");
  check("class-not-ready outcome reconstructs as withheld before evaluation, with no features", recomputeFromExport(nx, protocolTokenFeatureEvaluator).reason === "withheld_before_evaluation" && nx.features.length === 0);
  // #183: the withholding is re-derived from the export's registry basis, not copied from the published item.
  const nr = recomputeFromExport(JSON.parse(JSON.stringify(nx)), protocolTokenFeatureEvaluator);
  check("#183: a withheld-before-evaluation export carries its registry basis (subject types, active version, gate state as of the as-of)",
    nx.withholding && nx.withholding.as_of === AS_OF && nx.withholding.class_label === "stablecoin" && nx.withholding.active_version_id === null &&
    nx.withholding.gate_state === "not_started" && JSON.stringify(nx.withholding.version_subject_types) === JSON.stringify(["asset"]), nx.withholding);
  check("#183: the recompute re-derives class_model_not_ready from that basis and only then says equal",
    nr.equal === true && nr.basis === "export_withholding" && nr.recomputed?.reasons?.[0] === "class_model_not_ready", nr);
  const activeBasis = JSON.parse(JSON.stringify(nx)); activeBasis.withholding.active_version_id = "x".repeat(64);
  const wrongType = JSON.parse(JSON.stringify(nx)); wrongType.withholding.subject_type = "wallet";
  const noBasis = JSON.parse(JSON.stringify(nx)); delete noBasis.withholding;
  const wrongReason = JSON.parse(JSON.stringify(nx)); wrongReason.published.reasons = ["input_stale"];
  check("#183: a basis showing an active version, a published reason the basis does not explain, or a missing basis is not equal",
    recomputeFromExport(activeBasis, protocolTokenFeatureEvaluator).equal === false && recomputeFromExport(wrongReason, protocolTokenFeatureEvaluator).equal === false &&
    recomputeFromExport(noBasis, protocolTokenFeatureEvaluator).reason === "withholding_basis_missing" && recomputeFromExport(noBasis, protocolTokenFeatureEvaluator).equal === false);
  const mm = recomputeFromExport(wrongType, protocolTokenFeatureEvaluator);
  check("#183: a subject type outside the version re-derives subject_model_mismatch (not equal to the published class_model_not_ready)",
    mm.recomputed?.reasons?.[0] === "subject_model_mismatch" && mm.equal === false, mm);
  check("#183: evaluated exports carry no withholding basis (their recompute runs the evaluator)", !("withholding" in exp) && !("withholding" in wx));
}

// ── 2b. #245 deliveries for the first snapshot's inputs (snapshotArchiveDeliveries) ──
{
  const deliveries = await snapshotArchiveDeliveries(db, p1.snapshot_id, { storageClassFor: (lid) => (lid === "unregistered" ? "hash_only" : "unknown_licence_class") });
  const snap = await getSnapshot(db, p1.snapshot_id);
  const links = new Map();
  for (const it of snap.items) for (const l of it.evidence.filter((x) => x.rel === "observation")) links.set(l.observation_id, { ...l, subject_id: it.subject.id });
  const key = (subject, dataset, source, observed_at) => [subject, dataset, source, observed_at].join("|");
  const deliveredKeys = deliveries.map((d) => key(d.subject_id, d.dataset, d.source, d.observed_at));
  const linkKeys = [...links.values()].map((l) => key(l.subject_id, l.feature_key, l.source_id, l.observed_at));
  check("#245 deliveries: every input observation of every evaluated item is delivered exactly once",
    links.size > 0 && deliveries.length === links.size && new Set(deliveredKeys).size === deliveries.length && linkKeys.every((k) => deliveredKeys.includes(k)), { deliveries: deliveries.length, links: links.size });
  const statusOf = Object.fromEntries(db.db.prepare("SELECT subject_id, metric_key, source_id, observed_at, status FROM observations").all()
    .map((o) => [key(o.subject_id.replace(/^[a-z_]+:/, ""), o.metric_key, o.source_id, o.observed_at), o.status]));
  check("#245 deliveries: each keeps its observation status, and a reason exactly when the status carries no value",
    deliveries.every((d) => d.status === (statusOf[key(d.subject_id, d.dataset, d.source, d.observed_at)] === "stale" ? "observed" : statusOf[key(d.subject_id, d.dataset, d.source, d.observed_at)]) &&
      (["observed", "observed_zero"].includes(d.status) ? !("reason" in d) : /^collector_/.test(d.reason))));
  check("#245 deliveries: the storage class comes from the envelope licence (unregistered → hash_only here); only archive-schema fields",
    deliveries.every((d) => d.storage_class === "hash_only" && Object.keys(d).every((k) => OBSERVATION_FIELDS.includes(k))));
  // Fixture subject ids (tok_full) are not #149 ids; map each to a fixed canonical-shaped id for the admission check only.
  const A = "0123456789abcdefghjkmnpqrstvwxyz";
  const canon = (id) => "ast_" + [...createHash("sha256").update(id).digest()].slice(0, 26).map((b) => A[b % 32]).join("");
  const admitted = [], refused = [];
  for (const d of deliveries) { try { admitted.push(admitObservation({ ...d, subject_id: canon(d.subject_id) })); } catch (e) { refused.push({ d, code: e.code }); } }
  check("#245 deliveries: every delivery is admissible by pit-archive admitObservation, hash-only (value dropped, value hash kept)",
    refused.length === 0 && admitted.length === deliveries.length && admitted.every((e) => e.value === null && e.value_hash), refused[0]);
}

// ── 3. second snapshot: a member dropped; the first stays readable ──────────
await store(FRESH_2);
const p2 = await run(SELECTION(true), AS_OF_2);
const s2 = await getSnapshot(db, p2.snapshot_id);
check("second snapshot omits the dropped member and keeps one outcome per remaining member",
  p2.snapshot_id !== p1.snapshot_id && s2.items.length === MEMBERS.length - 1 && !s2.items.some((i) => i.subject.id === "tok_dropped"));
const cur = await currentSnapshot(db, "first-25-synthetic", AS_OF_2);
check("the pointer names the second snapshot current", cur.snapshot?.snapshot_id === p2.snapshot_id, cur);
const again = await getSnapshot(db, p1.snapshot_id);
check("the first snapshot is still readable, with the dropped member's rating", again.items.some((i) => i.subject.id === "tok_dropped" && i.state === "rated"));
check("the dropped member still reconstructs from the first snapshot", (await reconstruct(db, p1.snapshot_id, "asset", "tok_dropped", EVAL)).equal);

// ── 3b. corrected issuer mapping (S05-067): a revision, with the original kept ──
{
  // The issuer map first placed tok_full under a protocol-token issuer; research corrects it to a stablecoin issuer.
  const subjects = [{ subject_type: "asset", subject_id: "tok_full" }];
  const ctx = (cls) => async () => ({ class: cls, coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } });
  const orig = await runPublicationJob(db, { cohort_id: "issuer-correction", familyFor: (c) => FAMILY[c], subjects, as_of: AS_OF_2, published_at: AS_OF_2, evaluators: EVAL, contextFor: ctx("protocol_token") });
  const fixedAt = new Date(Date.parse(AS_OF_2) + 3600000).toISOString();
  const rev = await runPublicationJob(db, { cohort_id: "issuer-correction", familyFor: (c) => FAMILY[c], subjects, as_of: AS_OF_2, published_at: fixedAt, evaluators: EVAL,
    contextFor: ctx("stablecoin"), revision_of: orig.snapshot_id, revision_reason: "issuer_mapping_corrected", revision: { revision_kind: "data_correction", actor_role: "data_steward" } });
  const o = await getSnapshot(db, orig.snapshot_id), r = await getSnapshot(db, rev.snapshot_id);
  const oi = o.items[0], ri = r.items[0];
  check("S05-067: the correction is a revision of the original snapshot, with its reason, at the same as-of",
    rev.snapshot_id !== orig.snapshot_id && r.snapshot.revision_of === orig.snapshot_id && r.snapshot.revision_reason === "issuer_mapping_corrected" && r.snapshot.as_of === o.snapshot.as_of, r.snapshot);
  check("S05-067: the original stays readable as published and is marked superseded by the revision",
    oi.state === "rated" && oi.class_label === "protocol_token" && o.snapshot.superseded === true && o.snapshot.superseded_by.join() === rev.snapshot_id, { oi: oi.state, sb: o.snapshot.superseded_by });
  check("S05-067: the revised item carries the corrected class and that class's model, and is not rated by the old one",
    ri.class_label === "stablecoin" && versionClass[ri.model_version] === "stablecoin" && ri.state !== "rated" && ri.reasons[0] === "class_model_not_ready", ri);
  check("S05-067: the original item still reconstructs exactly from its own lineage", (await reconstruct(db, orig.snapshot_id, "asset", "tok_full", EVAL)).equal);
  const cur = await currentSnapshot(db, "issuer-correction", fixedAt);
  check("S05-067: the cohort pointer names the revision current", cur.snapshot?.snapshot_id === rev.snapshot_id, cur.snapshot);
}

// ── 3c. every class without a passed gate refuses publication informatively (S05-090) ──
{
  const notReady = Object.keys(FAMILY).filter((c) => c !== "protocol_token");
  const subjects = notReady.map((c) => ({ subject_type: "asset", subject_id: `gate_${c}` }));
  const cls = Object.fromEntries(notReady.map((c) => [`gate_${c}`, c]));
  const p = await runPublicationJob(db, { cohort_id: "gate-refusal", familyFor: (c) => FAMILY[c], subjects, as_of: AS_OF_2, published_at: AS_OF_2, evaluators: EVAL,
    contextFor: async (s) => ({ class: cls[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } }) });
  const snap = await getSnapshot(db, p.snapshot_id);
  const text = Object.fromEntries(REASONS.map((r) => [r.code, r.text]));
  const report = [];
  for (const c of notReady) {
    const it = snap.items.find((i) => i.subject.id === `gate_${c}`);
    const r = await classReadiness(db, c);
    const missing = await gateMissing(db, `${FAMILY[c]}@0.1.0-draft`);
    const ok = it.state === "withheld" && it.reasons[0] === "class_model_not_ready" && it.overall == null && it.class_label === c && versionClass[it.model_version] === c
      && /gate/.test(text[it.reasons[0]]) && r.ready === false && r.reason === "class_model_not_ready" && r.gate_state === "not_started" && missing.length > 0;
    report.push({ c, ok, state: it.state, reason: it.reasons[0], model_version: it.model_version, gate_state: r.gate_state, missing: missing.length });
  }
  check("S05-090: each of the five classes without a passed gate is withheld as class_model_not_ready, naming its class, its draft version and a reason text that cites the gate",
    report.length === 5 && report.every((x) => x.ok), report);
  check("S05-090: for each, the readiness check states the gate state and the draft's missing artefacts (nothing is silently empty)",
    report.every((x) => x.gate_state === "not_started" && x.missing >= 5), report.map((x) => [x.c, x.missing]));
  check("S05-090: no refused class shows an overall value or a band label", snap.items.every((i) => i.overall == null && i.label === "Not scored"), snap.items.map((i) => i.label));
}

// ── 4. labelling ────────────────────────────────────────────────────────────
{
  const all = JSON.stringify([s1, s2]);
  check("no snapshot output reads as a forecast or guarantee", !/guarantee|forecast|will default|safe to hold/i.test(all));
  check("the fixture reviewer role is synthetic and named so", /synthetic_fixture_reviewer/.test(read("test/risk-cohort.mjs")));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
