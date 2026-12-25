/* Longitudinal model and specialist evaluation (INT-067, #1135): positive,
 * negative and adversarial cases on synthetic cohorts and runs.
 *
 * Acceptance: reproducible reports distinguish changed cohorts and actual
 * improvements. A cohort that changes under a subject shows a large naive
 * gain and no improvement; a real gain on unchanged held-out tasks shows as
 * improved; a training-only gain does not count; the same version re-run is
 * drift, not progress. Reports are byte-reproducible and tamper-evident.
 *
 * Standalone, offline: node --no-warnings test/intel-longitudinal-eval.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  wilson, signTest, Z95, sealCohort, sealRun, checkCohort, checkRun, cohortDiff, compare, reproduce, series, describe, VERDICTS,
} from "../tools/intel/eval/longitudinal.mjs";
import { tasks, cohort, run, digestOf } from "./fixtures/intel-eval/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (x) => structuredClone(x);
const near = (a, b, eps = 1e-4) => Math.abs(a - b) < eps;
const ids = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${String(from + i).padStart(3, "0")}`);
const passing = (list) => { const s = new Set(list); return (t) => (s.has(t) ? "pass" : "fail"); };

/* ---------- statistics ---------- */
check("Z95 is INT-064's constant", Z95 === 1.959964);
{
  const w = wilson(8, 10);
  check("wilson(8, 10) = [0.4902, 0.9433] (reference values)", near(w[0], 0.4902) && near(w[1], 0.9433), w);
  const w0 = wilson(0, 20);
  check("wilson(0, 20) lower bound 0, upper 0.1611", w0[0] === 0 && near(w0[1], 0.1611), w0);
  check("wilson: n = 0 or k > n → null", wilson(0, 0) === null && wilson(3, 2) === null && wilson(1.5, 3) === null);
  check("signTest(0, 0) = 1; (10, 0) = 2/1024", signTest(0, 0) === 1 && near(signTest(10, 0), 2 / 1024, 1e-12));
  check("signTest(6, 4) = 0.753906 (exact)", near(signTest(6, 4), 0.75390625, 1e-9), signTest(6, 4));
  check("signTest is symmetric and capped at 1", signTest(4, 6) === signTest(6, 4) && signTest(5, 5) === 1);
  const big = signTest(600, 400);
  check("signTest stays finite for large n (600 : 400)", Number.isFinite(big) && big > 0 && big < 1e-9, big);
  check("signTest(15, 2) = 2·(1 + 17 + 136)/2^17", near(signTest(15, 2), 2 * 154 / 131072, 1e-12));
}

/* ---------- the base cohort: 80 held-out tasks over two skills, 40 training tasks ---------- */
const HP = tasks("hp", 40, { skill: "parsing" }), HQ = tasks("hq", 40, { skill: "queries" }), TR = tasks("tr", 40, { skill: "parsing", split: "training" });
const C1 = cohort("core", 1, [...HP, ...HQ, ...TR]);
const COHORTS = new Map([[C1.digest, C1]]);
const BASE_PASS = [...ids("hp", 1, 30), ...ids("hq", 1, 10), ...ids("tr", 1, 10)];
const base = run("r-base", C1, { version: "v1", outcome: passing(BASE_PASS), started_at: "2026-12-01T00:00:00Z" });
const withC = (...cs) => new Map([...COHORTS, ...cs.map((c) => [c.digest, c])]);

check("cohort: sealed cohort checks out", checkCohort(C1).ok, checkCohort(C1));
check("run: sealed run checks out", checkRun(base, C1).ok, checkRun(base, C1));

/* ---------- improvement, regression, no change ---------- */
const better = run("r-v2", C1, { version: "v2", outcome: passing([...BASE_PASS.filter((t) => !["hp-001", "hp-002"].includes(t)), ...ids("hq", 11, 25)]), started_at: "2026-12-08T00:00:00Z" });
const R = compare(base, better, { cohorts: COHORTS });
const rep = R.report || {};
check("improvement: v1 → v2 on the same cohort is `improved`", R.ok && rep.kind === "improvement" && rep.verdict === "improved", R.ok ? rep.splits.heldout : R);
check("improvement: 15 fixed, 2 broken, exact p = 0.00235", rep.splits?.heldout.fixed === 15 && rep.splits.heldout.broken === 2 && near(rep.splits.heldout.sign_test.p_two_sided, 0.00234985, 1e-6), rep.splits?.heldout);
check("improvement: rates with Wilson intervals (40/80 → 53/80)",
  rep.splits?.heldout.baseline.k === 40 && rep.splits.heldout.candidate.k === 53 && rep.splits.heldout.baseline.ci.length === 2 && rep.splits.heldout.candidate.method === "wilson-95", rep.splits?.heldout);
check("improvement: fixed and broken tasks are listed", rep.splits?.heldout.broken_tasks.join() === "hp-001,hp-002" && rep.splits.heldout.fixed_tasks.length === 15);
check("improvement: cohort unchanged, naive rates comparable", rep.cohort_change?.same === true && rep.naive.comparable === true && rep.cohort_change.common === 120);
check("improvement: per-skill breakdown marked exploratory", rep.by_skill?.exploratory === true && Object.keys(rep.by_skill.skills).join() === "parsing,queries"
  && rep.by_skill.skills.queries.fixed === 15 && rep.by_skill.skills.parsing.broken === 2);
check("improvement: per-skill comparisons cover held-out tasks only (40 parsing, not 80 with training)", rep.by_skill?.skills.parsing.tasks === 40 && rep.by_skill.skills.queries.tasks === 40, rep.by_skill?.skills.parsing.tasks);
check("improvement: measured runs by an independent evaluator are qualifying input", rep.qualifying === true && rep.not_qualifying_reasons.length === 0);

const worse = run("r-v3", C1, { version: "v3", outcome: passing([...BASE_PASS.filter((t) => !ids("hp", 1, 15).includes(t)), "hq-011", "hq-012"]) });
check("regression: 15 broken, 2 fixed → `regressed`", compare(base, worse, { cohorts: COHORTS }).report?.verdict === "regressed");
const even = run("r-v4", C1, { version: "v4", outcome: passing([...BASE_PASS.filter((t) => !["hp-001", "hp-002", "hp-003"].includes(t)), "hq-011", "hq-012", "hq-013"]) });
const E = compare(base, even, { cohorts: COHORTS }).report;
check("no change: 3 fixed, 3 broken → `no_significant_change` (p = 1)", E?.verdict === "no_significant_change" && E.splits.heldout.sign_test.p_two_sided === 1, E?.splits.heldout);

/* ---------- drift: the same version re-run ---------- */
{
  const rerun = run("r-base-2", C1, { version: "v1", outcome: passing([...BASE_PASS, ...ids("hq", 11, 22)]), started_at: "2026-12-02T00:00:00Z" });
  const D = compare(base, rerun, { cohorts: COHORTS }).report;
  check("drift: same version, 12 tasks flip → kind `drift`, verdict `drift_detected` (not improvement)", D?.kind === "drift" && D.verdict === "drift_detected", D?.verdict);
  const steady = run("r-base-3", C1, { version: "v1", outcome: passing([...BASE_PASS.filter((t) => t !== "hp-001"), "hq-011"]) });
  check("drift: same version, one flip each way → `stable`", compare(base, steady, { cohorts: COHORTS }).report?.verdict === "stable");
}

/* ---------- the acceptance case: a changed cohort is not an improvement ---------- */
{
  // Cohort v2 drops ten hard held-out tasks (hq-031..040, failed by everyone) and adds forty easy ones.
  const EASY = tasks("he", 40, { skill: "queries" });
  const C2 = cohort("core", 2, [...HP, ...HQ.filter((t) => !ids("hq", 31, 40).includes(t.task)), ...EASY, ...TR]);
  const cand = run("r-v2-c2", C2, { version: "v2", outcome: passing([...BASE_PASS, ...EASY.map((t) => t.task)]) });
  const X = compare(base, cand, { cohorts: withC(C2) });
  const x = X.report || {};
  check("changed cohort: report produced", X.ok, X);
  check("changed cohort: added and removed tasks listed", x.cohort_change?.same === false && x.cohort_change.added.length === 40 && x.cohort_change.removed.join() === ids("hq", 31, 40).join(), x.cohort_change);
  check("changed cohort: the naive pass rate jumps (+0.18: 50/120 → 90/150)…", x.naive?.delta === 0.1833 && x.naive.baseline.k === 50 && x.naive.candidate.k === 90, x.naive);
  check("…but is marked not comparable", x.naive?.comparable === false && /not evidence of improvement/.test(x.naive.note));
  check("…and the verdict on common held-out tasks is `no_significant_change`", x.verdict === "no_significant_change" && x.splits.heldout.fixed === 0 && x.splits.heldout.broken === 0, x.splits?.heldout);
  check("changed cohort: comparison uses only the 110 common tasks", x.cohort_change?.common === 110 && x.splits.heldout.tasks === 70 && x.splits.training.tasks === 40);

  // Same cohort change plus a real gain on common tasks: still `improved`.
  const realGain = run("r-v2b-c2", C2, { version: "v2b", outcome: passing([...BASE_PASS, ...EASY.map((t) => t.task), ...ids("hq", 11, 22)]) });
  const Y = compare(base, realGain, { cohorts: withC(C2) }).report;
  check("changed cohort + real gain on common tasks → `improved`", Y?.verdict === "improved" && Y.splits.heldout.fixed === 12 && Y.cohort_change.same === false, Y?.splits.heldout);

  // A task whose content changed under the same id is not compared.
  const C3 = cohort("core", 3, [...HP.map((t) => (t.task === "hp-031" ? { ...t, digest: digestOf("hp-031#1") } : t)), ...HQ, ...TR]);
  const z = compare(base, run("r-v2-c3", C3, { version: "v2", outcome: passing([...BASE_PASS, "hp-031"]) }), { cohorts: withC(C3) }).report;
  check("changed task content (same id, new digest) → listed as changed, excluded from pairs", z?.cohort_change.changed.join() === "hp-031" && z.splits.heldout.fixed === 0 && z.cohort_change.common === 119, z?.cohort_change);
  const C4 = cohort("core", 4, [...HP.map((t) => (t.task === "hp-031" ? { ...t, split: "training" } : t)), ...HQ, ...TR]);
  check("a task moved between splits counts as changed", compare(base, run("r-c4", C4, { version: "v2" }), { cohorts: withC(C4) }).report?.cohort_change.changed.join() === "hp-031");

  // A pure version bump with identical tasks is not a cohort change.
  const C5 = cohort("core", 5, [...HP, ...HQ, ...TR]);
  const v = compare(base, run("r-c5", C5, { version: "v2", outcome: passing(BASE_PASS) }), { cohorts: withC(C5) }).report;
  check("version bump with identical tasks → same tasks, naive comparable", v?.cohort_change.same === true && v.naive.comparable === true);
}

/* ---------- training-split gains do not count ---------- */
{
  const train = run("r-v2-train", C1, { version: "v2", outcome: passing([...BASE_PASS, ...ids("tr", 11, 40)]) });
  const T = compare(base, train, { cohorts: COHORTS }).report;
  check("training-only gain: training split `improved`…", T?.splits.training.verdict === "improved", T?.splits.training);
  check("…headline verdict stays `no_significant_change` (held-out only)", T?.verdict === "no_significant_change" && /held-out/.test(T.verdict_basis));
}

/* ---------- small samples, exclusions, non-qualifying sources ---------- */
{
  const small = cohort("small", 1, tasks("s", 10));
  const sm = compare(run("s1", small, { version: "v1", outcome: () => "fail" }), run("s2", small, { version: "v2" }), { cohorts: new Map([[small.digest, small]]) }).report;
  check("10 pairs (< 30) → `insufficient_data` even with 10 fixed", sm?.verdict === "insufficient_data" && sm.splits.heldout.fixed === 10, sm?.splits.heldout);
  const errs = run("r-err", C1, { version: "v2", outcome: (t) => (ids("hq", 31, 40).includes(t) ? "error" : passing(BASE_PASS)(t)) });
  const ex = compare(base, errs, { cohorts: COHORTS }).report;
  check("error outcomes excluded from pairs; >10% excluded → warning", ex?.splits.heldout.excluded === 10 && ex.splits.heldout.pairs === 70 && ex.splits.heldout.warnings.includes("exclusions_high"), ex?.splits.heldout);
  // The 10 tasks that broke are taken out of the next cohort: the regression must leave a trace.
  const broke = ids("hp", 1, 10), kept = C1.tasks.filter((t) => !broke.includes(t.task));
  const smaller = cohort("core", 2, kept.map((t) => ({ ...t })));
  const two = new Map([[C1.digest, C1], [smaller.digest, smaller]]);
  const dropped = compare(base, run("r-drop", smaller, { version: "v2", outcome: passing(ids("hq", 1, 40).concat(BASE_PASS)) }), { cohorts: two }).report;
  check("more than 10% of the held-out tasks removed → warning", dropped?.cohort_change.removed.length === 10 && dropped.splits.heldout.warnings.includes("heldout_tasks_dropped") && !dropped.splits.training.warnings.includes("heldout_tasks_dropped"), dropped?.splits.heldout);
  const few = cohort("core", 3, C1.tasks.filter((t) => !broke.slice(0, 8).includes(t.task)).map((t) => ({ ...t })));
  check("exactly 10% removed → no warning", !compare(base, run("r-few", few, { version: "v2" }), { cohorts: new Map([[C1.digest, C1], [few.digest, few]]) }).report?.splits.heldout.warnings.includes("heldout_tasks_dropped"));
  const skipAll = run("r-skip", C1, { version: "v2", outcome: (t) => (t.startsWith("hq") ? "skipped" : passing(BASE_PASS)(t)) });
  check("skipped tasks cannot turn into fixes", compare(base, skipAll, { cohorts: COHORTS }).report?.splits.heldout.fixed === 0);
  const syn = run("r-syn", C1, { version: "v2", source_kind: "synthetic", outcome: (t) => better.results.find((r) => r.task === t).outcome });
  const S = compare(base, syn, { cohorts: COHORTS }).report;
  check("synthetic candidate → analysed, but `qualifying: false` with a reason", S?.verdict === "improved" && S.qualifying === false && S.not_qualifying_reasons.join() === "candidate_synthetic", S?.not_qualifying_reasons);
  const mock = compare(run("r-mock", C1, { source_kind: "mock", started_at: "2026-12-01T00:00:00Z" }), better, { cohorts: COHORTS }).report;
  check("mock baseline → not qualifying", mock?.qualifying === false && mock.not_qualifying_reasons.includes("baseline_mock"));
}

/* ---------- independent check: observed task membership ---------- */
{
  const observed = cohort("observed", 1, tasks("obs", 4));
  const cohorts = new Map([[observed.digest, observed]]);
  const baseline = run("obs-baseline", observed, { source_kind: "synthetic", outcome: (_, i) => ["pass", "fail", "fail", "skipped"][i] });
  const candidate = run("obs-candidate", observed, { version: "v2", source_kind: "synthetic", outcome: (_, i) => ["pass", "fail", "error", "pass"][i] });
  const report = compare(baseline, candidate, { cohorts, min_pairs: 1 }).report;
  check("same cohort and equal denominators can still have different scored tasks", report.cohort_change.same
    && report.naive.baseline.n === 3 && report.naive.candidate.n === 3 && report.naive.comparable === false
    && report.verdict === "no_significant_change" && report.splits.heldout.pairs === 2, report.naive);
  check("naive delta rounds the exact difference once", report.naive.delta === 0.3333, report.naive);
  check("the report of changed scored membership reproduces", reproduce(report, baseline, candidate, { cohorts }).ok);
  const sameScored = run("obs-same", observed, { version: "v2", source_kind: "synthetic", outcome: (_, i) => ["pass", "pass", "fail", "error"][i] });
  check("matching scored tasks stay comparable with a shared exclusion", compare(baseline, sameScored, { cohorts }).report.naive.comparable);
}

/* ---------- rejected inputs ---------- */
{
  const rej = (b, c, cohorts = COHORTS) => { const r = compare(b, c, { cohorts }); return r.ok ? "ok" : `${r.code}:${r.which}`; };
  check("evaluator = operator → evaluator_not_independent", rej(base, run("x1", C1, { version: "v2", evaluator: "OPS-A" })) === "evaluator_not_independent:candidate");
  check("evaluator = the subject itself → evaluator_not_independent", rej(base, run("x2", C1, { version: "v2", evaluator: "coder" })) === "evaluator_not_independent:candidate");
  const edited = clone(better); edited.results[0].outcome = edited.results[0].outcome === "pass" ? "fail" : "pass";
  check("edited result without resealing → run_digest_mismatch", rej(base, edited) === "run_digest_mismatch:candidate");
  const partial = sealRun({ ...clone(better), digest: undefined, results: better.results.slice(1) });
  check("a missing task result → run_incomplete", rej(base, partial) === "run_incomplete:candidate");
  const extra = sealRun({ ...clone(better), results: [...better.results, { task: "zz-001", digest: digestOf("zz"), outcome: "pass" }] });
  check("a result for a task outside the cohort → run_unknown_task", rej(base, extra) === "run_unknown_task:candidate");
  const wrongDigest = sealRun({ ...clone(better), results: better.results.map((r, i) => (i === 0 ? { ...r, digest: digestOf("other") } : r)) });
  check("a result for different task content → run_task_digest_mismatch", rej(base, wrongDigest) === "run_task_digest_mismatch:candidate");
  const dup = sealRun({ ...clone(better), results: [...better.results.slice(0, -1), { ...better.results[0] }] });
  check("the same task twice → run_duplicate_task", rej(base, dup) === "run_duplicate_task:candidate");
  check("unknown cohort → run_cohort_mismatch", rej(base, better, new Map()) === "run_cohort_mismatch:baseline");
  const forged = { ...clone(C1), tasks: C1.tasks.slice(1) };
  check("cohort edited without resealing → cohort_digest_mismatch", rej(base, better, new Map([[C1.digest, forged]])) === "cohort_digest_mismatch:baseline");
  const sneaky = sealCohort({ cohort: "core", version: 1, tasks: [...HP, ...HQ] });
  check("same cohort name and version, different tasks → version_not_bumped", rej(base, run("x3", sneaky, { version: "v2" }), withC(sneaky)) === "version_not_bumped:candidate");
  check("another subject → subject_kind_mismatch", rej(base, run("x4", C1, { subject: "other", version: "v2" })) === "subject_kind_mismatch:candidate");
  const badSplit = sealCohort({ cohort: "bad", version: 1, tasks: [{ ...HP[0], split: "test" }] });
  check("a cohort with an unknown split → cohort_malformed", checkCohort(badSplit).code === "cohort_malformed");
  const dupTask = sealCohort({ cohort: "bad", version: 1, tasks: [HP[0], HP[0]] });
  check("a cohort with a task twice → cohort_duplicate_task", checkCohort(dupTask).code === "cohort_duplicate_task");
  const extraField = { ...clone(better), score: 0.99 };
  check("a run with an extra field → run_malformed", rej(base, extraField) === "run_malformed:candidate");
  check("bad options → rejected", compare(base, better, { cohorts: COHORTS, alpha: 2 }).ok === false && compare(base, better, { cohorts: COHORTS, min_pairs: 0 }).ok === false);
}

/* ---------- incomparable cohorts and runs ---------- */
{
  const copies = Array.from({ length: 40 }, (_, i) => ({ ...HP[0], task: `copy-${String(i).padStart(3, "0")}` }));
  const dup = cohort("copies", 1, copies);
  const co = new Map([[dup.digest, dup]]);
  const before = run("d-v1", dup, { version: "v1", outcome: () => "fail", started_at: "2026-12-01T00:00:00Z" });
  const after = run("d-v2", dup, { version: "v2", outcome: () => "pass", started_at: "2026-12-02T00:00:00Z" });
  check("one task copied under 40 ids is not 40 trials → cohort_duplicate_content", compare(before, after, { cohorts: co }).code === "cohort_duplicate_content");
  const leaked = cohort("leaked", 1, [...HP, { ...HP[0], task: "tr-copy", split: "training" }]);
  check("the same content in training and held-out → cohort_duplicate_content", checkCohort(leaked).code === "cohort_duplicate_content");
  check("a run compared with itself is not evidence of stability → same_run", compare(base, base, { cohorts: COHORTS }).code === "same_run");
  const relabelled = sealRun({ ...clone(better), run: base.run });
  check("two runs with one run id → same_run", compare(base, relabelled, { cohorts: COHORTS }).code === "same_run");
  const back = compare(better, base, { cohorts: COHORTS });
  check("a candidate that started before its baseline → run_order", back.ok === false && back.code === "run_order" && back.which === "candidate");
  const tie = run("r-tie", C1, { version: "v2", started_at: base.started_at });
  check("runs that started together are still comparable", compare(base, tie, { cohorts: COHORTS }).ok);
  for (const when of ["Dec 10 2026", "2026-12", "2026-12-10T00:00:00", "2026-12-10T00:00:00+02:00", "2026-11-31T00:00:00Z", "2026-12-10T24:00:00Z"]) {
    check(`run time ${when} is refused`, checkRun(run("r-when", C1, { started_at: when }), C1).code === "run_malformed");
  }
}

/* ---------- reproducibility ---------- */
{
  const a = compare(base, better, { cohorts: COHORTS }).report, b = compare(base, better, { cohorts: COHORTS }).report;
  check("deterministic: the same inputs give byte-identical reports", JSON.stringify(a) === JSON.stringify(b));
  const shuffled = sealRun({ ...clone(better), results: [...better.results].reverse() });
  check("deterministic: result order does not change run or report digests", shuffled.digest === better.digest && compare(base, shuffled, { cohorts: COHORTS }).report.digest === a.digest);
  check("reproduce: the report re-derives from its inputs", reproduce(a, base, better, { cohorts: COHORTS }).ok);
  const e1 = clone(a); e1.verdict = "regressed";
  check("reproduce: an edited verdict → report_edited", reproduce(e1, base, better, { cohorts: COHORTS }).code === "report_edited");
  const e2 = clone(a); e2.options.alpha = 0.5;
  check("reproduce: a report from other options does not match its stated digest → report_mismatch", reproduce(e2, base, better, { cohorts: COHORTS }).code === "report_mismatch");
  const e3 = clone(a); e3.options.z = 1.64;
  check("reproduce: another interval method → report_method_changed", reproduce(e3, base, better, { cohorts: COHORTS }).code === "report_method_changed");
  check("reproduce: against other runs → report_mismatch", reproduce(a, base, worse, { cohorts: COHORTS }).code === "report_mismatch");
  check("every verdict is a documented verdict", [a, E].every((r) => VERDICTS.includes(r.verdict)));
}

/* ---------- series ---------- */
{
  const EASY = tasks("he", 40, { skill: "queries" });
  const C2 = cohort("core", 2, [...HP, ...HQ, ...EASY, ...TR]);
  const r3 = run("r-v3-c2", C2, { version: "v3", outcome: passing([...BASE_PASS, ...ids("hq", 11, 25), ...EASY.map((t) => t.task)]), started_at: "2026-12-15T00:00:00Z" });
  const s = series([r3, base, better], { cohorts: withC(C2) });
  check("series: runs ordered by start time", s.runs.join() === "r-base,r-v2,r-v3-c2", s.runs);
  check("series: step 1 improved on the same cohort", s.steps[0].vs_previous.verdict === "improved" && s.steps[0].vs_previous.cohort_same === true, s.steps[0]);
  check("series: step 2 flags the cohort change and finds no further change on common tasks",
    s.steps[1].vs_previous.cohort_same === false && s.steps[1].vs_previous.verdict === "no_significant_change", s.steps[1]);
  check("series: vs the first run, the gain on common tasks is still `improved`", s.steps[1].vs_first.verdict === "improved", s.steps[1].vs_first);
}

{
  const later = run("obs-later", C1, { started_at: "2026-12-19T12:00:00.100Z", source_kind: "synthetic" });
  const sameTime = run("obs-b", C1, { started_at: "2026-12-19T12:00:00.000Z", source_kind: "synthetic" });
  const earlier = run("obs-a", C1, { started_at: "2026-12-19T12:00:00Z", source_kind: "synthetic" });
  const ordered = series([later, sameTime, earlier], { cohorts: COHORTS });
  check("series: mixed timestamp precision sorts by instant, with run IDs breaking ties", ordered.runs.join() === "obs-a,obs-b,obs-later", ordered.runs);
  const invalid = run("obs-invalid", C1, { started_at: "2026-02-30T12:00:00Z", source_kind: "synthetic" });
  check("run: impossible calendar timestamps are refused", checkRun(invalid, C1).code === "run_malformed");
}

/* ---------- baseline passes that have no candidate score ---------- */
{
  // 100 held-out tasks; the baseline passes the first 60. The candidate fixes 8
  // failures and loses 9 passes: worse, whatever the loss is called.
  const L = tasks("lo", 100), CL = cohort("lost", 1, L), num = (t) => Number(t.slice(3));
  const before = run("l-a", CL, { version: "v1", outcome: (t) => (num(t) <= 60 ? "pass" : "fail") });
  const after = (how, c = CL, lost = 9, fixed = 8) => run("l-b", c, { version: "v2", started_at: "2026-12-20T00:00:00Z",
    outcome: (t) => (num(t) <= lost ? how : num(t) <= 60 + fixed ? "pass" : "fail") });
  const of = (b, c = CL, options) => compare(before, b, { cohorts: new Map([[CL.digest, CL], [c.digest, c]]), ...options });
  check("lost passes: failing them is no improvement", of(after("fail")).report.verdict === "no_significant_change");
  for (const how of ["error", "skipped"]) {
    const h = of(after(how)).report.splits.heldout;
    check(`lost passes: ${how} instead of failing is no improvement either, and it says why`, h.verdict === "no_significant_change" && h.warnings.includes("passes_lost") && h.passes_unscored === 9, h);
  }
  const rewritten = cohort("lost", 2, L.map((t) => (num(t.task) <= 9 ? tasks("lo", 100, { rev: 1 })[num(t.task) - 1] : t))), removed = cohort("lost", 3, L.slice(9));
  for (const [name, c] of [["rewritten", rewritten], ["removed", removed]]) {
    const h = of(after("fail", c), c).report.splits.heldout;
    check(`lost passes: the nine tasks ${name} → not improved`, h.verdict === "no_significant_change" && h.passes_dropped === 9 && h.warnings.includes("passes_lost"), h);
  }
  check("lost passes: seven errors on passing tasks and nothing fixed is a regression", of(after("error", CL, 7, 0)).report.verdict === "regressed");
  check("lost passes: a clear improvement survives one error", of(after("error", CL, 1, 20)).report.verdict === "improved");
  const more = cohort("lost", 4, [...L, ...tasks("nw", 80)]);
  const added = run("l-c", more, { version: "v2", started_at: "2026-12-20T00:00:00Z", outcome: (t) => (t.startsWith("nw") ? "fail" : "pass") });
  const T = of(added, more).report.heldout_totals;
  check("totals: the report counts the failures on tasks only the candidate has", T.candidate.parsing.passed === 100 && T.candidate.parsing.scored === 180 && T.baseline.parsing.total === 100, T);
  for (const x of ["0.1", null, NaN, -0.1, 1, [0.1]]) check(`options: max_excluded_share ${JSON.stringify(x)} is refused`, of(after("pass"), CL, { max_excluded_share: x }).ok === false);
  for (const [k, v] of [["evaluator", ["eval-b"]], ["operator", ["ops-a"]], ["run", ["l-a"]], ["evaluator", "ev\u0430l-b"]]) {
    const { digest, ...rest } = before;
    let ok; try { ok = checkRun(sealRun({ ...rest, [k]: v }), CL).ok; } catch { ok = false; }
    check(`run: ${k} ${JSON.stringify(v)} is refused`, ok === false);
  }
}

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/longitudinal-eval.v1.json");
  check("contract: file matches describe() (regenerate with longitudinal-cli.mjs --write-contract)", fs.readFileSync(file, "utf8") === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "le-"));
  const w = (n, x) => { const f = path.join(dir, n); fs.writeFileSync(f, JSON.stringify(x)); return f; };
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, "tools/intel/eval/longitudinal-cli.mjs"), ...a], { encoding: "utf8" });
  const ok = cli("compare", w("a.json", base), w("b.json", better), w("c.json", C1));
  check("cli: compare exits 0 with the library's report digest", ok.status === 0 && JSON.parse(ok.stdout).report.digest === R.report.digest, ok.stderr || ok.stdout.slice(0, 200));
  const bad = clone(better); bad.results[0].outcome = bad.results[0].outcome === "pass" ? "fail" : "pass";
  const no = cli("compare", w("a.json", base), w("x.json", bad), w("c.json", C1));
  check("cli: a tampered run exits 1 with a code", no.status === 1 && JSON.parse(no.stdout).code === "run_digest_mismatch", no.stdout);
  fs.rmSync(dir, { recursive: true, force: true });
}

suiteResult(passed, failed);
