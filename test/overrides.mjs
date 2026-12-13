/* Risk overrides (#184, overrides slice). Real migrations on the node:sqlite
 * D1 shim; the synthetic 25-subject cohort from #179.
 * Standalone: `node test/overrides.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { createOverride, revokeOverride, overrideProblems, listOverrides, overrideHistory, activeOverrides, applyOverrides, OVERRIDE_KINDS } from "../worker/lib/overrides.js";
import { COHORT, SUBJECTS, PARAMS, evaluator, inputsFor, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const EVAL = { "stablecoin-risk": evaluator };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const DAY = 86400;
const MAX = 30 * DAY; // fixture bound; the governance maximum is set under #117
const db = new D1(path.join(root, "migrations"));

await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
  params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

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
const publish = async (day) => getSnapshot(db, (await runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
  subjects: SUBJECTS, as_of: await ingest(day), published_at: T(day, 12), evaluators: EVAL, contextFor })).snapshot_id);
const item = (snap, i) => snap.items.find((x) => x.subject.id === SUBJECTS[i].subject_id);

const base = (over = {}) => ({ ...SUBJECTS[2], kind: "withhold", reason_code: "material_incident", reason_text: "Issuer paused redemptions (synthetic).",
  evidence_refs: ["evidence:synthetic/incident-001"], actor_role: "risk_reviewer", approval_ref: "review-log#synthetic-1",
  starts_at: T(0), expires_at: T(1, 18), review_by: T(1), ...over });
const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

// ── storage rules ──────────────────────────────────────────────────────────
check("an override without an expiry is rejected", overrideProblems(base({ expires_at: undefined }), { max_seconds: MAX }).includes("expiry_required") &&
  (await err(() => createOverride(db, base({ expires_at: undefined }), { max_seconds: MAX, at: T(0) })))?.code === "override_invalid");
check("an override without evidence or reason is rejected", (() => {
  const p = overrideProblems(base({ evidence_refs: [], reason_text: " " }), { max_seconds: MAX });
  return p.includes("evidence_required") && p.includes("reason_text_required");
})());
check("an expiry beyond the governance maximum is rejected", overrideProblems(base({ expires_at: T(40) }), { max_seconds: MAX }).includes("expiry_beyond_maximum"));
check("with no governance maximum set, nothing can be stored", overrideProblems(base(), { max_seconds: undefined }).includes("max_duration_unset"));
check("an override that would improve a rating cannot be expressed", overrideProblems(base({ kind: "improve" }), { max_seconds: MAX }).some((p) => p.startsWith("kind_not_allowed")) &&
  OVERRIDE_KINDS.length === 2);
const raw = (cols) => { try { db.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, dimension_key, min_severity, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
  VALUES (@override_id,@subject_type,@subject_id,@kind,@dimension_key,@min_severity,@reason_code,@reason_text,@evidence_refs_json,@actor_role,@approval_ref,@starts_at,@expires_at,@review_by,@created_at)`).run(
  { override_id: "ovr_raw", subject_type: "asset", subject_id: "x", kind: "withhold", dimension_key: null, min_severity: null, reason_code: "material_incident", reason_text: "r",
    evidence_refs_json: '["e"]', actor_role: "a", approval_ref: "p", starts_at: T(0), expires_at: T(1), review_by: T(0), created_at: T(0), ...cols }); return null; } catch (e) { return e.message; } };
check("the schema refuses a missing expiry", /NOT NULL/.test(raw({ expires_at: null }) || ""));
check("the schema refuses an empty evidence list", /CHECK/.test(raw({ evidence_refs_json: "[]" }) || ""));
check("the schema refuses a blank reason", /CHECK/.test(raw({ reason_text: "  " }) || ""));
check("the schema refuses an improving kind", /CHECK/.test(raw({ kind: "raise" }) || ""));
check("the schema refuses an expiry before the start", /CHECK/.test(raw({ expires_at: T(0), starts_at: T(1) }) || ""));
check("the schema refuses a cap without a severity", /CHECK/.test(raw({ kind: "cap_dimension", dimension_key: "peg" }) || ""));

// ── fail closed: no audit row → not applied ────────────────────────────────
const failing = new Proxy(db, { get(t, k) {
  if (k === "batch") return async (stmts) => { await stmts[0].run(); throw new Error("audit store unavailable"); };
  return typeof t[k] === "function" ? t[k].bind(t) : t[k];
} });
const fc = await err(() => createOverride(failing, base({ ...SUBJECTS[7], reason_text: "audit will fail" }), { max_seconds: MAX, at: T(0) }));
check("if the audit record cannot be written the write reports failure", fc?.code === "override_not_recorded", fc?.message);
check("the unaudited override is listed as proposed and is not in force", (await activeOverrides(db, SUBJECTS[7], T(0, 12))).length === 0 &&
  (await listOverrides(db, { now: T(0, 12), soon_seconds: DAY })).some((o) => o.subject.id === SUBJECTS[7].subject_id && o.state === "proposed"));

// ── three publications: withhold applies exactly twice ─────────────────────
const w = await createOverride(db, base(), { max_seconds: MAX, at: T(0) });
const cap = await createOverride(db, base({ ...SUBJECTS[4], kind: "cap_dimension", dimension_key: "peg", min_severity: 85, reason_code: "source_dispute",
  reason_text: "Feeds disagree with issuer NAV (synthetic).", expires_at: T(5), review_by: T(3) }), { max_seconds: MAX, at: T(0) });
const low = await createOverride(db, base({ ...SUBJECTS[9], kind: "cap_dimension", dimension_key: "concentration", min_severity: 5, reason_code: "data_defect_under_review",
  reason_text: "Holder index under review (synthetic).", expires_at: T(5), review_by: T(3) }), { max_seconds: MAX, at: T(0) });
const s0 = await publish(0), s1 = await publish(1), s2 = await publish(2);
const marks = [s0, s1, s2].map((s) => item(s, 2));
check("the withhold override applies in the first two publications", marks.slice(0, 2).every((i) => i.state === "withheld" && i.reasons[0] === "override_withholding" && i.overrides[0].override_id === w.override_id));
check("…and not in the third, which shows the model output", marks[2].state === "rated" && marks[2].overrides.length === 0 && marks[2].overall != null);
const hist = await overrideHistory(db, SUBJECTS[2], T(2, 13));
check("the history shows the override started and expired", hist.map((h) => h.entry).join(",") === "override_started,override_expired" && hist[1].at === T(1, 18), hist);
check("affected items carry marker, reason code and expiry", marks.slice(0, 2).every((i) => i.overrides[0].reason_code === "material_incident" && i.overrides[0].expires_at === T(1, 18)));

// ── cap: only ever less favourable ─────────────────────────────────────────
const c4 = item(s0, 4);
check("a cap raises the dimension to the stated severity and the item is marked", c4.dimensions.find((d) => d.key === "peg").severity === 85 && c4.overrides[0].kind === "cap_dimension" && c4.overrides[0].override_id === cap.override_id, c4);
check("a cap below the model's severity changes nothing but is still marked", (() => {
  const i = item(s0, 9);
  return i.dimensions.find((d) => d.key === "concentration").severity === Math.round(Number(inputsFor(9).share) * 100) && i.overrides[0].override_id === low.override_id;
})());
let improved = 0;
for (let sev = 0; sev <= 100; sev += 5) for (let floor = 0; floor <= 100; floor += 5) {
  const out = applyOverrides([{ key: "peg", state: "assessed", severity: sev }], [{ override_id: "ovr_x", kind: "cap_dimension", dimension_key: "peg", min_severity: floor, reason_code: "x", expires_at: T(1) }]);
  if (out.dims[0].severity < sev) improved++;
}
check("over a grid of severities and caps, no override lowers a severity", improved === 0);
const all = [s0, s1, s2].flatMap((s) => s.items.filter((i) => i.overrides.length));
check("100% of affected items carry the marker in API output", all.length === 3 + 3 + 2 && all.every((i) => i.overrides.every((m) => m.reason_code && m.expires_at)), all.length);
const apiBody = await (await handleSnapshots(new Request(`https://x/api/v1/snapshots/${s0.snapshot.snapshot_id}`), { DB: db })).json();
check("the snapshot endpoint returns the markers", apiBody.items.filter((i) => i.overrides.length).length === 3);

// ── reconstruction still equals published ─────────────────────────────────
const recon = [];
for (const s of [s0, s1, s2]) for (const i of s.items) recon.push((await reconstruct(db, s.snapshot.snapshot_id, i.subject.type, i.subject.id, EVAL)).equal);
check("every item, overridden or not, reconstructs to the published value", recon.length === 75 && recon.every(Boolean));

// ── revocation and console list ───────────────────────────────────────────
await revokeOverride(db, cap.override_id, { actor_role: "risk_reviewer", reason: "feeds reconciled (synthetic)", at: T(2, 20) });
const s3 = await publish(3);
check("a revoked override stops applying at the next publication", item(s3, 4).overrides.length === 0 && item(s3, 9).overrides.length === 1);
check("the history shows the revocation", (await overrideHistory(db, SUBJECTS[4], T(3, 13))).some((h) => h.entry === "override_revoked"));
const list = await listOverrides(db, { now: T(4, 0), soon_seconds: 2 * DAY });
check("the console list states each override's state, including expiring soon",
  list.find((o) => o.override_id === low.override_id).state === "expiring_soon" && list.find((o) => o.override_id === w.override_id).state === "expired" &&
  list.find((o) => o.override_id === cap.override_id).state === "revoked", list.map((o) => [o.subject.id, o.state]));
// ── point in time (S05-N42, N43): an override applies at an as-of only if it was recorded by then ──
const rerun = async (day) => runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
  subjects: SUBJECTS, as_of: T(day, 12), published_at: T(5, 1), evaluators: EVAL, contextFor });
const late = await createOverride(db, base({ ...SUBJECTS[11], reason_text: "recorded after the day-3 snapshot, start back-dated (synthetic)",
  starts_at: T(3, 0), expires_at: T(6), review_by: T(5) }), { max_seconds: MAX, at: T(3, 20) });
check("S05-N42: an override recorded after an as-of is not in force at that as-of, even with an earlier start",
  (await activeOverrides(db, SUBJECTS[11], T(3, 12))).length === 0 && (await activeOverrides(db, SUBJECTS[11], T(3, 21))).some((o) => o.override_id === late.override_id));
const re3 = await rerun(3);
check("S05-N42: re-running the day-3 cutoff after that override was recorded yields the original snapshot", re3.snapshot_id === s3.snapshot.snapshot_id && re3.created === false, re3);
const re1 = await rerun(1);
check("S05-N42: re-running the day-1 cutoff after the withhold expired still applies it (it was in force then) and yields the original snapshot",
  re1.snapshot_id === s1.snapshot.snapshot_id && re1.created === false, re1);
const revErr = await err(() => runPublicationJob(db, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin", subjects: SUBJECTS,
  as_of: T(3, 12), published_at: T(5, 2), evaluators: EVAL, contextFor, revision_of: s3.snapshot.snapshot_id, revision_reason: "no input changed (synthetic)" }));
check("S05-N43: a revision whose content equals the original is refused, and the original is not marked superseded",
  revErr?.code === "revision_without_change" && !(await getSnapshot(db, s3.snapshot.snapshot_id)).snapshot.superseded, { code: revErr?.code, msg: revErr?.message });
const s4 = await publish(4);
check("S05-N42: the next publication after it was recorded applies it", item(s4, 11).overrides.some((m) => m.override_id === late.override_id) &&
  item(s4, 11).decision?.state !== "rated", item(s4, 11));

check("renewal is a new record: the original is immutable", /append-only/.test((() => { try { db.db.exec(`UPDATE risk_overrides SET expires_at = '${T(9)}'`); } catch (e) { return e.message; } })() || ""));
let mut = 0;
for (const sql of ["DELETE FROM risk_overrides", "DELETE FROM risk_override_audit", "UPDATE risk_override_events SET reason = 'x'"]) { try { db.db.exec(sql); } catch { mut++; } }
check("overrides, their audit rows and events are append-only", mut === 3);

// ── public output and wallet ───────────────────────────────────────────────
check("public override output names roles, not people", list.every((o) => !Object.keys(o).some((k) => /name|email|user/i.test(k)) && o.actor_role === "risk_reviewer"));
check("the wallet score does not read overrides", !/overrides/.test(fs.readFileSync(path.join(root, "worker/lib/score.js"), "utf8")));
const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
check("methodology describes overrides: withhold or less favourable only, always expiring, marked, and not applied to the wallet score",
  /override/i.test(meth) && /never (make|makes) a rating more favourable/i.test(meth) && /expir/i.test(meth) && /wallet score is not subject to overrides/i.test(meth));

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
