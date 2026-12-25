// scripts/workerd-harness.mjs — run the real Worker in workerd, locally and
// without credentials.
// ----------------------------------------------------------------------------
// The offline suites (test/run.mjs) drive worker/index.js in Node with a
// node:sqlite D1 shim and plain-object KV. That misses anything that is only
// true in the Cloudflare runtime: D1's SQLite limits, KV's rules, the assets
// binding's static and SPA fallback, and scheduled() dispatch. This harness
// runs the same code in workerd (the lockfile's Miniflare) instead:
//
//   1. a derived, LOCAL-ONLY wrangler config is written to a temp directory:
//      no account_id, routes, AI binding or build command, and local binding
//      IDs. The production wrangler.jsonc is read, never used as is;
//   2. the Worker is bundled with `wrangler deploy --dry-run --outdir`, the
//      same offline bundling the #131 dry-run gate uses;
//   3. Miniflare runs the bundle with in-memory D1/KV, the assets directory,
//      and an outbound service that fails closed (every fetch is recorded and
//      answered 503), so no provider is ever reached.
//
// Migrations are applied with wrangler's own splitter (unstable_splitSqlQuery),
// one atomic batch per file, in workerd's D1, which is what `wrangler d1
// migrations apply --local` does. migrationsCli() runs that command itself.
//
// Nothing here reads a secret, writes outside its temp directory or talks to
// Cloudflare. See docs/workerd-runtime.md.
// ----------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "node_modules/.bin/wrangler");
const MF = path.join(ROOT, "node_modules/miniflare/dist/src/index.js");
// Quiet, offline wrangler: no metrics, no update check, no interactive prompts.
// CLOUDFLARE_CF_FETCH_ENABLED=false: wrangler's local D1 commands start their
// own Miniflare, which otherwise fetches https://workers.cloudflare.com/cf.json
// on every invocation (S07-N49; OFFLINE_RUNTIME_OPTIONS covers our own start()).
export const WR_ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_UPDATE_NOTIFIER: "1", FORCE_COLOR: "0", CLOUDFLARE_CF_FETCH_ENABLED: "false" };

/** Strip // and /* *\/ comments from JSONC (strings are respected). */
export function parseJsonc(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * The production config with everything remote removed. Returns the object
 * written to <dir>/wrangler.jsonc. Throws if the production config grew a
 * binding kind this harness does not know how to make local.
 */
export function localConfig(prod, { siteDir, migrationsDir }) {
  const known = new Set(["$schema", "name", "main", "compatibility_date", "compatibility_flags", "account_id", "workers_dev", "routes",
    "assets", "build", "ai", "kv_namespaces", "d1_databases", "vars", "triggers", "observability", "placement", "limits", "upload_source_maps", "version_metadata"]);
  const unknown = Object.keys(prod).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`workerd-harness: unknown wrangler.jsonc keys ${unknown.join(", ")}: decide how to make them local`);
  return {
    name: "defiscoring-local-test",
    main: path.join(ROOT, prod.main),
    compatibility_date: prod.compatibility_date,
    compatibility_flags: prod.compatibility_flags || [],
    assets: { ...prod.assets, directory: siteDir },
    kv_namespaces: (prod.kv_namespaces || []).map((k) => ({ binding: k.binding, id: `local-${k.binding.toLowerCase()}` })),
    d1_databases: (prod.d1_databases || []).map((d) => ({ binding: d.binding, database_name: `local_${d.binding.toLowerCase()}`, database_id: `local-${d.binding.toLowerCase()}`, migrations_dir: migrationsDir })),
    vars: prod.vars || {},
    ...(prod.version_metadata ? { version_metadata: { ...prod.version_metadata } } : {}),
    ...(prod.triggers ? { triggers: prod.triggers } : {}),
  };
}

/**
 * The binding contract between production's wrangler.jsonc and the local
 * test config: every binding the Worker gets in production must exist
 * locally under the same name, except the ones that are remote-only by
 * design (listed with a reason), and nothing local may carry a production
 * identity (account, route, KV or D1 id). Returns
 * { status: "ready" | "blocked", missing, identity, absent_by_design, extra }.
 */
export const ABSENT_BY_DESIGN = {
  AI: "Workers AI runs only remotely; the Worker's no-AI path is what runs locally",
};
export function bindingContract(prod, cfg) {
  const want = [
    ...(prod.assets?.binding ? [["assets", prod.assets.binding]] : []),
    ...(prod.ai?.binding ? [["ai", prod.ai.binding]] : []),
    ...(prod.version_metadata?.binding ? [["version", prod.version_metadata.binding]] : []),
    ...(prod.kv_namespaces || []).map((k) => ["kv", k.binding]),
    ...(prod.d1_databases || []).map((d) => ["d1", d.binding]),
    ...Object.keys(prod.vars || {}).map((v) => ["var", v]),
  ];
  const have = new Set([
    ...(cfg.assets?.binding ? [`assets:${cfg.assets.binding}`] : []),
    ...(cfg.ai?.binding ? [`ai:${cfg.ai.binding}`] : []),
    ...(cfg.version_metadata?.binding ? [`version:${cfg.version_metadata.binding}`] : []),
    ...(cfg.kv_namespaces || []).map((k) => `kv:${k.binding}`),
    ...(cfg.d1_databases || []).map((d) => `d1:${d.binding}`),
    ...Object.keys(cfg.vars || {}).map((v) => `var:${v}`),
  ]);
  const absent_by_design = [], missing = [];
  for (const [kind, name] of want) {
    if (have.has(`${kind}:${name}`)) continue;
    if (ABSENT_BY_DESIGN[name]) absent_by_design.push({ kind, binding: name, reason: ABSENT_BY_DESIGN[name] });
    else missing.push({ kind, binding: name });
  }
  const wanted = new Set(want.map(([k, n]) => `${k}:${n}`));
  const extra = [...have].filter((x) => !wanted.has(x));
  const prodIds = new Set([
    ...(prod.kv_namespaces || []).flatMap((k) => [k.id, k.preview_id]),
    ...(prod.d1_databases || []).flatMap((d) => [d.database_id, d.database_name, d.preview_database_id]),
  ].filter(Boolean));
  const identity = [];
  if (cfg.account_id) identity.push("account_id is set");
  if (cfg.routes?.length) identity.push("routes are set");
  if (cfg.workers_dev) identity.push("workers_dev is on");
  for (const k of cfg.kv_namespaces || []) if (prodIds.has(k.id)) identity.push(`KV ${k.binding} uses a production id`);
  for (const d of cfg.d1_databases || []) if (prodIds.has(d.database_id) || prodIds.has(d.database_name)) identity.push(`D1 ${d.binding} uses a production database`);
  const status = missing.length || identity.length ? "blocked" : "ready";
  return { status, missing, identity, absent_by_design, extra };
}

/** Thrown by start() before anything runs when the contract is not met. */
export class HarnessBlocked extends Error {
  constructor(contract) {
    const why = [...contract.missing.map((m) => `missing ${m.kind} binding ${m.binding}`), ...contract.identity];
    super(`workerd-harness: blocked: ${why.join("; ")}`);
    this.name = "HarnessBlocked";
    this.status = "blocked";
    this.contract = contract;
  }
}

export function readProdConfig() {
  return parseJsonc(fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8"));
}

/** A fresh temp working directory with the local config written into it. */
export function workdir({ siteDir, migrationsDir = path.join(ROOT, "migrations") } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-harness-"));
  const site = siteDir || path.join(dir, "site-empty");
  if (!siteDir) { fs.mkdirSync(site); fs.writeFileSync(path.join(site, "index.html"), "<!doctype html><title>empty</title>"); }
  const cfg = localConfig(readProdConfig(), { siteDir: site, migrationsDir });
  fs.writeFileSync(path.join(dir, "wrangler.jsonc"), JSON.stringify(cfg, null, 2));
  return { dir, cfg, config: path.join(dir, "wrangler.jsonc") };
}

function wrangler(args, cwd, env = {}) {
  const t = Date.now();
  // wrangler reprints its whole status table after every migration, so the output of a full apply
  // passes Node's default 1 MiB at about 66 files, and Node then kills wrangler midway.
  const r = spawnSync(BIN, args, { cwd, env: { ...WR_ENV, ...env }, encoding: "utf8", timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, out: (r.stdout || "") + (r.stderr || ""), ms: Date.now() - t };
}

/** Point the local config at another migrations directory (for staged upgrades). */
export function setMigrationsDir(wd, dir) {
  wd.cfg.d1_databases = wd.cfg.d1_databases.map((d) => ({ ...d, migrations_dir: dir }));
  fs.writeFileSync(wd.config, JSON.stringify(wd.cfg, null, 2));
}

/** A directory holding only the migrations up to and including `upTo`. */
export function stagedMigrations(wd, upTo) {
  const dir = path.join(wd.dir, `migrations-${upTo}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of migrationFiles(path.join(ROOT, "migrations"), upTo)) fs.copyFileSync(f, path.join(dir, path.basename(f)));
  return dir;
}

/** `wrangler d1 execute --local` with --file or --command; --json results. */
export function d1ExecuteCli(wd, { file, command, env }) {
  const db = wd.cfg.d1_databases[0].database_name;
  const r = wrangler(["d1", "execute", db, "--local", "--persist-to", path.join(wd.dir, "state"), "--config", wd.config, "--json",
    ...(file ? ["--file", file] : ["--command", command])], wd.dir, env);
  const plain = r.out.replace(/\x1b\[[0-9;]*m/g, "");
  // The JSON array is the block from a line that is "[" to a line that is "]";
  // wrangler prints warnings such as "▲ [WARNING] …" around it.
  const m = plain.match(/^\[\s*$[\s\S]*?^\]\s*$/m);
  let json = null; try { json = m ? JSON.parse(m[0]) : null; } catch {}
  return { ok: r.status === 0 && json != null, results: json ? json.flatMap((x) => x.results || []) : [], out: plain, ms: r.ms };
}

/** Bundle the Worker offline. Returns { file, ms }. */
export function bundle(wd) {
  const outdir = path.join(wd.dir, "bundle");
  const r = wrangler(["deploy", "--dry-run", "--outdir", outdir, "--config", wd.config], wd.dir);
  if (r.status !== 0 || !/--dry-run: exiting now/.test(r.out)) throw new Error("workerd-harness: dry-run bundle failed\n" + r.out.slice(-2000));
  return { file: path.join(outdir, "index.js"), ms: r.ms };
}

/**
 * `wrangler d1 migrations apply --local` exactly as an operator runs it
 * (npm run migrate:local), into <dir>/state. Returns { ok, applied, failedAt, error, ms }.
 */
export function migrationsCli(wd) {
  const db = wd.cfg.d1_databases[0].database_name;
  const r = wrangler(["d1", "migrations", "apply", db, "--local", "--persist-to", path.join(wd.dir, "state"), "--config", wd.config], wd.dir);
  const plain = r.out.replace(/\x1b\[[0-9;]*m/g, "");
  const tables = plain.split(/│ name\s+│ status │/).pop() || "";
  const applied = [...tables.matchAll(/│ (\d{4}_[\w.-]+\.sql)\s+│ ✅/g)].map((m) => m[1]);
  const listed = [...tables.matchAll(/│ (\d{4}_[\w.-]+\.sql)\s+│/g)].map((m) => m[1]);
  const pending = listed.filter((f) => !applied.includes(f));
  const err = (plain.match(/ERROR\]\s*(.+)/) || [])[1] || null;
  return { ok: r.status === 0 && !err, applied, failedAt: err ? pending[0] ?? null : null, error: err, ms: r.ms };
}

/** Migration files in order, optionally only those up to and including `upTo` (a 4-digit prefix). */
export function migrationFiles(dir = path.join(ROOT, "migrations"), upTo = null) {
  return fs.readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()
    .filter((f) => upTo == null || f.slice(0, 4) <= upTo).map((f) => path.join(dir, f));
}

let splitSql;
async function splitter() {
  if (!splitSql) {
    const warn = console.warn; console.warn = () => {};
    try { ({ unstable_splitSqlQuery: splitSql } = await import(path.join(ROOT, "node_modules/wrangler/wrangler-dist/cli.js"))); } finally { console.warn = warn; }
  }
  return splitSql;
}

/**
 * Apply migration files to a workerd D1 binding the way wrangler does: split
 * with wrangler's splitter, one batch (one transaction) per file, recorded in
 * d1_migrations. Stops at the first failure. Returns { applied, failedAt, error }.
 */
export async function applyMigrations(db, files) {
  const split = await splitter();
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)").run();
  const done = new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((r) => r.name));
  const applied = [];
  for (const f of files) {
    const name = path.basename(f);
    if (done.has(name)) continue;
    const stmts = split(fs.readFileSync(f, "utf8")).filter((s) => s.trim());
    try {
      await db.batch([...stmts.map((s) => db.prepare(s)), db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name)]);
    } catch (e) {
      return { applied, failedAt: name, error: String(e && (e.cause?.message || e.message) || e) };
    }
    applied.push(name);
  }
  return { applied, failedAt: null, error: null };
}

/** Run a SQL file's statements (split like a migration) in one batch. */
export async function execSqlFile(db, file) {
  const split = await splitter();
  const stmts = split(fs.readFileSync(file, "utf8")).filter((s) => s.trim());
  return db.batch(stmts.map((s) => db.prepare(s)));
}

/**
 * Start the bundled Worker in workerd.
 * opts: { bundleFile, siteDir, vars, outbound(req) → Response }
 * Returns { mf, fetch(path, init), scheduled(cron, time), d1(binding) → Promise<D1Database>, kv(binding) → Promise<KVNamespace>, outbound: [urls], dispose }.
 */
// Miniflare otherwise fetches https://workers.cloudflare.com/cf.json at every
// start (3 s timeout, then a placeholder) to fill request.cf. That is a
// remote call the "nothing remote" rule forbids; with cf: false it uses its
// built-in placeholder and makes no request (S07-N49).
export const OFFLINE_RUNTIME_OPTIONS = Object.freeze({ cf: false });

export async function start(wd, opts = {}) {
  const cfg = wd.cfg;
  // Refuse before starting workerd: a missing binding would otherwise show up
  // later as a TypeError deep inside a handler, or as a silently skipped path.
  const contract = bindingContract(opts.prod || readProdConfig(), cfg);
  if (contract.status !== "ready") throw new HarnessBlocked(contract);
  const { Miniflare, convertV4MiniflareOptions } = await import(MF);
  const outbound = [];
  const logs = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...OFFLINE_RUNTIME_OPTIONS,
    name: "worker",
    modules: true,
    scriptPath: opts.bundleFile,
    modulesRoot: path.dirname(opts.bundleFile),
    compatibilityDate: cfg.compatibility_date,
    compatibilityFlags: cfg.compatibility_flags,
    assets: {
      directory: cfg.assets.directory, binding: cfg.assets.binding,
      routerConfig: { invoke_user_worker_ahead_of_assets: !!cfg.assets.run_worker_first, has_user_worker: true },
      assetConfig: { not_found_handling: cfg.assets.not_found_handling || "none" },
    },
    kvNamespaces: cfg.kv_namespaces.map((k) => k.binding),
    d1Databases: Object.fromEntries(cfg.d1_databases.map((d) => [d.binding, d.database_id])),
    ...(cfg.version_metadata ? { versionMetadata: cfg.version_metadata.binding } : {}),
    bindings: { ...cfg.vars, ...(opts.vars || {}) },
    // Worker console output, kept for assertions (e.g. "[scheduled:x] threw").
    handleStructuredLogs: (l) => { logs.push({ level: l.level, message: l.message }); if (opts.echo) console.log(`[workerd ${l.level}] ${l.message}`); },
    outboundService: async (req) => {
      outbound.push(req.url);
      return opts.outbound ? opts.outbound(req) : new Response("workerd-harness: outbound requests are disabled", { status: 503 });
    },
  }));
  await mf.ready;
  const worker = await mf.getWorker();
  return {
    mf, outbound, logs, contract,
    fetch: (p, init) => mf.dispatchFetch(new URL(p, "https://defiscoring.test").toString(), init),
    scheduled: (cron, time = Date.now()) => worker.scheduled({ cron, scheduledTime: new Date(time) }),
    d1: (b = "HEALTH_DB") => mf.getD1Database(b),
    kv: (b) => mf.getKVNamespace(b),
    dispose: () => mf.dispose(),
  };
}

// CLI: node scripts/workerd-harness.mjs serve [--site _site] [--port 8788]
// --site: a Worker-target build (SITE_TARGET=worker SITE_OUT=_site node
// scripts/build-site.mjs); a Pages build carries _worker.js, which wrangler refuses.
// Runs the migrated Worker locally for a person to click through.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  if (args[0] !== "serve") { console.log("usage: node scripts/workerd-harness.mjs serve [--site _site] [--port 8788]"); process.exit(2); }
  const wd = workdir({ siteDir: path.resolve(arg("--site", path.join(ROOT, "_site"))) });
  const b = bundle(wd);
  const rt = await start(wd, { bundleFile: b.file });
  const m = await applyMigrations(await rt.d1(), migrationFiles());
  if (m.failedAt) console.error(`migration ${m.failedAt} failed in workerd D1: ${m.error}`);
  const port = Number(arg("--port", 8788));
  const http = await import("node:http");
  http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await rt.fetch(req.url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(port, "127.0.0.1", () => console.log(`workerd: http://127.0.0.1:${port}/ (outbound disabled; ${m.applied.length} migrations applied)`));
}
