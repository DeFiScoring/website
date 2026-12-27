// Infrastructure checks and the deploy gate for the internal intelligence
// system (INT-005, #1073).
//
// Pure functions: no file, network or process access. scripts/intel-infra-check.mjs
// and scripts/intel-deploy-gate.mjs read the files and the environment and
// call these. Every decision defaults to refusal.
//
// The config itself (bindings, names, ids, routes, production deny-list) is
// validated by INT-003 (tools/intel/isolation.mjs) against the INT-002
// inventory; this module adds what a deploy of the provisioned resources
// needs on top: the exact provisioned-resource allowlist, the stopped
// ingestion switches, the migration rules and the deploy decision.
//
// Imports nothing from worker/ (the production site Worker).
import { createHash } from "node:crypto";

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
  "resources-not-provisioned",
  "ingestion-not-stopped",
  "deploy-args-invalid",
  "account-mode-mismatch",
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
  config: "tools/intel/infra/wrangler.jsonc",
  migrations_dir: "tools/intel/infra/migrations",
  inventory: "tools/intel/contracts/bindings.v1.json",
  workflow: ".github/workflows/intel-infrastructure.yml",
  deploy_job: "deploy",
});
const COMMIT = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------- provisioned resources
/**
 * The resources the owner provisioned on 2026-12-20 (#1073), and nothing
 * else. Pinned here as well as in deploy.v1.json so that widening the
 * allowlist needs a reviewed code change, not a data edit. The D1 id is not a
 * credential.
 */
export const INTEL_PROVISIONED = Object.freeze({
  worker: "intel-engine",
  d1: Object.freeze([Object.freeze({ name: "intel-metadata-db", id: "5f8fa64e-5d86-4162-8680-f03bcae79160" })]),
  r2: Object.freeze(["intel-quarantine", "intel-artifact-store"]),
  queues: Object.freeze(["intel-work-queue"]),
  dead_letter_queues: Object.freeze(["intel-work-queue-dlq"]),
});

/** The ingestion switches a deployed config must carry: both off. */
export const INTEL_INGEST_STOPPED = Object.freeze({ INTEL_INGEST_ENABLED: "0", INTEL_INGEST_STATE: "stopped" });

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether a contract's provisioned_resources equals INTEL_PROVISIONED exactly. */
export function provisionedMatches(p) {
  return !!p && typeof p === "object"
    && Array.isArray(p.d1) && p.d1.length === INTEL_PROVISIONED.d1.length
    && p.d1.every((d, i) => d && d.name === INTEL_PROVISIONED.d1[i].name && d.id === INTEL_PROVISIONED.d1[i].id && Object.keys(d).length === 2)
    && sameList(p.r2, INTEL_PROVISIONED.r2) && sameList(p.queues, INTEL_PROVISIONED.queues)
    && sameList(p.dead_letter_queues, INTEL_PROVISIONED.dead_letter_queues)
    && Object.keys(p).filter((k) => k !== "_comment").sort().join() === "d1,dead_letter_queues,queues,r2";
}

/**
 * Check what a deploy of the config's top level (intel-production; the gate
 * never passes --env) would bind against the provisioned allowlist. Every
 * resource must be one of the five, every one of the five must be bound, the
 * D1 id must be the provisioned one, there is no route, cron or public URL,
 * and both ingestion switches are off.
 *
 * @returns { ok, problems: [{rule, detail}], unprovisioned: [name], ingestionStopped }
 */
export function checkProvisioned(cfg) {
  const problems = [];
  const add = (rule, detail) => problems.push({ rule, detail });
  const unprovisioned = [];
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, problems: [{ rule: "not-an-object", detail: typeof cfg }], unprovisioned, ingestionStopped: false };
  if (cfg.name !== INTEL_PROVISIONED.worker) add("worker-not-allowlisted", String(cfg.name));
  const seen = { d1: new Set(), r2: new Set(), queues: new Set(), dead_letter_queues: new Set() };
  const allowed = { d1: new Set(INTEL_PROVISIONED.d1.map((d) => d.name)), r2: new Set(INTEL_PROVISIONED.r2), queues: new Set(INTEL_PROVISIONED.queues), dead_letter_queues: new Set(INTEL_PROVISIONED.dead_letter_queues) };
  const use = (kind, name) => {
    if (typeof name !== "string" || !allowed[kind].has(name)) { add("resource-not-provisioned", `${kind} ${name}`); unprovisioned.push(String(name)); return; }
    seen[kind].add(name);
  };
  for (const d of Array.isArray(cfg.d1_databases) ? cfg.d1_databases : []) {
    use("d1", d?.database_name);
    const want = INTEL_PROVISIONED.d1.find((x) => x.name === d?.database_name);
    if (want && d.database_id !== want.id) add("d1-id-not-provisioned", d.database_name);
    if (d?.preview_database_id !== undefined) add("preview-database-not-allowed", String(d?.database_name));
  }
  for (const b of Array.isArray(cfg.r2_buckets) ? cfg.r2_buckets : []) {
    use("r2", b?.bucket_name);
    if (b?.preview_bucket_name !== undefined) add("preview-bucket-not-allowed", String(b?.bucket_name));
  }
  const q = cfg.queues && typeof cfg.queues === "object" ? cfg.queues : {};
  for (const p of Array.isArray(q.producers) ? q.producers : []) use("queues", p?.queue);
  for (const c of Array.isArray(q.consumers) ? q.consumers : []) {
    use("queues", c?.queue);
    if (c?.dead_letter_queue === undefined) add("consumer-without-dlq", String(c?.queue));
    else use("dead_letter_queues", c.dead_letter_queue);
  }
  for (const kind of Object.keys(allowed)) for (const name of allowed[kind]) if (!seen[kind].has(name)) add("provisioned-resource-unbound", `${kind} ${name}`);
  for (const k of ["kv_namespaces", "durable_objects", "services", "analytics_engine_datasets", "vectorize", "hyperdrive", "ai", "browser", "workflows", "send_email", "dispatch_namespaces", "mtls_certificates", "pipelines", "tail_consumers", "assets", "site", "unsafe", "containers"]) if (cfg[k] !== undefined) add("binding-type-not-allowed", k);
  if (cfg.workers_dev !== false || cfg.preview_urls !== false) add("public-url", "workers_dev and preview_urls must be false");
  if (cfg.routes !== undefined && !(Array.isArray(cfg.routes) && cfg.routes.length === 0)) add("public-url", "routes must be empty");
  if (cfg.route !== undefined) add("public-url", "route");
  const crons = cfg.triggers?.crons;
  if (cfg.triggers !== undefined && !(Array.isArray(crons) && crons.length === 0 && Object.keys(cfg.triggers).length === 1)) add("trigger-not-allowed", "triggers");
  const vars = cfg.vars && typeof cfg.vars === "object" ? cfg.vars : {};
  const ingestionStopped = Object.entries(INTEL_INGEST_STOPPED).every(([k, v]) => vars[k] === v);
  if (!ingestionStopped) add("ingestion-not-stopped", Object.keys(INTEL_INGEST_STOPPED).map((k) => `${k}=${vars[k]}`).join(" "));
  return { ok: problems.length === 0, problems, unprovisioned: [...new Set(unprovisioned)], ingestionStopped };
}

/** The exact deploy command line the workflow runs (wrangler argv after `npx --no-install`). */
export const INTEL_DEPLOY_ARGV = Object.freeze(["wrangler", "deploy", "--config", "tools/intel/infra/wrangler.jsonc"]);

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

// Words refused anywhere outside a string in an ordinary statement: they
// attach or alter other databases, read other tables (SELECT, views), move a
// name (RENAME) or open transactions D1 manages itself. TRIGGER, SELECT,
// BEGIN and END are allowed only inside the one trigger form below.
const FORBIDDEN_WORDS = new Set(["ATTACH", "DETACH", "PRAGMA", "VACUUM", "TRIGGER", "VIEW", "RENAME", "SELECT", "WITH", "TEMP", "TEMPORARY", "VIRTUAL", "BEGIN", "COMMIT", "END", "SAVEPOINT", "RELEASE", "REINDEX", "ANALYZE", "LOAD_EXTENSION"]);
// Words refused in a trigger's WHEN condition: it may read the intel tables
// to decide whether to abort, and nothing else.
const WHEN_FORBIDDEN = new Set([...FORBIDDEN_WORDS, "INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER", "INTO", "SET"].filter((w) => w !== "SELECT" && w !== "END"));

/** The table prefix of the canonical intel schema (tools/intel/contracts/d1-schema.v1.json). */
export const INTEL_TABLE_PREFIX = "ei_";
const namePatterns = (prefix) => ({
  table: new RegExp(`^${prefix}[a-z0-9_]+$`),
  index: new RegExp(`^(?:idx_)?${prefix}[a-z0-9_]+$`),
  trigger: new RegExp(`^trg_${prefix}[a-z0-9_]+$`),
});

// The statement forms a migration may use, each naming its target objects as
// [tokenIndex, kind]. Returns null when the statement is not one of them.
function statementTargets(t) {
  let j = 0;
  const ifNotExists = () => { if (isWord(t[j], "IF") && isWord(t[j + 1], "NOT") && isWord(t[j + 2], "EXISTS")) j += 3; };
  const ifExists = () => { if (isWord(t[j], "IF") && isWord(t[j + 1], "EXISTS")) j += 2; };
  if (isWord(t[0], "CREATE")) {
    j = 1;
    if (isWord(t[j], "TABLE")) { j++; ifNotExists(); return isName(t[j]) && t[j + 1]?.value === "(" ? [[j, "table"]] : null; }
    if (isWord(t[j], "UNIQUE")) j++;
    if (isWord(t[j], "INDEX")) { j++; ifNotExists(); const n = j; return isName(t[n]) && isWord(t[n + 1], "ON") && isName(t[n + 2]) && t[n + 3]?.value === "(" ? [[n, "index"], [n + 2, "table"]] : null; }
    return null;
  }
  if (isWord(t[0], "ALTER") && isWord(t[1], "TABLE")) return isName(t[2]) && isWord(t[3], "ADD", "DROP") ? [[2, "table"]] : null;
  if (isWord(t[0], "DROP") && isWord(t[1], "TABLE", "INDEX")) { const kind = t[1].value.toLowerCase(); j = 2; ifExists(); return isName(t[j]) && t.length === j + 1 ? [[j, kind]] : null; }
  if (isWord(t[0], "INSERT", "REPLACE")) {
    j = 1;
    if (isWord(t[0], "INSERT") && isWord(t[1], "OR")) j = 3;
    return isWord(t[j], "INTO") && isName(t[j + 1]) ? [[j + 1, "table"]] : null;
  }
  if (isWord(t[0], "UPDATE")) { j = isWord(t[1], "OR") ? 3 : 1; return isName(t[j]) && isWord(t[j + 1], "SET") ? [[j, "table"]] : null; }
  if (isWord(t[0], "DELETE") && isWord(t[1], "FROM")) return isName(t[2]) ? [[2, "table"]] : null;
  return null;
}

// The one trigger form allowed: an integrity guard that can only abort.
//   CREATE TRIGGER [IF NOT EXISTS] trg_<prefix>… BEFORE INSERT|UPDATE|DELETE
//     ON <prefix>table [FOR EACH ROW] [WHEN <condition>]
//   BEGIN SELECT RAISE(ABORT|FAIL|ROLLBACK, '<message>'); END
// The condition may read only intel tables (FROM/JOIN) and OLD./NEW. columns;
// it can never write. Returns { targets: [[name, kind]], problem }.
// Words that end a FROM table list (so are never a table alias).
const FROM_LIST_END = new Set(["WHERE", "ON", "USING", "JOIN", "LEFT", "RIGHT", "INNER", "CROSS", "NATURAL", "FULL", "OUTER", "GROUP", "ORDER", "LIMIT", "HAVING", "WINDOW", "UNION", "EXCEPT", "INTERSECT", "AND", "OR", "NOT", "INDEXED"]);

function checkTrigger(t, names) {
  let j = 2;
  if (isWord(t[j], "IF") && isWord(t[j + 1], "NOT") && isWord(t[j + 2], "EXISTS")) j += 3;
  const name = t[j];
  if (!isName(name)) return { problem: "trigger name" };
  j++;
  if (!isWord(t[j], "BEFORE")) return { problem: "only BEFORE triggers are allowed" };
  j++;
  if (!isWord(t[j], "INSERT", "UPDATE", "DELETE")) return { problem: "only INSERT, UPDATE or DELETE events" };
  j++;
  if (!isWord(t[j], "ON") || !isName(t[j + 1])) return { problem: "ON <table> expected" };
  const table = t[j + 1];
  j += 2;
  if (isWord(t[j], "FOR") && isWord(t[j + 1], "EACH") && isWord(t[j + 2], "ROW")) j += 3;
  const reads = [];
  if (isWord(t[j], "WHEN")) {
    const start = ++j;
    while (j < t.length && !isWord(t[j], "BEGIN")) j++;
    const cond = t.slice(start, j);
    if (!cond.length) return { problem: "empty WHEN" };
    for (let k = 0; k < cond.length; k++) {
      const x = cond[k];
      if (x.kind === "word" && WHEN_FORBIDDEN.has(x.value.toUpperCase())) return { problem: `${x.value.toUpperCase()} in WHEN` };
      if (x.kind === "punct" && x.value === ";") return { problem: "; in WHEN" };
      // Only OLD.col, NEW.col and <intel table>.col: never schema.table.
      if (x.kind === "punct" && x.value === ".") {
        const q = cond[k - 1];
        const okQualifier = isWord(q, "OLD", "NEW") || (isName(q) && names.table.test(q.value));
        if (!okQualifier || !isName(cond[k + 1]) || cond[k + 2]?.value === ".") return { problem: "qualified name in WHEN" };
      }
      if (isWord(x, "FROM", "JOIN")) {
        // A table list: name [[AS] alias] {, name [[AS] alias]}. A subquery
        // in parentheses is read by this same loop.
        let m = k + 1;
        if (cond[m]?.value === "(") continue;
        for (;;) {
          if (!isName(cond[m])) return { problem: "FROM without a table" };
          if (cond[m + 1]?.value === "(") return { problem: "table-valued function in WHEN" };
          reads.push(cond[m]);
          m++;
          if (isWord(cond[m], "AS")) m++;
          if (isName(cond[m]) && !(cond[m].kind === "word" && FROM_LIST_END.has(cond[m].value.toUpperCase())) && cond[m]?.value !== ",") m++;
          if (cond[m]?.value !== ",") break;
          m++;
        }
      }
    }
  }
  if (!isWord(t[j], "BEGIN")) return { problem: "BEGIN expected" };
  const body = t.slice(j + 1);
  const shape = ["SELECT", "RAISE", "(", null, ",", "string", ")", ";", "END"];
  const ok = body.length === shape.length && body.every((x, k) => {
    const want = shape[k];
    if (want === null) return isWord(x, "ABORT", "FAIL", "ROLLBACK");
    if (want === "string") return x.kind === "string";
    if (/^[A-Z]+$/.test(want)) return isWord(x, want);
    return x.kind === "punct" && x.value === want;
  });
  if (!ok) return { problem: "the body must be exactly SELECT RAISE(ABORT|FAIL|ROLLBACK, '<message>'); END" };
  return { targets: [[name.value, "trigger"], [table.value, "table"], ...reads.map((r) => [r.value, "table"])] };
}

// Split tokens into statements on ';', keeping a trigger's BEGIN … END; whole.
export function splitStatements(tokens) {
  const out = [[]];
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    const cur = out.at(-1);
    const isTrigger = isWord(cur[0], "CREATE") && isWord(cur[1], "TRIGGER");
    if (x.kind === "punct" && x.value === ";") {
      const inBody = isTrigger && cur.some((y) => isWord(y, "BEGIN")) && !isWord(cur.at(-1), "END");
      if (inBody) { cur.push(x); continue; }
      out.push([]);
      continue;
    }
    cur.push(x);
  }
  return out.filter((s) => s.length);
}

/**
 * Validate the intel migrations: contiguous NNNN_name.sql from 0001; every
 * statement one of CREATE TABLE, CREATE [UNIQUE] INDEX, ALTER TABLE ADD/DROP,
 * DROP TABLE/INDEX, INSERT/REPLACE INTO, UPDATE, DELETE FROM, or an abort-only
 * integrity trigger (checkTrigger); no attach, pragma, view, rename, select
 * outside a trigger condition, temporary or virtual object, schema qualifier
 * or transaction; every object created, changed, indexed, written, read or
 * referenced carries the canonical prefix (ei_ tables, idx_ei_ indexes,
 * trg_ei_ triggers); and none shares a name with a production object.
 *
 * @param files [{ name, sql }]
 * @param opts { productionObjects: Set<string>, prefix: string }
 */
export function checkMigrations(files, opts = {}) {
  const prodObjects = opts.productionObjects || new Set();
  const names = namePatterns(opts.prefix || INTEL_TABLE_PREFIX);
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
    const stmts = splitStatements(tokens);
    if (!stmts.length) return err("migration-empty", f.name);
    for (const st of stmts) {
      const head = st.slice(0, 3).map((x) => x.value).join(" ");
      let targets;
      if (isWord(st[0], "CREATE") && isWord(st[1], "TRIGGER")) {
        const r = checkTrigger(st, names);
        if (r.problem) { err("forbidden-statement", `${f.name}: TRIGGER (${r.problem})`); continue; }
        targets = r.targets;
      } else {
        const bad = st.find((x) => x.kind === "word" && FORBIDDEN_WORDS.has(x.value.toUpperCase()));
        if (bad) { err("forbidden-statement", `${f.name}: ${bad.value.toUpperCase()}`); continue; }
        if (st.some((x) => x.kind === "punct" && x.value === ".")) { err("qualified-name", `${f.name}: ${head}`); continue; }
        const idx = statementTargets(st);
        if (!idx) { err("statement-not-allowed", `${f.name}: ${head}`); continue; }
        targets = idx.map(([k, kind]) => [st[k].value, kind]);
        st.forEach((x, k) => { if (isWord(x, "REFERENCES") && isName(st[k + 1])) targets.push([st[k + 1].value, "table"]); });
      }
      for (const [tname, kind] of targets) if (!names[kind].test(tname)) err("object-not-intel", `${f.name}: ${tname}`);
      for (const tname of new Set(targets.map(([n]) => n))) if (prodObjects.has(tname.toLowerCase())) err("production-object-name", `${f.name}: ${tname}`);
    }
  });
  return { ok: errors.length === 0, errors, count: sorted.length };
}

// ---------------------------------------------------------------- deploy gate
/** Account mode "separate": a deploy targeting the site account (or an
 * unrecognizable account) is refused. Never return or log either identifier. */
export function separateAccountVerified(target, productionAccount) {
  const valid = (s) => typeof s === "string" && /^[0-9a-f]{32}$/i.test(s);
  return valid(target) && valid(productionAccount) && target.toLowerCase() !== productionAccount.toLowerCase();
}

export const ACCOUNT_MODES = Object.freeze(["separate", "shared"]);

/** The account a deploy would reach, by the recorded account mode.
 *
 * separate: the deploy environment's account must be well formed and not the
 * production site's (separateAccountVerified).
 *
 * shared (owner decision 2026-12-22, #1073): the environment's account must be
 * well formed and equal, in any letter case, to the production site's account,
 * so a typo or any other account is refused; and the config must name no
 * account_id, so Wrangler deploys to exactly the account checked here.
 * Isolation inside the account is the INT-003 exact binding allowlist, the
 * production deny-list and the provisioned-resource allowlist.
 *
 * Any other mode is refused. Never return or log an identifier. */
export function deployAccountVerified({ mode, envAccount, configAccount, productionAccount }) {
  const valid = (x) => typeof x === "string" && /^[0-9a-f]{32}$/i.test(x);
  if (mode === "shared") return valid(envAccount) && valid(productionAccount) && envAccount.toLowerCase() === productionAccount.toLowerCase() && configAccount === undefined;
  if (mode === "separate") return separateAccountVerified(envAccount, productionAccount);
  return false;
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
 *   configCheck,                     { ok, placeholders }: INT-003 validate (preflight) and the contract
 *   migrationsCheck,                 { ok }: checkMigrations
 *   provisionedCheck,                checkProvisioned(top-level config)
 *   deployArgsOk,                    INT-003 deployArgsProblems on the workflow's deploy argv is empty
 *   credentialPresent, accountPresent, accountIsolationVerified  booleans only
 *   inventoryAccountMode,            bindings.v1.json account.mode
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
  const pc = input.provisionedCheck;
  if (!pc || pc.ok !== true) reasons.push("resources-not-provisioned");
  if (!pc || pc.ingestionStopped !== true) reasons.push("ingestion-not-stopped");
  if (input.deployArgsOk !== true) reasons.push("deploy-args-invalid");
  // No implicit authorization after provisioning. A missing or malformed hold
  // is fail-closed; only a reviewed pull request sets it false.
  if (c.deployment_hold !== false) reasons.push("deployment-held");
  if (input.accountIsolationVerified !== true) reasons.push("account-isolation-unverified");
  // The deploy contract and the INT-003 inventory must record the same
  // account mode, so changing it takes a reviewed edit to both.
  if (!ACCOUNT_MODES.includes(c.account_mode) || input.inventoryAccountMode !== c.account_mode) reasons.push("account-mode-mismatch");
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
  if (!ACCOUNT_MODES.includes(d?.account_mode)) err("account-mode", `${d?.account_mode}`);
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
  if (d?.worker !== INTEL_PROVISIONED.worker) err("worker-not-pinned", `${d?.worker} != ${INTEL_PROVISIONED.worker}`);
  if (!provisionedMatches(d?.provisioned_resources)) err("provisioned-resources-not-pinned", "must equal INTEL_PROVISIONED exactly");
  const listed = new Set([...INTEL_PROVISIONED.d1.map((x) => x.name), ...INTEL_PROVISIONED.r2, ...INTEL_PROVISIONED.queues, ...INTEL_PROVISIONED.dead_letter_queues]);
  for (const n of d?.not_provisioned?.resources || []) if (listed.has(n)) err("not-provisioned-overlaps", n);
  return { ok: errors.length === 0, errors };
}
