// Preview isolation contract (#80): what a non-production deployment can
// reach. Two halves.
//
// Pages: a preview has no binding at all. The router reads only ASSETS and
// API, answers 503 api_not_bound without API (test/pages-router.mjs), and the
// repository holds no Pages config that could bind anything (the project is
// Direct Upload; its bindings are set in the dashboard: production API →
// defiscoring, preview none, docs/pages-migration.md).
//
// Worker: every binding type wrangler.jsonc declares at the top level is
// production. Each one must have a distinct non-production counterpart under
// an environment used for previews (env.staging or env.preview): a different
// D1 database id, KV namespace id, R2 bucket name, queue name or service; for
// cron triggers (which an env INHERITS unless it overrides them) an explicit
// empty list; for queue consumers none. A type with no counterpart must be
// listed in KNOWN_GAPS below with the owner step that closes it. Today that
// is every type, because env.staging does not exist yet (owner: create the
// staging resources, #80) and workers_dev is true on the production Worker.
//
// What fails here: a NEW binding type (an R2 bucket for raw evidence #196, a
// queue #193, a service, …) or a new cron added at the top level without a
// preview counterpart; a counterpart that reuses the production resource; a
// staging env that inherits the production crons; a gap entry that no longer
// matches the config (close it: delete the entry).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../scripts/check-dryrun.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

export const PREVIEW_ENVS = ["staging", "preview"];

// Every Worker binding type this contract knows. `resources(cfg)` lists the
// production resources the type points at, keyed by binding name;
// `isolated(prod, env)` says whether the preview env's own declaration
// points somewhere else.
const list = (v) => (Array.isArray(v) ? v : []);
const byBinding = (arr, id) => Object.fromEntries(list(arr).map((b) => [b.binding ?? b.name, id(b)]));
const distinctEach = (key, id) => (prodCfg, envCfg) => {
  const prod = byBinding(prodCfg[key], id), env = byBinding(envCfg[key], id);
  return Object.keys(prod).every((b) => env[b] !== undefined && env[b] !== prod[b]);
};
export const BINDING_TYPES = {
  kv_namespaces: { present: (c) => list(c.kv_namespaces).length > 0, isolated: distinctEach("kv_namespaces", (b) => b.id) },
  d1_databases: { present: (c) => list(c.d1_databases).length > 0, isolated: distinctEach("d1_databases", (b) => b.database_id) },
  r2_buckets: { present: (c) => list(c.r2_buckets).length > 0, isolated: distinctEach("r2_buckets", (b) => b.bucket_name) },
  "queues.producers": { present: (c) => list(c.queues?.producers).length > 0,
    isolated: (p, e) => { const prod = byBinding(p.queues?.producers, (b) => b.queue), env = byBinding(e.queues?.producers, (b) => b.queue);
      return Object.keys(prod).every((b) => env[b] !== undefined && env[b] !== prod[b]); } },
  // A preview must consume nothing: no consumers in the preview env.
  "queues.consumers": { present: (c) => list(c.queues?.consumers).length > 0,
    isolated: (p, e) => e.queues !== undefined && list(e.queues?.consumers).length === 0 },
  // triggers are inheritable in Wrangler: an env without its own `triggers`
  // runs the production crons. The preview env must say `"crons": []`.
  "triggers.crons": { present: (c) => list(c.triggers?.crons).length > 0,
    isolated: (p, e) => Array.isArray(e.triggers?.crons) && e.triggers.crons.length === 0 },
  services: { present: (c) => list(c.services).length > 0, isolated: distinctEach("services", (b) => `${b.service}:${b.environment ?? ""}`) },
  durable_objects: { present: (c) => list(c.durable_objects?.bindings).length > 0,
    isolated: (p, e) => list(e.durable_objects?.bindings).length > 0 },
  vectorize: { present: (c) => list(c.vectorize).length > 0, isolated: distinctEach("vectorize", (b) => b.index_name) },
  hyperdrive: { present: (c) => list(c.hyperdrive).length > 0, isolated: distinctEach("hyperdrive", (b) => b.id) },
  analytics_engine_datasets: { present: (c) => list(c.analytics_engine_datasets).length > 0, isolated: distinctEach("analytics_engine_datasets", (b) => b.dataset) },
  send_email: { present: (c) => list(c.send_email).length > 0, isolated: (p, e) => list(e.send_email).length === 0 },
  workflows: { present: (c) => list(c.workflows).length > 0, isolated: distinctEach("workflows", (b) => b.name) },
  // Workers AI has no per-environment resource: a preview shares the account's
  // models and its bill, nothing else. Isolated only by not binding it.
  ai: { present: (c) => !!c.ai, isolated: (p, e) => !e.ai },
  browser: { present: (c) => !!c.browser, isolated: (p, e) => !e.browser },
};
// Top-level keys that are not bindings (or are handled by the list above).
const NOT_BINDINGS = new Set(["$schema", "name", "main", "compatibility_date", "compatibility_flags", "workers_dev",
  "preview_urls", "routes", "route", "assets", "build", "vars", "observability", "env", "limits", "placement",
  "minify", "keep_vars", "logpush", "upload_source_maps", "rules", "no_bundle", "find_additional_modules",
  "base_dir", "preserve_file_names", "tsconfig", "define", "alias", "migrations", "triggers", "queues",
  "durable_objects", "tail_consumers", "account_id", "dev", "site", "usage_model", "unsafe",
  // The version's own id (#585): each version reads its own, and it reaches no resource.
  "version_metadata"]);

// Known gaps: binding types present today with no preview counterpart, and
// the owner step that closes each. An entry must match the config exactly.
export const KNOWN_GAPS = {
  kv_namespaces: "owner: create staging KV namespaces (PROFILE_CACHE, DEFI_CACHE) and post their ids on #80; S03 adds env.staging",
  d1_databases: "owner: `wrangler d1 create defi_health_staging`, apply migrations, post the id on #80; S03 adds env.staging",
  "triggers.crons": "S03 with the staging env: `\"triggers\": { \"crons\": [] }` in env.staging (triggers are inherited otherwise)",
  ai: "shared account models by nature; env.staging omits `ai` unless a preview needs it (cost only, no data)",
};
// Other known gaps, outside the binding list: decided by the owner.
export const KNOWN_OTHER_GAPS = {
  no_preview_env: "no env.staging / env.preview in wrangler.jsonc yet (owner step 1 on #80: staging Worker and resources)",
  workers_dev: "workers_dev is true: the workers.dev alias is the production Worker with production bindings, not a preview (owner decision on #80)",
};

export function evaluate(cfg, { gaps = KNOWN_GAPS, otherGaps = KNOWN_OTHER_GAPS } = {}) {
  const problems = [], used = [];
  const envName = PREVIEW_ENVS.find((n) => cfg.env && cfg.env[n]);
  const envCfg = envName ? cfg.env[envName] : null;

  // Unknown binding-shaped keys fail loudly: the contract has to learn them.
  for (const [k, v] of Object.entries(cfg)) {
    if (NOT_BINDINGS.has(k) || BINDING_TYPES[k]) continue;
    const shaped = (Array.isArray(v) && v.some((x) => x && typeof x === "object" && ("binding" in x || "name" in x))) ||
      (v && typeof v === "object" && !Array.isArray(v) && "binding" in v);
    if (shaped) problems.push(`unrecognised binding type "${k}": add it to BINDING_TYPES in test/preview-isolation.mjs with its preview rule`);
  }

  for (const [type, t] of Object.entries(BINDING_TYPES)) {
    if (!t.present(cfg)) {
      if (gaps[type]) problems.push(`stale gap: "${type}" is listed in KNOWN_GAPS but the config declares none; delete the entry`);
      continue;
    }
    const ok = !!envCfg && t.isolated(cfg, envCfg);
    if (ok && gaps[type]) problems.push(`stale gap: "${type}" now has a distinct counterpart in env.${envName}; delete its KNOWN_GAPS entry`);
    else if (!ok && gaps[type]) used.push(type);
    else if (!ok) problems.push(`"${type}" has no distinct non-production counterpart in ${envName ? `env.${envName}` : "a preview env (env.staging / env.preview)"} and is not a known gap: a preview would use production's`);
  }

  if (!envName) { if (otherGaps.no_preview_env) used.push("no_preview_env"); else problems.push("no preview env (env.staging / env.preview)"); }
  else if (otherGaps.no_preview_env) problems.push(`stale gap: env.${envName} exists; delete KNOWN_OTHER_GAPS.no_preview_env`);
  if (envCfg) {
    if (envCfg.routes || envCfg.route) problems.push(`env.${envName} has zone routes: a preview must never serve production hostnames`);
    if (envCfg.vars && envCfg.vars.INGEST_ENABLED && envCfg.vars.INGEST_ENABLED !== "0") problems.push(`env.${envName} enables ingestion`);
  }
  if (cfg.workers_dev === true) { if (otherGaps.workers_dev) used.push("workers_dev"); else problems.push("workers_dev is true on the production Worker"); }
  else if (otherGaps.workers_dev) problems.push("stale gap: workers_dev is no longer true; delete KNOWN_OTHER_GAPS.workers_dev");
  return { problems, used, envName };
}

// ---------------------------------------------------------------- fixtures
// Synthetic configs only (ids are placeholders).
const PROD = {
  name: "w", main: "worker/index.js", workers_dev: false,
  kv_namespaces: [{ binding: "CACHE", id: "kv-prod" }],
  d1_databases: [{ binding: "DB", database_name: "db", database_id: "d1-prod" }],
  triggers: { crons: ["*/5 * * * *"] },
};
const STAGING = {
  kv_namespaces: [{ binding: "CACHE", id: "kv-staging" }],
  d1_databases: [{ binding: "DB", database_name: "db_staging", database_id: "d1-staging" }],
  triggers: { crons: [] },
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const NOGAPS = { gaps: {}, otherGaps: {} };
{
  const r = evaluate({ ...clone(PROD), env: { staging: clone(STAGING) } }, NOGAPS);
  check("fixture: distinct staging KV and D1 and an empty cron list are isolated", r.problems.length === 0 && r.envName === "staging", r.problems);
  const noEnv = evaluate(clone(PROD), NOGAPS);
  check("fixture: no preview env fails for every present type, naming each", ["kv_namespaces", "d1_databases", "triggers.crons"].every((t) => noEnv.problems.some((p) => p.startsWith(`"${t}"`))), noEnv.problems);
  const sameKv = clone(STAGING); sameKv.kv_namespaces[0].id = "kv-prod";
  check("fixture: a staging KV namespace that reuses production's id fails",
    evaluate({ ...clone(PROD), env: { staging: sameKv } }, NOGAPS).problems.some((p) => p.startsWith('"kv_namespaces"')));
  const inherits = clone(STAGING); delete inherits.triggers;
  check("fixture: a staging env without its own triggers inherits the production crons and fails",
    evaluate({ ...clone(PROD), env: { staging: inherits } }, NOGAPS).problems.some((p) => p.startsWith('"triggers.crons"')));
  const withR2 = { ...clone(PROD), r2_buckets: [{ binding: "EVIDENCE", bucket_name: "evidence" }], env: { staging: clone(STAGING) } };
  check("fixture: a new R2 bucket with no staging counterpart fails",
    evaluate(withR2, NOGAPS).problems.some((p) => p.startsWith('"r2_buckets"')));
  withR2.env.staging.r2_buckets = [{ binding: "EVIDENCE", bucket_name: "evidence-staging" }];
  check("fixture: …and passes once staging binds its own bucket", evaluate(withR2, NOGAPS).problems.length === 0, evaluate(withR2, NOGAPS).problems);
  const withQueue = { ...clone(PROD), queues: { producers: [{ binding: "Q", queue: "jobs" }], consumers: [{ queue: "jobs" }] },
    env: { staging: { ...clone(STAGING), queues: { producers: [{ binding: "Q", queue: "jobs-staging" }], consumers: [{ queue: "jobs-staging" }] } } } };
  const q = evaluate(withQueue, NOGAPS).problems;
  check("fixture: a staging env that consumes a queue fails; its own producer queue passes",
    q.some((p) => p.startsWith('"queues.consumers"')) && !q.some((p) => p.startsWith('"queues.producers"')), q);
  check("fixture: an unrecognised binding type fails loudly",
    evaluate({ ...clone(PROD), env: { staging: clone(STAGING) }, secrets_store_secrets: [{ binding: "S", store_id: "x", secret_name: "y" }] }, NOGAPS)
      .problems.some((p) => /unrecognised binding type "secrets_store_secrets"/.test(p)));
  check("fixture: a gap entry for a type the config no longer declares fails as stale",
    evaluate({ ...clone(PROD), env: { staging: clone(STAGING) } }, { gaps: { r2_buckets: "x" }, otherGaps: {} }).problems.some((p) => /stale gap: "r2_buckets"/.test(p)));
  check("fixture: a gap entry for a type that is now isolated fails as stale",
    evaluate({ ...clone(PROD), env: { staging: clone(STAGING) } }, { gaps: { kv_namespaces: "x" }, otherGaps: {} }).problems.some((p) => /stale gap: "kv_namespaces"/.test(p)));
  check("fixture: zone routes on the preview env fail",
    evaluate({ ...clone(PROD), env: { staging: { ...clone(STAGING), routes: [{ pattern: "example.com/*" }] } } }, NOGAPS).problems.some((p) => /zone routes/.test(p)));
  check("fixture: workers_dev true on production is a problem unless it is a recorded gap",
    evaluate({ ...clone(PROD), workers_dev: true, env: { staging: clone(STAGING) } }, NOGAPS).problems.some((p) => /workers_dev/.test(p)));
}

// ---------------------------------------------------------------- the real config
const cfg = parseJsonc(read("wrangler.jsonc"));
const real = evaluate(cfg);
check("wrangler.jsonc: every binding type has a preview counterpart or is a recorded gap, and no gap is stale",
  real.problems.length === 0, real.problems);
check("wrangler.jsonc: the recorded gaps are exactly today's (no staging env; KV, D1, crons, AI shared; workers_dev on)",
  JSON.stringify([...real.used].sort()) === JSON.stringify(["ai", "d1_databases", "kv_namespaces", "no_preview_env", "triggers.crons", "workers_dev"]),
  real.used);
for (const g of real.used) console.log(`GAP   ${g}: ${KNOWN_GAPS[g] || KNOWN_OTHER_GAPS[g]}`);
check("every recorded gap names the step that closes it", Object.values({ ...KNOWN_GAPS, ...KNOWN_OTHER_GAPS }).every((s) => /owner|S03|by nature/.test(s)));

// ---------------------------------------------------------------- Pages
const routerSrc = read("functions-src/pages-router.js");
const envReads = [...new Set([...routerSrc.matchAll(/\benv\.([A-Za-z_]\w*)/g)].map((m) => m[1]))].sort();
check("Pages: the router reads only the ASSETS and API bindings (no D1, KV, R2, queue or secret)",
  JSON.stringify(envReads) === '["API","ASSETS"]', envReads);
check("Pages: the router exports only fetch (no scheduled, queue or email handler a preview could run)",
  /export default\s*\{\s*(?:async\s+)?fetch\b/.test(routerSrc) && !/\b(scheduled|queue|email)\s*\(/.test(routerSrc.replace(/\/\/.*$/gm, "")), null);
check("Pages: no Pages config in the repository could bind a preview (no pages_build_output_dir, no functions/ directory)",
  !("pages_build_output_dir" in cfg) && !fs.existsSync(path.join(root, "functions")), null);
const doc = read("docs/pages-migration.md");
check("Pages: the runbook records preview bindings as none", /\*\*Preview\*\* bindings \| \*\*none\*\*/.test(doc) && /preview: \*\*none\*\*/.test(doc), null);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
