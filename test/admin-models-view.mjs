// Read-only model validation and promotion view (#244 section 2).
// Real migrations on the node:sqlite D1 shim; the real registry, gate and
// change-control libraries; synthetic models only; offline.
//   node test/admin-models-view.mjs
//
// Fixtures: v1 active through the readiness gate; v2 a reviewed change that is
// promoted and then rolled back (v1 restored); v3 a change in canary whose
// gate fails after a broken artifact is recorded, with a pending validation
// report; the legacy registrations (outside the gate).
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { findOrCreateUser, createSession, signSessionToken, buildSessionCookie } from "../worker/lib/auth.js";
import { MATRIX, ROLES, authorize } from "../worker/lib/permissions.js";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, gateMissing, ARTIFACTS } from "../worker/lib/class-gate.js";
import { reviewChange, startCanary, promote, rollback, ChangeControlError } from "../worker/lib/model-change.js";
import { PARAMS, GATE_ARTIFACTS, SUBJECTS } from "./fixtures/snapshot-cohort-25.mjs";
import { handleAdminModelsRead, modelsReadModel, promotionBlockers, READ_ACTION } from "../worker/handlers/admin/models-read.js";
import { renderModels, BLOCKER_LABEL } from "../assets/js/admin-models-view.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }

const CONTROL = /<\s*(button|form|input|select|textarea)\b|\bon[a-z]+\s*=|javascript:/i;
const ORIGIN = "https://defiscoring.com";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, 1 + d, h)).toISOString();
const FAM = "stablecoin-risk", CLS = "stablecoin";
const db = new D1(path.join(root, "migrations"));
const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", AUTHZ_MODE: "roles" };

// ---- empty registry ------------------------------------------------------------------
{
  const m = await modelsReadModel(db);
  check("empty registry reads empty", m.status === "empty" && m.versions.length === 0);
  check("empty renders 'No model versions are registered' and 'No model history'", /No model versions are registered/.test(renderModels({ success: true, ...m })) && /No model history/.test(renderModels({ success: true, ...m })));
}

// ---- fixtures ------------------------------------------------------------------------
await registerLegacyModels(db, T(0));
await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T(0));
async function newVersion(version, params, at) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: CLS, subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}: synthetic fixture change.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
const shadowRun = (vid, active, replay_ref, at) => db.db.prepare(
  "INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES (?,?,?,?,?,?,?,?)",
).run(vid, active, JSON.stringify([at]), 1, replay_ref, "{}", "0".repeat(64), at);
const canary = (vid, at) => startCanary(db, { version_id: vid, subjects: SUBJECTS, fraction: 0.5, entry_criteria: { fixture: 1 }, exit_criteria: { fixture: 1 },
  guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 1 }, actor_role: "model_publisher", at });

const v1 = await newVersion("1.0.0", PARAMS, T(0));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_publisher", reason: "first version via readiness gate", at: T(0), gate: gateFor(db) });
await recordGateEvent(db, CLS, "passed", { version_id: v1, actor_role: "model_reviewer", reason: "fixture", at: T(0) });

const P2 = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 55 } : { ...b })) };
const v2 = await newVersion("1.1.0", P2, T(1));
await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 1, failed: 0 }, decision: "approved", reviewer_role: "model_reviewer", reason: "diff and card reviewed", at: T(1, 1) });
await transition(db, v2, "shadow", { actor_role: "model_publisher", reason: "approved change enters shadow", at: T(1, 2) });
shadowRun(v2, v1, "validation:fixture-report-pass", T(1, 3));
await canary(v2, T(1, 4));

// v3 is in canary before v2's promotion; promoting v2 moves the active base under v3's review.
const P3 = { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 50 } : { ...b })) };
const v3 = await newVersion("1.2.0", P3, T(2));
await reviewChange(db, { version_id: v3, previous_version_id: v1, fixtures: { positive: 1, failed: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed with one failing fixture noted", at: T(2, 1) });
await transition(db, v3, "shadow", { actor_role: "model_publisher", reason: "enters shadow", at: T(2, 2) });
shadowRun(v3, v1, "pending", T(2, 3));
await canary(v3, T(2, 4));
// A broken confidence_rules artifact recorded after the canary started: the gate now fails.
await recordArtifact(db, v3, "confidence_rules", { labels: [] }, { author_role: "risk_research", reviewer_role: "model_reviewer", at: T(2, 5) });

// ---- promotion refusals: the view's list equals what promote() does -------------------------
{
  const m = await modelsReadModel(db);
  const V = (id) => m.versions.find((x) => x.version_id === id);
  check("v2 in canary: nothing on record would refuse promotion", Array.isArray(V(v2).promotion_blockers) && V(v2).promotion_blockers.length === 0, V(v2).promotion_blockers);
  check("v3 in canary: the view lists gate_not_passed and names the failing artifact",
    V(v3).promotion_blockers.map((b) => b.code).join() === "gate_not_passed" && V(v3).promotion_blockers[0].detail.some((d) => /^confidence_rules/.test(d)), V(v3).promotion_blockers);
  const before = db.db.prepare("SELECT COUNT(*) n FROM model_promotions").get().n;
  check("the failing fixture is refused by promote() with the same code, and nothing is written",
    (await code(() => promote(db, { version_id: v3, changelog: { what: "x", why: "y", expected_effect: "z" }, actor_role: "model_publisher", at: T(3) }))) === "gate_not_passed"
    && db.db.prepare("SELECT COUNT(*) n FROM model_promotions").get().n === before);
  await promote(db, { version_id: v2, changelog: { what: "high band floor 60 → 55", why: "fixture change", expected_effect: "more subjects in high" }, actor_role: "model_publisher", at: T(3) });
  const m2 = await modelsReadModel(db);
  const W = (id) => m2.versions.find((x) => x.version_id === id);
  check("after v2 is promoted, v3 still lists gate_not_passed first (promote() checks the gate before the review base)",
    W(v3).promotion_blockers[0].code === "gate_not_passed", W(v3).promotion_blockers);
  check("promote() on v3 still refuses with the first listed code", (await code(() => promote(db, { version_id: v3, changelog: { what: "x", why: "y", expected_effect: "z" }, actor_role: "model_publisher", at: T(3, 1) }))) === W(v3).promotion_blockers[0].code);
}

// ---- proposer is not approver -----------------------------------------------------------
{
  check("a review by the proposer's role is refused (library and database)",
    (await code(() => reviewChange(db, { version_id: v3, previous_version_id: v1, fixtures: {}, decision: "approved", reviewer_role: "risk_research", reason: "self", at: T(3) }))) === "self_approval");
  const p = { id: "u_fx_pub", assignments: [{ role_id: "model_publisher", status: "active", expires_at: null }] };
  const d = authorize(p, "model.promote", { proposer_id: "u_fx_pub" }, { mode: "roles" });
  check("the permission library refuses model.promote on one's own proposal (separation of duties)", !d.allow && d.reason === "separation_of_duties:own_proposal", d);
}

await rollback(db, { family_id: FAM, class_label: CLS, actor_role: "model_publisher", reason: "fixture rollback after promotion", at: T(4) });

// ---- permission and method gate -----------------------------------------------------------
let n = 0;
async function cookieFor(role) {
  const addr = "0x" + (0xfb000 + ++n).toString(16).padStart(40, "0");
  const user = await findOrCreateUser(env, addr);
  if (role) db.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?,?,?,?,?,?,?)").run(`ra_fx_${n}`, user.id, role, "active", "fixture", NOW - 86400000, "fixture");
  const s = await createSession(env, { userId: user.id, walletAddress: addr });
  return buildSessionCookie(signSessionToken(s.id, env.SESSION_HMAC_KEY)).split(";")[0];
}
const req = (method, cookie) => new Request(ORIGIN + "/api/admin/models", { method, headers: { ...(cookie ? { cookie } : {}), origin: ORIGIN }, body: method === "GET" ? undefined : "{}" });
const cookies = {};
for (const role of Object.keys(ROLES)) cookies[role] = await cookieFor(role);
cookies.none = await cookieFor(null);
const counts = () => JSON.stringify(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'model_%' OR name = 'class_gate_events'").all().map((r) => [r.name, db.db.prepare(`SELECT COUNT(*) n FROM "${r.name}"`).get().n]));
const before = counts();
{
  check("no session: 401", (await handleAdminModelsRead(req("GET", null), env)).status === 401);
  const r = await handleAdminModelsRead(req("GET", cookies.none), env);
  check("no role: 403 with no model data", r.status === 403 && !/versions|timeline/.test(await r.text()));
  const cells = [];
  for (const role of Object.keys(ROLES)) cells.push([role, (await handleAdminModelsRead(req("GET", cookies[role]), env)).status, MATRIX[role].includes(READ_ACTION) ? 200 : 403]);
  check("each role gets 200 exactly when the matrix gives it model.read, else 403", cells.every(([, g, w]) => g === w), cells);
  check("the auditor and analyst can read the model view", ["auditor", "analyst"].every((x) => cells.find((c) => c[0] === x)[1] === 200));
  const w = [];
  for (const role of [...Object.keys(ROLES), "none"]) for (const m of ["POST", "PUT", "PATCH", "DELETE"]) w.push([role, m, (await handleAdminModelsRead(req(m, cookies[role]), env)).status]);
  check("every non-GET method is 405 for every role, model publisher included", w.every((x) => x[2] === 405), w.filter((x) => x[2] !== 405));
}
const res = await handleAdminModelsRead(req("GET", cookies.auditor), env);
const body = await res.json();
check("no request changed a model or gate row", counts() === before);
check("200 read: contract 1.1.0 and read_only", res.status === 200 && body.contract_version === "1.1.0" && body.read_only === true);

// ---- versions -------------------------------------------------------------------------------
{
  const V = (id) => body.versions.find((x) => x.version_id === id);
  check("after promote then rollback: v1 is active again and v2 is rolled back", V(v1).state === "active" && V(v2).state === "rolled_back" && V(v2).candidate_state === "rolled_back", [V(v1).state, V(v2).state]);
  check("legacy versions read outside the gate", body.versions.filter((v) => v.legacy).length >= 2 && body.versions.filter((v) => v.legacy).every((v) => v.gate.applies === false));
  check("v2: gate passing, validation report reference recorded, two-person review", V(v2).gate.passing === true && V(v2).validation.report_ref === "validation:fixture-report-pass" && V(v2).two_person === true && V(v2).proposer_role === "risk_research");
  check("v3: a pending validation report reads as not recorded (null), never as a pass", V(v3).validation.report_ref === null && V(v3).validation.shadow_runs === 1);
  check("v3 gate missing list is gateMissing()'s own", JSON.stringify(V(v3).gate.missing) === JSON.stringify(await gateMissing(db, v3)));
  check("versions not in canary have no promotion refusal list (not the next step)", V(v1).promotion_blockers === null && V(v2).promotion_blockers === null);
}

// ---- timeline -----------------------------------------------------------------------------
{
  const tl = body.timeline;
  const iPromo = tl.findIndex((t) => t.kind === "promotion" && t.version_id === v2);
  const iRb = tl.findIndex((t) => t.kind === "rollback" && t.version_id === v2);
  check("promotion and rollback both appear, in that order", iPromo >= 0 && iRb > iPromo, { iPromo, iRb });
  check("each carries actor role, reason and time", [tl[iPromo], tl[iRb]].every((t) => t.actor_role === "model_publisher" && t.reason && t.at), [tl[iPromo], tl[iRb]]);
  check("the rollback names the restored version", tl[iRb].restored_version_id === v1);
  const restored = tl.find((t) => t.kind === "transition" && t.version_id === v1 && t.from === "retired" && t.to === "active");
  check("the restore of v1 is in the timeline as a recorded transition", !!restored && restored.at === tl[iRb].at);
  const sorted = tl.every((t, i) => i === 0 || tl[i - 1].at <= t.at);
  check("the timeline is in time order", sorted);
}

// ---- rendering --------------------------------------------------------------------------
{
  const html = renderModels(body);
  check("no control, form or inline handler is rendered", !CONTROL.test(html));
  check("every table has column headers", (html.match(/<table class="dt ds-admin__table /g) || []).length === 2 && (html.match(/<\/caption><thead><tr><th scope="col"/g) || []).length === 2);
  const r3 = html.slice(html.indexOf(`data-version="${v3}"`)); const row3 = r3.slice(0, r3.indexOf("</tr>"));
  check("v3 row: gate not passed with the artifact named, validation report not recorded, promotion refused", row3.includes("Gate not passed") && row3.includes("confidence_rules")
    && row3.includes("Validation report: Not recorded") && row3.includes(BLOCKER_LABEL.gate_not_passed), row3);
  check("legacy rows read 'Outside the gate (legacy registration)'", html.includes("Outside the gate (legacy registration)"));
  check("the timeline shows the rollback with the restored version", html.includes(`Withdrawn; restored ${v1}`));
  const selfReviewed = structuredClone(body); selfReviewed.versions.find((v) => v.version_id === v2).two_person = false;
  check("a review by the proposer's role is flagged", renderModels(selfReviewed).includes("Reviewed by the proposer&#39;s role"));
  const evil = structuredClone(body); evil.timeline[0].reason = "<script>x</script>";
  check("all text is escaped", !renderModels(evil).includes("<script>"));
  const LEAK = "fx-" + crypto.randomBytes(6).toString("hex");
  check("401 reads Sign in required, with a way to do it and come back; 403 Not found; 5xx unavailable; no server text", /<h2>Sign in required<.*or your session has ended.*href="\/account\/\?next=%2Fadmin%2F"/.test(renderModels({ error: LEAK }, { httpStatus: 401 }))
    && renderModels({ message: LEAK }, { httpStatus: 403 }).includes("Not found") && !renderModels({ message: LEAK }, { httpStatus: 503 }).includes(LEAK));
}

// ---- unavailable ----------------------------------------------------------------------
{
  const r = await handleAdminModelsRead(req("GET", cookies.auditor), { ...env, HEALTH_DB: new Proxy(db, { get: (t, k) => (k === "prepare" ? (sql) => (/model_versions v JOIN/.test(sql) ? { all: async () => { throw new Error("boom"); } } : t.prepare(sql)) : t[k]) }) });
  const t = await r.text();
  check("a failed registry read is 503 unavailable with no server text", r.status === 503 && JSON.parse(t).error === "unavailable" && !t.includes("boom"), t);
}

{
  const src = fs.readFileSync(path.join(root, "worker/handlers/admin/models-read.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("the handler imports no writer and holds no INSERT, UPDATE, DELETE, batch or run call",
    !/\b(INSERT|UPDATE|DELETE)\b|\.batch\(|\.run\(/.test(src) && !/\b(promote|rollback|transition|reviewChange|startCanary|recordArtifact)\b\s*[,}]/.test(src.split("\n").filter((l) => l.startsWith("import")).join("\n")));
}

// ---- a list longer than the limit is cut to its newest rows, and says so (#1732) ----
{
  const whole = await modelsReadModel(db), cut = await modelsReadModel(db, { maxRows: 1 });
  const newest = db.db.prepare("SELECT to_state s, at FROM model_transitions ORDER BY transition_id DESC LIMIT 1").get();
  const kept = cut.timeline.filter((t) => t.kind === "transition");
  check("nothing is reported as cut below the limit", whole.truncated.length === 0 && !/data-truncated/.test(renderModels({ success: true, ...whole })), whole.truncated);
  check("above it the newest row stays and the table is named", cut.truncated.includes("model_transitions") && kept.length === 1 && kept[0].to === newest.s && kept[0].at === newest.at, { t: cut.truncated, kept });
  check("the console says that older records exist", /data-truncated>Only the newest records are shown/.test(renderModels({ success: true, ...cut })));
  const b = promotionBlockers({ state: "canary" }, { halted: false, gate_missing: [], activeOther: null, review: null, cardAfterReview: false, evidenceCut: true });
  check("evidence that was not fully read is never shown as no refusal", b.length === 1 && b[0].code === "evidence_not_fully_read" && !!BLOCKER_LABEL[b[0].code], b);
}

// ---- after the governance cutover the view lists the #526 and #527 refusals (kept last: the cutover row is permanent) ----
{
  const act = db.db.prepare("SELECT version_id v FROM model_versions WHERE state = 'active' AND family_id = ? AND class_label = ?").get(FAM, CLS).v;
  const v5 = await newVersion("9.0.0", { ...PARAMS, hysteresis: 9 }, T(20));
  await reviewChange(db, { version_id: v5, previous_version_id: act, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "fixture", at: T(20, 1) });
  await transition(db, v5, "shadow", { actor_role: "model_publisher", reason: "enters shadow", at: T(20, 2) });
  shadowRun(v5, act, "pending", T(20, 3));
  await canary(v5, T(20, 4));
  const blockers = async () => (await modelsReadModel(db)).versions.find((x) => x.version_id === v5).promotion_blockers;
  check("before the cutover the new canary has no blocker", JSON.stringify(await blockers()) === "[]", await blockers());
  db.db.prepare("INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES (1, ?, 'model_owner', 'fixture cutover', ?)").run(T(19), T(19));
  const b = await blockers();
  let msg = ""; try { await promote(db, { version_id: v5, changelog: { what: "x", why: "y", expected_effect: "z" }, actor_role: "model_publisher", at: T(21) }); } catch (e) { msg = e.message; }
  check("after the cutover the view names the missing review and validation, the same list promote() refuses with",
    b[0]?.code === "gate_not_passed" && b[0].detail.some((d) => /^governance_review_missing/.test(d)) && b[0].detail.some((d) => /tier_unset|validation_missing/.test(d)) && b[0].detail.every((d) => msg.includes(d)), { b, msg });
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
