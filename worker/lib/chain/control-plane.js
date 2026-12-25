// Control-plane observation and dispatch gate (#257, runtime slice).
//
// Runs inside the Worker. It builds a REDACTED effective manifest, in the
// `node-control-plane-manifest/1` format of session 13's validator
// (scripts/node-manifest-check.mjs, PR #337), from what this deployment can
// actually see, and never reads a value that could be secret. The comparison
// with the desired manifest (reconcile, preflight, restore rehearsal) is
// #337's; this module supplies the effective side and a fail-closed gate.
//
// What can be observed at runtime, and how:
//   bindings       presence and type, by duck typing the binding object;
//                  identity from a marker stored IN the resource (KV key
//                  `cp:identity`, D1 table `cp_identity`, R2 object
//                  `cp-identity`): a binding pointed at another environment's
//                  resource reports that environment's ref. A resource without
//                  a marker is reported with its desired ref and listed as
//                  `identity_unverified`. Data bindings (D1, KV, R2) without a
//                  marker block dispatch; queues, services and analytics cannot
//                  carry one, so their refs come from the reviewed config.
//   migrations     the latest applied file in D1's `d1_migrations`;
//   credential_refs  states from the credential store (#210), injected;
//   network_targets  from the registry (#204), injected.
// What cannot be observed at runtime and is reported as declared by the
// deployment descriptor (CP_DEPLOYMENT, references only): environment,
// activation, service identity, queue consumers, cron triggers and binding
// scopes. `provenance` says which is which.
//
// Observation is read-only: it calls get/first/all/head only, never put,
// send, exec, delete or fetch.

export const SCHEMA = "node-control-plane-manifest/1";
const ISOLATED = new Set(["local-sim", "preview"]);
const DISPATCH_TYPES = new Set(["queue_producer", "service"]);
const REF_KIND = { d1: "d1", kv: "kv", queue_producer: "queue", queue_consumer: "queue", service: "svc", r2: "r2", analytics: "ae" };
const REF = /^[a-z0-9]+:[a-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const envOfRef = (r) => (REF.test(r || "") ? r.split(":")[1].split("/")[0] : null);
const isFn = (o, ...names) => !!o && (typeof o === "object" || typeof o === "function") && names.every((n) => typeof o[n] === "function");

/** Binding type by duck typing; null if the value is not a binding (plain vars, secrets). */
export function bindingType(v) {
  // workerd answers a service binding's every property with an RPC method, so
  // it looks like each of the types below. No other binding has this name.
  if (isFn(v, "fetch", "noSuchBindingMethod")) return "service";
  if (isFn(v, "prepare", "batch")) return "d1";
  if (isFn(v, "send", "sendBatch")) return "queue_producer";
  if (isFn(v, "head", "createMultipartUpload")) return "r2";
  if (isFn(v, "writeDataPoint")) return "analytics";
  if (isFn(v, "get", "put", "list")) return "kv";
  if (isFn(v, "fetch")) return "service";
  return null;
}

async function identityMarker(type, b) {
  try {
    if (type === "kv") return (await b.get("cp:identity")) || null;
    if (type === "d1") return (await b.prepare("SELECT ref FROM cp_identity LIMIT 1").first("ref")) || null;
    if (type === "r2") { const o = await b.get("cp-identity"); return o ? (await o.text()).trim() : null; }
  } catch { return null; }   // no marker table/key: unverified, never an error
  return null;                // queues, services and analytics cannot carry a marker
}

async function latestMigration(db) {
  try {
    const name = await db.prepare("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1").first("name");
    const m = /^(\d{4})_/.exec(name || "");
    return m ? m[1] : null;
  } catch { return null; }
}

/**
 * observeEffective(env, { desired, deployment, credentialStates, targets, migrationsBinding })
 *   desired          the reviewed desired manifest (#337 format)
 *   deployment       descriptor stamped at deploy (or JSON in env.CP_DEPLOYMENT):
 *                    { environment, activation, service_identity, consumers, triggers }
 *   credentialStates { "cred:NAME": "active" | "retired" }   from the credential store (#210)
 *   targets          [{ endpoint: "ep:<env>/..", via }]       from the registry (#204)
 * → { manifest, provenance, identity_unverified }
 */
export async function observeEffective(env, { desired, deployment, credentialStates = {}, targets = [], migrationsBinding } = {}) {
  let dep = deployment;
  if (!dep && typeof env.CP_DEPLOYMENT === "string") { try { dep = JSON.parse(env.CP_DEPLOYMENT); } catch { dep = null; } }
  dep = dep || {};
  const environment = REF.test("x:" + (dep.environment || "") + "/x") ? dep.environment : "unknown";
  const desiredByName = new Map((desired?.bindings || []).map((b) => [b.name, b]));
  const bindings = [];
  const unverified = [];
  // Every desired binding name, plus any other binding-shaped value in env.
  const names = new Set([...desiredByName.keys(), ...Object.keys(env).filter((k) => bindingType(env[k]))]);
  for (const name of [...names].sort()) {
    const v = env[name];
    const type = bindingType(v);
    if (!type) continue;                                  // absent (or not a binding): reported as missing by reconcile
    const want = desiredByName.get(name);
    const marker = await identityMarker(type, v);
    let ref;
    if (marker && REF.test(marker)) ref = marker;
    else {
      ref = want && want.type === type ? want.ref : `${REF_KIND[type]}:${environment}/${name.toLowerCase().replace(/_/g, "-")}`;
      unverified.push(name);
    }
    const out = { name, type, ref };
    if (want && want.scope) out.scope = [...want.scope];  // scopes are declared, not observable
    bindings.push(out);
  }
  const migDb = migrationsBinding ? env[migrationsBinding] : bindings.find((b) => b.type === "d1") && env[bindings.find((b) => b.type === "d1").name];
  const latest = migDb ? await latestMigration(migDb) : null;
  const credRefs = new Set([...(desired?.credential_refs || []).map((c) => c.ref), ...Object.keys(credentialStates)]);
  const manifest = {
    schema: SCHEMA,
    environment,
    activation: dep.activation || "isolated",
    service_identity: dep.service_identity || `svc:${environment}/unknown`,
    bindings,
    consumers: (dep.consumers || []).map((c) => ({ queue: c.queue, service: c.service })),
    triggers: (dep.triggers || []).map((t) => ({ cron: t.cron, job: t.job })),
    migrations: { latest: latest || "0000" },
    credential_refs: [...credRefs].filter((r) => credentialStates[r]).sort().map((ref) => ({ ref, state: credentialStates[ref] })),
    network_targets: targets.map((t) => ({ endpoint: t.endpoint, via: t.via })),
  };
  return {
    manifest,
    identity_unverified: unverified,
    provenance: {
      observed: ["bindings.presence", "bindings.type", "bindings.ref (marker)", "migrations", "credential_refs", "network_targets"],
      declared: ["environment", "activation", "service_identity", "consumers", "triggers", "bindings.scope", ...(unverified.length ? ["bindings.ref (no marker)"] : [])],
    },
  };
}

/**
 * dispatchGate(observation, desired) → { allowed, reasons }
 * Fail closed. Real work may be dispatched only when every condition holds;
 * this is a runtime backstop under #337's canDispatchRealWork, never looser.
 */
export function dispatchGate(observation, desired) {
  const reasons = [];
  const m = observation && observation.manifest;
  if (!m || !desired) return { allowed: false, reasons: ["not_observed"] };
  if (ISOLATED.has(m.environment) || ISOLATED.has(desired.environment)) reasons.push("isolated_environment");
  if (m.environment !== desired.environment) reasons.push("environment_mismatch");
  if (!["shadow", "live"].includes(m.activation) || m.activation !== desired.activation) reasons.push("activation_not_dispatching");
  const dispatch = m.bindings.filter((b) => DISPATCH_TYPES.has(b.type));
  if (!dispatch.length) reasons.push("no_dispatch_binding");
  for (const b of m.bindings) {
    if (envOfRef(b.ref) !== m.environment) reasons.push("cross_environment_binding:" + b.name);
  }
  for (const b of dispatch) {
    const want = (desired.bindings || []).find((x) => x.name === b.name);
    if (!want || want.type !== b.type || want.ref !== b.ref) reasons.push("dispatch_binding_mismatch:" + b.name);
  }
  const markable = new Set(["d1", "kv", "r2"]);
  for (const name of observation.identity_unverified || []) {
    const b = m.bindings.find((x) => x.name === name);
    if (b && markable.has(b.type)) reasons.push("identity_unverified:" + name);
  }
  for (const name of desired.required_bindings || []) if (!m.bindings.some((b) => b.name === name)) reasons.push("missing_binding:" + name);
  // Two entries for one name do not say which one stands, and a lookup would see
  // only one of them: a revoked credential could pass as active.
  for (const [k, key] of [["bindings", "name"], ["credential_refs", "ref"], ["network_targets", "endpoint"]]) {
    if ([m, desired].some((x) => new Set((x[k] || []).map((e) => e[key])).size !== (x[k] || []).length)) reasons.push("duplicate_entry:" + k);
  }
  const dcr = new Map((desired.credential_refs || []).map((c) => [c.ref, c.state]));
  // Only a credential the reviewed manifest calls active may be active; a retired,
  // revoked or unlisted one may not.
  for (const c of m.credential_refs) if (c.state === "active" && dcr.get(c.ref) !== "active") reasons.push(`${dcr.get(c.ref) ?? "unexpected"}_credential_active:${c.ref}`);
  for (const [ref, state] of dcr) if (state === "active" && !m.credential_refs.some((c) => c.ref === ref && c.state === "active")) reasons.push("credential_not_active:" + ref);
  // Consumers, triggers and targets are exactly the reviewed ones.
  for (const [k, key] of [["consumers", (c) => `${c.queue} ${c.service}`], ["triggers", (t) => `${t.cron} ${t.job}`], ["network_targets", (t) => `${t.endpoint} ${t.via}`]]) {
    const want = new Set((desired[k] || []).map(key)), have = new Set((m[k] || []).map(key));
    if (want.size !== have.size || [...have].some((x) => !want.has(x))) reasons.push(`${k}_differ`);
  }
  if (m.service_identity !== desired.service_identity) reasons.push("service_identity_mismatch");
  for (const b of m.bindings) if (!(desired.bindings || []).some((x) => x.name === b.name && x.type === b.type && x.ref === b.ref) && !DISPATCH_TYPES.has(b.type)) reasons.push("binding_differs:" + b.name);
  if (!m.network_targets.some((t) => t.via !== "simulator")) reasons.push("no_real_target");
  if ((m.migrations.latest || "0000") < (desired.migrations?.latest || "9999")) reasons.push("migrations_behind");
  return { allowed: reasons.length === 0, reasons };
}
