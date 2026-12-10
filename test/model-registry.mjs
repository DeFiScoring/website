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
  transition, registerLegacyModels, resolveForEvaluation, listModelsPublic, getModelPublic,
  RegistryError, LOOKUP_TO_REASON,
} from "../worker/lib/model-registry.js";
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
