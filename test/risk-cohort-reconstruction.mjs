/* #183 acceptance: two independent reconstructions of a mixed-class snapshot from one
 * synthetic input identified by its content digest, and withholding when a required
 * observation expires or is unavailable. Real migrations on the node:sqlite D1 shim.
 * The protocol-token gate is signed by a synthetic fixture reviewer role, for this
 * fixture only; the real gate (#400) is unsigned. Every value is invented.
 * Section 5: identifiers agree (S05-066), a fresh process rebuilds from the export file alone
 * (S05-062), and a later-learned observation is not read at the original cutoff (S05-065).
 * Standalone: `node test/risk-cohort-reconstruction.mjs`.
 */
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels, canonicalJson, paramsHash } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, NEGATIVE_FIXTURE_KINDS } from "../worker/lib/class-gate.js";
import { recordObservation, recordFeature, lineageChain } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, getItem, reconstruct } from "../worker/lib/snapshot.js";
import { PT_FEATURES, protocolTokenFeatureEvaluator, evidenceExport, recomputeFromExport, inputDigest } from "../worker/lib/risk-cohort.js";
import { FIXTURE_PARAMS, DECIDE_PARAMS } from "./fixtures/class-protocol-token/dossiers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const DAY = 86400000;
const plus = (t, days) => new Date(Date.parse(t) + days * DAY).toISOString();

// ── the one synthetic input (what #182 collectors would write) ──────────────
const T0 = "2026-11-01T00:00:00.000Z";
const AT = "2026-12-01T11:00:00.000Z";       // collection time
const PUB = "2026-12-01T12:00:00.000Z";      // first publication
const MAX_AGE = DECIDE_PARAMS.onboarding.max_input_age_days; // 7
const INPUT = Object.freeze({
  "pt.circulating_supply": "1000000", "pt.circulating_sources": "2", "pt.circulating_spread": "0.005",
  "pt.unlock_share_in_horizon": "0", "pt.mint_authority": "0",
  "pt.controls_immutable": "0", "pt.controls_eoa_upgrade": "0", "pt.controls_min_delay_seconds": "172800",
  "pt.treasury_own_share": "0.2",
  "pt.incident_review_age_days": "10", "pt.incidents_in_lookback": "0", "pt.incidents_unremediated": "0",
  "pt.liq_ref_cost_bps": "20", "pt.liq_ref_insufficient_depth": "0", "pt.liq_pol_share": "0.1", "pt.liq_venue_coverage": "3",
});
const rowsFor = (overrides = {}) => Object.keys(PT_FEATURES).map((k) => {
  const o = overrides[k] || {};
  const status = o.status || "observed";
  return { feature_key: k, value_text: status === "unavailable" ? null : (o.value ?? INPUT[k]), status, computed_at: o.at || AT,
    observed_at: o.observed || o.at || AT, ingested_at: o.ingested || o.observed || o.at || AT };
});
// Members: same input, except one required observation expired or unavailable; two draft-class members.
const MEMBERS = [
  { id: "tok_ref", cls: "protocol_token", rows: rowsFor() },
  { id: "tok_expired_treasury", cls: "protocol_token", rows: rowsFor({ "pt.treasury_own_share": { at: plus(PUB, -(MAX_AGE + 1)) } }) },
  { id: "tok_unavailable_treasury", cls: "protocol_token", rows: rowsFor({ "pt.treasury_own_share": { status: "unavailable" } }) },
  // Observed 8 days before publication, ingested a day later, recomputed at collection time (fresh computed_at).
  { id: "tok_recomputed_treasury", cls: "protocol_token", rows: rowsFor({ "pt.treasury_own_share": { observed: plus(PUB, -(MAX_AGE + 1)), ingested: plus(PUB, -MAX_AGE) } }) },
  { id: "stb_ref", cls: "stablecoin", rows: [] },
  { id: "nat_ref", cls: "native_crypto", rows: [] },
];
const SOURCE = { source_id: "synthetic_collector", source_class: "indexer", evidence: syntheticEvidence("indexer") };
const DIGEST = inputDigest(MEMBERS[0].rows);

// ── registry: protocol token ready (fixture sign-off); stablecoin, native draft ──
const db = new D1(path.join(root, "migrations"));
await registerLegacyModels(db, T0);
const FAMILY = { protocol_token: "protocol-token-risk", stablecoin: "stablecoin-risk", native_crypto: "native-crypto-risk" };
for (const [cls, fam] of Object.entries(FAMILY)) {
  await registerFamily(db, { family_id: fam, quantity: "risk_severity", description: `#183 reconstruction fixture ${cls}`, outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: fam, version: "0.1.0-draft", class_label: cls, subject_types: ["asset"],
    params: cls === "protocol_token" ? { ...DECIDE_PARAMS, class_params: FIXTURE_PARAMS } : DECIDE_PARAMS, author_role: "risk_research",
    card_ref: `docs/models/cards/${cls.replace("_", "-")}.md` }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "fixture", at: T0 });
  if (cls !== "protocol_token") continue;
  const art = JSON.parse(read("docs/models/classes/protocol-token/artifacts.json"));
  const content = { model_card: { markdown: read("docs/models/cards/protocol-token.md") }, exclusions: art.exclusions, source_hierarchy: art.source_hierarchy, confidence_rules: art.confidence_rules,
    fixtures: { positive: { count: 8, passed: 8, failed: 0 }, negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])) } };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, content[a], { author_role: "risk_research", reviewer_role: "synthetic_fixture_reviewer", at: T0 });
  for (const s of ["canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) });
  await recordGateEvent(db, cls, "passed", { version_id: v.version_id, actor_role: "synthetic_fixture_reviewer", reason: "fixture only", at: T0 });
}

for (const m of MEMBERS) for (const r of m.rows) {
  const valued = r.status === "observed";
  const o = await recordObservation(db, { subject_type: "asset", subject_id: m.id, metric_key: r.feature_key, unit: PT_FEATURES[r.feature_key], ...SOURCE,
    value_text: valued ? r.value_text : null, status: r.status, observed_at: r.observed_at, ingested_at: r.ingested_at });
  await recordFeature(db, { subject_type: "asset", subject_id: m.id, feature_key: r.feature_key, definition_version: "1", value_text: valued ? r.value_text : null,
    unit: PT_FEATURES[r.feature_key], status: r.status, window_start: r.observed_at, window_end: r.observed_at, sampling: {}, computed_at: r.computed_at,
    age_seconds: 0, missingness: valued ? [] : [{ source_id: SOURCE.source_id, status: r.status }], disagreement: null }, [o.observation_id]);
}
const classOf = Object.fromEntries(MEMBERS.map((m) => [m.id, m.cls]));
const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
for (const f of Object.values(FAMILY)) if (!EVAL[f]) EVAL[f] = () => { throw new Error(`evaluator for ${f} must not run`); };
const publish = (as_of) => runPublicationJob(db, { cohort_id: "reconstruction-synthetic", familyFor: (c) => FAMILY[c],
  subjects: MEMBERS.map((m) => ({ subject_type: "asset", subject_id: m.id })), as_of, published_at: as_of, evaluators: EVAL,
  contextFor: async (s) => ({ class: classOf[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } }) });

/** Both reconstruction paths for one item, with the digest each one saw. */
async function both(snapshot_id, id) {
  const viaDb = await reconstruct(db, snapshot_id, "asset", id, EVAL);
  const exp = JSON.parse(JSON.stringify(await evidenceExport(db, snapshot_id, "asset", id))); // only what leaves the database
  const viaExport = recomputeFromExport(exp, protocolTokenFeatureEvaluator);
  const dbDigest = viaDb.chain ? inputDigest(viaDb.chain.features) : null;
  const expDigest = exp.features.length ? inputDigest(exp.features) : null;
  return { viaDb, viaExport, exp, dbDigest, expDigest };
}
const outcome = (it) => (it.state === "rated" ? "rated" : `withheld:${it.reasons[0]}`);

// ── 1. one input, one digest, two reconstructions ──────────────────────────
const p1 = await publish(PUB);
check("first snapshot publishes", p1.state === "published", p1);
const s1 = await getSnapshot(db, p1.snapshot_id);
const item = (s, id) => s.items.find((i) => i.subject.id === id);
check("the reference input is rated", item(s1, "tok_ref").state === "rated", item(s1, "tok_ref"));
{
  const r = await both(p1.snapshot_id, "tok_ref");
  check("the digest is a sha256 hex string", /^[0-9a-f]{64}$/.test(DIGEST), DIGEST);
  check("the database lineage chain carries the same input digest as the synthetic input", r.dbDigest === DIGEST, { db: r.dbDigest, DIGEST });
  check("the export carries the same input digest as the synthetic input", r.expDigest === DIGEST, { exp: r.expDigest, DIGEST });
  check("every chained feature traces to the one synthetic source",
    r.viaDb.chain.features.every((f) => f.observations.length === 1 && f.observations[0].source_id === SOURCE.source_id), r.viaDb.chain.features[0]);
  check("reconstruction 1 (database lineage chain) equals the published item", r.viaDb.status === "ok" && r.viaDb.equal, r.viaDb);
  check("reconstruction 2 (export only, no database) equals the published item", r.viaExport.equal, r.viaExport);
  check("the two reconstructions agree with each other exactly", canonicalJson(r.viaDb.recomputed) === canonicalJson(r.viaExport.recomputed));
  const evId = (await db.prepare("SELECT evaluation_id FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_id = 'tok_ref'").bind(p1.snapshot_id).first()).evaluation_id;
  check("the lineage chain is reachable from the evaluation id alone", inputDigest((await lineageChain(db, evId)).features) === DIGEST);
  const t = JSON.parse(JSON.stringify(r.exp));
  t.features.find((f) => f.feature_key === "pt.treasury_own_share").value_text = "0.9";
  check("a changed input changes the digest and does not reproduce the published value", inputDigest(t.features) !== DIGEST && recomputeFromExport(t, protocolTokenFeatureEvaluator).equal === false);
  const dropped = JSON.parse(JSON.stringify(r.exp)); dropped.features = dropped.features.filter((f) => f.feature_key !== "pt.treasury_own_share");
  check("a dropped input changes the digest and does not reproduce the published value", inputDigest(dropped.features) !== DIGEST && recomputeFromExport(dropped, protocolTokenFeatureEvaluator).equal === false);
  const st = JSON.parse(JSON.stringify(r.exp)); st.features[0].status = "stale";
  check("a status-only change (same value) changes the digest", inputDigest(st.features) !== DIGEST);
  const ts = JSON.parse(JSON.stringify(r.exp)); ts.features[0].computed_at = plus(AT, -1);
  check("a collection-time-only change changes the digest", inputDigest(ts.features) !== DIGEST);
  check("the digest is independent of row order", inputDigest([...r.exp.features].reverse()) === DIGEST);
}

// ── 2. a required observation expired or unavailable → withheld, both paths ──
const cases = [
  ["tok_expired_treasury", "withheld:input_stale", "treasury:stale"],
  ["tok_recomputed_treasury", "withheld:input_stale", "treasury:stale"],
  ["tok_unavailable_treasury", "withheld:required_dimension_insufficient", "treasury:insufficient"],
];
for (const [id, want, dim] of cases) {
  const it = item(s1, id);
  check(`${id} is published as ${want}`, outcome(it) === want, it);
  check(`${id}: no overall value is published`, it.overall == null, it.overall);
  const r = await both(p1.snapshot_id, id);
  check(`${id}: the database reconstruction reproduces the unrated item (${it.state}, no overall)`, r.viaDb.equal && r.viaDb.recomputed.state === it.state && it.state !== "rated" && r.viaDb.recomputed.overall == null, r.viaDb);
  check(`${id}: the export reconstruction reproduces the unrated item and names ${dim}`, r.viaExport.equal && r.viaExport.missing_inputs.includes(dim), r.viaExport);
  check(`${id}: both paths hashed the same input, which differs from the reference`, r.dbDigest === r.expDigest && r.dbDigest !== DIGEST);
}
{
  const unav = await both(p1.snapshot_id, "tok_unavailable_treasury");
  check("an unavailable observation is carried in the export as unavailable, with no value",
    unav.exp.features.some((f) => f.feature_key === "pt.treasury_own_share" && f.status === "unavailable" && f.value_text == null));
  const absent = unav.exp.features.filter((f) => f.feature_key !== "pt.treasury_own_share");
  check("unavailable and absent inputs have different digests (unavailability is recorded, not erased)", inputDigest(absent) !== unav.expDigest);
}

{
  // S05-013: source time, ingestion time, evidence time and computation time stay distinguishable.
  const r = await both(p1.snapshot_id, "tok_recomputed_treasury");
  const f = r.viaDb.chain.features.find((x) => x.feature_key === "pt.treasury_own_share");
  const o = f.observations[0];
  check("the chain keeps observed, ingested, evidence-window and computed times apart",
    o.observed_at === plus(PUB, -(MAX_AGE + 1)) && o.ingested_at === plus(PUB, -MAX_AGE) && f.window.end === o.observed_at && f.computed_at === AT, { o, window: f.window, computed_at: f.computed_at });
  check("staleness is judged by evidence time, so a fresh recomputation of an old observation is still stale",
    item(s1, "tok_recomputed_treasury").dimensions.find((d) => d.key === "treasury").state === "stale");
  check("the export carries the evidence time beside the computation time", r.exp.features.every((x) => "window_end" in x && "computed_at" in x) &&
    r.exp.features.find((x) => x.feature_key === "pt.treasury_own_share").window_end !== AT);
}

// ── 3. the same input expires with time: rated → withheld, still reproducible ─
const late = plus(PUB, MAX_AGE + 1);
const p2 = await publish(late);
const s2 = await getSnapshot(db, p2.snapshot_id);
check(`${MAX_AGE + 1} days later, with no new collection, the reference input is withheld as input_stale`, outcome(item(s2, "tok_ref")) === "withheld:input_stale", item(s2, "tok_ref"));
{
  const r = await both(p2.snapshot_id, "tok_ref");
  check("the expired snapshot was computed from the same input digest", r.dbDigest === DIGEST && r.expDigest === DIGEST, { db: r.dbDigest, exp: r.expDigest });
  check("both reconstructions reproduce the expired (withheld) item", r.viaDb.equal && r.viaExport.equal, { db: r.viaDb.equal, exp: r.viaExport.equal });
  const r1 = await both(p1.snapshot_id, "tok_ref");
  check("the earlier snapshot still reconstructs as rated from that digest", r1.viaDb.equal && r1.viaDb.recomputed.state === "rated" && r1.dbDigest === DIGEST);
}
for (const id of MEMBERS.map((m) => m.id)) {
  const it = item(s2, id);
  check(`after expiry ${id} is not rated`, it.state !== "rated", it);
}

// ── 4. mixed class: draft-class members withheld before evaluation, both paths ─
for (const id of ["stb_ref", "nat_ref"]) {
  check(`${id} is withheld as class_model_not_ready`, outcome(item(s1, id)) === "withheld:class_model_not_ready", item(s1, id));
  const r = await both(p1.snapshot_id, id);
  check(`${id}: both paths agree it was withheld before evaluation, with no inputs`,
    r.viaDb.reason === "withheld_before_evaluation" && r.viaExport.reason === "withheld_before_evaluation" && r.exp.features.length === 0 && r.dbDigest === null);
}
check("exactly one outcome per member in each snapshot",
  [s1, s2].every((s) => s.items.length === MEMBERS.length && new Set(s.items.map((i) => i.subject.id)).size === MEMBERS.length));
check("no snapshot output reads as a forecast or guarantee", !/guarantee|forecast|will default|safe to hold/i.test(JSON.stringify([s1, s2])));

// ── 5. identifiers agree; fresh-process recompute; cutoff (S05-066, S05-062, S05-065) ──
{
  // S05-066: the item, its evaluation, the model version and the export name the same version and parameters.
  const row = await db.prepare("SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_id = 'tok_ref'").bind(p1.snapshot_id).first();
  const ev = await db.prepare("SELECT * FROM model_evaluations WHERE evaluation_id = ?").bind(row.evaluation_id).first();
  const mv = await db.prepare("SELECT * FROM model_versions WHERE version_id = ?").bind(row.version_id).first();
  const exp = JSON.parse(JSON.stringify(await evidenceExport(db, p1.snapshot_id, "asset", "tok_ref")));
  const published = item(s1, "tok_ref");
  const snap = await db.prepare("SELECT model_versions_json, as_of FROM risk_snapshots WHERE snapshot_id = ?").bind(p1.snapshot_id).first();
  const pinned = JSON.parse(snap.model_versions_json);
  const ids = { item_version: row.version_id, evaluation_version: ev.version_id, item_model: published.model_version, export_model: `${exp.model.family_id}@${exp.model.version}`,
    evaluation_params_hash: ev.params_hash, version_params_hash: paramsHash(JSON.parse(mv.params_json)), export_params_hash: paramsHash(exp.model.params) };
  check("S05-066: snapshot item, evaluation and model version carry one version id",
    ids.item_version === ids.evaluation_version && ids.item_version === mv.version_id && JSON.stringify(pinned).includes(mv.version_id), { ids, pinned });
  check("S05-066: the published model_version and the export name the same family@version", ids.item_model === ids.export_model, ids);
  check("S05-066: the evaluation's parameter hash equals the registered version's and the export's", ids.evaluation_params_hash === ids.version_params_hash && ids.export_params_hash === ids.version_params_hash, ids);
  check("S05-066: evaluation, item and snapshot share one as-of", ev.as_of === row.as_of && row.as_of === snap.as_of, { ev: ev.as_of, item: row.as_of, snap: snap.as_of });
  check("S05-066: the export's evidence set is the evaluation's lineage input (same digest)", inputDigest(exp.features) === inputDigest((await lineageChain(db, row.evaluation_id)).features) && inputDigest(exp.features) === DIGEST);

  // S05-062: a separate node process, given only the export file, reproduces the published item.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s05-062-"));
  const file = path.join(dir, "export.json");
  fs.writeFileSync(file, JSON.stringify(exp));
  const script = `import fs from "node:fs";
    const { recomputeFromExport, protocolTokenFeatureEvaluator, inputDigest } = await import(${JSON.stringify(path.join(root, "worker/lib/risk-cohort.js"))});
    const e = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const r = recomputeFromExport(e, protocolTokenFeatureEvaluator);
    process.stdout.write(JSON.stringify({ equal: r.equal, state: r.recomputed.state, overall: r.recomputed.overall, digest: inputDigest(e.features), pid: process.pid }));`;
  const run = (f) => spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script, f], { encoding: "utf8", env: { PATH: process.env.PATH } });
  const child = run(file);
  const out = child.status === 0 ? JSON.parse(child.stdout) : { error: child.stderr };
  check("S05-062: a fresh process with only the export file reproduces the published item and its input digest",
    out.equal === true && out.state === published.state && canonicalJson(out.overall) === canonicalJson(published.overall) && out.digest === DIGEST && out.pid !== process.pid, out);
  const t = JSON.parse(JSON.stringify(exp)); t.features.find((f) => f.feature_key === "pt.liq_ref_cost_bps").value_text = "900";
  fs.writeFileSync(file, JSON.stringify(t));
  const tampered = run(file);
  const tout = tampered.status === 0 ? JSON.parse(tampered.stdout) : { error: tampered.stderr };
  check("S05-062: the same fresh process does not reproduce it from a tampered export", tout.equal === false && tout.digest !== DIGEST, tout);
  fs.rmSync(dir, { recursive: true, force: true });

  // S05-065: an observation learned after the evaluation time (backfilled for an earlier window) is not read.
  const LEARNED = plus(PUB, 1);
  const o = await recordObservation(db, { subject_type: "asset", subject_id: "tok_ref", metric_key: "pt.liq_ref_cost_bps", unit: PT_FEATURES["pt.liq_ref_cost_bps"], ...SOURCE,
    value_text: "900", status: "observed", observed_at: AT, ingested_at: LEARNED });
  await recordFeature(db, { subject_type: "asset", subject_id: "tok_ref", feature_key: "pt.liq_ref_cost_bps", definition_version: "1", value_text: "900",
    unit: PT_FEATURES["pt.liq_ref_cost_bps"], status: "observed", window_start: AT, window_end: AT, sampling: {}, computed_at: LEARNED,
    age_seconds: 0, missingness: [], disagreement: null }, [o.observation_id]);
  const again = await runPublicationJob(db, { cohort_id: "reconstruction-synthetic", familyFor: (c) => FAMILY[c],
    subjects: MEMBERS.map((m) => ({ subject_type: "asset", subject_id: m.id })), as_of: PUB, published_at: plus(PUB, 2), evaluators: EVAL,
    contextFor: async (s) => ({ class: classOf[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } }) });
  check("S05-065: re-running the evaluation at the original cutoff, after a later-learned observation, yields the original snapshot id",
    again.state === "published" && again.snapshot_id === p1.snapshot_id && again.created === false, { again, first: p1.snapshot_id });
  const r = await both(p1.snapshot_id, "tok_ref");
  check("S05-065: the original item still reconstructs from the original digest", r.viaDb.equal && r.dbDigest === DIGEST && r.expDigest === DIGEST, { db: r.dbDigest });
  const after = await runPublicationJob(db, { cohort_id: "reconstruction-synthetic-later", familyFor: (c) => FAMILY[c],
    subjects: [{ subject_type: "asset", subject_id: "tok_ref" }], as_of: plus(PUB, 2), published_at: plus(PUB, 2), evaluators: EVAL,
    contextFor: async (s) => ({ class: classOf[s.subject_id], coverage: 1, sources: 3, history_days: 60, facts: { exclusion: "none" } }) });
  const ra = await both(after.snapshot_id, "tok_ref");
  check("S05-065: an evaluation after the observation was learned does read it (the cutoff, not the value, decides)", ra.dbDigest !== DIGEST && ra.viaDb.chain.features.some((f) => f.value_text === "900"), { digest: ra.dbDigest });
}

// ── 6. evidence-view fixtures for #222 (S05-069): one published, one withheld ──
// Regenerated here on every run and compared with the committed files, so the consumer's
// fixtures cannot drift from what the publisher emits. Refresh with UPDATE_FIXTURES=1.
{
  const dir = path.join(root, "test/fixtures/evidence-view");
  const pick = async (id) => {
    const it = await getItem(db, p1.snapshot_id, "asset", id);
    const exp = JSON.parse(JSON.stringify(await evidenceExport(db, p1.snapshot_id, "asset", id)));
    return { note: "Synthetic fixture for the #222 evidence view. Every value is invented; not a rating of any real asset.",
      status: it.status, item: it.item, export: exp, input_digest: exp.features.length ? inputDigest(exp.features) : null };
  };
  const want = { "published.json": await pick("tok_ref"), "withheld.json": await pick("tok_unavailable_treasury") };
  if (process.env.UPDATE_FIXTURES === "1") { fs.mkdirSync(dir, { recursive: true }); for (const [f, v] of Object.entries(want)) fs.writeFileSync(path.join(dir, f), JSON.stringify(v, null, 2) + "\n"); }
  for (const [f, v] of Object.entries(want)) {
    const p = path.join(dir, f);
    const have = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    check(`S05-069: test/fixtures/evidence-view/${f} equals what the publisher emits now`, have === JSON.stringify(v, null, 2) + "\n", have ? "differs: rerun with UPDATE_FIXTURES=1 and review the diff" : "missing");
  }
  const pub = want["published.json"], wh = want["withheld.json"];
  check("S05-069: the published fixture is rated with an overall value, dimensions, evidence links and an input digest",
    pub.status === "ok" && pub.item.state === "rated" && pub.item.overall != null && pub.item.dimensions.length === 5 && pub.item.evidence.length >= 1 && pub.input_digest === DIGEST, pub.item);
  check("S05-069: the withheld fixture has no overall value, names its reason and the unavailable input, and still links evidence",
    wh.status === "item_withheld" && wh.item.overall == null && wh.item.reasons[0] === "required_dimension_insufficient" && wh.item.evidence.length >= 1 &&
    wh.export.features.some((f) => f.feature_key === "pt.treasury_own_share" && f.status === "unavailable" && f.value_text == null), wh.item);
  check("S05-069: both fixtures carry class, model version and coverage for display", [pub, wh].every((x) => x.item.class_label === "protocol_token" && x.item.model_version && x.item.coverage));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
