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
import { parseJsonc, readConfig, readBindings } from "../tools/intel/lib/config.mjs";
import { validate, importViolations, productionDenyList } from "../tools/intel/isolation.mjs";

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
const resolve = (v) => {
  if (typeof v === "string" && v.startsWith("$PROD:")) {
    const [, k, form] = v.split(":");
    const s = P[k];
    if (s == null) throw new Error(`unknown token ${v}`);
    return form === "upper" ? s.toUpperCase() : form === "nodash" ? s.replace(/-/g, "") : s;
  }
  if (Array.isArray(v)) return v.map(resolve);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]));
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
    cfg.account_id = inv.account.account_id = fx.provisioned.account_id;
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
for (const [g, min] of [["wrong account", 4], ["production ids", 5], ["unexpected bindings", 6], ["routes and environments", 6], ["preflight", 2]]) {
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
check("tools/intel importing scripts/ (outside the intelligence tree) is refused",
  vio([{ path: "tools/intel/lib/d.mjs", source: "import { parseJsonc } from '../../../scripts/check-dryrun.mjs';" }]).includes("import-outside-intel"));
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
check("preflight refuses the committed config, and only for its placeholders (nothing is provisioned)", pre.length > 0 && pre.every((p) => p.code === "placeholder"), pre);

// ---------------------------------------------------------------- CLI
console.log("CLI");
const cli = (...a) => spawnSync(process.execPath, ["scripts/intel-isolation-check.mjs", ...a], { cwd: root, encoding: "utf8" });
const ok = cli();
check("CLI: the committed config → exit 0", ok.status === 0 && /passes/.test(ok.stdout), ok.stdout + ok.stderr);
const pf = cli("--preflight", "--json");
const pfj = JSON.parse(pf.stdout || "{}");
check("CLI --preflight: exit 1, every problem is a placeholder", pf.status === 1 && pfj.mode === "preflight" && pfj.problems.length > 0 && pfj.problems.every((p) => p.code === "placeholder"), pf.stdout);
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
  const u = cli("--bogus");
  check("CLI: an unknown argument is a usage error (exit 2), not a pass", u.status === 2);
  const m = cli("--config", path.join(tmp, "missing.jsonc"));
  check("CLI: a missing config is a usage error (exit 2), not a pass", m.status === 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- INT-001 matrix
console.log("threat matrix");
const threats = JSON.parse(read("tools/intel/contracts/threats.v1.json"));
const nts = threats.threats.flatMap((t) => t.negative_tests);
const mine = ["NT-T13-a", "NT-T13-b", "NT-T13-c", "NT-T14-a", "NT-T15-a"];
check("INT-001 matrix records NT-T13-a..c, NT-T14-a and NT-T15-a as implemented by this file",
  mine.every((id) => { const n = nts.find((x) => x.id === id); return n?.status === "implemented" && n.file === "test/intel-isolation.mjs"; }));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
