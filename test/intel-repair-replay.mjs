/* Repair retrieval and held-out historical replay (INT-042, #1110).
 *   node --import ./test/lib/net-guard.mjs test/intel-repair-replay.mjs
 * Offline. Runs the full held-out evaluation once (about 35 s: one restricted process per case).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { retrieve, visible, tokens, METHODS } from "../tools/intel/replay/retrieve.mjs";
import { evaluate, contamination, scoreCase, pairedDelta, tuneDigest, retrievalReadSet, probeRead, caseInput, loadRejected, ANSWER_KEY, DATA_FILES } from "../tools/intel/replay/evaluate.mjs";
import { runCase } from "../tools/intel/replay/run-retrieval.mjs";
import { build, readHistory, splitOf, CANARY, BASE } from "../tools/intel/replay/build-corpus.mjs";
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
  check("corpus: 545 repair records, each a commit touching worker/", corpus.records.length === 545 && corpus.records.every((r) => r.id === "rp1:" + r.commit && r.files.some((f) => f.startsWith("worker/"))));
  check("corpus records are knowledge candidates for evaluation, not admitted knowledge", corpus.knowledge_state === "knowledge-candidate");
  check("cases: 321 (259 heldout, 62 tune), ids sequential", cases.length === 321 && cases.filter((c) => c.split === "heldout").length === 259 && cases.every((c, i) => c.id === "case-" + String(i + 1).padStart(4, "0")));
  check("cases carry no fix commit and no gold files", cases.every((c) => Object.keys(c).sort().join() === "cutoff,id,issue,query,split"));
  check("the answer key covers every case and nothing else", Object.keys(key.cases).sort().join() === cases.map((c) => c.id).sort().join());
  check("split follows the issue digest rule", cases.every((c) => c.split === splitOf(Number(c.issue.slice(1)))));
  check("canary recorded only in the answer key", key.canary === CANARY && !JSON.stringify(corpus).includes(CANARY) && !JSON.stringify(casesDoc).includes(CANARY));
  check("the range base (a graft root in shallow clones) is not a record", !corpus.records.some((r) => r.commit === BASE) && corpus.range.startsWith(BASE + ".."));
  const h = readHistory();
  if (!h.error) {
    const re = build(h.commits, issues.issues);
    check("committed corpus, cases and answer key rebuild identically from local history", JSON.stringify(re.corpus) === JSON.stringify(corpus) &&
      JSON.stringify(re.cases) === JSON.stringify(casesDoc) && JSON.stringify(re.answerKey) === JSON.stringify(key));
  } else check(`history not usable (${h.error}): rebuild skipped (recorded, not passed silently)`, true);
}

/* ---------- the build does not depend on clone depth ---------- */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "int042-git-"));
  const g = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "synthetic", GIT_AUTHOR_EMAIL: "synthetic", GIT_COMMITTER_NAME: "synthetic", GIT_COMMITTER_EMAIL: "synthetic" } });
  try {
    const src = path.join(tmp, "src");
    fs.mkdirSync(path.join(src, "worker"), { recursive: true });
    g(src, "init", "-q");
    const revs = [];
    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(path.join(src, "worker", `m${i}.js`), `// ${i}\n`);
      g(src, "add", "-A");
      const env = `2026-01-0${i}T00:00:00Z`;
      spawnSync("git", ["-C", src, "commit", "-q", "-m", `fix m${i} (#${i})`], { env: { ...process.env, GIT_AUTHOR_NAME: "synthetic", GIT_AUTHOR_EMAIL: "synthetic", GIT_COMMITTER_NAME: "synthetic", GIT_COMMITTER_EMAIL: "synthetic", GIT_AUTHOR_DATE: env, GIT_COMMITTER_DATE: env } });
      revs.push(g(src, "rev-parse", "HEAD").stdout.trim());
    }
    const head = revs[5], base = revs[1];
    const full = readHistory(head, src, base);
    const shallow = path.join(tmp, "shallow");
    g(tmp, "clone", "-q", "--depth", "4", "file://" + src, shallow); // keeps revs[2..5]; revs[2] becomes a graft root
    const sh = readHistory(head, shallow, base);
    check("synthetic repo: a full history yields exactly the commits after the base", full.commits?.length === 4 && !full.commits.some((c) => c.commit === base), full);
    check("synthetic repo: a clone that lacks the base is refused, not silently rebuilt from less history", /not in the local history/.test(sh.error || "") && !sh.commits, sh);
    const deep = path.join(tmp, "deep");
    g(tmp, "clone", "-q", "--depth", "5", "file://" + src, deep); // keeps revs[1..5]; the base is the graft root
    // Both ends are present, but the path between them is cut below revs[4].
    const gap = path.join(tmp, "gap");
    g(tmp, "clone", "-q", "--depth", "2", "file://" + src, gap);
    g(gap, "fetch", "-q", "--depth", "1", "origin", base);
    const gh = readHistory(head, gap, base);
    check("synthetic repo: both ends present but the path cut is refused, not read as an empty range", g(gap, "cat-file", "-e", base).status === 0 && /history is cut/.test(gh.error || "") && !gh.commits, gh);
    const dh = readHistory(head, deep, base);
    check("synthetic repo: a clone whose graft root is the base rebuilds identically to the full history", JSON.stringify(dh.commits) === JSON.stringify(full.commits), dh);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
  check("strict mode removes earlier records of the same issue", retrieve(strict, corpus, { strict: true, k: 545 }).repairs.every((x) => !corpus.records.find((r) => r.id === x.id).issues.includes(strict.issue)) &&
    retrieve(strict, corpus, { strict: true }).considered < retrieve(strict, corpus).considered);
}

/* ---------- rejected solutions stay separate ---------- */
{
  const rec = read(path.join(root, "tools/intel/memory/rejected/freshness-withhold-boundary-inclusive.json"));
  const mem = createMemory(); mem.add(rec);
  const around = (days) => new Date(Date.parse(rec.provenance.recorded_at) + days * 86400e3).toISOString().slice(0, 19) + "Z";
  const q = { query: "freshness boundary inclusive withhold", cutoff: around(1) };
  const after = retrieve(q, corpus, { memory: mem, includeCandidates: true });
  check("after it was recorded, the rejection is listed in its own list, labelled REJECTED", after.rejected.length === 1 && after.rejected[0].label === "REJECTED" && after.rejected[0].id === rec.id);
  check("a rejection never appears among repairs", !after.repairs.some((x) => x.id === rec.id || x.id.startsWith("rs1:")));
  const before = retrieve({ ...q, cutoff: around(-1) }, corpus, { memory: mem, includeCandidates: true });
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

/* ---------- retriever isolation ---------- */
{
  check("the retrieval read set is code only: no data file, no records directory", retrievalReadSet().every((p) => p.endsWith(".mjs")) && !retrievalReadSet().some((p) => DATA_FILES.includes(p)));
  for (const p of DATA_FILES) check(`runtime: the retrieval process cannot read ${path.basename(p)}`, probeRead(p) === false);
  check("runtime control: the same probe can read its own code (the probe works)", probeRead(path.join(root, "tools/intel/replay/run-retrieval.mjs")) === true);
  check("control: granting the answer key makes the probe report it readable (so the check can fail)", probeRead(ANSWER_KEY, [...retrievalReadSet(), ANSWER_KEY]) === true);
  const src = ["retrieve.mjs", "run-retrieval.mjs"].map((f) => fs.readFileSync(path.join(root, "tools/intel/replay", f), "utf8")).join("\n");
  check("static: the retriever code never names the answer key or the canary", !/answer-key|answerKey|CANARY/.test(src));
  const rejected = loadRejected();
  const c = cases.find((x) => x.split === "heldout");
  const inp = caseInput(c, corpus, rejected, { k1: 1.2, b: 0.75, w_subject: 1, w_path: 1 });
  check("caseInput: only records strictly before the cutoff, never the fix commit", inp.records.length > 0 && inp.records.every((r) => Date.parse(r.time) < Date.parse(c.cutoff)) &&
    !inp.records.some((r) => r.commit === key.cases[c.id].fix_commit) && inp.records.length === corpus.records.filter((r) => Date.parse(r.time) < Date.parse(c.cutoff)).length);
  check("caseInput: the fix commit's time equals the cutoff, so a non-strict comparison would leak it", corpus.records.find((r) => r.commit === key.cases[c.id].fix_commit)?.time === c.cutoff);
  check("caseInput: rejected solutions recorded after the cutoff are withheld", inp.rejected.every((r) => Date.parse(r.provenance.recorded_at) < Date.parse(c.cutoff)) &&
    caseInput({ ...c, cutoff: "2027-01-01T00:00:00Z" }, corpus, rejected, {}).rejected.length === rejected.length);
  const ln = fs.mkdtempSync(path.join(os.tmpdir(), "int042-rej-"));
  try {
    fs.symlinkSync("/etc/hostname", path.join(ln, "x.json"));
    check("loadRejected: a symbolic link in the records directory is refused", (() => { try { loadRejected(ln); return false; } catch (e) { return /not a regular file/.test(e.message); } })());
  } finally { fs.rmSync(ln, { recursive: true, force: true }); }
}

/* ---------- held-out evaluation ---------- */
const rep = evaluate();
{
  check("every contamination check passes", rep.contamination.every((c) => c.ok), rep.contamination.filter((c) => !c.ok));
  check("fourteen checks reported, including two disclosures", rep.contamination.length === 14);
  const same = rep.contamination.find((x) => x.id === "disclosure_same_issue_history").detail;
  check("same-issue history is disclosed with counts", same.of === 259 && same.cases_with_earlier_same_issue_commit > 0 && same.of_which_a_same_issue_commit_is_relevant <= same.cases_with_earlier_same_issue_commit, same);
  const committed = read(path.join(root, "docs/intel/repair-replay-report.json"));
  check("the committed report equals this run (deterministic)", JSON.stringify(committed) === JSON.stringify(rep));
  check("all six method/mode rows and twelve comparisons are reported", Object.keys(rep.summary).length === 6 && Object.keys(rep.comparisons).length === 12);
  check("the report says it is not a qualified capability", /Not a qualified capability/.test(rep.statement));
  check("held-out only: 259 cases over 127 issues", rep.corpus.cases === 259 && rep.corpus.issues === 127);
  check("strict-mode comparisons are listed first", Object.keys(rep.comparisons)[0].startsWith("system:strict"));
}

/* ---------- planted contamination is caught ---------- */
{
  const ho = cases.filter((c) => c.split === "heldout");
  const prm = read(path.join(root, "tools/intel/replay/params.json"));
  const rejected = loadRejected();
  const RUN = path.join(root, "tools/intel/replay/run-retrieval.mjs");
  const stubProbe = (p) => p === RUN;
  const chosen = prm.grid.find((g) => JSON.stringify(g.params) === JSON.stringify(prm.params));
  const fake = (mut) => {
    const inputs = new Map(ho.slice(0, 3).map((c) => [c.id, caseInput(c, corpus, rejected, prm.params)]));
    const rs = [...inputs.values()].flatMap(runCase);
    const ctx = { results: rs, inputs, cases: ho.slice(0, 3), allCases: cases, corpus, key, issues, params: prm, tuneReplay: { mrr10: chosen.mrr10 }, retrievalText: JSON.stringify(rs), probe: stubProbe };
    mut(ctx); return Object.fromEntries(contamination(ctx).map((c) => [c.id, c.ok]));
  };
  check("control: a planted run of real results passes every check", Object.values(fake(() => {})).every(Boolean), fake(() => {}));
  const fut = corpus.records.find((r) => Date.parse(r.time) > Date.parse(ho[0].cutoff));
  check("a future record in the results fails no_future_records", fake((x) => { x.results[0].repairs = [{ id: fut.id, commit: fut.commit, time: fut.time }]; }).no_future_records === false);
  const fix = corpus.records.find((r) => r.commit === key.cases[ho[0].id].fix_commit);
  check("the fix commit in the results fails fix_commit_never_retrieved", fake((x) => { x.results[0].repairs = [{ id: fix.id, commit: fix.commit, time: fix.time }]; }).fix_commit_never_retrieved === false);
  check("the fix commit in a retriever's input fails retriever_given_only_records_before_cutoff", fake((x) => { x.inputs.get(ho[0].id).records.push(fix); }).retriever_given_only_records_before_cutoff === false);
  check("a later record in a retriever's input fails retriever_given_only_records_before_cutoff", fake((x) => { x.inputs.get(ho[0].id).records.push(fut); }).retriever_given_only_records_before_cutoff === false);
  check("an edited record in a retriever's input fails retriever_given_only_records_before_cutoff", fake((x) => { const r = x.inputs.get(ho[0].id).records; r[0] = { ...r[0], subject: "edited" }; }).retriever_given_only_records_before_cutoff === false);
  check("a reported pool larger than the input fails considered_equals_input", fake((x) => { x.results[0].considered = corpus.records.length; }).considered_equals_input === false);
  check("results that differ from an in-process re-run fail rankings_reproduce_in_process", fake((x) => { x.results[0].repairs = [...x.results[0].repairs].reverse(); }).rankings_reproduce_in_process === false);
  check("a readable data file fails retriever_cannot_read_data_files", fake((x) => { x.probe = (p) => p === RUN || p === ANSWER_KEY; }).retriever_cannot_read_data_files === false);
  check("a probe that cannot read its own code fails retriever_cannot_read_data_files (the probe must work)", fake((x) => { x.probe = () => false; }).retriever_cannot_read_data_files === false);
  check("the canary in retrieval output fails canary_absent_outside_answer_key", fake((x) => { x.retrievalText += key.canary; }).canary_absent_outside_answer_key === false);
  check("parameters tuned on another set fail params_reproduce_on_tune_split", fake((x) => { x.params = { ...prm, tuning_cases_digest: tuneDigest(cases.map((c) => ({ ...c, split: "tune" }))) }; }).params_reproduce_on_tune_split === false);
  check("a recorded tune score that a re-run does not reproduce fails params_reproduce_on_tune_split", fake((x) => { x.tuneReplay = { mrr10: chosen.mrr10 + 0.01 }; }).params_reproduce_on_tune_split === false);
  check("parameters that are not the grid's best fail params_reproduce_on_tune_split", fake((x) => { x.params = { ...prm, params: prm.grid[1].params }; x.tuneReplay = { mrr10: prm.grid[1].mrr10 }; }).params_reproduce_on_tune_split === false);
  check("a held-out case sharing a tune issue fails split_disjoint_by_issue", fake((x) => { const t = cases.find((c) => c.split === "tune"); x.allCases = [...cases, { ...ho[0], issue: t.issue }]; }).split_disjoint_by_issue === false);
  check("a query written after its fix fails query_written_before_fix", fake((x) => { x.issues = { issues: issues.issues.map((i) => "#" + i.n === ho[0].issue ? { ...i, created_at: "2099-01-01T00:00:00Z" } : i) }; }).query_written_before_fix === false);
  check("the fix commit in a query fails fix_commit_not_in_query", fake((x) => { x.cases = x.cases.map((c, i) => (i === 0 ? { ...c, query: c.query + " " + key.cases[c.id].fix_commit.slice(0, 7) } : c)); }).fix_commit_not_in_query === false);
  const strictCase = ho.find((c) => corpus.records.some((r) => r.issues.includes(c.issue) && Date.parse(r.time) < Date.parse(c.cutoff)));
  const same = corpus.records.find((r) => r.issues.includes(strictCase.issue) && Date.parse(r.time) < Date.parse(strictCase.cutoff));
  check("a same-issue record in strict results fails strict_mode_excludes_same_issue", fake((x) => {
    x.cases = [strictCase]; x.inputs = new Map([[strictCase.id, caseInput(strictCase, corpus, rejected, prm.params)]]);
    x.results = runCase(x.inputs.get(strictCase.id)); x.results.find((r) => r.strict).repairs.unshift({ id: same.id, commit: same.commit, time: same.time });
  }).strict_mode_excludes_same_issue === false);
}

/* ---------- static ---------- */
{
  const dir = path.join(root, "tools/intel/replay");
  const srcs = ["retrieve.mjs", "run-retrieval.mjs", "evaluate.mjs", "build-corpus.mjs"].map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  check("no replay tool opens a socket or fetches a URL", srcs.every((s) => !/\bfetch\s*\(/.test(s) && !/node:(net|http|https|tls|dgram)/.test(s)));
  const doc = fs.readFileSync(path.join(root, "docs/intel/repair-replay.md"), "utf8");
  check("docs name every contamination check", rep.contamination.every((c) => doc.includes("`" + c.id + "`")));
  const contract = read(path.join(root, "tools/intel/contracts/repair-replay.v1.json"));
  check("the contract lists exactly the checks the evaluator reports", JSON.stringify(contract.evaluation.contamination_checks) === JSON.stringify(rep.contamination.map((c) => c.id)));
  check("docs and contract record the explicit range", doc.includes("fe61a09b..681edb54") && contract.range.startsWith(BASE + ".."));
  check("docs record the provisional dependencies INT-036, INT-039, INT-040 and INT-041", ["INT-036", "INT-039", "INT-040", "INT-041"].every((x) => doc.includes(x)));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-repair-replay checks passed`);
process.exit(nfail ? 1 : 0);
