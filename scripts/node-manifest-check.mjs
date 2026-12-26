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
//   node scripts/node-manifest-check.mjs --restore backup.json --into <env> [--retired a,b] [--revoked a,b]
//   exit 0: rehearsal produced (routing disabled, revalidation pending) · 1: refused or invalid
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
//   credential_refs[] { ref: "cred:NAME", state: active | retired | revoked }
//                     (revoked is never reactivated by a restore)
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
const CRED_STATES = ["active", "retired", "revoked"];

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
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    // A key can carry a value too. One that looks like a secret is never part of a path.
    const shown = SECRET_SHAPES.some(([re]) => re.test(k)) ? "[redacted]" : k, at = p ? `${p}.${shown}` : shown;
    if (shown !== k) out.push([at, k]);
    walkStrings(x, at, out);
  }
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
  if (!m || typeof m !== "object" || Array.isArray(m)) return { ok: false, errors: [{ code: "not_an_object", path: "" }] };
  // A list of the wrong shape is reported, not walked: it would throw, and the
  // other manifests of the directory would go unchecked.
  const plain = (x) => x && typeof x === "object" && !Array.isArray(x);
  for (const [k, list] of [...["bindings", "consumers", "triggers", "credential_refs", "network_targets"].map((k) => [k, m[k]]), ["allowed.consumers", m.allowed?.consumers], ["allowed.triggers", m.allowed?.triggers]]) {
    if (list != null && !(Array.isArray(list) && list.every(plain))) err("malformed_list", k);
  }
  if (m.required_bindings != null && !(Array.isArray(m.required_bindings) && m.required_bindings.every((x) => typeof x === "string"))) err("malformed_list", "required_bindings");
  if ((Array.isArray(m.bindings) ? m.bindings : []).some((b) => b?.scope != null && !Array.isArray(b.scope))) err("malformed_list", "bindings.scope");
  if (errors.length) return { ok: false, errors };
  // Two entries for one name do not say which one stands, and comparing by name
  // would look at the last one only.
  for (const [k, key] of [["credential_refs", "ref"], ["network_targets", "endpoint"]]) {
    const seen = new Set();
    (m[k] || []).forEach((x, i) => { if (seen.has(x[key])) err("duplicate_" + (key === "ref" ? "credential_ref" : "network_target"), `${k}[${i}].${key}`); seen.add(x[key]); });
  }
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
  (m.required_bindings || []).forEach((r, i) => { if (!names.has(r)) err("missing_binding", `required_bindings[${i}]`); });

  const allowedC = new Set((m.allowed?.consumers || []).map(canonical));
  (m.consumers || []).forEach((c, i) => {
    if (!allowedC.has(canonical(c))) err("unexpected_consumer", `consumers[${i}]`);
    for (const k of ["queue", "service"]) if (envOfRef(c[k] || "") !== env) err("cross_environment_reference", `consumers[${i}].${k}`);
  });
  const allowedT = new Set((m.allowed?.triggers || []).map(canonical));
  (m.triggers || []).forEach((t, i) => { if (!allowedT.has(canonical(t))) err("unexpected_trigger", `triggers[${i}]`); });

  (m.credential_refs || []).forEach((c, i) => {
    // A reference and its state, nothing else: an extra key could carry the value
    // itself. Its name is not echoed either.
    if (Object.keys(c).some((k) => k !== "ref" && k !== "state")) err("unknown_credential_field", `credential_refs[${i}]`);
    if (!CRED.test(c.ref || "")) err("malformed_credential_ref", `credential_refs[${i}].ref`);
    if (!CRED_STATES.includes(c.state)) err("unknown_credential_state", `credential_refs[${i}].state`);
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
    .filter((e) => /value$|cross_environment_reference|live_target|live_credential|unknown_credential_field|dispatch_binding|^duplicate_|^malformed_list|^not_an_object/.test(e.code));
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
    else if (c.state !== "active" && e.state === "active") d(`credential_refs.${ref}`, c.state === "revoked" ? "revoked_credential_active" : "retired_credential_active", c.state, e.state);
    else if (c.state === "revoked" && e.state === "retired") { /* both unusable: no drift */ }
    else if (e.state !== c.state) d(`credential_refs.${ref}`, "changed", c.state, e.state);
  }
  for (const [ref, e] of ecr) if (!dcr.has(ref)) d(`credential_refs.${ref}`, "unexpected", null, e.state);

  const dn = keyed(desired.network_targets, "endpoint"), en = keyed(effective.network_targets, "endpoint");
  for (const [k, t] of en) if (!dn.has(k)) d(`network_targets.${k}`, "unexpected", null, t.via);
  for (const [k, t] of dn) if (!en.has(k)) d(`network_targets.${k}`, "missing", t.via, null);
  else if (en.get(k).via !== t.via) d(`network_targets.${k}`, "changed", t.via, en.get(k).via);

  let status;
  if (diff.some((x) => x.kind === "retired_credential_active" || x.kind === "revoked_credential_active")) status = "blocked";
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
 * Rehearse a restore from a backup manifest into a NON-production environment.
 *
 *   rehearseRestore(backup, { into, retiredSince, revokedSince, effective, restoredAt })
 *
 *   into          target environment (default: the backup's). "production" is
 *                 refused: restoring production is an owner action, not a rehearsal.
 *                 An isolated target (local-sim, preview) different from the
 *                 backup's environment is an isolated namespace: every reference
 *                 is re-scoped to it, every network target becomes a simulator
 *                 target and every credential reference is marked retired.
 *   retiredSince  credential refs retired after the backup was taken
 *   revokedSince  credential refs revoked after the backup was taken (sticky:
 *                 never active again after restore, whatever the backup says)
 *   restoredAt    the restore time; every network target must be revalidated
 *                 after it (canRouteAfterRestore) before routing is enabled
 *
 * The restored manifest always starts isolated (routing disabled) and must be
 * re-reconciled; nothing here applies anything.
 */
export function rehearseRestore(backup, { into = null, retiredSince = [], revokedSince = [], effective = null, restoredAt = 0 } = {}) {
  const target = into || backup.environment;
  if (target === "production") return { ok: false, refused: "restore_into_production", routing: "disabled" };
  if (!ENVIRONMENTS.includes(target)) return { ok: false, refused: "unknown_environment", routing: "disabled" };
  const retired = new Set(retiredSince), revoked = new Set(revokedSince);
  let restored = JSON.parse(JSON.stringify(backup));
  const namespaced = target !== backup.environment;
  if (namespaced) {
    if (!ISOLATED_ENVS.has(target)) return { ok: false, refused: "cross_environment_restore_needs_isolated_target", routing: "disabled" };
    restored = rescope(restored, backup.environment, target);
    restored.network_targets = (restored.network_targets || []).map((t) => ({ ...t, via: "simulator" }));
    restored.credential_refs = (restored.credential_refs || []).map((c) => ({ ...c, state: c.state === "revoked" ? "revoked" : "retired" }));
    restored.bindings = (restored.bindings || []).filter((b) => !DISPATCH_TYPES.has(b.type));
    restored.required_bindings = (restored.required_bindings || []).filter((n) => restored.bindings.some((b) => b.name === n));
    restored.consumers = []; restored.allowed = { ...(restored.allowed || {}), consumers: [] };
  }
  restored.activation = "isolated";
  restored.credential_refs = (restored.credential_refs || []).map((c) =>
    revoked.has(c.ref) || c.state === "revoked" ? { ...c, state: "revoked" } : retired.has(c.ref) ? { ...c, state: "retired" } : c);
  restored.network_targets = (restored.network_targets || []).map((t) => ({ ...t, revalidate_after: restoredAt }));
  const check = reconcile(restored, effective);
  return {
    ok: true, into: target, namespaced, restored, revision: revisionOf(restored), reconcile: check,
    kept_retired: [...retired].filter((r) => restored.credential_refs.some((c) => c.ref === r && c.state !== "active")),
    kept_revoked: [...revoked].filter((r) => restored.credential_refs.some((c) => c.ref === r && c.state === "revoked")),
    routing: "disabled",
    revalidation: restored.network_targets.map((t) => ({ endpoint: t.endpoint, after: restoredAt, status: "pending" })),
  };
}

/**
 * May routing be enabled after a restore? Every network target needs fresh,
 * passing evidence taken after the restore: identity verified and the same
 * hash at the reference checkpoint. Evidence is a list of
 *   { endpoint, verified_at, identity: "pass" | "fail", checkpoint_match: bool }
 * Re-enabling is still a separate, explicitly authorized step.
 */
export function canRouteAfterRestore(rehearsal, evidence = []) {
  if (!rehearsal || !rehearsal.ok) return { ok: false, reasons: ["no_restore"], targets: [] };
  const byEp = new Map();
  for (const e of evidence) if (!byEp.has(e.endpoint) || byEp.get(e.endpoint).verified_at < e.verified_at) byEp.set(e.endpoint, e);
  const targets = rehearsal.restored.network_targets.map((t) => {
    const e = byEp.get(t.endpoint);
    const reason = !e ? "revalidation_missing"
      : !(e.verified_at > t.revalidate_after) ? "revalidation_stale"
      : e.identity !== "pass" ? "identity_failed"
      : e.checkpoint_match !== true ? "checkpoint_mismatch" : null;
    return { endpoint: t.endpoint, ok: !reason, reason };
  });
  const reasons = targets.filter((t) => !t.ok).map((t) => t.endpoint + ":" + t.reason);
  if (rehearsal.reconcile.status === "blocked") reasons.push("reconcile_blocked");
  return { ok: reasons.length === 0 && targets.length > 0, reasons, targets };
}

function rescope(v, from, to) {
  if (typeof v === "string") return v.replace(new RegExp("^([a-z0-9]+):" + from + "/"), "$1:" + to + "/");
  if (Array.isArray(v)) return v.map((x) => rescope(x, from, to));
  if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = k === "environment" ? to : rescope(x, from, to); return o; }
  return v;
}

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

// ---- CLI ------------------------------------------------------------------------
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--restore") {
    const opt = (name) => { const k = args.indexOf(name); return k > 0 ? args[k + 1] : null; };
    const list = (name) => (opt(name) || "").split(",").filter(Boolean);
    let r;
    try {
      const backup = JSON.parse(fs.readFileSync(args[1], "utf8"));
      r = rehearseRestore(backup, { into: opt("--into"), retiredSince: list("--retired"), revokedSince: list("--revoked") });
    } catch (e) { console.log(JSON.stringify({ ok: false, refused: "invalid_input" })); process.exit(1); }
    if (!r.ok) { console.log(JSON.stringify(r)); process.exit(1); }
    const out = { ok: true, into: r.into, namespaced: r.namespaced, routing: r.routing, revision: r.revision, status: r.reconcile.status,
      kept_retired: r.kept_retired, kept_revoked: r.kept_revoked, revalidation: r.revalidation, diff: r.reconcile.diff };
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }
  const [desiredPath, effectivePath] = args;
  if (!desiredPath) { console.error("usage: node scripts/node-manifest-check.mjs desired.json [effective.json] | --restore backup.json --into <env> [--retired a,b] [--revoked a,b]"); process.exit(1); }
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
