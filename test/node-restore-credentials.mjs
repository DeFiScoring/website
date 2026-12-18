// Revocation survives a non-production restore (#257 restore rehearsal × #210 credentials).
//
// Runs the real credential module (worker/lib/chain/credentials.js, #360) and
// the real 0033 schema over the D1 shim, with fake values generated at runtime
// and the staging manifest fixture. Offline: fetch is disabled.
//
// Journey:
//   live      a reference resolves, is revoked while a request is in flight
//             (fail closed), and the table refuses to raise it again
//   plain     a point-in-time restore from a backup taken before the
//             revocation: recorded as an observation, not asserted
//   guarded   the rehearsal (revokedSince from the live inventory) applied
//             downgrade-only: revocation survives, routing stays off until
//             fresh revalidation, and revalidation does not revive it
//   isolated  a namespaced restore into preview retires every reference
//
// The module is imported optionally: on a base without #360 every check that
// needs it is reported as not applicable, not passed.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { rehearseRestore, canRouteAfterRestore } from "../scripts/node-manifest-check.mjs";
import { snapshotTables, restoreInto, applyRehearsalStates, secretSharedByLive, deleteSecret } from "./sim/restore-credentials.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const results = [];
const out = [];
const say = (s) => { out.push(s); console.log(s); };
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  say((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const na = [];
const notApplicable = (name, why) => { na.push({ name, why }); say("N/A   " + name + "  (" + why + ")"); };
const observations = [];
const observe = (id, facts) => { observations.push({ id, ...facts }); say("OBS   " + id + "  " + JSON.stringify(facts)); };

globalThis.fetch = async () => { throw new Error("network disabled"); };

const credPath = path.join(root, "worker/lib/chain/credentials.js");
const migration = path.join(root, "migrations/0033_chain_credentials.sql");
let C = null;
if (fs.existsSync(credPath) && fs.existsSync(migration)) C = await import("../worker/lib/chain/credentials.js");

const backup = JSON.parse(fs.readFileSync(path.join(here, "fixtures/node-manifests/staging.desired.json"), "utf8"));

// ---- manifest-only checks (always run) -------------------------------------------------
{
  const r = rehearseRestore(backup, { into: "production" });
  check("restore into production is refused before any credential work", !r.ok && r.refused === "restore_into_production", r);
}

if (!C) {
  for (const n of ["live", "plain", "guarded", "isolated", "production-class", "leak scan"])
    notApplicable(n, "worker/lib/chain/credentials.js or migration 0033 absent on this base (#360)");
} else {
  const { D1 } = await import("./d1.mjs");
  const { resolveCredential, withCredential, credentialInventory, fingerprint } = C;
  const fresh = () => new D1(path.join(root, "migrations"));
  const reason = async (fn) => { try { await fn(); return null; } catch (e) { return (e.detail && e.detail.reason) || e.code || String(e.message); } };
  const sqlErr = async (db, sql, ...b) => { try { await db.prepare(sql).bind(...b).run(); return null; } catch (e) { return String(e.message); } };

  // Fake values, built at runtime; never in source, never printed.
  const fake = (tag) => "fixture-" + tag + "-" + randomBytes(12).toString("hex");
  const VA = fake("a"), VB = fake("b"), VOLD = fake("old"), VP = fake("prod");
  // The secret store, as the worker sees it. Decision 2a deletes from it.
  const secrets = { FIXTURE_STAGING_A: VA, FIXTURE_STAGING_B: VB, FIXTURE_STAGING_OLD: VOLD, FIXTURE_PROD: VP };
  const env = (db, store = secrets) => ({ HEALTH_DB: db, ...store });
  const secretsRowOnly = { ...secrets };   // the store if revocation only changes the row

  const NET = "eip155:999999121", G = "0x" + "33".repeat(32);
  const T_BACKUP = 1_000_000, T_REVOKE = 2_000_000, T_RESTORE = 3_000_000, T_REVALIDATE = 3_500_000;

  const live = fresh();
  const run = (sql, ...b) => live.prepare(sql).bind(...b).run();
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-r','evm',?,?,'FXR',0,0)`, NET, G);
  for (const [id, prio] of [["ep-staging-node-a", 1], ["ep-staging-node-b", 2], ["ep-staging-prod", 3]]) {
    await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, "p-" + id, "p-" + id);
    await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
               VALUES (?, ?, 'fx-r', ?, ?, 'serving', 10000, ?, ?, 'pass', 0, 0)`, id, "p-" + id, "bind:fixture_" + id.replace(/-/g, "_"), prio, NET, G);
  }
  const cred = (ref, ep, secret, value, state, envClass = "fixture") =>
    run(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, activated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'fx', 0, 1, ?)`, ref, ep, secret, envClass, fingerprint(value), state, state === "active" ? 1 : null);
  // The staging manifest's three references, plus one production-class reference.
  await cred("cred:STAGING_CONNECTOR_OLD", "ep-staging-node-a", "FIXTURE_STAGING_OLD", VOLD, "retired");
  await cred("cred:STAGING_CONNECTOR_A", "ep-staging-node-a", "FIXTURE_STAGING_A", VA, "active");
  await cred("cred:STAGING_RELAY_B", "ep-staging-node-b", "FIXTURE_STAGING_B", VB, "active");
  await cred("cred:STAGING_PROD", "ep-staging-prod", "FIXTURE_PROD", VP, "active", "production");

  // ---- backup, taken before the revocation ---------------------------------------------
  const snap = await snapshotTables(live);
  check("backup holds the reference as active", snap.chain_credentials.find((r) => r.ref === "cred:STAGING_CONNECTOR_A").state === "active");

  // ---- live: revoke while a request is in flight -------------------------------------
  {
    const before = await C.resolveCredential(env(live), "ep-staging-node-a", { now: T_BACKUP });
    check("live: the reference resolves before revocation (real resolveCredential)", before && before.ref === "cred:STAGING_CONNECTOR_A" && before.value === VA);
    // Revocation as the table's own edge (active → revoked). The admin path
    // (session, permission, step-up, audit) is #360's own suite.
    const inflight = await reason(() => withCredential(env(live), "ep-staging-node-a", async () => {
      await run("UPDATE chain_credentials SET state = 'revoked', revoked_at = ? WHERE ref = 'cred:STAGING_CONNECTOR_A'", T_REVOKE);
      return "result-from-node";
    }, { now: T_REVOKE, clock: () => T_REVOKE }));
    check("live: a request in flight across the revocation fails closed (revoked_in_flight)", inflight === "revoked_in_flight", inflight);
    const after = await reason(() => resolveCredential(env(live), "ep-staging-node-a", { now: T_REVOKE }));
    check("live: the next resolve is refused (no_active_credential)", after === "no_active_credential", after);
    const raise = await sqlErr(live, "UPDATE chain_credentials SET state = 'active' WHERE ref = 'cred:STAGING_CONNECTOR_A'");
    check("live: the table refuses to raise a revoked reference (credential_transition)", /credential_transition/.test(raise || ""), raise);
  }

  // ---- plain point-in-time restore: observation --------------------------------------
  {
    const plain = await restoreInto(fresh(), snap);
    const got = await C.resolveCredential(env(plain, secretsRowOnly), "ep-staging-node-a", { now: T_RESTORE }).catch((e) => ({ refused: e.detail && e.detail.reason }));
    observe("O-plain-restore", {
      revoked_ref_resolves_again: !!(got && got.ref === "cred:STAGING_CONNECTOR_A"),
      fingerprint_still_matches: !!(got && got.fingerprint === fingerprint(VA)),
      note: "row-only revocation: the secret value is still in the secret store (the hole decision 2a closes)",
    });
    check("plain: the observation was evaluated against the real module", observations.length === 1);
  }

  // ---- decision 2a: revocation also deletes the secret value ---------------------------------
  {
    check("2a: the shared-secret check is the production one (credentials.js), not a test copy", secretSharedByLive === C.secretSharedByLive);
    const shared = await secretSharedByLive(live, "cred:STAGING_CONNECTOR_A");
    check("2a: deleting the revoked reference's secret is safe (no live reference names the same secret)", shared.length === 0, shared);
    check("2a: the secret value is deleted from the store at revocation", deleteSecret(secrets, "FIXTURE_STAGING_A") && !("FIXTURE_STAGING_A" in secrets));
    const plain = await restoreInto(fresh(), snap);
    const restoredRow = await plain.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:STAGING_CONNECTOR_A'").first("state");
    const r = await reason(() => resolveCredential(env(plain), "ep-staging-node-a", { now: T_RESTORE }));
    check("2a: a plain point-in-time restore brings the row back active, but it fails closed (secret_missing)", restoredRow === "active" && r === "secret_missing", { restoredRow, r });
    const w = await reason(() => withCredential(env(plain), "ep-staging-node-a", async () => "never-called", { now: T_RESTORE, clock: () => T_RESTORE }));
    check("2a: withCredential refuses before calling out", w === "secret_missing", w);
    const b = await resolveCredential(env(plain), "ep-staging-node-b", { now: T_RESTORE });
    check("2a: other endpoints' references are unaffected", b && b.ref === "cred:STAGING_RELAY_B");
    // A second reference naming the same secret: deletion must be refused.
    const db = await restoreInto(fresh(), snap);
    await db.prepare(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, state, created_by, created_at) VALUES ('cred:STAGING_SHARED', 'ep-staging-node-b', 'FIXTURE_STAGING_B', 'fixture', 'pending_verification', 'fx', 0)`).run();
    const sharedB = await secretSharedByLive(db, "cred:STAGING_RELAY_B");
    check("2a: a secret another live reference names is reported, so its deletion is held", JSON.stringify(sharedB) === JSON.stringify(["cred:STAGING_SHARED"]), sharedB);
  }

  // ---- guarded restore into staging (same environment) -------------------------------
  let rehearsal;
  {
    const inv = await credentialInventory(live, { now: T_RESTORE });
    const revokedSince = inv.filter((c) => c.state === "revoked").map((c) => c.ref);
    const retiredSince = inv.filter((c) => c.state === "retired").map((c) => c.ref);
    check("guarded: revokedSince comes from the live inventory before restore (real credentialInventory)",
      JSON.stringify(revokedSince) === JSON.stringify(["cred:STAGING_CONNECTOR_A"]), revokedSince);
    rehearsal = rehearseRestore(backup, { into: "staging", revokedSince, retiredSince, restoredAt: T_RESTORE });
    check("guarded: the rehearsal keeps the revocation", rehearsal.ok && rehearsal.kept_revoked.includes("cred:STAGING_CONNECTOR_A"), rehearsal.kept_revoked);
    check("guarded: routing starts disabled", rehearsal.routing === "disabled");

    const db = await restoreInto(fresh(), snap);
    const changed = await applyRehearsalStates(db, rehearsal, T_RESTORE);
    check("guarded: exactly the revoked reference is lowered (active → revoked)",
      JSON.stringify(changed) === JSON.stringify([{ ref: "cred:STAGING_CONNECTOR_A", from: "active", to: "revoked" }]), changed);
    const again = await applyRehearsalStates(db, rehearsal, T_RESTORE);
    check("guarded: applying twice changes nothing", again.length === 0, again);
    const a = await reason(() => resolveCredential(env(db), "ep-staging-node-a", { now: T_RESTORE }));
    check("guarded: the revoked reference does not resolve after restore", a === "no_active_credential", a);
    const b = await resolveCredential(env(db), "ep-staging-node-b", { now: T_RESTORE });
    check("guarded: an unrevoked reference in the same environment still resolves", b && b.ref === "cred:STAGING_RELAY_B");

    const none = canRouteAfterRestore(rehearsal, []);
    check("guarded: routing stays off without revalidation", !none.ok && none.reasons.every((x) => /revalidation_missing$/.test(x)), none.reasons);
    const stale = canRouteAfterRestore(rehearsal, rehearsal.restored.network_targets.map((t) => ({ endpoint: t.endpoint, verified_at: T_REVOKE, identity: "pass", checkpoint_match: true })));
    check("guarded: evidence from before the restore is stale", !stale.ok && stale.reasons.every((x) => /revalidation_stale$/.test(x)), stale.reasons);
    const fresh1 = canRouteAfterRestore(rehearsal, rehearsal.restored.network_targets.map((t) => ({ endpoint: t.endpoint, verified_at: T_REVALIDATE, identity: "pass", checkpoint_match: true })));
    check("guarded: fresh revalidation allows routing to be re-enabled", fresh1.ok, fresh1);
    const a2 = await reason(() => resolveCredential(env(db), "ep-staging-node-a", { now: T_REVALIDATE }));
    check("guarded: revalidation does not revive the revoked reference", a2 === "no_active_credential", a2);
    const inv2 = await credentialInventory(db, { now: T_REVALIDATE });
    check("guarded: the inventory shows the reference revoked, with its time",
      inv2.some((c) => c.ref === "cred:STAGING_CONNECTOR_A" && c.state === "revoked" && c.revoked_at === T_RESTORE), inv2.map((c) => [c.ref, c.state]));
  }

  // ---- downgrade-only, through the table's edges ------------------------------------
  {
    const db = await restoreInto(fresh(), snap);
    const raise = { ok: true, restored: { credential_refs: [{ ref: "cred:STAGING_CONNECTOR_OLD", state: "active" }] } };
    const changed = await applyRehearsalStates(db, raise, T_RESTORE);
    const old = await db.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:STAGING_CONNECTOR_OLD'").first("state");
    check("downgrade-only: a rehearsal calling a retired reference active does not raise it", changed.length === 0 && old === "retired", { changed, old });
  }

  // ---- isolated namespace restore into preview ---------------------------------------
  {
    const inv = await credentialInventory(live, { now: T_RESTORE });
    const r = rehearseRestore(backup, { into: "preview", revokedSince: inv.filter((c) => c.state === "revoked").map((c) => c.ref), restoredAt: T_RESTORE });
    check("isolated: the rehearsal re-scopes into preview", r.ok && r.namespaced && r.into === "preview", r.refused);
    // The namespaced manifest re-scopes ids but not credential refs (cred:NAME has no env prefix).
    const db = await restoreInto(fresh(), snap);
    const changed = await applyRehearsalStates(db, r, T_RESTORE);
    check("isolated: every live reference is lowered (A revoked; B retired via retiring)",
      JSON.stringify(changed) === JSON.stringify([
        { ref: "cred:STAGING_CONNECTOR_A", from: "active", to: "revoked" },
        { ref: "cred:STAGING_RELAY_B", from: "active", to: "retired" },
      ]), changed);
    const ra = await reason(() => resolveCredential(env(db), "ep-staging-node-a", { now: T_RESTORE }));
    const rb = await reason(() => resolveCredential(env(db), "ep-staging-node-b", { now: T_RESTORE }));
    check("isolated: no manifest reference resolves in the namespace", ra === "no_active_credential" && rb === "no_active_credential", { ra, rb });
    const ok = canRouteAfterRestore(r, r.restored.network_targets.map((t) => ({ endpoint: t.endpoint, verified_at: T_REVALIDATE, identity: "pass", checkpoint_match: true })));
    const rb2 = await reason(() => resolveCredential(env(db), "ep-staging-node-b", { now: T_REVALIDATE }));
    check("isolated: revalidation re-enables routing to simulator targets only; credentials still need a new reference",
      ok.ok && r.restored.network_targets.every((t) => t.via === "simulator") && rb2 === "no_active_credential", { ok: ok.ok, rb2 });
    const raise = await sqlErr(db, "UPDATE chain_credentials SET state = 'active' WHERE ref = 'cred:STAGING_RELAY_B'");
    check("isolated: a retired reference cannot be raised again (credential_transition)", /credential_transition/.test(raise || ""), raise);
  }

  // ---- production-class reference restored outside production -----------------------
  {
    const db = await restoreInto(fresh(), snap);
    const p = await reason(() => resolveCredential(env(db), "ep-staging-prod", { now: T_RESTORE }));
    check("production-class: a restored production reference does not resolve until step-up is enforced", p === "production_not_enabled", p);
  }

  // ---- leak scan --------------------------------------------------------------------
  {
    const ledger = JSON.stringify({ observations, results, out });
    check("leak scan: no fake value appears in output or ledger", ![VA, VB, VOLD, VP].some((v) => ledger.includes(v)));
  }
}

// ---- evidence ledger ----------------------------------------------------------------------
if (process.env.NODE_RESTORE_CRED_OUT) {
  const sha = (f) => fs.existsSync(path.join(root, f)) ? createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex").slice(0, 12) : null;
  fs.writeFileSync(process.env.NODE_RESTORE_CRED_OUT, JSON.stringify({
    suite: "node-restore-credentials",
    modules: Object.fromEntries(["worker/lib/chain/credentials.js", "migrations/0033_chain_credentials.sql", "scripts/node-manifest-check.mjs", "test/sim/restore-credentials.mjs"].map((f) => [f, sha(f)])),
    results, not_applicable: na, observations,
  }, null, 2) + "\n");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nnot applicable: ${na.length}, observations: ${observations.length}`);
console.log(`node-restore-credentials: ${results.length - failed}/${results.length} passed${na.length ? `, ${na.length} not applicable yet` : ""}`);
process.exit(failed ? 1 : 0);
