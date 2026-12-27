/* Published risk snapshots and reconstruction (#179). Real migrations on the
 * node:sqlite D1 shim; synthetic 25-subject cohort. Standalone: `node test/snapshot.mjs`.
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { migrationsWithout } from "./lib/migrations-without.mjs";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, paramsHash, canonicalJson } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature, lineageChain, resolvedWeightsFor, recordEvaluation } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, publishCohort, currentSnapshot, getSnapshot, getItem, reconstruct, repointCurrent, verifySnapshot, evaluationStatus, evaluationCoverage, previousBand } from "../worker/lib/snapshot.js";
import { createOverride } from "../worker/lib/overrides.js";
import { REASON_CODES } from "../worker/lib/asset-bands.js";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { SNAPSHOT_EVALUATORS, evidenceExport, recomputeFromExport } from "../worker/lib/risk-cohort.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const EVAL = { "stablecoin-risk": evaluator };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();

const db = new D1(path.join(root, "migrations"));
await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
  params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

async function ingest(day, opts = {}, into = db) {
  const as_of = T(day, 12);
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i];
    const inp = inputsFor(i, { day, ...opts });
    for (const [src, val] of inp.price) {
      await recordObservation(into, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
        value_text: val, status: val == null ? "unavailable" : "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    }
    await recordObservation(into, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(into, { ...S, metric_key: metric }, as_of)).filter((o) => o.observed_at === T(day, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11) + "", required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(into, feature, input_observation_ids);
    }
  }
  return as_of;
}
const contextFor = async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 });
const job = (as_of, extra = {}) => runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
  subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });
const count = (t) => db.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
async function refusedCode(fn, code) { try { await fn(); return false; } catch (e) { return e.code === code; } }

check("no snapshot yet before the first run", (await currentSnapshot(db, COHORT, T(0))).status === "no_snapshot_yet");

// ── (a) clean run publishes ─────────────────────────────────────────────────
const asOf0 = await ingest(0);
const a = await job(asOf0);
check("(a) a clean run publishes", a.state === "published" && a.created, a);
const snapA = await getSnapshot(db, a.snapshot_id);
check("(a) 25 items, one per cohort subject", snapA.items.length === 25);
check("(a) coverage summary counts all 25 as rated", snapA.snapshot.coverage.rated === 25 && snapA.snapshot.coverage.subjects === 25, snapA.snapshot.coverage);
const hashA = db.db.prepare("SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?").get(a.snapshot_id).content_hash;
const itemsA = JSON.stringify(db.db.prepare("SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_id").all(a.snapshot_id));
check("(a) the pointer names it current", (await currentSnapshot(db, COHORT, T(0, 13))).snapshot.snapshot_id === a.snapshot_id);

// ── (f) rerun with the same inputs: one snapshot ────────────────────────────
const before = ["risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events", "model_evaluations", "dimension_values"].map(count);
const f = await job(asOf0);
const after = ["risk_snapshots", "risk_snapshot_items", "risk_snapshot_pointer_events", "model_evaluations", "dimension_values"].map(count);
check("(f) rerunning the job yields the same snapshot id and content hash", f.snapshot_id === a.snapshot_id && f.content_hash === hashA && f.created === false);
check("(f) rerunning adds no rows anywhere", JSON.stringify(before) === JSON.stringify(after), { before, after });

// ── (b) one source unavailable → that subject withheld, counts correct ─────
const asOf1 = await ingest(1, { unavailable: new Set([3]) });
const b = await job(asOf1);
const snapB = await getSnapshot(db, b.snapshot_id);
const it3 = snapB.items.find((x) => x.subject.id === SUBJECTS[3].subject_id);
check("(b) run with one source unavailable publishes", b.state === "published");
check("(b) that subject's overall rating is withheld with a reason", it3.overall === null && it3.reasons[0] === "required_dimension_insufficient", it3);
check("(b) its other assessed dimension is still shown", it3.state === "partially_assessed" && it3.dimensions.find((d) => d.key === "concentration").state === "assessed");
check("(b) counts: 24 rated, 1 partially assessed, reason tallied", snapB.snapshot.coverage.rated === 24 && snapB.snapshot.coverage.partially_assessed === 1 &&
  snapB.snapshot.coverage.reasons.required_dimension_insufficient === 1, snapB.snapshot.coverage);
check("(b) the new snapshot names its predecessor", snapB.snapshot.predecessor_id === a.snapshot_id);
{
  // Audit probe P1: re-running an older as-of used to move the pointer back to the old snapshot.
  const events = count("risk_snapshot_pointer_events");
  const again = await job(asOf0);
  check("re-running day 0 after day 1 returns the day-0 snapshot and leaves day 1 current (no pointer regression)",
    again.snapshot_id === a.snapshot_id && again.created === false && again.current === false &&
    (await currentSnapshot(db, COHORT, T(1, 13))).snapshot.snapshot_id === b.snapshot_id && count("risk_snapshot_pointer_events") === events);
}

// ── (c) validation failure leaves the previous snapshot current, with age ──
const items = snapB.items.slice(1).map((x) => ({ subject_type: x.subject.type, subject_id: x.subject.id, version_id: x.model_version,
  evaluation_id: null, decision: { state: x.state, reasons: x.reasons, overall: x.overall, dimensions: x.dimensions } }));
const c = await publishCohort(db, { cohort_id: COHORT, as_of: T(2, 12), published_at: T(2, 12), subjects: SUBJECTS, items });
check("(c) an incomplete cohort fails validation", c.state === "failed" && c.problems.some((p) => p.startsWith("subject_missing")) && c.problems.some((p) => p.startsWith("rating_without_evaluation")), c.problems?.slice(0, 3));
const cur = await currentSnapshot(db, COHORT, T(2, 13));
check("(c) the previous complete snapshot stays current, labelled aged, with its age", cur.snapshot.snapshot_id === b.snapshot_id && cur.status === "current_but_aged" && cur.age_seconds === 25 * 3600 && cur.last_failed_run, cur.status);
check("(c) the failed run is never readable as a snapshot", (await getSnapshot(db, c.snapshot_id)).status === "unknown_id");
let ptrRefused = false;
try { db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(COHORT, c.snapshot_id, T(2)); } catch (e) { ptrRefused = /only a (published|complete) snapshot/.test(e.message); }
check("(c) the schema refuses to point at a failed snapshot", ptrRefused);
check("(c) an aged-by-time snapshot is reported as such", (await currentSnapshot(db, "x", T(9))).status === "no_snapshot_yet" &&
  (await currentSnapshot(db, COHORT, T(9), 86400)).status === "current_but_aged");

// ── (d) correction publishes a revision; original still readable ───────────
// Restate subject 5's feed_b price for day 0 and recompute that feature (superseding the original).
{
  const S = SUBJECTS[5];
  await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: "feed_b", source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
    value_text: "0.9850", status: "observed", observed_at: T(0, 11), ingested_at: T(0, 12) }); // a later ingestion: the #197 contract refuses two values at one ingested_at
  const old = db.db.prepare("SELECT feature_id FROM features WHERE subject_id = ? AND feature_key = 'price_consensus' AND computed_at = ?").get(S.subject_id, T(0, 11));
  const obs = (await observationsAsOf(db, { ...S, metric_key: "price_usd" }, T(0, 12))).filter((o) => o.observed_at === T(0, 11));
  const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD",
    window_start: T(0, 11), window_end: T(0, 11), computed_at: T(0, 12), required_sources: ["feed_a", "feed_b"], min_sources: 2, tolerance: 0.01 }, obs);
  // Computed after the restatement was ingested: lineage refuses a feature that uses an input ingested after computed_at (#175).
  await recordFeature(db, { ...feature, supersedes_id: old.feature_id }, input_observation_ids);
}
const d = await job(asOf0, { revision_of: a.snapshot_id, revision_reason: "feed_b restated its 1 Dec price for stable-06",
  revision: { revision_kind: "source_restatement", actor_role: "data_steward" } });
check("(d) the correction publishes a new snapshot marked as a revision", d.state === "published" && d.snapshot_id !== a.snapshot_id, d);
const origNow = await getSnapshot(db, a.snapshot_id);
check("(d) the original is still readable with its values as published", JSON.stringify(origNow.items.map((x) => x.item_hash)) === JSON.stringify(snapA.items.map((x) => x.item_hash)));
check("(d) the original carries a superseded marker naming the revision", origNow.snapshot.superseded && origNow.snapshot.superseded_by[0] === d.snapshot_id);
const rev = await getSnapshot(db, d.snapshot_id);
const changed = rev.items.find((x) => x.subject.id === SUBJECTS[5].subject_id);
check("(d) the corrected subject differs in the revision", changed.state !== snapA.items.find((x) => x.subject.id === SUBJECTS[5].subject_id).state || JSON.stringify(changed.dimensions) !== JSON.stringify(snapA.items.find((x) => x.subject.id === SUBJECTS[5].subject_id).dimensions), changed);
check("(d) the revision states its reason and target", rev.snapshot.revision_of === a.snapshot_id && /restated/.test(rev.snapshot.revision_reason));
check("(d) a revision of a snapshot that is no longer current is readable but does not become current",
  d.current === false && (await currentSnapshot(db, COHORT, T(2, 13))).snapshot.snapshot_id === b.snapshot_id);

// ── (e) reconstruct every item ──────────────────────────────────────────────
for (const [label, snap] of [["A", a], ["B", b], ["revision", d]]) {
  const s = await getSnapshot(db, snap.snapshot_id);
  const bad = [], badHash = [];
  const content_hash = db.db.prepare("SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?").get(snap.snapshot_id).content_hash;
  for (const it of s.items) {
    const r = await reconstruct(db, snap.snapshot_id, it.subject.type, it.subject.id, EVAL);
    if (!r.equal) bad.push({ id: it.subject.id, r: { published: r.published, recomputed: r.recomputed, reason: r.reason } });
    if (!(r.item_hash === it.item_hash && r.content_hash === content_hash && r.integrity === "verified" && r.recomputed_item_hash === it.item_hash && r.hash_equal === true)) {
      badHash.push({ id: it.subject.id, item_hash: r.item_hash, published: it.item_hash, recomputed_item_hash: r.recomputed_item_hash, content_hash: r.content_hash });
    }
  }
  check(`(e) snapshot ${label}: reconstruction equals the published values for all ${s.items.length} items`, bad.length === 0, bad[0]);
  check(`(e) snapshot ${label}: reconstruct echoes item and content hash; the recomputed item hash equals item_hash for all ${s.items.length} items`, badHash.length === 0, badHash[0]);
}
{
  // A tampered input (the concentration feature read as 0.99) recomputes a different item, so its hash differs from the published one.
  const tamperedEval = { "stablecoin-risk": (p, fs) => evaluator(p, fs.map((f) => (f.feature_key === "top10_share" ? { ...f, value_text: "0.99" } : f))) };
  const rt = await reconstruct(db, a.snapshot_id, "asset", SUBJECTS[0].subject_id, tamperedEval);
  const pubHash = db.db.prepare("SELECT item_hash FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_id = ?").get(a.snapshot_id, SUBJECTS[0].subject_id).item_hash;
  check("(e) a tampered input gives equal false and hash_equal false, and still echoes the published item_hash",
    rt.status === "ok" && rt.equal === false && rt.hash_equal === false && rt.item_hash === pubHash && rt.recomputed_item_hash !== pubHash, { equal: rt.equal, hash_equal: rt.hash_equal });
  const ru = await reconstruct(db, a.snapshot_id, "asset", SUBJECTS[0].subject_id, {});
  check("(e) an unknown model family answers evaluator_unavailable, naming the family, never a thrown TypeError",
    ru.status === "evaluator_unavailable" && ru.family_id === "stablecoin-risk" && !("equal" in ru), ru);
  check("(e) the default evaluator registry is keyed by family id and holds functions only (protocol-token-risk today)",
    Object.isFrozen(SNAPSHOT_EVALUATORS) && typeof SNAPSHOT_EVALUATORS["protocol-token-risk"] === "function" && Object.values(SNAPSHOT_EVALUATORS).every((f) => typeof f === "function"));
}
const rc = await reconstruct(db, a.snapshot_id, "asset", SUBJECTS[0].subject_id, EVAL);
check("(e) reconstruction returns the observation → feature → evaluation chain",
  rc.chain.features.length === 2 && rc.chain.features.every((x) => x.observations.length >= 1) && rc.chain.version_id === v.version_id);
check("(e) reconstruction of a pre-correction item uses the features as they were",
  (await reconstruct(db, a.snapshot_id, "asset", SUBJECTS[5].subject_id, EVAL)).equal === true);

// ── schema-level guarantees ─────────────────────────────────────────────────
const allItems = db.db.prepare("SELECT * FROM risk_snapshot_items").all();
check("100% of published items have evidence links, model version and as-of",
  allItems.length > 0 && allItems.every((r) => JSON.parse(r.evidence_json).length >= 1 && r.version_id && r.as_of), allItems.length);
{
  // Evidence links come from the lineage chain: every evaluated item links each input observation (#179, #184).
  const evaluated = allItems.filter((r) => r.evaluation_id);
  const bad = evaluated.filter((r) => {
    const ev = JSON.parse(r.evidence_json);
    const obs = ev.filter((l) => l.rel === "observation");
    const chainIds = db.db.prepare("SELECT DISTINCT fi.observation_id FROM evaluation_inputs ei JOIN feature_inputs fi ON fi.feature_id = ei.feature_id WHERE ei.evaluation_id = ? ORDER BY 1")
      .all(r.evaluation_id).map((x) => x.observation_id);
    return JSON.stringify(obs.map((l) => l.observation_id).sort()) !== JSON.stringify(chainIds) ||
      !obs.every((l) => l.source_id && l.observed_at && l.ingested_at && (l.raw_ref ? "evidence_object" in l : l.raw_ref_pending === true));
  });
  check("every evaluated item links each of its lineage input observations, with source, times and a raw reference or raw_ref_pending",
    evaluated.length > 0 && bad.length === 0, bad[0] && JSON.parse(bad[0].evidence_json));
  const linksA = JSON.parse(db.db.prepare("SELECT evidence_json FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_id LIMIT 1").get(a.snapshot_id).evidence_json);
  check("…and keeps the reconstruct, evaluation and model links", ["reconstruct", "evaluation", "model"].every((rel) => linksA.some((l) => l.rel === rel)));
}
check("the first snapshot's content hash is unchanged after every later operation",
  db.db.prepare("SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?").get(a.snapshot_id).content_hash === hashA &&
  JSON.stringify(db.db.prepare("SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_id").all(a.snapshot_id)) === itemsA);
check("the content hash recomputes from the ordered item hashes",
  paramsHash(db.db.prepare("SELECT item_hash FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_type, subject_id").all(a.snapshot_id).map((r) => r.item_hash)) === hashA);
for (const sql of ["UPDATE risk_snapshots SET as_of = 'x'", "DELETE FROM risk_snapshots", "UPDATE risk_snapshot_items SET state = 'rated'", "DELETE FROM risk_snapshot_items", "DELETE FROM risk_snapshot_pointer_events"]) {
  let refused = false;
  try { db.db.exec(sql); } catch (e) { refused = /immutable|append-only/.test(e.message); }
  check(`refused: ${sql}`, refused);
}

// ── suspended gate → next publication has no overall ratings ───────────────
await recordGateEvent(db, "stablecoin", "suspended", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(3) });
const asOf3 = await ingest(3);
const s3 = await getSnapshot(db, (await job(asOf3)).snapshot_id);
check("after suspension, 100% of the cohort is withheld with class_model_not_ready",
  s3.items.every((x) => x.overall === null && x.reasons[0] === "class_model_not_ready"), s3.snapshot.coverage);
check("…and earlier snapshots are untouched", (await getSnapshot(db, a.snapshot_id)).items.length === 25 &&
  db.db.prepare("SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?").get(a.snapshot_id).content_hash === hashA);

// ── read handler (routed via the v1 dispatcher; called directly here) ──
const env = { HEALTH_DB: db };
// The fixture's sources, cleared: test/revoked-reads.mjs covers a source that is not.
const register = { register_version: "synthetic", sources: Object.fromEntries(["feed_a", "feed_b", "indexer_a"].map((s) => [s, { redistribution: "allowed", licence: "synthetic" }])) };
const get = (p) => handleSnapshots(new Request("https://defiscoring.com" + p), env, { evaluators: EVAL, register, now: () => T(3, 13) });
let r = await get(`/api/v1/snapshots/latest?cohort=${COHORT}`);
let body = await r.json();
check("handler: latest returns the current snapshot with a short cache", r.status === 200 && body.snapshot.snapshot_id && /max-age=60/.test(r.headers.get("cache-control")));
r = await get(`/api/v1/snapshots/${b.snapshot_id}`);
check("handler: a snapshot by id is cached briefly (markers can appear later), keyed by id", r.status === 200 && /max-age=300/.test(r.headers.get("cache-control")) && r.headers.get("etag") === `"${b.snapshot_id}"`);
r = await get(`/api/v1/snapshots/${a.snapshot_id}`);
body = await r.json();
check("handler: an older, revised snapshot returns its values plus a superseded marker, not cached immutable",
  body.snapshot.superseded === true && !/immutable/.test(r.headers.get("cache-control")));
check("handler: the superseded marker changes the ETag, so an unmarked copy is not revalidated (#754)", r.headers.get("etag") === `"${a.snapshot_id}.superseded"`, r.headers.get("etag"));
r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}`);
body = await r.json();
check("handler: an item carries snapshot id, as-of, published-at, model version and a stable URL",
  body.item.snapshot_id === b.snapshot_id && body.item.as_of && body.item.published_at && body.item.model_version && body.item.url.includes(b.snapshot_id));
r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[3].subject_id)}`);
check("handler: a partially assessed item reads ok with its reason", r.status === 200 && (await r.json()).item.reasons[0] === "required_dimension_insufficient");
r = await get(`/api/v1/snapshots/${s3.snapshot.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}`);
check("handler: a withheld item says so", (await r.json()).status === "item_withheld");
r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/asset%3Anope`);
check("handler: subject not in cohort → 404 subject_not_in_cohort", r.status === 404 && (await r.json()).status === "subject_not_in_cohort");
r = await get(`/api/v1/snapshots/${"0".repeat(64)}`);
check("handler: unknown id → 404 unknown_id", r.status === 404 && (await r.json()).status === "unknown_id");
r = await get(`/api/v1/snapshots/not-an-id`);
check("handler: malformed id → 400", r.status === 400);
r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}/reconstruct`);
body = await r.json();
check("handler: reconstruct returns equal:true and the chain", r.status === 200 && body.equal === true && body.chain.features.length === 2);
check("handler: a reconstruction is not cached as immutable: it repeats an item whose markers can change (#754)", r.headers.get("cache-control") === "public, max-age=300", r.headers.get("cache-control"));
check("handler: the reconstruct body carries item_hash, content_hash, recomputed_item_hash and hash_equal:true",
  /^[0-9a-f]{64}$/.test(body.item_hash) && /^[0-9a-f]{64}$/.test(body.content_hash) && body.recomputed_item_hash === body.item_hash && body.hash_equal === true && body.integrity === "verified", body);
{
  const p = `/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}/reconstruct`;
  const viaDefault = await handleSnapshots(new Request("https://defiscoring.com" + p), env, { now: () => T(3, 13) });
  const vb = await viaDefault.json();
  check("handler: with the default registry (no stablecoin evaluator), reconstruct answers 503 evaluator_unavailable, no-store",
    viaDefault.status === 503 && vb.status === "evaluator_unavailable" && vb.family_id === "stablecoin-risk" && vb.snapshot_id === b.snapshot_id && viaDefault.headers.get("cache-control") === "no-store", { status: viaDefault.status, vb });
  const viaEmpty = await handleSnapshots(new Request("https://defiscoring.com" + p), env, { evaluators: {}, now: () => T(3, 13) });
  check("handler: an empty registry also answers 503, not an uncaught 500", viaEmpty.status === 503);
  check("handler: a path it does not own is null (dispatcher-ready), a snapshot path is never null",
    (await handleSnapshots(new Request("https://defiscoring.com/api/v1/rankings/fungible"), env, {})) === null &&
    (await handleSnapshots(new Request("https://defiscoring.com/api/v1/snapshotsx"), env, {})) === null && (await get(`/api/v1/snapshots/not-an-id`)) !== null);
  const anon = await handleSnapshots(new Request("https://defiscoring.com" + p, { headers: {} }), { HEALTH_DB: db }, { evaluators: EVAL, now: () => T(3, 13) });
  check("handler: signed-out read (no cookie, no key) succeeds and sets no cookie", anon.status === 200 && !anon.headers.get("set-cookie"));
}
// No response carrying an overall rating lacks snapshot id and as-of.
const responses = [];
for (const p of [`/api/v1/snapshots/latest?cohort=${COHORT}`, `/api/v1/snapshots/${b.snapshot_id}`, `/api/v1/snapshots/${a.snapshot_id}`]) responses.push(await (await get(p)).json());
// Items and their reconstructions, rated and withheld, from the current and the revised snapshot.
for (const [snap, i] of [[a, 0], [b, 0], [b, 3], [d, 5]]) for (const tail of ["", "/reconstruct"]) {
  responses.push(await (await get(`/api/v1/snapshots/${snap.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[i].subject_id)}${tail}`)).json());
}
check("a reconstruction names the as-of of the item it rebuilds, beside the snapshot id", responses.slice(3).every((x) => (x.as_of ?? x.item?.as_of) && (x.snapshot_id ?? x.item?.snapshot_id)), responses.slice(3).map((x) => [x.as_of, x.snapshot_id]));
// Every other public GET route, for a rated asset. A route added later is walked without a change here.
const gets = V1_ROUTES.filter((r) => r.method === "GET"), walked = [];
for (const { path: p } of gets) {
  const u = p.startsWith("/api/v1/snapshots/") ? p.replace("{id}", b.snapshot_id).replace("{subject_type}", "asset").replace("{subject_id}", encodeURIComponent(SUBJECTS[0].subject_id))
    : p.replace("{id}", encodeURIComponent(SUBJECTS[0].subject_id)).replace("{cohort}", COHORT);
  let body = null;
  try { body = await (await handleV1(new Request("https://defiscoring.com" + u), { HEALTH_DB: db, DB: db }, { now: () => Date.parse(T(3, 13)) })).json(); } catch { /* a route that cannot answer serves no rating */ }
  if (body) { walked.push(p); responses.push(body); }
}
const orphan = [];
let ratings = 0;
const walk = (n, ctx) => {
  if (Array.isArray(n)) return n.forEach((x) => walk(x, ctx));
  if (!n || typeof n !== "object") return;
  const here = { snapshot_id: n.snapshot_id || ctx.snapshot_id, as_of: n.as_of || ctx.as_of };
  if (n.rating && n.rating.value != null) { ratings++; if (!here.snapshot_id || !(n.rating.as_of || here.as_of)) orphan.push(n.rating); }
  if (n.overall) ratings++;
  if (n.overall && (!here.snapshot_id || !here.as_of)) orphan.push(n);
  for (const v of Object.values(n)) walk(v, here);
};
responses.forEach((x) => walk(x, {}));
check(`no response returns a rating without snapshot id and as-of (${gets.length} public GET routes, ${ratings} ratings seen)`, orphan.length === 0 && ratings > 75 &&
  walked.some((p) => /evidence/.test(p)), { orphan: orphan[0], ratings, walked, not: gets.map((g) => g.path).filter((p) => !walked.includes(p)) });

// ── payload tags (read time, outside the hashed item) ───────────────────────
{
  r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}`);
  body = await r.json();
  check("tags: an item's subject carries subject_type and subject_id beside type and id",
    body.item.subject.type === "asset" && body.item.subject.id === SUBJECTS[0].subject_id && body.item.subject.subject_type === "asset" && body.item.subject.subject_id === SUBJECTS[0].subject_id);
  check("tags: overall and every dimension carry quantity risk_severity",
    body.item.overall.quantity === "risk_severity" && body.item.dimensions.length > 0 && body.item.dimensions.every((x) => x.quantity === "risk_severity"));
  const lib = await getItem(db, b.snapshot_id, "asset", SUBJECTS[0].subject_id);
  check("tags: the stored item and its hash are unchanged (the tags are not in item_json)",
    !db.db.prepare("SELECT item_json FROM risk_snapshot_items WHERE snapshot_id = ?").all(b.snapshot_id).some((x) => x.item_json.includes('"quantity":"risk_severity"') || x.item_json.includes('"subject_id"')) &&
    (await verifySnapshot(db, b.snapshot_id)).ok && lib.item.overall.quantity === undefined);
  r = await get(`/api/v1/snapshots/${b.snapshot_id}`);
  body = await r.json();
  check("tags: a snapshot read tags every item", body.items.every((x) => x.subject.subject_id === x.subject.id && x.dimensions.every((d) => d.quantity === "risk_severity")));
  r = await get(`/api/v1/snapshots/${b.snapshot_id}/items/asset/${encodeURIComponent(SUBJECTS[0].subject_id)}/reconstruct`);
  body = await r.json();
  check("tags: the reconstruct body tags its subject, published and recomputed values, and still compares equal",
    body.equal === true && body.subject.subject_id === SUBJECTS[0].subject_id && body.published.overall.quantity === "risk_severity" &&
    body.recomputed.dimensions.every((x) => x.quantity === "risk_severity"));
}

// ── #178 abstention contract version on new items; stored items unchanged ──
{
  const ABS = await import("../worker/lib/asset-bands.js");
  const rowsA = db.db.prepare("SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_type, subject_id").all(a.snapshot_id);
  check("#178: a newly built item records the abstention contract version it was decided under",
    rowsA.length === 25 && rowsA.every((x) => JSON.parse(x.item_json).abstention_contract === ABS.ABSTENTION_CONTRACT_VERSION));
  // A snapshot stored before the key existed: same items without it, hashes as publishCohort computed them then.
  const legacyId = "e".repeat(64);
  const legacy = rowsA.map((x) => {
    const item = JSON.parse(x.item_json); delete item.abstention_contract;
    return { ...x, snapshot_id: legacyId, item_json: JSON.stringify(item),
      item_hash: paramsHash({ s: `${x.subject_type}|${x.subject_id}`, version_id: x.version_id, evaluation_id: x.evaluation_id, item }) };
  });
  const snapRow = db.db.prepare("SELECT * FROM risk_snapshots WHERE snapshot_id = ?").get(a.snapshot_id);
  db.db.prepare(`INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, predecessor_id, revision_of, revision_reason, coverage_json, failure_json)
    VALUES (?,?,?,?, 'published', ?,?, NULL, NULL, NULL, ?, NULL)`).run(legacyId, "legacy-abstention-cohort", snapRow.as_of, snapRow.published_at, snapRow.model_versions_json,
    paramsHash(legacy.map((x) => x.item_hash)), snapRow.coverage_json);
  for (const x of legacy) db.db.prepare(`INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(x.snapshot_id, x.subject_type, x.subject_id, x.evaluation_id, x.version_id, x.as_of, x.state, x.item_json, x.evidence_json, x.item_hash);
  const rec = await reconstruct(db, legacyId, "asset", SUBJECTS[0].subject_id, EVAL);
  check("#178: an item stored without abstention_contract still verifies and reconstructs equal, its stored bytes untouched",
    (await verifySnapshot(db, legacyId)).ok && (await getSnapshot(db, legacyId)).status === "ok" && rec.equal === true &&
    db.db.prepare("SELECT item_json FROM risk_snapshot_items WHERE snapshot_id = ?").all(legacyId).every((x) => !x.item_json.includes("abstention_contract")), rec);
}

// ── reconstruct of an item withheld before evaluation is re-derived, not assumed ──
{
  const W = "synthetic-withheld-1";
  await registerFamily(db, { family_id: "nft-risk", quantity: "risk_severity", description: "synthetic, never activated", outside_gate: 0 }, T(0));
  await registerVersion(db, { family_id: "nft-risk", version: "0.1.0", class_label: "nft", subject_types: ["asset"], params: PARAMS, author_role: "risk_research" }, T(0));
  const one = [SUBJECTS[0]];
  const w = await runPublicationJob(db, { cohort_id: W, family_id: "nft-risk", class_label: "nft", subjects: one, as_of: asOf3, published_at: asOf3,
    evaluators: { "nft-risk": evaluator }, contextFor: async () => ({ class: "nft", coverage: 1, sources: 2, history_days: 60 }) });
  const rw = await reconstruct(db, w.snapshot_id, "asset", SUBJECTS[0].subject_id, EVAL);
  check("withheld before evaluation: reconstruct re-derives the reason from the registry as of the as-of, and only then says equal",
    rw.equal === true && rw.basis === "registry_as_of" && rw.rederived.reason === "class_model_not_ready" && rw.rederived.active_version_id === null && rw.chain === null, rw);
  check("withheld before evaluation: the item rebuilt from the re-derived withholding hashes to the published item_hash",
    rw.hash_equal === true && rw.recomputed_item_hash === rw.item_hash && /^[0-9a-f]{64}$/.test(rw.content_hash), rw);
}

// ── explicit repoint (rollback) and compare-and-swap ───────────────────────
{
  const cur0 = (await currentSnapshot(db, COHORT, T(3, 13))).snapshot.snapshot_id;
  check("repoint: refused without a reason or an actor role", await refusedCode(() => repointCurrent(db, COHORT, b.snapshot_id, { actor_role: "model_owner", at: T(3, 14) }), "reason_required") &&
    await refusedCode(() => repointCurrent(db, COHORT, b.snapshot_id, { reason: "x", at: T(3, 14) }), "actor_role_required"));
  check("repoint: refused for a failed run, an unknown id, another cohort's snapshot and the current one",
    await refusedCode(() => repointCurrent(db, COHORT, c.snapshot_id, { reason: "x", actor_role: "model_owner", at: T(3, 14) }), "snapshot_not_published") &&
    await refusedCode(() => repointCurrent(db, COHORT, "9".repeat(64), { reason: "x", actor_role: "model_owner", at: T(3, 14) }), "unknown_snapshot") &&
    await refusedCode(() => repointCurrent(db, "synthetic-withheld-1", b.snapshot_id, { reason: "x", actor_role: "model_owner", at: T(3, 14) }), "snapshot_of_other_cohort") &&
    await refusedCode(() => repointCurrent(db, COHORT, cur0, { reason: "x", actor_role: "model_owner", at: T(3, 14) }), "already_current"));
  const events = count("risk_snapshot_pointer_events");
  const raced = await refusedCode(() => repointCurrent(db, COHORT, b.snapshot_id, { reason: "rollback", actor_role: "model_owner", at: T(3, 14),
    commit: async (stmts) => { db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(COHORT, a.snapshot_id, T(3, 14)); return db.batch(stmts); } }), "pointer_moved_concurrently");
  check("repoint: a pointer moved by someone else between read and write is refused (compare-and-swap), nothing written",
    raced && count("risk_snapshot_pointer_events") === events + 1 && (await currentSnapshot(db, COHORT, T(3, 14))).snapshot.snapshot_id === a.snapshot_id);
  const rec = await repointCurrent(db, COHORT, b.snapshot_id, { reason: "rollback of a bad publication (synthetic)", actor_role: "model_owner", at: T(3, 15) });
  check("repoint: with a reason and a role it moves the pointer back and returns the transition record",
    rec.kind === "repoint" && rec.from_snapshot_id === a.snapshot_id && rec.to_snapshot_id === b.snapshot_id && rec.reason && rec.actor_role === "model_owner" &&
    (await currentSnapshot(db, COHORT, T(3, 16))).snapshot.snapshot_id === b.snapshot_id);
  const row = db.db.prepare("SELECT kind, reason, actor_role FROM risk_snapshot_pointer_events ORDER BY event_id DESC LIMIT 1").get();
  check("repoint: the pointer row itself records the kind, the reason and the role (0047)",
    row.kind === "repoint" && row.reason === rec.reason && row.actor_role === "model_owner", row);
  const again = await job(asOf3);
  check("repoint sticks: re-running the newer job afterwards does not undo the rollback", again.created === false && (await currentSnapshot(db, COHORT, T(3, 16))).snapshot.snapshot_id === b.snapshot_id);
}

// ── publication compare-and-swap: a concurrent pointer move rolls the whole batch back ──
{
  const C2 = "synthetic-cas";
  const rowsOf = (sid) => db.db.prepare("SELECT subject_type, subject_id, version_id, evaluation_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?").all(sid)
    .map((x) => { const it = JSON.parse(x.item_json); return { subject_type: x.subject_type, subject_id: x.subject_id, version_id: x.version_id, evaluation_id: x.evaluation_id,
      decision: { state: it.state, reasons: it.reasons, overall: it.overall, dimensions: it.dimensions, label: it.label }, decision_inputs: it.decision_inputs }; });
  const x0 = await publishCohort(db, { cohort_id: C2, as_of: asOf0, published_at: T(4), subjects: SUBJECTS, items: rowsOf(a.snapshot_id) });
  const x1 = await publishCohort(db, { cohort_id: C2, as_of: asOf1, published_at: T(4, 1), subjects: SUBJECTS, items: rowsOf(b.snapshot_id) });
  await repointCurrent(db, C2, x0.snapshot_id, { reason: "set up the race", actor_role: "model_owner", at: T(4, 2) });
  const snaps = count("risk_snapshots"), items = count("risk_snapshot_items");
  const racing = { prepare: (q) => db.prepare(q), batch: async (stmts) => {
    db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(C2, x1.snapshot_id, T(4, 3));
    return db.batch(stmts);
  } };
  const lost = await refusedCode(() => publishCohort(racing, { cohort_id: C2, as_of: asOf3, published_at: T(4, 3), subjects: SUBJECTS, items: rowsOf(s3.snapshot.snapshot_id) }), "pointer_moved_concurrently");
  check("publish: a concurrent pointer move between read and batch refuses the publication; snapshot, items and pointer roll back together",
    lost && count("risk_snapshots") === snaps && count("risk_snapshot_items") === items && (await currentSnapshot(db, C2, T(4, 4))).snapshot.snapshot_id === x1.snapshot_id);
  check("publish: the snapshot names the pointer it swapped from as predecessor", x1.current === true && (await getSnapshot(db, x1.snapshot_id)).snapshot.predecessor_id === x0.snapshot_id);
}

// ── integrity on read: rows added behind the library are detected (audit probes P2, P3) ──
{
  const C2 = "synthetic-cas";
  const x1 = (await currentSnapshot(db, C2, T(5))).snapshot.snapshot_id;
  const sample = db.db.prepare("SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? LIMIT 1").get(x1);
  // 0047 refuses both probes. The readers must still catch such rows (a database
  // where 0047 is not applied yet, or rows from before it), so its guards are dropped here.
  db.db.exec("DROP TRIGGER risk_snapshot_items_closed; DROP TRIGGER risk_snapshot_pointer_complete;");
  db.db.prepare("INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(x1, "asset", "asset:synthetic/intruder", sample.evaluation_id, sample.version_id, sample.as_of, sample.state, sample.item_json, sample.evidence_json, sample.item_hash);
  check("P2 without 0047: the 0021 schema accepts an item appended to a published snapshot", count("risk_snapshot_items") > 0 &&
    db.db.prepare("SELECT COUNT(*) n FROM risk_snapshot_items WHERE snapshot_id = ?").get(x1).n === 26);
  const gs = await getSnapshot(db, x1);
  check("P2: getSnapshot answers integrity_error with the count and content-hash problems and serves no item",
    gs.status === "integrity_error" && !gs.items && gs.problems.includes("item_count:26!=25") && gs.problems.includes("content_hash"), gs);
  check("P2: getItem and reconstruct of an untouched subject also answer integrity_error",
    (await getItem(db, x1, "asset", SUBJECTS[0].subject_id)).status === "integrity_error" && (await reconstruct(db, x1, "asset", SUBJECTS[0].subject_id, EVAL)).status === "integrity_error");
  check("P2: the current pointer to it reads integrity_error, and it cannot be repointed to",
    (await currentSnapshot(db, C2, T(5))).status === "integrity_error" &&
    await refusedCode(() => repointCurrent(db, C2, x1, { reason: "x", actor_role: "model_owner", at: T(5) }), "integrity_error"));
  const hr = await get(`/api/v1/snapshots/${x1}`);
  const hl = await get(`/api/v1/snapshots/latest?cohort=${C2}`);
  check("P2: the handler answers 500 integrity_error, no-store, for the snapshot and for latest",
    hr.status === 500 && hr.headers.get("cache-control") === "no-store" && (await hr.json()).status === "integrity_error" && hl.status === 500);
  // P3: a published snapshot with one of 25 items, made current by raw SQL.
  const pid = "7".repeat(64);
  db.db.prepare("INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, predecessor_id, revision_of, revision_reason, coverage_json, failure_json) VALUES (?,?,?,?, 'published', '[]', ?, NULL, NULL, NULL, ?, NULL)")
    .run(pid, "synthetic-partial", T(6), T(6), sample.item_hash, JSON.stringify({ subjects: 25 }));
  db.db.prepare("INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(pid, sample.subject_type, sample.subject_id, sample.evaluation_id, sample.version_id, T(6), sample.state, sample.item_json, sample.evidence_json, sample.item_hash);
  db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run("synthetic-partial", pid, T(6));
  check("P3 without 0047: a 1-of-25 snapshot made current by raw SQL is never served: latest and by-id read integrity_error",
    (await currentSnapshot(db, "synthetic-partial", T(6))).status === "integrity_error" && (await getSnapshot(db, pid)).status === "integrity_error");
}

// ── hardening (migration 0047) ────────────────
{
  const h = new D1(path.join(root, "migrations"));
  await registerFamily(h, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const hv = await registerVersion(h, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
  const mk = (sid, n, cohort = "hc") => {
    h.db.prepare("INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, coverage_json) VALUES (?,?,?,?, 'published', '[]', ?, ?)")
      .run(sid, cohort, T(0), T(0), "0".repeat(64), JSON.stringify({ subjects: n }));
  };
  const item = (sid, i) => h.db.prepare("INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash) VALUES (?,?,?,NULL,?,?, 'withheld', '{}', '[{\"rel\":\"model\"}]', ?)")
    .run(sid, "asset", `s${i}`, hv.version_id, T(0), String(i).repeat(64).slice(0, 64));
  const raises = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
  mk("a".repeat(64), 2);
  item("a".repeat(64), 1); item("a".repeat(64), 2);
  check("hardening (a): a 3rd item into a complete 2-subject snapshot is refused", raises(() => item("a".repeat(64), 3), /snapshot is complete/));
  mk("b".repeat(64), 2);
  item("b".repeat(64), 1);
  check("hardening (b): a 1-of-2 snapshot cannot become current", raises(() => h.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run("hc", "b".repeat(64), T(0)), /only a complete snapshot/));
  h.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run("hc", "a".repeat(64), T(0));
  check("hardening (b): a complete snapshot becomes current", h.db.prepare("SELECT snapshot_id FROM risk_snapshot_pointer_events WHERE cohort_id = 'hc'").get().snapshot_id === "a".repeat(64));
  check("hardening (a): once current, no item can be added even below the count", (() => { mk("c".repeat(64), 3, "hc3"); item("c".repeat(64), 1); item("c".repeat(64), 2); item("c".repeat(64), 3);
    h.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run("hc3", "c".repeat(64), T(0)); return raises(() => item("c".repeat(64), 4), /snapshot is complete/); })());
  check("hardening (c): a repoint row needs a reason and an actor role",
    raises(() => h.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at, kind) VALUES (?,?,?, 'repoint')").run("hc", "a".repeat(64), T(1)), /needs a reason/) &&
    h.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at, kind, reason, actor_role) VALUES (?,?,?, 'repoint', 'rollback', 'model_owner')").run("hc", "a".repeat(64), T(1)).changes === 1);
  // Without 0047 the library still repoints; the reason is then only in the returned record.
  {
    const o = new D1(migrationsWithout(root, "0047_risk_snapshot_integrity.sql"));
    const names = (await o.prepare("SELECT name FROM pragma_table_info('risk_snapshot_pointer_events')").all()).results.map((r) => r.name);
    await registerFamily(o, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
    const ov = await registerVersion(o, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
    for (const a2 of ARTIFACTS) await recordArtifact(o, ov.version_id, a2, GATE_ARTIFACTS[a2], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
    for (const st of ["shadow", "canary", "active"]) await transition(o, ov.version_id, st, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(o) });
    await recordGateEvent(o, "stablecoin", "passed", { version_id: ov.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
    const ojob = (as_of) => runPublicationJob(o, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor });
    const q0 = await ojob(T(0, 12)); await ojob(T(1, 12));
    const r = await repointCurrent(o, COHORT, q0.snapshot_id, { reason: "rollback (synthetic)", actor_role: "model_owner", at: T(1, 13) });
    check("before 0047 is applied, publishing and repointing still work", !names.includes("kind") && r.reason === "rollback (synthetic)" &&
      (await currentSnapshot(o, COHORT, T(1, 14))).snapshot.snapshot_id === q0.snapshot_id);
  }
  // The library publishes, re-runs and repoints unchanged on the hardened schema.
  for (const a2 of ARTIFACTS) await recordArtifact(h, hv.version_id, a2, GATE_ARTIFACTS[a2], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  for (const st of ["shadow", "canary", "active"]) await transition(h, hv.version_id, st, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(h) });
  await recordGateEvent(h, "stablecoin", "passed", { version_id: hv.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  const hjob = (as_of) => runPublicationJob(h, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor });
  const p0 = await hjob(T(0, 12)), p1 = await hjob(T(1, 12)), p0b = await hjob(T(0, 12));
  await repointCurrent(h, COHORT, p0.snapshot_id, { reason: "rollback (synthetic)", actor_role: "model_owner", at: T(1, 13) });
  check("hardening: the library publishes, re-runs and repoints unchanged on the hardened schema (25-subject cohort, no features → withheld)",
    p0.state === "published" && p1.state === "published" && p0b.created === false && (await currentSnapshot(h, COHORT, T(1, 14))).snapshot.snapshot_id === p0.snapshot_id &&
    (await getSnapshot(h, p1.snapshot_id)).items.length === 25);
}

// ── #186 wiring: the publication job matches the version's stored exclusions artifact ──
{
  const EXCL = { items: [{ id: "routed_elsewhere", description: "Wrapped or bridged representations (synthetic).", reason_code: "subject_model_mismatch",
    match: { field: "form", in: ["wrapped", "bridged"] } }] };
  // A fresh as-of: an evaluation id is per subject, version and as-of, so the excluded evaluations must not reuse day 0's.
  const asOfX = await ingest(9);
  const base = await job(asOfX, { cohort_id: "exclusion-baseline", subjects: SUBJECTS.slice(3) });
  await recordArtifact(db, v.version_id, "exclusions", EXCL, { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0, 1) });
  const factsFor = (sid) => sid === SUBJECTS[0].subject_id ? { form: "wrapped" } : sid === SUBJECTS[1].subject_id ? {} : { form: "native" };
  const ctxX = async (s) => ({ ...(await contextFor(s)), facts: factsFor(s.subject_id), ...(s.subject_id === SUBJECTS[2].subject_id ? { excluded_by: "caller_named" } : {}) });
  const x = await job(asOfX, { cohort_id: "exclusion-wiring", contextFor: ctxX });
  const rows = Object.fromEntries(db.db.prepare("SELECT subject_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?").all(x.snapshot_id).map((r) => [r.subject_id, JSON.parse(r.item_json)]));
  const it = (i) => rows[SUBJECTS[i].subject_id];
  check("#186 wiring: a subject whose facts match the stored exclusion is withheld with the item's reason code and excluded_by, showing no dimension",
    x.state === "published" && it(0).state === "withheld" && it(0).reasons[0] === "subject_model_mismatch" && it(0).dimensions.length === 0 &&
    it(0).decision_inputs.subject.excluded_by === "routed_elsewhere" && it(0).decision_inputs.subject.exclusion_reason === "subject_model_mismatch", it(0));
  check("#186 wiring: a missing fact fails closed (excluded), never rated", it(1).state === "withheld" && it(1).decision_inputs.subject.excluded_by === "routed_elsewhere", it(1).reasons);
  check("#186 wiring: an exclusion named by the caller's context takes precedence and adds no exclusion_reason",
    it(2).decision_inputs.subject.excluded_by === "caller_named" && !("exclusion_reason" in it(2).decision_inputs.subject) && it(2).reasons[0] === "subject_excluded");
  const unmatched = SUBJECTS.slice(3).map((S) => rows[S.subject_id]);
  const baseline = Object.fromEntries(db.db.prepare("SELECT subject_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?").all(base.snapshot_id).map((r) => [r.subject_id, r.item_json]));
  check("#186 wiring: unmatched subjects are not excluded and their items are byte-identical to a run without the exclusion (no exclusion_reason key)",
    base.state === "published" && unmatched.every((u) => u.decision_inputs.subject.excluded_by === null && !("exclusion_reason" in u.decision_inputs.subject)) &&
    SUBJECTS.slice(3).every((S) => JSON.stringify(JSON.parse(baseline[S.subject_id])) === JSON.stringify(rows[S.subject_id])));
  const rx = await reconstruct(db, x.snapshot_id, "asset", SUBJECTS[0].subject_id, EVAL);
  check("#186 wiring: the excluded item reconstructs equal from its stored decision inputs", rx.equal === true, rx);
}

// ── #175: one value followed from its observations to the published item ───
{
  // Two sources disagree beyond tolerance (resolved by the higher-rank rule), a third is
  // unavailable, the window has a sampling gap, and the feature is an hour old at computation.
  const S = { subject_type: "asset", subject_id: "asset:synthetic/lineage-e2e" };
  const AT = T(4, 12), OBS = T(4, 10), COMP = T(4, 11);
  for (const [src, val] of [["feed_a", "1.0001"], ["feed_b", "1.0050"], ["feed_c", null]]) {
    await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
      value_text: val, status: val == null ? "unavailable" : "observed", observed_at: OBS, ingested_at: OBS });
  }
  await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
    value_text: "0.30", status: "observed", observed_at: OBS, ingested_at: OBS });
  const sampling = { interval_seconds: 3600, expected: 4, present: 3, gaps: [{ start: T(4, 8), end: T(4, 9) }] };
  const priceObs = await observationsAsOf(db, { ...S, metric_key: "price_usd" }, AT);
  const built = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: T(4, 7), window_end: OBS, computed_at: COMP,
    required_sources: ["feed_a", "feed_b", "feed_c"], min_sources: 2, tolerance: 0.001, on_disagreement: "flag_and_use_higher_rank", sampling }, priceObs);
  await recordFeature(db, built.feature, built.input_observation_ids);
  const shareObs = await observationsAsOf(db, { ...S, metric_key: "top10_share" }, AT);
  const share = buildCrossSourceFeature({ ...S, feature_key: "top10_share", definition_version: "1", unit: "ratio", window_start: OBS, window_end: OBS, computed_at: COMP,
    required_sources: ["indexer_a"], min_sources: 1, tolerance: 0.01 }, shareObs);
  await recordFeature(db, share.feature, share.input_observation_ids);
  const pub = await runPublicationJob(db, { cohort_id: "lineage-e2e", family_id: "stablecoin-risk", class_label: "stablecoin", subjects: [S], as_of: AT, published_at: AT,
    evaluators: EVAL, contextFor: async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 }) });
  const rc = await reconstruct(db, pub.snapshot_id, S.subject_type, S.subject_id, EVAL);
  const f = rc.chain?.features.find((x) => x.feature_key === "price_consensus");
  const row = db.db.prepare("SELECT evidence_json, item_json, version_id FROM risk_snapshot_items WHERE snapshot_id = ?").get(pub.snapshot_id);
  const links = JSON.parse(row.evidence_json).filter((l) => l.rel === "observation");
  const ids = priceObs.map((o) => o.observation_id).sort();
  check("#175 source: the feature's three observations name feed_a, feed_b and feed_c with source class and ingestion time, and the item's evidence links name the same observations",
    pub.state === "published" && f && JSON.stringify(f.observations.map((o) => o.source_id).sort()) === '["feed_a","feed_b","feed_c"]' &&
    f.observations.every((o) => o.source_class === "market_feed" && o.ingested_at === OBS) &&
    JSON.stringify(links.filter((l) => l.feature_key === "price_consensus").map((l) => l.observation_id).sort()) === JSON.stringify(ids) &&
    JSON.stringify(f.observations.map((o) => o.observation_id).sort()) === JSON.stringify(ids), { f: f?.observations, links });
  check("#175 age: age_seconds is 3600 (newest valued input at 10:00, computed at 11:00)", f?.age_seconds === 3600, f?.age_seconds);
  check("#175 window: start and end are the inputs' and the sampling gap is recorded",
    f?.window.start === T(4, 7) && f?.window.end === OBS && canonicalJson(f?.window.sampling) === canonicalJson(sampling), f?.window);
  check("#175 disagreement: the spread and the higher-rank rule are recorded, and the value is feed_a's exact input string",
    f?.disagreement?.rule === "flag_and_use_higher_rank" && f.disagreement.resolution === "resolved" && f.disagreement.spread > 0.001 && f.value_text === "1.0001" &&
    f.disagreement.values.map((v) => v.source_id).join() === "feed_a,feed_b", f?.disagreement);
  check("#175 missingness: the unavailable source is named, and the feature is partial, not observed",
    JSON.stringify(f?.missingness) === '[{"source_id":"feed_c","status":"unavailable"}]' && f.status === "partial", f?.missingness);
  check("#175 weights: the evaluation's resolved weights equal the registered version's",
    JSON.stringify(rc.chain.resolved_weights) === JSON.stringify(resolvedWeightsFor(PARAMS)), rc.chain?.resolved_weights);
  check("#175 the peg dimension's top features name price_consensus",
    rc.chain.dimensions.find((x) => x.dimension_key === "peg")?.top_features.join() === "price_consensus", rc.chain?.dimensions);
  check("#175 the item reconstructs equal and hash-equal from this lineage", rc.equal === true && rc.hash_equal === true, { equal: rc.equal, hash_equal: rc.hash_equal });
  // An evaluation recorded but never published (what a shadow run leaves) is refused to the published-only reader.
  const shadow = await recordEvaluation(db, { ...S, version_id: row.version_id, params_hash: paramsHash(PARAMS), as_of: T(4, 13), status: "complete", abstention_reason: null,
    resolved_weights: resolvedWeightsFor(PARAMS), evaluated_at: T(4, 13), confidence_level: null, coverage: { value: 1, sources: 2 },
    feature_ids: rc.chain.features.map((x) => x.feature_id),
    dimensions: rc.chain.dimensions.map((x) => ({ key: x.dimension_key, state: x.state, severity: x.severity, direction: x.direction, horizon: x.horizon, top_features: x.top_features })),
    overall: null }).catch((e) => ({ error: e.code || e.message }));
  let refusal = null;
  if (shadow?.evaluation_id) { try { await lineageChain(db, shadow.evaluation_id, { published_only: true }); } catch (e) { refusal = e.code; } }
  check("#175 an evaluation in no published snapshot (a shadow run) is refused to the published-only reader (evaluation_not_published)", refusal === "evaluation_not_published", { shadow, refusal });
}

// ── methodology separates request-time and snapshot publication ────────────
const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
check("methodology.md describes request-time (wallet) and snapshot (asset) publication separately",
  /computed at request time/i.test(meth) && /published snapshot/i.test(meth) && /revision/i.test(meth));

// ── (k) contradicting evidence withholds; a rating names its inputs (#184, #179) ─
{
  const { recordEvidenceItem, reviewEvidenceItem, contradictionsAsOf } = await import("../worker/lib/evidence.js");
  const { ratingOf } = await import("../worker/lib/ratings-in-force.js");
  // Its own database: the shared one has a suspended gate and other exclusions by now.
  const db = new D1(path.join(root, "migrations"));
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
    params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
  await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
  const put = (day) => ingest(day, {}, db);
  const job = (as_of, extra = {}) => runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
    subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });
  let n = 0;
  const contradict = async (subject, { dimension = "peg", material = true, at }) => {
    const h = (0xa0 + n++).toString(16).repeat(32);
    db.db.prepare(`INSERT INTO evidence_objects (ref, key, cls, size, request_identity, evidence_type, source_id, licence_class, observed_at, ingested_at)
      VALUES (?, ?, 'evidence', 10, NULL, 'issuer_disclosure', 'synthetic_source', 'synthetic', ?, ?)`).run(`sha256:${h}`, `evidence/sha256/${h.slice(0, 2)}/${h}`, at, at);
    return (await recordEvidenceItem(db, { ...subject, dimension, evidence_type: "issuer_disclosure", document_kind: "incident_report", source_id: "synthetic_source", stance: "contradicts", material,
      published_at: "2026-11-30", retrieved_at: "2026-11-30", content_hash: h, storage_ref: `sha256:${h}`, reviewer_role: "evidence_reviewer", summary: "Synthetic contradiction." }, { at })).item_id;
  };
  const say = (item_id, decision, reviewer_role, at) => reviewEvidenceItem(db, { item_id, decision, reviewer_role, reason: "synthetic review", at });
  const publicOf = async (r, s) => (await getItem(db, r.snapshot_id, "asset", s.subject_id)).item;
  const [hit, minor, later, other] = SUBJECTS;
  const day = await put(40);
  const clean = await job(day, { cohort_id: "contradiction-before" });
  check("(k) setup: all four are rated", (await Promise.all([hit, minor, later, other].map((s) => publicOf(clean, s)))).every((i) => i.state === "rated" && !("counterevidence" in i)));

  const id = await contradict(hit, { at: T(41, 1) }), small = await contradict(minor, { material: false, at: T(41, 1) }), late = await contradict(later, { at: T(41, 1) });
  for (const x of [id, small]) await say(x, "accepted", "model_reviewer", T(41, 2));
  await say(late, "accepted", "model_reviewer", T(41, 13));
  check("(k) a submitted item, or one accepted after the as-of, is not counted at that as-of", (await contradictionsAsOf(db, later, T(41, 12))).length === 0 && (await contradictionsAsOf(db, later, T(41, 13))).length === 1);

  const as1 = await put(41), r1 = await job(as1, { cohort_id: "contradiction" });
  const h1 = await publicOf(r1, hit);
  check("(k) an accepted, unresolved, material contradiction of a required dimension withholds the rating and names the item",
    h1.state === "partially_assessed" && h1.overall === null && h1.reasons.join() === "sources_in_conflict" && h1.dimensions.find((d) => d.key === "peg").state === "conflicting" &&
    h1.dimensions.find((d) => d.key === "peg").severity === null && JSON.stringify(h1.counterevidence) === JSON.stringify([{ dimension: "peg", item_ids: [id], reason_code: "sources_in_conflict" }]), h1);
  check("(k) one that is not material, not accepted by then, or about another asset withholds nothing",
    (await Promise.all([minor, later, other].map((s) => publicOf(r1, s)))).every((i) => i.state === "rated" && !("counterevidence" in i)));
  const rc = await reconstruct(db, r1.snapshot_id, "asset", hit.subject_id, EVAL);
  check("(k) the withheld item reconstructs, by value and by hash", rc.equal === true && rc.hash_equal === true, rc);
  const ex = await evidenceExport(db, r1.snapshot_id, "asset", hit.subject_id);
  check("(k) and recomputes from the reviewer export alone", recomputeFromExport(ex, evaluator).equal === true && recomputeFromExport({ ...ex, counterevidence: undefined }, evaluator).equal === false);
  check("(k) the stored evaluation keeps what the model gave, so a re-run is the same snapshot", (await job(as1, { cohort_id: "contradiction" })).created === false &&
    JSON.parse(db.db.prepare("SELECT e.output_json j FROM model_evaluations e JOIN risk_snapshot_items i ON i.evaluation_id = e.evaluation_id WHERE i.snapshot_id = ? AND i.subject_id = ?").get(r1.snapshot_id, hit.subject_id).j).status === "complete");

  await say(id, "resolved", "model_reviewer", T(42, 1));
  const r2 = await job(await put(42), { cohort_id: "contradiction" });
  check("(k) one role's resolution is not enough", (await publicOf(r2, hit)).state === "partially_assessed");
  await say(id, "resolved", "second_reviewer", T(43, 1));
  const r3 = await job(await put(43), { cohort_id: "contradiction" });
  check("(k) resolved by two roles, the asset is rated again", (await publicOf(r3, hit)).state === "rated" && (await publicOf(r3, later)).state === "partially_assessed");

  check("(k) evidence and reviews with no readable time are refused when they are stored",
    await refusedCode(() => contradict(minor, { at: "soon" }), "evidence_time_unreadable") && await refusedCode(() => say(small, "accepted", "model_reviewer", undefined), "evidence_time_unreadable"));
  db.db.prepare("INSERT INTO evidence_item_reviews (item_id, decision, reviewer_role, reason, at) VALUES (?, 'accepted', 'model_reviewer', 'synthetic review', 'soon')").run(small);
  check("(k) one that is stored anyway stops the publication instead of being left out", await refusedCode(() => job(T(43, 14), { cohort_id: "unreadable", subjects: [minor] }), "evidence_time_unreadable"));

  const p4 = { cohort_id: "contradiction", subjects: [other] };
  check("(k) a publication dated before its as-of, or with an unreadable as-of, is refused",
    await refusedCode(() => job(T(43, 12), { ...p4, published_at: T(43, 11) }), "published_before_as_of") && await refusedCode(() => job(T(43, 12), { ...p4, published_at: "soon" }), "published_before_as_of") &&
    await refusedCode(() => job("zzz", p4), "as_of_invalid"));
  const ghost = { subject_type: "asset", subject_id: "asset:synthetic/no-inputs" };
  const made = () => [{ key: "peg", state: "assessed", severity: 5, as_of: T(43, 11) }, { key: "concentration", state: "assessed", severity: 5, as_of: T(43, 11) }];
  const g = await job(T(43, 12), { cohort_id: "no-inputs", subjects: [ghost], evaluators: { "stablecoin-risk": made } });
  check("(k) a rating whose evaluation names no stored input fails the run", g.state === "failed" && g.problems.join() === `rating_without_inputs:asset|${ghost.subject_id}`, g);
  const row = await publicOf(r3, other);
  check("(k) a list row says that an override applies, and nothing when none does", ratingOf({ ...row, overrides: [{ override_id: "ovr_x" }] }).overridden === true && !("overridden" in ratingOf(row)));
}

// ── #175/#176/#178 integrity: missingness, evaluation status, tampered parameters ──
{
  const asOf = await ingest(20);
  const record = { factors: { peg: "present", concentration: "present", reserves: "missing", redemption: "licence_missing" }, counted_sources: ["feed_a", "feed_b"] };
  const ctxRec = async () => ({ class: "stablecoin", coverage: 0.5, sources: 2, history_days: 60, coverage_record: record });
  const r = await runPublicationJob(db, { cohort_id: "integrity-cohort", family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS, as_of: asOf, published_at: asOf, evaluators: EVAL, contextFor: ctxRec });
  const evs = db.db.prepare("SELECT status, abstention_reason, coverage_json FROM model_evaluations WHERE as_of = ?").all(asOf);
  const cov = JSON.parse(evs[0].coverage_json);
  check("#175: evaluation coverage keeps the observed / required / missing factor lists from the coverage record", evs.length === SUBJECTS.length &&
    JSON.stringify(cov.required) === JSON.stringify(["concentration", "peg", "redemption", "reserves"]) && JSON.stringify(cov.observed) === JSON.stringify(["concentration", "peg"]) &&
    JSON.stringify(cov.missing) === JSON.stringify([{ factor: "redemption", state: "licence_missing" }, { factor: "reserves", state: "missing" }]) && cov.value === 0.5 && cov.sources === 2, cov);
  check("#178: no evaluation stores a code outside the abstention contract", evs.every((e) => e.abstention_reason == null || REASON_CODES.includes(e.abstention_reason)), [...new Set(evs.map((e) => e.abstention_reason))]);
  check("#178: pending_review completes the evaluation (a publication hold, not an abstention code); rated completes; withheld abstains",
    evaluationStatus({ state: "pending_review", reasons: [] }) === "complete" && evaluationStatus({ state: "rated", reasons: [] }) === "complete" &&
    evaluationStatus({ state: "withheld", reasons: ["input_stale"] }) === "abstained" && evaluationStatus({ state: "partially_assessed", reasons: ["input_stale"] }) === "abstained");
  check("…a job with no coverage record keeps the two-field coverage (no invented lists)", JSON.stringify(evaluationCoverage({ coverage: 1, sources: 2 })) === JSON.stringify({ value: 1, sources: 2 }));
  check("a clean run returns no integrity alerts", !("integrity_alerts" in r), r.integrity_alerts);

  // #176: a parameter document edited after registration is refused (withheld) and alerted, never evaluated.
  db.db.exec("DROP TRIGGER IF EXISTS model_versions_params_immutable");
  db.db.prepare("UPDATE model_versions SET params_json = ? WHERE version_id = ?").run(JSON.stringify({ ...PARAMS, hysteresis: 9 }), v.version_id);
  const before = count("model_evaluations");
  const t = await runPublicationJob(db, { cohort_id: "integrity-cohort-2", family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS, as_of: asOf, published_at: asOf, evaluators: EVAL, contextFor });
  check("#176: a tampered parameter document → every item withheld, one integrity alert per subject naming the version", Array.isArray(t.integrity_alerts) &&
    t.integrity_alerts.length === SUBJECTS.length && t.integrity_alerts.every((a) => a.kind === "parameter_hash_mismatch" && a.version_id === v.version_id && a.withheld_as === "class_model_not_ready"), t.integrity_alerts?.slice(0, 2));
  const tsnap = await getSnapshot(db, t.snapshot_id);
  check("…no item is rated and no evaluation was recorded under the tampered parameters", count("model_evaluations") === before &&
    (tsnap?.items || []).length === SUBJECTS.length && tsnap.items.every((i) => i.state === "withheld"), { evals: count("model_evaluations") - before, states: (tsnap?.items || []).map((i) => i.state).slice(0, 3) });
}

// ── #250/#178: hysteresis in the publication path ───────────────────────────
// Severity alternates one point either side of the High floor (60). The model test family proves
// the rule on a toy model; this proves the job hands decide() the previously published band.
{
  const H = 5, X = [{ subject_type: "asset", subject_id: "asset:synthetic/edge-01" }], EDGE = "synthetic-edge";
  async function world(h) {
    const w = new D1(path.join(root, "migrations"));
    await registerFamily(w, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
    const mv = await registerVersion(w, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
      params: { ...PARAMS, hysteresis: h }, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
    for (const a of ARTIFACTS) await recordArtifact(w, mv.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
    for (const st of ["shadow", "canary", "active"]) await transition(w, mv.version_id, st, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(w) });
    await recordGateEvent(w, "stablecoin", "passed", { version_id: mv.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
    return w;
  }
  async function publish(w, day, share, extra = {}) {
    const at = T(day, 11), S = X[0];
    for (const [src, val] of [["feed_a", "1.0000"], ["feed_b", "1.0000"]]) await recordObservation(w, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed",
      evidence: syntheticEvidence("market_feed"), value_text: val, status: "observed", observed_at: at, ingested_at: at });
    await recordObservation(w, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      value_text: share, status: share == null ? "unavailable" : "observed", observed_at: at, ingested_at: at });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(w, { ...S, metric_key: metric }, T(day, 12))).filter((o) => o.observed_at === at);
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: at, window_end: at, computed_at: at, required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(w, feature, input_observation_ids);
    }
    return republish(w, day, extra);
  }
  async function republish(w, day, extra = {}) {
    const p = await runPublicationJob(w, { cohort_id: EDGE, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: X, as_of: T(day, 12), published_at: T(day, 12), evaluators: EVAL, contextFor, ...extra });
    const inputs = JSON.parse(w.db.prepare("SELECT item_json FROM risk_snapshot_items WHERE snapshot_id = ?").get(p.snapshot_id).item_json).decision_inputs;
    return { p, inputs, item: (await getSnapshot(w, p.snapshot_id)).items[0] };
  }
  const run = async (w, shares) => { const out = []; for (let d = 0; d < shares.length; d++) out.push(await publish(w, d, shares[d])); return out; };
  const bands = (r) => r.map((x) => x.item.overall?.band ?? x.item.state);

  const w = await world(H);
  // high, held at 59 and at the last held point (55), released at 54, held in elevated up to 64, back to high at 65.
  const r = await run(w, ["0.61", "0.59", "0.61", "0.55", "0.54", "0.60", "0.64", "0.65"]);
  check("#250 publication: a value moving inside the hysteresis width keeps its published band; one point past the width moves it, both ways",
    JSON.stringify(bands(r)) === JSON.stringify(["high", "high", "high", "high", "elevated", "elevated", "elevated", "high"]), bands(r));
  check("…the severity is published as computed, never adjusted to the band", JSON.stringify(r.map((x) => x.item.overall.severity)) === JSON.stringify([61, 59, 61, 55, 54, 60, 64, 65]));
  check("…the item records the band it was held against, and the first item records none", !("prev_band" in r[0].inputs) && r[1].inputs.prev_band === "high" &&
    r[5].inputs.prev_band === "elevated", r.map((x) => x.inputs.prev_band));
  check("…a reader of the item sees the same previous band, and no key when none applied", r[1].item.previous_band === "high" && !("previous_band" in r[0].item) &&
    (await getItem(w, r[1].p.snapshot_id, "asset", X[0].subject_id)).item.previous_band === "high");
  check("…a held band carries no change attribution", r[1].item.attribution == null && r[4].item.attribution?.kind === "input_change", r.map((x) => x.item.attribution?.kind));
  const recon = [], exported = [];
  for (const x of r) {
    recon.push(await reconstruct(w, x.p.snapshot_id, "asset", X[0].subject_id, EVAL));
    exported.push(recomputeFromExport(await evidenceExport(w, x.p.snapshot_id, "asset", X[0].subject_id), evaluator));
  }
  check("…every item reconstructs with an equal value and hash, from the store and from the export alone", recon.every((x) => x.equal && x.hash_equal) && exported.every((x) => x.equal), recon.map((x) => [x.equal, x.hash_equal]));
  const evalBand = JSON.parse(w.db.prepare("SELECT output_json FROM model_evaluations WHERE as_of = ?").get(T(1, 12)).output_json).overall;
  check("…the stored evaluation keeps the band the table gives (59 is Elevated)", evalBand.band === "elevated" && evalBand.severity === 59, evalBand);
  const again = await republish(w, 1);
  check("…re-running an earlier day after later ones returns the same snapshot", again.p.snapshot_id === r[1].p.snapshot_id && again.p.created === false, again.p);

  // A revised day 0 changes the band day 1 was held against. Re-running day 1 must not collide with its stored evaluation.
  {
    const S = X[0], at = T(0, 11);
    const old = w.db.prepare("SELECT feature_id FROM features WHERE feature_key = 'top10_share' AND computed_at = ?").get(at);
    await recordObservation(w, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"), value_text: "0.41", status: "observed", observed_at: at, ingested_at: T(0, 12) });
    const obs = (await observationsAsOf(w, { ...S, metric_key: "top10_share" }, T(0, 12))).filter((o) => o.observed_at === at);
    const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "top10_share", definition_version: "1", unit: "ratio", window_start: at, window_end: at, computed_at: T(0, 12), required_sources: ["indexer_a"], min_sources: 1, tolerance: 0.01 }, obs);
    await recordFeature(w, { ...feature, supersedes_id: old.feature_id }, input_observation_ids);
    const rev0 = await republish(w, 0, { revision_of: r[0].p.snapshot_id, revision_reason: "indexer_a restated the day-0 share",
      revision: { revision_kind: "source_restatement", actor_role: "data_steward" } });
    const rev1 = await republish(w, 1, { revision_of: r[1].p.snapshot_id, revision_reason: "day 0 was revised",
      revision: { revision_kind: "data_correction", actor_role: "data_steward" } });
    check("…after day 0 is revised to Elevated, a revised day 1 is held against the revision; the original day 1 still reads High",
      rev0.item.overall.band === "elevated" && rev1.p.state === "published" && rev1.item.overall.band === "elevated" && rev1.inputs.prev_band === "elevated" &&
      (await getSnapshot(w, r[1].p.snapshot_id)).items[0].overall.band === "high", [rev0.item.overall, rev1.item.overall]);
  }

  // #525: a reviewer's floor of 80 on a day when the band would otherwise be held at High.
  {
    const c = await world(H), ref = "sha256:" + "a1".repeat(32);
    await c.prepare("INSERT INTO evidence_objects (ref, key, cls, size, state, evidence_type, ingested_at) VALUES (?,?,?,?,?,?,?)").bind(ref, "evidence/" + ref, "evidence", 10, "stored", "chain_state", T(0)).run();
    const first = await publish(c, 0, "0.61");
    const { override_id } = await createOverride(c, { ...X[0], kind: "cap_dimension", dimension_key: "concentration", min_severity: 80, reason_code: "material_incident", reason_text: "Synthetic incident.",
      evidence_refs: [ref], actor_role: "risk_reviewer", approval_ref: "apr_test_1", starts_at: T(1), expires_at: T(3), review_by: T(2), condition_code: "confirmed_exploit", condition_evidence_type: "chain_state",
      condition_evidence_ref: ref }, { max_seconds: 30 * 86400, at: T(1) });
    const capped = await publish(c, 1, "0.61"), after = await publish(c, 3, "0.61");
    check("#525 publication: a floor of 80 is published as Severe although the previous band is High and the width is 5",
      first.item.overall.band === "high" && capped.item.overall.band === "severe" && capped.item.overall.severity === 80 && capped.inputs.prev_band === "high" && capped.inputs.override_floor === 80 &&
      capped.item.overrides[0].override_id === override_id, capped.item.overall);
    check("…the floor is stored only while the cap is in force", !("override_floor" in first.inputs) && !("override_floor" in after.inputs) && after.item.overrides.length === 0);
    const back = await reconstruct(c, capped.p.snapshot_id, "asset", X[0].subject_id, EVAL), exp = await evidenceExport(c, capped.p.snapshot_id, "asset", X[0].subject_id);
    check("…the item reconstructs from the store and from the export alone", back.equal && back.hash_equal && recomputeFromExport(exp, evaluator).equal, [back.equal, back.hash_equal]);
    const { override_floor, ...older } = exp.decision_inputs;
    const asBefore = recomputeFromExport({ ...exp, decision_inputs: older }, evaluator);
    check("…inputs stored before the floor existed keep their arithmetic (80, held at High)", override_floor === 80 && asBefore.recomputed.overall.severity === 80 && asBefore.recomputed.overall.band === "high", asBefore.recomputed.overall);
  }

  const gap = await run(await world(H), ["0.61", null, "0.59"]);
  check("#250 publication: after a withheld day the band is not carried over", gap[1].item.state !== "rated" && gap[2].item.overall.band === "elevated" && !("prev_band" in gap[2].inputs), bands(gap));
  const zero = await run(await world(0), ["0.61", "0.59", "0.61"]);
  check("#250 publication: with hysteresis 0 the band follows the table and the stored inputs gain no key", JSON.stringify(bands(zero)) === JSON.stringify(["high", "elevated", "high"]) &&
    zero.every((x) => !("prev_band" in x.inputs)), bands(zero));
  const item = { version_id: "v1", item: { state: "rated", overall: { band: "high" } } };
  check("#250: another version's band is never held (a rollback or promotion starts from its own table)", previousBand(item, "v2", { hysteresis: 5 }) === null && previousBand(item, "v1", { hysteresis: 5 }) === "high");
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
