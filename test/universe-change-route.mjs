// Universe change route (#241): worker/handlers/admin/universe-change.js over the
// real schema (every migration, 0063 included), real SIWE sessions, role
// assignments in AUTHZ_MODE=roles, and the durable audit chain. Synthetic
// fixtures only; offline. A refused or raced change must write nothing: not
// the change, not an audit row.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain, commitAudited, buildAuditRow, AuditError } from "../worker/lib/audit.js";
import { recordDecision, decisionAt, EXCLUSION_REASONS } from "../worker/lib/inclusion.js";
import {
  handleAdminUniverseChange, handleAdminUniversePreview, sourceStatements, subjectGuard, subjectStatements, REFUSAL_STATUS,
} from "../worker/handlers/admin/universe-change.js";
import { REQUIRED_DECISIONS } from "../worker/lib/source-activation.js";
import { USE_GATES } from "../worker/lib/gateway-eligibility.js";
import { REFUSALS } from "../worker/lib/universe-change.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const ORIGIN = "https://defiscoring.com";
const DAY = 86400000;
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");

const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles",
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
const req = (path, { cookie, method = "GET", body } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const responses = [];
async function call(fn, p, body, deps) {
  const r = await fn(req("/api/admin/universe/changes", { cookie: p?.cookie, method: "POST", body }), env, deps);
  const t = await r.text(); responses.push(t);
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j };
}
async function signIn(n) {
  const address = addrFor(n);
  const nr = await worker.fetch(req("/api/auth/nonce?address=" + address), env, ctx);
  const nonce = await nr.json();
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const assign = (p, role) => run(
  `INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, NULL, 'fixture')`, "fx_" + role + "_" + p.id.slice(-6), p.id, role, Date.now() - 10);

const auditCount = async () => (await db.prepare("SELECT COUNT(*) AS n FROM admin_audit_log").first()).n;
const usesRows = async () => (await db.prepare("SELECT * FROM universe_source_uses ORDER BY source_id, use").all()).results;
const decisions = async () => (await db.prepare("SELECT COUNT(*) AS n FROM inclusion_decisions").first()).n;
const snapshot = async () => JSON.stringify([await auditCount(), await usesRows(), await decisions()]);

// ---- fixtures --------------------------------------------------------------------------
const steward = await signIn(11), analyst = await signIn(12), auditor = await signIn(13), nobody = await signIn(14);
await assign(steward, "data_steward"); await assign(analyst, "analyst"); await assign(auditor, "auditor");

const NOW = Date.now();
const SUBJ = { subject_type: "asset", subject_id: "ast_fixture_route_01" };
await recordDecision(db, { subject: SUBJ, result: { decision: "included", reasons: [], policy_version: "1.0.0", risk_rating_eligible: true, under_review: false },
  decided_at: NOW - 2 * DAY, decided_by: "job:fixture" });
await run(`INSERT INTO providers (id, name, kind, owner_class, licence_id, status, created_at, updated_at) VALUES ('src-a', 'Fixture A', 'managed', 'third_party', 'lic-ok', 'active', 0, 0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, licence_id, status, created_at, updated_at) VALUES ('src-p', 'Fixture P', 'managed', 'third_party', 'lic-ok', 'paused', 0, 0)`);

const REGISTER = { schema: "source-licences/1", licences: [{
  licence_id: "lic-ok", source: "src-a", state: "active", redistribution: "api", attribution: null, upstreams: ["src-a-upstream"],
  effective: "2026-12-01", expires: null, decision_ref: "#195-fixture", reviewer: "data_steward" }] };
const ACTIVATION = { admission: { decision: "admitted", slug: "fixture" },
  gates: USE_GATES.public_rating.map((id) => ({ id, status: "pass", reviewer: "role:owner", reviewed_on: "2026-12-01", expires_on: "2027-12-01" })),
  packet: { decisions: REQUIRED_DECISIONS.map((id) => ({ id, required_for: ["live_activation"], decided_on: "2026-12-02", effect: "permits", ...(id.startsWith("D07") ? { networks: ["fixture"] } : {}) })) } };
const SOURCE_DEPS = { register: REGISTER, activation: ACTIVATION };

const exclude = (over = {}) => ({ kind: "subject.set", base_version: 1, subject: SUBJ, decision: "excluded",
  reason_code: EXCLUSION_REASONS[0], expires_at: NOW + 30 * DAY, ...over });
const enable = (over = {}) => ({ kind: "source.enable", base_version: 0, source_id: "src-a", use: "public_rating", ...over });
const REASON = "fixture: steward review of a synthetic subject";

// ---- 1. who may call -------------------------------------------------------------------
{
  const before = await snapshot();
  const anon = await call(handleAdminUniverseChange, null, { change: exclude(), reason: REASON });
  check("no session: 401", anon.status === 401, anon);
  const none = await call(handleAdminUniverseChange, nobody, { change: exclude(), reason: REASON });
  check("signed in with no role: 403", none.status === 403, none);
  for (const p of [analyst, auditor]) {
    const r = await call(handleAdminUniverseChange, p, { change: exclude(), reason: REASON });
    check(`${p === analyst ? "analyst" : "auditor"}: apply is 403 (no universe.configure)`, r.status === 403, r);
    const pv = await call(handleAdminUniversePreview, p, { change: exclude() });
    check(`${p === analyst ? "analyst" : "auditor"}: preview is 200 with the diff (universe.read)`, pv.status === 200 && pv.json.status === "preview" && pv.json.diff.length === 4, pv);
  }
  const nonePv = await call(handleAdminUniversePreview, nobody, { change: exclude() });
  check("signed in with no role: preview is 403", nonePv.status === 403, nonePv);
  check("none of the refused or preview calls wrote anything (no change, no audit row)", (await snapshot()) === before);
}
{
  const legacyEnv = { ...env, AUTHZ_MODE: "legacy" };
  await run("UPDATE users SET is_admin = 1 WHERE id = ?", nobody.id);
  const r = await handleAdminUniverseChange(req("/x", { cookie: nobody.cookie, method: "POST", body: { change: exclude(), reason: REASON } }), legacyEnv);
  check("AUTHZ_MODE=legacy: a legacy admin is refused, because universe.configure is still a planned permission", r.status === 403, r.status);
  await run("UPDATE users SET is_admin = 0 WHERE id = ?", nobody.id);
}

// ---- 2. refusals write nothing -----------------------------------------------------------
async function refusedNothingWritten(name, body, status, error, deps) {
  const before = await snapshot();
  const r = await call(handleAdminUniverseChange, steward, body, deps);
  check(`${name}: ${status} ${error}, nothing written`, r.status === status && r.json?.error === error && (await snapshot()) === before, r);
  return r;
}
await refusedNothingWritten("no reason", { change: exclude() }, 400, "reason_required");
await refusedNothingWritten("stale base_version", { change: exclude({ base_version: 0 }), reason: REASON }, 409, "conflict");
await refusedNothingWritten("unknown subject", { change: exclude({ subject: { subject_type: "asset", subject_id: "ast_not_catalogued" } }), reason: REASON }, 404, "subject_not_catalogued");
await refusedNothingWritten("malformed change", { change: { kind: "universe.drop" }, reason: REASON }, 400, "malformed_change");
await refusedNothingWritten("no change at all", { reason: REASON }, 400, "malformed_change");
await refusedNothingWritten("unknown source", { change: enable({ source_id: "src-missing" }), reason: REASON }, 404, "source_not_found");
await refusedNothingWritten("paused source", { change: enable({ source_id: "src-p" }), reason: REASON }, 409, "source_not_active");
{
  const r = await refusedNothingWritten("source.enable with no licence register loaded (production today)", { change: enable(), reason: REASON }, 422, "basis_missing");
  check("…and the refusal names the missing field", r.json.missing_field === "licence_id", r.json);
}
{
  const r = await refusedNothingWritten("source.enable with a basis but no activation context", { change: enable(), reason: REASON }, 409, "activation_blocked", { register: REGISTER });
  check("…and lists the blockers", Array.isArray(r.json.blockers) && r.json.blockers.includes("network_undecided"), r.json);
}
{
  // Step-up refused: an injected checker standing in for an enforced policy
  // row. The real STEP_UP_POLICY row is the #242 owner's; it is not changed.
  const strict = async () => ({ required: true, ok: false, status: 403, body: { success: false, error: "step_up_required", action: "universe.configure" } });
  await refusedNothingWritten("step-up required and no grant", { change: exclude(), reason: REASON }, 403, "step_up_required", { checkStepUp: strict });
}
check("every refusal code of the gate has an HTTP status", REFUSALS.every((c) => Number.isInteger(REFUSAL_STATUS[c])), REFUSALS.filter((c) => !REFUSAL_STATUS[c]));

// ---- 3. subject.set: accepted, one batch with the audit row ------------------------------
{
  const audits = await auditCount();
  const r = await call(handleAdminUniverseChange, steward, { change: exclude(), reason: REASON });
  check("subject.set by a data steward: 200 with the new version and the diff", r.status === 200 && r.json.new_version === 2 && r.json.diff.some((d) => d.field === "decision" && d.after === "excluded"), r);
  const now = await decisionAt(db, SUBJ, Date.now() + 1);
  check("the steward override is the subject's current decision", now?.decision === "excluded" && now.decided_by_kind === "steward", now);
  const row = await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq DESC LIMIT 1").first();
  check("one audit row: universe.subject.set, critical, the reason, actor role, before/after allowlisted",
    (await auditCount()) === audits + 1 && row.action === "universe.subject.set" && row.criticality === "critical" && row.reason === REASON &&
    row.actor_role === "data_steward" && JSON.parse(row.before_json).decision === "included" && JSON.parse(row.after_json).decision === "excluded" &&
    row.target_id === "asset:ast_fixture_route_01", row);
  check("the audit row's chain sequence is returned", r.json.audit_seq === row.chain_seq, { r: r.json, seq: row.chain_seq });
  await refusedNothingWritten("the same change again, on the old version", { change: exclude(), reason: REASON }, 409, "conflict");
}

// ---- 4. source.enable / disable ------------------------------------------------------------
{
  const r = await call(handleAdminUniverseChange, steward, { change: enable(), reason: REASON }, SOURCE_DEPS);
  const rows = await usesRows();
  check("source.enable with a recorded basis and activation: 200, row on at version 1 with the licence it was decided on",
    r.status === 200 && rows.length === 1 && rows[0].enabled === 1 && rows[0].version === 1 && rows[0].licence_id === "lic-ok" && rows[0].updated_by === steward.id, { r, rows });
  const row = await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq DESC LIMIT 1").first();
  check("…audited as universe.source.enable on src-a:public_rating", row.action === "universe.source.enable" && row.target_id === "src-a:public_rating" && JSON.parse(row.after_json).enabled === true, row);
  await refusedNothingWritten("enabling it again", { change: enable({ base_version: 1 }), reason: REASON }, 409, "no_change", SOURCE_DEPS);
  const d = await call(handleAdminUniverseChange, steward, { change: { kind: "source.disable", base_version: 1, source_id: "src-a", use: "public_rating" }, reason: REASON });
  const after = await usesRows();
  check("source.disable needs no basis: 200, row off at version 2", d.status === 200 && after[0].enabled === 0 && after[0].version === 2, { d, after });
  const other = await call(handleAdminUniverseChange, analyst, { change: { kind: "source.disable", base_version: 2, source_id: "src-a", use: "public_rating" }, reason: REASON });
  check("source.disable by an analyst: 403", other.status === 403, other);
}

// ---- 5. a lost race aborts the change and its audit row together ----------------------------
{
  const before = await snapshot();
  const actor = { id: steward.id, primary_wallet: addrFor(11), role: "data_steward" };
  const row = buildAuditRow(env, { actor, action: "universe.source.enable", targetId: "src-a:public_rating", before: { enabled: false }, after: { enabled: true }, reason: REASON });
  // The stored row is at version 2; a writer that read version 1 loses.
  const stale = sourceStatements(db, { source_id: "src-a", use: "public_rating", enabled: true, licence_id: "lic-ok", base_version: 1, actor_id: steward.id, now: Date.now() });
  const e = await commitAudited(env, row, stale).then(() => null, (x) => x);
  check("source write on a stale version: version_conflict (409), no audit row, no change", e instanceof AuditError && e.code === "version_conflict" && e.status === 409 && (await snapshot()) === before, e && { code: e.code, status: e.status });
  const fresh = sourceStatements(db, { source_id: "src-x", use: "public_rating", enabled: true, licence_id: null, base_version: 0, actor_id: steward.id, now: Date.now() });
  await run(`INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES ('src-x', 'Fixture X', 'managed', 'third_party', 'active', 0, 0)`);
  await run(`INSERT INTO universe_source_uses (source_id, use, enabled, licence_id, version, updated_at, updated_by) VALUES ('src-x', 'public_rating', 0, NULL, 1, 0, 'other')`);
  const before2 = await snapshot();
  const row2 = buildAuditRow(env, { actor, action: "universe.source.enable", targetId: "src-x:public_rating", before: {}, after: {}, reason: REASON });
  const e2 = await commitAudited(env, row2, fresh).then(() => null, (x) => x);
  check("first write racing another first write: version_conflict, nothing written", e2 instanceof AuditError && e2.code === "version_conflict" && (await snapshot()) === before2, e2 && e2.code);
  // The subject now has 2 decisions; a writer that read version 1 builds its
  // statements with the handler's own builder and must lose.
  const rec = { subject: SUBJ, override: { decision: "unranked", reason: REASON, actor: "steward:" + steward.id, expires_at: Date.now() + DAY }, decided_at: Date.now() };
  const staleSubject = await subjectStatements(db, SUBJ, 1, rec);
  const row3 = buildAuditRow(env, { actor, action: "universe.subject.set", targetId: "asset:" + SUBJ.subject_id, before: {}, after: {}, reason: REASON });
  const e3 = await commitAudited(env, row3, staleSubject.statements).then(() => null, (x) => x);
  check("subject write built by the handler on a stale version: version_conflict, nothing written",
    staleSubject.result === "ready" && e3 instanceof AuditError && e3.code === "version_conflict" && (await snapshot()) === before2, e3 && e3.code);
  const freshSubject = await subjectStatements(db, SUBJ, 2, rec);
  check("…and the same builder on the current version leads with a guard that passes", freshSubject.result === "ready" && freshSubject.statements.length === 3);
}

// ---- 6. the chain, the wording, the module ------------------------------------------------
{
  const rows = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  const v = verifyAuditChain(rows);
  check("the audit chain verifies after every accepted change", v.ok === true, v);
  const text = responses.join(" ").toLowerCase();
  check("no response calls a source compliant, lawful, approved or guaranteed", !/complian|lawful|guarantee|approved|certif/.test(text), text.match(/complian|lawful|guarantee|approved|certif/g));
  check("no response echoes a stack trace or SQL", !/sqlite|constraint failed|at async|\bselect\b.*\bfrom\b/.test(text));
  const src = fs.readFileSync("worker/handlers/admin/universe-change.js", "utf8");
  check("the handler writes only through recordAudited (no direct batch, run or auditLog)", !/\.batch\(|\.run\(|auditLog\(/.test(src) && /recordAudited\(/.test(src));
  check("the handler adds no console control and the read view is unchanged in scope", !fs.readFileSync("worker/handlers/admin/universe-read.js", "utf8").includes("universe-change"));
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nuniverse-change-route: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
