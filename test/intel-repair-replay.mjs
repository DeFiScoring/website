/* Repair retrieval and held-out historical replay (INT-042, #1110).
 *   node --import ./test/lib/net-guard.mjs test/intel-repair-replay.mjs
 * Offline. Runs the full held-out evaluation once (about 20 s).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { retrieve, visible, tokens, METHODS } from "../tools/intel/replay/retrieve.mjs";
import { evaluate, contamination, scoreCase, pairedDelta, tuneDigest, retrievalReadSet, runRetrieval, ANSWER_KEY } from "../tools/intel/replay/evaluate.mjs";
import { build, readCommits, splitOf, CANARY } from "../tools/intel/replay/build-corpus.mjs";
import { createMemory, contentDigest } from "../tools/intel/memory/negative-knowledge.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const D = (f) => path.join(root, "tools/intel/replay/data", f);
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const corpus = read(D("corpus.json")), casesDoc = read(D("cases.json")), key = read(D("answer-key.json")), issues = read(D("issues.json"));
const cases = casesDoc.cases;

/* ---------- frozen data ---------- */
{
  check("corpus: 546 repair records, each a commit touching worker/", corpus.records.length === 546 && corpus.records.every((r) => r.id === "rp1:" + r.commit && r.files.some((f) => f.startsWith("worker/"))));
  check("corpus records are knowledge candidates for evaluation, not admitted knowledge", corpus.knowledge_state === "knowledge-candidate");
  check("cases: 321 (259 heldout, 62 tune), ids sequential", cases.length === 321 && cases.filter((c) => c.split === "heldout").length === 259 && cases.every((c, i) => c.id === "case-" + String(i + 1).padStart(4, "0")));
  check("cases carry no fix commit and no gold files", cases.every((c) => Object.keys(c).sort().join() === "cutoff,id,issue,query,split"));
  check("the answer key covers every case and nothing else", Object.keys(key.cases).sort().join() === cases.map((c) => c.id).sort().join());
  check("split follows the issue digest rule", cases.every((c) => c.split === splitOf(Number(c.issue.slice(1)))));
  check("canary recorded only in the answer key", key.canary === CANARY && !JSON.stringify(corpus).includes(CANARY) && !JSON.stringify(casesDoc).includes(CANARY));
  const commits = readCommits();
  if (commits) {
    const re = build(commits, issues.issues);
    check("committed corpus, cases and answer key rebuild identically from local history", JSON.stringify(re.corpus) === JSON.stringify(corpus) &&
      JSON.stringify(re.cases) === JSON.stringify(casesDoc) && JSON.stringify(re.answerKey) === JSON.stringify(key));
  } else check("audited commit not in local history: rebuild skipped (recorded, not passed silently)", true);
}

/* ---------- retrieval unit ---------- */
{
  const c = cases.find((x) => x.split === "heldout");
  const v = visible(corpus.records, c.cutoff);
  check("visible(): only records strictly before the cutoff", v.length > 0 && v.every((r) => Date.parse(r.time) < Date.parse(c.cutoff)));
  check("visible(): an invalid cutoff throws rather than returning everything", (() => { try { visible(corpus.records, "soon"); return false; } catch { return true; } })());
  for (const method of METHODS) {
    const r = retrieve(c, corpus, { method });
    check(`${method}: at most 10 results, all before the cutoff, each with git provenance`, r.repairs.length <= 10 &&
      r.repairs.every((x) => Date.parse(x.time) < Date.parse(c.cutoff) && x.provenance.source === "git" && x.provenance.commit === x.commit));
  }
  check("tokens(): stems, drops stop words and numbers", tokens("Fixes the 304 handlers for caching").join() === "fix,cach");
  const planted = { records: [...corpus.records, { id: "rp1:" + "f".repeat(40), commit: "f".repeat(40), time: "2099-01-01T00:00:00Z", subject: c.query, files: ["worker/x.js"], issues: [] }] };
  check("a planted future record that matches the query exactly is never retrieved", !retrieve(c, planted).repairs.some((x) => x.commit === "f".repeat(40)));
  const pastMatch = { records: [{ id: "rp1:" + "e".repeat(40), commit: "e".repeat(40), time: "2000-01-01T00:00:00Z", subject: "zzqx unique", files: ["worker/a.js"], issues: [] },
    { id: "rp1:" + "d".repeat(40), commit: "d".repeat(40), time: "2000-01-02T00:00:00Z", subject: "other", files: ["worker/b.js"], issues: [] }] };
  const df = retrieve({ query: "zzqx", cutoff: "2001-01-01T00:00:00Z" }, pastMatch, { method: "lexical" });
  check("lexical ranks a matching record and omits non-matching ones", df.repairs.length === 1 && df.repairs[0].commit === "e".repeat(40));
  const futureStats = { records: [...pastMatch.records, ...Array.from({ length: 50 }, (_, i) => ({ id: "rp1:" + String(i).padStart(40, "a"), commit: String(i).padStart(40, "a"), time: "2050-01-01T00:00:00Z", subject: "zzqx", files: ["worker/c.js"], issues: [] }))] };
  check("statistics come from the past only: 50 future records do not change a past ranking's scores",
    JSON.stringify(retrieve({ query: "zzqx", cutoff: "2001-01-01T00:00:00Z" }, futureStats, { method: "lexical" }).repairs) === JSON.stringify(df.repairs));
  const s1 = retrieve(c, corpus), s2 = retrieve(c, corpus);
  check("retrieval is deterministic", JSON.stringify(s1) === JSON.stringify(s2));
  const strict = cases.find((x) => corpus.records.some((r) => r.issues.includes(x.issue) && Date.parse(r.time) < Date.parse(x.cutoff)));
  check("strict mode removes earlier records of the same issue", retrieve(strict, corpus, { strict: true, k: 546 }).repairs.every((x) => !corpus.records.find((r) => r.id === x.id).issues.includes(strict.issue)) &&
    retrieve(strict, corpus, { strict: true }).considered < retrieve(strict, corpus).considered);
}

/* ---------- rejected solutions stay separate ---------- */
{
  const rec = read(path.join(root, "tools/intel/memory/rejected/freshness-withhold-boundary-inclusive.json"));
  const mem = createMemory(); mem.add(rec);
  const q = { query: "freshness boundary inclusive withhold", cutoff: "2026-12-20T00:00:00Z" };
  const after = retrieve(q, corpus, { memory: mem, includeCandidates: true });
  check("after it was recorded, the rejection is listed in its own list, labelled REJECTED", after.rejected.length === 1 && after.rejected[0].label === "REJECTED" && after.rejected[0].id === rec.id);
  check("a rejection never appears among repairs", !after.repairs.some((x) => x.id === rec.id || x.id.startsWith("rs1:")));
  const before = retrieve({ ...q, cutoff: "2026-12-18T00:00:00Z" }, corpus, { memory: mem, includeCandidates: true });
  check("before it was recorded, the rejection is not visible (cutoff applies to negative knowledge too)", before.rejected.length === 0 && before.retired.length === 0);
  const unadmitted = retrieve(q, corpus, { memory: mem });
  check("without admission or includeCandidates, no rejection is served", unadmitted.rejected.length === 0);
  const adm = { id: rec.id, digest: contentDigest(rec), state: "admitted", reviewer: "synthetic-reviewer", submitter: "synthetic-submitter" };
  check("with an independent admission it is served as admitted", retrieve(q, corpus, { memory: mem, admissions: [adm] }).rejected[0]?.provenance.admitted === true);
}

/* ---------- scoring and statistics ---------- */
{
  const byId = new Map([["a", { files: ["worker/x.js"] }], ["b", { files: ["worker/y.js"] }]]);
  const s = scoreCase([{ id: "b" }, { id: "a" }], ["worker/x.js"], byId);
  check("scoreCase: relevant at rank 2 gives hit1 0, hit5 1, MRR 0.5", s.hit1 === 0 && s.hit5 === 1 && s.mrr10 === 0.5, s);
  check("scoreCase: nothing relevant scores 0", scoreCase([{ id: "b" }], ["worker/x.js"], byId).mrr10 === 0);
  const pd = pairedDelta([{ issue: "#1", delta: 1 }, { issue: "#1", delta: 1 }, { issue: "#2", delta: 0 }, { issue: "#3", delta: -1 }]);
  check("pairedDelta: mean, wins/losses/ties and issue count", pd.mean_delta === 0.25 && pd.wins === 2 && pd.losses === 1 && pd.ties === 1 && pd.issues === 3, pd);
  check("pairedDelta: deterministic for a fixed seed", JSON.stringify(pd) === JSON.stringify(pairedDelta([{ issue: "#1", delta: 1 }, { issue: "#1", delta: 1 }, { issue: "#2", delta: 0 }, { issue: "#3", delta: -1 }])));
  check("pairedDelta: an all-zero difference has a zero interval", JSON.stringify(pairedDelta([{ issue: "#1", delta: 0 }, { issue: "#2", delta: 0 }]).ci95) === "[0,0]");
}

/* ---------- answer-key isolation ---------- */
{
  check("the retrieval read set does not include the answer key", !retrievalReadSet().includes(ANSWER_KEY));
  check("runtime: the retrieval process cannot read the answer key", runRetrieval(["--probe-read", ANSWER_KEY]).readable === false);
  check("runtime control: the same probe can read the corpus (the probe works)", runRetrieval(["--probe-read", D("corpus.json")]).readable === true);
  const src = ["retrieve.mjs", "run-retrieval.mjs"].map((f) => fs.readFileSync(path.join(root, "tools/intel/replay", f), "utf8")).join("\n");
  check("static: the retriever code never names the answer key or the canary", !/answer-key|answerKey|CANARY/.test(src));
}

/* ---------- held-out evaluation ---------- */
const rep = evaluate();
{
  check("every contamination check passes", rep.contamination.every((c) => c.ok), rep.contamination.filter((c) => !c.ok));
  check("eleven checks reported, including the disclosure", rep.contamination.length === 11);
  const committed = read(path.join(root, "docs/intel/repair-replay-report.json"));
  check("the committed report equals this run (deterministic)", JSON.stringify(committed) === JSON.stringify(rep));
  check("all six method/mode rows and twelve comparisons are reported", Object.keys(rep.summary).length === 6 && Object.keys(rep.comparisons).length === 12);
  check("the report says it is not a qualified capability", /Not a qualified capability/.test(rep.statement));
  check("held-out only: 259 cases over 127 issues", rep.corpus.cases === 259 && rep.corpus.issues === 127);
}

/* ---------- planted contamination is caught ---------- */
{
  const ho = cases.filter((c) => c.split === "heldout");
  const prm = read(path.join(root, "tools/intel/replay/params.json"));
  const fake = (mut) => {
    const rs = ho.slice(0, 3).map((c) => ({ case: c.id, method: "system", strict: false, considered: corpus.records.filter((r) => Date.parse(r.time) < Date.parse(c.cutoff)).length, repairs: [], rejected: [], retired: [] }));
    const ctx = { results: rs, cases: ho, allCases: cases, corpus, key, issues, params: prm, retrievalText: JSON.stringify(rs) };
    mut(ctx); return Object.fromEntries(contamination(ctx).map((c) => [c.id, c.ok]));
  };
  check("control: an empty planted run passes every check", Object.values(fake(() => {})).every(Boolean));
  const fut = corpus.records.find((r) => Date.parse(r.time) > Date.parse(ho[0].cutoff));
  check("a future record in the results fails no_future_records", fake((x) => { x.results[0].repairs = [{ id: fut.id, commit: fut.commit, time: fut.time }]; }).no_future_records === false);
  const fix = corpus.records.find((r) => r.commit === key.cases[ho[0].id].fix_commit);
  check("the fix commit in the results fails fix_commit_never_retrieved", fake((x) => { x.results[0].repairs = [{ id: fix.id, commit: fix.commit, time: fix.time }]; }).fix_commit_never_retrieved === false);
  check("statistics over the full corpus fail statistics_from_records_before_cutoff_only", fake((x) => { x.results[0].considered = corpus.records.length; }).statistics_from_records_before_cutoff_only === false);
  check("the canary in retrieval output fails canary_absent_outside_answer_key", fake((x) => { x.retrievalText += key.canary; }).canary_absent_outside_answer_key === false);
  check("parameters tuned on another set fail params_tuned_on_tune_split_only", fake((x) => { x.params = { ...prm, tuning_cases_digest: tuneDigest(cases.map((c) => ({ ...c, split: "tune" }))) }; }).params_tuned_on_tune_split_only === false);
  check("a held-out case sharing a tune issue fails split_disjoint_by_issue", fake((x) => { const t = cases.find((c) => c.split === "tune"); x.allCases = [...cases, { ...ho[0], issue: t.issue }]; }).split_disjoint_by_issue === false);
  check("a query written after its fix fails query_written_before_fix", fake((x) => { x.issues = { issues: issues.issues.map((i) => "#" + i.n === ho[0].issue ? { ...i, created_at: "2099-01-01T00:00:00Z" } : i) }; }).query_written_before_fix === false);
  check("the fix commit in a query fails fix_commit_not_in_query", fake((x) => { x.cases = x.cases.map((c, i) => (i === 0 ? { ...c, query: c.query + " " + key.cases[c.id].fix_commit.slice(0, 7) } : c)); }).fix_commit_not_in_query === false);
  const strictCase = ho.find((c) => corpus.records.some((r) => r.issues.includes(c.issue) && Date.parse(r.time) < Date.parse(c.cutoff)));
  const same = corpus.records.find((r) => r.issues.includes(strictCase.issue) && Date.parse(r.time) < Date.parse(strictCase.cutoff));
  check("a same-issue record in strict results fails strict_mode_excludes_same_issue", fake((x) => {
    x.results = [{ case: strictCase.id, method: "system", strict: true, considered: corpus.records.filter((r) => Date.parse(r.time) < Date.parse(strictCase.cutoff) && !r.issues.includes(strictCase.issue)).length, repairs: [{ id: same.id, commit: same.commit, time: same.time }], rejected: [], retired: [] }];
  }).strict_mode_excludes_same_issue === false);
  const leak = spawnSync(process.execPath, ["--no-warnings", "--permission", ...[...retrievalReadSet(), ANSWER_KEY].map((p) => "--allow-fs-read=" + p),
    path.join(root, "tools/intel/replay/run-retrieval.mjs"), "--probe-read", ANSWER_KEY], { encoding: "utf8" });
  check("control: granting the answer key makes the probe report it readable (so the check can fail)", JSON.parse(leak.stdout).readable === true);
}

/* ---------- static ---------- */
{
  const dir = path.join(root, "tools/intel/replay");
  const srcs = ["retrieve.mjs", "run-retrieval.mjs", "evaluate.mjs", "build-corpus.mjs"].map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  check("no replay tool opens a socket or fetches a URL", srcs.every((s) => !/\bfetch\s*\(/.test(s) && !/node:(net|http|https|tls|dgram)/.test(s)));
  const doc = fs.readFileSync(path.join(root, "docs/intel/repair-replay.md"), "utf8");
  check("docs name every contamination check", rep.contamination.every((c) => doc.includes("`" + c.id + "`")));
  check("docs record the provisional dependencies INT-036, INT-039, INT-040 and INT-041", ["INT-036", "INT-039", "INT-040", "INT-041"].every((x) => doc.includes(x)));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-repair-replay checks passed`);
process.exit(nfail ? 1 : 0);
