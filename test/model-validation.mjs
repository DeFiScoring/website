#!/usr/bin/env node
// S21 (#185, #526; policy #527): independent validation record and gate.
//
// Pure contract checks, then the gate driven through the real
// model-registry transition() on the real migrations (0065 holds
// model_validations). Synthetic fixtures only; no person is named.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, ARTIFACTS } from "../worker/lib/class-gate.js";
import { TIERS } from "../worker/lib/model-monitoring.js";
import * as V from "../worker/lib/model-validation.js";
import { PARAMS, GATE_ARTIFACTS } from "./fixtures/snapshot-cohort-25.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, total = 0;
function check(name, cond, detail) {
  total++;
  if (cond) pass++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const h = (c) => "sha256:" + c.repeat(64);
const AUTHOR = h("a"), VALIDATOR = h("b"), OTHER = h("c");
const T = (d, hr = 0) => new Date(Date.UTC(2026, 11, 1 + d, hr)).toISOString();
const REC = (extra = {}) => ({
  version_id: "stablecoin-risk@1.0.0", params_hash: h("1"), author_ref: AUTHOR, author_role: "risk_research",
  validator_ref: VALIDATOR, validator_role: "model_reviewer", independence: "separate_person",
  scopes: ["conceptual_soundness", "implementation_check"],
  evidence: [{ kind: "independent_oracle", ref: "test/model-inventory.mjs#oracle", sha256: h("e") }, { kind: "fixture_set", ref: "test/fixtures/snapshot-cohort-25.mjs", sha256: h("f") }],
  outcome: "passed", findings: [], statement: "Conceptual soundness and implementation checked against an independent oracle.", at: T(1), valid_until: T(200), ...extra,
});
const POLICY = {
  decided: true, issue: "#527", decided_by_role: "owner", decided_at: T(0),
  tiers: {
    tier_1: { independence: "external_reviewer", scopes: ["conceptual_soundness", "implementation_check", "independent_reconstruction"], max_age_days: 365 },
    tier_2: { independence: "separate_person", scopes: ["conceptual_soundness", "implementation_check"], max_age_days: 365 },
    tier_3: { independence: "second_role", scopes: ["conceptual_soundness", "implementation_check"], max_age_days: null },
  },
};
const has = (list, code) => list.some((p) => p === code || p.startsWith(code));

// ── record contract ────────────────────────────────────────────────────────
{
  check(`contract version ${V.MODEL_VALIDATION_VERSION}`, V.MODEL_VALIDATION_VERSION === "0.2.0");
  check("independence levels are the four #527 options, weakest first",
    JSON.stringify(V.INDEPENDENCE_LEVELS) === JSON.stringify(["second_role", "separate_person", "external_reviewer", "review_group"]));
  check("a complete record has no problems", V.validationRecordProblems(REC()).length === 0, V.validationRecordProblems(REC()));
  check("the validator may not be the author (same person)", has(V.validationRecordProblems(REC({ validator_ref: AUTHOR })), "validator_is_author"));
  check("the validator role may not be the author role", has(V.validationRecordProblems(REC({ validator_role: "risk_research" })), "validator_role_is_author_role"));
  check("identities must be opaque hashes, not names", has(V.validationRecordProblems(REC({ validator_ref: "Jane Doe" })), "validator_ref_not_opaque"));
  check("an email in a statement or finding is refused",
    has(V.validationRecordProblems(REC({ statement: "Ask reviewer@example.com" })), "statement_contains_contact") &&
    has(V.validationRecordProblems(REC({ outcome: "failed", findings: [{ severity: "blocking", text: "see x@y.io" }] })), "finding_contains_contact"));
  check("conceptual soundness and implementation check are both required",
    has(V.validationRecordProblems(REC({ scopes: ["conceptual_soundness"] })), "scope_missing:implementation_check"));
  check("an implementation check needs independent evidence (oracle or reconstruction), not only fixtures",
    has(V.validationRecordProblems(REC({ evidence: [{ kind: "fixture_set", ref: "x", sha256: h("f") }] })), "independent_evidence_missing"));
  check("independent reconstruction needs reconstruction evidence",
    has(V.validationRecordProblems(REC({ scopes: ["conceptual_soundness", "implementation_check", "independent_reconstruction"] })), "reconstruction_evidence_missing"));
  check("evidence must be hashed", has(V.validationRecordProblems(REC({ evidence: [{ kind: "independent_oracle", ref: "x", sha256: "abc" }] })), "evidence_unhashed"));
  check("an outcome test is refused unless #249 permits outcome claims",
    has(V.validationRecordProblems(REC({ scopes: ["conceptual_soundness", "implementation_check", "outcome_test"] })), "outcome_test_not_permitted") &&
    !has(V.validationRecordProblems(REC({ scopes: ["conceptual_soundness", "implementation_check", "outcome_test"] }), { outcome_tests_permitted: true }), "outcome_test_not_permitted"));
  check("a failed or with-findings outcome must carry findings",
    has(V.validationRecordProblems(REC({ outcome: "failed" })), "findings_missing") && has(V.validationRecordProblems(REC({ outcome: "passed_with_findings" })), "findings_missing"));
  check("a pass with a blocking finding is refused", has(V.validationRecordProblems(REC({ findings: [{ severity: "blocking", text: "weights do not sum to one" }] })), "blocking_finding_on_pass"));
  for (const words of ["Model certified by the team.", "The model is compliant.", "Approved for lending decisions.", "Suitable for underwriting.", "Regulatory approval obtained."]) {
    check(`a statement claiming "${words}" is refused`, has(V.validationRecordProblems(REC({ statement: words })), "claim_not_permitted"));
  }
  check("external review needs an engagement record", has(V.validationRecordProblems(REC({ independence: "external_reviewer" })), "external_engagement_unrecorded"));
  check("a review group needs quorum met and minutes",
    has(V.validationRecordProblems(REC({ independence: "review_group", quorum: { present: 1, required: 3 }, minutes_ref: "m" })), "quorum_not_met") &&
    has(V.validationRecordProblems(REC({ independence: "review_group", quorum: { present: 3, required: 3 } })), "minutes_unrecorded") &&
    V.validationRecordProblems(REC({ independence: "review_group", quorum: { present: 3, required: 3 }, minutes_ref: "minutes/2026-12-01" })).length === 0);
  check("valid_until must be after the record", has(V.validationRecordProblems(REC({ valid_until: T(0) })), "valid_until_invalid"));
}

// ── policy (the #527 decision) ─────────────────────────────────────────────
{
  check("no decision → validation_policy_unset", JSON.stringify(V.policyProblems(V.POLICY_UNSET)) === JSON.stringify(["validation_policy_unset"]) &&
    JSON.stringify(V.policyProblems(undefined)) === JSON.stringify(["validation_policy_unset"]));
  check("a complete monotone policy has no problems", V.policyProblems(POLICY).length === 0, V.policyProblems(POLICY));
  check("the policy covers every model-monitoring tier", TIERS.every((t) => POLICY.tiers[t]));
  const weak = { ...POLICY, tiers: { ...POLICY.tiers, tier_1: { ...POLICY.tiers.tier_1, independence: "second_role" } } };
  check("tier_1 may not require less independence than tier_2", has(V.policyProblems(weak), "policy_not_monotone:tier_1<tier_2:independence"));
  const noTier = { ...POLICY, tiers: { tier_1: POLICY.tiers.tier_1, tier_2: POLICY.tiers.tier_2 } };
  check("a policy missing a tier is refused", has(V.policyProblems(noTier), "policy_tier_missing:tier_3"));
  const noScope = { ...POLICY, tiers: { ...POLICY.tiers, tier_3: { independence: "second_role", scopes: ["conceptual_soundness"] } } };
  check("every tier requires conceptual soundness and implementation check", has(V.policyProblems(noScope), "policy_scope_missing:tier_3:implementation_check"));
}

// ── gate (pure) ────────────────────────────────────────────────────────────
{
  const version = { version_id: "stablecoin-risk@1.0.0", params_hash: h("1"), author_ref: AUTHOR };
  const G = (extra) => { try { return V.validationMissing({ policy: POLICY, tier: "tier_2", version, records: [REC()], now: T(2), ...extra }); } catch (e) { return [`threw:${e.message}`]; } };
  check("fail closed: an undecided policy refuses even with a perfect record", JSON.stringify(G({ policy: V.POLICY_UNSET })) === JSON.stringify(["validation_policy_unset (#527)"]));
  check("an unset tier refuses (#526)", JSON.stringify(G({ tier: null })) === JSON.stringify(["tier_unset (#526)"]));
  check("no record → validation_missing naming the requirement", has(G({ records: [] }), "validation_missing (separate_person, conceptual_soundness+implementation_check)"));
  check("a well-formed record meeting tier_2 passes", G().length === 0, G());
  check("a stronger level satisfies a weaker requirement (external for tier_2)",
    G({ records: [REC({ independence: "external_reviewer", engagement_ref: "eng-1" })] }).length === 0);
  check("a weaker level does not (second_role for tier_2)", has(G({ records: [REC({ independence: "second_role" })] }), "independence_insufficient"));
  check("tier_1 needs independent reconstruction", has(G({ tier: "tier_1", records: [REC({ independence: "external_reviewer", engagement_ref: "e" })] }), "scope_insufficient (independent_reconstruction)"));
  check("a record for other parameters is stale (validation bound to the parameter hash)", has(G({ records: [REC({ params_hash: h("2") })] }), "validation_stale_params"));
  check("a later failure supersedes an earlier pass",
    has(G({ records: [REC(), REC({ outcome: "failed", findings: [{ severity: "blocking", text: "band floors disagree with the card" }], at: T(1, 6) })] }), "validation_failed"));
  check("a later pass after a fix clears an earlier failure",
    G({ records: [REC({ outcome: "failed", findings: [{ severity: "blocking", text: "x" }], at: T(0, 6) }), REC({ at: T(1) })] }).length === 0);
  check("a validator who is the version's author is refused even if the record names a different author",
    has(G({ version: { ...version, author_ref: VALIDATOR } }), "validator_is_author"));
  check("an expired record refuses", has(G({ records: [REC({ valid_until: T(1, 12) })] }), "validation_expired"));
  check("a record older than the tier's max age refuses", has(G({ now: T(400) }), "validation_too_old"));
  check("only malformed records → validation_record_invalid with the reasons", has(G({ records: [REC({ validator_ref: AUTHOR })] }), "validation_record_invalid (validator_is_author"));
  check("a record dated after now does not count yet", has(G({ now: T(0) }), "validation_in_future"));
  const failNow = REC({ outcome: "failed", findings: [{ severity: "blocking", text: "x" }] });
  check("at the same instant the later row governs: pass then failure refuses, failure then pass opens",
    has(G({ records: [REC(), failNow] }), "validation_failed") && G({ records: [failNow, REC()] }).length === 0);
  check("exact boundary: valid_until equal to now is expired; one millisecond earlier is not",
    has(G({ records: [REC({ valid_until: T(2) })] }), "validation_expired") && G({ records: [REC({ valid_until: T(2) })], now: "2026-12-02T23:59:59.999Z" }).length === 0);
  check("exact boundary: max_age_days is inclusive", G({ records: [REC({ valid_until: undefined })], now: T(366) }).length === 0
    && has(G({ records: [REC({ valid_until: undefined })], now: "2027-12-03T00:00:00.001Z" }), "validation_too_old"), G({ records: [REC({ valid_until: undefined })], now: T(366) }));
  check("records for another version do not count", has(G({ records: [REC({ version_id: "stablecoin-risk@0.9.0" })] }), "validation_missing"));
}

// ── statement for the card ─────────────────────────────────────────────────
{
  const s0 = V.validationStatement({ policy: V.POLICY_UNSET, records: [REC()], version_id: "stablecoin-risk@1.0.0" });
  check("undecided policy: the statement says not independently validated and names #527", /Not independently validated/.test(s0) && /#527/.test(s0) && /Not validated against outcomes/.test(s0), s0);
  const s1 = V.validationStatement({ policy: POLICY, records: [REC()], version_id: "stablecoin-risk@1.0.0" });
  check("a pass is stated with who, when and what, and says outcomes were not validated",
    s1 === "Reviewed by a person who did not author it on 2026-12-02 (conceptual soundness, implementation check); passed. Not validated against outcomes.", s1);
  const pass = REC(), fail = REC({ outcome: "failed", findings: ["synthetic finding"] });
  const st = (records) => V.validationStatement({ policy: POLICY, records, version_id: "stablecoin-risk@1.0.0" });
  check("at the same instant the card states the record that governs the gate, not the one before it",
    /did not pass/.test(st([pass, fail])) && /; passed\./.test(st([fail, pass])), [st([pass, fail]), st([fail, pass])]);
  check("no statement uses a refused word", [s0, s1].every((s) => !V.validationRecordProblems(REC({ statement: s })).some((p) => p.startsWith("claim_not_permitted"))));
  check("the statement satisfies the class-gate card rule ('not yet validated against outcomes' or equivalent)",
    /Not validated against outcomes/.test(s1));
}

// ── end to end: real transition(), real migrations ─────────
{
  const db = new D1(path.join(root, "migrations"));
  const FAM = "stablecoin-risk";
  await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
  const v = await registerVersion(db, { family_id: FAM, version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"],
    params: PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin-fiat.md" }, T(0));
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(0) });
  const row = await db.prepare("SELECT params_hash FROM model_versions WHERE version_id = ?").bind(v.version_id).first();
  const version = { version_id: v.version_id, params_hash: `sha256:${row.params_hash}`, author_ref: AUTHOR };
  let policy = V.POLICY_UNSET;
  const lookup = async (r) => ({ policy, tier: "tier_2", version, records: await V.validationRecordsFor(db, r.version_id), now: T(2) });
  const GATE = V.validationGateFor(gateFor(db), lookup);
  let early = null;
  try { for (const s of ["shadow", "canary"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T(0), gate: GATE }); } catch (x) { early = x; }
  check("the validation gate does not block shadow or canary (only the edge into active)",
    early === null && (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(v.version_id).first()).state === "canary", early?.message);
  const tryActive = async () => { try { await transition(db, v.version_id, "active", { actor_role: "model_owner", reason: "fixture", at: T(2), gate: GATE }); return null; } catch (e) { return e; } };
  let e = await tryActive();
  check("undecided policy: promotion to active is refused with validation_policy_unset", e?.code === "gate_not_passed" && /validation_policy_unset/.test(e.message), e?.message);
  policy = POLICY;
  e = await tryActive();
  check("decided policy, no record: refused with validation_missing", e?.code === "gate_not_passed" && /validation_missing/.test(e.message), e?.message);
  let bad = null;
  try { await V.recordValidation(db, REC({ version_id: v.version_id, params_hash: version.params_hash, validator_ref: AUTHOR })); } catch (x) { bad = x; }
  check("a self-validation is refused before storage", bad?.code === "validation_record_invalid" && /validator_is_author/.test(bad.message), bad?.message);
  let raw = null;
  try { db.db.prepare("INSERT INTO model_validations (version_id, params_hash, author_ref, author_role, validator_ref, validator_role, independence, scopes_json, evidence_json, outcome, findings_json, statement, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(v.version_id, version.params_hash, AUTHOR, "risk_research", AUTHOR, "model_reviewer", "second_role", "[]", '[{"kind":"x"}]', "passed", "[]", "s", T(1)); } catch (x) { raw = x; }
  check("a raw self-validation insert is refused by the table CHECK", /CHECK constraint/i.test(String(raw?.message)), raw?.message);
  await V.recordValidation(db, REC({ version_id: v.version_id, params_hash: `sha256:${"0".repeat(64)}` }));
  e = await tryActive();
  check("a record for other parameters does not open the gate", e?.code === "gate_not_passed" && /validation_stale_params/.test(e.message), e?.message);
  await V.recordValidation(db, REC({ version_id: v.version_id, params_hash: version.params_hash, at: T(1, 6) }));
  e = await tryActive();
  check("a well-formed independent validation of these parameters opens the gate", e === null, e?.message);
  check("the version is active", (await db.prepare("SELECT state FROM model_versions WHERE version_id = ?").bind(v.version_id).first()).state === "active");
  const stored = await V.validationRecordsFor(db, v.version_id);
  check("stored records round-trip to the record shape with no problems", stored.length === 2 && stored.every((r) => V.validationRecordProblems(r).length === 0), stored.map((r) => V.validationRecordProblems(r)));
  let upd = null, del = null;
  try { db.db.prepare("UPDATE model_validations SET outcome = 'failed'").run(); } catch (x) { upd = x; }
  try { db.db.prepare("DELETE FROM model_validations").run(); } catch (x) { del = x; }
  const dated = (at, valid_until = null) => { try {
    db.db.exec("DROP TABLE IF EXISTS temp.dated_copy; CREATE TEMP TABLE dated_copy AS SELECT * FROM model_validations LIMIT 1");
    db.db.prepare("UPDATE dated_copy SET validation_id = NULL, outcome = 'failed', findings_json = '[\"f\"]', at = ?, valid_until = ?").run(at, valid_until);
    db.db.exec("SAVEPOINT d; INSERT INTO model_validations SELECT * FROM dated_copy; ROLLBACK TO d; RELEASE d"); return "stored";
  } catch (x) { return x.message; } };
  check("a validation dated so that it cannot be ordered is refused, so it cannot hide behind an older pass",
    ["soon", "", "5", "now", "2026-13-40T00:00:00Z"].every((x) => /CHECK constraint|non-deterministic/.test(dated(x))) && /CHECK constraint/.test(dated(T(1, 7), "never")) && dated(T(1, 7)) === "stored", ["soon", "", "5", "now", "2026-13-40T00:00:00Z", T(1, 7)].map((x) => dated(x)));
  let rep = null;
  try { db.db.exec("CREATE TEMP TABLE failed_copy AS SELECT * FROM model_validations; UPDATE failed_copy SET outcome = 'passed'; INSERT OR REPLACE INTO model_validations SELECT * FROM failed_copy"); } catch (x) { rep = x; }
  check("INSERT OR REPLACE cannot turn a failed validation into a passed one", /append-only/.test(String(rep?.message)), rep?.message);
  check("validation rows are append-only (no update, no delete)", /append-only/.test(String(upd?.message)) && /append-only/.test(String(del?.message)));
}

// ── the recorded #527 decision ─────────────────────────────────────────────
{
  const rec = JSON.parse(fs.readFileSync(path.join(root, "docs/models/validation-policy.json"), "utf8"));
  check("#527 policy: recorded policy passes policyProblems", V.policyProblems(rec).length === 0, V.policyProblems(rec));
  check("#527 policy: every tier requires at least separate_person",
    TIERS.every((t) => V.INDEPENDENCE_LEVELS.indexOf(rec.tiers[t].independence) >= V.INDEPENDENCE_LEVELS.indexOf("separate_person")), rec.tiers);
  check("#527 policy: no-validator fallback is unpublished, enforced after the governance cutover, nothing obtained is claimed",
    rec.fallback_when_no_validator === "unpublished" && rec.enforced === "after_governance_cutover" && rec.legal_advice === "not_obtained" && rec.legal_advice_risk === "accepted" && rec.external_quotes === "not_obtained");
  const ver = { version_id: "stablecoin-risk@1.0.0", params_hash: h("1"), author_ref: AUTHOR };
  const at = { now: T(2) };
  for (const tier of TIERS) {
    const ok = V.validationMissing({ policy: rec, tier, version: ver, records: [REC()], ...at });
    check(`#527 policy ${tier}: a separate-person pass satisfies the gate`, ok.length === 0, ok);
    const same = V.validationMissing({ policy: rec, tier, version: ver, records: [REC({ validator_ref: AUTHOR })], ...at });
    check(`#527 policy ${tier}: author validating their own model is refused`, same.length > 0 && same.some((m) => /validator_is_author/.test(m)), same);
    const weak = V.validationMissing({ policy: rec, tier, version: ver, records: [REC({ independence: "second_role" })], ...at });
    check(`#527 policy ${tier}: a second-role-only review is refused`, weak.length > 0, weak);
    const none = V.validationMissing({ policy: rec, tier, version: ver, records: [], ...at });
    check(`#527 policy ${tier}: no validator → stays blocked`, none.some((m) => m.startsWith("validation_missing")), none);
  }
  const year = 365 * 86400000, from = Date.parse(REC().at), aged = (ms, extra) => ({ now: new Date(from + ms).toISOString(), records: [REC({ valid_until: undefined, ...extra })] });
  check("#527 policy: a validation counts for exactly 365 days at every tier, then is refused",
    TIERS.every((t) => rec.tiers[t].max_age_days === 365
      && V.validationMissing({ policy: rec, tier: t, version: ver, ...aged(year) }).length === 0
      && has(V.validationMissing({ policy: rec, tier: t, version: ver, ...aged(year + 1) }), "validation_too_old")));
  check("#527 policy: a later valid_until does not extend the 365 days",
    has(V.validationMissing({ policy: rec, tier: "tier_1", version: ver, ...aged(year + 1, { valid_until: new Date(from + 2 * year).toISOString() }) }), "validation_too_old"));
  check("#527 policy: every tier has the same rule", TIERS.every((t) => JSON.stringify(rec.tiers[t]) === JSON.stringify(rec.tiers.tier_1)));
  const noAge = { ...rec, tiers: Object.fromEntries(TIERS.map((t) => [t, { ...rec.tiers[t], max_age_days: null }])) };
  check("a policy with no review period refuses a record with no expiry of its own, rather than treating it as valid forever",
    TIERS.every((t) => has(V.validationMissing({ policy: noAge, tier: t, version: ver, records: [REC({ valid_until: undefined })], ...at }), "validation_expiry_unset")));
  check("#527 policy: the module enforces the recorded file", JSON.stringify(V.VALIDATION_POLICY) === JSON.stringify(rec));
  const decision = fs.readFileSync(path.join(root, "docs/models/validation-decision-527.md"), "utf8");
  check("#527 record: names option, reason, date, deciding role, definition, fallback, not-obtained evidence, #202",
    /separate person/i.test(decision) && /\*\*Reason\.\*\*/.test(decision) && decision.includes("2026-12-18") && /Deciding role: owner/.test(decision)
    && /## What "validated" means/.test(decision) && /stays unpublished/.test(decision) && /not obtained/i.test(decision) && decision.includes("#202"));
  check("#527 record: names no person (no email or @handle)", !/@[A-Za-z0-9_-]+|[\w.]+@[\w.]+/.test(decision));
}

// ── documentation ──────────────────────────────────────────────────────────
{
  const doc = fs.readFileSync(path.join(root, "docs/models/validation.md"), "utf8");
  check("validation.md names the fail-closed code and #527", doc.includes("validation_policy_unset") && doc.includes("#527"));
  check("validation.md says when promote() applies the gate", /governance cutover/.test(doc) && doc.includes("promote()") && !/not wired/i.test(doc));
  check("validation.md and the decision say an AI session is not a validator",
    [doc, fs.readFileSync(path.join(root, "docs/models/validation-decision-527.md"), "utf8")].every((d) => /AI session[^.]*(is not|cannot be)[^.]*validator/i.test(d)));
  // A role is not a person: no current page may offer a second role as the way to validate a model.
  const page = (f) => fs.readFileSync(path.join(root, "docs/models", f), "utf8");
  const rule = page("roles-and-people.md"), old = page("independent-validation.md");
  check("the older package is marked superseded before its interim rule, and points to the decision in force",
    old.indexOf("Superseded on 2026-12-23") > 0 && old.indexOf("Superseded on 2026-12-23") < old.indexOf("option 1 applies as the interim rule") && old.includes("validation-decision-527.md"));
  check("the card template uses the statement the code returns for a version without a validation",
    page("cards/_template.md").includes(`"${V.validationStatement({ policy: V.VALIDATION_POLICY, records: [], version_id: "x" })}"`) && !page("cards/_template.md").includes("Reviewed internally by a second role"));
  const cards = fs.readdirSync(path.join(root, "docs/models/cards"), { recursive: true }).filter((f) => f.endsWith(".md"));
  check("no model card presents a second role as a review of the model", cards.length > 10 && cards.every((f) => !/reviewed internally by a second role/i.test(page(`cards/${f}`))), cards.length);
  check("the rule page says a role is not a person, that an AI session is not a validator, and names no person",
    /A role is not a person/.test(rule) && /AI session is neither a person nor a validator/.test(rule) && !/@[A-Za-z0-9_-]+|[\w.]+@[\w.]+/.test(rule));
  check("validation.md lists every independence level", V.INDEPENDENCE_LEVELS.every((l) => doc.includes(`\`${l}\``)));
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
