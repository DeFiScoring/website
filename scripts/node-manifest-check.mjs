#!/usr/bin/env node
// Node control-plane manifest preflight and drift check (#257, simulator slice).
//
// Standalone and read-only. It never reads wrangler.jsonc, Cloudflare APIs,
// secrets or the network: it compares *sanitized* JSON manifests. A desired
// manifest says what an environment should have. An effective manifest is a
// redacted observation of what it has, as a reconciliation read would report
// it. The validator only reports; applying a change is a separate,
// explicitly authorized step owned by the control-plane implementation.
//
//   node scripts/node-manifest-check.mjs desired.json [effective.json]
//   exit 0: ready or isolated · 2: awaiting_binding or drifted · 1: blocked or invalid
//
// Manifest format (proposal, `node-control-plane-manifest/1`). Every value is a
// typed reference, never a secret, URL, account id or hostname:
//   environment       local-sim | preview | staging | production
//   activation        isolated | shadow | live
//   service_identity  svc:<env>/<name>
//   bindings[]        { name, type, ref: "<kind>:<env>/<name>", scope?: [...] }
//   required_bindings [names]
//   consumers[]       { queue: "queue:<env>/..", service: "svc:<env>/.." }
//   triggers[]        { cron, job }
//   migrations        { latest: "NNNN" }
//   credential_refs[] { ref: "cred:NAME", state: active | retired }
//   network_targets[] { endpoint: "ep:<env>/..", via: simulator | connector | https_relay }
//   allowed           { consumers: [...], triggers: [...] }  (the reviewed allowlist)
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const SCHEMA = "node-control-plane-manifest/1";
export const ENVIRONMENTS = Object.freeze(["local-sim", "preview", "staging", "production"]);
export const STATUSES = Object.freeze(["awaiting_binding", "isolated", "ready", "drifted", "blocked"]);

// Environments that may never reach a real node or dispatch real work.
const ISOLATED_ENVS = new Set(["local-sim", "preview"]);
// Activation modes each environment may declare.
const ACTIVATION = { "local-sim": ["isolated"], preview: ["isolated"], staging: ["isolated", "shadow", "live"], production: ["isolated", "shadow", "live"] };
// Binding kinds and the scopes each may carry. Anything else is excessive.
const BINDING_SCOPES = {
  d1: ["read:registry", "write:registry", "read:observations", "write:observations", "write:audit"],
  kv: ["read:cache", "write:cache"],
  queue_producer: ["dispatch:node-read"],
  queue_consumer: [],
  service: ["read:chain"],
  r2: ["read:evidence", "write:evidence"],
  analytics: ["write:telemetry"],
};
const REF_KINDS = { d1: "d1", kv: "kv", queue_producer: "queue", queue_consumer: "queue", service: "svc", r2: "r2", analytics: "ae" };
const DISPATCH_TYPES = new Set(["queue_producer", "service"]);
const VIA = new Set(["simulator", "connector", "https_relay"]);

// Value shapes that must never appear in a sanitized manifest.
const SECRET_SHAPES = [
  [/^[a-z][a-z0-9+.-]*:\/\//i, "url_value"],
  [/^[0-9a-f]{32}$/i, "account_id_like_value"],
  [/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "resource_id_like_value"],
  [/(^|[^a-z])(sk|pk|rk)_(live|test)_/i, "secret_like_value"],
  [/^(eyJ|ghp_|gho_|xox[abp]-|AKIA)/, "secret_like_value"],
  [/bearer\s|api[_-]?key=|token=|password|secret=/i, "secret_like_value"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "ip_address_value"],
  [/\.(com|net|org|io|dev|xyz|cloud|internal|local)\b/i, "hostname_value"],
];
const REF = /^[a-z0-9]+:[a-z0-9-]+\/[A-Za-z0-9_.-]+$/;   // kind:env/name
const CRED = /^cred:[A-Z0-9_]+$/;

const sha = (s) => createHash("sha256").update(s).digest("hex");
export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
/** A configuration revision id: the hash of the canonical manifest. */
export const revisionOf = (m) => "rev_" + sha(canonical(m)).slice(0, 16);

/** Replace anything that is not a recognised reference or plain token with a marker. */
export function redact(v) {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map(redact);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)]));
  const s = String(v);
  if (SECRET_SHAPES.some(([re]) => re.test(s))) return "[redacted]";
  return s;
}

function walkStrings(v, p, out) {
  if (typeof v === "string") out.push([p, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => walkStrings(x, `${p}[${i}]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walkStrings(x, p ? `${p}.${k}` : k, out);
  return out;
}
const envOfRef = (ref) => (REF.test(ref) ? ref.split(":")[1].split("/")[0] : null);

/**
 * Preflight one manifest on its own. Returns { ok, errors: [{ code, path }] }.
 * Errors name a path and a code only: never the offending value.
 */
export function preflight(m) {
  const errors = [];
  const err = (code, path) => errors.push({ code, path });
  if (!m || typeof m !== "object") return { ok: false, errors: [{ code: "not_an_object", path: "" }] };
  if (m.schema !== SCHEMA) err("unknown_schema", "schema");
  const env = m.environment;
  if (!ENVIRONMENTS.includes(env)) err("unknown_environment", "environment");
  for (const [p, s] of walkStrings(m, "", [])) {
    for (const [re, code] of SECRET_SHAPES) if (re.test(s)) { err(code, p); break; }
  }
  if (!(ACTIVATION[env] || []).includes(m.activation)) err("activation_not_allowed", "activation");
  if (envOfRef(m.service_identity || "") !== env) err("cross_environment_reference", "service_identity");

  const bindings = Array.isArray(m.bindings) ? m.bindings : [];
  const names = new Set();
  bindings.forEach((b, i) => {
    const p = `bindings[${i}]`;
    if (names.has(b.name)) err("duplicate_binding", p + ".name");
    names.add(b.name);
    if (!BINDING_SCOPES[b.type]) { err("unknown_binding_type", p + ".type"); return; }
    if (!REF.test(b.ref || "") || b.ref.split(":")[0] !== REF_KINDS[b.type]) err("malformed_reference", p + ".ref");
    else if (envOfRef(b.ref) !== env) err("cross_environment_reference", p + ".ref");
    for (const s of b.scope || []) if (!BINDING_SCOPES[b.type].includes(s)) err("excessive_scope", p + ".scope");
    if (ISOLATED_ENVS.has(env) && DISPATCH_TYPES.has(b.type)) err("dispatch_binding_in_isolated_env", p);
  });
  for (const r of m.required_bindings || []) if (!names.has(r)) err("missing_binding", "required_bindings:" + r);

  const allowedC = new Set((m.allowed?.consumers || []).map(canonical));
  (m.consumers || []).forEach((c, i) => {
    if (!allowedC.has(canonical(c))) err("unexpected_consumer", `consumers[${i}]`);
    for (const k of ["queue", "service"]) if (envOfRef(c[k] || "") !== env) err("cross_environment_reference", `consumers[${i}].${k}`);
  });
  const allowedT = new Set((m.allowed?.triggers || []).map(canonical));
  (m.triggers || []).forEach((t, i) => { if (!allowedT.has(canonical(t))) err("unexpected_trigger", `triggers[${i}]`); });

  (m.credential_refs || []).forEach((c, i) => {
    if (!CRED.test(c.ref || "")) err("malformed_credential_ref", `credential_refs[${i}].ref`);
    if (!["active", "retired"].includes(c.state)) err("unknown_credential_state", `credential_refs[${i}].state`);
    if (ISOLATED_ENVS.has(env) && c.state === "active" && !/^cred:SIM_/.test(c.ref)) err("live_credential_in_isolated_env", `credential_refs[${i}]`);
  });
  (m.network_targets || []).forEach((t, i) => {
    if (!VIA.has(t.via)) err("unknown_transport", `network_targets[${i}].via`);
    if (envOfRef(t.endpoint || "") !== env) err("cross_environment_reference", `network_targets[${i}].endpoint`);
    if (ISOLATED_ENVS.has(env) && t.via !== "simulator") err("live_target_in_isolated_env", `network_targets[${i}]`);
  });
  if (!/^\d{4}$/.test(m.migrations?.latest || "")) err("missing_migration_level", "migrations.latest");
  return { ok: errors.length === 0, errors };
}

const keyed = (arr, key) => new Map((arr || []).map((x) => [typeof key === "function" ? key(x) : x[key], x]));

/**
 * Compare desired with effective. Pure: inputs are deep-frozen before use, so
 * a defect that tried to "fix" drift by mutating them would throw.
 * Returns { status, desired_revision, effective_revision, diff, preflight }.
 */
export function reconcile(desired, effective) {
  deepFreeze(desired); deepFreeze(effective);
  const pre = preflight(desired);
  const base = { desired_revision: revisionOf(desired), effective_revision: effective ? revisionOf(effective) : null };
  if (!pre.ok) return { status: "blocked", ...base, diff: [], preflight: pre };
  if (!effective) return { status: "awaiting_binding", ...base, diff: [{ path: "(effective)", kind: "not_observed" }], preflight: pre };
  // an effective manifest carrying secret-shaped or foreign-environment values blocks
  const effErrors = preflight({ ...effective, allowed: desired.allowed, required_bindings: [] }).errors
    .filter((e) => /value$|cross_environment_reference|live_target|live_credential|dispatch_binding/.test(e.code));
  if (effErrors.length) return { status: "blocked", ...base, diff: effErrors.map((e) => ({ path: e.path, kind: e.code })), preflight: pre };

  const diff = [];
  const d = (path, kind, want, have) => diff.push({ path, kind, desired: redact(want), effective: redact(have) });
  if (desired.environment !== effective.environment) d("environment", "changed", desired.environment, effective.environment);
  if (desired.service_identity !== effective.service_identity) d("service_identity", "changed", desired.service_identity, effective.service_identity);
  if (desired.activation !== effective.activation) d("activation", "changed", desired.activation, effective.activation);

  const db = keyed(desired.bindings, "name"), eb = keyed(effective.bindings, "name");
  let missingRequired = false;
  for (const [name, b] of db) {
    const e = eb.get(name);
    if (!e) { d(`bindings.${name}`, "missing", b.ref, null); if ((desired.required_bindings || []).includes(name)) missingRequired = true; continue; }
    if (e.ref !== b.ref || e.type !== b.type) d(`bindings.${name}`, "changed", b.ref, e.ref);
    if (canonical([...(e.scope || [])].sort()) !== canonical([...(b.scope || [])].sort())) d(`bindings.${name}.scope`, "changed", b.scope || [], e.scope || []);
  }
  for (const [name, e] of eb) if (!db.has(name)) d(`bindings.${name}`, "unexpected", null, e.ref);

  const cKey = (c) => canonical(c);
  const dc = keyed(desired.consumers, cKey), ec = keyed(effective.consumers, cKey);
  for (const [k, c] of ec) if (!dc.has(k)) d("consumers", "unexpected", null, c);
  for (const [k, c] of dc) if (!ec.has(k)) d("consumers", "missing", c, null);
  const dt = keyed(desired.triggers, cKey), et = keyed(effective.triggers, cKey);
  for (const [k, t] of et) if (!dt.has(k)) d("triggers", "unexpected", null, t);
  for (const [k, t] of dt) if (!et.has(k)) d("triggers", "missing", t, null);

  if ((effective.migrations?.latest || "") !== desired.migrations?.latest) d("migrations.latest", effective.migrations?.latest < desired.migrations?.latest ? "behind" : "changed", desired.migrations?.latest, effective.migrations?.latest);

  // Credential *presence and state* only: values never appear in either manifest.
  const dcr = keyed(desired.credential_refs, "ref"), ecr = keyed(effective.credential_refs, "ref");
  for (const [ref, c] of dcr) {
    const e = ecr.get(ref);
    if (!e) d(`credential_refs.${ref}`, "missing", c.state, null);
    else if (e.state !== c.state) d(`credential_refs.${ref}`, c.state === "retired" ? "retired_credential_active" : "changed", c.state, e.state);
  }
  for (const [ref, e] of ecr) if (!dcr.has(ref)) d(`credential_refs.${ref}`, "unexpected", null, e.state);

  const dn = keyed(desired.network_targets, "endpoint"), en = keyed(effective.network_targets, "endpoint");
  for (const [k, t] of en) if (!dn.has(k)) d(`network_targets.${k}`, "unexpected", null, t.via);
  for (const [k, t] of dn) if (!en.has(k)) d(`network_targets.${k}`, "missing", t.via, null);
  else if (en.get(k).via !== t.via) d(`network_targets.${k}`, "changed", t.via, en.get(k).via);

  let status;
  if (diff.some((x) => x.kind === "retired_credential_active")) status = "blocked";
  else if (missingRequired) status = "awaiting_binding";
  else if (diff.length) status = "drifted";
  else status = ISOLATED_ENVS.has(desired.environment) || desired.activation === "isolated" ? "isolated" : "ready";
  return { status, ...base, diff, preflight: pre };
}

/**
 * May this environment dispatch real work to a node? Only a reconciled,
 * ready staging/production environment with a dispatch binding and a
 * non-simulator target, activated shadow or live.
 */
export function canDispatchRealWork(desired, effective) {
  const r = reconcile(desired, effective);
  const reasons = [];
  if (ISOLATED_ENVS.has(desired.environment)) reasons.push("isolated_environment");
  if (r.status !== "ready") reasons.push("status_" + r.status);
  if (!["shadow", "live"].includes(desired.activation)) reasons.push("activation_" + desired.activation);
  if (!(effective?.bindings || []).some((b) => DISPATCH_TYPES.has(b.type))) reasons.push("no_dispatch_binding");
  if (!(effective?.network_targets || []).some((t) => t.via !== "simulator")) reasons.push("no_real_target");
  return { ok: reasons.length === 0, reasons };
}

/**
 * Rehearse a restore from a backup manifest. The restored desired manifest
 * starts isolated (routing disabled), keeps every credential retired since
 * the backup retired, and must be re-reconciled before anything is active.
 *   retiredSince: credential refs retired after the backup was taken
 */
export function rehearseRestore(backup, { retiredSince = [], effective = null } = {}) {
  const retired = new Set(retiredSince);
  const restored = JSON.parse(JSON.stringify(backup));
  restored.activation = "isolated";
  restored.credential_refs = (restored.credential_refs || []).map((c) => (retired.has(c.ref) ? { ...c, state: "retired" } : c));
  const check = reconcile(restored, effective);
  return {
    restored, revision: revisionOf(restored), reconcile: check,
    kept_retired: [...retired].filter((r) => restored.credential_refs.some((c) => c.ref === r && c.state === "retired")),
    routing: "disabled",
  };
}

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

// ---- CLI ------------------------------------------------------------------------
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [desiredPath, effectivePath] = process.argv.slice(2);
  if (!desiredPath) { console.error("usage: node scripts/node-manifest-check.mjs desired.json [effective.json]"); process.exit(1); }
  let out;
  try {
    const desired = JSON.parse(fs.readFileSync(desiredPath, "utf8"));
    const effective = effectivePath ? JSON.parse(fs.readFileSync(effectivePath, "utf8")) : null;
    out = reconcile(desired, effective);
  } catch (e) {
    console.log(JSON.stringify({ status: "blocked", error: "invalid_input" }));
    process.exit(1);
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.status === "ready" || out.status === "isolated" ? 0 : out.status === "blocked" ? 1 : 2);
}
