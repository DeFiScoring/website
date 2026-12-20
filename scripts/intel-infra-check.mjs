#!/usr/bin/env node
// Infrastructure check for the internal intelligence system (#1073, INT-005).
//
//   node scripts/intel-infra-check.mjs [--root DIR] [--json] [--confirm-phrase [--commit SHA]]
//
// Validates the intel config tools/intel/infra/wrangler.jsonc (INT-002) and its
// migrations tools/intel/infra/migrations/ (INT-019's schema)
// against the identity contract (#1072) and the production wrangler.jsonc:
// intel-only names and bindings, no production name or id, no route or public
// subdomain, the kill switch shipped stopped (env blocks included), contiguous
// migrations whose objects carry the schema's table prefix (d1-schema.v1.json)
// and whose only triggers are abort-only guards, and a deploy contract that names an intel environment and an
// intel-only credential. Lists the placeholder ids still to be provisioned
// (not an error here; the deploy gate refuses them).
//
// --confirm-phrase prints the phrase an operator types to approve a deploy of
// the current config bytes at one commit (default: git HEAD of --root; pass
// --commit with the main commit the dispatch will run on). No network, no
// credential. Exit 0 valid, 1 not, 2 usage.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc, productionIdentifiers, checkConfig, checkMigrations, createdObjects, validateDeployContract, confirmPhrase } from "../tools/intel/lib/infra.mjs";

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
  const production = productionIdentifiers(parseJsonc(read("wrangler.jsonc")));
  const config = checkConfig(cfg, { identities, production, configPath: deploy.config });
  const dir = path.join(rootDir, deploy.migrations_dir);
  // README.md documents the folder (wrangler applies only .sql); any other
  // file is still checked as a migration, so it fails by name.
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.startsWith(".") && f !== "README.md").map((name) => ({ name, sql: read(path.join(deploy.migrations_dir, name)) })) : [];
  const prodDir = path.join(rootDir, "migrations");
  const prodFiles = fs.existsSync(prodDir) ? fs.readdirSync(prodDir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: read(path.join("migrations", name)) })) : [];
  const schema = JSON.parse(read("tools/intel/contracts/d1-schema.v1.json"));
  const migrations = checkMigrations(files, { productionObjects: createdObjects(prodFiles), tablePrefix: schema.table_prefix });
  const contract = validateDeployContract(deploy, identities);
  const extra = [];
  if (cfg.name !== deploy.worker) extra.push({ rule: "worker-name-differs-from-contract", detail: `${cfg.name} != ${deploy.worker}` });
  const scopes = new Set(Object.values(identities.identities).flatMap((i) => (i.credentials || []).map((c) => c.verifier).filter((v) => v?.store === "cloudflare-worker-secret").map((v) => v.scope)));
  for (const s of scopes) if (s !== cfg.name) extra.push({ rule: "verifier-scope-not-this-worker", detail: s });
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
  for (const d of cfg.d1_databases || []) if (path.posix.normalize(path.posix.join(path.posix.dirname(deploy.config), d.migrations_dir)) !== deploy.migrations_dir) extra.push({ rule: "migrations-dir-differs-from-contract", detail: d.migrations_dir });
  const configErrors = [...config.errors, ...contract.errors, ...extra];
  const errors = [...configErrors, ...migrations.errors];
  return { ok: errors.length === 0, errors, configErrors, migrationErrors: migrations.errors, placeholders: config.placeholders, envPlaceholders: config.envPlaceholders, resources: config.resources, migrations: migrations.count, confirm: opts.commit ? confirmPhrase(deploy.worker, configText, opts.commit) : null };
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
  if (json) console.log(JSON.stringify({ ok: r.ok, errors: r.errors, placeholders: r.placeholders, resources: r.resources, migrations: r.migrations }, null, 2));
  else {
    for (const e of r.errors) console.log(`FAIL  ${e.rule}: ${e.detail}`);
    console.log(`intel infra check: ${r.resources.length} resource(s), ${r.migrations} migration(s), ${r.errors.length} error(s)`);
    if (r.placeholders.length) console.log(`not provisioned (placeholder ids; the deploy gate refuses these): ${r.placeholders.join(", ")}`);
    if (r.envPlaceholders?.length) console.log(`env blocks not provisioned (not deployed by this workflow): ${r.envPlaceholders.join(", ")}`);
  }
  process.exit(r.ok ? 0 : 1);
}
