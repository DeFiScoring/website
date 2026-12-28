// Steward route for correction requests (#158): worker/handlers/admin/corrections.js
// over the real schema, real SIWE sessions, role assignments in AUTHZ_MODE=roles
// and the durable audit chain. Synthetic fixtures only; offline. A refused or
// raced decision must write nothing: no action, no registry event, no audit row.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { applyEvent, planEvent, mintRegistryId, OPERATIONS, PLANNABLE } from "../worker/lib/registry-lifecycle.js";
import { createEntity } from "../worker/lib/registry.js";
import { assertLabel } from "../worker/lib/classification.js";
import { appendSupply } from "../worker/lib/observations.js";
import { submitRequest, stewardAction, prepareStewardAction, requestTrace, metrics } from "../worker/lib/corrections.js";
import { buildSnapshot, persistSnapshot, restateSnapshot } from "../worker/lib/rank-snapshot.js";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { handleAdminCorrectionsQueue, handleAdminCorrectionDecision, malformedField, CORRECTION_OPS, PERMISSION, REFUSAL_STATUS } from "../worker/handlers/admin/corrections.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
globalThis.fetch = async () => { throw new Error("network disabled"); };

const ORIGIN = "https://defiscoring.com", DAY = 86400000, H = 3600000;
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles" };
const db = env.HEALTH_DB, ctx = { waitUntil() {} };
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
const rows = async (sql, ...b) => (await db.prepare(sql).bind(...b).all()).results;
const req = (path, { cookie, method = "GET", body, raw } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body || raw ? { "content-type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined),
});
async function signIn(n) {
  const address = addrFor(n);
  const nonce = await (await worker.fetch(req("/api/auth/nonce?address=" + address), env, ctx)).json();
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + new Date().toISOString().replace(/\.\d{3}Z$/, "Z")].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const assign = (p, role) => run(`INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, NULL, 'fixture')`, "fx_" + role + "_" + p.id.slice(-6), p.id, role, Date.now() - 10);

/* ---------------------------------------------------------------- fixtures */
const steward = await signIn(11), second = await signIn(15), analyst = await signIn(12), auditor = await signIn(13), nobody = await signIn(14);
await assign(steward, "data_steward"); await assign(second, "data_steward"); await assign(analyst, "analyst"); await assign(auditor, "auditor");

const NOW = Date.now(), T0 = NOW - 60 * DAY;
const prov = (t, k) => ({ sourceRef: "fixture", observedAt: t, recordedAt: t, recordedBy: "fixture", evidenceLocator: `fixture:${k}` });
const CONTACT = "contact-of-the-reporter", NOTE = "note-typed-by-the-reporter", CLAIM = "claim-typed-by-the-reporter", PRIVATE = "the steward's own explanation";
const secrets = [CONTACT, NOTE, PRIVATE];
const asset = [], dep = [], entity = [];
for (let i = 0; i < 4; i++) {
  asset.push(await mintRegistryId(db, "asset")); dep.push(await mintRegistryId(db, "deployment"));
  await applyEvent(db, { eventKey: `a${i}`, op: "create-asset", reason: "fixture", args: { id: asset[i], effectiveAt: T0 }, prov: prov(T0, `a${i}`) });
  await applyEvent(db, { eventKey: `t${i}`, op: "rename", reason: "fixture", args: { subjectId: asset[i], nameKind: "ticker", value: `TK${i}`, effectiveAt: T0 }, prov: prov(T0, `t${i}`) });
  await applyEvent(db, { eventKey: `d${i}`, op: "add-deployment", reason: "fixture", prov: prov(T0, `d${i}`), args: { effectiveAt: T0, deployment: { id: dep[i], assetId: asset[i], chainNamespace: "eip155",
    chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + (i + 17).toString(16).repeat(20), decimals: 18, finalized: true, firstSeenRef: "fixture:block-1" } } });
}
for (let i = 0; i < 2; i++) { entity.push(await mintRegistryId(db, "entity")); await createEntity(db, { id: entity[i], kind: "issuer", validFrom: T0 }, prov(T0, `e${i}`), { reason: "fixture", eventKey: `e${i}` }); }

let clock = NOW - 10 * DAY;
async function open(subject_id, field, x = {}) {
  clock += H;
  const r = await submitRequest(db, { subject_id, field, claimed_value: `${CLAIM} ${clock}`, note: NOTE, reporter_contact: CONTACT, evidence_links: ["https://issuer.example/notice"], ...x }, { now: clock });
  if (r.status !== "accepted") throw new Error(JSON.stringify(r));
  return r.request_id;
}
const last = async (id) => (await rows("SELECT * FROM correction_actions WHERE request_id = ? ORDER BY action_id DESC LIMIT 1", id))[0];
const responses = [];
async function read(res) { const t = await res.text(); responses.push(t); let j = null; try { j = JSON.parse(t); } catch { /* no body */ } return { status: res.status, json: j, cache: res.headers.get("cache-control") }; }
const queue = async (p, q = "") => read(await handleAdminCorrectionsQueue(req("/api/admin/corrections" + q, { cookie: p?.cookie }), env));
async function decide(p, id, decision, { reason = PRIVATE, deps, e = env, extra = {} } = {}) {
  return read(await handleAdminCorrectionDecision(req(`/api/admin/corrections/${id}/decisions`, { cookie: p?.cookie, method: "POST", body: { decision, reason, ...extra } }), e, id, deps));
}
const EVIDENCE = { url: "https://issuer.example/notice", observed_at: NOW - H };
const accept = async (id, op, args, x = {}) => ({ state: "accepted", base_action_id: (await last(id)).action_id, category: "applied-as-requested", apply: { op, args }, evidence: EVIDENCE, ...x });
const stored = async () => JSON.stringify([await rows("SELECT * FROM correction_actions ORDER BY action_id"), await rows("SELECT * FROM registry_events ORDER BY id"), await rows("SELECT * FROM registry_names ORDER BY id"),
  await rows("SELECT * FROM registry_deployments ORDER BY id"), await rows("SELECT * FROM registry_assets ORDER BY id"), await rows("SELECT id FROM admin_audit_log ORDER BY id")]);
async function nothingWritten(name, status, error, f) {
  const before = await stored(), r = await f();
  check(`${name}: ${status} ${error}, nothing written`, r.status === status && r.json?.error === error && await stored() === before, r);
  return r;
}

/* ------------------------------------------------------------- who may act */
const R1 = await open(asset[0], "ticker"), R2 = await open(asset[1], "issuer");
{
  const base = (await last(R1)).action_id, before = await stored(), d = { state: "under-review", base_action_id: base };
  for (const [name, p, status] of [["no session", null, 401], ["no role", nobody, 403], ["analyst", analyst, 403], ["auditor", auditor, 403]]) {
    const q = await queue(p), r = await decide(p, R1, d);
    check(`${name}: the queue and a decision are both ${status}`, q.status === status && r.status === status, { q, r });
  }
  await run("UPDATE users SET is_admin = 1 WHERE id = ?", nobody.id);
  const legacy = await decide(nobody, R1, d, { e: { ...env, AUTHZ_MODE: "legacy" } });
  await run("UPDATE users SET is_admin = 0 WHERE id = ?", nobody.id);
  check("AUTHZ_MODE=legacy: an admin flag is not enough while corrections.apply is planned", legacy.status === 403, legacy);
  check("none of these calls wrote anything", await stored() === before);
  const get = await handleAdminCorrectionDecision(req("/x", { cookie: steward.cookie }), env, R1), post = await handleAdminCorrectionsQueue(req("/x", { cookie: steward.cookie, method: "POST", body: {} }), env);
  check("the wrong method is 405 and names the right one", get.status === 405 && get.headers.get("allow") === "POST" && post.status === 405 && post.headers.get("allow") === "GET");
}

/* ----------------------------------------------------------------- queue */
{
  const q = await queue(steward), row = q.json.requests[0];
  check("queue: open requests, oldest first, with what the reporter claimed", q.status === 200 && same(q.json.requests.map((r) => r.request_id), [R1, R2]) && row.claimed_value.startsWith(CLAIM) && row.note === NOTE && row.action_id === (await last(R1)).action_id && q.json.open === 2, q);
  check("queue: never the reporter's contact details, and never cached", !JSON.stringify(q.json).includes(CONTACT) && !("reporter_contact" in row) && q.cache === "no-store", q);
  const seen = []; let after = "", n = 0;
  do { const p = await queue(steward, `?limit=1${after && `&after=${after}`}`); seen.push(...p.json.requests.map((r) => r.request_id)); after = p.json.next; n++; } while (after && n < 9);
  check("queue: pages of one visit every request once", same(seen, [R1, R2]) && n === 2, { seen, n });
  const bad = await Promise.all(["?limit=0", "?limit=201", "?limit=x", "?after=1", "?after=1~crq_x"].map((x) => queue(steward, x)));
  check("queue: a bad limit or position is 400", bad.every((r) => r.status === 400 && r.json.error === "malformed"), bad);
}
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/* -------------------------------------------------- refusals write nothing */
{
  const base = (await last(R1)).action_id, ok = await accept(R1, "correct", { subjectId: asset[0], nameKind: "ticker", value: "NEW" });
  const bad = (name, field, d) => nothingWritten(name, 400, "malformed", () => decide(steward, R1, d)).then((r) => check(`${name}: names ${field}`, r.json.field === field, r));
  await bad("no decision", "decision", undefined);
  await bad("an unknown field", "actor", { state: "under-review", base_action_id: base, actor: "steward:someone-else" });
  await bad("no base_action_id", "base_action_id", { state: "under-review" });
  await bad("a change on something other than an acceptance", "apply", { state: "under-review", base_action_id: base, apply: ok.apply });
  await bad("an operation that is not a correction", "apply.op", { ...ok, apply: { op: "add-mapping", args: {} } });
  await bad("creating an asset through a correction", "apply.op", { ...ok, apply: { op: "create-asset", args: { id: asset[3], effectiveAt: NOW } } });
  await bad("a caller-chosen event key", "apply.args", { ...ok, apply: { ...ok.apply, eventKey: "t0" } });
  await bad("no evidence", "evidence", { ...ok, evidence: undefined });
  await bad("evidence that is not a web address", "evidence.url", { ...ok, evidence: { ...EVIDENCE, url: "javascript:alert(1)" } });
  await bad("evidence with a password in its address", "evidence.url", { ...ok, evidence: { ...EVIDENCE, url: "https://user:pw@issuer.example/" } });
  await bad("evidence seen in the future", "evidence.observed_at", { ...ok, evidence: { ...EVIDENCE, observed_at: Date.now() + DAY } });
  await bad("arguments without a time", "apply.args", { ...ok, apply: { op: "rename", args: { subjectId: asset[0], value: "X" } } });
  await bad("arguments with a wrong id", "apply.args", { ...ok, apply: { op: "delist", args: { assetId: "BTC", effectiveAt: NOW } } });
  await bad("arguments with a part missing", "apply.args", { ...ok, apply: { op: "add-deployment", args: { effectiveAt: NOW } } });

  await nothingWritten("no reason", 400, "reason_required", () => decide(steward, R1, ok, { reason: "  " }));
  await nothingWritten("a stale read", 409, "stale_request", () => decide(steward, R1, { ...ok, base_action_id: base - 1 }));
  await nothingWritten("an unknown request", 404, "request_not_found", () => decide(steward, "crq_" + "0".repeat(26), ok));
  await nothingWritten("a request id of the wrong shape", 404, "request_not_found", () => decide(steward, "' OR 1=1 --", ok));
  await nothingWritten("an unknown state", 400, "unknown_state", () => decide(steward, R1, { state: "approved", base_action_id: base }));
  await nothingWritten("a category that is not published", 400, "unknown_category", () => decide(steward, R1, { state: "rejected", category: "because", base_action_id: base }));
  await nothingWritten("a rejection without a category", 400, "category_required", () => decide(steward, R1, { state: "rejected", base_action_id: base }));
  await nothingWritten("a change to another asset", 422, "unrelated_change", () => decide(steward, R1, { ...ok, apply: { op: "correct", args: { subjectId: asset[1], nameKind: "ticker", value: "NEW" } } }));
  await nothingWritten("a restatement that does not exist", 422, "restatement_not_found", () => decide(steward, R1, { ...ok, restatement_ref: "rsn:none" }));
  await nothingWritten("a change the registry's own rules refuse", 409, "registry_conflict", () => decide(steward, R1, { ...ok, apply: { op: "rename", args: { subjectId: asset[0], nameKind: "ticker", value: "TK0", effectiveAt: NOW } } }));
  await nothingWritten("a contract that is already registered", 409, "registry_conflict", async () => decide(steward, R1, { ...ok, apply: { op: "add-deployment", args: { effectiveAt: NOW, deployment: {
    id: await mintRegistryId(db, "deployment"), assetId: asset[0], chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + "12".repeat(20), decimals: 18, finalized: true, firstSeenRef: "fixture:block-1" } } } }));
  await nothingWritten("a body over 16 KB", 413, "too_large", async () => read(await handleAdminCorrectionDecision(req("/x", { cookie: steward.cookie, method: "POST", raw: JSON.stringify({ decision: ok, reason: "x".repeat(17000) }) }), env, R1)));
  await nothingWritten("a body that is not JSON", 400, "malformed", async () => read(await handleAdminCorrectionDecision(req("/x", { cookie: steward.cookie, method: "POST", raw: "{" }), env, R1)));
  check("every refusal code of the library has a status", ["bad_actor", "unknown_state", "unknown_category", "request_not_found", "stale_request", "invalid_transition", "category_required", "apply_required", "evidence_required", "registry_conflict", "unrelated_change"].every((c) => REFUSAL_STATUS[c]));

  // Step-up is the permission's policy; the grant is bound to this decision.
  const seen = [];
  const strict = async (_e, x) => { seen.push(x); return { required: true, ok: false, status: 403, body: { success: false, error: "step_up_required" } }; };
  await nothingWritten("step-up required and no grant", 403, "step_up_required", () => decide(steward, R1, ok, { deps: { checkStepUp: strict } }));
  check("step-up is asked for this request and exactly this decision", seen[0].action === PERMISSION && seen[0].resource.request_id === R1 && same(seen[0].payload, JSON.parse(JSON.stringify(ok))), seen[0]);
  const enforced = { ...env, STEP_UP_ENFORCE: "override" };
  await nothingWritten("the real step-up with no freshness window set", 403, "step_up_unavailable", () => decide(steward, R1, ok, { e: enforced }));
}

/* ----------------------------------------- one correction, start to finish */
{
  const triage = await decide(steward, R1, { state: "under-review", base_action_id: (await last(R1)).action_id, disputed: true });
  check("under review: recorded, and the subject shows as disputed", triage.status === 200 && triage.json.state === "under-review" && triage.json.lifecycle_event_key === null && (await last(R1)).disputed === 1, triage);

  // A ranking that this correction changes, and its restatement.
  const members = (id) => [{ subject_type: "asset", subject_id: id, decision: "pending", reason: "not-evaluated" }];
  const input = (id) => ({ cohort_id: "fungible", snapshot_at: new Date(NOW - 2 * DAY).toISOString(), max_observation_age_s: 86400, policies: { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" }, crawl: { complete: true }, members: members(id) });
  const s1 = await persistSnapshot(db, await buildSnapshot(input(asset[0])), { now: new Date(NOW - 2 * DAY + H).toISOString() });
  const s2 = await restateSnapshot(db, s1.snapshot_id, await buildSnapshot(input(asset[1])), { note: "fixture correction", now: new Date(NOW - H).toISOString() });
  await nothingWritten("naming the original ranking as the restatement", 422, "restatement_not_found", async () => decide(steward, R1, await accept(R1, "correct", { subjectId: asset[0], nameKind: "ticker", value: "NEW" }, { restatement_ref: s1.snapshot_id })));

  const eventsBefore = (await rows("SELECT * FROM registry_events ORDER BY id")), audits = (await rows("SELECT id FROM admin_audit_log")).length;
  const a = await decide(steward, R1, await accept(R1, "correct", { subjectId: asset[0], nameKind: "ticker", value: "NEW" }, { restatement_ref: s2.snapshot_id }));
  check("accepted: the answer names the request, the lifecycle event and the audit row", a.status === 200 && a.json.state === "accepted" && a.json.lifecycle_event_key === `corr:${R1}` && a.json.audit_seq > 0, a);
  const names = await rows("SELECT value, valid_to FROM registry_names WHERE subject_id = ? AND name_kind = 'ticker' ORDER BY id", asset[0]);
  check("accepted: the corrected value is current and the old row is closed, not edited", names.length === 2 && names[0].value === "TK0" && names[0].valid_to !== null && names[1].value === "NEW" && names[1].valid_to === null, names);
  check("accepted: earlier registry history is unchanged", same((await rows("SELECT * FROM registry_events ORDER BY id")).slice(0, eventsBefore.length), eventsBefore));

  const t = await requestTrace(db, R1);
  const [audit] = await rows("SELECT * FROM admin_audit_log WHERE target_id = ? ORDER BY chain_seq DESC LIMIT 1", R1), after = JSON.parse(audit.after_json);
  check("traced by id: request → decision → lifecycle event → public log → restatement → audit row",
    t.request.request_id === R1 && t.decision.state === "accepted" && t.event.event_key === `corr:${R1}` && t.event.subject_id === asset[0] && t.log?.new_value?.value === "NEW" && t.restatement_ref === s2.snapshot_id
    && after.lifecycle_event_key === t.event.event_key && after.restatement_ref === s2.snapshot_id && after.op === "correct" && JSON.parse(audit.before_json).state === "under-review" && audit.actor_id === steward.id, { t, audit });
  check("audit: one row for this decision, with the steward's reason, and the chain verifies", (await rows("SELECT id FROM admin_audit_log")).length === audits + 1 && audit.reason === PRIVATE && verifyAuditChain(await rows("SELECT * FROM admin_audit_log ORDER BY chain_seq")).ok !== false, audit);
  check("the action is attributed to the signed-in steward, whatever the body says", (await last(R1)).actor === `steward:${steward.id}`);
  await nothingWritten("a second decision on a closed request", 409, "invalid_transition", async () => decide(second, R1, { state: "rejected", category: "out-of-scope", base_action_id: (await last(R1)).action_id }));
}

/* ------------------------------------------- what the public can then read */
{
  const R3 = await open(asset[2], "ticker");
  await decide(steward, R3, { state: "rejected", category: "evidence-insufficient", base_action_id: (await last(R3)).action_id });
  const opts = { now: () => Date.now() + 1000, rateLimit: async () => null, readRateLimit: async () => null };
  const paths = [`/api/v1/assets/${asset[0]}`, `/api/v1/assets/${asset[0]}/corrections`, "/api/v1/corrections", "/api/v1/registry/changes?limit=200"];
  const pub = [];
  for (const p of paths) { const r = await handleV1(new Request(ORIGIN + p), env, opts); pub.push(await r.text()); if (r.status !== 200) check(`public read ${p}`, false, r.status); }
  const all = pub.join("\n");
  check("public reads show the correction and its evidence", all.includes(R1) && all.includes(EVIDENCE.url) && all.includes('"NEW"'));
  check("public reads never show the contact, the note, the claim, the steward or the steward's explanation", ![...secrets, CLAIM, steward.id, "steward:"].some((s) => all.includes(s)), [...secrets, CLAIM, steward.id, "steward:"].filter((s) => all.includes(s)));
  check("counts and median handling time are available after decisions", same([(await metrics(db)).counts.accepted, (await metrics(db)).counts.rejected], [1, 1]) && (await metrics(db)).median_handling_ms > 0, await metrics(db));
}

/* ------------------------------------------------ all of it, or none of it */
{
  // Two stewards read the same request; both accept with different values.
  const R4 = await open(asset[3], "ticker"), args = (value) => ({ subjectId: asset[3], nameKind: "ticker", value });
  const [d1, d2] = [await accept(R4, "correct", args("ONE")), await accept(R4, "correct", args("TWO"))], n = (await rows("SELECT id FROM admin_audit_log")).length;
  const two = await Promise.all([decide(steward, R4, d1), decide(second, R4, d2)]);
  const winners = two.filter((r) => r.status === 200), loser = two.find((r) => r.status !== 200);
  check("two stewards at once: one decision, one change and one audit row; the other gets 409", winners.length === 1 && loser?.status === 409
    && (await rows("SELECT * FROM registry_names WHERE subject_id = ? AND name_kind = 'ticker' AND valid_to IS NULL", asset[3])).length === 1
    && (await rows("SELECT * FROM correction_actions WHERE request_id = ? AND state = 'accepted'", R4)).length === 1 && (await rows("SELECT id FROM admin_audit_log")).length === n + 1, two);

  // Decided from the same read, with no registry change to collide on.
  const R7 = await open(asset[2], "display_name"), base = (await last(R7)).action_id;
  const as = (state, x = {}) => prepareStewardAction(db, R7, { state, actor: "steward:x", base_action_id: base, ...x });
  const [p1, p2] = [await as("rejected", { reason: "out-of-scope" }), await as("under-review")];
  await db.batch(p1.statements);
  let late = null; try { await db.batch(p2.statements); } catch (e) { late = e.message; }
  check("a decision prepared before another was stored is refused by the database", /cas_conflict/.test(late || "") && (await last(R7)).state === "rejected", late);
  const R8 = await open(asset[2], "legal_name"), b8 = (await last(R8)).action_id;
  const pair = await Promise.all([decide(steward, R8, { state: "rejected", category: "out-of-scope", base_action_id: b8 }), decide(second, R8, { state: "under-review", base_action_id: b8 })]);
  check("two different decisions at once: one is stored", same(pair.map((r) => r.status).sort(), [200, 409]) && (await rows("SELECT 1 FROM correction_actions WHERE request_id = ? AND actor_kind = 'steward'", R8)).length === 1, pair);

  // The audit log cannot be written.
  const R5 = await open(asset[1], "ticker"), d5 = await accept(R5, "correct", { subjectId: asset[1], nameKind: "ticker", value: "AFTER" });
  db.db.exec("CREATE TRIGGER fx_fail BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
  await nothingWritten("a decision that cannot be audited", 503, "audit_unavailable", () => decide(steward, R5, d5));
  db.db.exec("DROP TRIGGER fx_fail;");
}
{
  const R6 = await open(asset[2], "ticker"), d6 = await accept(R6, "correct", { subjectId: asset[2], nameKind: "ticker", value: "AFTER" });
  for (const table of ["registry_names", "registry_events", "correction_actions"]) {
    db.db.exec(`CREATE TRIGGER fx_fail BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    const before = await stored(), r = await decide(steward, R6, d6);
    const lib = await stewardAction(db, R6, { state: "accepted", actor: "steward:lib", apply: { op: "correct", args: d6.apply.args, reason: "x", prov: prov(NOW - H, "lib") } }).then((x) => x.status, () => "threw");
    check(`${table} cannot be written: nothing is stored, by the route or by the library`, r.status === 503 && lib !== "recorded" && await stored() === before, { r, lib });
    db.db.exec("DROP TRIGGER fx_fail;");
  }
  const again = await decide(steward, R6, d6);
  check("the same decision succeeds once storage is back", again.status === 200, again);
}

/* ------------------------------------------ issuer, contract and merge */
{
  await run(`INSERT INTO registry_relationships (kind, from_id, to_id, ratio, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES ('issued_by', ?, ?, NULL, ?, 'fixture', ?, ?, 'fixture', 'fixture:edge')`, asset[1], entity[0], T0, T0, T0);
  const r2 = await decide(steward, R2, await accept(R2, "repoint-relationship", { kind: "issued_by", fromId: asset[1], oldToId: entity[0], newToId: entity[1], effectiveAt: NOW - DAY }));
  check("an issuer correction closes the old link and opens the new one", r2.status === 200 && same((await rows("SELECT to_id FROM registry_relationships WHERE from_id = ? AND kind = 'issued_by' AND valid_to IS NULL", asset[1])).map((x) => x.to_id), [entity[1]]), r2);
  const RD = await open(dep[2], "deployment");
  const rd = await decide(steward, RD, await accept(RD, "withdraw-deployment", { deploymentId: dep[2], effectiveAt: NOW - DAY }));
  check("a request about a contract accepts a change to that contract", rd.status === 200, rd);
  const RM = await open(asset[3], "identity");
  const rm = await decide(steward, RM, await accept(RM, "merge", { survivorId: asset[0], mergedId: asset[3], effectiveAt: NOW - DAY }));
  check("a request about two records that are one accepts a merge", rm.status === 200 && (await rows("SELECT status, successor_id FROM registry_assets WHERE id = ?", asset[3]))[0].successor_id === asset[0], rm);
}

/* ----------------------------------------- class and supply, by the route */
{
  const id = asset[2];
  await assertLabel(db, { subjectId: id, label: "stablecoin", effectiveAt: T0 }, prov(T0, "lb"), { reason: "fixture", eventKey: "lb" });
  const RC = await open(id, "class"), rc = await decide(steward, RC, await accept(RC, "correct-class", { subjectId: id, from: "stablecoin", to: "rwa" }));
  check("a request about the class can be accepted", rc.status === 200 && (await rows("SELECT label FROM registry_labels WHERE subject_id = ? AND valid_to IS NULL", id)).map((l) => l.label).join() === "rwa", rc);
  const s = await appendSupply(db, { subject: { subject_type: "asset", subject_id: id }, observed_at: T0, ingested_at: T0, source_id: "fixture-src", evidence_locator: "fixture:s", status: "observed", definition: "circulating", amount_base: "777000111", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture" });
  const RS = await open(id, "supply"), o = { supersedes: s.obs_id, observed_at: T0, source_id: "fixture-src", status: "observed", amount_base: "888000222", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture" };
  await nothingWritten("a supply figure sent as a number", 400, "malformed", async () => decide(steward, RS, await accept(RS, "correct-supply", { observation: { ...o, amount_base: 888000222 } })));
  const rs = await decide(steward, RS, await accept(RS, "correct-supply", { observation: o })), latest = (await rows("SELECT * FROM supply_observations WHERE supersedes = ?", s.obs_id))[0];
  check("a request about the supply can be accepted: a restatement with the correction's evidence", rs.status === 200 && latest.amount_base === "888000222" && latest.evidence_locator === EVIDENCE.url, [rs, latest]);
  const log = await (await handleV1(new Request(ORIGIN + `/api/v1/assets/${id}/corrections`), env, { now: () => Date.now() + 1000, rateLimit: async () => null, readRateLimit: async () => null })).text();
  check("the public log names both corrections and neither supply figure (a licence decides those, where the figure is read)", log.includes(RC) && log.includes(RS) && log.includes(latest.obs_id) && !/777000111|888000222/.test(log), log);
}

/* ------------------------------------------------------------ preparation */
{
  const before = await stored();
  const p = await planEvent(db, { op: "rename", eventKey: "plan-only", reason: "x", args: { subjectId: asset[0], nameKind: "ticker", value: "PLAN", effectiveAt: NOW }, prov: prov(NOW, "p") });
  check("preparing a lifecycle event returns its statements and writes nothing", p.status === "ready" && p.statements.length > 1 && p.touches.has(asset[0]) && await stored() === before, p.status);
  let threw = false; try { await planEvent(db, { op: "add-mapping", eventKey: "m", reason: "x", args: {}, prov: prov(NOW, "p") }); } catch { threw = true; }
  check("an operation that cannot be prepared is refused before it runs", threw && await stored() === before);
  check("the operations a correction may use are the lifecycle ones, without cataloguing and mapping", same([...CORRECTION_OPS].sort(), Object.keys(OPERATIONS).filter((o) => !["create-asset", "add-mapping"].includes(o)).sort()) && PLANNABLE.includes("create-asset"));
  check("a decision is checked without reading the database", malformedField({ state: "under-review", base_action_id: 1 }, NOW) === null);
  check("no response of the route held the reporter's contact details", responses.length > 40 && !responses.some((t) => t.includes(CONTACT)));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
