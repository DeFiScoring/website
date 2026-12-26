#!/usr/bin/env node
// Infrastructure check for the internal intelligence system (#1073, INT-005).
//
//   node scripts/intel-infra-check.mjs [--root DIR] [--json] [--confirm-phrase [--commit SHA]]
//
// Validates the deployable intelligence config, tools/intel/infra/wrangler.jsonc,
// and every other config the inventory names (which no deploy path accepts) with
// INT-003 (tools/intel/isolation.mjs) against the INT-002 binding inventory and
// the production wrangler.jsonc (intel-only names, bindings and ids, no
// production name or id, no route, cron or public URL); the canonical schema
// migrations in tools/intel/infra/migrations/ (contiguous, ei_-only, abort-only
// triggers); and a deploy contract that pins those paths, the five provisioned
// resources and an intel-only credential. Reports, without failing, what the
// deploy gate still refuses: placeholders (INT-003 preflight) and resources
// outside the provisioned allowlist.
//
// --confirm-phrase prints the phrase an operator types to approve a deploy of
// the current config bytes at one commit (default: git HEAD of --root; pass
// --commit with the main commit the dispatch will run on). No network, no
// credential. Exit 0 valid, 1 not, 2 usage.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc, checkMigrations, createdObjects, validateDeployContract, confirmPhrase, checkProvisioned, INTEL_DEPLOY_ARGV, INTEL_TABLE_PREFIX } from "../tools/intel/lib/infra.mjs";
import { validate, deployArgsProblems, inventoryWorkers } from "../tools/intel/isolation.mjs";

const args = process.argv.slice(2);
let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let json = false, phrase = false, commit = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--root" && args[i + 1]) root = path.resolve(args[++i]);
  else if (args[i] === "--json") json = true;
  else if (args[i] === "--confirm-phrase") phrase = true;
  else if (args[i] === "--commit" && args[i + 1]) commit = args[++i];
  else { console.error("usage: intel-infra-check.mjs [--root DIR] [--json] [--confirm-phrase [--commit SHA]]"); process.exit(2); }
}

export function runCheck(rootDir, opts = {}) {
  const read = (rel) => fs.readFileSync(path.join(rootDir, rel), "utf8");
  const identities = JSON.parse(read("tools/intel/contracts/identities.v1.json"));
  const deploy = JSON.parse(read("tools/intel/infra/deploy.v1.json"));
  const configText = read(deploy.config);
  const cfg = parseJsonc(configText);
  const inventory = parseJsonc(read(deploy.inventory));
  const productionCfg = parseJsonc(read("wrangler.jsonc"));
  const configDir = path.posix.dirname(deploy.config);
  const asRule = (p) => ({ rule: p.code, detail: `${p.path}: ${p.detail}` });
  const config = validate(cfg, { inventory, production: productionCfg, mode: "config", configDir }).map(asRule);
  const preflight = validate(cfg, { inventory, production: productionCfg, mode: "preflight", configDir });
  const placeholders = preflight.filter((p) => p.code === "placeholder").map((p) => p.path);
  const preflightOther = preflight.filter((p) => p.code !== "placeholder").map(asRule);
  const provisioned = checkProvisioned(cfg);
  const deployArgs = deployArgsProblems(INTEL_DEPLOY_ARGV, { inventory, configPath: deploy.config }).map(asRule);
  const d1schema = JSON.parse(read("tools/intel/contracts/d1-schema.v1.json"));
  const dir = path.join(rootDir, deploy.migrations_dir);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: read(path.join(deploy.migrations_dir, name)) })) : [];
  const prodDir = path.join(rootDir, "migrations");
  const prodFiles = fs.existsSync(prodDir) ? fs.readdirSync(prodDir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: read(path.join("migrations", name)) })) : [];
  const migrations = checkMigrations(files, { productionObjects: createdObjects(prodFiles), prefix: d1schema.table_prefix || INTEL_TABLE_PREFIX });
  const contract = validateDeployContract(deploy, identities);
  const extra = [];
  if (cfg.name !== deploy.worker) extra.push({ rule: "worker-name-differs-from-contract", detail: `${cfg.name} != ${deploy.worker}` });
  // Which Worker holds which verifier. Moving one changes who can check, and so who can be fooled.
  const HOLDS = { collector: ["intel-ingest", "intel-engine"], reviewer: ["intel-engine"], sync: ["intel-release"] };
  for (const [role, i] of Object.entries(identities.identities)) for (const c of i.credentials || []) {
    if (c.verifier?.store !== "cloudflare-worker-secret") continue;
    const at = [c.verifier.scope, c.verifier.also].filter(Boolean);
    if (at.join() !== (HOLDS[role] || []).join()) extra.push({ rule: "verifier-on-wrong-worker", detail: `${role} ${c.verifier.name}: ${at.join(", ")}` });
  }
  const scopes = new Set(Object.values(identities.identities).flatMap((i) => (i.credentials || []).map((c) => c.verifier).filter((v) => v?.store === "cloudflare-worker-secret").flatMap((v) => [v.scope, v.also].filter(Boolean))));
  const workers = inventoryWorkers(inventory);
  const known = [...workers.map((w) => w.name), ...Object.keys(inventory.planned_workers || {})];
  for (const s of scopes) if (!known.includes(s)) extra.push({ rule: "verifier-scope-not-a-worker", detail: s });
  for (const w of workers.filter((x) => x.config !== deploy.config)) {
    const other = parseJsonc(read(w.config));
    if (other.name !== w.name) extra.push({ rule: "worker-name-differs-from-inventory", detail: `${w.config}: ${other.name}` });
    for (const p of validate(other, { inventory, production: productionCfg, mode: "preflight", configDir: path.posix.dirname(w.config) })) extra.push({ rule: p.code, detail: `${w.config}: ${p.path}: ${p.detail}` });
  }
  // Path checks are lexical, so a symlink could point a checked path outside
  // tools/intel (at production code or migrations): none is allowed there.
  const walk = (rel) => fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = `${rel}/${e.name}`;
    if (e.isSymbolicLink()) return [r];
    return e.isDirectory() ? walk(r) : [];
  });
  for (const link of fs.existsSync(path.join(rootDir, "tools/intel")) ? walk("tools/intel") : []) extra.push({ rule: "symlink-in-intel", detail: link });
  // wrangler reads .env and .dev.vars beside the config; none may exist there.
  for (const f of [".env", ".dev.vars"]) if (fs.existsSync(path.join(rootDir, path.dirname(deploy.config), f))) extra.push({ rule: "env-file-beside-config", detail: f });
  const d1s = [cfg, ...Object.values(cfg.env || {})].flatMap((c) => c?.d1_databases || []);
  for (const d of d1s) if (path.posix.normalize(path.posix.join(configDir, String(d.migrations_dir))) !== deploy.migrations_dir) extra.push({ rule: "migrations-dir-differs-from-contract", detail: d.migrations_dir });
  if (d1schema.migrations_dir !== deploy.migrations_dir) extra.push({ rule: "migrations-dir-differs-from-schema-contract", detail: d1schema.migrations_dir });
  // Only the inventory's wrangler configs, and one migrations directory.
  const configs = walkFiles(rootDir, "tools/intel").filter((f) => /(^|\/)wrangler[^/]*\.(jsonc?|toml)$/.test(f));
  for (const f of configs) if (!workers.some((w) => w.config === f)) extra.push({ rule: "second-intel-config", detail: f });
  const sqlDirs = [...new Set(walkFiles(rootDir, "tools/intel").filter((f) => f.endsWith(".sql")).map((f) => path.posix.dirname(f)))];
  for (const d of sqlDirs) if (d !== deploy.migrations_dir && !d.startsWith("tools/intel/fixtures/")) extra.push({ rule: "second-migrations-dir", detail: d });
  const configErrors = [...config, ...preflightOther, ...contract.errors, ...deployArgs, ...extra];
  const errors = [...configErrors, ...migrations.errors];
  const resources = [...(cfg.d1_databases || []).map((d) => d.database_name), ...(cfg.r2_buckets || []).map((b) => b.bucket_name), ...(cfg.queues?.producers || []).map((p) => p.queue), ...(cfg.queues?.consumers || []).flatMap((c) => [c.queue, c.dead_letter_queue])].filter(Boolean);
  return { ok: errors.length === 0, errors, configErrors, migrationErrors: migrations.errors, placeholders, provisioned, deployArgsOk: deployArgs.length === 0, resources: [...new Set(resources)], migrations: migrations.count, confirm: opts.commit ? confirmPhrase(deploy.worker, configText, opts.commit) : null };
}

function walkFiles(rootDir, rel) {
  const abs = path.join(rootDir, rel);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) return walkFiles(rootDir, r);
    return e.isFile() ? [r] : [];
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let r;
  if (phrase && !commit) {
    const g = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
    commit = g.status === 0 ? g.stdout.trim() : null;
  }
  if (phrase && !/^[0-9a-f]{40}$/.test(commit || "")) { console.error("intel infra check: --confirm-phrase needs the full 40-character commit SHA being deployed (--commit SHA)"); process.exit(2); }
  try { r = runCheck(root, { commit }); } catch (e) { console.error(`intel infra check: cannot read the intel infrastructure files: ${e.message}`); process.exit(1); }
  if (phrase) { console.log(r.confirm); process.exit(r.ok ? 0 : 1); }
  if (json) console.log(JSON.stringify({ ok: r.ok, errors: r.errors, placeholders: r.placeholders, provisioned: r.provisioned, resources: r.resources, migrations: r.migrations }, null, 2));
  else {
    for (const e of r.errors) console.log(`FAIL  ${e.rule}: ${e.detail}`);
    console.log(`intel infra check: ${r.resources.length} resource(s), ${r.migrations} migration(s), ${r.errors.length} error(s)`);
    if (r.placeholders.length) console.log(`not provisioned (placeholders; the deploy gate refuses these): ${r.placeholders.join(", ")}`);
    if (!r.provisioned.ok) console.log(`outside the provisioned allowlist (the deploy gate refuses these): ${r.provisioned.problems.map((p) => `${p.rule} ${p.detail}`).join("; ")}`);
  }
  process.exit(r.ok ? 0 : 1);
}
