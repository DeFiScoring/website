#!/usr/bin/env node
// Proposes budget_s for test/manifest.json from measured suite times (#1729).
//
//   node scripts/suite-budgets.mjs <run-summary.json ...> [--min-runs 5] [--all] [--json]
//
// Each file is one run: the artifact "suite-times-<attempt>" of the job "Worker
// integration suite". Proposal: twice the 95th percentile of the suite's green
// times, rounded up to a whole second, at least 10 s. A suite with fewer green
// runs than --min-runs gets none. It changes no file. By default it lists only
// suites whose budget would change; --all lists every one.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_BUDGET_S = 10;

/** Nearest-rank percentile, so it is always a time that was measured. */
export function percentile(values, p) {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}

/** Pure. runs: run-summary/1 records; entries: entries of test/manifest.json ({ id, budget_s, timeout_s }). */
export function propose(runs, entries, { minRuns = 5 } = {}) {
  const times = new Map();
  for (const [i, r] of runs.entries()) {
    if (r?.schema !== "run-summary/1" || !Array.isArray(r.rows)) throw new Error(`input ${i + 1} is not a run-summary/1 record`);
    for (const x of r.rows) if (x.status === "passed" && Number.isFinite(x.ms)) (times.get(x.name) ?? times.set(x.name, []).get(x.name)).push(x.ms / 1000);
  }
  const byId = new Map(entries.map((e) => [e.id, e])), rows = [];
  for (const [id, t] of [...times].sort(([a], [b]) => a.localeCompare(b))) {
    const e = byId.get(id), enough = t.length >= minRuns, p95 = percentile(t, 95);
    const budget = enough ? Math.max(MIN_BUDGET_S, Math.ceil(2 * p95)) : null;
    rows.push({ id, runs: t.length, median_s: percentile(t, 50), p95_s: p95, budget_s: e?.budget_s ?? null, proposed_s: budget,
      note: !e ? "not in test/manifest.json" : !enough ? `needs ${minRuns} green runs` : Number.isFinite(e.timeout_s) && budget > e.timeout_s ? `above its timeout of ${e.timeout_s} s: raise timeout_s too` : null });
  }
  return rows;
}

function main(argv) {
  const files = [], o = { minRuns: 5, all: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--min-runs") o.minRuns = Number(argv[++i]);
    else if (argv[i] === "--all") o.all = true;
    else if (argv[i] === "--json") o.json = true;
    else if (argv[i].startsWith("--")) { console.error(`unknown option ${argv[i]}`); return 2; }
    else files.push(argv[i]);
  }
  if (!files.length || !Number.isInteger(o.minRuns) || o.minRuns < 1) { console.error("usage: suite-budgets.mjs <run-summary.json ...> [--min-runs N] [--all] [--json]"); return 2; }
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const entries = JSON.parse(fs.readFileSync(path.join(root, "test/manifest.json"), "utf8")).entries;
  const rows = propose(files.map((f) => JSON.parse(fs.readFileSync(f, "utf8"))), entries, o).filter((r) => o.all || r.note || r.proposed_s !== r.budget_s);
  if (o.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
  console.log("| Suite | Green runs | Median s | 95th percentile s | Budget s now | Proposed s | Note |\n|---|---|---|---|---|---|---|");
  for (const r of rows) console.log(`| ${r.id} | ${r.runs} | ${r.median_s.toFixed(1)} | ${r.p95_s.toFixed(1)} | ${r.budget_s ?? "—"} | ${r.proposed_s ?? "—"} | ${r.note ?? ""} |`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message || e); process.exitCode = 2; }
}
