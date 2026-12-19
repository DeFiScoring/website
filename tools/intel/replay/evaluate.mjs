#!/usr/bin/env node
/* Held-out historical replay of repair retrieval (INT-042, #1110).
 *
 *   node tools/intel/replay/evaluate.mjs [--json] [--out <file>]   held-out evaluation and contamination checks
 *   node tools/intel/replay/evaluate.mjs --tune [--write]          grid search on the tune split only
 *
 * Internal engineering-intelligence tooling; offline. Retrieval runs in a
 * separate Node process (run-retrieval.mjs) under the permission model, with
 * reads limited to the corpus, the cases, the parameters, the rejected-solution
 * records and the code. It cannot read the answer key. This process reads the
 * answer key only after retrieval has finished, to score the results.
 *
 * Metrics, per method and mode: hit@1, hit@5 and MRR@10, where a retrieved
 * repair is relevant when it touched a file the real fix touched. The report
 * compares the system against each baseline with paired per-case deltas and a
 * 95% bootstrap interval that resamples issues (cases of one issue move
 * together). Exit 0 when every contamination check passes, 1 otherwise.
 *
 * What this measures is the ranking of this repository's own past commits on
 * a synthetic-in-construction task. It does not qualify any capability.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const DATA = path.join(HERE, "data");
export const ANSWER_KEY = path.join(DATA, "answer-key.json");
export const PARAMS = path.join(HERE, "params.json");
const RUNNER = path.join(HERE, "run-retrieval.mjs");
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** Files the retrieval process may read. The answer key is deliberately absent. */
export function retrievalReadSet() {
  return [
    path.join(DATA, "corpus.json"), path.join(DATA, "cases.json"), PARAMS,
    path.join(HERE, "retrieve.mjs"), RUNNER,
    path.join(ROOT, "tools/intel/memory/negative-knowledge.mjs"), path.join(ROOT, "tools/intel/memory/rejected"),
  ];
}

/** Run retrieval in a separate, permission-restricted process. */
export function runRetrieval(args, { timeoutMs = 120000 } = {}) {
  const r = spawnSync(process.execPath, ["--no-warnings", "--permission", ...retrievalReadSet().map((p) => "--allow-fs-read=" + p), RUNNER, ...args],
    { cwd: HERE, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1 << 28, env: { PATH: process.env.PATH || "/usr/bin:/bin" } });
  if (r.status !== 0) throw new Error(`retrieval process failed (exit ${r.status}): ${(r.stderr || "").split("\n")[0]}`);
  return JSON.parse(r.stdout);
}

export function tuneDigest(cases) {
  return "sha256:" + sha(cases.filter((c) => c.split === "tune").map((c) => c.id).sort().join(","));
}

/* ---------- scoring ---------- */
export function scoreCase(repairs, gold, corpusById) {
  const g = new Set(gold);
  const rel = repairs.map((x) => (corpusById.get(x.id)?.files || []).some((f) => g.has(f)));
  const first = rel.indexOf(true);
  return { hit1: rel[0] ? 1 : 0, hit5: rel.slice(0, 5).some(Boolean) ? 1 : 0, mrr10: first >= 0 && first < 10 ? 1 / (first + 1) : 0 };
}
const METRICS = ["hit1", "hit5", "mrr10"];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

function mulberry32(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Paired deltas with an issue-clustered bootstrap. pairs: [{issue, delta}] */
export function pairedDelta(pairs, { resamples = 2000, seed = 1110 } = {}) {
  const byIssue = new Map();
  for (const p of pairs) { if (!byIssue.has(p.issue)) byIssue.set(p.issue, []); byIssue.get(p.issue).push(p.delta); }
  const groups = [...byIssue.keys()].sort().map((k) => byIssue.get(k));
  const rnd = mulberry32(seed);
  const stats = [];
  for (let i = 0; i < resamples; i++) {
    let s = 0, n = 0;
    for (let j = 0; j < groups.length; j++) { const g = groups[Math.floor(rnd() * groups.length)]; for (const d of g) { s += d; n++; } }
    stats.push(n ? s / n : 0);
  }
  stats.sort((a, b) => a - b);
  const d = pairs.map((p) => p.delta);
  return { mean_delta: r4(mean(d)), ci95: [r4(stats[Math.floor(0.025 * resamples)]), r4(stats[Math.floor(0.975 * resamples) - 1])],
    wins: d.filter((x) => x > 0).length, losses: d.filter((x) => x < 0).length, ties: d.filter((x) => x === 0).length, cases: d.length, issues: groups.length };
}

/* ---------- contamination checks ---------- */
export function contamination({ results, cases, allCases, corpus, key, issues, params, retrievalText }) {
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const out = [];
  const add = (id, ok, detail) => out.push({ id, ok: !!ok, detail });
  const future = results.flatMap((r) => r.repairs.filter((x) => Date.parse(x.time) >= Date.parse(caseById.get(r.case).cutoff)).map((x) => ({ case: r.case, id: x.id })));
  add("no_future_records", future.length === 0, { violations: future.length });
  const leaks = results.filter((r) => r.repairs.some((x) => x.commit === key.cases[r.case].fix_commit)).map((r) => r.case);
  add("fix_commit_never_retrieved", leaks.length === 0, { violations: leaks.length });
  const wrongPool = results.filter((r) => {
    const c = caseById.get(r.case);
    const n = corpus.records.filter((x) => Date.parse(x.time) < Date.parse(c.cutoff) && !(r.strict && x.issues.includes(c.issue))).length;
    return n !== r.considered;
  }).length;
  add("statistics_from_records_before_cutoff_only", wrongPool === 0, { mismatched_pools: wrongPool });
  const strictLeak = results.filter((r) => r.strict && r.repairs.some((x) => corpus.records.find((y) => y.id === x.id)?.issues.includes(caseById.get(r.case).issue))).length;
  add("strict_mode_excludes_same_issue", strictLeak === 0, { violations: strictLeak });
  const probe = runRetrieval(["--probe-read", ANSWER_KEY]);
  const src = ["retrieve.mjs", "run-retrieval.mjs"].map((f) => fs.readFileSync(path.join(HERE, f), "utf8")).join("\n");
  add("answer_key_unreadable_by_retriever", probe.readable === false && !/answer-key/.test(src), { runtime_readable: probe.readable, named_in_retriever_source: /answer-key/.test(src) });
  const canaryHits = [["corpus", fs.readFileSync(path.join(DATA, "corpus.json"), "utf8")], ["cases", fs.readFileSync(path.join(DATA, "cases.json"), "utf8")],
    ["retrieval_output", retrievalText], ["retriever_source", src]].filter(([, t]) => t.includes(key.canary)).map(([k]) => k);
  add("canary_absent_outside_answer_key", canaryHits.length === 0, { found_in: canaryHits });
  // Split checks look at every case, not only the ones being scored.
  const tuneIssues = new Set(allCases.filter((c) => c.split === "tune").map((c) => c.issue));
  const overlap = allCases.filter((c) => c.split === "heldout" && tuneIssues.has(c.issue)).length;
  add("split_disjoint_by_issue", tuneIssues.size > 0 && overlap === 0, { tune_issues: tuneIssues.size, heldout_cases_sharing_a_tune_issue: overlap });
  add("params_tuned_on_tune_split_only", params.tuning_cases_digest === tuneDigest(allCases), { recorded: params.tuning_cases_digest, expected: tuneDigest(allCases) });
  const created = new Map(issues.issues.map((i) => ["#" + i.n, i.created_at]));
  const late = cases.filter((c) => !(Date.parse(created.get(c.issue)) < Date.parse(c.cutoff))).length;
  add("query_written_before_fix", late === 0, { violations: late });
  const shaInQuery = cases.filter((c) => c.query.includes(key.cases[c.id].fix_commit.slice(0, 7))).length;
  add("fix_commit_not_in_query", shaInQuery === 0, { violations: shaInQuery });
  // Disclosure, not a failure: titles that name a gold file make those cases easier.
  const named = cases.filter((c) => key.cases[c.id].gold_files.some((f) => c.query.toLowerCase().includes(path.basename(f, ".js").toLowerCase()) && path.basename(f, ".js").length > 4)).length;
  out.push({ id: "disclosure_query_names_a_gold_file", ok: true, detail: { cases: named, of: cases.length } });
  return out;
}

/* ---------- evaluation ---------- */
export function evaluate({ split = "heldout", params } = {}) {
  const casesDoc = read(path.join(DATA, "cases.json")), corpus = read(path.join(DATA, "corpus.json")), issues = read(path.join(DATA, "issues.json"));
  const prm = params || read(PARAMS);
  const args = ["--split", split, ...(params ? ["--params", JSON.stringify(params.params)] : [])];
  const retrieval = runRetrieval(args);
  const retrievalText = JSON.stringify(retrieval);
  const key = read(ANSWER_KEY); // read only after retrieval has finished
  const cases = casesDoc.cases.filter((c) => c.split === split);
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const corpusById = new Map(corpus.records.map((r) => [r.id, r]));
  const per = {};
  for (const r of retrieval.results) {
    const k = `${r.method}${r.strict ? ":strict" : ""}`;
    (per[k] ||= []).push({ case: r.case, issue: caseById.get(r.case).issue, ...scoreCase(r.repairs, key.cases[r.case].gold_files, corpusById) });
  }
  for (const v of Object.values(per)) v.sort((a, b) => (a.case < b.case ? -1 : 1));
  const summary = Object.fromEntries(Object.entries(per).sort().map(([k, v]) => [k, Object.fromEntries(METRICS.map((m) => [m, r4(mean(v.map((x) => x[m])))]))]));
  const comparisons = {};
  for (const mode of ["", ":strict"]) for (const base of ["lexical", "recency"]) for (const m of METRICS) {
    const s = per["system" + mode], b = per[base + mode];
    comparisons[`system${mode} vs ${base}${mode} (${m})`] = pairedDelta(s.map((x, i) => ({ issue: x.issue, delta: x[m] - b[i][m] })));
  }
  const checks = contamination({ results: retrieval.results, cases, allCases: casesDoc.cases, corpus, key, issues, params: prm, retrievalText });
  const rejectedSeen = retrieval.results.reduce((n, r) => n + r.rejected.length + r.retired.length, 0);
  return {
    schema: "intel.replay-report/1", split, audited_commit: corpus.audited_commit,
    corpus: { records: corpus.records.length, cases: cases.length, issues: new Set(cases.map((c) => c.issue)).size },
    params: prm.params, summary, comparisons, contamination: checks,
    rejected_solutions_listed: rejectedSeen,
    statement: "Measured on this repository's own history with a file-overlap relevance proxy. Not a qualified capability; no model is involved.",
  };
}

export function tune() {
  const grid = [];
  for (const k1 of [0.9, 1.2, 1.6]) for (const b of [0.5, 0.75]) for (const w_path of [0, 0.5, 1, 2]) {
    const params = { k1, b, w_subject: 1, w_path };
    const rep = evaluate({ split: "tune", params: { params, tuning_cases_digest: tuneDigest(read(path.join(DATA, "cases.json")).cases) } });
    grid.push({ params, mrr10: rep.summary.system.mrr10, hit5: rep.summary.system.hit5 });
  }
  grid.sort((a, b) => b.mrr10 - a.mrr10 || b.hit5 - a.hit5 || JSON.stringify(a.params).localeCompare(JSON.stringify(b.params)));
  return { schema: "intel.replay-params/1", params: grid[0].params, objective: "system MRR@10 on the tune split",
    tuning_cases_digest: tuneDigest(read(path.join(DATA, "cases.json")).cases), grid };
}

function table(rep) {
  const lines = [`split ${rep.split}: ${rep.corpus.cases} cases over ${rep.corpus.issues} issues; corpus ${rep.corpus.records} repairs`];
  lines.push("method            hit@1   hit@5   MRR@10");
  for (const [k, v] of Object.entries(rep.summary)) lines.push(`${k.padEnd(17)} ${v.hit1.toFixed(4)}  ${v.hit5.toFixed(4)}  ${v.mrr10.toFixed(4)}`);
  for (const [k, v] of Object.entries(rep.comparisons)) lines.push(`${k.padEnd(44)} Δ ${v.mean_delta >= 0 ? "+" : ""}${v.mean_delta.toFixed(4)} [${v.ci95[0]}, ${v.ci95[1]}]  W/L/T ${v.wins}/${v.losses}/${v.ties}`);
  for (const c of rep.contamination) lines.push(`${c.ok ? "ok  " : "FAIL"} ${c.id} ${JSON.stringify(c.detail)}`);
  lines.push(rep.statement);
  return lines.join("\n");
}

async function main(argv) {
  let json = false, out = null, doTune = false, write = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--out") out = argv[++i];
    else if (a === "--tune") doTune = true;
    else if (a === "--write") write = true;
    else { console.error(`unknown argument ${a}`); return 2; }
  }
  if (doTune) {
    const t = tune();
    if (write) fs.writeFileSync(PARAMS, JSON.stringify(t, null, 1) + "\n");
    console.log(JSON.stringify({ chosen: t.params, top: t.grid.slice(0, 5) }));
    return 0;
  }
  const rep = evaluate();
  if (out) fs.writeFileSync(out, JSON.stringify(rep, null, 1) + "\n");
  console.log(json ? JSON.stringify(rep, null, 1) : table(rep));
  return rep.contamination.every((c) => c.ok) ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
