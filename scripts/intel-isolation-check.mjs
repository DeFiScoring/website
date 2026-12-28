#!/usr/bin/env node
// Isolation check and deploy preflight for the internal intelligence Worker
// (INT-003, #1071). Offline; node built-ins only; reads files, never the
// network or a Cloudflare account.
//
//   node scripts/intel-isolation-check.mjs
//       check every intelligence config the binding inventory names
//       (tools/intel/infra/wrangler*.jsonc), each against its own entry,
//       and the production wrangler.jsonc; also check that no import crosses
//       between tools/intel and worker/. Placeholders are allowed (local
//       emulation). Exit 0 when clean, 1 on any problem, 2 on a usage error.
//   node scripts/intel-isolation-check.mjs --preflight [--env intel-staging]   (no --env: intel-production)
//       the same, and refuse any UNPROVISIONED- placeholder: what a deploy
//       gate (INT-005) runs before anything is uploaded. It also refuses any
//       .env* or .dev.vars* file at the repository root or beside an intel
//       config. The production environment passes; staging is unprovisioned.
//   --config <file>      one intelligence config only
//   --inventory <file>   another binding inventory
//   --production <file>  another production config to derive the deny-list from
//   --no-imports         skip the import, module-graph and symlink checks (fixtures)
//   --account-from-env   (with --preflight) the deploy's account is the
//                        CLOUDFLARE_ACCOUNT_ID environment variable: it must be
//                        a real id that fits the account mode: in shared mode
//                        exactly the production site's; in separate mode not
//                        production's, and equal the config's account_id
//                        unless that is a placeholder. The id stays
//                        out of the repository (#1073) and is never printed.
//   -- deploy [flags]    also check the deploy command line a gate will run:
//                        only --config <this config>, --env intel-staging,
//                        --dry-run and --outdir are allowed (deployArgsProblems);
//                        the Wrangler variables that override the config
//                        without a flag must be unset (deployEnvProblems)
//
// Import isolation is checked on the resolved module graph: esbuild bundles
// the intelligence Worker's main (and the production worker/index.js) the way
// a deploy would, and every input's real path must stay on its side. Symlinks
// under tools/intel are refused, and main and the D1 migrations_dir must
// really resolve inside tools/intel.
//   --json               machine-readable output
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../tools/intel/lib/config.mjs";
import { envFiles } from "../tools/intel/lib/env-files.mjs";
import { validate, importViolations, deployArgsProblems, deployEnvProblems, inventoryWorkers, MAIN_CONFIG, ISOLATION_VERSION } from "../tools/intel/isolation.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const args = dash === -1 ? argv : argv.slice(0, dash);
const deployArgs = dash === -1 ? null : argv.slice(dash + 1);
const opt = { config: null, inventory: "tools/intel/contracts/bindings.v1.json", production: "wrangler.jsonc", preflight: false, env: null, json: false, imports: true, accountFromEnv: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const val = () => { const v = args[++i]; if (v == null || v.startsWith("--")) usage(`${a} needs a value`); return v; };
  if (a === "--config") opt.config = val();
  else if (a === "--inventory") opt.inventory = val();
  else if (a === "--production") opt.production = val();
  else if (a === "--env") opt.env = val();
  else if (a === "--preflight") opt.preflight = true;
  else if (a === "--json") opt.json = true;
  else if (a === "--no-imports") opt.imports = false;
  else if (a === "--account-from-env") opt.accountFromEnv = true;
  else usage(`unknown argument ${a}`);
}
if (opt.accountFromEnv && !opt.preflight) usage("--account-from-env needs --preflight");
function usage(msg) { console.error(`intel-isolation-check: ${msg}`); process.exit(2); }

const abs = (p) => path.resolve(root, p);
const readJsonc = (p) => {
  try { return parseJsonc(fs.readFileSync(abs(p), "utf8")); } catch (e) { usage(`cannot read ${p}: ${e.message}`); }
};
const inventory = readJsonc(opt.inventory);
const production = readJsonc(opt.production);
// A preflight and a deploy command line are about the one deployable config.
const single = opt.config ?? (opt.preflight || deployArgs ? MAIN_CONFIG : null);
const configs = (single ? [{ config: single }] : inventoryWorkers(inventory))
  .map(({ config, name }) => ({ config, name, cfg: readJsonc(config), configDir: path.relative(root, path.dirname(abs(config))).split(path.sep).join("/") }));

const problems = [];
for (const { cfg, config, name, configDir } of configs) {
  const found = validate(cfg, { inventory, production, mode: opt.preflight ? "preflight" : "config", env: opt.env, configDir, ...(opt.accountFromEnv ? { deployAccount: process.env.CLOUDFLARE_ACCOUNT_ID ?? "" } : {}) });
  // Only the processor's config is deployable (deploy.v1.json); another Worker's must not pass for it.
  if (single && (opt.preflight || deployArgs) && cfg.name !== inventory.worker.name) found.push({ code: "wrong-name", path: "name", detail: `only ${inventory.worker.name} has a deploy preflight` });
  if (name && cfg.name !== name) found.push({ code: "wrong-name", path: "name", detail: `the inventory gives this file to ${name}` });
  problems.push(...found.map((p) => (configs.length > 1 ? { ...p, path: `${config}: ${p.path}` } : p)));
}

if (deployArgs) problems.push(...deployArgsProblems(deployArgs, { inventory, configPath: single }), ...deployEnvProblems(process.env));

// What Wrangler would read beside the checked config and the checked environment.
if (opt.preflight || deployArgs) {
  try {
    for (const f of envFiles(root, inventoryWorkers(inventory).map((w) => w.config))) problems.push({ code: "env-file", path: f, detail: "Wrangler loads it, so it can override the checked config; remove it" });
  } catch (e) { problems.push({ code: "env-file", path: ".git", detail: e.message }); }
}

if (opt.imports) {
  const g = await import("../tools/intel/lib/module-graph.mjs");
  problems.push(...g.symlinkProblems({ root }));
  for (const { cfg, configDir } of configs) {
    problems.push(...g.realPathProblems(configDir, cfg.main, "main", { root }));
    for (const d of cfg.d1_databases || []) problems.push(...g.realPathProblems(configDir, d.migrations_dir, "migrations", { root }));
    const mainProblems = problems.some((p) => p.code.startsWith("main-"));
    if (!mainProblems) problems.push(...await g.intelGraphProblems(path.join(configDir, cfg.main), { root }));
  }
  problems.push(...await g.productionGraphProblems(production.main || "worker/index.js", { root }));
  const walk = (dir) => !fs.existsSync(abs(dir)) ? [] : fs.readdirSync(abs(dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return /\.(m?[jt]sx?|c[jt]s)$/.test(e.name) ? [p] : [];
  });
  const files = [...walk("tools/intel"), ...walk("worker")].map((p) => ({ path: p, source: fs.readFileSync(abs(p), "utf8") }));
  problems.push(...importViolations(files));
}

const checked = configs.map((c) => c.config).join(", ");
const result = { version: ISOLATION_VERSION, mode: opt.preflight ? "preflight" : "config", config: checked, env: opt.env, ok: problems.length === 0, problems };
if (opt.json) console.log(JSON.stringify(result, null, 2));
else {
  for (const p of problems) console.log(`✗ ${p.code}: ${p.path}: ${p.detail}`);
  console.log(problems.length
    ? `intel isolation (${result.mode}): ${problems.length} problem(s) in ${checked}`
    : `intel isolation (${result.mode}): ${checked} passes: bindings match the inventory, no production identifier, no route, cron or cross-import`);
}
process.exit(problems.length ? 1 : 0);
