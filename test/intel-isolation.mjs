// INT-003 (#1071): environment isolation and binding allowlists for the
// internal intelligence Worker. Drives tools/intel/isolation.mjs with the
// fixtures in test/fixtures/intel-isolation/cases.json (production values
// resolved at test time from wrangler.jsonc, never copied), checks the real
// tree, and runs the CLI and its preflight mode. Implements the negative
// isolation tests NT-T13-a..c, NT-T14-a and NT-T15-a specified by INT-001.
//
// Offline; node built-ins only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { INGEST_CONFIG_PATH, parseJsonc, readConfig, readBindings } from "../tools/intel/lib/config.mjs";
import { validate, importViolations, productionDenyList, deployArgsProblems, deployEnvProblems, inventoryProblems, inventoryForWorker, inventoryWorkers, DEPLOY_ENV_OVERRIDES } from "../tools/intel/isolation.mjs";
import { intelGraphProblems, productionGraphProblems, symlinkProblems, realPathProblems } from "../tools/intel/lib/module-graph.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail != null ? `\n        ${JSON.stringify(detail)}` : ""}`);
}
const clone = (o) => JSON.parse(JSON.stringify(o));

const baseCfg = readConfig();
const baseInv = readBindings();
const production = parseJsonc(read("wrangler.jsonc"));
const fx = JSON.parse(read("test/fixtures/intel-isolation/cases.json"));

// ---------------------------------------------------------------- $PROD tokens
const P = {
  account: production.account_id,
  name: production.name,
  kv0: production.kv_namespaces?.[0]?.id,
  d1_id: production.d1_databases?.[0]?.database_id,
  d1_name: production.d1_databases?.[0]?.database_name,
  route0: production.routes?.[0]?.pattern,
  zone0: production.routes?.[0]?.zone_name,
};
check("production wrangler.jsonc yields every $PROD token the fixtures use", Object.values(P).every((v) => typeof v === "string" && v.length > 0), Object.keys(P).filter((k) => !P[k]));
const TOKEN = /\$PROD:([a-z0-9_]+)(?::(upper|nodash))?/g;
const sub = (str) => str.replace(TOKEN, (_, k, form) => {
  const v = P[k];
  if (v == null) throw new Error(`unknown token $PROD:${k}`);
  return form === "upper" ? v.toUpperCase() : form === "nodash" ? v.replace(/-/g, "") : v;
});
// $PROD tokens are resolved anywhere in a string, and in object keys.
const resolve = (v) => {
  if (typeof v === "string") return sub(v);
  if (Array.isArray(v)) return v.map(resolve);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [sub(k), resolve(x)]));
  return v;
};
const fxText = read("test/fixtures/intel-isolation/cases.json");
const tokenIn = (text, v) => new RegExp(`(^|[^A-Za-z0-9_-])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_-]|$)`).test(text);
check("the fixtures copy no production value (all come from $PROD tokens)", Object.values(P).every((v) => !tokenIn(fxText, v)), Object.keys(P).filter((k) => tokenIn(fxText, P[k])));

function apply(obj, ops = []) {
  for (const o of ops) {
    const keys = o.path.split(".");
    const last = keys.pop();
    let t = obj;
    for (const k of keys) { if (t[k] == null) t[k] = {}; t = t[k]; }
    const value = resolve(o.value);
    if (o.op === "set") t[last] = value;
    else if (o.op === "delete") { if (Array.isArray(t)) t.splice(Number(last), 1); else delete t[last]; }
    else if (o.op === "push") (t[last] ||= []).push(value);
    else throw new Error(`unknown op ${o.op}`);
  }
  return obj;
}

// ---------------------------------------------------------------- fixture cases
console.log("fixture cases");
const groups = {};
for (const c of fx.cases) {
  const cfg = clone(baseCfg), inv = clone(baseInv);
  if (c.provisioned) {
    if (inv.account.mode === "separate") cfg.account_id = inv.account.account_id = fx.provisioned.account_id;
    cfg.d1_databases[0].database_id = inv.bindings.find((b) => b.type === "d1").id = fx.provisioned.d1_id;
  }
  apply(cfg, c.ops);
  apply(inv, c.inventory_ops);
  const problems = validate(cfg, { inventory: inv, production, mode: c.mode || "config", env: c.env ?? null });
  const codes = [...new Set(problems.map((p) => p.code))].sort();
  if (c.ok) {
    check(`accepts: ${c.name}`, problems.length === 0, problems);
  } else {
    const missing = c.expect.filter((e) => !codes.includes(e));
    check(`rejects: ${c.name} → ${c.expect.join(", ")}`, problems.length > 0 && missing.length === 0, { missing, codes });
    (groups[c.group] ||= []).push(c.name);
  }
}
for (const [g, min] of [["wrong account", 4], ["production ids", 5], ["unexpected bindings", 6], ["routes and environments", 6], ["environment resources", 6], ["preflight", 2]]) {
  check(`#1071 acceptance: at least ${min} negative fixtures for "${g}" (${(groups[g] || []).length})`, (groups[g] || []).length >= min);
}

// ---------------------------------------------------------------- deny-list
console.log("production deny-list");
const deny = productionDenyList(production);
const denyVals = deny.map((d) => d.value);
check("the deny-list holds the production account, name, every KV id, the D1 id and name, and each route host",
  [P.account, P.name, ...(production.kv_namespaces || []).map((k) => k.id), P.d1_id, P.d1_name, ...(production.routes || []).map((r) => r.pattern.split("/")[0])].every((v) => denyVals.includes(v)));
check("the deny-list is read at check time: a different production config yields a different list",
  productionDenyList({ ...production, account_id: "ffffffffffffffffffffffffffffffff" }).some((d) => d.value === "ffffffffffffffffffffffffffffffff"));
check("env blocks of the production config are denied too",
  productionDenyList({ env: { staging: { d1_databases: [{ binding: "X", database_id: "11111111-1111-4111-8111-111111111111", database_name: "staging-db" }] } } }).some((d) => d.value === "staging-db"));

// ---------------------------------------------------------------- imports (T15)
console.log("imports between tools/intel and worker/");
const vio = (files) => importViolations(files).map((v) => v.code);
check("NT-T15-a: tools/intel importing ../../worker/lib/x.js is refused",
  vio([{ path: "tools/intel/worker/a.js", source: "import { x } from '../../../worker/lib/x.js';" }]).includes("cross-import"));
check("NT-T15-a: a dynamic import of worker/ from tools/intel is refused",
  vio([{ path: "tools/intel/lib/b.mjs", source: "const m = await import(\"../../../worker/index.js\");" }]).includes("cross-import"));
check("NT-T15-a: worker/ importing tools/intel is refused",
  vio([{ path: "worker/handlers/c.js", source: "export { y } from '../../tools/intel/isolation.mjs';" }]).includes("cross-import"));
check("NT-T15-a: a template-literal dynamic import of worker/ is refused by the fast scan too",
  vio([{ path: "tools/intel/worker/g.js", source: "const m = await import(`../../../worker/index.js`);" }]).includes("cross-import"));
check("intelligence CI tooling may import repository helpers (the Worker is held to tools/intel by the module graph)",
  vio([{ path: "tools/intel/ci/d.mjs", source: "import { x } from '../../../test/lib/run-summary.mjs';" }]).length === 0);
check("allowed: node built-ins, bare packages and imports inside tools/intel",
  vio([{ path: "tools/intel/lib/e.mjs", source: "import fs from 'node:fs';\nimport { a } from './config.mjs';\nimport { b } from '../isolation.mjs';" }]).length === 0);
check("a commented-out import is not an import",
  vio([{ path: "tools/intel/lib/f.mjs", source: "// import x from '../../../worker/index.js';\n/* import y from '../../../worker/z.js' */" }]).length === 0);
const walk = (dir) => !fs.existsSync(path.join(root, dir)) ? [] : fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.(m?js|cjs)$/.test(e.name) ? [`${dir}/${e.name}`] : []);
const treeFiles = [...walk("tools/intel"), ...walk("worker")].map((p) => ({ path: p, source: read(p) }));
const treeVio = importViolations(treeFiles);
check(`the real tree: no import crosses between tools/intel and worker/ (${treeFiles.length} files)`, treeFiles.length > 10 && treeVio.length === 0, treeVio);

// ---------------------------------------------------------------- the committed config
console.log("committed config");
const real = validate(baseCfg, { inventory: baseInv, production });
check("NT-T13 baseline: tools/intel/infra/wrangler.jsonc passes in config mode", real.length === 0, real);
const pre = validate(baseCfg, { inventory: baseInv, production, mode: "preflight" });
check("preflight: the committed top level passes (shared account, so no account_id; the D1 id is the provisioned one)", pre.length === 0, pre);
const preStaging = validate(baseCfg, { inventory: baseInv, production, mode: "preflight", env: "intel-staging" });
check("preflight --env intel-staging refuses the committed config, and only for its placeholders (staging is not provisioned)", preStaging.length > 0 && preStaging.every((p) => p.code === "placeholder"), preStaging);
{
  // Staging provisioned (synthetic ids), production still UNPROVISIONED.
  const cfg = clone(baseCfg), inv = clone(baseInv);
  if (inv.account.mode === "separate") cfg.account_id = inv.account.account_id = fx.provisioned.account_id;
  cfg.env["intel-staging"].d1_databases[0].database_id = inv.environment_resources["intel-staging"].ids["intel-metadata-db"] = fx.provisioned.d1_id;
  const st = validate(cfg, { inventory: inv, production, mode: "preflight", env: "intel-staging" });
  check("preflight --env intel-staging passes once staging is provisioned, while production is still unprovisioned", st.length === 0, st);
  const pr = validate(cfg, { inventory: inv, production, mode: "preflight" });
  check("…and the intel-production preflight of that same config refuses nothing more than the top level's placeholders",
    pr.every((p) => p.code === "placeholder" && !p.path.startsWith("env.")), pr);
  const unprovisionedProd = clone(cfg), unprovisionedInv = clone(inv);
  unprovisionedProd.d1_databases[0].database_id = unprovisionedInv.bindings.find((b) => b.type === "d1").id = "UNPROVISIONED-d1-intel-metadata-db";
  const pr2 = validate(unprovisionedProd, { inventory: unprovisionedInv, production, mode: "preflight" });
  check("…and a placeholder production D1 id is still refused by the intel-production preflight",
    pr2.length === 1 && pr2[0].code === "placeholder" && pr2[0].path === "d1_databases[0].database_id", pr2);
  const placeholderStaging = validate(baseCfg, { inventory: baseInv, production, mode: "preflight", env: "intel-staging" });
  check("preflight --env intel-staging refuses the staging block's own placeholder", placeholderStaging.some((p) => p.path === "env.intel-staging.d1_databases[0].database_id"), placeholderStaging);
}

// ---------------------------------------------------------------- CLI
console.log("CLI");
const cli = (...a) => spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", ...a], { cwd: root, encoding: "utf8" });
const ok = cli();
check("CLI: the committed config → exit 0", ok.status === 0 && /passes/.test(ok.stdout), ok.stdout + ok.stderr);
const pf = cli("--preflight", "--env", "intel-staging", "--json");
const pfj = JSON.parse(pf.stdout || "{}");
check("CLI --preflight --env intel-staging: exit 1, every problem is a placeholder", pf.status === 1 && pfj.mode === "preflight" && pfj.problems.length > 0 && pfj.problems.every((p) => p.code === "placeholder"), pf.stdout);
const pfTop = cli("--preflight", "--json");
check("CLI --preflight (top level): exit 0 in shared-account mode", pfTop.status === 0, pfTop.stdout);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-isolation-"));
try {
  const bad = clone(baseCfg); bad.account_id = P.account;
  const badPath = path.join(tmp, "wrangler.jsonc");
  fs.writeFileSync(badPath, JSON.stringify(bad));
  const r = cli("--config", badPath, "--no-imports", "--json");
  const j = JSON.parse(r.stdout || "{}");
  check("NT-T13-a via CLI: a config with the production account → exit 1, production-id and wrong-account", r.status === 1 && ["production-id", "wrong-account"].every((c) => j.problems.some((p) => p.code === c)), r.stdout);
  check("CLI output never prints the production value it found", !r.stdout.includes(P.account));
  const e = cli("--env", "production");
  check("CLI --env production → exit 1, unknown-environment", e.status === 1 && /unknown-environment/.test(e.stdout));
  const d = cli("--no-imports", "--", "deploy", "--config", "tools/intel/infra/wrangler.jsonc", "--route", "x.example/*");
  check("CLI `-- deploy … --route …` → exit 1, deploy-flag", d.status === 1 && /deploy-flag: --route/.test(d.stdout), d.stdout);
  const u = cli("--bogus");
  check("CLI: an unknown argument is a usage error (exit 2), not a pass", u.status === 2);
  const m = cli("--config", path.join(tmp, "missing.jsonc"));
  check("CLI: a missing config is a usage error (exit 2), not a pass", m.status === 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- resolved module graph
// Independent review of #1071, finding 1: each bypass of a regex scan is
// rebuilt in a throw-away root (a copy of tools/intel, a stand-in worker/,
// node_modules linked) and must be caught by the graph, symlink or real-path
// check. Finding 3 (migrations_dir symlink) likewise.
console.log("resolved module graph (review bypasses)");
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "intel-graph-"));
  try {
    fs.cpSync(path.join(root, "tools", "intel"), path.join(tmpRoot, "tools", "intel"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "worker"));
    fs.writeFileSync(path.join(tmpRoot, "worker", "index.js"), "export const prod = 'production worker';\nexport default { fetch() { return new Response(prod); } };\n");
    fs.symlinkSync(path.join(root, "node_modules"), path.join(tmpRoot, "node_modules"));
    const R = { root: tmpRoot };
    const entry = "tools/intel/worker/index.js";
    const mainFile = path.join(tmpRoot, entry);
    const original = fs.readFileSync(mainFile, "utf8");
    const codes = (ps) => [...new Set(ps.map((x) => x.code))];

    check("baseline: the intelligence Worker bundles only tools/intel; production bundles nothing from it; no symlink",
      (await intelGraphProblems(entry, R)).length === 0 && (await productionGraphProblems("worker/index.js", R)).length === 0 && symlinkProblems(R).length === 0);

    fs.writeFileSync(mainFile, original + "\nexport const m = () => import(`../../../worker/index.js`);\n");
    check("bypass a: a template-literal dynamic import of worker/ is caught by the graph", codes(await intelGraphProblems(entry, R)).includes("cross-import"));

    fs.writeFileSync(mainFile, original + '\nconst a = "/*"; import * as P from "../../../worker/index.js"; const b = "*/";\nexport const p = [a, b, P];\n');
    check("bypass b: an import hidden between comment markers inside strings is caught by the graph", codes(await intelGraphProblems(entry, R)).includes("cross-import"));

    fs.writeFileSync(path.join(tmpRoot, "tools/intel/worker/bridge.ts"), 'export * from "../../../worker/index.js";\n');
    fs.writeFileSync(mainFile, original + '\nexport * from "./bridge.ts";\n');
    check("bypass c: a .ts bridge re-exporting worker/ is caught by the graph", codes(await intelGraphProblems(entry, R)).includes("cross-import"));
    fs.rmSync(path.join(tmpRoot, "tools/intel/worker/bridge.ts"));
    fs.writeFileSync(mainFile, original);

    fs.symlinkSync("../../../worker/index.js", path.join(tmpRoot, "tools/intel/worker/prod.js"));
    const dProblems = [...symlinkProblems(R), ...realPathProblems("tools/intel/infra", "../worker/prod.js", "main", R), ...await intelGraphProblems("tools/intel/worker/prod.js", R)];
    check("bypass d: main pointed at a symlink into worker/ → symlink, main-outside-intel and cross-import", ["symlink", "main-outside-intel", "cross-import"].every((c) => codes(dProblems).includes(c)), codes(dProblems));
    fs.rmSync(path.join(tmpRoot, "tools/intel/worker/prod.js"));

    fs.mkdirSync(path.join(tmpRoot, "migrations"));
    fs.rmSync(path.join(tmpRoot, "tools/intel/infra/migrations"), { recursive: true });
    fs.symlinkSync("../../../migrations", path.join(tmpRoot, "tools/intel/infra/migrations"));
    const mProblems = [...symlinkProblems(R), ...realPathProblems("tools/intel/infra", "migrations", "migrations", R)];
    check("review finding 3: migrations_dir replaced by a symlink to the root migrations/ → symlink and migrations-outside-intel", ["symlink", "migrations-outside-intel"].every((c) => codes(mProblems).includes(c)), codes(mProblems));

    fs.writeFileSync(path.join(tmpRoot, "worker", "index.js"), 'import { BINDINGS } from "../tools/intel/worker/index.js";\nexport default { fetch() { return new Response(JSON.stringify(BINDINGS)); } };\n');
    check("the reverse: the production Worker bundling tools/intel is caught", codes(await productionGraphProblems("worker/index.js", R)).includes("cross-import"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
const realGraph = [...symlinkProblems({ root }), ...await intelGraphProblems("tools/intel/worker/index.js", { root }), ...await productionGraphProblems("worker/index.js", { root })];
check("the real tree: resolved graphs stay on their side and tools/intel holds no symlink", realGraph.length === 0, realGraph);

// ---------------------------------------------------------------- deploy command line
console.log("deploy command line (review finding 2)");
const dap = (s) => [...new Set(deployArgsProblems(s.split(" "), { inventory: baseInv }).map((p) => p.code))];
check("NT-T14-b: the fixed command `wrangler deploy --config <intel config> --env <allowlisted>` is accepted",
  dap(`wrangler deploy --config tools/intel/infra/wrangler.jsonc --env ${baseInv.environments[1]}`).length === 0 && dap("wrangler deploy --config tools/intel/infra/wrangler.jsonc").length === 0 && dap("deploy -c tools/intel/infra/wrangler.jsonc --dry-run --outdir /tmp/x").length === 0);
for (const extra of ["--name defiscoring", "--route defiscoring.com/*", "--routes a.example/*", "--domain intel.example.org", "--triggers */5_*_*_*_*", "--schedule */5_*_*_*_*", "--var A:1", "--keep-vars", "--compatibility-date 2020-01-01", "--name=other"]) {
  check(`NT-T14-b: a deploy with ${extra.split(" ")[0].split("=")[0]} is refused`, dap(`wrangler deploy --config tools/intel/infra/wrangler.jsonc ${extra}`).includes("deploy-flag"));
}
check("a deploy of another config, an unallowlisted --env, or no --config is refused",
  dap("deploy --config wrangler.jsonc").includes("deploy-flag") && dap("deploy --config tools/intel/infra/wrangler.jsonc --env production").includes("deploy-flag") && dap("deploy").includes("deploy-flag"));
check("deploying intel-production with --env is refused (the top level is deployed without --env)",
  dap(`deploy --config tools/intel/infra/wrangler.jsonc --env ${baseInv.environments[0]}`).includes("deploy-flag"));
check("only `wrangler deploy` is allowed (versions upload and every other subcommand are refused)", dap("wrangler versions upload --config tools/intel/infra/wrangler.jsonc").includes("deploy-command"));

// ---------------------------------------------------------------- deploy environment
// Wrangler variables that change the deploy without a flag (INT-005 review,
// low finding), and the deploy account taken from the deploy environment so
// the id stays out of this public repository (#1073).
console.log("deploy environment");
check("no Wrangler override variable set → no deploy-env problem (empty counts as unset)",
  deployEnvProblems({}).length === 0 && deployEnvProblems({ CLOUDFLARE_ENV: "", PATH: "/usr/bin" }).length === 0);
for (const k of DEPLOY_ENV_OVERRIDES) check(`a deploy with ${k} set is refused (deploy-env)`, deployEnvProblems({ [k]: "x" }).some((p) => p.code === "deploy-env" && p.path === k));
const OTHER_ACCOUNT = "ab".repeat(16);
const acctPre = (cfg, deployAccount, inv = baseInv) => validate(cfg, { inventory: inv, production, mode: "preflight", deployAccount });
const acctCodes = (r) => r.filter((p) => p.path === "account_id").map((p) => p.code);
// Separate-account mode, kept for a later decision: the config and inventory
// hold the placeholder and the deploy account comes from the environment.
const sepInv = clone(baseInv);
sepInv.account = { mode: "separate", account_id: "UNPROVISIONED-intel-account", decision: "decided 2026-12-19 by the designated owner: separate account (option A)" };
const sepCfg = { ...clone(baseCfg), account_id: "UNPROVISIONED-intel-account" };
check("separate mode: with a separate deploy account the placeholder account_id is resolved from it, not refused",
  acctCodes(acctPre(sepCfg, OTHER_ACCOUNT, sepInv)).length === 0 && acctCodes(acctPre(sepCfg, undefined, sepInv)).includes("placeholder"), acctPre(sepCfg, OTHER_ACCOUNT, sepInv));
check("separate mode: the production account as the deploy account is refused (deploy-account), any letter case",
  acctCodes(acctPre(sepCfg, P.account, sepInv)).includes("deploy-account") && acctCodes(acctPre(sepCfg, P.account.toUpperCase(), sepInv)).includes("deploy-account"));
check("separate mode: a missing or malformed deploy account is refused",
  ["", "xyz", "ab".repeat(15), `${OTHER_ACCOUNT}0`, `UNPROVISIONED-intel-account`].every((a) => acctCodes(acctPre(sepCfg, a, sepInv)).includes("deploy-account")));
{
  const recorded = clone(sepCfg), inv = clone(sepInv);
  recorded.account_id = inv.account.account_id = "cd".repeat(16);
  check("separate mode: with a recorded account_id, the deploy account must equal it",
    acctCodes(acctPre(recorded, "cd".repeat(16), inv)).length === 0 && acctCodes(acctPre(recorded, OTHER_ACCOUNT, inv)).includes("deploy-account"));
}
// Shared-account mode (the shipped inventory, owner decision 2026-12-22).
check("shared mode: the production account as the deploy account passes, any letter case",
  acctCodes(acctPre(baseCfg, P.account)).length === 0 && acctCodes(acctPre(baseCfg, P.account.toUpperCase())).length === 0, acctPre(baseCfg, P.account));
check("shared mode: any other well-formed deploy account is refused (deploy-account)", acctCodes(acctPre(baseCfg, OTHER_ACCOUNT)).includes("deploy-account"));
check("shared mode: a missing, malformed or padded deploy account is refused",
  ["", "xyz", `${P.account}0`, ` ${P.account}`, P.account.slice(1), "UNPROVISIONED-intel-account"].every((a) => acctCodes(acctPre(baseCfg, a)).includes("deploy-account")));
check("shared mode: an account_id in the config is refused even when it is the deploy account",
  acctCodes(acctPre({ ...clone(baseCfg), account_id: P.account }, P.account)).includes("wrong-account"));
check("shared mode: an unreadable production account refuses the deploy account",
  acctCodes(validate(baseCfg, { inventory: baseInv, production: { ...production, account_id: undefined }, mode: "preflight", deployAccount: P.account })).includes("deploy-account"));
check("a deploy account is for the preflight only",
  (() => { try { validate(baseCfg, { inventory: baseInv, production, deployAccount: OTHER_ACCOUNT }); return false; } catch { return true; } })());
{
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: P.account };
  delete env.CLOUDFLARE_ENV;
  const run = (...a) => spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", ...a], { cwd: root, encoding: "utf8", env });
  const r = run("--preflight", "--account-from-env", "--json", "--", "deploy", "--config", "tools/intel/infra/wrangler.jsonc");
  const j = JSON.parse(r.stdout || "{}");
  check("CLI --preflight --account-from-env with the production (shared) account: exit 0, and the id is never printed",
    r.status === 0 && !(j.problems || []).some((p) => p.path === "account_id") && !r.stdout.includes(P.account) && !r.stderr.includes(P.account), r.stdout);
  const other = spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", "--preflight", "--account-from-env", "--json"], { cwd: root, encoding: "utf8", env: { ...env, CLOUDFLARE_ACCOUNT_ID: OTHER_ACCOUNT } });
  check("CLI --account-from-env with another account → exit 1, deploy-account, neither value printed",
    other.status === 1 && JSON.parse(other.stdout || "{}").problems?.some((p) => p.code === "deploy-account") && ![P.account, OTHER_ACCOUNT].some((v) => other.stdout.includes(v)));
  const ov = spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", "--no-imports", "--json", "--", "deploy", "--config", "tools/intel/infra/wrangler.jsonc"], { cwd: root, encoding: "utf8", env: { ...env, WRANGLER_CI_OVERRIDE_NAME: "defiscoring" } });
  for (const name of ["CLOUDFLARE_ENV", "WRANGLER_BUILD_CONDITIONS", "WRANGLER_BUILD_PLATFORM"]) {
    const o = spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", "--no-imports", "--json", "--", "deploy", "--config", "tools/intel/infra/wrangler.jsonc"], { cwd: root, encoding: "utf8", env: { ...env, [name]: "intel-staging" } });
    check(`CLI -- deploy with ${name} set → exit 1, deploy-env`, o.status === 1 && JSON.parse(o.stdout || "{}").problems?.some((p) => p.code === "deploy-env" && p.path === name), o.stdout);
  }
  check("CLI -- deploy with WRANGLER_CI_OVERRIDE_NAME set → exit 1, deploy-env", ov.status === 1 && JSON.parse(ov.stdout || "{}").problems?.some((p) => p.code === "deploy-env"), ov.stdout);
  check("CLI --account-from-env without --preflight is a usage error (exit 2)", run("--account-from-env").status === 2);
}

// ---------------------------------------------------------------- environment files
console.log("environment files Wrangler would load");
{
  // The preflight in a copy of the tree, first without git, then as a repository.
  const t = fs.mkdtempSync(path.join(os.tmpdir(), "intel-env-"));
  const CFG = "tools/intel/infra/wrangler.jsonc";
  const git = (...a) => spawnSync("git", ["-C", t, ...a], { encoding: "utf8" });
  const preflight = () => {
    const r = spawnSync(process.execPath, [path.join(t, "scripts/intel-isolation-check.mjs"), "--preflight", "--no-imports", "--json", "--", "deploy", "--config", CFG], { cwd: t, encoding: "utf8", env: { PATH: process.env.PATH } });
    let j; try { j = JSON.parse(r.stdout); } catch { j = { problems: [{ code: "crash", path: r.stderr }] }; }
    return { status: r.status, files: j.problems.filter((p) => p.code === "env-file").map((p) => p.path), codes: j.problems.map((p) => p.code) };
  };
  const refuses = (f) => { const r = preflight(); return (r.status === 1 && r.files.includes(f)) || JSON.stringify(r); };
  try {
    for (const rel of ["scripts/intel-isolation-check.mjs", "tools/intel/isolation.mjs", "tools/intel/lib/config.mjs", "tools/intel/lib/env-files.mjs", "tools/intel/contracts/bindings.v1.json", CFG, "tools/intel/infra/wrangler.ingest.jsonc", "wrangler.jsonc"]) {
      fs.mkdirSync(path.dirname(path.join(t, rel)), { recursive: true }); fs.copyFileSync(path.join(root, rel), path.join(t, rel));
    }
    const clean = preflight();
    check("a clean copy passes the preflight", clean.status === 0, clean);
    for (const f of [".env", ".env.local", ".env.intel-staging", ".env.example", ".dev.vars", ".dev.vars.intel-staging", "tools/intel/infra/.env", "tools/intel/infra/.env.local", "tools/intel/infra/.dev.vars.x"]) {
      fs.writeFileSync(path.join(t, f), "X=1\n");
      const got = refuses(f);
      check(`preflight: ${f} on disk is refused`, got === true, got);
      fs.rmSync(path.join(t, f));
    }
    git("init", "-q");
    check("the same copy as a repository passes", preflight().status === 0, preflight());
    fs.writeFileSync(path.join(t, ".env.local"), "X=1\n"); git("add", "-f", ".env.local"); fs.rmSync(path.join(t, ".env.local"));
    const tracked = refuses(".env.local");
    check("preflight: a file git tracks is refused although the disk does not show it", tracked === true, tracked);
    git("rm", "-q", "--cached", ".env.local");
    fs.mkdirSync(path.join(t, "docs")); fs.writeFileSync(path.join(t, "docs/.env"), "X=1\n"); git("add", "-f", "docs/.env");
    check("preflight: a file in a directory Wrangler does not read is not its concern", preflight().status === 0, preflight());
    fs.rmSync(path.join(t, ".git"), { recursive: true }); fs.writeFileSync(path.join(t, ".git"), "gitdir: /nonexistent\n");
    check("preflight: a repository git cannot read is refused, not taken as clean", preflight().status === 1 && preflight().files.includes(".git"), preflight());
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- INT-001 matrix
console.log("the ingest Worker (T17)");
{
  const cfg = readConfig(INGEST_CONFIG_PATH);
  const codes = (c, inventory = baseInv, mode = "preflight") => validate(c, { inventory, production, mode, configDir: "tools/intel/infra" }).map((p) => p.code);
  const refused = (change, code) => { const c = clone(cfg); change(c); const got = codes(c); return got.includes(code) || JSON.stringify(got); };
  check("the shipped ingest config passes, in both modes", codes(cfg).length === 0 && codes(cfg, baseInv, "config").length === 0, codes(cfg));
  check("it declares two bindings in every environment: the quarantine bucket and the queue", [cfg, ...Object.values(cfg.env)].every((c) => !c.d1_databases && !c.queues.consumers && c.r2_buckets.length === 1 && c.r2_buckets[0].binding === "INTEL_QUARANTINE" && c.queues.producers.length === 1));
  const evidence = baseCfg.r2_buckets.find((b) => b.binding === "INTEL_EVIDENCE");
  const CASES = [
    ["the database", (c) => { c.d1_databases = clone(baseCfg.d1_databases); }],
    ["the evidence bucket", (c) => { c.r2_buckets.push(clone(evidence)); }],
    ["the evidence bucket under the quarantine's name", (c) => { c.r2_buckets[0].bucket_name = evidence.bucket_name; }],
    ["a releases bucket", (c) => { c.r2_buckets.push({ binding: "INTEL_RELEASES", bucket_name: "intel-releases" }); }],
    ["a queue consumer", (c) => { c.queues.consumers = clone(baseCfg.queues.consumers); }],
    ["the database in staging only", (c) => { c.env["intel-staging"].d1_databases = clone(baseCfg.env["intel-staging"].d1_databases); }],
    ["the evidence bucket in staging only", (c) => { c.env["intel-staging"].r2_buckets.push(clone(baseCfg.env["intel-staging"].r2_buckets.find((b) => b.binding === "INTEL_EVIDENCE"))); }],
  ];
  for (const [what, change] of CASES) { const c = clone(cfg); change(c); check(`NT-T17-a: an ingest config that binds ${what} is refused`, codes(c).length > 0 && codes(c, baseInv, "config").length > 0); }
  check("a missing binding, a route, a cron and workers.dev are refused as for the processor",
    [(c) => { c.r2_buckets = []; }, (c) => { c.routes = ["defiscoring.com/ingest"]; }, (c) => { c.triggers.crons = ["* * * * *"]; }, (c) => { c.workers_dev = true; }].every((f) => { const c = clone(cfg); f(c); return codes(c).length > 0; }));
  check("the processor's config under the ingest name is refused, and the reverse", codes({ ...clone(baseCfg), name: "intel-ingest" }).length > 0 && codes({ ...clone(cfg), name: "intel-engine" }).length > 0);
  check("the processor's entry point is refused for ingest", refused((c) => { c.main = "../worker/index.js"; }, "main-not-inventory") === true);
  // The inventory cannot be widened to allow it either.
  for (const b of ["INTEL_DB", "INTEL_EVIDENCE"]) {
    const inv = clone(baseInv); inv.other_workers[0].bindings.push(b);
    check(`an inventory that gives ingest ${b} is itself refused`, inventoryProblems(inventoryForWorker(inv, "intel-ingest")).some((p) => p.code === "separation") && codes(cfg, inv).includes("separation"));
  }
  {
    const relabel = clone(baseInv); relabel.bindings.find((b) => b.binding === "INTEL_EVIDENCE").resource_class = "quarantine"; relabel.other_workers[0].bindings.push("INTEL_EVIDENCE");
    check("another label on the evidence bucket does not help", inventoryProblems(inventoryForWorker(relabel, "intel-ingest")).some((p) => p.code === "separation"));
    const renamed = clone(baseInv); renamed.other_workers[0].name = "intel-gateway"; renamed.other_workers[0].bindings.push("INTEL_DB");
    check("nor does another name for the Worker", inventoryProblems(inventoryForWorker(renamed, "intel-gateway")).some((p) => p.code === "separation"));
    const nomain = clone(baseInv); delete nomain.other_workers[0].main;
    check("a Worker without an entry point, or with an unknown binding, is refused", codes(cfg, nomain).includes("inventory") && (() => { const i = clone(baseInv); i.other_workers[0].bindings.push("INTEL_TYPO"); return codes(cfg, i).includes("inventory"); })());
    const pre = spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", "--preflight", "--no-imports", "--config", "tools/intel/infra/wrangler.ingest.jsonc"], { cwd: root, encoding: "utf8" });
    check("the ingest config has no deploy preflight", pre.status !== 0 && /wrong-name/.test(pre.stdout), pre.stdout);
  }
  check("an unknown Worker name gets no inventory of its own", inventoryForWorker(baseInv, "intel-other") === baseInv && codes({ ...clone(cfg), name: "intel-other" }).includes("wrong-name"), codes({ ...clone(cfg), name: "intel-other" }));
  check("the inventory names two configs, and both exist", JSON.stringify(inventoryWorkers(baseInv).map((w) => w.config)) === JSON.stringify(["tools/intel/infra/wrangler.jsonc", "tools/intel/infra/wrangler.ingest.jsonc"]) && inventoryWorkers(baseInv).every((w) => fs.existsSync(path.join(root, w.config))));
  const cli = (inventory) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "intel-t17-")), "inventory.json"); fs.writeFileSync(f, JSON.stringify(inventory)); const r = spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", "--inventory", f, "--no-imports"], { cwd: root, encoding: "utf8" }); fs.rmSync(path.dirname(f), { recursive: true }); return r; };
  const wide = clone(baseInv); wide.other_workers[0].bindings.push("INTEL_DB");
  const two = cli(baseInv), bad = cli(wide);
  check("CLI: the default run checks both configs, and one refused config fails it", two.status === 0 && two.stdout.includes("wrangler.ingest.jsonc") && bad.status === 1 && bad.stdout.includes("wrangler.ingest.jsonc: "), [two.stdout, bad.stdout]);
}

console.log("threat matrix");
const threats = JSON.parse(read("tools/intel/contracts/threats.v1.json"));
const nts = threats.threats.flatMap((t) => t.negative_tests);
const mine = ["NT-T13-a", "NT-T13-b", "NT-T13-c", "NT-T14-a", "NT-T14-b", "NT-T15-a", "NT-T17-a"];
check("INT-001 matrix records NT-T13-a..c, NT-T14-a, NT-T14-b, NT-T15-a and NT-T17-a as implemented by this file",
  mine.every((id) => { const n = nts.find((x) => x.id === id); return n?.status === "implemented" && n.file === "test/intel-isolation.mjs"; }));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
