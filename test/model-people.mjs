// The author of a model change may not review or promote it, by person and not
// only by role (#117, #185; migration 0088). Synthetic accounts and versions.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS } from "../worker/lib/class-gate.js";
import { reviewChange, startCanary, promote, promotionGateMissing, listTransitionsPublic, changelog } from "../worker/lib/model-change.js";
import { recordValidation } from "../worker/lib/model-validation.js";
import { registerLegacyModels } from "../worker/lib/model-registry.js";
import { personRef } from "../worker/lib/model-people.js";
import { PARAMS, GATE_ARTIFACTS, SUBJECTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500))); };
const code = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };
const raw = (sql, ...a) => { try { db.db.prepare(sql).run(...a); return null; } catch (e) { return e.message; } };
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk", CLS = "stablecoin";
const db = new D1(path.join(root, "migrations"));
const [ann, bob, cyd] = ["usr_ann", "usr_bob", "usr_cyd"].map(personRef);
const n = (t, v) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE version_id = ?`).get(v).n;

await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function version(v, floor, author_ref, at) {
  const params = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor } : { ...b })) };
  const { version_id } = await registerVersion(db, { family_id: FAM, version: v, class_label: CLS, subject_types: ["asset"], params, author_role: "risk_research", author_ref, card_ref: "docs/models/cards/stablecoin.md" }, at);
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${v}: synthetic fixture change.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return version_id;
}
const v1 = await version("1.0.0", 60, undefined, T(0));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_publisher", reason: "first version", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, CLS, "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

const review = (v, reviewer_ref, at, extra = {}) => reviewChange(db, { version_id: v, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reviewer_ref, reason: "diff and card reviewed", at, ...extra });
const log = { what: "high band floor", why: "fixture change", expected_effect: "more subjects in high" };
const ship = (v, actor_ref, at) => promote(db, { version_id: v, changelog: log, actor_role: "model_publisher", actor_ref, at });

/* ---------- review ---------- */
const v2 = await version("1.1.0", 55, ann, T(1));
check("the author under another role may not review: self_approval, nothing written", await code(() => review(v2, ann, T(1, 1))) === "self_approval" && n("model_change_reviews", v2) === 0);
check("a review without a person is refused", await code(() => review(v2, undefined, T(1, 1))) === "person_required" && n("model_change_reviews", v2) === 0);
for (const bad of ["usr_bob", "sha256:abc", "", 7, "sha256:" + "G".repeat(64)]) check(`a reference that is not opaque is refused: ${JSON.stringify(bad)}`, await code(() => review(v2, bad, T(1, 1))) === "bad_person_ref");
check("an author's own rejection is refused too: it would retire the version", await code(() => review(v2, ann, T(1, 1), { decision: "rejected" })) === "self_approval" && db.db.prepare("SELECT state FROM model_versions WHERE version_id = ?").get(v2).state === "draft");
const INSERT = "INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at) VALUES (?,?,'[]','c',?,'approved','model_reviewer','x',?)";
check("the database refuses a review that names no person", /needs a reviewer who is not its author/.test(raw(INSERT, v2, v1, "a".repeat(64), T(1, 1)) || ""));
const PERSON = "INSERT INTO model_version_people (version_id, act, person_ref, at) VALUES (?,?,?,?)";
check("the database refuses the author as reviewer or promoter", ["review", "promote"].every((a) => /author may not/.test(raw(PERSON, v2, a, ann, T(1, 1)) || "")));
check("the author cannot be changed, added to or removed", /author may not/.test(raw(PERSON, v2, "author", bob, T(1, 1)) || "")
  && /append-only/.test(raw("UPDATE model_version_people SET person_ref = ?", bob) || "") && /append-only/.test(raw("DELETE FROM model_version_people") || ""));
check("another person reviews", await code(() => review(v2, bob, T(1, 1))) === null && n("model_change_reviews", v2) === 1);
check("an earlier reviewer does not cover a later review", /needs a reviewer/.test(raw(INSERT, v2, v1, "a".repeat(64), T(1, 2)) || ""));

/* ---------- promotion ---------- */
await transition(db, v2, "shadow", { actor_role: "model_publisher", reason: "enters shadow", at: T(1, 2) });
db.db.prepare("INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES (?,?,?,?,?,?,?,?)")
  .run(v2, v1, "[]", 1, "validation:fixture-report-pass", "{}", "0".repeat(64), T(1, 3));
await startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.5, entry_criteria: { f: 1 }, exit_criteria: { f: 1 }, guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 1 }, actor_role: "model_publisher", at: T(1, 4) });
check("the author may not promote, and a promotion needs a person", await code(() => ship(v2, ann, T(2))) === "self_promotion" && await code(() => ship(v2, undefined, T(2))) === "person_required" && n("model_promotions", v2) === 0);
check("the database refuses a promotion that names no person", /needs a promoter/.test(raw("INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES (?,?,?,?,?)", v2, v1, JSON.stringify(log), "model_publisher", T(2)) || ""));
const two = await Promise.all([code(() => ship(v2, cyd, T(2))), code(() => ship(v2, bob, T(2, 1)))]);
check("another person promotes; a second promotion at the same moment leaves nothing behind", two.filter((x) => x === null).length === 1 && n("model_promotions", v2) === 1 && db.db.prepare("SELECT COUNT(*) AS n FROM model_version_people WHERE act = 'promote'").get().n === 1, two);

/* ---------- the first version of a class has no review and no promotion before the cutover ---------- */
{
  const first = "solo-risk:1.0.0", STEP = "INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,'active','model_publisher','x',?)";
  await registerFamily(db, { family_id: "solo-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(2));
  const { version_id } = await registerVersion(db, { family_id: "solo-risk", version: "1.0.0", class_label: CLS, subject_types: ["asset"], params: PARAMS, author_role: "risk_research", author_ref: ann, card_ref: "docs/models/cards/stablecoin.md" }, T(2));
  for (const s of ["shadow", "canary"]) await transition(db, version_id, s, { actor_role: "model_publisher", reason: "first version", at: T(2), gate: () => [] });
  check("the author may not activate a first version without a promotion", await code(() => transition(db, version_id, "active", { actor_role: "model_publisher", reason: "first version", at: T(2), gate: () => [] })) === "change_control_required"
    && db.db.prepare("SELECT state FROM model_versions WHERE version_id = ?").get(version_id).state === "canary", first);
  check("the database refuses it too", /needs a promoter who is not its author/.test(raw(STEP, version_id, "canary", T(2, 1)) || ""));
}

/* ---------- versions without a person, and what is public ---------- */
const v3 = await version("1.2.0", 50, undefined, T(3));
check("a version without an author keeps the role checks", await code(() => reviewChange(db, { version_id: v3, previous_version_id: v2, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "risk_research", reason: "x", at: T(3, 1) })) === "self_approval");
check("and takes no reviewer by person: nobody could tell whether it is the author", await code(() => review(v3, bob, T(3, 1))) === "author_unknown");
check("its review by role works as before", await code(() => review(v3, undefined, T(3, 1))) === null);
check("a version is not registered when its author reference is unusable", await code(() => version("1.3.0", 45, "usr_ann", T(4))) === "bad_person_ref" && !db.db.prepare("SELECT 1 FROM model_versions WHERE version = '1.3.0'").get());

/* ---------- validation: the record names its author itself ---------- */
{
  const v = await version("1.4.0", 56, ann, T(5)), hash = "sha256:" + db.db.prepare("SELECT params_hash h FROM model_versions WHERE version_id = ?").get(v).h;
  const record = (author_ref, validator_ref) => ({ version_id: v, params_hash: hash, author_ref, author_role: "risk_research", validator_ref, validator_role: "independent_validator",
    independence: "separate_person", scopes: ["conceptual_soundness", "implementation_check"], evidence: [{ kind: "independent_oracle", ref: "synthetic/oracle", sha256: "sha256:" + "e".repeat(64) }],
    outcome: "passed", findings: [], statement: "Synthetic fixture review.", at: T(5, 1), valid_until: T(30) });
  check("the author may not validate their own version by naming somebody else as its author", await code(() => recordValidation(db, record(bob, ann))) === "author_ref_not_recorded_author" && n("model_validations", v) === 0);
  const COPY = "INSERT INTO model_validations (version_id, params_hash, author_ref, author_role, validator_ref, validator_role, independence, scopes_json, evidence_json, outcome, findings_json, statement, at) VALUES (?,?,?,'risk_research',?,'independent_validator','separate_person','[]','[1]','passed','[]','x',?)";
  check("the database refuses it too", /not the recorded author/.test(raw(COPY, v, hash, bob, ann, T(5, 1)) || "") && n("model_validations", v) === 0);
  check("another person validates it", await code(() => recordValidation(db, record(ann, bob))) === null && n("model_validations", v) === 1);
}

/* ---------- since the governance cutover, leaving the author out is no way around the rules ---------- */
{
  const old = await version("1.5.0", 57, undefined, T(6));
  db.db.prepare("INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES (1, ?, 'model_owner', 'fixture cutover', ?)").run(T(7), T(7));
  check("a version cannot be registered without its author", await code(() => version("1.6.0", 58, undefined, T(8))) === "author_ref_required" && !db.db.prepare("SELECT 1 FROM model_versions WHERE version = '1.6.0'").get());
  check("a family outside the gate is no way around it, and the legacy models still register",
    await code(async () => { await registerFamily(db, { family_id: "side-door", quantity: "risk_severity", description: "synthetic", outside_gate: 1 }, T(8));
      await registerVersion(db, { family_id: "side-door", version: "legacy-2026", class_label: CLS, subject_types: ["asset"], params: { ...PARAMS, hysteresis: 7 }, author_role: "risk_research" }, T(8)); }) === "author_ref_required"
    && await code(() => registerLegacyModels(db, T(8))) === null);
  // A row written past the library.
  const bare = `${FAM}@1.7.0`;
  db.db.prepare("INSERT INTO model_versions (version_id, family_id, version, class_label, subject_types, quantity, params_json, params_hash, card_ref, author_role, state, created_at) SELECT ?, family_id, '1.7.0', class_label, subject_types, quantity, params_json, ?, card_ref, author_role, 'draft', ? FROM model_versions WHERE version_id = ?").run(bare, "7".repeat(64), T(8), old);
  check("such a version is not reviewed", await code(() => review(bare, undefined, T(8, 1))) === "author_unknown" && n("model_change_reviews", bare) === 0);
  check("the missing author is among the findings promote() refuses with and the admin view shows", (await promotionGateMissing(db, bare)).some((m) => /^author_unrecorded/.test(m)) && !(await promotionGateMissing(db, v2)).some((m) => /^author_unrecorded/.test(m)));
  const PROMOTE = "INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES (?,?,?,?,?)", STEP = "INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,'canary','active','model_publisher','x',?)";
  check("the database refuses to promote or activate it", /needs a recorded author/.test(raw(PROMOTE, bare, v2, JSON.stringify(log), "model_publisher", T(8, 2)) || "") && /needs a recorded author/.test(raw(STEP, bare, T(8, 2)) || ""));
  check("a version older than the cutover keeps the role checks", !(await promotionGateMissing(db, old)).some((m) => /^author_unrecorded/.test(m)) && await code(() => review(old, undefined, T(8, 1), { previous_version_id: v2 })) === null);
}
const pub = JSON.stringify([await listTransitionsPublic(db, FAM).catch((e) => e.message), await changelog(db, FAM).catch((e) => e.message), db.db.prepare("SELECT * FROM model_versions").all(), db.db.prepare("SELECT * FROM model_change_reviews").all(), db.db.prepare("SELECT * FROM model_promotions").all()]);
check("no public record holds a reference", ![ann, bob, cyd].some((p) => pub.includes(p.slice(7))));
check("a reference is stable, differs by account and does not show it", personRef("usr_ann") === ann && new Set([ann, bob, cyd]).size === 3 && !ann.includes("ann"));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
