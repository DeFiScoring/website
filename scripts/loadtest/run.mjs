#!/usr/bin/env node
// Load-test command (#203). See docs/architecture/load-test.md.
//
//   node scripts/loadtest/run.mjs --dry-run [--out FILE]
//   node scripts/loadtest/run.mjs --target https://<isolated-host> --bindings FILE \
//        --dataset DIR_OR_FILE [--limits FILE] [--out FILE]
//
// Exit codes: 0 completed, 2 invalid (isolation refused), 3 aborted, 1 usage.
import { realpathSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { runLoadTest, createLocalTarget, LIMITS } from "./driver.mjs";
import { loadProductionIdentity, parseJsonc } from "./guard.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "../..");

export function parseArgs(argv) {
  const a = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--dry-run") a.dryRun = true;
    else if (["--target", "--bindings", "--dataset", "--limits", "--out", "--plan"].includes(k)) a[k.slice(2)] = argv[++i];
    else throw new Error("unknown argument: " + k);
  }
  return a;
}

function readDataset(path) {
  const st = statSync(path);
  if (st.isFile()) return [{ name: relative(root, path), bytes: readFileSync(path) }];
  return readdirSync(path, { recursive: true }).map((f) => join(path, String(f)))
    .filter((f) => statSync(f).isFile())
    .map((f) => ({ name: relative(root, f), bytes: readFileSync(f) }));
}

// The #193 limit rows (driver LIMITS) take their confirmed value from
// docs/architecture/data-plane.json (#341) when that record is present and the
// cell is confirmed; otherwise the value stays null and nothing is reached.
export function readLimits(path) {
  let cells = [];
  if (path && existsSync(path)) {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    cells = Array.isArray(doc) ? doc : doc.limits || [];
  }
  return LIMITS.map((l) => {
    const cell = cells.find((c) => c.id === l.data_plane_id);
    // Only a confirmed numeric cell is a limit the driver can compare against; descriptive text cells stay null.
    const confirmed = cell && cell.status === "confirmed" && typeof cell.value === "number" && Number.isFinite(cell.value);
    return { ...l, value: confirmed ? cell.value : null };
  });
}

function commitSha() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim(); } catch { return null; }
}

export async function main(argv) {
  const args = parseArgs(argv);
  const plan = JSON.parse(readFileSync(args.plan || join(here, "workloads.json"), "utf8"));
  const pricing = JSON.parse(readFileSync(join(root, "docs/architecture/load-prices.json"), "utf8"));
  const wrangler = parseJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
  const ident = loadProductionIdentity(join(root, "wrangler.jsonc"));
  let target;
  if (args.target) {
    if (args.dryRun) throw new Error("--dry-run runs in-process; do not combine it with --target");
    const bindings = args.bindings ? JSON.parse(readFileSync(args.bindings, "utf8")) : {};
    const remoteFetch = globalThis.fetch;
    target = {
      kind: "http", url: args.target, bindings, vars: {}, crons: [],
      async fetch(path) { return remoteFetch(new URL(path, args.target), { headers: { "user-agent": "defiscoring-loadtest" } }); },
      resetCache() { throw new Error("cold-start on a remote target: empty its KV namespaces before the run"); },
    };
  } else {
    if (!args.dryRun) throw new Error("a full run needs --target; use --dry-run for the local check");
    const { D1, KV } = await import("../../test/d1.mjs");
    const worker = (await import("../../worker/index.js")).default;
    target = createLocalTarget({
      worker,
      crons: wrangler.triggers?.crons || [],
      makeEnv: () => ({
        HEALTH_DB: new D1(join(root, "migrations")),
        DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(),
        ENVIRONMENT: "loadtest",
        ALLOWED_ORIGINS: "https://loadtest.invalid",
      }),
    });
  }
  const dataset = readDataset(args.dataset || join(here, "fixtures/dryrun-dataset.json"));
  const limits = readLimits(args.limits || join(root, "docs/architecture/data-plane.json"));
  const results = await runLoadTest({ plan, target, ident, dryRun: args.dryRun, commit: commitSha(), dataset, limits, pricing, ceiling: pricing.ceiling?.approved_monthly_usd ?? null });
  const text = JSON.stringify(results, null, 2) + "\n";
  if (args.out) writeFileSync(args.out, text); else process.stdout.write(text);
  return results.state === "completed" ? 0 : results.state === "invalid" ? 2 : results.state === "aborted" ? 3 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
