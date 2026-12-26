#!/usr/bin/env node
// Which Worker modules does nothing deployed import? (#1733)
//
//   node scripts/wiring-report.mjs [--json]
//
// Bundles every deployed entry point the way a deploy does and lists the files
// under worker/ that no bundle reads. The entry points are `main` in each
// wrangler*.jsonc of the repository root, its environments included, and the
// Pages router. test/fixtures/wiring/unwired.json holds one line per module
// that is not reachable, and test/wiring-report.mjs keeps that list true.
//
// Not being reachable is often right. The report states it; it does not judge.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transform } from "esbuild";
import { parseJsonc } from "./check-dryrun.mjs";

export const PAGES_ROUTER = "functions-src/pages-router.js";
export const LIST = "test/fixtures/wiring/unwired.json";
const KEYS = "owner_issue,path,reason";
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** Repository paths of the deployed entry points under `root`. */
export function entryPoints(root) {
  const found = new Set([PAGES_ROUTER]);
  for (const name of fs.readdirSync(root).filter((f) => /^wrangler.*\.jsonc?$/.test(f)).sort()) {
    const config = parseJsonc(fs.readFileSync(path.join(root, name), "utf8"));
    for (const main of [config.main, ...Object.values(config.env ?? {}).map((e) => e?.main)]) {
      if (main) found.add(path.posix.normalize(main));
    }
  }
  return [...found].sort();
}

const listModules = (root, dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? listModules(root, `${dir}/${e.name}`) : /\.m?js$/.test(e.name) ? [`${dir}/${e.name}`] : []);

/** { entries, modules, unreachable, computed }: repository paths, sorted. */
export async function wiring(root) {
  const entries = entryPoints(root);
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: entries, outdir: "wiring-report-unwritten", write: false, metafile: true,
    bundle: true, format: "esm", platform: "node", external: ["cloudflare:*"], logLevel: "silent",
  });
  const inputs = Object.keys(metafile.inputs), reached = new Set(inputs);
  const modules = listModules(root, "worker").sort();
  // esbuild cannot follow a path that is computed at run time, so such an import
  // would leave its target out of the report without a word. Minifying removes
  // the comments and turns a constant path into a plain string.
  const computed = [];
  for (const file of inputs.filter((f) => /\.m?js$/.test(f) && !f.includes("node_modules/"))) {
    const { code } = await transform(fs.readFileSync(path.join(root, file), "utf8"), { minify: true, format: "esm", legalComments: "none" });
    if (/(?<![\w$.])import\((?!["'])/.test(code)) computed.push(file);
  }
  return { entries, modules, unreachable: modules.filter((f) => !reached.has(f)), computed: computed.sort() };
}

/** What is wrong with the list, one line each; empty when it is true. */
export function listProblems(list, { modules, unreachable, computed }) {
  const rows = Array.isArray(list?.modules) ? list.modules : null;
  if (!rows) return [`${LIST} needs "modules", a list`];
  const out = computed.map((f) => `${f}: imports a path that is computed at run time, which the report cannot follow. Use a fixed path`);
  const exists = new Set(modules), open = new Set(unreachable), listed = new Set();
  let last = "";
  rows.forEach((row, i) => {
    if (!isObject(row) || typeof row.path !== "string") { out.push(`entry ${i + 1}: needs a path`); return; }
    const p = row.path;
    if (Object.keys(row).sort().join() !== KEYS) out.push(`${p}: needs exactly path, owner_issue and reason`);
    if (listed.has(p)) out.push(`${p}: is listed twice`);
    else if (p < last) out.push(`${p}: is out of order; keep the list sorted by path`);
    last = p; listed.add(p);
    if (!exists.has(p)) out.push(`${p}: no longer exists; remove its entry`);
    else if (!open.has(p)) out.push(`${p}: is reachable now; remove its entry`);
    if (typeof row.reason !== "string" || !row.reason.trim()) out.push(`${p}: needs a reason`);
    if (row.owner_issue !== "unassigned" && !(Number.isInteger(row.owner_issue) && row.owner_issue > 0)) out.push(`${p}: owner_issue is an issue number or "unassigned"`);
  });
  for (const p of unreachable) if (!listed.has(p)) out.push(`${p}: nothing deployed imports it. Import it, or add an entry with its owning issue and the reason`);
  return out;
}

export const unassigned = (list) => list.modules.filter((r) => r.owner_issue === "unassigned").length;

/** Counts per folder of worker/, largest number of unreachable modules first. */
export function perFolder({ modules, unreachable }) {
  const rows = new Map(), open = new Set(unreachable);
  for (const f of modules) {
    const dir = path.posix.dirname(f), row = rows.get(dir) ?? { folder: dir, modules: 0, unreachable: 0 };
    row.modules++; if (open.has(f)) row.unreachable++;
    rows.set(dir, row);
  }
  return [...rows.values()].sort((a, b) => b.unreachable - a.unreachable || (a.folder < b.folder ? -1 : 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--json")) { console.error("usage: node scripts/wiring-report.mjs [--json]"); process.exit(2); }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const report = await wiring(root), folders = perFolder(report);
  const list = JSON.parse(fs.readFileSync(path.join(root, LIST), "utf8")), problems = listProblems(list, report);
  if (args.length) console.log(JSON.stringify({ ...report, folders, unassigned: unassigned(list), problems }, null, 2));
  else {
    console.log(`### Worker modules that nothing deployed imports\n\n${report.unreachable.length} of ${report.modules.length}; ${unassigned(list)} without an owning issue. Entry points: ${report.entries.join(", ")}.\n`);
    console.log(["| Folder | Modules | Not reachable |", "|---|---|---|", ...folders.map((r) => `| ${r.folder} | ${r.modules} | ${r.unreachable} |`)].join("\n"));
    if (problems.length) console.log(`\n${problems.map((p) => `- ${p}`).join("\n")}`);
  }
}
