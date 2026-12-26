#!/usr/bin/env node
/* Held-out historical replay of repair retrieval (INT-042, #1110).
 *
 *   node tools/intel/replay/evaluate.mjs [--json] [--out <file>]   held-out evaluation and contamination checks
 *   node tools/intel/replay/evaluate.mjs --tune [--write]          grid search on the tune split only
 *
 * Internal engineering-intelligence tooling; offline. Retrieval runs once per
 * case in a separate Node process (run-retrieval.mjs) under the permission
 * model, allowed to read only its own code. The evaluator hands each process,
 * on stdin, only what existed before that case's cutoff: the corpus records
 * strictly before the cutoff (so never the fixing commit) and the rejected
 * solutions recorded before it. The process cannot open the corpus, the
 * cases, the parameters or the answer key. This process reads the answer key
 * only after retrieval has finished, to score the results, and re-runs every
 * case in-process to confirm the child's output is what the audited code
 * produces on that input.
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
import { runCase } from "./run-retrieval.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const DATA = path.join(HERE, "data");
export const ANSWER_KEY = path.join(DATA, "answer-key.json");
export const PARAMS = path.join(HERE, "params.json");
export const DATA_FILES = Object.freeze([ANSWER_KEY, path.join(DATA, "corpus.json"), path.join(DATA, "cases.json"), path.join(DATA, "issues.json"), PARAMS]);
const RUNNER = path.join(HERE, "run-retrieval.mjs");
const REJECTED_DIR = path.join(ROOT, "tools/intel/memory/rejected");
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** Files the retrieval process may read: its own code only. No data file. */
export function retrievalReadSet() {
  return [path.join(HERE, "retrieve.mjs"), RUNNER, path.join(ROOT, "tools/intel/memory/negative-knowledge.mjs"), path.join(ROOT, "tools/intel/lib/identity.mjs")];
}
function spawnRetrieval(args, input, readSet = retrievalReadSet(), timeoutMs = 60000) {
  const r = spawnSync(process.execPath, ["--no-warnings", "--permission", ...readSet.map((p) => "--allow-fs-read=" + p), RUNNER, ...args],
    { cwd: HERE, encoding: "utf8", input, timeout: timeoutMs, maxBuffer: 1 << 28, env: { PATH: process.env.PATH || "/usr/bin:/bin" } });
  if (r.status !== 0) throw new Error(`retrieval process failed (exit ${r.status}): ${(r.stderr || "").split("\n")[0]}`);
  return JSON.parse(r.stdout);
}
/** Ask a permission-restricted retrieval process whether it can read a path. */
export function probeRead(p, readSet) { return spawnRetrieval(["--probe-read", p], "", readSet).readable; }

/** INT-041 records, each a regular file (not a link) directly in the directory. Read by the evaluator only. */
export function loadRejected(dir = REJECTED_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const p = path.join(dir, f);
    if (!fs.lstatSync(p).isFile()) throw new Error(`rejected record ${f} is not a regular file`);
    return read(p);
  });
}

/** What one retrieval process receives: only what existed before the case's cutoff. */
export function caseInput(c, corpus, rejected, params, k = 10) {
  const t = Date.parse(c.cutoff);
  if (!Number.isFinite(t)) throw new TypeError("cutoff must be an ISO time");
  return {
    case: { id: c.id, query: c.query, cutoff: c.cutoff, issue: c.issue },
    records: corpus.records.filter((r) => Date.parse(r.time) < t),
    rejected: rejected.filter((r) => Date.parse(r.provenance?.recorded_at) < t),
    params, k,
  };
}

/** Run retrieval for every case of a split, one restricted process per case. */
export function retrieveSplit({ split, params, corpus, cases, rejected = loadRejected() }) {
  const inputs = new Map(), results = [];
  for (const c of cases.filter((x) => x.split === split)) {
    const input = caseInput(c, corpus, rejected, params);
    const out = spawnRetrieval([], JSON.stringify(input));
    if (out.case !== c.id) throw new Error("retrieval process answered for another case");
    inputs.set(c.id, input);
    results.push(...out.results);
  }
  return { inputs, results };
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
export function contamination({ results, inputs, cases, allCases, corpus, key, issues, params, tuneReplay, retrievalText, probe = probeRead }) {
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const recById = new Map(corpus.records.map((r) => [r.id, r]));
  const out = [];
  const add = (id, ok, detail) => out.push({ id, ok: !!ok, detail });
  const future = results.flatMap((r) => r.repairs.filter((x) => Date.parse(x.time) >= Date.parse(caseById.get(r.case).cutoff)).map((x) => ({ case: r.case, id: x.id })));
  add("no_future_records", future.length === 0, { violations: future.length });
  const leaks = results.filter((r) => r.repairs.some((x) => x.commit === key.cases[r.case].fix_commit)).map((r) => r.case);
  add("fix_commit_never_retrieved", leaks.length === 0, { violations: leaks.length });
  // What each retrieval process was given: only records and rejections from before the cutoff, never the fix.
  let badInput = 0, fixGiven = 0, notFromCorpus = 0;
  for (const c of cases) {
    const inp = inputs.get(c.id), t = Date.parse(c.cutoff);
    if (!inp) { badInput++; continue; }
    if (inp.records.some((r) => !(Date.parse(r.time) < t)) || inp.rejected.some((r) => !(Date.parse(r.provenance?.recorded_at) < t))) badInput++;
    if (inp.records.some((r) => r.commit === key.cases[c.id].fix_commit)) fixGiven++;
    if (inp.records.some((r) => JSON.stringify(recById.get(r.id)) !== JSON.stringify(r))) notFromCorpus++;
  }
  add("retriever_given_only_records_before_cutoff", badInput === 0 && fixGiven === 0 && notFromCorpus === 0, { cases_with_later_input: badInput, cases_given_the_fix: fixGiven, records_not_from_corpus: notFromCorpus });
  const wrongPool = results.filter((r) => {
    const c = caseById.get(r.case), inp = inputs.get(r.case);
    const n = inp ? inp.records.filter((x) => !(r.strict && x.issues.includes(c.issue))).length : -1;
    return n !== r.considered;
  }).length;
  add("considered_equals_input", wrongPool === 0, { mismatched_pools: wrongPool });
  // The child's output must be exactly what the audited code produces on the same input.
  const byCase = new Map();
  for (const r of results) { if (!byCase.has(r.case)) byCase.set(r.case, []); byCase.get(r.case).push(r); }
  const diverged = cases.filter((c) => !inputs.get(c.id) || JSON.stringify(runCase(inputs.get(c.id))) !== JSON.stringify(byCase.get(c.id) || [])).length;
  add("rankings_reproduce_in_process", diverged === 0, { diverging_cases: diverged });
  const strictLeak = results.filter((r) => r.strict && r.repairs.some((x) => recById.get(x.id)?.issues.includes(caseById.get(r.case).issue))).length;
  add("strict_mode_excludes_same_issue", strictLeak === 0, { violations: strictLeak });
  const readable = DATA_FILES.filter((p) => probe(p)).map((p) => path.basename(p));
  const control = probe(RUNNER);
  const src = ["retrieve.mjs", "run-retrieval.mjs"].map((f) => fs.readFileSync(path.join(HERE, f), "utf8")).join("\n");
  add("retriever_cannot_read_data_files", readable.length === 0 && control === true && !/answer-key|corpus\.json|cases\.json/.test(src),
    { readable_data_files: readable, probe_control_reads_own_code: control, data_file_named_in_retriever_source: /answer-key|corpus\.json|cases\.json/.test(src) });
  const canaryHits = [["corpus", fs.readFileSync(path.join(DATA, "corpus.json"), "utf8")], ["cases", fs.readFileSync(path.join(DATA, "cases.json"), "utf8")],
    ["retrieval_output", retrievalText], ["retriever_source", src]].filter(([, t]) => t.includes(key.canary)).map(([k]) => k);
  add("canary_absent_outside_answer_key", canaryHits.length === 0, { found_in: canaryHits });
  // Split checks look at every case, not only the ones being scored.
  const tuneIssues = new Set(allCases.filter((c) => c.split === "tune").map((c) => c.issue));
  const overlap = allCases.filter((c) => c.split === "heldout" && tuneIssues.has(c.issue)).length;
  add("split_disjoint_by_issue", tuneIssues.size > 0 && overlap === 0, { tune_issues: tuneIssues.size, heldout_cases_sharing_a_tune_issue: overlap });
  // The chosen parameters are the best of the recorded grid, and re-running them on the tune split reproduces the recorded score.
  const grid = Array.isArray(params.grid) ? params.grid : [];
  const best = grid.reduce((m, g) => (g.mrr10 > m ? g.mrr10 : m), -Infinity);
  const chosen = grid.find((g) => JSON.stringify(g.params) === JSON.stringify(params.params));
  add("params_reproduce_on_tune_split", params.tuning_cases_digest === tuneDigest(allCases) && chosen && chosen.mrr10 === best && tuneReplay?.mrr10 === chosen.mrr10,
    { digest_matches: params.tuning_cases_digest === tuneDigest(allCases), recorded_tune_mrr10: chosen?.mrr10 ?? null, grid_best: Number.isFinite(best) ? best : null, replayed_tune_mrr10: tuneReplay?.mrr10 ?? null });
  const created = new Map(issues.issues.map((i) => ["#" + i.n, i.created_at]));
  const late = cases.filter((c) => !(Date.parse(created.get(c.issue)) < Date.parse(c.cutoff))).length;
  add("query_written_before_fix", late === 0, { violations: late });
  const shaInQuery = cases.filter((c) => c.query.includes(key.cases[c.id].fix_commit.slice(0, 7))).length;
  add("fix_commit_not_in_query", shaInQuery === 0, { violations: shaInQuery });
  // Disclosures, not failures.
  const named = cases.filter((c) => key.cases[c.id].gold_files.some((f) => c.query.toLowerCase().includes(path.basename(f, ".js").toLowerCase()) && path.basename(f, ".js").length > 4)).length;
  out.push({ id: "disclosure_query_names_a_gold_file", ok: true, detail: { cases: named, of: cases.length } });
  let withSame = 0, sameRelevant = 0;
  for (const c of cases) {
    const same = (inputs.get(c.id)?.records || []).filter((r) => r.issues.includes(c.issue));
    if (!same.length) continue;
    withSame++;
    const g = new Set(key.cases[c.id].gold_files);
    if (same.some((r) => r.files.some((f) => g.has(f)))) sameRelevant++;
  }
  out.push({ id: "disclosure_same_issue_history", ok: true, detail: { cases_with_earlier_same_issue_commit: withSame, of_which_a_same_issue_commit_is_relevant: sameRelevant, of: cases.length } });
  return out;
}

/* ---------- evaluation ---------- */
function scoreSplit(results, cases, key, corpus) {
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const corpusById = new Map(corpus.records.map((r) => [r.id, r]));
  const per = {};
  for (const r of results) {
    const k = `${r.method}${r.strict ? ":strict" : ""}`;
    (per[k] ||= []).push({ case: r.case, issue: caseById.get(r.case).issue, ...scoreCase(r.repairs, key.cases[r.case].gold_files, corpusById) });
  }
  for (const v of Object.values(per)) v.sort((a, b) => (a.case < b.case ? -1 : 1));
  const summary = Object.fromEntries(Object.entries(per).sort().map(([k, v]) => [k, Object.fromEntries(METRICS.map((m) => [m, r4(mean(v.map((x) => x[m])))]))]));
  return { per, summary };
}

export function evaluate({ split = "heldout", params, checks = true } = {}) {
  const casesDoc = read(path.join(DATA, "cases.json")), corpus = read(path.join(DATA, "corpus.json")), issues = read(path.join(DATA, "issues.json"));
  const prm = params || read(PARAMS);
  const rejected = loadRejected();
  const { inputs, results } = retrieveSplit({ split, params: prm.params, corpus, cases: casesDoc.cases, rejected });
  const retrievalText = JSON.stringify(results);
  const key = read(ANSWER_KEY); // read only after retrieval has finished
  const cases = casesDoc.cases.filter((c) => c.split === split);
  const { per, summary } = scoreSplit(results, cases, key, corpus);
  const comparisons = {};
  for (const mode of [":strict", ""]) for (const base of ["lexical", "recency"]) for (const m of METRICS) {
    const s = per["system" + mode], b = per[base + mode];
    if (s.length !== b.length || s.some((x, i) => x.case !== b[i].case)) throw new Error("invariant: paired comparison over different cases");
    comparisons[`system${mode} vs ${base}${mode} (${m})`] = pairedDelta(s.map((x, i) => ({ issue: x.issue, delta: x[m] - b[i][m] })));
  }
  const report = {
    schema: "intel.replay-report/2", split, audited_commit: corpus.audited_commit, range: corpus.range,
    corpus: { records: corpus.records.length, cases: cases.length, issues: new Set(cases.map((c) => c.issue)).size },
    params: prm.params, summary, comparisons,
    rejected_solutions_listed: results.reduce((n, r) => n + r.rejected.length + r.retired.length, 0),
    statement: "Measured on this repository's own history with a file-overlap relevance proxy. Not a qualified capability; no model is involved.",
  };
  if (!checks) return report;
  // Re-run the chosen parameters on the tune split to confirm the recorded tuning score.
  const tuneRun = retrieveSplit({ split: "tune", params: prm.params, corpus, cases: casesDoc.cases, rejected });
  const tuneReplay = { mrr10: scoreSplit(tuneRun.results, casesDoc.cases.filter((c) => c.split === "tune"), key, corpus).summary.system.mrr10 };
  report.contamination = contamination({ results, inputs, cases, allCases: casesDoc.cases, corpus, key, issues, params: prm, tuneReplay, retrievalText });
  return report;
}

export function tune() {
  const all = read(path.join(DATA, "cases.json")).cases;
  const grid = [];
  for (const k1 of [0.9, 1.2, 1.6]) for (const b of [0.5, 0.75]) for (const w_path of [0, 0.5, 1, 2]) {
    const params = { k1, b, w_subject: 1, w_path };
    const rep = evaluate({ split: "tune", params: { params }, checks: false });
    grid.push({ params, mrr10: rep.summary.system.mrr10, hit5: rep.summary.system.hit5 });
  }
  const key = (g) => JSON.stringify(g.params); // ties by code unit, not by locale
  grid.sort((a, b) => b.mrr10 - a.mrr10 || b.hit5 - a.hit5 || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { schema: "intel.replay-params/1", params: grid[0].params, objective: "system MRR@10 on the tune split",
    tuning_cases_digest: tuneDigest(all), grid };
}

function table(rep) {
  const lines = [`split ${rep.split}: ${rep.corpus.cases} cases over ${rep.corpus.issues} issues; corpus ${rep.corpus.records} repairs`];
  lines.push("method            hit@1   hit@5   MRR@10");
  for (const [k, v] of Object.entries(rep.summary)) lines.push(`${k.padEnd(17)} ${v.hit1.toFixed(4)}  ${v.hit5.toFixed(4)}  ${v.mrr10.toFixed(4)}`);
  for (const [k, v] of Object.entries(rep.comparisons)) lines.push(`${k.padEnd(44)} Δ ${v.mean_delta >= 0 ? "+" : ""}${v.mean_delta.toFixed(4)} [${v.ci95[0]}, ${v.ci95[1]}]  W/L/T ${v.wins}/${v.losses}/${v.ties}`);
  for (const c of rep.contamination || []) lines.push(`${c.ok ? "ok  " : "FAIL"} ${c.id} ${JSON.stringify(c.detail)}`);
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
