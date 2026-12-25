// Node control-plane manifest preflight and drift (#257, simulator slice).
// Offline: reads only sanitized fixtures under test/fixtures/node-manifests.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { preflight, reconcile, canDispatchRealWork, rehearseRestore, canRouteAfterRestore, redact, revisionOf, STATUSES } from "../scripts/node-manifest-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dir = path.join(here, "fixtures/node-manifests");
const load = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const codes = (r) => r.errors.map((e) => e.code);

const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// ---- fixtures are sanitized ------------------------------------------------------
{
  const files = fs.readdirSync(dir);
  for (const f of files) {
    const m = load(f);
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    check(`fixture ${f}: no URL, account/resource id, IP, hostname or secret-shaped value`,
      !/[a-z]+:\/\/|\b[0-9a-f]{32}\b|[0-9a-f]{8}-[0-9a-f]{4}-|\b(?:\d{1,3}\.){3}\d{1,3}\b|\.(com|net|org|io|dev)\b|sk_live|eyJ|AKIA/i.test(raw), f);
    if (f.endsWith(".desired.json")) check(`fixture ${f}: passes preflight`, preflight(m).ok, preflight(m).errors);
  }
  const wr = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
  const acct = (wr.match(/"account_id"\s*:\s*"([^"]+)"/) || [])[1];
  check("no fixture contains a value from wrangler.jsonc ids", !files.some((f) => acct && fs.readFileSync(path.join(dir, f), "utf8").includes(acct)), null);
}

// ---- preflight failures (redacted fixtures with one defect each) -------------------
{
  const staging = load("staging.desired.json");
  const cases = [
    ["a missing required binding", (m) => { m.bindings = m.bindings.filter((b) => b.name !== "NODE_RELAY"); }, "missing_binding"],
    ["a cross-environment reference", (m) => { m.bindings.find((b) => b.name === "HEALTH_DB").ref = "d1:production/health"; }, "cross_environment_reference"],
    ["a cross-environment consumer", (m) => { m.consumers.push({ queue: "queue:production/node-dispatch", service: "svc:staging/node-reader" }); m.allowed.consumers = clone(m.consumers); }, "cross_environment_reference"],
    ["an unexpected consumer", (m) => { m.consumers.push({ queue: "queue:staging/node-dispatch", service: "svc:staging/unknown" }); }, "unexpected_consumer"],
    ["an unexpected trigger", (m) => { m.triggers.push({ cron: "* * * * *", job: "node-probe" }); }, "unexpected_trigger"],
    ["excessive scope on the relay", (m) => { m.bindings.find((b) => b.name === "NODE_RELAY").scope.push("write:chain"); }, "excessive_scope"],
    ["excessive scope on the database", (m) => { m.bindings.find((b) => b.name === "HEALTH_DB").scope.push("admin"); }, "excessive_scope"],
    ["a URL instead of a reference", (m) => { m.network_targets[0].endpoint = "https://node-a.example.com:8545"; }, "url_value"],
    ["an account-id-shaped value", (m) => { m.service_identity = "0123456789abcdef0123456789abcdef"; }, "account_id_like_value"],
    ["a secret-shaped value", (m) => { m.credential_refs[0].ref = "sk_live_abc"; }, "secret_like_value"],
    ["an IP address", (m) => { m.network_targets[0].endpoint = "ep:staging/10.0.0.12"; }, "ip_address_value"],
    ["an unknown binding type", (m) => { m.bindings.push({ name: "X", type: "durable_object", ref: "do:staging/x" }); }, "unknown_binding_type"],
    ["an unknown environment", (m) => { m.environment = "qa"; }, "unknown_environment"],
  ];
  for (const [label, mutate, code] of cases) {
    const m = clone(staging); mutate(m);
    const r = preflight(m);
    check(`preflight fails on ${label} (${code})`, !r.ok && codes(r).includes(code), r.errors);
    check(`preflight error for ${label} names a path, never the value`, r.errors.every((e) => Object.keys(e).sort().join() === "code,path"), r.errors);
  }
  const preview = load("preview.desired.json");
  const p1 = clone(preview); p1.network_targets.push({ endpoint: "ep:preview/node-a", via: "connector" });
  check("preview with a real (connector) target fails preflight", codes(preflight(p1)).includes("live_target_in_isolated_env"), preflight(p1).errors);
  const p2 = clone(preview); p2.bindings.push({ name: "NODE_DISPATCH", type: "queue_producer", ref: "queue:preview/node-dispatch", scope: ["dispatch:node-read"] });
  check("preview with a dispatch binding fails preflight", codes(preflight(p2)).includes("dispatch_binding_in_isolated_env"), preflight(p2).errors);
  const p3 = clone(preview); p3.credential_refs.push({ ref: "cred:STAGING_CONNECTOR_A", state: "active" });
  check("preview with a live credential reference fails preflight", codes(preflight(p3)).includes("live_credential_in_isolated_env"), preflight(p3).errors);
  const p5 = clone(preview); p5.credential_refs.push({ ref: "cred:SIM_A", state: "retired", value: "plainlookingword" });
  const e5 = preflight(p5).errors, r5 = reconcile(clone(preview), p5);
  check("a credential reference with any extra field fails preflight, and neither the field nor its value is echoed",
    codes(preflight(p5)).includes("unknown_credential_field") && !/plainlookingword|"value"/.test(JSON.stringify(e5)), e5);
  check("the same field seen in an effective manifest blocks it, without echoing the value", r5.status === "blocked" && !JSON.stringify(r5.diff).includes("plainlookingword"), r5);
  const p4 = clone(preview); p4.activation = "live";
  check("preview cannot declare live activation", codes(preflight(p4)).includes("activation_not_allowed"), preflight(p4).errors);
}

// ---- local dry run and drift -------------------------------------------------------
{
  const local = reconcile(load("local-sim.desired.json"), clone(load("local-sim.desired.json")));
  check("local-sim dry run succeeds offline with status isolated", local.status === "isolated" && local.diff.length === 0, local);
  const desired = load("staging.desired.json"), eff = load("staging.effective.json");
  const ok = reconcile(clone(desired), clone(eff));
  check("staging, effective equals desired → ready", ok.status === "ready" && ok.diff.length === 0, ok);
  check("revision ids are stable content hashes", ok.desired_revision === revisionOf(clone(desired)) && /^rev_[0-9a-f]{16}$/.test(ok.desired_revision), ok.desired_revision);
  check("status vocabulary is the issue's", STATUSES.join() === "awaiting_binding,isolated,ready,drifted,blocked", STATUSES);

  const drifted = clone(eff);
  drifted.consumers.push({ queue: "queue:staging/node-dispatch", service: "svc:staging/surprise" });
  drifted.triggers.push({ cron: "* * * * *", job: "node-probe" });
  drifted.migrations.latest = "0016";
  drifted.bindings.find((b) => b.name === "NODE_RELAY").scope = ["read:chain", "write:chain"];
  drifted.network_targets.push({ endpoint: "ep:staging/node-c", via: "connector" });
  const before = JSON.stringify(drifted);
  const r = reconcile(clone(desired), drifted);
  const kinds = r.diff.map((x) => `${x.path}:${x.kind}`);
  check("drifted staging → drifted, with an actionable diff", r.status === "drifted" &&
    ["consumers:unexpected", "triggers:unexpected", "migrations.latest:behind", "bindings.NODE_RELAY.scope:changed", "network_targets.ep:staging/node-c:unexpected"].every((k) => kinds.includes(k)), kinds);
  check("reconciliation does not mutate the effective configuration", JSON.stringify(drifted) === before && Object.isFrozen(drifted), null);
  let threw = false;
  try { drifted.activation = "live"; } catch { threw = true; }
  check("inputs are frozen: an attempted in-place fix throws", threw || drifted.activation === "shadow", drifted.activation);

  const missing = clone(eff); missing.bindings = missing.bindings.filter((b) => b.name !== "NODE_DISPATCH");
  check("a required binding not yet bound → awaiting_binding", reconcile(clone(desired), missing).status === "awaiting_binding", reconcile(clone(desired), missing).diff);
  check("no effective observation yet → awaiting_binding", reconcile(clone(desired), null).status === "awaiting_binding", null);

  const leaked = clone(eff); leaked.network_targets[0].endpoint = "https://10.1.2.3:8545";
  const lr = reconcile(clone(desired), leaked);
  check("an effective manifest with a URL/IP is blocked, and the diff carries no value", lr.status === "blocked" && !JSON.stringify(lr).includes("10.1.2.3") && !JSON.stringify(lr).includes("https"), lr);
  const xenv = clone(eff); xenv.bindings.find((b) => b.name === "HEALTH_DB").ref = "d1:production/health";
  check("an effective binding pointing at another environment is blocked", reconcile(clone(desired), xenv).status === "blocked", reconcile(clone(desired), xenv).diff);
  const reactivated = clone(eff); reactivated.credential_refs.find((c) => c.ref === "cred:STAGING_CONNECTOR_OLD").state = "active";
  const rr = reconcile(clone(desired), reactivated);
  check("a retired credential seen active is blocked (retired_credential_active)", rr.status === "blocked" && rr.diff.some((x) => x.kind === "retired_credential_active"), rr.diff);
  check("redaction replaces secret-shaped strings", redact({ a: "https://x.example.com", b: "svc:staging/x", c: "sk_live_1" }).a === "[redacted]" && redact({ b: "svc:staging/x" }).b === "svc:staging/x" && redact({ c: "sk_live_1" }).c === "[redacted]", null);
}

// ---- dispatch gate -----------------------------------------------------------------
{
  const preview = load("preview.desired.json");
  const pv = canDispatchRealWork(clone(preview), clone(preview));
  check("an unbound preview cannot dispatch real work", !pv.ok && pv.reasons.includes("isolated_environment") && pv.reasons.includes("no_dispatch_binding") && pv.reasons.includes("no_real_target"), pv);
  const prod = load("production.desired.json");
  const pr = canDispatchRealWork(clone(prod), clone(prod));
  check("production declared isolated cannot dispatch", !pr.ok && pr.reasons.includes("activation_isolated"), pr);
  const st = canDispatchRealWork(load("staging.desired.json"), load("staging.effective.json"));
  check("reconciled staging in shadow with a connector target may dispatch", st.ok, st);
  const drift = load("staging.effective.json"); drift.migrations.latest = "0016";
  check("drifted staging may not dispatch", !canDispatchRealWork(load("staging.desired.json"), drift).ok, null);
}

// ---- restore rehearsal ---------------------------------------------------------------
{
  const backup = load("staging.desired.json"); // taken while CONNECTOR_A was active
  const rest = rehearseRestore(backup, { retiredSince: ["cred:STAGING_CONNECTOR_A"], effective: load("staging.effective.json") });
  check("restore starts with routing disabled (activation isolated)", rest.restored.activation === "isolated" && rest.routing === "disabled", rest.restored.activation);
  check("a credential retired after the backup stays retired after restore", rest.kept_retired.includes("cred:STAGING_CONNECTOR_A") && rest.restored.credential_refs.find((c) => c.ref === "cred:STAGING_CONNECTOR_A").state === "retired", rest.restored.credential_refs);
  check("restore revalidates against the effective state: a retired credential still active there blocks", rest.reconcile.status === "blocked" && rest.reconcile.diff.some((x) => x.kind === "retired_credential_active") && rest.reconcile.diff.some((x) => x.path === "activation"), rest.reconcile);
  const effRetired = load("staging.effective.json"); effRetired.credential_refs.find((c) => c.ref === "cred:STAGING_CONNECTOR_A").state = "retired";
  const rest3 = rehearseRestore(load("staging.desired.json"), { retiredSince: ["cred:STAGING_CONNECTOR_A"], effective: effRetired });
  check("once the effective credential is retired too, restore reports drift (activation) and is still not ready", rest3.reconcile.status === "drifted" && !canDispatchRealWork(rest3.restored, effRetired).ok, rest3.reconcile);
  const rest2 = rehearseRestore(load("staging.desired.json"), { retiredSince: ["cred:STAGING_CONNECTOR_A"], effective: null });
  check("restore with nothing bound yet is awaiting_binding, and cannot dispatch", rest2.reconcile.status === "awaiting_binding" && !canDispatchRealWork(rest2.restored, null).ok, rest2.reconcile.status);
  check("the restored revision differs from the backup's (activation and credential state changed)", rest.revision !== revisionOf(load("staging.desired.json")), null);
}

// ---- restore: non-production only, sticky revocation, revalidation before routing -------
{
  const T0 = 1_000;
  const prod = load("production.desired.json"), stg = load("staging.desired.json");
  const intoProd = rehearseRestore(prod, { restoredAt: T0 });
  check("restore into production is refused (owner action, not a rehearsal)", !intoProd.ok && intoProd.refused === "restore_into_production" && intoProd.routing === "disabled", intoProd);
  check("restore of a staging backup into production is refused too", rehearseRestore(stg, { into: "production" }).refused === "restore_into_production");
  check("cross-environment restore into a non-isolated target is refused", rehearseRestore(prod, { into: "staging" }).refused === "cross_environment_restore_needs_isolated_target");

  // Production backup rehearsed in an isolated preview namespace.
  const ns = rehearseRestore(prod, { into: "preview", revokedSince: [prod.credential_refs[0].ref], restoredAt: T0 });
  const nsText = JSON.stringify(ns.restored);
  check("namespace restore: every reference re-scoped to preview, nothing left pointing at production", ns.ok && ns.namespaced && !/:production\//.test(nsText) && ns.restored.environment === "preview", nsText.match(/[a-z]+:production\/[^"]*/));
  check("namespace restore: only simulator targets, no dispatch binding, no active credential", ns.restored.network_targets.every((t) => t.via === "simulator")
    && !ns.restored.bindings.some((b) => ["queue_producer", "service"].includes(b.type)) && ns.restored.credential_refs.every((c) => c.state !== "active"), ns.restored);
  check("namespace restore passes preflight as an isolated environment", ns.reconcile.preflight.ok && ns.reconcile.status !== "blocked", ns.reconcile.preflight);
  check("namespace restore cannot dispatch real work", !canDispatchRealWork(ns.restored, ns.restored).ok);
  check("namespace restore keeps a revocation taken after the backup as revoked", ns.kept_revoked.includes(prod.credential_refs[0].ref));

  // Same-environment staging restore with a revocation after the backup.
  const revokedRef = "cred:STAGING_RELAY_B";
  const eff = load("staging.effective.json");
  const r = rehearseRestore(stg, { revokedSince: [revokedRef], effective: eff, restoredAt: T0 });
  check("a credential revoked after the backup is revoked in the restored manifest, even though the backup had it active",
    stg.credential_refs.find((c) => c.ref === revokedRef).state === "active" && r.restored.credential_refs.find((c) => c.ref === revokedRef).state === "revoked" && r.kept_revoked.includes(revokedRef));
  check("restored revoked credential still active in the effective state → blocked (revoked_credential_active)", r.reconcile.status === "blocked" && r.reconcile.diff.some((x) => x.kind === "revoked_credential_active"), r.reconcile.diff);
  const effRevoked = clone(eff); effRevoked.credential_refs = effRevoked.credential_refs.map((c) => (c.ref === revokedRef ? { ...c, state: "revoked" } : c));
  const r2 = rehearseRestore(stg, { revokedSince: [revokedRef], effective: effRevoked, restoredAt: T0 });
  check("restoring the same backup again never reactivates the revoked reference", r2.restored.credential_refs.find((c) => c.ref === revokedRef).state === "revoked" && r2.reconcile.status !== "blocked", r2.reconcile.status);
  const twice = rehearseRestore(r2.restored, { effective: effRevoked, restoredAt: T0 + 1 });
  check("revoked wins over retired: a reference listed in both stays revoked", rehearseRestore(stg, { revokedSince: [revokedRef], retiredSince: [revokedRef], restoredAt: T0 }).restored.credential_refs.find((c) => c.ref === revokedRef).state === "revoked");
  check("a reference already revoked in the backup stays revoked when later listed as retired", rehearseRestore(r2.restored, { retiredSince: [revokedRef], restoredAt: T0 }).restored.credential_refs.find((c) => c.ref === revokedRef).state === "revoked");
  check("a restore of a restored manifest keeps it revoked (no revokedSince needed)", twice.restored.credential_refs.find((c) => c.ref === revokedRef).state === "revoked");

  // Revalidation gate.
  const targets = r2.restored.network_targets.map((t) => t.endpoint);
  check("every restored network target starts with revalidation pending after the restore time", r2.revalidation.length === targets.length && r2.revalidation.every((v) => v.status === "pending" && v.after === T0));
  const gate = (ev) => canRouteAfterRestore(r2, ev);
  const fresh = (ep, extra = {}) => ({ endpoint: ep, verified_at: T0 + 10, identity: "pass", checkpoint_match: true, ...extra });
  check("no evidence → routing stays disabled (revalidation_missing for each target)", !gate([]).ok && gate([]).targets.every((t) => t.reason === "revalidation_missing"), gate([]));
  check("evidence from before the restore does not count (revalidation_stale)", gate(targets.map((ep) => fresh(ep, { verified_at: T0 - 1 }))).targets.every((t) => t.reason === "revalidation_stale"));
  check("evidence exactly at the restore time does not count either", gate(targets.map((ep) => fresh(ep, { verified_at: T0 }))).targets.every((t) => t.reason === "revalidation_stale"));
  check("a failed identity check blocks that target only", (() => { const g = gate([fresh(targets[0], { identity: "fail" }), ...targets.slice(1).map((ep) => fresh(ep))]); return !g.ok && g.targets[0].reason === "identity_failed" && g.targets.slice(1).every((t) => t.ok); })());
  check("a checkpoint hash mismatch blocks routing", gate(targets.map((ep, k) => fresh(ep, { checkpoint_match: k !== 0 }))).targets[0].reason === "checkpoint_mismatch");
  check("fresh passing evidence for every target → may route (still a separate authorized step)", gate(targets.map((ep) => fresh(ep))).ok, gate(targets.map((ep) => fresh(ep))));
  check("the newest evidence per target wins (old pass, newer fail → fail)", gate([fresh(targets[0]), fresh(targets[0], { verified_at: T0 + 20, identity: "fail" }), ...targets.slice(1).map((ep) => fresh(ep))]).targets[0].reason === "identity_failed");
  check("a blocked reconcile is never routable, whatever the evidence", !canRouteAfterRestore(r, targets.map((ep) => fresh(ep))).ok && canRouteAfterRestore(r, targets.map((ep) => fresh(ep))).reasons.includes("reconcile_blocked"));
  check("a refused restore can never route", !canRouteAfterRestore(intoProd, []).ok);
}

// ---- CLI -----------------------------------------------------------------------------
{
  const run = (...args) => {
    try { return { code: 0, out: execFileSync(process.execPath, [path.join(root, "scripts/node-manifest-check.mjs"), ...args], { encoding: "utf8" }) }; }
    catch (e) { return { code: e.status, out: e.stdout }; }
  };
  const a = run(path.join(dir, "staging.desired.json"), path.join(dir, "staging.effective.json"));
  check("CLI: ready exits 0 and prints the status", a.code === 0 && JSON.parse(a.out).status === "ready", a);
  const b = run(path.join(dir, "staging.desired.json"));
  check("CLI: no effective manifest exits 2 (awaiting_binding)", b.code === 2 && JSON.parse(b.out).status === "awaiting_binding", b);
  const tmp = path.join(here, ".node-manifest-tmp.json");
  const planted = "https://n.example.com"; // a raw endpoint the CLI must refuse and never echo
  const bad = load("staging.desired.json"); bad.network_targets[0].endpoint = planted;
  fs.writeFileSync(tmp, JSON.stringify(bad));
  try {
    const c = run(tmp);
    check("CLI: a blocked manifest exits 1 without echoing the value", c.code === 1 && JSON.parse(c.out).status === "blocked" && !c.out.includes(new URL(planted).hostname), c);
  } finally { fs.unlinkSync(tmp); }
}

// ---- CLI restore mode is read-only and redacted ----------------------------------------
{
  const ro = fs.mkdtempSync(path.join(here, ".node-manifest-ro-"));
  try {
    for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, f), path.join(ro, f));
    fs.chmodSync(ro, 0o555);
    const before = fs.readdirSync(ro).map((f) => f + ":" + fs.statSync(path.join(ro, f)).mtimeMs).join();
    const cli = (...args) => { try { return { code: 0, out: execFileSync(process.execPath, [path.join(root, "scripts/node-manifest-check.mjs"), ...args], { encoding: "utf8", cwd: ro }) }; } catch (e) { return { code: e.status, out: e.stdout }; } };
    const a = cli("--restore", path.join(ro, "production.desired.json"), "--into", "preview", "--revoked", "cred:PRODUCTION_CONNECTOR_A");
    const o = a.code === 0 ? JSON.parse(a.out) : null;
    check("CLI --restore into preview: exit 0, routing disabled, revalidation pending, namespaced", o && o.routing === "disabled" && o.namespaced && o.kept_revoked.includes("cred:PRODUCTION_CONNECTOR_A") && o.revalidation.every((v) => v.status === "pending"), a);
    const b = cli("--restore", path.join(ro, "production.desired.json"));
    check("CLI --restore into production: exit 1, refused", b.code === 1 && JSON.parse(b.out).refused === "restore_into_production", b);
    const c = cli(path.join(ro, "staging.desired.json"), path.join(ro, "staging.effective.json"));
    check("CLI preflight/reconcile runs in a read-only directory", c.code === 0, c);
    const after = fs.readdirSync(ro).map((f) => f + ":" + fs.statSync(path.join(ro, f)).mtimeMs).join();
    check("CLI wrote nothing: the read-only directory is unchanged", before === after, { before, after });
  } finally { fs.chmodSync(ro, 0o755); fs.rmSync(ro, { recursive: true, force: true }); }
}

check("no network request was attempted", fetched === 0, fetched);
globalThis.fetch = realFetch;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
