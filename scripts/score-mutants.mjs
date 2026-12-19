#!/usr/bin/env node
// What test/score-boundaries.mjs catches (#592).
//
// Applies one small change at a time to the scoring code (a comparison
// flipped between strict and inclusive, a clamp bound, a composite weight, a
// version constant, how the account age is rounded, a freshness budget) and
// runs the boundary suite against it. Each change must fail at least one
// check in its own area.
//
//   node scripts/score-mutants.mjs               every change, one line each
//   node scripts/score-mutants.mjs --json        the same, machine-readable
//   node scripts/score-mutants.mjs --only M01,C05
//
// The checkout is never edited. The files the suite needs are copied to a
// temporary directory, each change is made and undone there, and the
// directory is removed at the end.
//
// Exit 0: every change was detected.
// Exit 1: a change survived (the suite passed, or failed only outside the
//         change's area). The suite has a gap.
// Exit 2: setup error: nothing is concluded. The text to replace does not
//         occur exactly once (the list below is out of date with the code),
//         the suite does not pass on the unchanged copy, it stopped without a
//         FAIL line, or the copy could not be made or checked (a file is
//         missing, the temporary directory is inside the checkout, the
//         checkout changed during the run).
//
// Run it when a threshold in worker/lib/score.js, a version constant or the
// table in test/fixtures/score-boundaries.json changes. It is not part of
// `npm test`; test/score-mutants.mjs keeps the runner itself working.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUITE = "test/score-boundaries.mjs";
const GUARD = "test/lib/net-guard.mjs";
// Everything the suite reads: worker/lib imports nothing from node_modules.
export const COPIED = ["package.json", "worker", SUITE, "test/fixtures/score-boundaries.json", GUARD];

const SCORE = "worker/lib/score.js";
const FLIP = { "<": "<=", ">": ">=", "<=": "<", ">=": ">" };

export const MUTANTS = [];
const add = (prefix, area, file, before, after) => {
  const n = MUTANTS.filter((m) => m.id.startsWith(prefix)).length + 1;
  MUTANTS.push({ id: prefix + String(n).padStart(2, "0"), area, file, before, after });
};
// One comparison between strict and inclusive.
const flip = (area, file, expression) => {
  const op = expression.match(/>=|<=|<|>/)[0];
  add("M", area, file, expression, expression.replace(op, FLIP[op]));
};

// M01..M37: the one-comparison changes of the December 2026 CI study, in its order.
for (const [area, variable, op, limits, tail] of [
  ["Loan HF", "lowestHf", "<", "1 1.25 1.5 2 3", ")"],
  ["Portfolio USD", "total", "<", "50 250 1000 10000", ")"],
  ["Largest position", "topShare", ">", "0.40 0.60 0.80 0.95", ")"],
  ["Chains", "activeChains", ">=", "2 3", " ?"],
  ["LP USD", "totalValueUsd", ">=", "100 1000 10000 50000 250000", ")"],
  ["LP count", "totalLpCount", ">=", "2 5 20", ")"],
  ["Age days", "ageDays", "<", "30 180 365 1095", ")"],
  ["Votes", "voteCount", "<", "5 25 100", ")"],
]) for (const limit of limits.split(" ")) flip(area, SCORE, `${variable} ${op} ${limit}${tail}`);
flip("Wallet band", SCORE, "score >= b.floor");
flip("Asset band", "worker/lib/asset-bands.js", "severity >= b.floor");
flip("Quote age", "worker/lib/freshness.js", "age < -CLOCK_SKEW_MS");
flip("Quote age", "worker/lib/freshness.js", "a <= b.stale_after_ms"); // inclusive budget (#759)
flip("Quote age", "worker/lib/freshness.js", "a < b.withhold_after_ms");
flip("Alarm HF", "worker/lib/alert-state.js", "v < cfg.trigger");
flip("Clear HF", "worker/lib/alert-state.js", "v >= cfg.clear");

// C01..C06: the composite changes listed in #592. C07..C11: the clamp
// ceiling and the other four weights. C12: the 2026.12 candidate's rule.
// X01..X05 (below): the 2026.12 expired-input exclusion (#146).
for (const [before, after] of [
  ["Lr.lowestHealthFactor > 2.0)", "Lr.lowestHealthFactor >= 2.0)"],
  ["if (Ph.activeChains >= 3) {", "if (Ph.activeChains > 3) {"],
  ["Lr.lowestHealthFactor < 1.0)", "Lr.lowestHealthFactor <= 1.0)"],
  ["ph.topPositionShare > 0.80,", "ph.topPositionShare >= 0.80,"],
  ["Math.max(300, Math.min(850, baseScore))", "Math.max(301, Math.min(850, baseScore))"],
  ["(0.35 * Lr.value)", "(0.34 * Lr.value)"],
  ["Math.max(300, Math.min(850, baseScore))", "Math.max(300, Math.min(849, baseScore))"],
  ["(0.25 * Ph.value)", "(0.24 * Ph.value)"],
  ["(0.15 * Lp.value)", "(0.14 * Lp.value)"],
  ["(0.10 * Gv.value)", "(0.09 * Gv.value)"],
  ["(0.15 * Ag.value)", "(0.14 * Ag.value)"],
  // C12: the candidate's exact-share comparison (#760).
  ["ph[EXACT_TOP_BP] > 8000,", "ph[EXACT_TOP_BP] >= 8000,"],
]) add("C", "Composite", SCORE, before, after);

// X01..X05: the 2026.12 expired-input exclusion (#146): served version left
// alone, candidate applies it, the gate/composite read the excluded pillars,
// an excluded portfolio is no footprint, the live governance read is dated.
for (const [before, after] of [
  ["'2026.11': false, '2026.12': true", "'2026.11': true, '2026.12': true"],
  ["'2026.11': false, '2026.12': true", "'2026.11': false, '2026.12': false"],
  ["} = r.pillars);", "} = { ...r.pillars, governance: Gv, portfolio_health: Ph, loan_reliability: Lr });"],
  ["(!Ph.excluded && (portfolio?.totalTokens || 0) > 0)", "((portfolio?.totalTokens || 0) > 0)"],
  ["if (Gv.real) dated.push(", "if (false) dated.push("],
]) add("X", "Exclusion", SCORE, before, after);

// R01..R13: found when the suite was reviewed. How the account age is rounded
// to days, the "above" branch of the two alert comparisons, the score-change
// delta, the clock-skew allowance and the budgets of the three pinned datasets.
const FRESHNESS = "worker/lib/freshness.js", ALERTS = "worker/lib/alert-state.js";
const AGE_DAYS = "((Date.now() - firstTxAt) / 86400000)";
for (const [area, file, before, after] of [
  ["Age days", SCORE, "Math.floor" + AGE_DAYS, "Math.ceil" + AGE_DAYS],
  ["Age days", SCORE, "Math.floor" + AGE_DAYS, "Math.round" + AGE_DAYS],
  ["Alarm above", ALERTS, "v > cfg.trigger", "v >= cfg.trigger"],
  ["Clear above", ALERTS, "v <= cfg.clear", "v < cfg.clear"],
  ["Score change", ALERTS, "Math.abs(delta) < cfg.delta", "Math.abs(delta) <= cfg.delta"],
  ["Score change", ALERTS, "{ delta: 50,", "{ delta: 49,"],
  ["Quote age", FRESHNESS, "CLOCK_SKEW_MS = 5 * 60 * 1000", "CLOCK_SKEW_MS = 6 * 60 * 1000"],
  ["Quote age", FRESHNESS, "stale_after_ms: 15 * MIN", "stale_after_ms: 16 * MIN"],
  ["Quote age", FRESHNESS, "withhold_after_ms: 6 * HOUR", "withhold_after_ms: 7 * HOUR"],
  ["Score age", FRESHNESS, "cadence_ms: 20 * HOUR, stale_after_ms: 2 * DAY", "cadence_ms: 20 * HOUR, stale_after_ms: 3 * DAY"],
  ["Score age", FRESHNESS, "stale_after_ms: 2 * DAY, withhold_after_ms: 14 * DAY", "stale_after_ms: 2 * DAY, withhold_after_ms: 15 * DAY"],
  ["Vote age", FRESHNESS, "cadence_ms: 1 * DAY, stale_after_ms: 3 * DAY", "cadence_ms: 1 * DAY, stale_after_ms: 4 * DAY"],
  ["Vote age", FRESHNESS, "stale_after_ms: 3 * DAY, withhold_after_ms: 14 * DAY", "stale_after_ms: 3 * DAY, withhold_after_ms: 15 * DAY"],
]) add("R", area, file, before, after);

// G01..G04: a version that has no table. The suite must say so.
for (const [file, before, after] of [
  [SCORE, "export const SCORE_MODEL_VERSION = '", "export const SCORE_MODEL_VERSION = 'next-"],
  ["worker/lib/freshness.js", 'export const FRESHNESS_REGISTRY_VERSION = "', 'export const FRESHNESS_REGISTRY_VERSION = "next-'],
  ["worker/lib/alert-state.js", "export const ALERT_STATE_VERSION = ", "export const ALERT_STATE_VERSION = 1000 + "],
  ["worker/lib/asset-bands.js", "effective_from: null,", "effective_from: '2027-01-01',"],
]) add("G", "Model version", file, before, after);

const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const failLines = (out) => [...out.matchAll(/^FAIL\s+(.+)$/gm)].map((m) => m[1].split("  →  ")[0].trim());

function runSuite(cwd) {
  const r = spawnSync(process.execPath, ["--no-warnings", "--import", "./" + GUARD, SUITE], {
    cwd, encoding: "utf8", timeout: 120000, env: { ...process.env, DEFI_NET_GUARD: "enforce" },
  });
  const out = (r.stdout || "") + "\n" + (r.stderr || "");
  return { code: r.status ?? 1, fails: failLines(out), last: out.trim().split("\n").pop().slice(0, 200) };
}

/**
 * Run `mutants` against the boundary suite in a temporary copy of `root`.
 * Returns { tmp, setup_error, results }: `setup_error` is set when the
 * unchanged copy does not pass (no change is then tried); each result is the
 * mutant plus { line, outcome: "detected" | "survived" | "setup-error",
 * witnesses, elsewhere, reason }. Throws when the copy cannot be made or
 * checked; the command line reports that as a setup error too.
 */
export function runMutants({ root, mutants = MUTANTS } = {}) {
  const base = fs.realpathSync(root);
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "score-mutants-"));
  const sources = [...new Set(mutants.map((m) => m.file))].filter((f) => fs.existsSync(path.join(base, f)));
  const before = sources.map((f) => sha(path.join(base, f)));
  const results = [];
  let setup_error = null;
  try {
    if (!path.relative(base, tmp).startsWith("..")) throw new Error(`temporary directory ${tmp} is inside the checkout`);
    for (const f of COPIED) fs.cpSync(path.join(base, f), path.join(tmp, f), { recursive: true });
    // The suite imports the model registry (frozen table hashes, #592), which
    // needs the installed packages: linked, not copied, and never mutated.
    const modules = path.join(base, "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(fs.realpathSync(modules), path.join(tmp, "node_modules"), "dir");

    const clean = runSuite(tmp);
    if (clean.code !== 0 || clean.fails.length) {
      setup_error = `the suite does not pass on the unchanged copy (exit ${clean.code}): ${clean.fails[0] || clean.last}`;
    }
    for (const m of setup_error ? [] : mutants) {
      const file = path.join(tmp, m.file);
      const src = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      const count = src == null ? 0 : src.split(m.before).length - 1;
      if (count !== 1) {
        results.push({ ...m, line: null, outcome: "setup-error", witnesses: [], elsewhere: [],
          reason: src == null ? "file not found" : `the text to replace occurs ${count} times, not once` });
        continue;
      }
      const line = src.slice(0, src.indexOf(m.before)).split("\n").length;
      fs.writeFileSync(file, src.replace(m.before, () => m.after));
      let run;
      try { run = runSuite(tmp); } finally { fs.writeFileSync(file, src); }
      const witnesses = run.fails.filter((name) => name.startsWith(m.area + ": "));
      const elsewhere = run.fails.filter((name) => !name.startsWith(m.area + ": "));
      const outcome = witnesses.length ? "detected" : run.code !== 0 && run.fails.length === 0 ? "setup-error" : "survived";
      const reason = outcome === "detected" ? null
        : outcome === "setup-error" ? `the suite stopped without a FAIL line (exit ${run.code}): ${run.last}`
        : run.fails.length ? `failed only outside ${m.area}: ${run.fails[0]}` : "every check still passed";
      results.push({ ...m, line, outcome, witnesses, elsewhere, reason });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const touched = sources.filter((f, i) => sha(path.join(base, f)) !== before[i]);
  if (touched.length) throw new Error(`the checkout changed during the run: ${touched.join(", ")}`);
  return { tmp, setup_error, results };
}

/** 2 when anything could not be evaluated, 1 when a change survived, else 0. */
export function exitCodeFor({ setup_error, results }) {
  if (setup_error || results.some((r) => r.outcome === "setup-error")) return 2;
  return results.some((r) => r.outcome !== "detected") ? 1 : 0;
}

// ---- CLI ----

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const oi = process.argv.indexOf("--only");
  const only = oi > -1 ? new Set(String(process.argv[oi + 1] || "").split(",")) : null;
  const unknown = only ? [...only].filter((id) => !MUTANTS.some((m) => m.id === id)) : [];
  if (unknown.length) {
    console.error(`setup error: no such change: ${unknown.join(", ")}`);
    process.exit(2);
  }
  // A run that could not be made concludes nothing: exit 2, never the 1 that
  // says a change survived.
  let report;
  try {
    report = runMutants({ root, mutants: only ? MUTANTS.filter((m) => only.has(m.id)) : MUTANTS });
  } catch (e) {
    report = { setup_error: e?.message || String(e), results: [] };
  }
  const count = (o) => report.results.filter((r) => r.outcome === o).length;
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ node: process.version, setup_error: report.setup_error, results: report.results }, null, 2));
  } else {
    if (report.setup_error) console.log(`setup error: ${report.setup_error}`);
    for (const r of report.results) {
      console.log([
        r.outcome.padEnd(11), r.id, r.area.padEnd(16), `${r.file}:${r.line ?? "?"}`.padEnd(31),
        `${r.before}  ->  ${r.after}`,
        r.outcome === "detected" ? `  [${r.witnesses.length} check(s): ${r.witnesses[0]}]` : `  [${r.reason}]`,
      ].join("  "));
    }
    console.log(`\n${count("detected")} of ${report.results.length} changes detected, ` +
      `${count("survived")} survived, ${count("setup-error") + (report.setup_error ? 1 : 0)} setup error(s)`);
  }
  process.exitCode = exitCodeFor(report);
}
