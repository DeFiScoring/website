#!/usr/bin/env node
// Isolation check and deploy preflight for the internal intelligence Worker
// (INT-003, #1071). Offline; node built-ins only; reads files, never the
// network or a Cloudflare account.
//
//   node scripts/intel-isolation-check.mjs
//       check tools/intel/infra/wrangler.jsonc against the binding inventory
//       and the production wrangler.jsonc; also check that no import crosses
//       between tools/intel and worker/. Placeholders are allowed (local
//       emulation). Exit 0 when clean, 1 on any problem, 2 on a usage error.
//   node scripts/intel-isolation-check.mjs --preflight [--env <name>]
//       the same, and refuse any UNPROVISIONED- placeholder: what a deploy
//       gate (INT-005) runs before anything is uploaded. Today it fails by
//       design, because nothing has been provisioned.
//   --config <file>      another intelligence config (fixtures)
//   --inventory <file>   another binding inventory
//   --production <file>  another production config to derive the deny-list from
//   --no-imports         skip the import scan (fixtures)
//   --json               machine-readable output
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../tools/intel/lib/config.mjs";
import { validate, importViolations, ISOLATION_VERSION } from "../tools/intel/isolation.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = { config: "tools/intel/infra/wrangler.jsonc", inventory: "tools/intel/contracts/bindings.v1.json", production: "wrangler.jsonc", preflight: false, env: null, json: false, imports: true };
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
  else usage(`unknown argument ${a}`);
}
function usage(msg) { console.error(`intel-isolation-check: ${msg}`); process.exit(2); }

const abs = (p) => path.resolve(root, p);
const readJsonc = (p) => {
  try { return parseJsonc(fs.readFileSync(abs(p), "utf8")); } catch (e) { usage(`cannot read ${p}: ${e.message}`); }
};
const cfg = readJsonc(opt.config);
const inventory = readJsonc(opt.inventory);
const production = readJsonc(opt.production);
const configDir = path.relative(root, path.dirname(abs(opt.config))).split(path.sep).join("/");

const problems = validate(cfg, { inventory, production, mode: opt.preflight ? "preflight" : "config", env: opt.env, configDir });

if (opt.imports) {
  const walk = (dir) => !fs.existsSync(abs(dir)) ? [] : fs.readdirSync(abs(dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return /\.(m?js|cjs)$/.test(e.name) ? [p] : [];
  });
  const files = [...walk("tools/intel"), ...walk("worker")].map((p) => ({ path: p, source: fs.readFileSync(abs(p), "utf8") }));
  problems.push(...importViolations(files));
}

const result = { version: ISOLATION_VERSION, mode: opt.preflight ? "preflight" : "config", config: opt.config, env: opt.env, ok: problems.length === 0, problems };
if (opt.json) console.log(JSON.stringify(result, null, 2));
else {
  for (const p of problems) console.log(`✗ ${p.code}: ${p.path}: ${p.detail}`);
  console.log(problems.length
    ? `intel isolation (${result.mode}): ${problems.length} problem(s) in ${opt.config}`
    : `intel isolation (${result.mode}): ${opt.config} passes: bindings match the inventory, no production identifier, no route, cron or cross-import`);
}
process.exit(problems.length ? 1 : 0);
