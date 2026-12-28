// Environment isolation and binding allowlist for the internal intelligence
// Worker (INT-003, #1071). Pure: every input is passed in, nothing is read
// from disk or the network, so fixtures can drive it and INT-005's deploy
// gate can call it as a preflight.
//
// Deny by default:
//   - only the top-level keys in ALLOWED_KEYS may appear;
//   - the bindings must be exactly the inventory's (bindings.v1.json);
//   - account mode "separate": the config's account must be the inventory's,
//     and the deploy account never the production one; mode "shared" (a dated
//     owner decision): the config names no account, and the deploy account
//     must be exactly the production site's;
//   - no string anywhere in the config may equal a production identifier
//     (compared case-insensitively and with dashes removed, to catch
//     look-alikes), read from the production wrangler.jsonc at check time;
//   - no route, custom domain, workers.dev or preview URL, cron or secret;
//   - compatibility_flags and observability have their one pinned value;
//   - the top level is the inventory's first environment (intel-production)
//     and is deployed without --env; env blocks only for the other allowlisted
//     environments, each checked as a full config against that environment's
//     own resource names (inventoryFor);
//   - in preflight mode, also no UNPROVISIONED- placeholder.
//
// Problems are {code, path, detail}. An empty list means the config passed.
export const ISOLATION_VERSION = 1;

export const ALLOWED_KEYS = new Set([
  "$schema", "name", "main", "compatibility_date", "compatibility_flags", "account_id",
  "workers_dev", "preview_urls", "routes", "triggers", "vars", "d1_databases",
  "r2_buckets", "queues", "observability", "env",
]);
// Keys an env block may set: bindings and vars are not inherited by
// Wrangler environments, so a block that sets them is checked in full.
const ENV_KEYS = new Set([...ALLOWED_KEYS].filter((k) => !["$schema", "env", "account_id", "main", "compatibility_date", "name"].includes(k)));
// Settings that change what the Worker sees or where its logs go, held to one
// value: bindings are not copied into process.env, and nothing is exported.
export const PINNED = Object.freeze({
  compatibility_flags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
  observability: { enabled: false },
});
const SECRETISH = /(SECRET|TOKEN|PASSWORD|PRIVATE|_KEY$|^KEY_|PEPPER|CREDENTIAL)/i;

// A shared-account inventory must carry the owner's dated decision naming it.
export const SHARED_DECISION = /^decided \d{4}-\d{2}-\d{2}\b.*\bshared\b/i;
const norm = (s) => String(s).toLowerCase().replace(/-/g, "");
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

// Every identifier in the production config that the intelligence config must
// never contain, with where it came from.
export function productionDenyList(prod) {
  const out = [];
  const add = (value, from) => { if (typeof value === "string" && value.length >= 3) out.push({ value, from }); };
  add(prod.account_id, "account_id");
  add(prod.name, "name");
  for (const k of prod.kv_namespaces || []) { add(k.id, `kv ${k.binding} id`); add(k.preview_id, `kv ${k.binding} preview_id`); }
  for (const d of prod.d1_databases || []) { add(d.database_id, `d1 ${d.binding} id`); add(d.database_name, `d1 ${d.binding} name`); add(d.preview_database_id, `d1 ${d.binding} preview id`); }
  for (const b of prod.r2_buckets || []) { add(b.bucket_name, `r2 ${b.binding}`); add(b.preview_bucket_name, `r2 ${b.binding} preview`); }
  for (const q of prod.queues?.producers || []) add(q.queue, `queue ${q.binding}`);
  for (const q of prod.queues?.consumers || []) { add(q.queue, "queue consumer"); add(q.dead_letter_queue, "dlq"); }
  for (const s of prod.services || []) add(s.service, `service ${s.binding}`);
  for (const r of [...(prod.routes || []), ...(prod.route ? [prod.route] : [])]) {
    const pattern = typeof r === "string" ? r : r.pattern;
    add(pattern, "route");
    if (pattern) add(pattern.split("/")[0].replace(/^\*\.?/, ""), "route host");
    if (r.zone_name) add(r.zone_name, "zone");
  }
  for (const [envName, e] of Object.entries(prod.env || {})) {
    for (const x of productionDenyList({ ...e, env: undefined })) out.push({ value: x.value, from: `env.${envName} ${x.from}` });
  }
  return out;
}

// Normalised bindings of a config (same shape as tools/intel/lib/config.mjs).
export function bindingsOf(cfg) {
  const out = [];
  const keyTypes = {
    kv_namespaces: "kv", services: "services", analytics_engine_datasets: "analytics_engine", hyperdrive: "hyperdrive",
    vectorize: "vectorize", dispatch_namespaces: "dispatch_namespaces", mtls_certificates: "mtls_certificates", send_email: "send_email",
  };
  for (const d of cfg.d1_databases || []) out.push({ binding: d.binding, type: "d1", resource: d.database_name, id: d.database_id, migrations_dir: d.migrations_dir });
  for (const b of cfg.r2_buckets || []) out.push({ binding: b.binding, type: "r2", resource: b.bucket_name });
  for (const p of cfg.queues?.producers || []) out.push({ binding: p.binding, type: "queue-producer", resource: p.queue });
  for (const c of cfg.queues?.consumers || []) out.push({ binding: null, type: "queue-consumer", resource: c.queue, dead_letter_queue: c.dead_letter_queue, max_retries: c.max_retries, max_batch_size: c.max_batch_size });
  for (const [k, t] of Object.entries(keyTypes)) for (const x of cfg[k] || []) out.push({ binding: x.binding ?? x.name ?? null, type: t, resource: x.id ?? x.service ?? x.index_name ?? x.namespace ?? x.dataset ?? null });
  if (cfg.ai) out.push({ binding: cfg.ai.binding ?? null, type: "ai", resource: null });
  if (cfg.browser) out.push({ binding: cfg.browser.binding ?? null, type: "browser", resource: null });
  if (cfg.assets) out.push({ binding: cfg.assets.binding ?? null, type: "assets", resource: null });
  for (const d of cfg.durable_objects?.bindings || []) out.push({ binding: d.name, type: "durable_objects", resource: d.class_name });
  return out;
}

const bkey = (b) => `${b.type}:${b.binding ?? "-"}`;

function* strings(v, at = "") {
  if (typeof v === "string") yield [at, v];
  else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* strings(v[i], `${at}[${i}]`);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { yield [`${at}.${k}`.replace(/^\./, "") + "#key", k]; yield* strings(x, at ? `${at}.${k}` : k); }
}

// Is `p` (a path relative to the config file's directory, POSIX style)
// inside the intelligence tree? configDir is the config's directory relative
// to the repository root, e.g. "tools/intel/infra".
export function insideIntel(configDir, p) {
  if (typeof p !== "string" || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  const parts = configDir.split("/").filter(Boolean);
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return false; parts.pop(); } else parts.push(seg);
  }
  return parts[0] === "tools" && parts[1] === "intel";
}

// The inventory as it applies to one environment. The top level is
// environments[0]; every other environment renames each resource through
// environment_resources[name].resources and takes its ids from .ids, so an
// env block can never be bound to the top level's (production) resources.
// A D1 id missing from .ids is null, which no config can match by accident.
export function inventoryFor(inventory, envName = null) {
  if (envName == null || envName === inventory.environments[0]) return inventory;
  const o = inventory.environment_resources?.[envName];
  if (!o) return null;
  const rn = (x) => (x != null && o.resources?.[x]) || x;
  return {
    ...inventory,
    vars: { ...inventory.vars, ...(o.vars || {}) },
    bindings: inventory.bindings.map((b) => ({
      ...b,
      resource: rn(b.resource),
      ...(b.dead_letter_queue !== undefined ? { dead_letter_queue: rn(b.dead_letter_queue) } : {}),
      ...(b.id !== undefined ? { id: o.ids?.[b.resource] ?? null } : {}),
    })),
  };
}

// What a Worker may never bind, whatever the inventory says (T17). The exposed
// ingest Worker gets no database, no evidence and no queue to consume. Keyed by
// the code that runs, so another name changes nothing, and by resource name, so
// neither does another label.
export const ONLY_BINDS = Object.freeze({
  "ingest.js": Object.freeze(["r2:intel-quarantine", "queue-producer:intel-work-queue"]),
});

// Every Worker the inventory names, the processor first, with its config file.
export const MAIN_CONFIG = "tools/intel/infra/wrangler.jsonc";
export const inventoryWorkers = (inventory) => [{ name: inventory.worker.name, config: MAIN_CONFIG }, ...(inventory.other_workers || []).map(({ name, config }) => ({ name, config }))];

// The inventory as it applies to one Worker: its own name and entry point and
// only the bindings it lists. An unknown name gets the processor's inventory,
// whose name check then refuses the config.
export function inventoryForWorker(inventory, name) {
  const w = (inventory.other_workers || []).find((x) => x.name === name);
  if (!w) return inventory;
  const unknown = w.bindings.filter((n) => n === null || !inventory.bindings.some((b) => b.binding === n));
  const bindings = inventory.bindings.filter((b) => b.binding !== null && w.bindings.includes(b.binding));
  const used = new Set(bindings.map((b) => b.resource));
  const pick = (o = {}) => Object.fromEntries(Object.entries(o).filter(([k]) => used.has(k)));
  return {
    ...inventory, worker: { ...inventory.worker, name: w.name, main: w.main }, bindings, unknown_bindings: unknown,
    environment_resources: Object.fromEntries(Object.entries(inventory.environment_resources || {}).map(([e, o]) => [e, typeof o === "string" ? o : { ...o, resources: pick(o.resources), ids: pick(o.ids) }])),
  };
}

// The inventory's own consistency: every non-top-level environment renames
// every resource (and DLQ) to a distinct name, and no two environments share
// a resource name.
export function inventoryProblems(inventory) {
  const out = [];
  const names = (inv) => inv.bindings.flatMap((b) => [b.resource, b.dead_letter_queue]).filter((x) => x != null);
  const seen = new Map();
  for (const env of inventory.environments) {
    const inv = inventoryFor(inventory, env);
    if (!inv) { out.push({ code: "inventory", path: `environment_resources.${env}`, detail: `environment ${env} has no resource map` }); continue; }
    for (const n of new Set(names(inv))) {
      if (seen.has(n)) out.push({ code: "inventory", path: `environment_resources.${env}`, detail: `resource ${n} is shared with ${seen.get(n)}` });
      else seen.set(n, env);
    }
    for (const b of inv.bindings) if (b.type === "d1" && (b.id == null || b.id === "")) out.push({ code: "inventory", path: `environment_resources.${env}.ids`, detail: `no id for ${b.resource}` });
  }
  const only = ONLY_BINDS[String(inventory.worker.main).split("/").at(-1)];
  for (const b of only ? inventory.bindings : []) {
    if (!only.includes(`${b.type}:${b.resource}`)) out.push({ code: "separation", path: `bindings.${b.binding ?? b.resource}`, detail: `${inventory.worker.main} may never bind ${b.resource} (${b.type})` });
  }
  if (typeof inventory.worker.main !== "string" || !inventory.worker.main) out.push({ code: "inventory", path: "worker.main", detail: `${inventory.worker.name} has no entry point` });
  for (const n of inventory.unknown_bindings || []) out.push({ code: "inventory", path: `bindings.${n}`, detail: `${inventory.worker.name} lists a binding the inventory does not have` });
  if (inventory.account?.mode === "shared" && inventory.account.account_id !== undefined) out.push({ code: "inventory", path: "account.account_id", detail: "a shared-account inventory records no account id (it would be the production account's)" });
  return out;
}

function checkOne(cfg, ctx, at, problems) {
  const { inventory, deny, mode, configDir } = ctx;
  const add = (code, path, detail) => problems.push({ code, path: at ? `${at}.${path}` : path, detail });
  const isEnv = at !== "";

  for (const k of Object.keys(cfg)) {
    if (!(isEnv ? ENV_KEYS : ALLOWED_KEYS).has(k)) add("unexpected-key", k, `key ${k} is not allowed in the intelligence config`);
  }

  // An env block inherits both, so there each may be left out.
  for (const [k, v] of Object.entries(PINNED)) {
    if ((k in cfg || !isEnv) && JSON.stringify(cfg[k]) !== JSON.stringify(v)) add("not-pinned", k, `${k} must be exactly ${JSON.stringify(v)}`);
  }

  // Name, account, URLs, routes, crons.
  const wantName = isEnv ? null : inventory.worker.name;
  if (!isEnv && cfg.name !== wantName) add("wrong-name", "name", `expected ${wantName}`);
  if (!isEnv) {
    const acct = cfg.account_id;
    const accountMode = inventory.account?.mode;
    const d = ctx.deployAccount;
    if (accountMode === "separate") {
      if (typeof acct !== "string" || !acct) add("wrong-account", "account_id", "no account_id");
      else if (acct !== inventory.account.account_id) add("wrong-account", "account_id", "account_id is not the inventory's intelligence account");
      // The account a deploy will use, from the deploy environment, when the
      // owner keeps the account id out of this public repository (#1073): the
      // config and inventory then both hold the placeholder. Never echo it.
      if (d !== undefined) {
        const isPlaceholder = (v) => typeof v === "string" && v.startsWith(inventory.placeholder_prefix);
        if (typeof d !== "string" || !ACCOUNT_ID.test(d)) add("deploy-account", "account_id", "the deploy environment's account id is missing or not a 32-character hex id");
        else if (deny.some((x) => norm(d) === norm(x.value))) add("deploy-account", "account_id", "the deploy environment's account is the production account");
        else if (!isPlaceholder(acct) && norm(acct) !== norm(d)) add("deploy-account", "account_id", "the deploy environment's account differs from the config's account_id");
      }
    } else if (accountMode === "shared" && SHARED_DECISION.test(String(inventory.account.decision || ""))) {
      // Shared account (owner decision 2026-12-22, #1073): the intel resources
      // are dedicated intel-* resources in the production site's account. The
      // config names no account (an id here would publish it, and is a
      // production identifier), so Wrangler takes the deploy environment's
      // CLOUDFLARE_ACCOUNT_ID, which must be exactly the production account.
      // Isolation inside the account is the exact binding allowlist and the
      // production deny-list. Never echo either id.
      if ("account_id" in cfg) add("wrong-account", "account_id", "in shared-account mode the config names no account_id; the deploy environment supplies it");
      if (d !== undefined) {
        const prodAccount = deny.find((x) => x.from === "account_id")?.value;
        if (typeof d !== "string" || !ACCOUNT_ID.test(d)) add("deploy-account", "account_id", "the deploy environment's account id is missing or not a 32-character hex id");
        else if (typeof prodAccount !== "string" || !ACCOUNT_ID.test(prodAccount)) add("deploy-account", "account_id", "the production account id cannot be read, so the shared account cannot be verified");
        else if (d.toLowerCase() !== prodAccount.toLowerCase()) add("deploy-account", "account_id", "in shared-account mode the deploy environment's account must be the production site's account");
      }
    } else {
      add("account-mode-undecided", "account_id", `account mode ${accountMode} needs a recorded owner decision ("separate", or "shared" with a dated decision naming it)`);
    }
    if (!isEnv && !insideIntel(configDir, cfg.main || "")) add("main-outside-intel", "main", `main ${cfg.main} resolves outside tools/intel`);
    // One Worker's bindings with another's code would undo the separation.
    if (!isEnv && inventory.worker.main && cfg.main !== inventory.worker.main) add("main-not-inventory", "main", `main must be ${inventory.worker.main} for ${inventory.worker.name}`);
  }
  if ("workers_dev" in cfg ? cfg.workers_dev !== false : !isEnv) add("workers-dev", "workers_dev", "workers_dev must be false");
  if ("preview_urls" in cfg ? cfg.preview_urls !== false : !isEnv) add("preview-urls", "preview_urls", "preview_urls must be false");
  if (cfg.route || ("routes" in cfg && !(Array.isArray(cfg.routes) && cfg.routes.length === 0))) add("routes", "routes", "no route or custom domain is allowed (routes must be an empty array)");
  if (cfg.triggers?.crons?.length) add("crons", "triggers.crons", "no cron until an owner decision adds one");

  // Vars: exactly the inventory's, nothing secret-looking.
  if (!isEnv || "vars" in cfg) {
    const vars = cfg.vars || {};
    for (const k of Object.keys(vars)) {
      if (SECRETISH.test(k)) add("secret-var", `vars.${k}`, "a secret-looking name; secrets never go in vars");
      else if (!(k in inventory.vars)) add("unexpected-var", `vars.${k}`, "not in the inventory");
      else if (vars[k] !== inventory.vars[k]) add("var-mismatch", `vars.${k}`, "differs from the inventory");
    }
    for (const k of Object.keys(inventory.vars)) if (!(k in vars)) add("missing-var", `vars.${k}`, "in the inventory but not the config");
  }

  // Bindings: exact allowlist. An env block that declares none inherits none
  // (Wrangler does not inherit bindings), so it is checked only if it sets any.
  const declaresBindings = ["d1_databases", "r2_buckets", "queues"].some((k) => k in cfg) || bindingsOf(cfg).length > 0;
  if (!isEnv || declaresBindings) {
    const got = bindingsOf(cfg);
    const want = inventory.bindings;
    for (const b of got) {
      if (inventory.forbidden_binding_types.includes(b.type)) { add("forbidden-type", b.type, `${b.binding ?? "(no name)"}: binding type ${b.type} is forbidden`); continue; }
      const w = want.find((x) => bkey(x) === bkey(b));
      if (!w) { add("unexpected-binding", `${b.type}.${b.binding ?? b.resource}`, "not in the inventory"); continue; }
      if (w.resource !== b.resource) add("binding-mismatch", `${b.type}.${b.binding ?? b.resource}`, "resource differs from the inventory");
      if (w.id !== undefined && w.id !== b.id) add("binding-mismatch", `${b.type}.${b.binding}.id`, "id differs from the inventory");
      if (b.type === "queue-consumer") {
        for (const f of ["dead_letter_queue", "max_retries", "max_batch_size"]) if (w[f] !== b[f]) add("binding-mismatch", `queue-consumer.${f}`, "differs from the inventory");
        if (b.dead_letter_queue === b.resource) add("binding-mismatch", "queue-consumer.dead_letter_queue", "the DLQ cannot be the queue itself");
      }
      if (b.type === "d1" && !insideIntel(configDir, b.migrations_dir || "")) add("migrations-outside-intel", `d1.${b.binding}.migrations_dir`, "migrations must live under tools/intel");
    }
    for (const w of want) if (!got.some((b) => bkey(b) === bkey(w))) add("missing-binding", `${w.type}.${w.binding ?? w.resource}`, "in the inventory but not the config");
  }

  // Each binding object may carry only its known fields: preview ids,
  // remote: true, jurisdiction and the like are refused, not ignored.
  const FIELDS = {
    d1_databases: ["binding", "database_name", "database_id", "migrations_dir"],
    r2_buckets: ["binding", "bucket_name"],
  };
  for (const [k, allowed] of Object.entries(FIELDS)) {
    (Array.isArray(cfg[k]) ? cfg[k] : []).forEach((b, i) => {
      for (const f of Object.keys(b || {})) if (!allowed.includes(f)) add("unexpected-field", `${k}[${i}].${f}`, `field ${f} is not allowed on this binding`);
    });
  }
  if (cfg.queues) {
    for (const f of Object.keys(cfg.queues)) if (!["producers", "consumers"].includes(f)) add("unexpected-field", `queues.${f}`, "not allowed");
    (cfg.queues.producers || []).forEach((b, i) => { for (const f of Object.keys(b || {})) if (!["binding", "queue"].includes(f)) add("unexpected-field", `queues.producers[${i}].${f}`, "not allowed"); });
    (cfg.queues.consumers || []).forEach((b, i) => { for (const f of Object.keys(b || {})) if (!["queue", "dead_letter_queue", "max_retries", "max_batch_size"].includes(f)) add("unexpected-field", `queues.consumers[${i}].${f}`, "not allowed"); });
  }

  // Production identifiers anywhere: values and keys, look-alikes included.
  // At the top level, env blocks are scanned by their own checkOne (only
  // their names are scanned here), so nothing is reported twice.
  const own = isEnv ? cfg : { ...cfg, ...(cfg.env ? { env: Object.fromEntries(Object.keys(cfg.env).map((k) => [k, null])) } : {}) };
  for (const [p, s] of strings(own)) {
    for (const d of deny) {
      const hit = s === d.value || norm(s) === norm(d.value) || (d.value.length >= 12 && norm(s).includes(norm(d.value)));
      if (hit) add("production-id", p, `equals the production ${d.from}`);
    }
  }

}

// Placeholders: allowed for local emulation, refused by the preflight, but
// only in what the deploy being checked uses: the shared top-level settings,
// plus the top level's bindings and vars for intel-production, or the env
// block for another environment. Staging can then be provisioned and
// deployed before production.
const ENV_SCOPED = ["vars", "d1_databases", "r2_buckets", "queues"];
function placeholderProblems(cfg, inventory, env, { accountFromDeploy = false } = {}) {
  const out = [];
  const scan = (obj, at) => { for (const [p, s] of strings(obj)) if (s.startsWith(inventory.placeholder_prefix)) out.push({ code: "placeholder", path: at ? `${at}.${p}` : p, detail: "unprovisioned placeholder; provisioning needs owner approval" }); };
  const block = env != null && env !== inventory.environments[0];
  const shared = Object.fromEntries(Object.entries(cfg).filter(([k]) => k !== "env" && !(block && ENV_SCOPED.includes(k))));
  // A placeholder account_id is resolved from the deploy environment, which
  // checkOne has verified, when the preflight is given one.
  if (accountFromDeploy) delete shared.account_id;
  scan(shared, "");
  if (block && cfg.env?.[env]) scan(cfg.env[env], `env.${env}`);
  return out;
}

// validate(cfg, { inventory, production, mode: "config" | "preflight", env, configDir })
// deployAccount (preflight only): the account id the deploy will use, read
// from the deploy environment; it must be a real id, not production's, and
// equal the config's account_id unless that is still a placeholder.
export function validate(cfg, { inventory, production, mode = "config", env = null, configDir = "tools/intel/infra", deployAccount } = {}) {
  if (!inventory || !production) throw new Error("validate needs inventory and production");
  inventory = inventoryForWorker(inventory, cfg.name);
  const problems = [];
  const deny = productionDenyList(production);
  if (deployAccount !== undefined && mode !== "preflight") throw new Error("deployAccount is for the preflight only");
  const ctx = { inventory, deny, mode, configDir, deployAccount };

  // The inventory itself must not name production.
  for (const [p, s] of strings(inventory)) {
    if (p.startsWith("$comment")) continue;
    for (const d of deny) if (s === d.value || norm(s) === norm(d.value)) problems.push({ code: "production-id", path: `inventory.${p}`, detail: `the inventory names the production ${d.from}` });
  }

  problems.push(...inventoryProblems(inventory));
  const top = inventory.environments[0];
  const blocks = inventory.environments.slice(1);
  checkOne(cfg, ctx, "", problems);
  for (const [name, block] of Object.entries(cfg.env || {})) {
    if (name === top) problems.push({ code: "unknown-environment", path: `env.${name}`, detail: `${top} is the top level of the config, never an env block` });
    else if (!blocks.includes(name)) problems.push({ code: "unknown-environment", path: `env.${name}`, detail: `environment ${name} is not allowlisted (${blocks.join(", ")})` });
    checkOne(block || {}, { ...ctx, deployAccount: undefined, inventory: inventoryFor(inventory, name) || inventory }, `env.${name}`, problems);
  }
  if (mode === "preflight") problems.push(...placeholderProblems(cfg, inventory, env, { accountFromDeploy: deployAccount !== undefined }));
  if (env === top) problems.push({ code: "unknown-environment", path: "--env", detail: `${top} is the top level; check and deploy it without --env` });
  else if (env != null && !blocks.includes(env)) problems.push({ code: "unknown-environment", path: "--env", detail: `environment ${env} is not allowlisted` });
  else if (env != null && !(cfg.env && env in cfg.env)) problems.push({ code: "unknown-environment", path: "--env", detail: `the config has no env.${env}` });
  return problems;
}

// Imports that cross between tools/intel and worker/ (threat T15). Other
// tools/intel code (CI tooling such as tools/intel/ci) may import repository
// helpers; what runs in the intelligence Worker is held to tools/intel by the
// resolved module graph instead.
// files: [{ path: "tools/intel/x.mjs", source: "..." }], paths POSIX and
// relative to the repository root.
export function importViolations(files) {
  const out = [];
  // A fast, approximate scan. The authoritative check is the resolved module
  // graph (tools/intel/lib/module-graph.mjs), which a regex cannot be.
  const re = /\b(?:import|export)\s[^'"`]*?from\s*['"`]([^'"`]+)['"`]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\bimport\s*['"`]([^'"`]+)['"`]|\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  for (const f of files) {
    const dir = f.path.split("/").slice(0, -1);
    const src = f.source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const m of src.matchAll(re)) {
      const spec = m[1] || m[2] || m[3] || m[4];
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      const parts = spec.startsWith("/") ? [] : [...dir];
      for (const seg of spec.split("/")) { if (seg === "..") parts.pop(); else if (seg && seg !== ".") parts.push(seg); }
      const target = parts.join("/");
      const fromIntel = f.path.startsWith("tools/intel/");
      const fromWorker = f.path.startsWith("worker/");
      if (fromIntel && (target === "worker" || target.startsWith("worker/"))) out.push({ code: "cross-import", path: f.path, detail: `imports ${spec} (production worker/)` });
      if (fromWorker && target.startsWith("tools/intel")) out.push({ code: "cross-import", path: f.path, detail: `imports ${spec} (intelligence tree)` });
    }
  }
  return out;
}

// The command line a deploy gate (INT-005) is about to run. A file-only
// preflight cannot see flags that override the file, so the command itself
// is allowlisted: `deploy`, optionally --config/-c <file>, --env/-e <name>
// (an allowlisted env block; the top-level environment takes no --env), --dry-run and --outdir <dir>. Anything else
// (--name, --route(s), --domain(s), --triggers/--schedule(s), --var,
// --keep-vars, --compatibility-*, …) is refused. Independent review, #1071
// finding 2.
export function deployArgsProblems(args, { inventory, configPath = "tools/intel/infra/wrangler.jsonc" } = {}) {
  const out = [];
  const a = [...args];
  if (a[0] === "wrangler") a.shift();
  if (a.shift() !== "deploy") return [{ code: "deploy-command", path: "argv[0]", detail: "only `wrangler deploy` is allowed" }];
  for (let i = 0; i < a.length; i++) {
    let [flag, inline] = a[i].split(/=(.*)/s, 2);
    const take = () => inline ?? a[++i];
    if (flag === "--config" || flag === "-c") { const v = take(); if (v !== configPath) out.push({ code: "deploy-flag", path: flag, detail: `--config must be ${configPath}` }); }
    else if (flag === "--env" || flag === "-e") { const v = take(); if (!inventory?.environments?.slice(1).includes(v)) out.push({ code: "deploy-flag", path: flag, detail: v === inventory?.environments?.[0] ? `${v} is the top level; deploy it without --env` : `environment ${v} is not allowlisted` }); }
    else if (flag === "--dry-run") { if (inline != null) out.push({ code: "deploy-flag", path: flag, detail: "--dry-run takes no value" }); }
    else if (flag === "--outdir") take();
    else {
      out.push({ code: "deploy-flag", path: flag, detail: `${flag} is not allowed: it can override the checked config` });
      if (inline == null && a[i + 1] != null && !a[i + 1].startsWith("-")) i++;
    }
  }
  if (!a.some((x) => x === "--config" || x === "-c" || x.startsWith("--config="))) out.push({ code: "deploy-flag", path: "--config", detail: `--config ${configPath} is required` });
  return out;
}

// Environment variables that change what Wrangler deploys without a flag:
// the Worker name, the env block, and the bundle's build conditions and
// platform. The preflight of a deploy refuses them when set (independent
// review of INT-005, low finding).
export const DEPLOY_ENV_OVERRIDES = Object.freeze(["WRANGLER_CI_OVERRIDE_NAME", "CLOUDFLARE_ENV", "WRANGLER_BUILD_CONDITIONS", "WRANGLER_BUILD_PLATFORM"]);
export function deployEnvProblems(env = {}) {
  return DEPLOY_ENV_OVERRIDES.filter((k) => env[k] !== undefined && env[k] !== "")
    .map((k) => ({ code: "deploy-env", path: k, detail: `${k} is set: it overrides the checked config; unset it for the deploy` }));
}
