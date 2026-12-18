#!/usr/bin/env node
// Independent acceptance probes for the governance series (#236–#244).
//
// These probes are written apart from the authors' suites. They check a
// few load-bearing acceptance statements directly against the modules and
// the database guards, using fresh synthetic principals and keys generated
// here. They are not a replacement for the suites. The verification record,
// docs/verification/2026-12-16-governance.md, reports both.
//
//   node scripts/verification/governance-probes.mjs [--root <checkout>] [--json]
//
// `--root` names a checkout to probe, for example a merge of the carrier PR
// with main. The default is this repository. A probe whose module is absent
// from the checkout reports `not_run` with the missing path. It is never
// counted as a pass.
//
// Nothing here reads a real identity, address, email or credential. Every
// key is a fixed synthetic byte pattern, and every database is an in-memory
// D1 shim built from the checkout's own migrations.
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const ROOT = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : process.cwd());
const JSON_OUT = args.includes("--json");

const results = [];
const record = (issue, name, status, detail) => {
  results.push({ issue, name, status, ...(detail === undefined ? {} : { detail }) });
  if (!JSON_OUT) console.log(`${status === "pass" ? "PASS   " : status === "fail" ? "FAIL   " : "NOT RUN"} ${issue} ${name}${detail !== undefined && status !== "pass" ? "  →  " + JSON.stringify(detail) : ""}`);
};
const check = (issue, name, cond, detail) => record(issue, name, cond ? "pass" : "fail", cond ? undefined : detail);
const has = (rel) => existsSync(path.join(ROOT, rel));
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
async function needs(issue, rels, fn) {
  const missing = rels.filter((r) => !has(r));
  if (missing.length) { record(issue, `(probes needing ${missing.join(", ")})`, "not_run", { missing }); return; }
  try { await fn(); } catch (e) { record(issue, "probe threw", "fail", String(e && e.stack || e).split("\n").slice(0, 3).join(" | ")); }
}
const sqlErr = async (fn) => { try { await fn(); return null; } catch (e) { return String(e && e.message); } };

// Synthetic principals: ids and keys made here, never enrolled anywhere else.
const keyFor = (n) => new Uint8Array(32).fill(n);
let secp, keccak;
async function addrFor(n) {
  secp ??= (await import(pathToFileURL(path.join(ROOT, "node_modules/@noble/curves/secp256k1.js")).href)).secp256k1;
  keccak ??= (await import(pathToFileURL(path.join(ROOT, "node_modules/@noble/hashes/sha3.js")).href)).keccak_256;
  return "0x" + Buffer.from(keccak(secp.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
}
async function newDb() {
  const { D1 } = await load("test/d1.mjs");
  return new D1(path.join(ROOT, "migrations"));
}
async function addUser(db, id, n) {
  const now = 1_765_000_000_000;
  await db.prepare("INSERT INTO users (id, primary_wallet, is_admin, created_at, last_login_at) VALUES (?, ?, 0, ?, ?)")
    .bind(id, await addrFor(n), now, now).run();
}

// ── #236 audit: fields, reason, redaction, atomicity, tamper evidence ───────
await needs("#236", ["worker/lib/audit.js", "test/d1.mjs"], async () => {
  const A = await load("worker/lib/audit.js");
  const env = { AUDIT_ENV: "probe" };
  const actor = { id: "probe-actor-1", primary_wallet: await addrFor(0x31), role: "support" };
  const FAKE = "sk_test_" + "PROBEFAKE0000000000000000";   // assembled at runtime; not a real key
  const row = A.buildAuditRow(env, {
    actor, action: "user.patch", targetId: "probe-user-2", reason: "probe reason",
    before: { is_admin: 0, api_key: FAKE, note_added: FAKE }, after: { is_admin: 1, note_added: "ok" }, reqId: "probe-req-1", now: 1_765_000_000_123,
  });
  const fields = ["actor_id", "action", "target_type", "target_id", "scope_env", "before_json", "after_json", "reason", "request_id", "outcome", "created_at"];
  check("#236", "a built row carries actor, scope, action, before, after, reason, request id, outcome and timestamp", fields.every((f) => row[f] != null && row[f] !== ""), fields.filter((f) => row[f] == null || row[f] === ""));
  check("#236", "scope names the environment and resource class", row.scope_env === "probe" && row.target_type === "user");
  check("#236", "a fake credential in before/after is not stored", !JSON.stringify(row).includes(FAKE));
  check("#236", "the stored reference is redacted:<hash>, not the value", /redacted:[0-9a-f]{12}/.test(row.before_json));
  const critical = Object.entries(A.ACTIONS).filter(([, s]) => s.criticality === "critical").map(([a]) => a);
  const reasonless = critical.filter((a) => { try { A.requireReason(a, "  "); return true; } catch (e) { return e.code !== "reason_required"; } });
  check("#236", `every critical action (${critical.length}) refuses an empty reason with reason_required`, reasonless.length === 0, reasonless);
  const unk = await sqlErr(() => A.buildAuditRow(env, { actor, action: "probe.unknown", targetId: "x" }));
  check("#236", "an unclassified action cannot be audited (unknown_action)", /unknown_action/.test(unk || ""), unk);
  const noActor = await sqlErr(() => A.buildAuditRow(env, { action: "user.note", targetId: "x" }));
  check("#236", "a row without an attributable actor is refused (actor_required)", /actor_required/.test(noActor || ""), noActor);

  // Atomicity on the D1 shim: the mutation and its audit row commit together.
  const db = await newDb();
  const benv = { HEALTH_DB: db, AUDIT_ENV: "probe" };
  await addUser(db, "probe-user-2", 0x32);
  const mut = () => db.prepare("UPDATE users SET display_name = 'probe-changed' WHERE id = 'probe-user-2'");
  const r1 = A.buildAuditRow(benv, { actor, action: "user.note", targetId: "probe-user-2", after: { note_added: "x" }, reqId: "probe-req-2" });
  await A.commitAudited(benv, r1, [mut()]);
  const after1 = await db.prepare("SELECT display_name FROM users WHERE id = 'probe-user-2'").first();
  const n1 = (await db.prepare("SELECT COUNT(*) AS n FROM admin_audit_log").first()).n;
  check("#236", "healthy store: one mutation, exactly one audit row", after1.display_name === "probe-changed" && n1 === 1, { after1, n1 });

  // Force the audit insert to fail: the paired mutation must not happen.
  await db.prepare("UPDATE users SET display_name = NULL WHERE id = 'probe-user-2'").run();
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => (/INSERT INTO admin_audit_log/i.test(sql) ? realPrepare("INSERT INTO probe_missing_table VALUES (1)") : realPrepare(sql));
  const r2 = A.buildAuditRow(benv, { actor, action: "user.patch", targetId: "probe-user-2", reason: "probe", after: { is_admin: 1 }, reqId: "probe-req-3" });
  const err = await sqlErr(() => A.commitAudited(benv, r2, [mut()]));
  db.prepare = realPrepare;
  const after2 = await db.prepare("SELECT display_name FROM users WHERE id = 'probe-user-2'").first();
  check("#236", "failing audit insert: commit refused with audit_unavailable", /audit_unavailable/.test(err || ""), err);
  check("#236", "failing audit insert: the target row is unchanged", after2.display_name === null, after2);

  // Tamper evidence over a short chain.
  for (let i = 0; i < 4; i++) {
    await A.commitAudited(benv, A.buildAuditRow(benv, { actor, action: "user.note", targetId: "probe-user-2", after: { note_added: "n" + i }, reqId: "probe-chain-" + i }), []);
  }
  const ok = await A.verifyAuditStore(db);
  check("#236", "the hash chain verifies over the probe rows", ok.ok && ok.checked === 5, ok);
  const rows = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  const edited = rows.map((r) => ({ ...r })); edited[2].reason = "edited by probe";
  const del = rows.filter((r) => r.chain_seq !== 3);
  check("#236", "an edited row is detected", A.verifyAuditChain(edited).problems.some((p) => p.kind === "edited"));
  check("#236", "a deleted row is detected", A.verifyAuditChain(del).problems.some((p) => p.kind === "missing"));
  const upd = await sqlErr(() => db.prepare("UPDATE admin_audit_log SET reason = 'x' WHERE chain_seq = 1").run());
  const rm = await sqlErr(() => db.prepare("DELETE FROM admin_audit_log WHERE chain_seq = 1").run());
  check("#236", "the store itself refuses UPDATE and DELETE of audit rows (append-only)", !!upd && !!rm, { upd, rm });
});

// ── #238 identity: email is never an authorization input ────────────────────
await needs("#238", ["worker/lib/permissions.js"], async () => {
  const P = await load("worker/lib/permissions.js");
  const mk = (id, email, assignments) => ({ id, email, display_name: email, is_admin: 0, assignments });
  const ownerA = mk("probe-a", "same@example.test", [{ role_id: "owner", status: "active", expires_at: null, scope_json: null }]);
  const plainB = mk("probe-b", "same@example.test", []);
  const actions = Object.keys(P.PERMISSIONS);
  const diff = actions.filter((a) => P.authorize(ownerA, a, {}, { mode: "roles" }).allow === P.authorize({ ...ownerA, email: "changed@example.test", display_name: "x" }, a, {}, { mode: "roles" }).allow ? false : true);
  check("#238", `changing a principal's email changes no decision (${actions.length} actions)`, diff.length === 0, diff);
  const leaks = actions.filter((a) => P.authorize(plainB, a, {}, { mode: "roles" }).allow);
  check("#238", "a principal sharing an owner's email is granted nothing", leaks.length === 0, leaks);
  const copied = actions.filter((a) => P.authorize({ ...plainB, email: ownerA.email }, a, {}, { mode: "roles" }).allow !== false);
  check("#238", "two principals with one email value get independent decisions", copied.length === 0, copied);
  // Static: the decision modules never read identity-like fields.
  const { readFileSync } = await import("node:fs");
  const files = ["worker/lib/permissions.js", "worker/lib/roles.js", "worker/lib/step-up.js", "worker/lib/owner.js", "worker/lib/identity-link.js"].filter(has);
  // Field reads and table reads only. Permission names such as "leads.read"
  // are action identifiers, not reads of the leads table.
  const FORBIDDEN = [/\.(email|display_name)\b/, /\[["'](email|display_name)["']\]/, /\b(FROM|JOIN)\s+(alert_channels|leads)\b/i, /SELECT\b[^;]*\b(email|display_name)\b/i];
  const hits = [];
  for (const f of files) {
    readFileSync(path.join(ROOT, f), "utf8").split("\n").forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, "");
      if (FORBIDDEN.some((re) => re.test(code))) hits.push(`${f}:${i + 1}`);
    });
  }
  check("#238", `no authorization module reads email, display name, alert channels or leads (${files.length} files)`, hits.length === 0, hits);
});
await needs("#238", ["worker/lib/identity-link.js"], async () => {
  const L = await load("worker/lib/identity-link.js");
  const store = L.memoryLinkStore();
  const env = { IDENTITY_LINK_MODE: "enforce" };
  const none = await L.requireActiveLink(env, store, "probe-x", "roles.grant");
  check("#238", "enforce mode: a privileged action without a link → 403 identity_link_required", none.ok === false && none.status === 403 && none.body.error === "identity_link_required", none);
  const now = 1_765_000_000_000;
  for (const [status, code] of [["pending", "identity_link_pending"], ["suspended", "identity_link_suspended"], ["revoked", "identity_link_revoked"]]) {
    const d = L.linkDecision({ status, expires_at: null }, now);
    check("#238", `a ${status} link is refused with ${code}`, !d.ok && d.code === code, d);
  }
  const exp = L.linkDecision({ status: "active", expires_at: now - 1 }, now);
  check("#238", "an active link past its expiry is refused as expired", !exp.ok && exp.code === "identity_link_expired", exp);
  const optErr = await sqlErr(() => L.proposeLink(env, store, { principalId: "p", verifierId: "v", recordRef: "rec_x", adapter: { option: "passkey", methodClass: "passkey_remote", verify: () => true }, reason: "probe" }));
  check("#238", "no link can be created while the owner has not recorded the option", /identity_option_unrecorded/.test(optErr || ""), optErr);
  check("#238", "a wallet change does not carry a link to a new principal", L.linkForPrincipal([{ principal_id: "old" }], "new") === null);
  // Activation is a second-party action under step-up (#242), whatever option the owner records.
  const env2 = { IDENTITY_LINK_MODE: "enforce", IDENTITY_LINK_OPTION: "second_signer", IDENTITY_LINK_LIFETIME_MS: "86400000" };
  const st2 = L.memoryLinkStore();
  const adapter = { option: "second_signer", methodClass: "second_signer", verify: () => true };
  await L.proposeLink(env2, st2, { principalId: "probe-cand", verifierId: "probe-ver", recordRef: L.validRecordRef("rec_probe0001") ? "rec_probe0001" : "prv_probe0001", adapter, evidence: {}, reason: "probe", now });
  const noStep = await sqlErr(() => L.activateLink(env2, st2, { principalId: "probe-cand", actorId: "probe-ver", stepUp: null, reason: "probe", now }));
  check("#238/#242", "link activation without a step-up grant is refused (step_up_required)", /step_up_required/.test(noStep || ""), noStep);
  const self = await sqlErr(() => L.activateLink(env2, st2, { principalId: "probe-cand", actorId: "probe-cand", stepUp: { ok: true }, reason: "probe", now }));
  check("#238", "a candidate cannot activate their own link", /verifier_is_candidate/.test(self || ""), self);

});
await needs("#238", ["worker/lib/identity-link.js", "worker/lib/audit.js"], async () => {
  const A = await load("worker/lib/audit.js");
  const linkActions = Object.keys(A.ACTIONS).filter((a) => a.startsWith("identity."));
  record("#238", "link activation, expiry and revocation have durable audit actions in ACTIONS", linkActions.length >= 3 ? "pass" : "fail",
    linkActions.length >= 3 ? undefined : { found: linkActions, note: "identity-link.js returns audit objects, but audit.js does not classify identity.* actions, so commitAudited would refuse them" });
});

// ── #239 / #240 roles ────────────────────────────────────────────────────────
await needs("#239", ["worker/lib/permissions.js"], async () => {
  const P = await load("worker/lib/permissions.js");
  const now = 1_765_000_000_000;
  const as = (role, extra = {}) => ({ id: "probe-" + role, assignments: [{ role_id: role, status: "active", expires_at: null, scope_json: null, ...extra }] });
  const can = (p, a, r = {}) => P.authorize(p, a, r, { mode: "roles", now }).allow;
  const mutating = Object.entries(P.PERMISSIONS).filter(([, x]) => x.mutates).map(([a]) => a);
  const auditorMut = mutating.filter((a) => can(as("auditor"), a));
  check("#239", `auditor: no mutation allowed (${mutating.length} mutating actions)`, auditorMut.length === 0, auditorMut);
  check("#239", "auditor can read the audit log", can(as("auditor"), "audit.read"));
  const cfg = ["universe.configure", "licences.manage", "policy.update", "registry.endpoint.update", "routing.publish"];
  check("#239", "analyst cannot change configuration", cfg.every((a) => !can(as("analyst"), a)));
  check("#239", "infrastructure operator cannot promote a model", !can(as("infra_operator"), "model.promote"));
  check("#239", "model publisher cannot change source routing", !can(as("model_publisher"), "routing.publish") && !can(as("model_publisher"), "traffic.allocate"));
  check("#239", "data steward cannot grant roles", !can(as("data_steward"), "roles.grant"));
  check("#239", "unknown action is denied, even for the owner", !can(as("owner"), "probe.unknown.action"));
  check("#239", "expired assignment is denied at the next decision", !can(as("owner", { expires_at: now - 1 }), "roles.read"));
  check("#239", "scope mismatch is denied", !can(as("infra_operator", { scope_json: '{"chain":"ethereum"}' }), "registry.endpoint.update", { chain: "base" }));
  check("#239", "a proposer cannot approve their own promotion", !can(as("model_publisher"), "model.promote", { proposer_id: "probe-model_publisher" }));
  const once = Object.values(P.MATRIX).flat().every((a) => Object.hasOwn(P.PERMISSIONS, a));
  check("#239", "every matrix entry names a defined permission", once);
  const legacyOff = P.authorize({ id: "probe-flag", is_admin: 1, assignments: [] }, "users.read", {}, { mode: "roles", now });
  check("#239", "in roles mode the legacy flag grants nothing", legacyOff.allow === false, legacyOff);
});
await needs("#240", ["test/admin-authz.mjs", "worker/index.js"], async () => {
  const { readFileSync } = await import("node:fs");
  const idx = readFileSync(path.join(ROOT, "worker/index.js"), "utf8");
  const routes = new Set([...idx.matchAll(/["'`](\/api\/admin\/[A-Za-z0-9_\-/]*)/g)].map((m) => m[1].replace(/\/$/, "")));
  const suite = readFileSync(path.join(ROOT, "test/admin-authz.mjs"), "utf8");
  const missing = [...routes].filter((r) => !suite.includes(r));
  check("#240", `every /api/admin route literal in worker/index.js (${routes.size}) appears in the authorization suite`, missing.length === 0, missing);
});

// ── #242 step-up: policy coverage and the database guard ────────────────────
await needs("#242", ["worker/lib/step-up.js", "worker/lib/permissions.js", "test/d1.mjs"], async () => {
  const S = await load("worker/lib/step-up.js");
  const P = await load("worker/lib/permissions.js");
  const missing = Object.keys(P.PERMISSIONS).filter((a) => !Object.hasOwn(S.STEP_UP_POLICY, a));
  check("#242", `the policy lists every permission (${Object.keys(P.PERMISSIONS).length})`, missing.length === 0, missing);
  const mustBeYes = { credentials: ["credentials.rotate"], routing: ["routing.publish", "traffic.allocate"], model: ["model.promote", "model.rollback"], override: ["evidence.override"], roles: ["roles.grant", "roles.revoke", "recovery.execute"] };
  const no = Object.values(mustBeYes).flat().filter((a) => !S.policyFor(a).required);
  check("#242", "node credentials, source routing, model promotion/rollback, overrides, role grants/revocations and recovery all require step-up", no.length === 0, no);
  check("#242", "fails closed when the freshness window is unset", S.stepUpAvailability({ STEP_UP_METHODS: "wallet_signature" }).ok === false);
  check("#242", "fails closed when the mechanism is disabled", S.stepUpAvailability({ STEP_UP_METHODS: "none", STEP_UP_FRESHNESS_MS: "300000" }).ok === false);
  check("#242", "an altered payload has a different digest", S.payloadDigest("roles.grant", { principal_id: "p" }, { role_id: "auditor" }) !== S.payloadDigest("roles.grant", { principal_id: "p" }, { role_id: "owner" }));

  const { eip191Digest } = await load("worker/lib/auth.js");
  const db = await newDb();
  const env = { HEALTH_DB: db, STEP_UP_ENFORCE: "all", STEP_UP_FRESHNESS_MS: "300000", STEP_UP_METHODS: "wallet_signature", SIWE_DOMAIN: "defiscoring.com" };
  await addUser(db, "probe-su", 0x41);
  await addUser(db, "probe-other", 0x42);
  const principal = { id: "probe-su", primary_wallet: await addrFor(0x41) };
  const sign = (msg, n) => { const s = secp.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
  const now = 1_765_000_000_000;
  const resource = { principal_id: "probe-other" }, payload = { role_id: "auditor" };
  const ch = await S.issueChallenge(env, { principal, action: "roles.grant", resource, payload, now });
  const wrongSigner = await sqlErr(() => S.verifyChallenge(env, { principal, challengeId: ch.challengeId, signature: sign(ch.statement, 0x42), now: now + 1 }));
  check("#242", "a proof signed by another key is refused", /signature_mismatch/.test(wrongSigner || ""), wrongSigner);
  const g = await S.verifyChallenge(env, { principal, challengeId: ch.challengeId, signature: sign(ch.statement, 0x41), now: now + 2 });
  const okc = await S.checkStepUp(env, { principal, action: "roles.grant", resource, payload, grantId: g.grantId, now: now + 3 });
  check("#242", "a fresh grant for the exact change is accepted", okc.ok === true);
  const cross = await S.checkStepUp(env, { principal, action: "roles.revoke", resource, payload, grantId: g.grantId, now: now + 3 });
  check("#242", "the grant cannot be used for another action", cross.ok === false && cross.body.reason === "grant_action_mismatch", cross.body);
  const alt = await S.checkStepUp(env, { principal, action: "roles.grant", resource, payload: { role_id: "owner" }, grantId: g.grantId, now: now + 3 });
  check("#242", "the grant cannot be used for an altered payload", alt.ok === false && alt.body.reason === "grant_payload_mismatch", alt.body);
  const other = await S.checkStepUp(env, { principal: { id: "probe-other" }, action: "roles.grant", resource, payload, grantId: g.grantId, now: now + 3 });
  check("#242", "the grant cannot be used by another principal", other.ok === false && other.body.reason === "grant_principal_mismatch", other.body);
  const late = await S.checkStepUp(env, { principal, action: "roles.grant", resource, payload, grantId: g.grantId, now: now + 2 + 300000 });
  check("#242", "the grant is refused at the end of the freshness window", late.ok === false && late.body.reason === "grant_expired", late.body);
  await okc.consume(db, "probe-req", now + 4).run();
  const replayDb = await sqlErr(() => okc.consume(db, "probe-req-2", now + 5).run());
  check("#242", "the database refuses a second consumption (single use)", !!replayDb, replayDb);
  const replay = await S.checkStepUp(env, { principal, action: "roles.grant", resource, payload, grantId: g.grantId, now: now + 6 });
  check("#242", "a consumed grant is refused on replay", replay.ok === false && replay.body.reason === "grant_consumed", replay.body);
  const rebind = await sqlErr(() => db.prepare("UPDATE step_up_grants SET payload_digest = 'x' WHERE id = ?").bind(g.grantId).run());
  check("#242", "a grant's binding cannot be rewritten in the store", /step_up_binding_immutable/.test(rebind || ""), rebind);
  const audit = JSON.stringify(S.stepUpAuditRecord(okc.grant));
  check("#242", "the audit record carries no signature or statement", !/0x[0-9a-f]{120,}/i.test(audit) && !audit.includes(ch.statement.slice(0, 40)), audit);
});

// ── #243 last-owner guard at the database ────────────────────────────────────
await needs("#243", ["migrations/0031_owner_lifecycle.sql", "test/d1.mjs"], async () => {
  const db = await newDb();
  const now = 1_765_000_000_000;
  for (const [id, n] of [["probe-o1", 0x51], ["probe-o2", 0x52], ["probe-o3", 0x53]]) await addUser(db, id, n);
  const grant = (id, pid, extra = "") => db.prepare(`INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason${extra ? ", expires_at" : ""}) VALUES (?, ?, 'owner', 'active', 'probe', ?, 'probe'${extra ? ", ?" : ""})`)
    .bind(...[id, pid, now, ...(extra ? [extra] : [])]).run();
  await grant("ra1", "probe-o1");
  await grant("ra2", "probe-o2");
  await grant("ra3", "probe-o3", now + 86_400_000);   // an expiring owner never counts as durable
  const first = await sqlErr(() => db.prepare("UPDATE role_assignments SET status = 'revoked' WHERE id = 'ra2'").run());
  check("#243", "revoking one of two durable owners is allowed", first === null, first);
  const last = await sqlErr(() => db.prepare("UPDATE role_assignments SET status = 'revoked' WHERE id = 'ra1'").run());
  check("#243", "revoking the last durable owner is refused (last_owner), although an expiring owner exists", /last_owner/.test(last || ""), last);
  const delA = await sqlErr(() => db.prepare("DELETE FROM role_assignments WHERE id = 'ra1'").run());
  check("#243", "deleting the last owner's assignment is refused", /last_owner/.test(delA || ""), delA);
  const susp = await sqlErr(() => db.prepare("UPDATE users SET suspended_at = ? WHERE id = 'probe-o1'").bind(now).run());
  check("#243", "suspending the last owner is refused", /last_owner/.test(susp || ""), susp);
  const delU = await sqlErr(() => db.prepare("DELETE FROM users WHERE id = 'probe-o1'").run());
  check("#243", "deleting the last owner's user row is refused", /last_owner|FOREIGN KEY/.test(delU || ""), delU);
  const scope = await sqlErr(() => db.prepare(`UPDATE role_assignments SET scope_json = '{"env":"x"}' WHERE id = 'ra1'`).run());
  check("#243", "narrowing the last owner to a scope is refused", /last_owner/.test(scope || ""), scope);
  const owners = (await db.prepare("SELECT COUNT(*) AS n FROM role_assignments WHERE role_id = 'owner' AND status = 'active' AND expires_at IS NULL AND scope_json IS NULL").first()).n;
  check("#243", "exactly one durable owner remains", owners === 1, owners);
  // A batch that would remove both owners at once is refused as a whole.
  await db.prepare("UPDATE role_assignments SET status = 'active' WHERE id = 'ra2'").run();
  const both = await sqlErr(() => db.batch([
    db.prepare("UPDATE role_assignments SET status = 'revoked' WHERE id = 'ra1'"),
    db.prepare("UPDATE role_assignments SET status = 'revoked' WHERE id = 'ra2'"),
  ]));
  const after = (await db.prepare("SELECT COUNT(*) AS n FROM role_assignments WHERE role_id = 'owner' AND status = 'active' AND expires_at IS NULL").first()).n;
  check("#243", "one batch revoking both owners is refused and rolled back", /last_owner/.test(both || "") && after === 2, { both, after });
  const boot = (pid, aid, n) => async () => db.prepare("INSERT INTO owner_bootstrap (env, principal_id, assignment_id, wallet, completed_at, reason) VALUES ('probe', ?, ?, ?, ?, 'probe')")
    .bind(pid, aid, await addrFor(n), now).run();
  const once = await sqlErr(boot("probe-o1", "ra1", 0x51));
  const twice = await sqlErr(boot("probe-o2", "ra2", 0x52));
  const erase = await sqlErr(() => db.prepare("DELETE FROM owner_bootstrap WHERE env = 'probe'").run());
  check("#243", "bootstrap can happen only once per environment, and its record cannot be erased", once === null && /already_bootstrapped/.test(twice || "") && /owner_bootstrap_immutable/.test(erase || ""), { once, twice, erase });
});

// ── #244 read-only views ─────────────────────────────────────────────────────
await needs("#244", ["worker/lib/permissions.js"], async () => {
  const P = await load("worker/lib/permissions.js");
  check("#244", "the nodes console section offers no action to any role", P.CONSOLE_SECTIONS.nodes && P.CONSOLE_SECTIONS.nodes.actions.length === 0);
  const auditorView = P.consoleView(P.MATRIX.auditor);
  check("#244", "the auditor's console view has sections and no actions", auditorView.length > 0 && auditorView.every((s) => s.actions.length === 0), auditorView);
});
await needs("#244", ["worker/handlers/admin/universe-read.js", "worker/handlers/admin/models-read.js", "worker/handlers/admin/incidents-read.js"], async () => {
  const { readFileSync } = await import("node:fs");
  const files = ["universe-read", "models-read", "incidents-read"].map((n) => `worker/handlers/admin/${n}.js`);
  const writes = files.filter((f) => /\b(INSERT|UPDATE|DELETE)\s+(INTO|FROM|\w+\s+SET)|\.batch\(|commitAudited/i.test(readFileSync(path.join(ROOT, f), "utf8")));
  check("#244", "the three history view handlers contain no write statement", writes.length === 0, writes);
});

const counts = results.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
if (JSON_OUT) console.log(JSON.stringify({ root: path.basename(ROOT), counts, results }, null, 2));
else console.log(`governance-probes: ${counts.pass || 0} pass, ${counts.fail || 0} fail, ${counts.not_run || 0} not run`);
process.exit(counts.fail ? 1 : 0);
