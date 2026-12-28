// Service identities of the internal Local AI Engineering Intelligence system
// (#1072, INT-004). Pure functions; no I/O, no clock, no secret value.
//
//   validateContract(contract)          -> { ok, errors[] }
//   authorize(contract, request, opts)  -> { allow, reason, ... } (default deny)
//   credentialStatus(credential, issuedAt, now) -> "ok" | "rotate-now" | "expired" | "unknown"
//   permissionMatrix(contract)          -> { actions[], rows: { identity: { action: bool } } }
//   permissionMatrixMarkdown(contract)  -> the table rendered in docs/intel/identities.md
//   containsSecretMaterial(string)      -> bool
//   redactForLog(value, { secretValues, secretNames }) -> deep copy safe to log
//   decisionLogLine(decision)           -> one JSON line, never credential material
//
// This module is isolated from the production Worker: it imports nothing
// from worker/. The secret patterns below are adapted from
// worker/lib/evidence.js containsCredential (#196) plus key and token shapes
// that a CI system can leak.
import { DETECTORS } from "./redaction.js";

export const IDENTITIES_CONTRACT_VERSION = 1;

export const REASONS = Object.freeze([
  "allowed",
  "malformed-request",
  "unknown-identity",
  "identity-revoked",
  "unknown-action",
  "not-granted",
  "resource-mismatch",
  "environment-not-intel",
  "production-resource",
  "credential-missing",
  "credential-mismatch",
  "credential-expired",
  "credential-age-unknown",
  "key-revoked",
]);

const DAY_MS = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const IDENT = /^[a-z][a-z0-9-]*$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const own = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);

// Fields that would carry a secret's value. The contract names secrets; it
// never holds one, so any of these keys anywhere in it is an error.
const VALUE_FIELDS = /^(value|secret|token|password|private[_-]?key|key[_-]?material|plaintext|pem)$/i;

function walk(x, path, visit) {
  visit(x, path);
  if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`, visit));
  else if (isObj(x)) for (const [k, v] of Object.entries(x)) walk(v, `${path}.${k}`, visit);
}

export function validateContract(c) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(c)) return { ok: false, errors: ["contract is not an object"] };
  if (c.schema !== "intel.identities") err("schema must be intel.identities");
  if (c.version !== IDENTITIES_CONTRACT_VERSION) err(`version must be ${IDENTITIES_CONTRACT_VERSION}`);
  if (!Array.isArray(c.environments) || !c.environments.length) err("environments must be a non-empty list");
  const prefix = c.resource_prefix;
  if (typeof prefix !== "string" || !prefix) err("resource_prefix is required");
  for (const e of c.environments || []) if (typeof e !== "string" || !e.startsWith(prefix || "\u0000")) err(`environment ${JSON.stringify(e)} does not start with ${JSON.stringify(prefix)}`);
  const forbiddenEnvs = new Set(c.forbidden_resources?.environments || []);
  for (const e of c.environments || []) if (forbiddenEnvs.has(e)) err(`environment ${e} is also forbidden`);

  const resources = isObj(c.resources) ? c.resources : (err("resources must be an object"), {});
  const actions = isObj(c.actions) ? c.actions : (err("actions must be an object"), {});
  for (const [a, spec] of Object.entries(actions)) {
    if (!/^[a-z]+(\.[a-z]+)+$/.test(a)) err(`action name ${a} is malformed`);
    if (!isObj(spec) || !own(resources, spec.resource)) err(`action ${a} names an unknown resource ${spec?.resource}`);
    if (typeof spec?.writes !== "boolean") err(`action ${a}: writes must be a boolean`);
    if (a.includes("*")) err(`action ${a}: wildcards are not allowed`);
  }

  const stores = isObj(c.credential_stores) ? c.credential_stores : (err("credential_stores must be an object"), {});
  let namePattern;
  try { namePattern = new RegExp(c.credential_name_pattern); } catch { err("credential_name_pattern is not a regular expression"); namePattern = /^$/; }
  const maxRot = c.max_rotation_days;
  if (!Number.isInteger(maxRot) || maxRot < 1) err("max_rotation_days must be a positive integer");

  const ids = isObj(c.identities) ? c.identities : (err("identities must be an object"), {});
  for (const required of ["collector", "processor", "reviewer", "release", "sync"]) if (!own(ids, required)) err(`identity ${required} is missing`);
  const seenNames = new Map();
  const forbiddenSecrets = new Set(c.forbidden_resources?.secrets || []);
  for (const [id, spec] of Object.entries(ids)) {
    if (!IDENT.test(id)) err(`identity name ${id} is malformed`);
    if (!isObj(spec)) { err(`identity ${id} is not an object`); continue; }
    if (!Array.isArray(spec.grants) || !spec.grants.length) err(`identity ${id} has no grants`);
    const grants = new Set(spec.grants || []);
    if (grants.size !== (spec.grants || []).length) err(`identity ${id} lists a grant twice`);
    for (const g of grants) if (!own(actions, g)) err(`identity ${id} is granted unknown action ${g}`);
    for (const rule of c.separation_of_duties || []) {
      if (rule.actions.every((a) => grants.has(a))) err(`identity ${id} holds ${rule.actions.join(" and ")} together (${rule.why})`);
    }
    if ((c.read_only_identities || []).includes(id)) {
      for (const g of grants) if (actions[g]?.writes) err(`read-only identity ${id} is granted write action ${g}`);
    }
    if (!Array.isArray(spec.credentials)) { err(`identity ${id}: credentials must be a list (empty for binding-only)`); continue; }
    for (const cred of spec.credentials) {
      const where = `identity ${id} credential ${cred?.name}`;
      if (!isObj(cred)) { err(`identity ${id} has a malformed credential`); continue; }
      if (!namePattern.test(cred.name || "")) err(`${where}: name does not match ${c.credential_name_pattern}`);
      if (forbiddenSecrets.has(cred.name)) err(`${where}: reuses a production secret name`);
      if (seenNames.has(cred.name)) err(`${where}: also held by ${seenNames.get(cred.name)}; each identity has its own credentials`);
      seenNames.set(cred.name, id);
      for (const side of ["holder", "verifier"]) {
        if (!isObj(cred[side]) || !own(stores, cred[side].store)) err(`${where}: ${side} store ${cred[side]?.store} is not a declared credential store`);
      }
      if (cred.holder?.store === "public-key") err(`${where}: a holder never keeps its secret as a public key`);
      if (cred.holder?.store === "operator-supplied-at-runtime" && !cred.open_decision) err(`${where}: operator-supplied-at-runtime needs an open_decision`);
      if (cred.verifier?.name && !namePattern.test(cred.verifier.name)) err(`${where}: verifier name does not match ${c.credential_name_pattern}`);
      if (!Number.isInteger(cred.rotation_max_days) || cred.rotation_max_days < 1 || cred.rotation_max_days > maxRot) err(`${where}: rotation_max_days must be 1..${maxRot}`);
      if (!Number.isInteger(cred.overlap_days) || cred.overlap_days < 0 || cred.overlap_days >= cred.rotation_max_days) err(`${where}: overlap_days must be 0..rotation_max_days-1`);
    }
  }
  walk(c, "$", (v, p) => {
    if (isObj(v)) for (const k of Object.keys(v)) if (VALUE_FIELDS.test(k)) err(`${p}.${k}: a secret value field is not allowed in the contract`);
    if (typeof v === "string" && containsSecretMaterial(v)) err(`${p}: looks like secret material`);
  });
  return { ok: errors.length === 0, errors };
}

// Age of a credential. "rotate-now" starts overlap_days before the maximum
// age, so a new key id can be issued and both accepted while clients move.
export function credentialStatus(cred, issuedAt, now) {
  if (!isObj(cred) || typeof issuedAt !== "string" || !ISO.test(issuedAt) || typeof now !== "string" || !ISO.test(now)) return "unknown";
  const age = Date.parse(now) - Date.parse(issuedAt);
  if (!Number.isFinite(age) || age < 0) return "unknown";
  const max = cred.rotation_max_days * DAY_MS;
  if (age >= max) return "expired";
  if (age >= max - cred.overlap_days * DAY_MS) return "rotate-now";
  return "ok";
}

const deny = (reason, request, extra = {}) => ({ allow: false, reason, identity: request?.identity ?? null, action: request?.action ?? null, resource: request?.resource ?? null, ...extra });

// request: { identity, action, resource, environment, credential?: { name, key_id, issued_at } }
// opts:    { now, revocations?: { identities?: [id], keys?: [{ name, key_id }] } }
// Every path that is not an explicit grant denies.
export function authorize(contract, request, opts = {}) {
  if (!isObj(request)) return deny("malformed-request", request);
  for (const k of ["identity", "action", "resource", "environment"]) if (typeof request[k] !== "string" || !request[k]) return deny("malformed-request", request);
  const { identity, action, resource, environment } = request;
  if (!own(contract.identities, identity)) return deny("unknown-identity", request);
  const revoked = opts.revocations || {};
  if ((revoked.identities || []).includes(identity)) return deny("identity-revoked", request);
  const spec = contract.identities[identity];
  if (!own(contract.actions, action)) return deny("unknown-action", request);
  const fr = contract.forbidden_resources || {};
  const prodNames = [...(fr.workers || []), ...(fr.d1_databases || []), ...(fr.environments || [])];
  if (prodNames.includes(resource) || prodNames.includes(environment)) return deny("production-resource", request);
  if (!contract.environments.includes(environment)) return deny("environment-not-intel", request);
  if (!resource.startsWith(contract.resource_prefix)) return deny("production-resource", request);
  // The resource is named intel-<class>[-suffix]; its class must be the one the action acts on.
  const cls = contract.actions[action].resource;
  const want = contract.resource_prefix + cls;
  if (resource !== want && !resource.startsWith(want + "-")) return deny("resource-mismatch", request);
  if (!spec.grants.includes(action)) return deny("not-granted", request);
  if (spec.credentials.length) {
    const cred = request.credential;
    if (!isObj(cred) || typeof cred.name !== "string" || typeof cred.key_id !== "string") return deny("credential-missing", request);
    const declared = spec.credentials.find((x) => x.name === cred.name);
    if (!declared || !KEY_ID.test(cred.key_id)) return deny("credential-mismatch", request);
    if ((revoked.keys || []).some((k) => k.name === cred.name && k.key_id === cred.key_id)) return deny("key-revoked", request, { key_id: cred.key_id });
    const status = credentialStatus(declared, cred.issued_at, opts.now);
    if (status === "unknown") return deny("credential-age-unknown", request, { key_id: cred.key_id });
    if (status === "expired") return deny("credential-expired", request, { key_id: cred.key_id });
    return { allow: true, reason: "allowed", identity, action, resource, key_id: cred.key_id, credential_status: status };
  }
  return { allow: true, reason: "allowed", identity, action, resource };
}

export function permissionMatrix(contract) {
  const actions = Object.keys(contract.actions);
  const rows = {};
  for (const [id, spec] of Object.entries(contract.identities)) {
    rows[id] = Object.fromEntries(actions.map((a) => [a, spec.grants.includes(a)]));
  }
  return { actions, rows };
}

export function permissionMatrixMarkdown(contract) {
  const { actions, rows } = permissionMatrix(contract);
  const ids = Object.keys(rows);
  const head = `| Action | Resource | ${ids.join(" | ")} |`;
  const sep = `| --- | --- | ${ids.map(() => ":---:").join(" | ")} |`;
  const body = actions.map((a) => `| \`${a}\` | \`${contract.actions[a].resource}\` | ${ids.map((id) => (rows[id][a] ? "allow" : "—")).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

// Secret shapes. Synthetic test values are built at run time, never committed.
// The formats with a fixed shape are INT-015's own (redaction.js), so the
// repository scan knows every token that ingestion knows. Its rule for
// NAME=value is not used here: in source code it matches ordinary assignments.
const FIXED_SHAPES = new Set(["private_key", "github_token", "gitlab_token", "aws_access_key_id", "slack_token", "stripe_key", "google_api_key", "npm_token", "jwt"]);
const SECRET_PATTERNS = [
  // Without the g flag: test() must not remember a position.
  ...DETECTORS.filter((d) => FIXED_SHAPES.has(d.id)).map((d) => new RegExp(d.re.source, d.re.flags.replace("g", ""))),
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
  /\/\/[^/\s:@]+:[^/\s@]+@/,
  /[?&;][\w-]*?(api[-_]?key|apikey|access[-_]?token|token|secret|password|signature|sig)=[^&\s]{8,}/i,
  /\b[A-Z][A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|SIGNING_KEY|API_KEY)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{16,}/,
  /"[\w-]*?(api[-_]?key|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|signing[-_]?key|password)"\s*:\s*"(?!<redacted>")[^"]{8,}"/i,
  // A quoted password may hold spaces.
  /(password|passwd|passphrase)(?:(?!passw|passphrase)[\w-])*["']?\s*[:=]\s*("(?!<redacted>")[^"]{12,}"|'(?!<redacted>')[^']{12,}')/i,
];

export function containsSecretMaterial(s) {
  return typeof s === "string" && SECRET_PATTERNS.some((re) => re.test(s));
}

const SECRET_KEY_NAMES = /(secret|token|password|passwd|private[_-]?key|signing[_-]?key|api[_-]?key|authorization|cookie|credential)/i;
const REDACTED = "<redacted>";

// A deep copy that is safe to log: values under secret-like keys, any string
// containing a known secret value, and any string shaped like a secret are
// replaced. key_id is kept (it names a key, it is not one).
export function redactForLog(value, { secretValues = [], secretNames = [] } = {}) {
  const known = secretValues.filter((v) => typeof v === "string" && v.length >= 8);
  const names = new Set(secretNames);
  const seen = new WeakSet();
  const scrub = (v, key) => {
    if (key !== undefined && key !== "key_id" && (names.has(key) || SECRET_KEY_NAMES.test(key))) return v == null ? v : REDACTED;
    if (typeof v === "string") {
      let out = v;
      for (const k of known) if (out.includes(k)) out = out.split(k).join(REDACTED);
      return containsSecretMaterial(out) ? REDACTED : out;
    }
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return "[circular]";
    seen.add(v);
    if (Array.isArray(v)) return v.map((x) => scrub(x));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
  };
  return scrub(value);
}

// The only form in which an authorization decision is logged.
export function decisionLogLine(decision) {
  const pick = { allow: !!decision?.allow, reason: decision?.reason ?? "malformed-request", identity: decision?.identity ?? null, action: decision?.action ?? null, resource: decision?.resource ?? null };
  if (typeof decision?.key_id === "string" && KEY_ID.test(decision.key_id)) pick.key_id = decision.key_id;
  if (typeof decision?.credential_status === "string") pick.credential_status = decision.credential_status;
  return JSON.stringify(redactForLog(pick));
}
