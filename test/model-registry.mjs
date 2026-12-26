/* Model registry (#176): schema constraints, lifecycle, hash, guard, legacy
 * registration and the public read model. Runs the real migrations on the
 * node:sqlite D1 shim. Standalone: `node test/model-registry.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  canonicalJson, paramsHash, parameterProblems, LEGACY_MODELS, registerFamily, registerVersion,
  transition, registerLegacyModels, resolveForEvaluation, listModelsPublic, getModelPublic, INTEGRITY_LOOKUP_STATUSES,
  RegistryError, LOOKUP_TO_REASON, ROLE_PATTERN, LIVE_LEGACY_FAMILIES,
} from "../worker/lib/model-registry.js";
import { LEGACY_PROTOCOL_MODEL } from "../worker/lib/legacy-additive.js";
import { migrationsWithout } from "./lib/migrations-without.mjs";
import { handleV1Models } from "../worker/handlers/v1/models.js";
import { SCORE_MODEL_VERSION, PILLAR_WEIGHTS, BANDS } from "../worker/lib/score.js";
import { REFERENCE_BANDS, REASON_CODES } from "../worker/lib/asset-bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function throwsCode(fn, code) {
  try { await fn(); return false; } catch (e) { return e.code === code || (code instanceof RegExp && code.test(e.message)); }
}

const db = new D1(path.join(root, "migrations"));
const T0 = "2026-12-09T00:00:00.000Z";

// ── 1. canonical JSON and hash ──────────────────────────────────────────────
check("canonical JSON sorts keys at every depth", canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }) === '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
check("key order does not change the hash", paramsHash({ a: 1, b: 2 }) === paramsHash({ b: 2, a: 1 }));
check("a changed value changes the hash", paramsHash({ a: 1 }) !== paramsHash({ a: 1.0001 }));
check("hash is 64 lowercase hex", /^[0-9a-f]{64}$/.test(paramsHash({})));
check("NaN refused", await throwsCode(() => canonicalJson({ a: NaN }), "non_finite_number"));
check("undefined value refused", await throwsCode(() => canonicalJson({ a: undefined }), "undefined_value"));

// ── 2. legacy registration ──────────────────────────────────────────────────
const ids = await registerLegacyModels(db, T0);
check("four legacy models registered", ids.length === 4, ids);
check("registration is idempotent", (await registerLegacyModels(db, T0)).length === 4 &&
  (await db.prepare("SELECT COUNT(*) n FROM model_versions").first("n")) === 4);
const wallet = LEGACY_MODELS.find((m) => m.family.family_id === "wallet-credit");
check("wallet 2026.11 parameter document reproduces PILLAR_WEIGHTS exactly",
  JSON.stringify(wallet.params.pillar_weights) === JSON.stringify(PILLAR_WEIGHTS));
check("wallet parameter document reproduces BANDS floors exactly",
  JSON.stringify(wallet.params.bands) === JSON.stringify(BANDS.map((b) => ({ key: b.key, floor: b.floor }))));
// #176: a missing class label never skips the class binding.
for (const cls of [null, undefined, ""]) {
  const r = await resolveForEvaluation(db, { version_id: "rwa-asset-heuristic@browser-2026", class_label: cls, subject_type: "asset" });
  check(`a class-bound version resolved for a subject with class ${JSON.stringify(cls)} → subject_mismatch, never found`, r.status === "subject_mismatch", r);
}
check("a class-bound version resolved for another class → subject_mismatch",
  (await resolveForEvaluation(db, { version_id: "rwa-asset-heuristic@browser-2026", class_label: "stablecoin", subject_type: "asset" })).status === "subject_mismatch");
check("parameter_hash_mismatch is an integrity status: withheld under a contract code and reported as an alert",
  INTEGRITY_LOOKUP_STATUSES.includes("parameter_hash_mismatch") && REASON_CODES.includes(LOOKUP_TO_REASON.parameter_hash_mismatch));

const walletActive = await resolveForEvaluation(db, { family_id: "wallet-credit", class_label: "_wallet", subject_type: "wallet" });
check("registry's active wallet version equals SCORE_MODEL_VERSION", walletActive.status === "found" && walletActive.version_id === `wallet-credit@${SCORE_MODEL_VERSION}`, walletActive);
const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
check("methodology.md states the registry's active wallet version", meth.includes("currently `" + walletActive.version_id.split("@")[1] + "`"));
check("stored wallet params round-trip to the in-code constants",
  canonicalJson(walletActive.params.pillar_weights) === canonicalJson(PILLAR_WEIGHTS));
const rwa = await resolveForEvaluation(db, { version_id: "rwa-asset-heuristic@browser-2026", class_label: "rwa", subject_type: "asset" });
check("RWA heuristic is registered retired", rwa.status === "found" && rwa.state === "retired", rwa);
check("no active version for RWA class in the heuristic family",
  (await resolveForEvaluation(db, { family_id: "rwa-asset-heuristic", class_label: "rwa", subject_type: "asset" })).status === "no_active_version");

// ── 3. fixtures from the issue ──────────────────────────────────────────────
const classParams = (over = {}) => ({
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D",
  severity_scale: { min: 0, max: 100 }, bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 2,
  dimensions: { required: ["liquidity", "concentration"], optional: [] },
  aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: null, min_coverage: null, min_sources: null, max_input_age_days: null, min_history_days: null, effective_from: null },
  ...over,
});
await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic test family", outside_gate: 0 }, T0);
const v1 = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams(), author_role: "risk_research" }, T0);
const v2 = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.1.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 3 }), author_role: "risk_research" }, T0);
check("two versions of one family registered with different hashes", v1.params_hash !== v2.params_hash);

const passGate = async () => [];
const actor = { actor_role: "model_owner", reason: "fixture", at: T0, gate: passGate };
check("gated family cannot skip from draft to active",
  await throwsCode(() => transition(db, v1.version_id, "active", actor), "transition_not_allowed"));
check("gated promotion without a gate evaluation is refused",
  await throwsCode(async () => { await transition(db, v1.version_id, "shadow", actor); await transition(db, v1.version_id, "canary", { ...actor, gate: undefined }); }, "gate_not_passed"));
check("gate listing a missing artifact refuses promotion with that name", await (async () => {
  try { await transition(db, v1.version_id, "canary", { ...actor, gate: async () => ["exclusions"] }); return false; }
  catch (e) { return e.code === "gate_not_passed" && e.message.includes("exclusions"); }
})());
// A second version of a family is a *change* (#185, migration 0025): it needs a
// review, a shadow run, a canary plan and a promotion record before the
// registry lets it move. These checks are about the registry, so the records are minimal.
async function changeRecords(d, version_id, previous_version_id) {
  const run = (sql, ...b) => d.prepare(sql).bind(...b).run();
  await run("INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at) VALUES (?,?,?,?,?,?,?,?,?)",
    version_id, previous_version_id, "[]", "docs/models/cards/stablecoin.md", "0".repeat(64), "approved", "model_reviewer", "fixture", T0);
  await run("INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES (?,?,?,?,?,?,?,?)",
    version_id, previous_version_id, "[]", 1, "pending", "{}", "0".repeat(64), T0);
  await run("INSERT INTO model_canary_plans (version_id, selection_rule, subjects_json, entry_criteria_json, exit_criteria_json, guardrails_json, actor_role, at) VALUES (?,?,?,?,?,?,?,?)",
    version_id, "fixture", "[]", "{}", "{}", "{}", "model_owner", T0);
  await run("INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES (?,?,?,?,?)",
    version_id, previous_version_id, "{}", "model_owner", T0);
}
await transition(db, v1.version_id, "canary", actor);
await transition(db, v1.version_id, "active", actor);
await changeRecords(db, v2.version_id, v1.version_id);
for (const s of ["shadow", "canary"]) await transition(db, v2.version_id, s, actor);
check("activating a second version without retiring the first is refused (library)",
  await throwsCode(() => transition(db, v2.version_id, "active", actor), "active_exists"));
// …and by the schema itself, bypassing the library:
let schemaRefused = false;
try {
  await db.prepare("INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)")
    .bind(v2.version_id, "canary", "active", "x", "bypass", T0).run();
  await db.prepare("UPDATE model_versions SET state='active' WHERE version_id=?").bind(v2.version_id).run();
} catch (e) { schemaRefused = /UNIQUE constraint failed/.test(e.message); }
check("a second active per (family, class) is refused by constraint, not convention", schemaRefused);
// The raw transition row from the bypass attempt above was inserted before the
// UPDATE failed (no transaction in the shim); clean state requires a new DB for later checks.
const db2 = new D1(path.join(root, "migrations"));
await registerFamily(db2, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T0);
const a = await registerVersion(db2, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams(), author_role: "risk_research" }, T0);
const b = await registerVersion(db2, { family_id: "stablecoin-risk", version: "1.1.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 3 }), author_role: "risk_research" }, T0);
for (const s of ["shadow", "canary", "active"]) await transition(db2, a.version_id, s, actor);
await changeRecords(db2, b.version_id, a.version_id);
for (const s of ["shadow", "canary"]) await transition(db2, b.version_id, s, actor);
await transition(db2, a.version_id, "retired", { ...actor, reason: "superseded by 1.1.0" });
await transition(db2, b.version_id, "active", actor);
check("after retiring the first, the second activates",
  (await resolveForEvaluation(db2, { family_id: "stablecoin-risk", class_label: "stablecoin", subject_type: "asset" })).version_id === b.version_id);
await transition(db2, b.version_id, "rolled_back", { ...actor, reason: "canary defect" });
check("rolling back leaves the family with no active version → abstain",
  (await resolveForEvaluation(db2, { family_id: "stablecoin-risk", class_label: "stablecoin", subject_type: "asset" })).status === "no_active_version");
check("retired and rolled_back are terminal",
  await throwsCode(() => transition(db2, a.version_id, "active", actor), "transition_not_allowed") &&
  await throwsCode(() => transition(db2, b.version_id, "canary", actor), "transition_not_allowed"));

const mismatch = await resolveForEvaluation(db, { family_id: "wallet-credit", class_label: "_wallet", subject_type: "asset" });
check("a wallet model applied to an asset subject → subject_mismatch", mismatch.status === "subject_mismatch", mismatch);
check("subject_mismatch maps to the #178 reason subject_model_mismatch",
  LOOKUP_TO_REASON.subject_mismatch === "subject_model_mismatch" && Object.values(LOOKUP_TO_REASON).every((c) => REASON_CODES.includes(c)));

// Parameter document edited after registration: the trigger refuses the edit…
let editRefused = false;
try { await db.prepare("UPDATE model_versions SET params_json = ? WHERE version_id = ?").bind('{"quantity":"risk_severity"}', v1.version_id).run(); }
catch (e) { editRefused = /immutable/.test(e.message); }
check("editing a registered parameter document is refused by trigger", editRefused);
// …and if it happens anyway (out-of-band write with triggers dropped), evaluation refuses.
db.db.exec("DROP TRIGGER model_versions_params_immutable");
db.db.prepare("UPDATE model_versions SET params_json = ? WHERE version_id = ?").run(canonicalJson(classParams({ hysteresis: 9 })), v1.version_id);
const tampered = await resolveForEvaluation(db, { family_id: "stablecoin-risk", class_label: "stablecoin", subject_type: "asset" });
check("a parameter document edited after registration → parameter_hash_mismatch", tampered.status === "parameter_hash_mismatch", tampered);
check("a family with no active version → no_active_version",
  (await resolveForEvaluation(db, { family_id: "nft-risk", class_label: "nft_collection", subject_type: "asset" })).status === "no_active_version");
check("an unknown version id → unknown_version",
  (await resolveForEvaluation(db, { version_id: "nope@0", class_label: "x", subject_type: "asset" })).status === "unknown_version");

// ── 4. append-only and immutability ─────────────────────────────────────────
let updT = false, delT = false, delV = false, insActive = false, stateJump = false;
try { await db2.prepare("UPDATE model_transitions SET reason='x'").run(); } catch (e) { updT = /append-only/.test(e.message); }
try { await db2.prepare("DELETE FROM model_transitions").run(); } catch (e) { delT = /append-only/.test(e.message); }
try { await db2.prepare("DELETE FROM model_versions").run(); } catch (e) { delV = /never deleted/.test(e.message); }
try {
  await db2.prepare("INSERT INTO model_versions (version_id,family_id,version,class_label,subject_types,quantity,params_json,params_hash,author_role,state,created_at) VALUES ('stablecoin-risk@9','stablecoin-risk','9','stablecoin','[\"asset\"]','risk_severity','{}',?, 'x','active',?)")
    .bind("0".repeat(64), T0).run();
} catch (e) { insActive = /register as draft/.test(e.message); }
const c = await registerVersion(db2, { family_id: "stablecoin-risk", version: "2.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 4 }), author_role: "risk_research" }, T0);
try { await db2.prepare("UPDATE model_versions SET state='active' WHERE version_id=?").bind(c.version_id).run(); } catch (e) { stateJump = /through a model_transitions row/.test(e.message); }
check("transitions cannot be updated", updT);
check("transitions cannot be deleted", delT);
check("versions cannot be deleted", delV);
check("versions cannot be inserted in a non-draft state", insActive);
check("a version's state cannot change without a transition row", stateJump);
let badEdge = false;
try { await db2.prepare("INSERT INTO model_transitions (version_id,from_state,to_state,actor_role,reason,at) VALUES (?,?,?,?,?,?)").bind(c.version_id, "draft", "active", "x", "skip", T0).run(); }
catch (e) { badEdge = /not an allowed transition/.test(e.message); }
check("the schema refuses a disallowed edge for a gated family", badEdge);
const lib = await import("../worker/lib/model-registry.js");
check("the library exposes no update or delete of transitions or parameters",
  !Object.keys(lib).some((k) => /update|delete|edit|remove|amend/i.test(k)), Object.keys(lib));

// ── 5. registration validation ──────────────────────────────────────────────
check("a gated severity model without a horizon is refused",
  parameterProblems(classParams({ horizon: null }), { quantity: "risk_severity" }).includes("horizon_missing"));
check("a gated severity model with the legacy direction is refused",
  parameterProblems(classParams({ direction: "higher_is_safer" }), { quantity: "risk_severity" }).includes("direction_missing"));
check("a gated severity model with an absent onboarding key is refused",
  parameterProblems(classParams({ onboarding: { min_coverage: null } }), { quantity: "risk_severity" }).some((p) => p.startsWith("onboarding_key_missing")));
check("unset (null) onboarding thresholds are allowed at registration",
  parameterProblems(classParams(), { quantity: "risk_severity" }).length === 0, parameterProblems(classParams(), { quantity: "risk_severity" }));
{
  const wm = (agg, dims) => classParams({ aggregation: agg, ...(dims ? { dimensions: dims } : {}) });
  const req = classParams().dimensions.required;
  const weights = Object.fromEntries(req.map((k) => [k, 1]));
  check("#525 wiring: a weighted_mean document without non_compensating is refused at registration",
    parameterProblems(wm({ method: "weighted_mean", weights }), { quantity: "risk_severity" }).includes("aggregation_non_compensating_undeclared") &&
    await throwsCode(() => registerVersion(db2, { family_id: "stablecoin-risk", version: "5.0.0", class_label: "stablecoin", subject_types: ["asset"],
      params: wm({ method: "weighted_mean", weights }), author_role: "risk_research" }), "invalid_parameters"));
  check("#525 wiring: a weighted_mean document that declares its non-compensating dimensions registers",
    parameterProblems(wm({ method: "weighted_mean", weights, non_compensating: [req[0]] }), { quantity: "risk_severity" }).length === 0 &&
    !!(await registerVersion(db2, { family_id: "stablecoin-risk", version: "5.0.1", class_label: "stablecoin", subject_types: ["asset"],
      params: wm({ method: "weighted_mean", weights, non_compensating: [req[0]] }), author_role: "risk_research" }, T0)).version_id);
  check("#186 wiring: a standalone dimension that is not declared is refused at registration",
    parameterProblems(wm(classParams().aggregation, { ...classParams().dimensions, standalone: ["not_a_dimension"] }), { quantity: "risk_severity" }).includes("dimensions_standalone_unknown:not_a_dimension"));
  check("#525 wiring: legacy (outside-gate) documents are not checked for aggregation",
    parameterProblems({ quantity: "risk_severity", aggregation: { method: "weighted_mean" } }, { quantity: "risk_severity", outside_gate: 1 }).length === 0);
}
check("a wallet-creditworthiness family cannot register an asset version",
  await throwsCode(() => registerVersion(db, { family_id: "wallet-credit", version: "x", class_label: "_wallet", subject_types: ["asset"], params: { quantity: "wallet_creditworthiness" }, author_role: "r" }), "quantity_not_defined_for_subject"));
check("params quantity must match the family",
  await throwsCode(() => registerVersion(db2, { family_id: "stablecoin-risk", version: "4", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ quantity: "market_size" }), author_role: "r" }), "invalid_parameters"));

// ── 6. public read model ────────────────────────────────────────────────────
const pub = await listModelsPublic(db);
check("GET /api/v1/models read model lists every version", pub.length === 6, pub.map((m) => m.version_id));
const text = JSON.stringify(pub) + JSON.stringify(await getModelPublic(db, walletActive.version_id));
check("public models carry no personal names, emails, secrets or hostnames",
  !/@[a-z0-9-]+\.[a-z]{2,}|https?:\/\/|api[_-]?key|secret|token|password|\.internal|localhost/i.test(text.replace(/"version_id":"[^"]+"/g, "")),
  text.match(/@[a-z0-9-]+\.[a-z]{2,}|https?:\/\/|secret|token/i)?.[0]);
check("public models expose roles, not author fields", !/author_role|reviewer_role/.test(text));
const wpub = pub.find((m) => m.version_id === walletActive.version_id);
check("public wallet entry shows state, hash, legacy flag and effective-from",
  wpub.state === "active" && wpub.params_hash.length === 64 && wpub.legacy === true && wpub.effective.from === T0, wpub);
const detail = await getModelPublic(db, walletActive.version_id);
check("model detail carries its params and its transition history",
  detail.params.pillar_weights && detail.transitions.length === 1 && detail.transitions[0].to_state === "active");

check("legacy models withhold under their own rules: no asset abstention contract is attached to them",
  (await Promise.all(pub.filter((m) => m.legacy).map((m) => getModelPublic(db, m.version_id)))).every((m) => !("abstention_contract" in m)));

// ── 7. wallet parity, non-circular (#176) ───────────────────────────────────
// Three independent copies: this frozen literal, the registry's literal document
// (model-registry.js does not import score.js), and the constants score.js exports.
// A change to any one of them fails here; a deliberate model change bumps
// SCORE_MODEL_VERSION and registers a new version instead of editing these.
const FROZEN_WALLET_2026_11 = Object.freeze({
  version: "2026.11",
  pillar_weights: { loan_reliability: 0.35, portfolio_health: 0.25, liquidity_provision: 0.15, governance: 0.10, account_age: 0.15 },
  floors: { excellent: 720, good: 660, fair: 580, poor: 300 },
  params_hash: "c38944bfc3347b662b7fbda91893d0bfdb828e412a2976beb02436a0bf07e96e",
});
const regSrc = fs.readFileSync(path.join(root, "worker/lib/model-registry.js"), "utf8");
check("parity is non-circular: the registry module does not import score.js", !/from\s+['"]\.\/score\.js['"]/.test(regSrc));
const floorsOf = (bands) => Object.fromEntries(bands.map((b) => [b.key, b.floor]));
check("registry wallet document = frozen literal (weights)", canonicalJson(wallet.params.pillar_weights) === canonicalJson(FROZEN_WALLET_2026_11.pillar_weights), wallet.params.pillar_weights);
check("registry wallet document = frozen literal (band floors, in order)", canonicalJson(wallet.params.bands) === canonicalJson(Object.entries(FROZEN_WALLET_2026_11.floors).map(([key, floor]) => ({ key, floor }))), wallet.params.bands);
check("score.js PILLAR_WEIGHTS = frozen literal (S04 constants, read-only)", canonicalJson(PILLAR_WEIGHTS) === canonicalJson(FROZEN_WALLET_2026_11.pillar_weights), PILLAR_WEIGHTS);
check("score.js BANDS floors = frozen literal, same order", canonicalJson(BANDS.map((b) => [b.key, b.floor])) === canonicalJson(Object.entries(FROZEN_WALLET_2026_11.floors)), BANDS);
check("weights sum to 1 in both copies", Math.abs(Object.values(PILLAR_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-12 && Math.abs(Object.values(wallet.params.pillar_weights).reduce((a, b) => a + b, 0) - 1) < 1e-12);
check("registry wallet version = frozen version = SCORE_MODEL_VERSION", wallet.version === FROZEN_WALLET_2026_11.version && SCORE_MODEL_VERSION === FROZEN_WALLET_2026_11.version, [wallet.version, SCORE_MODEL_VERSION]);
check("registered wallet parameter hash is pinned", paramsHash(wallet.params) === FROZEN_WALLET_2026_11.params_hash && walletActive.params_hash === FROZEN_WALLET_2026_11.params_hash, paramsHash(wallet.params));
{
  // The comparison is sensitive: a one-step change on either side is caught.
  const bumped = { ...PILLAR_WEIGHTS, governance: 0.11 };
  check("a changed weight on either side would fail the parity comparison",
    canonicalJson(bumped) !== canonicalJson(FROZEN_WALLET_2026_11.pillar_weights) && paramsHash({ ...wallet.params, pillar_weights: bumped }) !== FROZEN_WALLET_2026_11.params_hash);
}
// Protocol legacy model: the S04 additive adapter names a registered version, and the
// router's inline composite states the registered weights (read as text, no edit).
const protocol = LEGACY_MODELS.find((m) => m.family.family_id === "protocol-safety");
check("LEGACY_PROTOCOL_MODEL (legacy-additive.js) names a version registerLegacyModels registers, active",
  ids.includes(`${LEGACY_PROTOCOL_MODEL.family_id}@${LEGACY_PROTOCOL_MODEL.version}`) &&
  (await resolveForEvaluation(db, { family_id: LEGACY_PROTOCOL_MODEL.family_id, class_label: "_protocol", subject_type: "protocol" })).version_id === `${LEGACY_PROTOCOL_MODEL.family_id}@${LEGACY_PROTOCOL_MODEL.version}`, LEGACY_PROTOCOL_MODEL);
const pw = protocol.params.pillar_weights;
const scoreSrc = fs.readFileSync(path.join(root, "worker/handlers/protocol-score.js"), "utf8");
check("worker/handlers/protocol-score.js states the registered protocol composite weights", scoreSrc.includes(`S = ${pw.trust}*Trust + ${pw.liveness}*Liveness + ${pw.security}*Security`), pw);

// ── 8. version uniqueness and format ───────────────────────────────────────
const db3 = new D1(path.join(root, "migrations"));
await registerLegacyModels(db3, T0);
await registerFamily(db3, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T0);
const s1 = await registerVersion(db3, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams(), author_role: "risk_research" }, T0);
check("a duplicate (family, version) is refused by the library (version_exists)",
  await throwsCode(() => registerVersion(db3, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 5 }), author_role: "risk_research" }, T0), "version_exists"));
let uniq = null;
try {
  db3.db.prepare("INSERT INTO model_versions (version_id,family_id,version,class_label,subject_types,quantity,params_json,params_hash,author_role,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,'draft',?)")
    .run(s1.version_id, "stablecoin-risk", "1.0.0", "stablecoin", '["asset"]', "risk_severity", "{}", "0".repeat(64), "risk_research", T0);
} catch (e) { uniq = e.message; }
check("…and by the schema (UNIQUE), bypassing the library", /UNIQUE constraint failed/.test(uniq || ""), uniq);
check("a gated version must be a semantic version", await throwsCode(() => registerVersion(db3, { family_id: "stablecoin-risk", version: "v2", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 5 }), author_role: "risk_research" }, T0), "bad_version"));
check("a legacy label with '@' or spaces is refused", await throwsCode(() => registerVersion(db3, { family_id: "wallet-credit", version: "2027 01", class_label: "_wallet", subject_types: ["wallet"], params: { ...wallet.params, note: "x" }, author_role: "maintainer" }, T0), "bad_version"));
check("a gated version with byte-identical parameters is refused (duplicate_parameters)",
  await throwsCode(() => registerVersion(db3, { family_id: "stablecoin-risk", version: "1.0.1", class_label: "stablecoin", subject_types: ["asset"], params: classParams(), author_role: "risk_research" }, T0), "duplicate_parameters"));
check("a live legacy version repeating the wallet document without a code revision is refused (probe: wallet-credit@2026.12)",
  await throwsCode(() => registerVersion(db3, { family_id: "wallet-credit", version: "2026.12", class_label: "_wallet", subject_types: ["wallet"], params: wallet.params, author_role: "maintainer" }, T0), "duplicate_parameters"));
const sameDocNewCode = await registerVersion(db3, { family_id: "wallet-credit", version: "2026.12", class_label: "_wallet", subject_types: ["wallet"], params: wallet.params, author_role: "maintainer", code_revision: "fixture-rev-2" }, T0);
check("…but allowed when it names a different code revision (legacy documents describe code)", sameDocNewCode.params_hash === FROZEN_WALLET_2026_11.params_hash);

// ── 9. attributable, role-only actors ─────────────────────────────────────
check("a personal name and email as actor is refused (bad_role)",
  await throwsCode(() => transition(db3, s1.version_id, "shadow", { actor_role: "Jane Doe jane@example.com", reason: "probe", at: T0 }), "bad_role"));
check("a personal name as author is refused", await throwsCode(() => registerVersion(db3, { family_id: "stablecoin-risk", version: "3.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 6 }), author_role: "Jane Doe" }, T0), "bad_role"));
check("a reviewer role must also be a role name", await throwsCode(() => registerVersion(db3, { family_id: "stablecoin-risk", version: "3.0.0", class_label: "stablecoin", subject_types: ["asset"], params: classParams({ hysteresis: 6 }), author_role: "risk_research", reviewer_role: "jane@example.com" }, T0), "bad_role"));
check("a public reason with an email is refused", await throwsCode(() => transition(db3, s1.version_id, "shadow", { actor_role: "model_owner", reason: "ask jane@example.com", at: T0 }), "reason_contains_contact"));
for (const [what, reason, code] of [["a key", "checked with sk_live_abcdefghijk1234567890", "reason_contains_credential"], ["an internal host", "checked on test-host.local", "reason_contains_internal_host"],
  ["an address", "checked on 10.0.0.12", "reason_contains_internal_host"], ["localhost", "checked on localhost", "reason_contains_internal_host"]]) {
  const got = await throwsCode(() => transition(db3, s1.version_id, "shadow", { actor_role: "model_owner", reason, at: T0 }), code);
  check(`a public reason with ${what} is refused`, got);
}
check("a public reason with a link is refused", await throwsCode(() => transition(db3, s1.version_id, "shadow", { actor_role: "model_owner", reason: "see https://internal.example/x", at: T0 }), "reason_contains_contact"));
check("a reason naming a version id is not mistaken for an email", (await transition(db3, s1.version_id, "shadow", { actor_role: "model_owner", reason: `fixture; replaces nothing (${s1.version_id})`, at: T0 })).to === "shadow");
check("no transition row was written by a refused attempt", db3.db.prepare("SELECT COUNT(*) n FROM model_transitions WHERE version_id = ?").get(s1.version_id).n === 1);
const allTr = [...(await listModelsPublic(db3))];
let rolesOk = true;
for (const m of allTr) for (const t of (await getModelPublic(db3, m.version_id)).transitions) if (!ROLE_PATTERN.test(t.actor_role) || /@|\s/.test(t.actor_role)) rolesOk = false;
check("every public transition names a role (lowercase slug, no '@', no spaces)", rolesOk);

// ── 10. a live legacy family cannot skip change control (#185 probe) ────────
check("the live legacy families are the active legacy entries", JSON.stringify([...LIVE_LEGACY_FAMILIES].sort()) === JSON.stringify(["protocol-safety", "wallet-credit", "wallet-health-legacy"]), LIVE_LEGACY_FAMILIES);
const w27 = await registerVersion(db3, { family_id: "wallet-credit", version: "2027.01", class_label: "_wallet", subject_types: ["wallet"], params: { ...wallet.params, source: "fixture change" }, author_role: "maintainer" }, T0);
await transition(db3, `wallet-credit@${SCORE_MODEL_VERSION}`, "retired", { actor_role: "model_owner", reason: "probe: make room", at: T0 });
check("probe case: wallet-credit@2027.01 cannot go draft → active after 2026.11 was active (change_control_required)",
  await throwsCode(() => transition(db3, w27.version_id, "active", { actor_role: "model_owner", reason: "probe", at: T0 }), "change_control_required"));
check("…nor draft → shadow without an approved review",
  await throwsCode(() => transition(db3, w27.version_id, "shadow", { actor_role: "model_owner", reason: "probe", at: T0 }), "change_control_required"));
check("the refused legacy change left the family with no active wallet version (abstain, not a silent switch)",
  (await resolveForEvaluation(db3, { family_id: "wallet-credit", class_label: "_wallet", subject_type: "wallet" })).status === "no_active_version");
{
  // Same probe against the schema guard (migration 0046), raw SQL.
  let before = null, after = null;
  const raw = (d) => { try { d.db.prepare("INSERT INTO model_transitions (version_id,from_state,to_state,actor_role,reason,at) VALUES (?,?,?,?,?,?)").run(w27.version_id, "draft", "active", "migration", "raw bypass", T0); return "accepted"; } catch (e) { return e.message; } };
  const d4 = new D1(migrationsWithout(root, "0046_model_transition_guards.sql"));
  await registerLegacyModels(d4, T0);
  await registerVersion(d4, { family_id: "wallet-credit", version: "2027.01", class_label: "_wallet", subject_types: ["wallet"], params: { ...wallet.params, source: "fixture change" }, author_role: "maintainer" }, T0);
  d4.db.exec(`INSERT INTO model_transitions (version_id,from_state,to_state,actor_role,reason,at) VALUES ('wallet-credit@2026.11','active','retired','model_owner','probe','${T0}'); UPDATE model_versions SET state='retired' WHERE version_id='wallet-credit@2026.11';`);
  before = raw(d4);
  const d5 = new D1(path.join(root, "migrations"));
  await registerLegacyModels(d5, T0);
  check("schema guard (0046): the first legacy registration still goes draft → active", (await resolveForEvaluation(d5, { family_id: "wallet-credit", class_label: "_wallet", subject_type: "wallet" })).status === "found");
  await registerVersion(d5, { family_id: "wallet-credit", version: "2027.01", class_label: "_wallet", subject_types: ["wallet"], params: { ...wallet.params, source: "fixture change" }, author_role: "maintainer" }, T0);
  d5.db.exec(`INSERT INTO model_transitions (version_id,from_state,to_state,actor_role,reason,at) VALUES ('wallet-credit@2026.11','active','retired','model_owner','probe','${T0}'); UPDATE model_versions SET state='retired' WHERE version_id='wallet-credit@2026.11';`);
  after = raw(d5);
  check("without 0046 a raw legacy draft → active is accepted (the gap it closes)", before === "accepted", before);
  check("with 0046 the same raw insert is refused by the database", /not an allowed transition/.test(after || ""), after);
}

// ── 11. GET /api/v1/models handler (module only; V1_ROUTES entry requested from S03) ──
const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const call = async (url, env = { HEALTH_DB: db }) => {
  const res = await handleV1Models(new Request("https://defiscoring.test" + url), env, { now: () => NOW });
  if (!res) return null;
  const text = await res.text();
  return { status: res.status, headers: Object.fromEntries(["content-type", "cache-control", "etag"].map((h) => [h, res.headers.get(h)])), text, body: JSON.parse(text) };
};
const wid = encodeURIComponent(walletActive.version_id);
const pages = {
  "models-list": await call("/api/v1/models"),
  "model-detail": await call(`/api/v1/models/${wid}`),
  "model-transitions": await call(`/api/v1/models/${wid}/transitions`),
  "model-changelog-empty": await call("/api/v1/models/changelog?family=wallet-credit"),
  "model-unknown": await call("/api/v1/models/nope%401.0.0"),
  "model-bad-id": await call("/api/v1/models/not-an-id"),
  "models-unavailable": await call("/api/v1/models", {}),
};
check("the handler leaves other paths alone (null)", (await call("/api/v1/modelsx")) === null && (await call("/api/v1/assets")) === null);
check("list: typed envelope with every registered version", pages["models-list"].status === 200 && pages["models-list"].body.data.length === pub.length && pages["models-list"].body.status === "populated");
check("detail: version, state, hash, card link and effective dates", (() => { const d = pages["model-detail"].body.data;
  return pages["model-detail"].status === 200 && d.version_id === walletActive.version_id && d.state === "active" && d.params_hash === FROZEN_WALLET_2026_11.params_hash && "card_ref" in d && d.effective.from === T0; })(), pages["model-detail"].body);
check("transitions: roles, reasons and times", pages["model-transitions"].status === 200 && pages["model-transitions"].body.data.every((t) => ROLE_PATTERN.test(t.actor_role) && t.reason && t.at));
check("changelog without promotions is none-yet, not an error", pages["model-changelog-empty"].status === 200 && pages["model-changelog-empty"].body.status === "none-yet");
check("typed errors: unknown id 404, malformed id 400, no database 503",
  pages["model-unknown"].status === 404 && pages["model-unknown"].body.data.error.code === "not_found" &&
  pages["model-bad-id"].status === 400 && pages["model-bad-id"].body.data.error.code === "invalid_id" &&
  pages["models-unavailable"].status === 503 && pages["models-unavailable"].headers["cache-control"] === "no-store");
check("writes are refused", (await handleV1Models(new Request("https://defiscoring.test/api/v1/models", { method: "POST" }), { HEALTH_DB: db })).status === 405);
const routeText = Object.values(pages).map((p) => p.text).join("\n").replace(/"version_id":"[^"]+"|"previous_version_id":"[^"]+"|\/api\/v1\/models\/[^"]+/g, "");
check("route output carries no emails, URLs with hosts, hostnames, secrets, author/reviewer fields or code revisions",
  !/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}|https?:\/\/|\.internal|localhost|api[_-]?key|secret|password|author_role|reviewer_role|code_revision/i.test(routeText),
  routeText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}|https?:\/\/|\.internal|localhost|api[_-]?key|secret|password|author_role|reviewer_role|code_revision/i)?.[0]);
// Pinned payloads (for S03's v1-payloads once routed). UPDATE_MODEL_PAYLOADS=1 rewrites the file.
const PAY = path.join(root, "test/fixtures/models/v1-models-payloads.json");
const pinnedNow = Object.fromEntries(Object.entries(pages).map(([k, p]) => [k, { status: p.status, headers: p.headers, body: p.body }]));
if (process.env.UPDATE_MODEL_PAYLOADS) fs.writeFileSync(PAY, JSON.stringify(pinnedNow, null, 2) + "\n");
check("pinned /api/v1/models payloads are unchanged", fs.existsSync(PAY) && JSON.stringify(JSON.parse(fs.readFileSync(PAY, "utf8"))) === JSON.stringify(pinnedNow));

// ── 11. every later step of a live legacy change needs its record (#185) ─────
{
  const d = new D1(path.join(root, "migrations"));
  await registerLegacyModels(d, T0);
  const active = (await d.prepare("SELECT version_id FROM model_versions WHERE family_id = 'wallet-credit' AND state = 'active'").first()).version_id;
  const draft = async (version) => (await registerVersion(d, { family_id: "wallet-credit", version, class_label: "_wallet", subject_types: ["wallet"], author_role: "model_owner", code_revision: `synthetic-${version}`, params: wallet.params }, T0)).version_id;
  const go = async (id, to) => { try { await transition(d, id, to, { actor_role: "model_owner", reason: "synthetic step", at: T0 }); return to; } catch (e) { return `${e.code}: ${e.message}`; } };
  const put = (sql, ...a) => d.prepare(sql).bind(...a).run();
  const review = (id, decision) => put("INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at) VALUES (?,?,'[]','card',?,?,'risk_reviewer','synthetic',?)", id, active, "a".repeat(64), decision, T0);
  const shadow = (id) => put("INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES (?,?,'[]',1,'pending','{}',?,?)", id, active, "b".repeat(64), T0);
  const plan = (id) => put("INSERT INTO model_canary_plans (version_id, selection_rule, subjects_json, entry_criteria_json, exit_criteria_json, guardrails_json, actor_role, at) VALUES (?,'synthetic','[]','{}','{}','{}','model_owner',?)", id, T0);
  const promotion = (id) => put("INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES (?,?,'{}','model_owner',?)", id, active, T0);
  const halt = (id) => put("INSERT INTO model_guardrail_events (version_id, stage, metric, observed, limit_value, at) VALUES (?,'canary','band_change_share',1,0.5,?)", id, T0);
  const refused = (r, what) => r.startsWith("change_control_required") && r.includes(what);
  const [a, b] = [await draft("2027.02"), await draft("2027.03")];

  await review(a, "approved"); await review(a, "rejected");
  check("legacy change: shadow needs the latest review to approve it", refused(await go(a, "shadow"), "approved review"));
  await review(a, "approved");
  check("…and passes with it", (await go(a, "shadow")) === "shadow");
  const none = await go(a, "canary"); await shadow(a); const runOnly = await go(a, "canary");
  await review(b, "approved"); await go(b, "shadow"); await plan(b); const planOnly = await go(b, "canary");
  check("legacy change: canary needs both the shadow run and the canary plan", [none, runOnly, planOnly].every((r) => refused(r, "shadow run and canary plan")), [none, runOnly, planOnly]);
  await plan(a); await shadow(b);
  check("…and passes with both", (await go(a, "canary")) === "canary" && (await go(b, "canary")) === "canary");
  const noPromotion = await go(a, "active"); await promotion(b); await halt(b); const halted = await go(b, "active");
  check("legacy change: active needs a promotion record, and none after a guardrail halt", [noPromotion, halted].every((r) => refused(r, "promotion record and no guardrail halt")), [noPromotion, halted]);
  await promotion(a); const beside = await go(a, "active");
  check("…and never a second active version beside the first", beside.startsWith("active_exists"), beside);
  await go(active, "retired");
  check("…and passes once the replaced version is retired", (await go(a, "active")) === "active");
  const miss = async (o) => { try { await transition(d, b, "rolled_back", { at: T0, ...o }); return null; } catch (e) { return e.code; } };
  check("a transition needs a role and a reason, not one of them", (await miss({ actor_role: "model_owner" })) === "actor_and_reason_required" && (await miss({ reason: "synthetic" })) === "actor_and_reason_required");
  check("a transition's reason is text", (await miss({ actor_role: "model_owner", reason: 5 })) === "actor_and_reason_required");
  const kept = await d.prepare("SELECT code_revision, reviewer_role FROM model_versions WHERE version_id = ?").bind(a).first();
  check("the code revision is stored as given, and a reviewer nobody named stays empty", kept.code_revision === "synthetic-2027.02" && kept.reviewer_role === null, kept);
  check("a version must state what kind of subject it rates", await throwsCode(() => registerVersion(d, { family_id: "wallet-credit", version: "2027.04", class_label: "_wallet", subject_types: [], author_role: "model_owner", code_revision: "synthetic-2027.04", params: wallet.params }, T0), /subject/));
  const until = (await getModelPublic(d, active)).effective;
  check("a replaced version states until when it was in force; the active one has no end", until.until === T0 && (await getModelPublic(d, a)).effective.until === null, until);
  const doc = (o) => parameterProblems({ quantity: "risk_severity", ...o }, { quantity: "risk_severity", outside_gate: 0 });
  check("a missing or negative hysteresis is named", [undefined, "2", -1].every((h) => doc({ hysteresis: h }).includes("hysteresis_missing")) && !doc({ hysteresis: 0 }).includes("hysteresis_missing"));
  check("parameters that are no object are one named problem", [null, "x", []].every((x) => parameterProblems(x, { quantity: "risk_severity", outside_gate: 0 }).join() === "params_not_object") && doc({}).includes("aggregation_missing"));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
