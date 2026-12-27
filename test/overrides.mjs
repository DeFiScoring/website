/* Risk overrides (#184, overrides slice). Real migrations on the node:sqlite
 * D1 shim; the synthetic 25-subject cohort from #179.
 * Standalone: `node test/overrides.mjs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { overrideExpiryRequests } from "../worker/lib/review-queue.js";
import { RISK_OVERRIDE_AUDIT, composeAudit, toReviewQueueOverrides, storedEvidence, overrideState, overrideDatesInvalid, OVERRIDE_MAX_SECONDS } from "../worker/lib/overrides.js";
import { createOverride, revokeOverride, overrideProblems, listOverrides, overrideHistory, activeOverrides, applyOverrides, OVERRIDE_KINDS,
  CONDITION_CODES, CRITICAL_CONDITIONS, CONDITIONS_VERSION, CONDITION_STATES, conditionSummary, conditionState, conditionAbsentText, overrideExportFields } from "../worker/lib/overrides.js";
import { TYPE_NAMES } from "../worker/lib/evidence.js";
import { canonicalJson } from "../worker/lib/model-registry.js";
import { decideFor } from "../worker/lib/snapshot.js";
import { REFERENCE_BANDS } from "../worker/lib/asset-bands.js";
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

// Synthetic stored evidence the overrides cite (evidence store manifest, 0032).
const EV = "sha256:" + "a1".repeat(32), EV_CHAIN = "sha256:" + "f6".repeat(32), EV_EXPIRED = "sha256:" + "b2".repeat(32);
async function seedEvidence(db) {
  for (const [ref, state, type = "issuer_disclosure"] of [[EV, "stored"], [EV_CHAIN, "stored", "chain_state"], [EV_EXPIRED, "expired"]]) {
    await db.prepare(`INSERT INTO evidence_objects (ref, key, cls, size, state, evidence_type, ingested_at, tombstone_rule, tombstone_reason, expired_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(ref, "evidence/" + ref, "evidence", 10, state, type, T(0), state === "expired" ? "retention" : null, state === "expired" ? "synthetic" : null, state === "expired" ? T(0) : null).run();
  }
}
async function setupModel(db) {
  await seedEvidence(db);
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
    params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, T(0));
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: gateFor(db) });
  await recordGateEvent(db, "stablecoin", "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T(0) });
}
await setupModel(db);

async function ingest(day, d = db) {
  for (let i = 0; i < SUBJECTS.length; i++) {
    const S = SUBJECTS[i], inp = inputsFor(i, { day });
    for (const [src, val] of inp.price) await recordObservation(d, { ...S, metric_key: "price_usd", unit: "USD", source_id: src, source_class: "market_feed", evidence: syntheticEvidence("market_feed"),
      value_text: val, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    await recordObservation(d, { ...S, metric_key: "top10_share", unit: "ratio", source_id: "indexer_a", source_class: "indexer", evidence: syntheticEvidence("indexer"),
      value_text: inp.share, status: "observed", observed_at: T(day, 11), ingested_at: T(day, 11) });
    for (const [metric, feature_key, sources, min_sources] of [["price_usd", "price_consensus", ["feed_a", "feed_b"], 2], ["top10_share", "top10_share", ["indexer_a"], 1]]) {
      const obs = (await observationsAsOf(d, { ...S, metric_key: metric }, T(day, 12))).filter((o) => o.observed_at === T(day, 11));
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key, definition_version: "1", unit: metric === "price_usd" ? "USD" : "ratio",
        window_start: T(day, 11), window_end: T(day, 11), computed_at: T(day, 11), required_sources: sources, min_sources, tolerance: 0.01 }, obs);
      await recordFeature(d, feature, input_observation_ids);
    }
  }
  return T(day, 12);
}
const contextFor = async () => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: 60 });
const publish = async (day, d = db, ctxFor = contextFor) => getSnapshot(d, (await runPublicationJob(d, { cohort_id: COHORT, family_id: "stablecoin-risk", class_label: "stablecoin",
  subjects: SUBJECTS, as_of: await ingest(day, d), published_at: T(day, 12), evaluators: EVAL, contextFor: ctxFor })).snapshot_id);
const item = (snap, i) => snap.items.find((x) => x.subject.id === SUBJECTS[i].subject_id);

const base = (over = {}) => ({ ...SUBJECTS[2], kind: "withhold", reason_code: "material_incident", reason_text: "Issuer paused redemptions (synthetic).",
  evidence_refs: [EV], actor_role: "risk_reviewer", approval_ref: "review-log#synthetic-1",
  starts_at: T(0), expires_at: T(1, 18), review_by: T(1), ...over });
const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

// ── storage rules ──────────────────────────────────────────────────────────
check("an override without an expiry is rejected", overrideProblems(base({ expires_at: undefined }), { max_seconds: MAX }).includes("expiry_required") &&
  (await err(() => createOverride(db, base({ expires_at: undefined }), { max_seconds: MAX, at: T(0) })))?.code === "override_invalid");
check("an override without evidence or reason is rejected", (() => {
  const p = overrideProblems(base({ evidence_refs: [], reason_text: " " }), { max_seconds: MAX });
  return p.includes("evidence_required") && p.includes("reason_text_required");
})());
for (const [label, code] of [["missing", undefined], ["unknown", "made_up"], ["empty", ""]]) {
  const before = db.db.prepare("SELECT COUNT(*) AS n FROM risk_overrides").get().n;
  const e = await err(() => createOverride(db, base({ reason_code: code }), { max_seconds: MAX, at: T(0) }));
  check(`an override with a ${label} reason code is rejected (reason_code_required) and nothing is stored`,
    overrideProblems(base({ reason_code: code }), { max_seconds: MAX }).includes("reason_code_required") && e?.code === "override_invalid" &&
    db.db.prepare("SELECT COUNT(*) AS n FROM risk_overrides").get().n === before, e?.message);
}
check("an expiry beyond the governance maximum is rejected", overrideProblems(base({ expires_at: T(40) }), { max_seconds: MAX }).includes("expiry_beyond_maximum"));
check("with no governance maximum set, nothing can be stored", overrideProblems(base(), { max_seconds: undefined }).includes("max_duration_unset"));
check("the owner's governance maximum is 90 days (2026-12-16)", OVERRIDE_MAX_SECONDS === 90 * DAY, OVERRIDE_MAX_SECONDS);
check("under the owner's maximum, a 90-day override is storable and 90 days + 1 hour is not",
  !overrideProblems(base({ expires_at: T(90) }), { max_seconds: OVERRIDE_MAX_SECONDS }).includes("expiry_beyond_maximum") &&
  overrideProblems(base({ expires_at: T(90, 1) }), { max_seconds: OVERRIDE_MAX_SECONDS }).includes("expiry_beyond_maximum"));
check("an override that would improve a rating cannot be expressed", overrideProblems(base({ kind: "improve" }), { max_seconds: MAX }).some((p) => p.startsWith("kind_not_allowed")) &&
  OVERRIDE_KINDS.length === 2);
const raw = (cols, d = db) => { try { d.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, dimension_key, min_severity, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
  VALUES (@override_id,@subject_type,@subject_id,@kind,@dimension_key,@min_severity,@reason_code,@reason_text,@evidence_refs_json,@actor_role,@approval_ref,@starts_at,@expires_at,@review_by,@created_at)`).run(
  { override_id: "ovr_raw", subject_type: "asset", subject_id: "x", kind: "withhold", dimension_key: null, min_severity: null, reason_code: "material_incident", reason_text: "r",
    evidence_refs_json: '["e"]', actor_role: "a", approval_ref: "p", starts_at: T(0), expires_at: T(1), review_by: T(0), created_at: T(0), ...cols }); return null; } catch (e) { return e.message; } };
check("the schema refuses a missing expiry", /NOT NULL|override_dates_invalid/.test(raw({ expires_at: null }) || ""));
check("the schema refuses an empty evidence list", /CHECK/.test(raw({ evidence_refs_json: "[]" }) || ""));
check("the schema refuses an unknown reason code", /CHECK/.test(raw({ override_id: "ovr_raw_rc", reason_code: "made_up" }) || ""));
check("the schema refuses a blank reason", /CHECK/.test(raw({ reason_text: "  " }) || ""));
check("the schema refuses an improving kind", /CHECK/.test(raw({ kind: "raise" }) || ""));
check("the schema refuses an expiry before the start", /CHECK/.test(raw({ expires_at: T(0), starts_at: T(1) }) || ""));
check("the schema refuses a cap without a severity", /CHECK/.test(raw({ kind: "cap_dimension", dimension_key: "peg" }) || ""));

// ── #184 A1: unparseable dates are refused on write and never in force ─────
const refused = async (over, code) => (await err(() => createOverride(db, base({ ...SUBJECTS[23], ...over }), { max_seconds: MAX, at: T(0) })));
for (const [label, over, code] of [
  ["a missing reason code", { reason_code: undefined }, "reason_code_required"],
  ["a blank reason", { reason_text: "   " }, "reason_text_required"],
  ["a non-text reason", { reason_text: 42 }, "reason_text_required"],
  ["an expiry of 'never'", { expires_at: "never" }, "expiry_required"],
  ["an empty expiry", { expires_at: "" }, "expiry_required"],
  ["an expiry in a non-ISO form", { expires_at: "Dec 2 2026" }, "expiry_required"],
  ["an expiry equal to the start", { expires_at: T(0) }, "expiry_not_after_start"],
  ["an expiry before the start", { expires_at: T(0), starts_at: T(1) }, "expiry_not_after_start"],
  ["an unparseable start", { starts_at: "soon" }, "starts_at_required"],
  ["an unparseable review-by", { review_by: "later" }, "review_by_required"],
]) {
  const e = await refused(over);
  check(`#184 A1: createOverride refuses ${label} (${code})`, e?.code === "override_invalid" && e.message.includes(code), e?.message);
}
check("#184 A1: nothing was written by the refused creates", db.db.prepare("SELECT COUNT(*) AS n FROM risk_overrides WHERE subject_id = ?").get(SUBJECTS[23].subject_id).n === 0);

// Rows written straight into D1: migration 0034's julianday() CHECKs pass when
// julianday() is NULL, so these are stored. With an audit row they must still
// never apply (fail closed), and the console names why.
const RAW_DATES = [["never", { expires_at: "never" }], ["empty", { expires_at: "" }], ["start", { starts_at: "unknown" }], ["review", { review_by: "n/a" }]];
const dR = new D1(path.join(root, "migrations")); // its own database, so the console and history checks below see only the cohort's overrides
// Migration 0048 refuses these rows. The library must still fail closed on rows
// from before it, so its date trigger is dropped in this database only.
dR.db.exec("DROP TRIGGER risk_overrides_dates_parse");
const stored = [];
for (const [tag, over] of RAW_DATES) {
  const id = `ovr_rawdate_${tag}`;
  const msg = raw({ override_id: id, ...SUBJECTS[24], ...over }, dR);
  stored.push(msg === null);
  dR.db.prepare("INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?,?,?,?)").run(id, "c".repeat(64), "risk_reviewer", T(0));
}
check("#184 A1: the 0034 schema stores rows with expires_at 'never' or '', or an unparseable start or review-by (the gap migration 0048 closes)", stored.every(Boolean), stored);
const atTimes = [T(0, 12), T(1, 12), T(20), "2099-01-01T00:00:00Z"];
const inForce = [];
for (const t of atTimes) inForce.push((await activeOverrides(dR, SUBJECTS[24], t)).length);
check("#184 A1: an audited row with an unparseable expiry, start or review-by is never in force, at any as-of", inForce.every((n) => n === 0), inForce);
const listedRaw = (await listOverrides(dR, { now: T(0, 12), soon_seconds: DAY })).filter((o) => o.override_id.startsWith("ovr_rawdate_"));
check("#184 A1: the console lists each such row as expired with reason override_dates_invalid", listedRaw.length === 4 &&
  listedRaw.every((o) => o.state === "expired" && o.state_reason === "override_dates_invalid"), listedRaw.map((o) => [o.override_id, o.state, o.state_reason]));
const histRaw = await overrideHistory(dR, SUBJECTS[24], T(20));
check("#184 A1: history records the rows as override_dates_invalid, never as started", histRaw.length === 4 && histRaw.every((h) => h.entry === "override_dates_invalid"), histRaw);
check("#184 A1: an unreadable evaluation instant fails closed too", overrideState({ audited: true, starts_at: T(0), expires_at: T(1), review_by: T(0) }, "not-a-date") === "expired" &&
  overrideState({ audited: true, starts_at: T(0), expires_at: T(1), review_by: T(0) }, T(0, 12)) === "active");
check("#184 A1: the evaluation instant may be epoch ms or a Date, read the same as its ISO string",
  ["active", "expired"].every((want, k) => { const at = [T(0, 12), T(2)][k], row = { audited: true, starts_at: T(0), expires_at: T(1), review_by: T(0) };
    return overrideState(row, at) === want && overrideState(row, Date.parse(at)) === want && overrideState(row, new Date(at)) === want; }));
check("#184 A1: a row with readable dates is still in force (control)", !overrideDatesInvalid({ starts_at: T(0), expires_at: T(1), review_by: T(0) }) &&
  overrideDatesInvalid({ starts_at: T(0), expires_at: "never", review_by: T(0) }) && overrideDatesInvalid({ starts_at: T(0), expires_at: "", review_by: T(0) }));
// The same rule in the schema (migration 0048).
const dT = new D1(path.join(root, "migrations"));
const rawT = (cols) => { try { dT.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
  VALUES (@override_id,'asset','x','withhold','material_incident','r','["e"]','a','p',@starts_at,@expires_at,@review_by,@created_at)`).run({ override_id: "ovr_t", starts_at: T(0), expires_at: T(1), review_by: T(0), created_at: T(0), ...cols }); return null; } catch (e) { return e.message; } };
check("#184 A1: with migration 0048 the schema refuses expires_at 'never' and '', and an unparseable start or review-by",
  ["never", ""].every((v) => /override_dates_invalid/.test(rawT({ override_id: `ovr_t_${v || "empty"}`, expires_at: v }) || "")) &&
  /override_dates_invalid/.test(rawT({ override_id: "ovr_t_s", starts_at: "x" }) || "") && /override_dates_invalid/.test(rawT({ override_id: "ovr_t_r", review_by: "x" }) || ""));
check("#184 A1: with migration 0048 a well-formed row is still stored", rawT({ override_id: "ovr_t_ok" }) === null);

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
{
  // The stored marker order is part of historical snapshot hashes, so compare
  // marker sets, not serialized order. Distinct expiries select the longest
  // withholding independently of input order.
  const dims = [{ key: "peg", state: "assessed", severity: 10 },
    { key: "concentration", state: "unassessed", severity: null }];
  const rules = [
    { override_id: "ovr_low", kind: "cap_dimension", dimension_key: "peg", min_severity: 30, reason_code: "low", expires_at: T(1) },
    { override_id: "ovr_high", kind: "cap_dimension", dimension_key: "peg", min_severity: 90, reason_code: "high", expires_at: T(1) },
    { override_id: "ovr_missing", kind: "cap_dimension", dimension_key: "concentration", min_severity: 100, reason_code: "missing", expires_at: T(1) },
    { override_id: "ovr_short", kind: "withhold", reason_code: "short", expires_at: T(1) },
    { override_id: "ovr_long", kind: "withhold", reason_code: "long", expires_at: T(2) },
  ];
  function* permutations(items) {
    if (!items.length) { yield []; return; }
    for (let i = 0; i < items.length; i++) {
      for (const tail of permutations(items.filter((_, j) => i !== j))) yield [items[i], ...tail];
    }
  }
  const original = JSON.stringify(dims);
  let checked = 0, valid = true;
  for (const order of permutations(rules)) {
    const result = applyOverrides(dims, order);
    checked++;
    valid &&= result.dims[0].severity === 90 && result.dims[0].capped_by_override === true &&
      result.dims[1].state === "unassessed" && result.dims[1].severity === null &&
      result.decisionOverride?.withhold === true && result.decisionOverride.reason === "long" &&
      result.decisionOverride.expires_at === T(2) &&
      result.markers.map((m) => m.override_id).sort().join(",") === rules.map((m) => m.override_id).sort().join(",") &&
      JSON.stringify(dims) === original;
  }
  check("#525: all 120 permutations compose caps and withholding without inventing missing severity or mutating input", checked === 120 && valid);
}
const all = [s0, s1, s2].flatMap((s) => s.items.filter((i) => i.overrides.length));
check("100% of affected items carry the marker in API output", all.length === 3 + 3 + 2 && all.every((i) => i.overrides.every((m) => m.reason_code && m.expires_at)), all.length);
const apiBody = await (await handleSnapshots(new Request(`https://x/api/v1/snapshots/${s0.snapshot.snapshot_id}`), { HEALTH_DB: db })).json();
check("the snapshot endpoint returns the markers", apiBody.items.filter((i) => i.overrides.length).length === 3);

// ── #184 wiring: the reviewer export carries the overrides and recomputes with the cap ──
{
  const { evidenceExport, recomputeFromExport } = await import("../worker/lib/risk-cohort.js");
  const ex4 = await evidenceExport(db, s0.snapshot.snapshot_id, "asset", SUBJECTS[4].subject_id);
  const ex2 = await evidenceExport(db, s0.snapshot.snapshot_id, "asset", SUBJECTS[2].subject_id);
  const exNone = await evidenceExport(db, s0.snapshot.snapshot_id, "asset", SUBJECTS[0].subject_id);
  check("#184 wiring: the reviewer export carries the override markers and the export-row fields (cap, withhold, none)",
    ex4.overrides[0].override_id === cap.override_id && ex4.overridden === true && ex4.override_ids === cap.override_id && ex4.override_kinds === "cap_dimension" &&
    ex2.override_kinds === "withhold" && ex2.override_reason_codes === "material_incident" &&
    exNone.overridden === false && exNone.overrides.length === 0 && exNone.critical_condition_state === "none_recorded", [ex4.override_ids, ex2.override_kinds, exNone.overridden]);
  const r4 = recomputeFromExport(ex4, evaluator), r2 = recomputeFromExport(ex2, evaluator), rN = recomputeFromExport(exNone, evaluator);
  const { overrides: _o, ...ex4NoOverrides } = ex4;
  check("#184 wiring: a recompute from the export alone re-applies the cap and equals the published item (withheld and plain items too)",
    r4.equal && r4.recomputed.dimensions.find((d) => d.key === "peg").severity === 85 && r2.equal && rN.equal &&
    !recomputeFromExport(ex4NoOverrides, evaluator).equal, [r4.equal, r2.equal, rN.equal]);
}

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
  as_of: T(3, 12), published_at: T(5, 2), evaluators: EVAL, contextFor, revision_of: s3.snapshot.snapshot_id, revision_reason: "no input changed (synthetic)",
  revision: { revision_kind: "data_correction", actor_role: "data_steward" } }));
check("S05-N43: a revision whose content equals the original is refused, and the original is not marked superseded",
  revErr?.code === "revision_without_change" && !(await getSnapshot(db, s3.snapshot.snapshot_id)).snapshot.superseded, { code: revErr?.code, msg: revErr?.message });
const s4 = await publish(4);
check("S05-N42: the next publication after it was recorded applies it", item(s4, 11).overrides.some((m) => m.override_id === late.override_id) &&
  item(s4, 11).decision?.state !== "rated", item(s4, 11));

check("renewal is a new record: the original is immutable", /append-only/.test((() => { try { db.db.exec(`UPDATE risk_overrides SET expires_at = '${T(9)}'`); } catch (e) { return e.message; } })() || ""));
let mut = 0;
for (const sql of ["DELETE FROM risk_overrides", "DELETE FROM risk_override_audit", "UPDATE risk_override_events SET reason = 'x'"]) { try { db.db.exec(sql); } catch { mut++; } }
check("overrides, their audit rows and events are append-only", mut === 3);



// ── #184: missing evidence, audit-atomic writes, swappable audit store ─────
const rowsFor = async (d, subj) => (await d.prepare("SELECT COUNT(*) AS n FROM risk_overrides WHERE subject_id = ?").bind(subj.subject_id).first()).n;
const missingEv = await err(() => createOverride(db, base({ ...SUBJECTS[21], evidence_refs: [EV, "sha256:" + "c3".repeat(32)] }), { max_seconds: MAX, at: T(0) }));
check("#184: an override citing evidence that is not in the evidence store is refused, naming the ref, and nothing is written",
  missingEv?.code === "evidence_unresolved" && /evidence_not_found:sha256:c3/.test(missingEv.message) && (await rowsFor(db, SUBJECTS[21])) === 0, missingEv?.message);
const expiredEv = await err(() => createOverride(db, base({ ...SUBJECTS[21], evidence_refs: [EV_EXPIRED] }), { max_seconds: MAX, at: T(0) }));
check("#184: an override citing expired (tombstoned) evidence is refused", expiredEv?.code === "evidence_unresolved" && /evidence_expired/.test(expiredEv.message), expiredEv?.message);
check("#184: free-text evidence strings no longer pass", (await err(() => createOverride(db, base({ ...SUBJECTS[21], evidence_refs: ["see the forum"] }), { max_seconds: MAX, at: T(0) })))?.code === "evidence_unresolved");
check("#184: the evidence check cannot be switched off", (await err(() => createOverride(db, base({ ...SUBJECTS[21] }), { max_seconds: MAX, at: T(0), evidence: null })))?.code === "evidence_check_required");
check("#184: the evidence resolver is swappable (e.g. reviewed evidence item ids)",
  !!(await createOverride(db, base({ ...SUBJECTS[22], evidence_refs: ["evi_synthetic_1"], reason_text: "cites an evidence item (synthetic)" }), { max_seconds: MAX, at: T(5, 1),
    evidence: async (_d, refs) => refs.filter((r) => !r.startsWith("evi_")).map((r) => `evidence_not_found:${r}`) })).override_id);
check("#184: storedEvidence reports an unavailable store instead of passing", (await storedEvidence({ prepare: () => { throw new Error("no such table"); } }, [EV])).join() === "evidence_store_unavailable");

// Real batch, real rollback: the audit statement fails inside the same transaction.
const badHash = { name: "bad", statements: (d, e) => [d.prepare("INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?,?,?,?)").bind(e.override_id, "short", e.actor_role, e.at)] };
const atomic1 = await err(() => createOverride(db, base({ ...SUBJECTS[23], reason_text: "audit insert violates its CHECK" }), { max_seconds: MAX, at: T(0), audit: badHash }));
check("#184: when the audit write fails inside the batch, the write reports failure and no override row exists",
  atomic1?.code === "override_not_recorded" && (await rowsFor(db, SUBJECTS[23])) === 0, atomic1?.message);
const goneStore = { name: "gone", statements: (d, e) => [d.prepare("INSERT INTO durable_audit_missing (override_id) VALUES (?)").bind(e.override_id)] };
const atomic2 = await err(() => createOverride(db, base({ ...SUBJECTS[23], reason_text: "durable store unavailable" }), { max_seconds: MAX, at: T(0), audit: composeAudit(RISK_OVERRIDE_AUDIT, goneStore) }));
check("#184: when a composed durable store is unavailable, neither the override nor the default audit row is written",
  atomic2?.code === "override_not_recorded" && (await rowsFor(db, SUBJECTS[23])) === 0 &&
  (await db.prepare("SELECT COUNT(*) AS n FROM risk_override_audit a JOIN risk_overrides o USING (override_id) WHERE o.subject_id = ?").bind(SUBJECTS[23].subject_id).first()).n === 0);
const throwing = { name: "throws", statements: () => { throw new Error("chain head unavailable"); } };
const atomic3 = await err(() => createOverride(db, base({ ...SUBJECTS[23], reason_text: "store throws while preparing" }), { max_seconds: MAX, at: T(0), audit: throwing }));
check("#184: a store that fails while preparing its record writes nothing", atomic3?.code === "override_not_recorded" && (await rowsFor(db, SUBJECTS[23])) === 0, atomic3?.message);
check("#184: an override without an audit store is refused", (await err(() => createOverride(db, base({ ...SUBJECTS[23] }), { max_seconds: MAX, at: T(0), audit: null })))?.code === "override_invalid");

// Swappable store: a stand-in durable table receives create and revoke records in the same batch.
db.db.exec("CREATE TABLE test_durable_audit (action TEXT NOT NULL, override_id TEXT NOT NULL, actor_role TEXT NOT NULL, at TEXT NOT NULL)");
const durable = { name: "durable_stand_in", statements: (d, e) => [d.prepare("INSERT INTO test_durable_audit (action, override_id, actor_role, at) VALUES (?,?,?,?)").bind(e.action, e.override_id, e.actor_role, e.at)] };
const composed = composeAudit(RISK_OVERRIDE_AUDIT, durable);
const sw = await createOverride(db, base({ ...SUBJECTS[23], reason_text: "audited twice (synthetic)", starts_at: T(5, 2), expires_at: T(8), review_by: T(7) }), { max_seconds: MAX, at: T(5, 2), audit: composed });
check("#184: a composed store writes the default and the durable record with the override", sw.audit_store === "risk_override_audit+durable_stand_in" &&
  (await db.prepare("SELECT COUNT(*) AS n FROM test_durable_audit WHERE override_id = ? AND action = 'create'").bind(sw.override_id).first()).n === 1 &&
  (await activeOverrides(db, SUBJECTS[23], T(5, 3))).some((o) => o.override_id === sw.override_id));
const revFail = await err(() => revokeOverride(db, sw.override_id, { actor_role: "risk_reviewer", reason: "synthetic", at: T(5, 4), audit: composeAudit(RISK_OVERRIDE_AUDIT, goneStore) }));
check("#184: a revocation whose audit write fails is not recorded, and the override stays in force",
  revFail?.code === "revocation_not_recorded" && (await activeOverrides(db, SUBJECTS[23], T(5, 5))).some((o) => o.override_id === sw.override_id), revFail?.message);
await revokeOverride(db, sw.override_id, { actor_role: "risk_reviewer", reason: "resolved (synthetic)", at: T(5, 6), audit: composed });
check("#184: a revocation through the composed store writes its durable record and stops the override",
  (await db.prepare("SELECT COUNT(*) AS n FROM test_durable_audit WHERE override_id = ? AND action = 'revoke'").bind(sw.override_id).first()).n === 1 &&
  !(await activeOverrides(db, SUBJECTS[23], T(5, 7))).some((o) => o.override_id === sw.override_id));

// Export rows carry the marker for 100% of affected items (JSON and CSV share overrideExportFields).
const rows = [s0, s1, s2].flatMap((sn) => sn.items.map((i) => ({ i, r: overrideExportFields(i) })));
const affected = rows.filter((x) => x.i.overrides.length);
const csvLine = (r) => Object.values(r).map((v) => JSON.stringify(String(v))).join(",");
check("#184: 100% of affected items' export rows carry override id, kind, reason code and expiry; unaffected rows carry none",
  affected.length === all.length && affected.every(({ i, r }) => r.overridden && r.override_ids === i.overrides.map((m) => m.override_id).join(";") &&
    r.override_reason_codes && r.override_expires_at && csvLine(r).includes(i.overrides[0].override_id)) &&
  rows.filter((x) => !x.i.overrides.length).every(({ r }) => !r.overridden && r.override_ids === ""));

// Review queue (S14) reads the console list through the adapter.
const now5 = Date.parse(T(4, 0));
const rq = overrideExpiryRequests(toReviewQueueOverrides(await listOverrides(db, { now: T(4, 0), soon_seconds: 2 * DAY })), now5, 2 * DAY * 1000);
check("#184: the review-queue adapter yields one request per expiring or expired override, none for revoked or unaudited ones",
  rq.some((x) => x.links.override_id === low.override_id && /within the notice/.test(x.reason)) && rq.some((x) => x.links.override_id === w.override_id && /has expired/.test(x.reason)) &&
  !rq.some((x) => x.links.override_id === cap.override_id) && !rq.some((x) => x.subject_id === SUBJECTS[7].subject_id), rq.map((x) => [x.subject_id, x.reason]));

// ── #525: critical conditions on reviewed overrides ────────────────────────
const PROPOSED = fs.readFileSync(path.join(root, "migrations/0048_override_conditions.sql"), "utf8");
const withConditions = () => new D1(path.join(root, "migrations"));
const sqlCodes = PROPOSED.match(/condition_code NOT IN \(([^)]*)\)/)[1].match(/'([^']+)'/g).map((x) => x.slice(1, -1));
check("#525: migration 0048's code list equals the library vocabulary", JSON.stringify(sqlCodes) === JSON.stringify([...CONDITION_CODES]), sqlCodes);
const sqlTypes = PROPOSED.match(/condition_evidence_type NOT IN \(([^)]*)\)/)[1].match(/'([^']+)'/g).map((x) => x.slice(1, -1)).sort();
const libTypes = [...new Set(CRITICAL_CONDITIONS.flatMap((c) => c.confirming_evidence))].sort();
check("#525: every confirming evidence type is a #194 type, the schema allows exactly those, and none is a computation or vendor feed",
  libTypes.every((t) => TYPE_NAMES.includes(t)) && JSON.stringify(sqlTypes) === JSON.stringify(libTypes) && !libTypes.some((t) => ["derived", "market_feed", "protocol_aggregate"].includes(t)), { libTypes, sqlTypes });
const ccDoc = fs.readFileSync(path.join(root, "docs/models/critical-conditions.md"), "utf8");
check("#525: docs/models/critical-conditions.md lists every code with its confirming evidence and the vocabulary version",
  ccDoc.includes("`" + CONDITIONS_VERSION + "`") && CRITICAL_CONDITIONS.every((c) => new RegExp("`" + c.code + "`[^\\n]*" + c.confirming_evidence.map((t) => "`" + t + "`").join("[^\\n]*")).test(ccDoc)) &&
  CONDITION_STATES.every((st) => ccDoc.includes("`" + st + "`")));
check("#525: absence reads 'no critical condition recorded as of <date>'", conditionAbsentText("2026-12-01T12:00:00.000Z") === "no critical condition recorded as of 2026-12-01");

const cond = (over = {}) => ({ condition_code: "impaired_redemption", condition_evidence_type: "issuer_disclosure", condition_evidence_ref: EV, ...over });
check("#525: a code outside the vocabulary cannot be stored (library)", overrideProblems(base(cond({ condition_code: "rug_pull" })), { max_seconds: MAX }).includes("condition_code_unknown:rug_pull"));
check("#525: an evidence type that cannot confirm the condition is refused", overrideProblems(base(cond({ condition_evidence_type: "derived" })), { max_seconds: MAX }).includes("condition_evidence_type_cannot_confirm"));
check("#525: the confirming evidence must be one of the override's cited references", overrideProblems(base(cond({ condition_evidence_ref: "evidence:other" })), { max_seconds: MAX }).includes("condition_evidence_ref_not_cited"));

{
  // The declared type must be the type the store holds the evidence under.
  const d = new D1(path.join(root, "migrations"));
  await seedEvidence(d);
  const put = (ref, type) => d.prepare("INSERT INTO evidence_objects (ref, key, cls, size, state, evidence_type, ingested_at) VALUES (?,?,?,?,?,?,?)").bind(ref, "evidence/" + ref, "evidence", 10, "stored", type, T(0)).run();
  const DERIVED = "sha256:" + "d4".repeat(32), UNTYPED = "sha256:" + "e5".repeat(32);
  await put(DERIVED, "derived"); await put(UNTYPED, null);
  const store = (ref, type) => err(() => createOverride(d, base({ ...SUBJECTS[20], evidence_refs: [ref], ...cond({ condition_evidence_ref: ref, condition_evidence_type: type }) }), { max_seconds: MAX, at: T(0) }));
  const [derived, untyped, other] = [await store(DERIVED, "chain_state"), await store(UNTYPED, "issuer_disclosure"), await store(EV, "chain_state")];
  check("#525: evidence stored under another type, or none, cannot be declared as a confirming type; nothing is written",
    [derived, untyped, other].every((e) => e?.code === "override_invalid" && /condition_evidence_type_mismatch/.test(e.message)) &&
    !(await d.prepare("SELECT 1 FROM risk_overrides").first()), [derived, untyped, other].map((e) => e?.message));
  check("#525: the same override with its evidence's stored type is recorded", (await store(EV, "issuer_disclosure")) == null && !!(await d.prepare("SELECT 1 FROM risk_overrides").first()));
}

// Before migration 0048 a condition is refused, never silently dropped.
const before48 = fs.mkdtempSync(path.join(os.tmpdir(), "overrides-before-0048-"));
for (const f of fs.readdirSync(path.join(root, "migrations")).filter((f) => f !== "0048_override_conditions.sql")) fs.copyFileSync(path.join(root, "migrations", f), path.join(before48, f));
const oldDb = new D1(before48);
fs.rmSync(before48, { recursive: true });
const noCol = await err(() => createOverride(oldDb, base({ ...SUBJECTS[20], ...cond() }), { max_seconds: MAX, at: T(0), evidence: async () => [] }));
check("#525: before migration 0048 a condition is refused (condition_storage_unavailable) and nothing is written",
  noCol?.code === "condition_storage_unavailable" && !(await oldDb.prepare("SELECT 1 FROM risk_overrides WHERE subject_id = ?").bind(SUBJECTS[20].subject_id).first()), noCol?.message);

const dA = withConditions(), dB = withConditions();
await setupModel(dA); await setupModel(dB);
const rawC = (d, cols) => { try { d.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at, condition_code, condition_evidence_type, condition_evidence_ref, conditions_version)
  VALUES (@override_id,'asset','x','withhold','material_incident','r',@refs,'a','p',@s,@e,@s,@s,@condition_code,@condition_evidence_type,@condition_evidence_ref,@conditions_version)`).run(
  { override_id: "ovr_rawc", refs: '["e1"]', s: T(0), e: T(1), condition_code: "insolvency", condition_evidence_type: "issuer_disclosure", condition_evidence_ref: "e1", conditions_version: CONDITIONS_VERSION, ...cols }); return null; } catch (e) { return e.message; } };
check("#525: the schema refuses a code outside the vocabulary", /outside the vocabulary/.test(rawC(dA, { condition_code: "rug_pull" }) || ""));
check("#525: the schema refuses an evidence type outside the confirming list", /outside the vocabulary/.test(rawC(dA, { condition_evidence_type: "derived" }) || ""));
check("#525: the schema refuses a condition whose evidence reference is not cited, or a partial condition",
  /condition needs/.test(rawC(dA, { condition_evidence_ref: "e2" }) || "") && /condition needs/.test(rawC(dA, { conditions_version: null }) || ""));
check("#525: the schema accepts a complete condition", rawC(dA, { override_id: "ovr_rawc_ok" }) === null);

// Same overrides in dA (no condition) and dB (with condition): rated, partial and withheld subjects.
const R = 0, P = 1, Wd = 3;
const ctxPartial = async (s) => ({ class: "stablecoin", coverage: 1, sources: 2, history_days: s.subject_id === SUBJECTS[P].subject_id ? 5 : 60 });
const plan = [
  base({ ...SUBJECTS[R], kind: "cap_dimension", dimension_key: "peg", min_severity: 0, reason_code: "material_incident", reason_text: "Redemptions gated (synthetic)." }),
  base({ ...SUBJECTS[P], kind: "cap_dimension", dimension_key: "concentration", min_severity: 0, reason_code: "material_incident", reason_text: "Backing shortfall (synthetic)." }),
  base({ ...SUBJECTS[Wd], reason_text: "Exploit under review (synthetic)." }),
];
const codes = ["impaired_redemption", "broken_backing", "confirmed_exploit"];
const types = ["issuer_disclosure", "issuer_disclosure", "chain_state"];
plan[2].evidence_refs = [EV_CHAIN]; // each condition cites evidence stored under its own type
const idsA = [], idsB = [];
for (let i = 0; i < plan.length; i++) {
  idsA.push((await createOverride(dA, plan[i], { max_seconds: MAX, at: T(0) })).override_id);
  idsB.push((await createOverride(dB, { ...plan[i], ...cond({ condition_code: codes[i], condition_evidence_type: types[i], condition_evidence_ref: plan[i].evidence_refs[0] }) }, { max_seconds: MAX, at: T(0) })).override_id);
}
const recordNoCond = { subject_type: plan[0].subject_type, subject_id: plan[0].subject_id, kind: plan[0].kind, dimension_key: "peg", min_severity: 0, reason_code: plan[0].reason_code,
  reason_text: plan[0].reason_text, evidence_refs: plan[0].evidence_refs, actor_role: plan[0].actor_role, approval_ref: plan[0].approval_ref, starts_at: plan[0].starts_at,
  expires_at: plan[0].expires_at, review_by: plan[0].review_by, created_at: T(0) };
const { sha256 } = await import("@noble/hashes/sha2.js");
const { bytesToHex } = await import("@noble/hashes/utils.js");
check("#525: an override without a condition keeps the id and hash it had before conditions existed",
  idsA[0] === "ovr_" + bytesToHex(sha256(new TextEncoder().encode(canonicalJson(recordNoCond)))).slice(0, 24), idsA[0]);
check("#525: naming a condition changes the record hash (it is part of the audited record)", idsA.every((id, i) => id !== idsB[i]));

const pubA = [], pubB = [];
for (const day of [0, 1, 2]) { pubA.push(await publish(day, dA, ctxPartial)); pubB.push(await publish(day, dB, ctxPartial)); }
const st = (snap, i) => item(snap, i).state;
check("#525: the fixture covers rated, partial and withheld items with an active condition",
  st(pubB[0], R) === "rated" && st(pubB[0], P) === "partially_assessed" && st(pubB[0], Wd) === "withheld", [R, P, Wd].map((i) => st(pubB[0], i)));
const core = (snap) => snap.items.map((i) => canonicalJson({ s: i.subject, state: i.state, overall: i.overall, dimensions: i.dimensions, reasons: i.reasons, label: i.label }));
check("#525: recording a condition alone changes no state, severity, band, label or reason in any item of any publication",
  [0, 1, 2].every((k) => JSON.stringify(core(pubA[k])) === JSON.stringify(core(pubB[k]))));
const stripCond = (m) => { const { condition_code, conditions_version, review_by, ...rest } = m; return rest; };
check("#525: markers differ only by the condition keys",
  [R, P, Wd].every((i) => JSON.stringify(item(pubA[0], i).overrides.map((m) => ({ ...m, override_id: "x" }))) === JSON.stringify(item(pubB[0], i).overrides.map((m) => ({ ...stripCond(m), override_id: "x" })))));

// 100% of items with an active condition carry the code: snapshot, item API and export, for each state.
const day0 = [R, P, Wd].map((i) => item(pubB[0], i));
const apiB = await (await handleSnapshots(new Request(`https://x/api/v1/snapshots/${pubB[0].snapshot.snapshot_id}`), { HEALTH_DB: dB })).json();
const apiItems = [R, P, Wd].map((i) => apiB.items.find((x) => x.subject.id === SUBJECTS[i].subject_id));
const exportRows = day0.map((i) => overrideExportFields(i));
const carried = [R, P, Wd].map((_, k) => day0[k].overrides[0].condition_code === codes[k] && apiItems[k].overrides[0].condition_code === codes[k] &&
  exportRows[k].critical_condition_codes === codes[k] && exportRows[k].critical_condition_state === "active" && exportRows[k].override_ids === idsB[k]);
check("#525: 100% of items with an active condition carry its code in the snapshot, the item API and the export row (rated, partial, withheld)", carried.every(Boolean), carried);
const others = pubB[0].items.filter((i) => !i.overrides.length).map((i) => overrideExportFields(i));
check("#525: every other item reads 'no critical condition recorded as of <date>'", others.length === 22 &&
  others.every((r) => r.critical_condition_state === "none_recorded" && r.critical_condition_text === "no critical condition recorded as of 2026-12-01"), others[0]);
const allText = JSON.stringify([...exportRows, ...others, ...pubB.flatMap((s) => s.items.map((i) => conditionSummary(i.overrides, i.as_of)))]);
check("#525: no output presents the absence of a condition as safety", !/\bsafe\b|"none"|no risk/i.test(allText));
check("#525: past its review-by date an unexpired condition reads review_overdue", conditionSummary(item(pubB[1], R).overrides, item(pubB[1], R).as_of).state === "review_overdue");

check("#525 wiring: every public snapshot item (library and item API) carries critical_condition at read time, outside item_json",
  [R, P, Wd].every((i, k) => item(pubB[0], i).critical_condition.state === "active" && item(pubB[0], i).critical_condition.codes[0] === codes[k] &&
    apiItems[k].critical_condition.state === "active") &&
  pubB[0].items.filter((i) => !i.overrides.length).every((i) => i.critical_condition.state === "none_recorded" && i.critical_condition.text === "no critical condition recorded as of 2026-12-01") &&
  item(pubB[1], R).critical_condition.state === "review_overdue" &&
  !dB.db.prepare("SELECT item_json FROM risk_snapshot_items").all().some((x) => x.item_json.includes("critical_condition")));

// Older snapshots keep the condition as published; the condition has ended by day 2.
check("#525: after expiry the next publication reads none_recorded", conditionSummary(item(pubB[2], R).overrides, item(pubB[2], R).as_of).state === "none_recorded");
const again = await getSnapshot(dB, pubB[0].snapshot.snapshot_id);
check("#525: the older snapshot still shows the condition as published", item(again, R).overrides[0].condition_code === codes[0] && JSON.stringify(again.items) === JSON.stringify(pubB[0].items));
const reconB = [];
for (const sn of pubB) for (const i of sn.items) reconB.push((await reconstruct(dB, sn.snapshot.snapshot_id, i.subject.type, i.subject.id, EVAL)).equal);
check("#525: every item of every publication with conditions reconstructs to the published value", reconB.length === 75 && reconB.every(Boolean));
const histB = await overrideHistory(dB, SUBJECTS[R], T(2, 13));
const lB = (await listOverrides(dB, { now: T(2, 13), soon_seconds: 0 })).find((o) => o.override_id === idsB[0]);
check("#525: history names the condition when it started and ended; its state is ended",
  histB.length === 2 && histB.every((h) => h.condition_code === codes[0]) && conditionState(lB, T(2, 13)) === "ended" && conditionState(lB, T(0, 12)) === "active", histB);

// ── public output and wallet ───────────────────────────────────────────────
check("public override output names roles, not people", list.every((o) => !Object.keys(o).some((k) => /name|email|user/i.test(k)) && o.actor_role === "risk_reviewer"));
// ── exact instants and boundary values ─────────────────────────────────────
{
  const probs = (o) => overrideProblems(base(o), { max_seconds: MAX });
  const cap = (o) => probs({ kind: "cap_dimension", dimension_key: "concentration", min_severity: 5, ...o }).includes("cap_requires_dimension_and_severity");
  check("a cap needs a whole severity from 0 to 100", [0, 100].every((v) => !cap({ min_severity: v })) && [-1, 101, 5.5, undefined, "5"].every((v) => cap({ min_severity: v })) && cap({ dimension_key: undefined }));
  check("an override needs both the subject type and the subject", probs({ subject_type: "" }).includes("scope_required") && probs({ subject_id: "" }).includes("scope_required") && !probs({}).includes("scope_required"));
  const term = (review_by) => probs({ review_by }).includes("review_by_within_term");
  check("the review date may be the first or the last instant of the term, and nothing outside it", !term(T(0)) && !term(T(1, 18)) && term(T(-1)) && term(T(1, 19)));
  check("a review date cannot be judged without a readable start and end", probs({ starts_at: "never" }).includes("review_by_within_term") && probs({ expires_at: "never" }).includes("review_by_within_term"));
  check("half a condition is refused: evidence named without a condition code", probs({ condition_evidence_type: "issuer_disclosure" }).includes("condition_code_unknown:undefined") && probs({ condition_evidence_ref: EV }).includes("condition_code_unknown:undefined"));
  const o = { ...base({ review_by: T(1) }), audited: true, condition_code: "impaired_redemption" };
  check("in force from the first instant, ended at the last", overrideState({ ...o, audited: false }, T(0)) === "proposed" && overrideState(o, T(0)) !== "proposed" && overrideState({ ...o, starts_at: T(0, 1) }, T(0)) === "proposed" && overrideState(o, T(1, 18)) === "expired" && overrideState(o, "2026-01-01T00:00:00.000Z") === "proposed");
  check("a term of no length is unreadable, so it never applies", overrideDatesInvalid({ ...o, expires_at: o.starts_at }) === true && overrideDatesInvalid(o) === false);
  const sum = (at) => conditionSummary([{ condition_code: "impaired_redemption", conditions_version: "v-test", review_by: T(1), override_id: "x" }], at);
  check("a review is overdue after its date, not on it, in the live state and in the summary",
    conditionState(o, T(1)) === "active" && conditionState(o, T(1, 1)) === "review_overdue" && sum(T(1)).state === "active" && sum(T(1, 1)).state === "review_overdue" && sum(T(1)).conditions_version === "v-test");
  const at = async (s, t) => (await overrideHistory(db, s, t)).map((h) => h.entry).join();
  check("the history states an end from the instant it happened, and not before",
    (await at(SUBJECTS[2], T(1, 18))) === "override_started,override_expired" && (await at(SUBJECTS[2], T(1, 17))) === "override_started" &&
    (await at(SUBJECTS[4], T(2, 20))) === "override_started,override_revoked" && (await at(SUBJECTS[4], T(2, 19))) === "override_started");
}

check("the wallet score does not read overrides", !/overrides/.test(fs.readFileSync(path.join(root, "worker/lib/score.js"), "utf8")));
const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
check("methodology describes overrides: withhold or less favourable only, always expiring, marked, and not applied to the wallet score",
  /override/i.test(meth) && /never (make|makes) a rating more favourable/i.test(meth) && /expir/i.test(meth) && /wallet score is not subject to overrides/i.test(meth));

// ── #525: a floor reaches the rating whatever the model does with its dimension ──
{
  const at = T(0, 12), KEYS = ["a", "b", "bridge"], bandAt = (s) => REFERENCE_BANDS.bands.find((b) => s >= b.floor).key, RANK = REFERENCE_BANDS.bands.map((b) => b.key).reverse();
  const doc = (aggregation, hysteresis = 0) => ({ severity_scale: { min: 0, max: 100 }, horizon: "P30D", bands: REFERENCE_BANDS.bands, hysteresis, dimensions: { required: ["a", "b"], optional: ["bridge"] }, aggregation,
    onboarding: { min_required_assessed: 2, min_coverage: 0, min_sources: 1, max_input_age_days: 30, min_history_days: 0, effective_from: "2026-01-01" } });
  const worst = { method: "worst_of" }, mean = { method: "weighted_mean", weights: { a: 9, b: 1 }, non_compensating: ["a"] };
  const dim = (key, severity) => ({ key, state: severity === null ? "insufficient" : "assessed", severity, as_of: at });
  const capOn = (dimension_key, min_severity, id = "ovr_f") => ({ override_id: id, kind: "cap_dimension", dimension_key, min_severity, reason_code: "material_incident", expires_at: T(9) });
  const rate = (params, sev, overrides, prev_band = null) => decideFor({ params, features: [], evaluator: () => KEYS.map((k, i) => dim(k, sev[i])), subject: { subject_type: "asset", subject_id: "asset:synthetic/floor" },
    ctx: { class: "c", coverage: 1, sources: 2, history_days: 90 }, class_label: "c", as_of: at, gate_passed: true, state: "active", overrides, prev_band });
  const shown = (r) => [r.decision.overall?.severity, r.decision.overall?.band].join();
  const lost = [["held by hysteresis", doc(worst, 5), [65, 10, 10], "a", "high"], ["optional and not assessed", doc(worst), [10, 10, null], "bridge"],
    ["not declared by the version", doc(worst), [10, 10, 10], "other"], ["averaged down", doc(mean), [10, 10, 10], "b"]].map(([n, p, s, k, prev]) => [n, shown(rate(p, s, [capOn(k, 80)], prev))]);
  check("#525: a floor of 80 gives Severe when its dimension is held by hysteresis, not assessed, not declared, or averaged", lost.every(([, x]) => x === "80,severe"), lost);
  check("#525: a floor never rates a subject whose required dimension is missing", rate(doc(worst), [null, 10, 10], [capOn("bridge", 80)]).decision.overall === null);
  check("#525: a floor that is not a whole number withholds", [NaN, 80.5].every((x) => rate(doc(worst), [10, 10, 10], [capOn("bridge", x)]).decision.reasons[0] === "override_withholding"));

  let seed = 525; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; }, int = (n) => Math.floor(rnd() * n);
  const bad = [];
  for (let i = 0; i < 3000 && !bad.length; i++) {
    const params = doc(rnd() < 0.5 ? worst : mean, int(8)), sev = [int(101), int(101), rnd() < 0.3 ? null : int(101)], prev = rnd() < 0.5 ? null : RANK[int(5)];
    const caps = Array.from({ length: 1 + int(3) }, (_, j) => capOn(["a", "b", "bridge", "other"][int(4)], int(101), "ovr_" + j)), top = Math.max(...caps.map((c) => c.min_severity));
    const plain = rate(params, sev, [], prev).decision.overall, held = rate(params, sev, caps, prev).decision.overall, turned = rate(params, sev, [...caps].reverse(), prev).decision.overall;
    if (!(held.severity >= top && RANK.indexOf(held.band) >= RANK.indexOf(bandAt(top)) && held.severity >= plain.severity && RANK.indexOf(held.band) >= RANK.indexOf(plain.band) && shown({ decision: { overall: turned } }) === shown({ decision: { overall: held } })))
      bad.push({ i, params: params.aggregation.method, h: params.hysteresis, sev, prev, caps: caps.map((c) => [c.dimension_key, c.min_severity]), plain, held, turned });
  }
  check("#525: over 3,000 random cases the rating is at or above every floor, never better than without it, and the order of the floors does not matter", !bad.length, bad);
}

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
