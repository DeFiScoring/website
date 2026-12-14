/* Published risk snapshots and reconstruction (#179). Real migrations on the
 * node:sqlite D1 shim; synthetic 25-subject cohort. Standalone: `node test/snapshot.mjs`.
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, paramsHash } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, publishCohort, currentSnapshot, getSnapshot, getItem, reconstruct } from "../worker/lib/snapshot.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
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

async function ingest(day, opts = {}) {
  const as_of = T(day, 12);
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i];
    const inp = inputsFor(i, { day, ...opts });
    for (const [src, val] of inp.price) {
      await recordObservation(db, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
        value_text: val, status: val == null ? "unavailable" : "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    }
    await recordObservation(db, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(db, { ...S, metric_key: metric }, as_of)).filter((o) => o.observed_at === T(day, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11) + "", required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(db, feature, input_observation_ids);
    }
  }
  return as_of;
}
const contextFor = async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 });
const job = (as_of, extra = {}) => runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
  subjects: SUBJECTS, as_of, published_at: as_of, evaluators: EVAL, contextFor, ...extra });
const count = (t) => db.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;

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

// ── (c) validation failure leaves the previous snapshot current, with age ──
const items = snapB.items.slice(1).map((x) => ({ subject_type: x.subject.type, subject_id: x.subject.id, version_id: x.model_version,
  evaluation_id: null, decision: { state: x.state, reasons: x.reasons, overall: x.overall, dimensions: x.dimensions } }));
const c = await publishCohort(db, { cohort_id: COHORT, as_of: T(2, 12), published_at: T(2, 12), subjects: SUBJECTS, items });
check("(c) an incomplete cohort fails validation", c.state === "failed" && c.problems.some((p) => p.startsWith("subject_missing")) && c.problems.some((p) => p.startsWith("rating_without_evaluation")), c.problems?.slice(0, 3));
const cur = await currentSnapshot(db, COHORT, T(2, 13));
check("(c) the previous complete snapshot stays current, labelled aged, with its age", cur.snapshot.snapshot_id === b.snapshot_id && cur.status === "current_but_aged" && cur.age_seconds === 25 * 3600 && cur.last_failed_run, cur.status);
check("(c) the failed run is never readable as a snapshot", (await getSnapshot(db, c.snapshot_id)).status === "unknown_id");
let ptrRefused = false;
try { db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?,?,?)").run(COHORT, c.snapshot_id, T(2)); } catch (e) { ptrRefused = /only a published snapshot/.test(e.message); }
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
const d = await job(asOf0, { revision_of: a.snapshot_id, revision_reason: "feed_b restated its 1 Dec price for stable-06" });
check("(d) the correction publishes a new snapshot marked as a revision", d.state === "published" && d.snapshot_id !== a.snapshot_id, d);
const origNow = await getSnapshot(db, a.snapshot_id);
check("(d) the original is still readable with its values as published", JSON.stringify(origNow.items.map((x) => x.item_hash)) === JSON.stringify(snapA.items.map((x) => x.item_hash)));
check("(d) the original carries a superseded marker naming the revision", origNow.snapshot.superseded && origNow.snapshot.superseded_by[0] === d.snapshot_id);
const rev = await getSnapshot(db, d.snapshot_id);
const changed = rev.items.find((x) => x.subject.id === SUBJECTS[5].subject_id);
check("(d) the corrected subject differs in the revision", changed.state !== snapA.items.find((x) => x.subject.id === SUBJECTS[5].subject_id).state || JSON.stringify(changed.dimensions) !== JSON.stringify(snapA.items.find((x) => x.subject.id === SUBJECTS[5].subject_id).dimensions), changed);
check("(d) the revision states its reason and target", rev.snapshot.revision_of === a.snapshot_id && /restated/.test(rev.snapshot.revision_reason));

// ── (e) reconstruct every item ──────────────────────────────────────────────
for (const [label, snap] of [["A", a], ["B", b], ["revision", d]]) {
  const s = await getSnapshot(db, snap.snapshot_id);
  const bad = [];
  for (const it of s.items) {
    const r = await reconstruct(db, snap.snapshot_id, it.subject.type, it.subject.id, EVAL);
    if (!r.equal) bad.push({ id: it.subject.id, r: { published: r.published, recomputed: r.recomputed, reason: r.reason } });
  }
  check(`(e) snapshot ${label}: reconstruction equals the published values for all ${s.items.length} items`, bad.length === 0, bad[0]);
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

// ── read handler (not routed yet) ───────────────────────────────────────────
const env = { DB: db };
const get = (p) => handleSnapshots(new Request("https://defiscoring.com" + p), env, { evaluators: EVAL, now: () => T(3, 13) });
let r = await get(`/api/v1/snapshots/latest?cohort=${COHORT}`);
let body = await r.json();
check("handler: latest returns the current snapshot with a short cache", r.status === 200 && body.snapshot.snapshot_id && /max-age=60/.test(r.headers.get("cache-control")));
r = await get(`/api/v1/snapshots/${b.snapshot_id}`);
check("handler: a snapshot by id is cached briefly (markers can appear later), keyed by id", r.status === 200 && /max-age=300/.test(r.headers.get("cache-control")) && r.headers.get("etag") === `"${b.snapshot_id}"`);
r = await get(`/api/v1/snapshots/${a.snapshot_id}`);
body = await r.json();
check("handler: an older, revised snapshot returns its values plus a superseded marker, not cached immutable",
  body.snapshot.superseded === true && !/immutable/.test(r.headers.get("cache-control")));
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
// No response carrying an overall rating lacks snapshot id and as-of.
const responses = [];
for (const p of [`/api/v1/snapshots/latest?cohort=${COHORT}`, `/api/v1/snapshots/${b.snapshot_id}`, `/api/v1/snapshots/${a.snapshot_id}`]) responses.push(await (await get(p)).json());
const orphan = [];
const walk = (n, ctx) => {
  if (Array.isArray(n)) return n.forEach((x) => walk(x, ctx));
  if (!n || typeof n !== "object") return;
  const here = { snapshot_id: n.snapshot_id || ctx.snapshot_id, as_of: n.as_of || ctx.as_of };
  if (n.overall && (!here.snapshot_id || !here.as_of)) orphan.push(n);
  for (const v of Object.values(n)) walk(v, here);
};
responses.forEach((x) => walk(x, {}));
check("no response returns a rating without snapshot id and as-of", orphan.length === 0, orphan[0]);

// ── methodology separates request-time and snapshot publication ────────────
const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
check("methodology.md describes request-time (wallet) and snapshot (asset) publication separately",
  /computed at request time/i.test(meth) && /published snapshot/i.test(meth) && /revision/i.test(meth));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
