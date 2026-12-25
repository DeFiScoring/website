// #257 runtime slice: observe the effective control-plane configuration from a
// Worker `env` and feed it to session 13's validator (#337,
// scripts/node-manifest-check.mjs) unchanged. Also runs the CI preflight
// script (scripts/node-manifest-preflight.mjs) over the reviewed manifests.
// Offline, fixture envs only.
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import { observeEffective, dispatchGate, bindingType } from "../worker/lib/chain/control-plane.js";
import { reconcile, preflight, canDispatchRealWork, rehearseRestore } from "../scripts/node-manifest-check.mjs";

const results = [];
const outputs = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  try { outputs.push(JSON.stringify(detail) ?? ""); } catch { outputs.push(String(detail)); }
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const load = (f) => JSON.parse(fs.readFileSync(new URL("./fixtures/node-manifests/" + f, import.meta.url), "utf8"));
const desiredStaging = load("staging.desired.json");
const desiredPreview = load("preview.desired.json");

// ---- fixture bindings that record every call (to prove observation is read-only) ----
const calls = [];
const spy = (name, obj, methods) => new Proxy(obj, {
  get(t, k) {
    const v = t[k];
    if (typeof v !== "function") return v;
    return (...a) => { calls.push(`${name}.${String(k)}`); return v.apply(t, a); };
  },
});
const WRITE = /\.(put|delete|send|sendBatch|exec|run|batch|fetch|writeDataPoint|createMultipartUpload)$/;

function d1With({ marker, migration = "0017_provider_registry.sql" } = {}) {
  const db = new D1("./migrations");
  db.db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TEXT)");
  if (migration) db.db.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES (?, '2026-12-01')").run(migration);
  if (marker) { db.db.exec("CREATE TABLE cp_identity (ref TEXT NOT NULL)"); db.db.prepare("INSERT INTO cp_identity (ref) VALUES (?)").run(marker); }
  return db;
}
function kvWith(marker) { const kv = new KV(); if (marker) kv.m.set("cp:identity", marker); return kv; }
const queue = () => ({ async send() {}, async sendBatch() {} });
const service = () => ({ async fetch() { return new Response("no"); } });
const analytics = () => ({ writeDataPoint() {} });

const FAKE_SECRET = "fixture-secret-" + randomBytes(16).toString("hex");
const deploymentOf = (d) => ({ environment: d.environment, activation: d.activation, service_identity: d.service_identity, consumers: d.consumers, triggers: d.triggers });
const credsOf = (d, over = {}) => ({ ...Object.fromEntries((d.credential_refs || []).map((c) => [c.ref, c.state])), ...over });

function stagingEnv({ dbMarker = "d1:staging/health", kvMarker = "kv:staging/node-cache", drop = [], extra = {}, migration } = {}) {
  const env = {
    HEALTH_DB: spy("HEALTH_DB", d1With({ marker: dbMarker, migration }), []),
    NODE_CACHE: spy("NODE_CACHE", kvWith(kvMarker), []),
    NODE_TELEMETRY: spy("NODE_TELEMETRY", analytics(), []),
    NODE_DISPATCH: spy("NODE_DISPATCH", queue(), []),
    NODE_RELAY: spy("NODE_RELAY", service(), []),
    // plain vars and secrets: never bindings, never read into the manifest
    STRIPE_SECRET_KEY: FAKE_SECRET, ETH_RPC_URL: "https://node.invalid/v2/" + FAKE_SECRET, ENVIRONMENT: "staging",
    CP_DEPLOYMENT: JSON.stringify(deploymentOf(desiredStaging)),
    ...extra,
  };
  for (const k of drop) delete env[k];
  return env;
}
const observeStaging = (env, o = {}) => observeEffective(env, { desired: desiredStaging, credentialStates: credsOf(desiredStaging, o.creds), targets: o.targets ?? desiredStaging.network_targets, migrationsBinding: "HEALTH_DB" });

// ------------------------------------------------------------------ binding type detection
{
  const types = { d1: bindingType(d1With()), kv: bindingType(new KV()), queue: bindingType(queue()), svc: bindingType(service()), ae: bindingType(analytics()), str: bindingType("x"), obj: bindingType({ a: 1 }) };
  check("binding types are recognised by shape; strings and plain objects are not bindings",
    types.d1 === "d1" && types.kv === "kv" && types.queue === "queue_producer" && types.svc === "service" && types.ae === "analytics" && types.str === null && types.obj === null, types);
}

// ------------------------------------------------------------------ a correctly bound staging
{
  calls.length = 0;
  const obs = await observeStaging(stagingEnv());
  const r = reconcile(desiredStaging, obs.manifest);
  check("bound staging: #337 preflight passes on the observed manifest (no secret-shaped values)", preflight({ ...obs.manifest, allowed: desiredStaging.allowed, required_bindings: [] }).errors.filter((e) => /value$/.test(e.code)).length === 0, obs.manifest);
  check("bound staging: #337 reconcile reports ready with an empty diff", r.status === "ready" && r.diff.length === 0, r);
  check("bound staging: #337 canDispatchRealWork allows it, and so does the runtime gate", canDispatchRealWork(desiredStaging, obs.manifest).ok && dispatchGate(obs, desiredStaging).allowed, { theirs: canDispatchRealWork(desiredStaging, obs.manifest), ours: dispatchGate(obs, desiredStaging) });
  check("observation is read-only: no put, send, exec, run, batch, fetch or writeDataPoint call", calls.length > 0 && !calls.some((c) => WRITE.test(c)), calls);
  const blob = JSON.stringify(obs);
  check("no env value (secret, URL, plain var) reaches the observation", !blob.includes(FAKE_SECRET) && !blob.includes("node.invalid") && !blob.includes("STRIPE_SECRET_KEY"), null);
  check("provenance separates observed fields from deployment-declared ones", obs.provenance.observed.includes("bindings.ref (marker)") && obs.provenance.declared.includes("activation") && obs.identity_unverified.join() === "NODE_DISPATCH,NODE_RELAY,NODE_TELEMETRY", obs);
  check("migration level observed from d1_migrations", obs.manifest.migrations.latest === "0017", obs.manifest.migrations);
}

// ------------------------------------------------------------------ cross-environment, missing, wrong type, unexpected
{
  const cross = await observeStaging(stagingEnv({ kvMarker: "kv:production/node-cache" }));
  const r = reconcile(desiredStaging, cross.manifest);
  check("cross-environment binding: the resource's own marker exposes it; #337 blocks (cross_environment_reference)", r.status === "blocked" && r.diff.some((d) => d.kind === "cross_environment_reference"), r);
  const g = dispatchGate(cross, desiredStaging);
  check("cross-environment binding: the runtime gate refuses dispatch", !g.allowed && g.reasons.includes("cross_environment_binding:NODE_CACHE"), g);

  // Detection only: finding cross-environment drift changes nothing, on either side.
  calls.length = 0;
  const desiredBefore = JSON.stringify(desiredStaging);
  const xEnv = stagingEnv({ kvMarker: "kv:production/node-cache", dbMarker: "d1:production/health" });
  const kvRaw = xEnv.NODE_CACHE, dbRaw = xEnv.HEALTH_DB;
  const migBefore = JSON.stringify(dbRaw.db.prepare("SELECT name FROM d1_migrations ORDER BY id").all());
  const x2 = await observeStaging(xEnv);
  const r2 = reconcile(desiredStaging, x2.manifest);
  const g2 = dispatchGate(x2, desiredStaging);
  check("cross-environment D1 and KV bindings are both detected (reconcile blocked; gate names each binding)",
    r2.status === "blocked" && r2.diff.filter((d) => d.kind === "cross_environment_reference").length >= 2 &&
    g2.reasons.includes("cross_environment_binding:NODE_CACHE") && g2.reasons.includes("cross_environment_binding:HEALTH_DB"), { r2: r2.diff, g2 });
  check("detecting cross-environment drift writes nothing: no put, send, exec, run, batch, fetch or writeDataPoint",
    calls.length > 0 && !calls.some((c) => WRITE.test(c)), calls);
  check("the other environment's resources keep their own identity markers and migration history",
    kvRaw.m.get("cp:identity") === "kv:production/node-cache" &&
    dbRaw.db.prepare("SELECT ref FROM cp_identity").get().ref === "d1:production/health" &&
    JSON.stringify(dbRaw.db.prepare("SELECT name FROM d1_migrations ORDER BY id").all()) === migBefore, null);
  check("the desired manifest is unchanged and frozen after reconciling the drift (no in-place fix)",
    JSON.stringify(desiredStaging) === desiredBefore && Object.isFrozen(desiredStaging) && Object.isFrozen(x2.manifest), null);

  const missing = await observeStaging(stagingEnv({ drop: ["NODE_DISPATCH"] }));
  const rm = reconcile(desiredStaging, missing.manifest);
  check("missing required binding → awaiting_binding; dispatch refused", rm.status === "awaiting_binding" && !dispatchGate(missing, desiredStaging).allowed && !canDispatchRealWork(desiredStaging, missing.manifest).ok, { rm, g: dispatchGate(missing, desiredStaging) });

  const wrongType = await observeStaging(stagingEnv({ extra: { NODE_DISPATCH: new KV() } }));
  const rw = reconcile(desiredStaging, wrongType.manifest);
  check("a binding of the wrong type (KV where a queue is expected) is drift, and dispatch is refused", rw.status !== "ready" && rw.diff.some((d) => /NODE_DISPATCH/.test(d.path)) && !dispatchGate(wrongType, desiredStaging).allowed, rw);

  const extra = await observeStaging(stagingEnv({ extra: { SURPRISE_QUEUE: queue() } }));
  const re = reconcile(desiredStaging, extra.manifest);
  check("an unexpected binding in env is reported (not hidden)", re.status !== "ready" && re.diff.some((d) => /SURPRISE_QUEUE/.test(d.path)), re);

  const swapped = await observeStaging(stagingEnv({ extra: { NODE_RELAY: queue() } }));
  const gs = dispatchGate(swapped, desiredStaging);
  check("a dispatch binding of another kind under a reviewed name (queue bound as NODE_RELAY) is refused (dispatch_binding_mismatch)", !gs.allowed && gs.reasons.includes("dispatch_binding_mismatch:NODE_RELAY"), gs);

  const noMarker = await observeStaging(stagingEnv({ dbMarker: null }));
  const gn = dispatchGate(noMarker, desiredStaging);
  check("a data binding without an identity marker blocks dispatch (identity_unverified), even if reconcile cannot tell", !gn.allowed && gn.reasons.includes("identity_unverified:HEALTH_DB"), gn);

  const behind = await observeStaging(stagingEnv({ migration: "0012_old.sql" }));
  const rb = reconcile(desiredStaging, behind.manifest);
  check("migrations behind → drifted (behind); dispatch refused", rb.status === "drifted" && rb.diff.some((d) => d.kind === "behind") && dispatchGate(behind, desiredStaging).reasons.includes("migrations_behind"), rb);
}

// ------------------------------------------------------------------ credentials and restore
{
  const retired = desiredStaging.credential_refs.find((c) => c.state === "retired").ref;
  const obs = await observeStaging(stagingEnv(), { creds: { [retired]: "active" } });
  const r = reconcile(desiredStaging, obs.manifest);
  check("a retired credential found active blocks (#337) and the runtime gate refuses", r.status === "blocked" && dispatchGate(obs, desiredStaging).reasons.includes("retired_credential_active:" + retired), { r, g: dispatchGate(obs, desiredStaging) });

  const backup = JSON.parse(JSON.stringify(desiredStaging));
  const retiredSince = ["cred:STAGING_CONNECTOR_A"];
  const ok = await observeStaging(stagingEnv(), { creds: { "cred:STAGING_CONNECTOR_A": "retired" } });
  const rr = rehearseRestore(backup, { retiredSince, effective: ok.manifest });
  check("restore rehearsal (#337) over the observed manifest: routing restored isolated, retired credential kept retired",
    rr.restored.activation === "isolated" && rr.restored.credential_refs.find((c) => c.ref === "cred:STAGING_CONNECTOR_A").state === "retired", rr);
  const bad = await observeStaging(stagingEnv());   // the store still says active: the retirement did not stick
  const rb = rehearseRestore(backup, { retiredSince, effective: bad.manifest });
  check("restore rehearsal: a credential retired since the backup but still active in the observed env blocks", rb.reconcile.status === "blocked", rb.reconcile);
}

// ------------------------------------------------------------------ preview: unbound, isolated, can never dispatch
{
  const env = {
    HEALTH_DB: d1With({ marker: "d1:preview/health" }), NODE_CACHE: kvWith("kv:preview/node-cache"),
    CP_DEPLOYMENT: JSON.stringify(deploymentOf(desiredPreview)),
  };
  const obs = await observeEffective(env, { desired: desiredPreview, credentialStates: credsOf(desiredPreview), targets: desiredPreview.network_targets });
  const r = reconcile(desiredPreview, obs.manifest);
  const g = dispatchGate(obs, desiredPreview);
  check("unbound preview: never reconciles as ready (optional telemetry binding absent → drift reported)", r.status !== "ready" && r.diff.some((d) => /NODE_TELEMETRY/.test(d.path)), r);
  check("unbound preview cannot dispatch real work (both #337 and the runtime gate)", !g.allowed && g.reasons.includes("isolated_environment") && !canDispatchRealWork(desiredPreview, obs.manifest).ok, g);
  // Even a preview that somehow carries a queue binding and a real-looking target is refused at runtime.
  const forced = await observeEffective({ ...env, NODE_DISPATCH: queue() }, { desired: desiredPreview, credentialStates: {}, targets: [{ endpoint: "ep:preview/node-a", via: "connector" }] });
  const gf = dispatchGate(forced, desiredPreview);
  check("a preview with a dispatch binding and a live-transport target is still refused (isolated_environment)", !gf.allowed && gf.reasons.includes("isolated_environment"), gf);
}

// ------------------------------------------------------------------ the gate is never looser than #337
{
  const variants = [
    await observeStaging(stagingEnv()),
    await observeStaging(stagingEnv({ kvMarker: "kv:production/node-cache" })),
    await observeStaging(stagingEnv({ drop: ["NODE_RELAY"] })),
    await observeStaging(stagingEnv({ dbMarker: null })),
    await observeStaging(stagingEnv(), { targets: [{ endpoint: "ep:staging/sim", via: "simulator" }] }),
    await observeEffective(stagingEnv({ extra: { CP_DEPLOYMENT: JSON.stringify({ ...deploymentOf(desiredStaging), activation: "isolated" }) } }), { desired: desiredStaging, credentialStates: credsOf(desiredStaging), targets: desiredStaging.network_targets, migrationsBinding: "HEALTH_DB" }),
  ];
  const looser = variants.filter((o) => dispatchGate(o, desiredStaging).allowed && !canDispatchRealWork(desiredStaging, o.manifest).ok);
  check("across variants the runtime gate never allows what #337's canDispatchRealWork refuses", looser.length === 0, looser.map((o) => o.manifest));
  check("only the fully bound, marked staging is allowed by the runtime gate", variants.map((o) => dispatchGate(o, desiredStaging).allowed).join() === "true,false,false,false,false,false", variants.map((o) => dispatchGate(o, desiredStaging).reasons));
}

// ------------------------------------------------------------------ unknown or missing deployment environment (S08-062)
{
  const withDep = (dep) => observeEffective(stagingEnv({ extra: { CP_DEPLOYMENT: dep } }), { desired: desiredStaging, credentialStates: credsOf(desiredStaging), targets: desiredStaging.network_targets, migrationsBinding: "HEALTH_DB" });
  const unknownEnv = await withDep(JSON.stringify({ ...deploymentOf(desiredStaging), environment: "qa-blue" }));
  const noEnv = await withDep(JSON.stringify({ ...deploymentOf(desiredStaging), environment: undefined }));
  const noDep = await observeEffective(stagingEnv({ drop: ["CP_DEPLOYMENT"] }), { desired: desiredStaging, credentialStates: credsOf(desiredStaging), targets: desiredStaging.network_targets, migrationsBinding: "HEALTH_DB" });
  const junk = await withDep("{not json");
  const all = { unknownEnv, noEnv, noDep, junk };
  const gates = Object.fromEntries(Object.entries(all).map(([k, o]) => [k, dispatchGate(o, desiredStaging)]));
  check("S08-062: an unknown, absent or unreadable deployment environment refuses dispatch (environment_mismatch)",
    Object.values(gates).every((g) => !g.allowed && g.reasons.includes("environment_mismatch")), gates);
  check("S08-062: #337 agrees: canDispatchRealWork refuses each of them too",
    Object.values(all).every((o) => !canDispatchRealWork(desiredStaging, o.manifest).ok), Object.fromEntries(Object.entries(all).map(([k, o]) => [k, canDispatchRealWork(desiredStaging, o.manifest)])));
  check("S08-062: an environment name the observer does not recognise is recorded as unknown, never as staging",
    Object.values(all).every((o) => o.manifest.environment !== "staging"), Object.fromEntries(Object.entries(all).map(([k, o]) => [k, o.manifest.environment])));
}

// ------------------------------------------------------------------ CI preflight over every reviewed manifest (#257)
// Run it as its own process over the reviewed manifests, which is how CI covers
// them, and through its function over scratch copies with one defect each.
{
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const path = await import("node:path");
  const { preflightDirs } = await import("../scripts/node-manifest-preflight.mjs");
  const root = new URL("..", import.meta.url).pathname;
  const fixtures = path.join(root, "test/fixtures/node-manifests");
  const cli = (...args) => {
    try { return { code: 0, out: JSON.parse(execFileSync(process.execPath, ["--import", path.join(root, "test/lib/net-guard.mjs"), path.join(root, "scripts/node-manifest-preflight.mjs"), ...args], { encoding: "utf8", cwd: root })) }; }
    catch (e) { let out = null; try { out = JSON.parse(e.stdout); } catch { out = e.stdout; } return { code: e.status, out }; }
  };
  const before = fs.readdirSync(fixtures).map((f) => f + ":" + fs.statSync(path.join(fixtures, f)).mtimeMs).join();
  const ok = cli();
  check("CI preflight: the reviewed manifests pass (exit 0); staging reconciles ready, unbound environments await binding",
    ok.code === 0 && ok.out.ok && ok.out.manifests.length === 4 && ok.out.manifests.find((m) => m.environment === "staging").status === "ready"
      && ok.out.manifests.filter((m) => m.status === "awaiting_binding").length === 3, ok);
  check("CI preflight: --strict fails on unbound environments with exit 2 and names each", (() => { const r = cli("--strict"); return r.code === 2 && r.out.failures.length === 3 && r.out.failures.every((f) => f.code === "strict_awaiting_binding"); })(), null);
  check("CI preflight is read-only: the manifest directory is unchanged", fs.readdirSync(fixtures).map((f) => f + ":" + fs.statSync(path.join(fixtures, f)).mtimeMs).join() === before, null);
  check("CI preflight reports repository-relative paths only", JSON.stringify(ok.out).indexOf(root) === -1, null);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cp-preflight-"));
  const variant = (name, mutate) => {
    const d = path.join(scratch, name); fs.mkdirSync(d);
    for (const f of fs.readdirSync(fixtures)) fs.copyFileSync(path.join(fixtures, f), path.join(d, f));
    mutate(d);
    return preflightDirs([d], { migrationsDir: path.join(root, "migrations") });
  };
  const edit = (d, f, fn) => { const m = JSON.parse(fs.readFileSync(path.join(d, f), "utf8")); fn(m); fs.writeFileSync(path.join(d, f), JSON.stringify(m)); };
  const codesOf = (r) => r.failures.map((f) => f.code);
  const cases = {
    missing_binding: (d) => edit(d, "staging.desired.json", (m) => { m.required_bindings = [...(m.required_bindings || []), "NOT_DECLARED"]; }),
    cross_environment_reference: (d) => edit(d, "production.desired.json", (m) => { m.bindings[0].ref = m.bindings[0].ref.replace("production/", "staging/"); }),
    excessive_scope: (d) => edit(d, "staging.desired.json", (m) => { m.bindings[0].scope = [...(m.bindings[0].scope || []), "write:everything"]; }),
    unexpected_trigger: (d) => edit(d, "staging.desired.json", (m) => { m.triggers = [...(m.triggers || []), { cron: "* * * * *", job: "unreviewed" }]; }),
    url_value: (d) => edit(d, "preview.desired.json", (m) => { m.service_identity = "https://fake-host.test/x"; }),
    duplicate_environment: (d) => fs.copyFileSync(path.join(d, "staging.desired.json"), path.join(d, "staging-copy.desired.json")),
    effective_without_desired: (d) => { fs.unlinkSync(path.join(d, "staging.desired.json")); fs.copyFileSync(path.join(fixtures, "preview.desired.json"), path.join(d, "preview.desired.json")); },
    migration_level_not_in_repository: (d) => { for (const f of ["staging.desired.json", "staging.effective.json"]) edit(d, f, (m) => { m.migrations.latest = "9998"; }); },
    duplicate_effective: (d) => fs.copyFileSync(path.join(d, "staging.effective.json"), path.join(d, "a-staging.effective.json")),
    "reconcile_blocked:retired_credential_active": (d) => {
      edit(d, "staging.desired.json", (m) => { m.credential_refs[0].state = "retired"; });
      edit(d, "staging.effective.json", (m) => { m.credential_refs[0].state = "active"; });
    },
    invalid_json: (d) => fs.writeFileSync(path.join(d, "staging.desired.json"), "{not json"),
    unrecognized_manifest_file: (d) => fs.writeFileSync(path.join(d, "notes.json"), "{}"),
  };
  for (const [code, mutate] of Object.entries(cases)) {
    const r = variant(code.replace(/[^a-z_]/g, "_"), mutate);
    check(`CI preflight fails on ${code} and names it`, !r.ok && codesOf(r).includes(code), r.failures);
  }
  {
    // 0033's neighbours exist, so a level inside the range with no file must fail too.
    const mig = path.join(scratch, "migrations-gap"); fs.mkdirSync(mig);
    for (const f of fs.readdirSync(path.join(root, "migrations"))) if (f.endsWith(".sql") && !f.startsWith("0033_")) fs.writeFileSync(path.join(mig, f), "");
    const d = path.join(scratch, "gap"); fs.mkdirSync(d);
    for (const f of fs.readdirSync(fixtures)) fs.copyFileSync(path.join(fixtures, f), path.join(d, f));
    for (const f of ["staging.desired.json", "staging.effective.json"]) edit(d, f, (m) => { m.migrations.latest = "0033"; });
    check("CI preflight fails on a migration level below the latest that has no file", codesOf(preflightDirs([d], { migrationsDir: mig })).includes("migration_level_not_in_repository"), null);
  }
  const secret = variant("secret_value", (d) => edit(d, "staging.desired.json", (m) => { m.service_identity = "https://fake-secret-host.test/fake-token"; }));
  check("CI preflight never echoes the offending value", !secret.ok && !JSON.stringify(secret).includes("fake-secret-host"), secret.failures);
  const badCli = cli(path.join(scratch, "missing_binding"));
  check("CI preflight as a process exits 1 on a defect", badCli.code === 1 && badCli.out.failures.some((f) => f.code === "missing_binding"), badCli);
  fs.rmSync(scratch, { recursive: true, force: true });
  const psrc = fs.readFileSync(path.join(root, "scripts/node-manifest-preflight.mjs"), "utf8");
  check("the CI preflight script has no write call, no network call and reuses #337's validator", !/writeFile|appendFile|unlink|rmSync|mkdir|fetch\(/.test(psrc) && /from "\.\/node-manifest-check\.mjs"/.test(psrc), null);
}

const src = fs.readFileSync(new URL("../worker/lib/chain/control-plane.js", import.meta.url), "utf8");
check("the observer has no write call, no network call and no import of test or script code", !/[A-Za-z_]\.(put|send|sendBatch|delete|writeDataPoint)\(|\b(b|v|db|env\[[^\]]+\])\.exec\(|fetch\(|from\s+["'][^"']*(test|scripts)\//.test(src), null);
check("no env secret appears in any recorded result", !outputs.join("\n").includes(FAKE_SECRET), null);
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
