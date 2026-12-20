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
  "config-path-mismatch",
  "commit-unknown",
  "confirm-missing",
  "confirm-mismatch",
  "config-invalid",
  "migrations-invalid",
  "placeholders-present",
  "credential-missing",
  "account-missing",
  "deployment-held",
  "account-isolation-unverified",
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
  // Trailing commas, outside strings only.
  let clean = "";
  for (let k = 0; k < out.length; k++) {
    const ch = out[k];
    if (ch === '"') { let j = k + 1; while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1; clean += out.slice(k, j + 1); k = j; continue; }
    if (ch === ",") { let j = k + 1; while (/\s/.test(out[j] || "")) j++; if (out[j] === "}" || out[j] === "]") continue; }
    clean += ch;
  }
  // A key wrangler and this checker could read differently is refused.
  return JSON.parse(clean, (key, value) => { if (key === "__proto__" || key === "constructor" || key === "prototype") throw new Error(`refused key ${key}`); return value; });
}

/** sha256 hex of the config text: the value an operator types to confirm a deploy. */
export function configDigest(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * The exact confirmation phrase for one Worker, config text and commit. The
 * commit (the full 40-character SHA of the run, GITHUB_SHA) binds the phrase
 * to the Worker code and migrations as well as to the config bytes: a phrase
 * typed for one commit does not approve a later one.
 */
export function confirmPhrase(workerName, text, commit) {
  return `deploy ${workerName} ${configDigest(text)} ${commit}`;
}

/**
 * The paths the deploy contract must name. The workflow passes the config
 * path to wrangler through the job's INTEL_DEPLOY_CONFIG variable, and the
 * gate refuses unless that variable, the contract and these values agree, so
 * the file the gate checks is the file wrangler deploys.
 */
export const INTEL_DEPLOY_PATHS = Object.freeze({
  // One intel config (INT-002's), checked by both INT-005 (this file) and
  // INT-003 (tools/intel/isolation.mjs); INT-019's schema is its migrations.
  config: "tools/intel/infra/wrangler.jsonc",
  migrations_dir: "tools/intel/infra/migrations",
  workflow: ".github/workflows/intel-infrastructure.yml",
  deploy_job: "deploy",
});
const COMMIT = /^[0-9a-f]{40}$/;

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
  // account_id pins the intel account (INT-003 checks it against the
  // inventory); routes must be empty and crons absent; env holds the
  // intel-staging block, checked here with the same rules.
  "account_id", "routes", "triggers", "env",
]);
// Keys an env block may not set: it inherits the top level's Worker, entry
// point and account, and holds no nested environments.
const ENV_FORBIDDEN_KEYS = new Set(["$schema", "name", "main", "account_id", "compatibility_date", "env"]);
export const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
// INT-002's placeholder convention; real ids are UUIDs.
export const PLACEHOLDER_PREFIX = "UNPROVISIONED-";
const isPlaceholder = (id) => id === PLACEHOLDER_ID || id.startsWith(PLACEHOLDER_PREFIX);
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
  const envPlaceholders = [];
  const at = ctx.envName ? `env.${ctx.envName}: ` : "";
  const err = (rule, detail) => errors.push({ rule, detail: `${at}${detail}` });
  const { identities, production } = ctx;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, errors: [{ rule: "not-an-object", detail: typeof cfg }], placeholders, resources };
  const forbidden = new Set([
    ...(identities.forbidden_resources?.workers || []),
    ...(identities.forbidden_resources?.d1_databases || []),
    ...(production?.names || []),
  ]);
  const prodIds = production?.ids || new Set();

  for (const k of Object.keys(cfg)) if (!ALLOWED_KEYS.has(k) || (ctx.envName && ENV_FORBIDDEN_KEYS.has(k))) err("key-not-allowed", k);
  if ("routes" in cfg && !(Array.isArray(cfg.routes) && cfg.routes.length === 0)) err("routes-not-empty", JSON.stringify(cfg.routes));
  if ("route" in cfg) err("key-not-allowed", "route");
  if (cfg.triggers !== undefined && (typeof cfg.triggers !== "object" || Object.keys(cfg.triggers).some((k) => k !== "crons") || (cfg.triggers.crons || []).length)) err("crons-not-empty", JSON.stringify(cfg.triggers));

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

  if (!ctx.envName) named("worker", cfg.name);
  // An env block inherits nothing it does not set; whatever it sets is checked.
  if (!ctx.envName || "workers_dev" in cfg) { if (cfg.workers_dev !== false) err("workers-dev-not-false", cfg.workers_dev); }
  if (!ctx.envName || "preview_urls" in cfg) { if (cfg.preview_urls !== false) err("preview-urls-not-false", cfg.preview_urls); }

  const base = normalise(String(ctx.configPath || INTEL_DEPLOY_PATHS.config).split("/").slice(0, -1).join("/"));
  const inside = (rel) => normalise(`${base}/${rel}`).startsWith("tools/intel/");
  if (!ctx.envName && (typeof cfg.main !== "string" || !inside(cfg.main))) err("main-outside-intel", cfg.main);

  const vars = cfg.vars || {};
  if (typeof vars !== "object" || Array.isArray(vars)) err("vars-not-object", vars);
  for (const [k, v] of Object.entries(vars)) {
    if (!/^INTEL_[A-Z0-9_]+$/.test(k)) err("var-not-intel", k);
    if (typeof v !== "string") err("var-not-string", k);
    else if (containsSecretMaterial(v) || containsSecretMaterial(`${k}=${v}`)) err("var-secret-shaped", k);
  }
  const ks = ctx.killSwitchVar || "INTEL_INGEST_STATE";
  // Wrangler does not inherit vars into an env block, so a block that sets
  // any must ship the kill switch stopped too.
  if ((!ctx.envName || "vars" in cfg) && vars[ks] !== (ctx.killSwitchDefault || "stopped")) err("kill-switch-not-stopped", `${ks}=${vars[ks]}`);

  for (const d of cfg.d1_databases || []) {
    binding("d1", d.binding);
    named("d1", d.database_name);
    const id = String(d.database_id || "");
    if (isPlaceholder(id)) placeholders.push(`d1:${d.binding}`);
    else if (!UUID.test(id)) err("d1-id-malformed", d.binding);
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
  walk(ctx.envName ? cfg : { ...cfg, env: undefined });

  // Env blocks: the same rules. Their placeholders are reported apart, so the
  // top-level (intel-production) deploy is not blocked by staging's, nor the
  // reverse.
  if (!ctx.envName) {
    const envs = cfg.env ?? {};
    if (typeof envs !== "object" || Array.isArray(envs)) err("env-not-object", typeof envs);
    else for (const [name, block] of Object.entries(envs)) {
      if (!(identities.environments || []).includes(name) || name === "intel-production") err("env-not-intel", name);
      const sub = checkConfig(block || {}, { ...ctx, envName: name });
      errors.push(...sub.errors);
      resources.push(...sub.resources);
      envPlaceholders.push(...sub.placeholders.map((p) => `${name}:${p}`));
    }
  }
  return { ok: errors.length === 0, errors, placeholders, envPlaceholders, resources };
}

// ---------------------------------------------------------------- migrations
const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// SQL is read as tokens, not with regular expressions over the raw text, so a
// comment marker inside a string, a keyword inside a quoted identifier or a
// quoted name with spaces cannot hide a statement or a target.
//
// Token kinds: word (bare keyword or name), ident (quoted name, unquoted
// content), string, number, punct. Comments and whitespace are dropped.
export function tokenizeSql(sql) {
  const text = String(sql);
  const tokens = [];
  let i = 0;
  const closeQuoted = (open, close, kind) => {
    let j = i + 1, out = "";
    for (;;) {
      if (j >= text.length) throw new Error(`unterminated ${kind} at offset ${i}`);
      if (text[j] === close) {
        if (close !== "]" && text[j + 1] === close) { out += close; j += 2; continue; }
        break;
      }
      out += text[j++];
    }
    tokens.push({ kind, value: out });
    i = j + 1;
  };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && text[i + 1] === "-") { const n = text.indexOf("\n", i); i = n < 0 ? text.length : n + 1; continue; }
    if (c === "/" && text[i + 1] === "*") { const n = text.indexOf("*/", i + 2); if (n < 0) throw new Error(`unterminated comment at offset ${i}`); i = n + 2; continue; }
    if (c === "'") { closeQuoted("'", "'", "string"); continue; }
    if (c === '"') { closeQuoted('"', '"', "ident"); continue; }
    if (c === "`") { closeQuoted("`", "`", "ident"); continue; }
    if (c === "[") { closeQuoted("[", "]", "ident"); continue; }
    const w = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(i, i + 256));
    if (w) { tokens.push({ kind: "word", value: w[0] }); i += w[0].length; continue; }
    const n = /^(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 256));
    if (n) { tokens.push({ kind: "number", value: n[0] }); i += n[0].length; continue; }
    tokens.push({ kind: "punct", value: c });
    i++;
  }
  return tokens;
}

const isWord = (t, ...words) => t?.kind === "word" && words.includes(t.value.toUpperCase());
const isName = (t) => t?.kind === "word" || t?.kind === "ident";

/** Names of every table, index, view and trigger the given SQL files create. */
export function createdObjects(files) {
  const names = new Set();
  for (const f of files) {
    let t;
    try { t = tokenizeSql(f.sql); } catch { continue; }
    for (let i = 0; i < t.length; i++) {
      if (!isWord(t[i], "CREATE")) continue;
      let j = i + 1;
      while (isWord(t[j], "UNIQUE", "TEMP", "TEMPORARY", "VIRTUAL")) j++;
      if (!isWord(t[j], "TABLE", "INDEX", "VIEW", "TRIGGER")) continue;
      j++;
      if (isWord(t[j], "IF") && isWord(t[j + 1], "NOT") && isWord(t[j + 2], "EXISTS")) j += 3;
      if (isName(t[j])) names.add((t[j + 1]?.value === "." && isName(t[j + 2]) ? t[j + 2] : t[j]).value.toLowerCase());
    }
  }
  return names;
}

// Words refused anywhere outside a string: they attach or alter other
// databases, run code later (triggers), read other tables (SELECT, views),
// move a name (RENAME) or open transactions D1 manages itself.
const FORBIDDEN_WORDS = new Set(["ATTACH", "DETACH", "PRAGMA", "VACUUM", "TRIGGER", "VIEW", "RENAME", "SELECT", "WITH", "TEMP", "TEMPORARY", "VIRTUAL", "BEGIN", "COMMIT", "END", "SAVEPOINT", "RELEASE", "REINDEX", "ANALYZE", "LOAD_EXTENSION"]);
const DEFAULT_TABLE_PREFIX = "intel_";

// A guard trigger may only refuse a change: BEFORE INSERT, UPDATE or DELETE
// on one schema table; an optional WHEN over OLD/NEW columns, literals and
// read-only subqueries (SELECT ... FROM <schema table> ...; COALESCE, MAX,
// MIN, COUNT only); and a body of exactly SELECT RAISE(ABORT, '<message>').
// It cannot write anything or touch a table outside the schema (INT-019's
// append-only, immutability, sequence and separation-of-duties guards).
// Returns null when the statement is such a trigger, else a reason.
const WHEN_SELECT_WORDS = new Set(["SELECT", "WITH"]);
// Words that may precede "(" in a WHEN: the allowed functions and keywords.
const WHEN_FUNCTIONS = /^(COALESCE|MAX|MIN|COUNT|IN|NOT|AND|OR|EXISTS|WHEN|IS|THEN|ELSE)$/i;
function guardTriggerProblem(st, namePattern) {
  let j = 2;
  if (isWord(st[j], "IF") && isWord(st[j + 1], "NOT") && isWord(st[j + 2], "EXISTS")) j += 3;
  const name = st[j];
  if (!isName(name) || !/^trg_[a-z0-9_]+$/.test(name.value) || !namePattern.test(name.value.slice(4))) return `trigger name ${name?.value}`;
  j++;
  if (!isWord(st[j], "BEFORE") || !isWord(st[j + 1], "INSERT", "UPDATE", "DELETE") || !isWord(st[j + 2], "ON") || !isName(st[j + 3])) return "not BEFORE INSERT|UPDATE|DELETE ON <table>";
  const table = st[j + 3].value;
  if (!namePattern.test(table)) return `table ${table}`;
  j += 4;
  const body = ["BEGIN", "SELECT", "RAISE", "(", "ABORT", ",", null, ")", "END"];
  const bodyAt = st.length - body.length;
  if (bodyAt < j) return "body";
  for (let k = 0; k < body.length; k++) {
    const t = st[bodyAt + k];
    if (body[k] === null ? t?.kind !== "string" : String(t?.value).toUpperCase() !== body[k]) return "body is not exactly SELECT RAISE(ABORT, '...')";
  }
  if (j < bodyAt) {
    if (!isWord(st[j], "WHEN")) return "expected WHEN or BEGIN";
    for (let k = j + 1; k < bodyAt; k++) {
      const t = st[k];
      const up = t.kind === "word" ? t.value.toUpperCase() : null;
      if (up === "WITH") return "WHEN uses WITH";
      if (up && FORBIDDEN_WORDS.has(up) && !WHEN_SELECT_WORDS.has(up)) return `WHEN uses ${up}`;
      if (up && /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)$/.test(up)) return `WHEN uses ${up}`;
      if (up === "FROM" || up === "JOIN") { if (!isName(st[k + 1]) || !namePattern.test(st[k + 1].value)) return `WHEN reads ${st[k + 1]?.value}`; }
      if (t.kind === "word" && /^(OLD|NEW)$/i.test(t.value) && !(st[k + 1]?.value === "." && isName(st[k + 2]))) return "WHEN";
      if (t.kind === "punct" && t.value === "." && !/^(OLD|NEW)$/i.test(st[k - 1]?.value || "")) return "qualified name in WHEN";
      if (t.kind === "punct" && t.value === "(" && isName(st[k - 1]) && !WHEN_FUNCTIONS.test(st[k - 1].value)) return `function call ${st[k - 1].value} in WHEN`;
    }
  }
  return null;
}

// The statement forms a migration may use, each naming its target object.
// Returns [targetTokenIndexes] or null when the statement is not one of them.
function statementTargets(t) {
  let j = 0;
  const ifNotExists = () => { if (isWord(t[j], "IF") && isWord(t[j + 1], "NOT") && isWord(t[j + 2], "EXISTS")) j += 3; };
  const ifExists = () => { if (isWord(t[j], "IF") && isWord(t[j + 1], "EXISTS")) j += 2; };
  if (isWord(t[0], "CREATE")) {
    j = 1;
    if (isWord(t[j], "TABLE")) { j++; ifNotExists(); return isName(t[j]) && t[j + 1]?.value === "(" ? [j] : null; }
    if (isWord(t[j], "UNIQUE")) j++;
    if (isWord(t[j], "INDEX")) { j++; ifNotExists(); const n = j; return isName(t[n]) && isWord(t[n + 1], "ON") && isName(t[n + 2]) && t[n + 3]?.value === "(" ? [n, n + 2] : null; }
    return null;
  }
  if (isWord(t[0], "ALTER") && isWord(t[1], "TABLE")) return isName(t[2]) && isWord(t[3], "ADD", "DROP") ? [2] : null;
  if (isWord(t[0], "DROP") && isWord(t[1], "TABLE", "INDEX")) { j = 2; ifExists(); return isName(t[j]) && t.length === j + 1 ? [j] : null; }
  if (isWord(t[0], "INSERT", "REPLACE")) {
    j = 1;
    if (isWord(t[0], "INSERT") && isWord(t[1], "OR")) j = 3;
    return isWord(t[j], "INTO") && isName(t[j + 1]) ? [j + 1] : null;
  }
  if (isWord(t[0], "UPDATE")) { j = isWord(t[1], "OR") ? 3 : 1; return isName(t[j]) && isWord(t[j + 1], "SET") ? [j] : null; }
  if (isWord(t[0], "DELETE") && isWord(t[1], "FROM")) return isName(t[2]) ? [2] : null;
  return null;
}

/**
 * Validate the intel migrations: contiguous NNNN_name.sql from 0001; every
 * statement one of CREATE TABLE, CREATE [UNIQUE] INDEX, ALTER TABLE ADD/DROP,
 * DROP TABLE/INDEX, INSERT/REPLACE INTO, UPDATE, DELETE FROM; no attach,
 * pragma, trigger, view, rename, select, temporary or virtual object, schema
 * qualifier or transaction; every object created, changed, indexed, written or
 * referenced is a plain intel_ name; and none shares a name with a production
 * object. The production schema already has intel_events and
 * intel_daily_aggregates (the customer-facing market-intelligence feature);
 * reusing those names would make the two systems easy to confuse in a query, a
 * backup or a review.
 *
 * @param files [{ name, sql }]
 * Abort-only guard triggers are allowed (guardTriggerProblem). Index and
 * trigger names carry idx_ / trg_ before the table prefix.
 *
 * @param opts { productionObjects: Set<string>, tablePrefix: string } names
 *   from migrations/, and the schema's table prefix (d1-schema.v1.json,
 *   INT-019), default "intel_"
 */
export function checkMigrations(files, opts = {}) {
  const prodObjects = opts.productionObjects || new Set();
  const prefix = opts.tablePrefix || DEFAULT_TABLE_PREFIX;
  if (!/^[a-z][a-z0-9]*_$/.test(prefix)) throw new Error(`table prefix ${prefix} must be lower-case letters/digits ending in _`);
  const INTEL_NAME = new RegExp(`^(?:idx_|trg_)?${prefix}[a-z0-9_]+$`);
  const TABLE_NAME = new RegExp(`^${prefix}[a-z0-9_]+$`);
  const errors = [];
  const err = (rule, detail) => errors.push({ rule, detail });
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  if (!sorted.length) err("no-migrations", "");
  sorted.forEach((f, i) => {
    const m = MIGRATION_NAME.exec(f.name);
    if (!m) return err("migration-name", f.name);
    if (Number(m[1]) !== i + 1) err("migration-not-contiguous", f.name);
    let tokens;
    try { tokens = tokenizeSql(f.sql); } catch (e) { return err("sql-unreadable", `${f.name}: ${e.message}`); }
    const statements = [[]];
    for (const t of tokens) if (t.kind === "punct" && t.value === ";") statements.push([]); else statements.at(-1).push(t);
    // A trigger body ends "...; END": rejoin it to its CREATE TRIGGER.
    const raw = statements.filter((s) => s.length);
    const stmts = [];
    for (const s of raw) {
      const prev = stmts.at(-1);
      if (prev && isWord(prev[0], "CREATE") && isWord(prev[1], "TRIGGER") && s.length === 1 && isWord(s[0], "END")) prev.push(s[0]);
      else stmts.push([...s]);
    }
    if (!stmts.length) return err("migration-empty", f.name);
    for (const st of stmts) {
      const head = st.slice(0, 3).map((x) => x.value).join(" ");
      if (isWord(st[0], "CREATE") && isWord(st[1], "TRIGGER")) {
        const why = guardTriggerProblem(st, TABLE_NAME);
        if (why) err("trigger-not-guard", `${f.name}: ${why}`);
        else if (prodObjects.has(st[isWord(st[2], "IF") ? 5 : 2].value.toLowerCase())) err("production-object-name", `${f.name}: ${head}`);
        continue;
      }
      const bad = st.find((x) => x.kind === "word" && FORBIDDEN_WORDS.has(x.value.toUpperCase()));
      if (bad) { err("forbidden-statement", `${f.name}: ${bad.value.toUpperCase()}`); continue; }
      if (st.some((x) => x.kind === "punct" && x.value === ".")) { err("qualified-name", `${f.name}: ${head}`); continue; }
      const idx = statementTargets(st);
      if (!idx) { err("statement-not-allowed", `${f.name}: ${head}`); continue; }
      const targets = idx.map((k) => st[k].value);
      st.forEach((x, k) => { if (isWord(x, "REFERENCES") && isName(st[k + 1])) targets.push(st[k + 1].value); });
      for (const tname of targets) if (!INTEL_NAME.test(tname)) err("object-not-intel", `${f.name}: ${tname}`);
      for (const tname of new Set(targets)) if (prodObjects.has(tname.toLowerCase())) err("production-object-name", `${f.name}: ${tname}`);
    }
  });
  return { ok: errors.length === 0, errors, count: sorted.length };
}

// ---------------------------------------------------------------- deploy gate
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

/** Until a separate intel account is approved and recorded, a deploy aimed at
 * the production site's account, or at an account that cannot be recognised,
 * is refused. Ported from #1212. Never return or log either identifier. */
export function separateAccountVerified(target, productionAccount) {
  const valid = (s) => typeof s === "string" && ACCOUNT_ID.test(s);
  return valid(target) && valid(productionAccount) && target.toLowerCase() !== productionAccount.toLowerCase();
}

/** The account a deploy would reach: the deploy environment's account, and the
 * config's own account_id when it is set to a real id. Both must be separate
 * from production, and must agree, or the deploy is refused. A placeholder
 * account_id in the config (UNPROVISIONED-…) defers to the environment. */
export function deployAccountVerified({ envAccount, configAccount, productionAccount }) {
  if (!separateAccountVerified(envAccount, productionAccount)) return false;
  if (configAccount === undefined || configAccount === null) return true;
  if (typeof configAccount === "string" && configAccount.startsWith(PLACEHOLDER_PREFIX)) return true;
  return separateAccountVerified(configAccount, productionAccount) && configAccount.toLowerCase() === envAccount.toLowerCase();
}

/**
 * Decide whether a deploy may proceed. Refuses unless every condition holds;
 * returns every reason that applies, never a credential value.
 *
 * @param input {
 *   contract,                        deploy.v1.json
 *   event, ref,                      GITHUB_EVENT_NAME, GITHUB_REF
 *   confirm,                         the operator's typed confirmation
 *   commit,                          GITHUB_SHA, the commit being deployed
 *   configPath,                      INTEL_DEPLOY_CONFIG, the path wrangler is given
 *   configText,                      the exact bytes at that path
 *   configCheck, migrationsCheck,    results of checkConfig / checkMigrations
 *   credentialPresent, accountPresent, accountIsolationVerified  booleans only
 * }
 */
export function deployDecision(input) {
  const reasons = [];
  const c = input?.contract || {};
  if (!input || typeof input !== "object") return { allowed: false, reasons: ["config-invalid"] };
  if (input.event !== c.allowed_event) reasons.push("wrong-event");
  if (input.ref !== c.allowed_ref) reasons.push("wrong-ref");
  if (input.configPath !== c.config || input.configPath !== INTEL_DEPLOY_PATHS.config) reasons.push("config-path-mismatch");
  const commit = typeof input.commit === "string" && COMMIT.test(input.commit) ? input.commit : null;
  if (!commit) reasons.push("commit-unknown");
  const expected = typeof input.configText === "string" && c.worker && commit ? confirmPhrase(c.worker, input.configText, commit) : null;
  const confirm = typeof input.confirm === "string" ? input.confirm.trim() : "";
  if (!confirm) reasons.push("confirm-missing");
  else if (!expected || confirm !== expected) reasons.push("confirm-mismatch");
  if (!input.configCheck?.ok) reasons.push("config-invalid");
  if (!input.migrationsCheck?.ok) reasons.push("migrations-invalid");
  if (!input.configCheck || (input.configCheck.placeholders || []).length > 0) reasons.push("placeholders-present");
  if (input.credentialPresent !== true) reasons.push("credential-missing");
  if (input.accountPresent !== true) reasons.push("account-missing");
  // No implicit authorization after provisioning (#1212): a missing or
  // malformed hold is fail-closed, and only a reviewed change sets it false.
  if (c.deployment_hold !== false) reasons.push("deployment-held");
  if (input.accountIsolationVerified !== true) reasons.push("account-isolation-unverified");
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
  if (typeof d?.deployment_hold !== "boolean") err("deployment-hold", "explicit boolean required");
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
  for (const [k, v] of Object.entries(INTEL_DEPLOY_PATHS)) if (d?.[k] !== v) err(`${k.replace(/_/g, "-")}-not-pinned`, `${d?.[k]} != ${v}`);
  return { ok: errors.length === 0, errors };
}
