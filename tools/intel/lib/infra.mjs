// Infrastructure checks and the deploy gate for the internal intelligence
// system (INT-005, #1073).
//
// Pure functions: no file, network or process access. scripts/intel-infra-check.mjs
// and scripts/intel-deploy-gate.mjs read the files and the environment and
// call these. Every decision defaults to refusal.
//
// Imports nothing from worker/ (the production site Worker).
import { createHash } from "node:crypto";
import { containsSecretMaterial } from "./identities.mjs";

export const DEPLOY_CONTRACT_VERSION = 1;

/** Reasons a deploy is refused; a decision lists every one that applies. */
export const DEPLOY_REASONS = Object.freeze([
  "wrong-event",
  "wrong-ref",
  "confirm-missing",
  "confirm-mismatch",
  "config-invalid",
  "migrations-invalid",
  "placeholders-present",
  "credential-missing",
  "account-missing",
]);

// ---------------------------------------------------------------- JSONC
/**
 * Parse JSON with // and /* comments and trailing commas (the wrangler.jsonc
 * dialect). Comment markers inside strings are kept.
 */
export function parseJsonc(text) {
  let out = "";
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      i = end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** sha256 hex of the config text: the value an operator types to confirm a deploy. */
export function configDigest(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/** The exact confirmation phrase for one config text and Worker name. */
export function confirmPhrase(workerName, text) {
  return `deploy ${workerName} ${configDigest(text)}`;
}

// ---------------------------------------------------------------- production identifiers
/**
 * Every identifier in the production wrangler config that an intel config must
 * never reuse: names of the Worker, databases, buckets, queues, KV namespaces,
 * routes and zones, plus every id-shaped value (account, database, namespace).
 */
export function productionIdentifiers(prodConfig) {
  const names = new Set();
  const ids = new Set();
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (v && typeof v === "object") return Object.entries(v).forEach(([k, x]) => walk(x, k));
    if (typeof v !== "string") return;
    if (/^[0-9a-f]{32}$/i.test(v) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) ids.add(v.toLowerCase());
    if (["name", "database_name", "bucket_name", "queue", "pattern", "zone_name", "service", "script_name", "index_name"].includes(key)) names.add(v);
  };
  walk(prodConfig);
  return { names, ids };
}

// ---------------------------------------------------------------- config
const ALLOWED_KEYS = new Set([
  "$schema", "name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls",
  "vars", "d1_databases", "r2_buckets", "queues", "observability", "limits",
]);
export const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resourceClassOf(name, identities) {
  const prefix = identities.resource_prefix;
  return Object.keys(identities.resources || {}).find((cls) => name === `${prefix}${cls}` || name.startsWith(`${prefix}${cls}-`)) || null;
}

/** Normalise a relative path ("a/../b") without touching the filesystem. */
function normalise(p) {
  const out = [];
  for (const part of String(p).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!out.length || out[out.length - 1] === "..") out.push(".."); else out.pop(); } else out.push(part);
  }
  return out.join("/");
}

/**
 * Validate the intel wrangler config.
 *
 * @param cfg parsed config
 * @param ctx { identities, production: {names:Set, ids:Set}, configPath, killSwitchVar, killSwitchDefault }
 * @returns { ok, errors: [{rule, detail}], placeholders: [binding], resources: [{kind, name, class}] }
 */
export function checkConfig(cfg, ctx) {
  const errors = [];
  const placeholders = [];
  const resources = [];
  const err = (rule, detail) => errors.push({ rule, detail });
  const { identities, production } = ctx;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, errors: [{ rule: "not-an-object", detail: typeof cfg }], placeholders, resources };
  const forbidden = new Set([
    ...(identities.forbidden_resources?.workers || []),
    ...(identities.forbidden_resources?.d1_databases || []),
    ...(production?.names || []),
  ]);
  const prodIds = production?.ids || new Set();

  for (const k of Object.keys(cfg)) if (!ALLOWED_KEYS.has(k)) err("key-not-allowed", k);

  const named = (kind, name) => {
    if (typeof name !== "string" || !name) return err("name-missing", kind);
    if (forbidden.has(name)) return err("production-name", `${kind} ${name}`);
    const cls = resourceClassOf(name, identities);
    if (!cls) return err("name-not-intel-class", `${kind} ${name}`);
    resources.push({ kind, name, class: cls });
  };
  const binding = (kind, b) => {
    if (typeof b !== "string" || !/^INTEL_[A-Z0-9_]+$/.test(b)) err("binding-not-intel", `${kind} ${b}`);
  };

  named("worker", cfg.name);
  if (cfg.workers_dev !== false) err("workers-dev-not-false", cfg.workers_dev);
  if (cfg.preview_urls !== false) err("preview-urls-not-false", cfg.preview_urls);

  const base = normalise(String(ctx.configPath || "tools/intel/infra/wrangler.intel.jsonc").split("/").slice(0, -1).join("/"));
  const inside = (rel) => normalise(`${base}/${rel}`).startsWith("tools/intel/");
  if (typeof cfg.main !== "string" || !inside(cfg.main)) err("main-outside-intel", cfg.main);

  const vars = cfg.vars || {};
  if (typeof vars !== "object" || Array.isArray(vars)) err("vars-not-object", vars);
  for (const [k, v] of Object.entries(vars)) {
    if (!/^INTEL_[A-Z0-9_]+$/.test(k)) err("var-not-intel", k);
    if (typeof v !== "string") err("var-not-string", k);
    else if (containsSecretMaterial(v) || containsSecretMaterial(`${k}=${v}`)) err("var-secret-shaped", k);
  }
  const ks = ctx.killSwitchVar || "INTEL_INGEST_STATE";
  if (vars[ks] !== (ctx.killSwitchDefault || "stopped")) err("kill-switch-not-stopped", `${ks}=${vars[ks]}`);

  for (const d of cfg.d1_databases || []) {
    binding("d1", d.binding);
    named("d1", d.database_name);
    const id = String(d.database_id || "");
    if (!UUID.test(id)) err("d1-id-malformed", d.binding);
    else if (id === PLACEHOLDER_ID) placeholders.push(`d1:${d.binding}`);
    else if (prodIds.has(id.toLowerCase())) err("production-id", `d1 ${d.binding}`);
    if (d.preview_database_id !== undefined) err("preview-database-not-allowed", d.binding);
    if (typeof d.migrations_dir !== "string" || !inside(d.migrations_dir)) err("migrations-outside-intel", d.migrations_dir);
  }
  for (const b of cfg.r2_buckets || []) {
    binding("r2", b.binding);
    named("r2", b.bucket_name);
    if (b.jurisdiction !== undefined && typeof b.jurisdiction !== "string") err("r2-jurisdiction", b.binding);
  }
  const q = cfg.queues || {};
  for (const p of q.producers || []) { binding("queue-producer", p.binding); named("queue", p.queue); }
  for (const c of q.consumers || []) {
    named("queue", c.queue);
    if (!c.dead_letter_queue) err("consumer-without-dlq", c.queue);
    else named("dead-letter-queue", c.dead_letter_queue);
    if (!(Number.isInteger(c.max_retries) && c.max_retries >= 0 && c.max_retries <= 10)) err("consumer-retries", c.queue);
  }
  // Every id-shaped string anywhere must not be a production id.
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") return Object.values(v).forEach(walk);
    if (typeof v === "string" && prodIds.has(v.toLowerCase())) err("production-id", "value");
  };
  walk(cfg);

  return { ok: errors.length === 0, errors, placeholders, resources };
}

// ---------------------------------------------------------------- migrations
const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const FORBIDDEN_SQL = /\b(ATTACH|DETACH|PRAGMA|VACUUM)\b/i;

function stripSql(sql) {
  return String(sql).replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Names of every table, index, view and trigger the given SQL files create. */
export function createdObjects(files) {
  const names = new Set();
  for (const f of files) for (const m of stripSql(f.sql).matchAll(/\bCREATE\s+(?:UNIQUE\s+)?(?:TEMP\w*\s+)?(?:VIRTUAL\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z0-9_.]+)/gi)) names.add(m[1].toLowerCase());
  return names;
}

/**
 * Validate the intel migrations: contiguous NNNN_name.sql from 0001, no
 * ATTACH/DETACH/PRAGMA/VACUUM, every object created or changed is an intel_
 * object, and none shares a name with a production object. The production
 * schema already has intel_events and intel_daily_aggregates (the
 * customer-facing market-intelligence feature); reusing those names would
 * make the two systems easy to confuse in a query, a backup or a review.
 *
 * @param files [{ name, sql }]
 * @param opts { productionObjects: Set<string> } names from migrations/
 */
export function checkMigrations(files, opts = {}) {
  const prodObjects = opts.productionObjects || new Set();
  const errors = [];
  const err = (rule, detail) => errors.push({ rule, detail });
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  if (!sorted.length) err("no-migrations", "");
  sorted.forEach((f, i) => {
    const m = MIGRATION_NAME.exec(f.name);
    if (!m) return err("migration-name", f.name);
    if (Number(m[1]) !== i + 1) err("migration-not-contiguous", f.name);
    const sql = stripSql(f.sql);
    if (FORBIDDEN_SQL.test(sql)) err("forbidden-statement", `${f.name}: ${FORBIDDEN_SQL.exec(sql)[1].toUpperCase()}`);
    const targets = [
      ...sql.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?(?:TEMP\w*\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z0-9_.]+)/gi),
      ...sql.matchAll(/\bON\s+(?!CONFLICT\b)["`[]?([A-Za-z0-9_.]+)["`\]]?\s*\(/gi),
      ...sql.matchAll(/\b(?:ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)(?:\s+IF\s+EXISTS)?|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REFERENCES)\s+["`[]?([A-Za-z0-9_.]+)/gi),
    ].map((x) => x[1]);
    for (const t of targets) if (!/^intel_[a-z0-9_]+$/.test(t)) err("object-not-intel", `${f.name}: ${t}`);
    for (const t of new Set(targets)) if (prodObjects.has(t.toLowerCase())) err("production-object-name", `${f.name}: ${t}`);
    if (!/\bCREATE\b/i.test(sql) && !/\bALTER\b/i.test(sql)) err("migration-empty", f.name);
  });
  return { ok: errors.length === 0, errors, count: sorted.length };
}

// ---------------------------------------------------------------- deploy gate
/**
 * Decide whether a deploy may proceed. Refuses unless every condition holds;
 * returns every reason that applies, never a credential value.
 *
 * @param input {
 *   contract,                        deploy.v1.json
 *   event, ref,                      GITHUB_EVENT_NAME, GITHUB_REF
 *   confirm,                         the operator's typed confirmation
 *   configText,                      the exact bytes being deployed
 *   configCheck, migrationsCheck,    results of checkConfig / checkMigrations
 *   credentialPresent, accountPresent  booleans only
 * }
 */
export function deployDecision(input) {
  const reasons = [];
  const c = input?.contract || {};
  if (!input || typeof input !== "object") return { allowed: false, reasons: ["config-invalid"] };
  if (input.event !== c.allowed_event) reasons.push("wrong-event");
  if (input.ref !== c.allowed_ref) reasons.push("wrong-ref");
  const expected = typeof input.configText === "string" && c.worker ? confirmPhrase(c.worker, input.configText) : null;
  const confirm = typeof input.confirm === "string" ? input.confirm.trim() : "";
  if (!confirm) reasons.push("confirm-missing");
  else if (!expected || confirm !== expected) reasons.push("confirm-mismatch");
  if (!input.configCheck?.ok) reasons.push("config-invalid");
  if (!input.migrationsCheck?.ok) reasons.push("migrations-invalid");
  if (!input.configCheck || (input.configCheck.placeholders || []).length > 0) reasons.push("placeholders-present");
  if (input.credentialPresent !== true) reasons.push("credential-missing");
  if (input.accountPresent !== true) reasons.push("account-missing");
  return { allowed: reasons.length === 0, reasons: [...new Set(reasons)] };
}

/** Validate the deploy contract against the identities contract. */
export function validateDeployContract(d, identities) {
  const errors = [];
  const err = (rule, detail) => errors.push({ rule, detail });
  if (d?.schema !== "intel.deploy" || d?.version !== DEPLOY_CONTRACT_VERSION) err("schema", `${d?.schema} v${d?.version}`);
  if (!(identities.environments || []).includes(d?.environment)) err("environment-not-intel", d?.environment);
  if ((identities.forbidden_resources?.environments || []).includes(d?.environment)) err("production-environment", d?.environment);
  if (d?.allowed_event !== "workflow_dispatch") err("allowed-event", d?.allowed_event);
  if (d?.allowed_ref !== "refs/heads/main") err("allowed-ref", d?.allowed_ref);
  const cred = d?.credential || {};
  const pattern = new RegExp(identities.credential_name_pattern);
  if (!pattern.test(cred.name || "")) err("credential-name", cred.name);
  if ((identities.forbidden_resources?.secrets || []).includes(cred.name)) err("production-secret", cred.name);
  const identityCreds = Object.values(identities.identities || {}).flatMap((i) => (i.credentials || []).flatMap((x) => [x.name, x.verifier?.name]));
  if (identityCreds.includes(cred.name)) err("credential-shared-with-identity", cred.name);
  if (cred.store !== "github-environment-secret" || cred.holder !== d?.environment) err("credential-store", `${cred.store}/${cred.holder}`);
  if (!(Number.isInteger(cred.rotation_days) && cred.rotation_days > 0 && cred.rotation_days <= identities.max_rotation_days)) err("credential-rotation", cred.rotation_days);
  if (Object.keys(cred).some((k) => /value|secret_value|token_value/i.test(k))) err("credential-value-field", Object.keys(cred));
  for (const v of d?.variables || []) if (!pattern.test(v.name || "") || v.secret !== false) err("variable", v.name);
  if (typeof d?.worker !== "string" || !d.worker.startsWith(identities.resource_prefix)) err("worker", d?.worker);
  return { ok: errors.length === 0, errors };
}
