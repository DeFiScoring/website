// Longitudinal model and specialist evaluation (INT-067, #1135).
//
// Inputs are versioned task cohorts and evaluation runs over them, both
// digest-bound. compare(baseline, candidate) yields a deterministic report:
//
//   cohort change   which tasks were added, removed or changed between the
//                   cohorts the two runs used; only tasks present in both with
//                   the same task digest are compared ("common" tasks)
//   comparisons     paired per task on the common tasks, per split and per
//                   skill: pass rates with Wilson 95% intervals, the tasks
//                   fixed and broken, and an exact two-sided sign test on the
//                   discordant pairs
//   lost passes     a baseline pass the candidate errored on, skipped or no
//                   longer has cannot help: `improved` must hold with them
//                   counted as broken
//   totals          each run's held-out results per skill, new tasks included,
//                   so a candidate that fails the new tasks does not look good
//   kind            `improvement` when the subject version differs, `drift`
//                   when it is the same version re-run (a change then means
//                   non-determinism or an environment change, not progress)
//   verdict         from the held-out split only: training-split tasks may
//                   have been seen, so they never show an improvement
//   naive           the plain before/after pass rates over each run's scored
//                   tasks, comparable only with equivalent cohorts and the
//                   same scored task membership
//
// A run is rejected when it does not match its cohort, is incomplete, carries
// a bad digest or was evaluated by its own operator or subject. Runs whose
// source is synthetic or mock are accepted for analysis but the report is
// `qualifying: false`; INT-064 (#1132) decides qualification, not this module.
//
// Pure: no I/O, no clock, no network. Status: provisional.
import { createHash } from "node:crypto";
import { utcMs } from "../lib/utc-time.mjs";

export const CONTRACT_ID = "intel.longitudinal-eval.v1";
export const STATUS = "provisional";
export const COHORT_SCHEMA = "intel.eval-cohort/1";
export const RUN_SCHEMA = "intel.eval-run/1";
export const REPORT_SCHEMA = "intel.longitudinal-report/1";
// Same z and formula as INT-064's wilson() (tools/intel/qualify/gates.mjs on
// S22's branch); pinned by the test until both import one helper.
export const Z95 = 1.959964;
export const DEFAULTS = Object.freeze({ alpha: 0.05, min_pairs: 30, max_excluded_share: 0.1 });

export const SPLITS = Object.freeze(["heldout", "training"]);
export const OUTCOMES = Object.freeze(["pass", "fail", "error", "skipped"]);
export const SOURCE_KINDS = Object.freeze(["measured", "synthetic", "mock"]);
export const VERDICTS = Object.freeze(["improved", "regressed", "no_significant_change", "insufficient_data", "drift_detected", "stable"]);
export const REJECTION_CODES = Object.freeze([
  "cohort_malformed", "cohort_digest_mismatch", "cohort_duplicate_task", "cohort_duplicate_content",
  "run_malformed", "run_digest_mismatch", "run_cohort_mismatch", "run_unknown_task", "run_task_digest_mismatch",
  "run_duplicate_task", "run_incomplete", "evaluator_not_independent", "version_not_bumped", "subject_kind_mismatch",
  "same_run", "run_order",
]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const r4 = (x) => (x === null ? null : Number(x.toFixed(4)));
const r6 = (x) => Number(x.toPrecision(6));
const matches = (re, x) => typeof x === "string" && re.test(x); // an array of one string would pass re.test() alone
const isScored = (outcome) => outcome === "pass" || outcome === "fail";
const ascending = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Wilson score interval for k of n; null when n is 0. */
export function wilson(k, n, z = Z95) {
  if (!(n > 0) || !Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n) return null;
  const p = k / n, z2 = z * z, d = 1 + z2 / n;
  const c = (p + z2 / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** Exact two-sided sign test: P under Bin(b + c, 1/2) of a split at least as uneven as b : c. */
export function signTest(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  // log-space sum of C(n, i) / 2^n for i = 0..k
  let logC = 0, acc = -Infinity;
  const half = n * Math.log(0.5);
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    const t = logC + half;
    acc = acc === -Infinity ? t : Math.max(acc, t) + Math.log1p(Math.exp(-Math.abs(acc - t)));
  }
  return Math.min(1, 2 * Math.exp(acc));
}

/* ---------- cohorts ---------- */

const cohortContent = (c) => ({ schema: COHORT_SCHEMA, cohort: c.cohort, version: c.version, tasks: [...c.tasks].sort((a, b) => (a.task < b.task ? -1 : 1)) });
/** Seals a cohort: sorts its tasks and sets its digest. */
export function sealCohort(c) { const x = cohortContent(c); return { ...x, digest: sha(canon(x)) }; }

/** Checks a cohort. Returns { ok, code }. */
export function checkCohort(c) {
  if (!exactKeys(c, ["schema", "cohort", "version", "tasks", "digest"]) || c.schema !== COHORT_SCHEMA || !matches(SLUG, c.cohort)
    || !Number.isInteger(c.version) || c.version < 1 || !Array.isArray(c.tasks) || !c.tasks.length || c.tasks.length > 100_000) return { ok: false, code: "cohort_malformed" };
  for (const t of c.tasks) {
    if (!exactKeys(t, ["task", "digest", "skill", "split"]) || !matches(SLUG, t.task) || !matches(HEX64, t.digest) || !matches(SLUG, t.skill) || !SPLITS.includes(t.split)) return { ok: false, code: "cohort_malformed" };
  }
  if (new Set(c.tasks.map((t) => t.task)).size !== c.tasks.length) return { ok: false, code: "cohort_duplicate_task" };
  // One content is one trial and belongs to one split. A copy under another id
  // would count twice in the sign test, or put a held-out task in training.
  if (new Set(c.tasks.map((t) => t.digest)).size !== c.tasks.length) return { ok: false, code: "cohort_duplicate_content" };
  if (c.digest !== sha(canon(cohortContent(c)))) return { ok: false, code: "cohort_digest_mismatch" };
  return { ok: true, code: null };
}

/** Differences between two versions of a cohort, by task id and task digest. */
export function cohortDiff(a, b) {
  const A = new Map(a.tasks.map((t) => [t.task, t])), B = new Map(b.tasks.map((t) => [t.task, t]));
  const added = [...B.keys()].filter((k) => !A.has(k)).sort();
  const removed = [...A.keys()].filter((k) => !B.has(k)).sort();
  const changed = [...A.keys()].filter((k) => B.has(k) && (A.get(k).digest !== B.get(k).digest || A.get(k).split !== B.get(k).split || A.get(k).skill !== B.get(k).skill)).sort();
  const common = [...A.keys()].filter((k) => B.has(k) && !changed.includes(k)).sort();
  return { same: !added.length && !removed.length && !changed.length, added, removed, changed, common };
}

/* ---------- runs ---------- */

const runContent = (r) => { const { digest, ...rest } = r; return { ...rest, results: [...r.results].sort((x, y) => (x.task < y.task ? -1 : 1)) }; };
/** Seals a run: sorts its results and sets its digest. */
export function sealRun(r) { const x = runContent({ ...r, schema: RUN_SCHEMA }); return { ...x, digest: sha(canon(x)) }; }

/** Checks a run against its cohort. Returns { ok, code }. */
export function checkRun(r, cohort) {
  const keys = ["schema", "run", "subject", "cohort", "operator", "evaluator", "source_kind", "started_at", "results", "digest"];
  if (!exactKeys(r, keys) || r.schema !== RUN_SCHEMA || !matches(SLUG, r.run) || !Number.isFinite(utcMs(r.started_at)) || !SOURCE_KINDS.includes(r.source_kind)) return { ok: false, code: "run_malformed" };
  if (!exactKeys(r.subject, ["kind", "id", "version"]) || !["model", "specialist"].includes(r.subject.kind) || !matches(SLUG, r.subject.id) || !matches(SLUG, r.subject.version)) return { ok: false, code: "run_malformed" };
  if (!exactKeys(r.cohort, ["cohort", "version", "digest"]) || !matches(ACTOR, r.operator) || !matches(ACTOR, r.evaluator) || !Array.isArray(r.results)) return { ok: false, code: "run_malformed" };
  for (const x of r.results) if (!exactKeys(x, ["task", "digest", "outcome"]) || !matches(SLUG, x.task) || !matches(HEX64, x.digest) || !OUTCOMES.includes(x.outcome)) return { ok: false, code: "run_malformed" };
  if (r.digest !== sha(canon(runContent(r)))) return { ok: false, code: "run_digest_mismatch" };
  if (r.evaluator.toLowerCase() === r.operator.toLowerCase() || r.evaluator.toLowerCase() === r.subject.id.toLowerCase()) return { ok: false, code: "evaluator_not_independent" };
  if (r.cohort.digest !== cohort.digest || r.cohort.cohort !== cohort.cohort || r.cohort.version !== cohort.version) return { ok: false, code: "run_cohort_mismatch" };
  const T = new Map(cohort.tasks.map((t) => [t.task, t]));
  const seen = new Set();
  for (const x of r.results) {
    if (seen.has(x.task)) return { ok: false, code: "run_duplicate_task" };
    seen.add(x.task);
    if (!T.has(x.task)) return { ok: false, code: "run_unknown_task" };
    if (T.get(x.task).digest !== x.digest) return { ok: false, code: "run_task_digest_mismatch" };
  }
  if (seen.size !== T.size) return { ok: false, code: "run_incomplete" };
  return { ok: true, code: null };
}

/* ---------- comparison ---------- */

function rate(k, n) { const ci = wilson(k, n); return { k, n, rate: n ? r4(k / n) : null, ci: ci ? ci.map(r4) : null, method: "wilson-95" }; }

/**
 * Paired comparison over a list of task ids present in both runs.
 *
 * Two kinds of baseline pass have no candidate score: tasks the candidate
 * errored on or skipped (`passes_unscored`) and tasks no longer in the cohort
 * (`dropped`, given by the caller). Left out, up to max_excluded_share of them
 * could each turn a regression into an improvement. So a regression counts the
 * first kind as broken, and `improved` must hold with both kinds broken.
 */
function paired(tasks, A, B, opts, kind, dropped = 0) {
  let both_pass = 0, both_fail = 0, fixed = 0, broken = 0, excluded = 0, unscored = 0;
  const fixedTasks = [], brokenTasks = [];
  for (const t of tasks) {
    const a = A.get(t), b = B.get(t);
    if (!isScored(a) || !isScored(b)) { excluded++; if (a === "pass") unscored++; continue; }
    if (a === "pass" && b === "pass") both_pass++;
    else if (a === "fail" && b === "fail") both_fail++;
    else if (a === "fail") { fixed++; fixedTasks.push(t); } else { broken++; brokenTasks.push(t); }
  }
  const pairs = both_pass + both_fail + fixed + broken;
  const p = signTest(fixed, broken);
  const worse = broken + unscored, lost = worse + dropped;
  const down = worse > fixed && signTest(fixed, worse) <= opts.alpha;
  const up = fixed > broken && p <= opts.alpha, upAnyway = fixed > lost && signTest(fixed, lost) <= opts.alpha;
  let verdict;
  if (pairs < opts.min_pairs) verdict = "insufficient_data";
  else if (kind === "drift") verdict = down || up ? "drift_detected" : "stable";
  else verdict = down ? "regressed" : up && upAnyway ? "improved" : "no_significant_change";
  const warnings = [];
  if (up && !upAnyway) warnings.push("passes_lost");
  if (pairs + excluded > 0 && excluded / (pairs + excluded) > opts.max_excluded_share) warnings.push("exclusions_high");
  return {
    tasks: tasks.length, pairs, excluded, both_pass, both_fail, fixed, broken,
    fixed_tasks: fixedTasks, broken_tasks: brokenTasks, passes_unscored: unscored, passes_dropped: dropped,
    baseline: rate(both_pass + broken, pairs), candidate: rate(both_pass + fixed, pairs),
    delta: pairs ? r4((fixed - broken) / pairs) : null,
    sign_test: { discordant: fixed + broken, p_two_sided: r6(p), alpha: opts.alpha },
    verdict, warnings,
  };
}

/** Per skill, every held-out result of one run, also on tasks the other run does not have. */
function heldoutTotals(run, cohort) {
  const meta = new Map(cohort.tasks.map((t) => [t.task, t])), out = {};
  for (const x of run.results) {
    const t = meta.get(x.task);
    if (t.split !== "heldout") continue;
    const s = (out[t.skill] ??= { passed: 0, scored: 0, total: 0 });
    s.total++;
    if (isScored(x.outcome)) s.scored++;
    if (x.outcome === "pass") s.passed++;
  }
  return out;
}

function naiveRate(run) {
  const scored = run.results.filter((x) => isScored(x.outcome));
  return rate(scored.filter((x) => x.outcome === "pass").length, scored.length);
}

/**
 * Compares two runs. `cohorts` maps cohort digest → cohort. Returns
 *   { ok: true, report } | { ok: false, code, which }
 */
export function compare(baseline, candidate, { cohorts, ...options } = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!(opts.alpha > 0 && opts.alpha < 1) || !Number.isInteger(opts.min_pairs) || opts.min_pairs < 1
    || typeof opts.max_excluded_share !== "number" || !(opts.max_excluded_share >= 0 && opts.max_excluded_share < 1)) return { ok: false, code: "run_malformed", which: "options" };
  const get = (r) => (cohorts instanceof Map ? cohorts.get(r?.cohort?.digest) : undefined);
  for (const [which, r] of [["baseline", baseline], ["candidate", candidate]]) {
    const c = get(r);
    if (!c) return { ok: false, code: "run_cohort_mismatch", which };
    const cc = checkCohort(c); if (!cc.ok) return { ok: false, code: cc.code, which };
    const rc = checkRun(r, c); if (!rc.ok) return { ok: false, code: rc.code, which };
  }
  const cA = get(baseline), cB = get(candidate);
  if (cA.cohort === cB.cohort && cA.version === cB.version && cA.digest !== cB.digest) return { ok: false, code: "version_not_bumped", which: "candidate" };
  if (baseline.subject.kind !== candidate.subject.kind || baseline.subject.id !== candidate.subject.id) return { ok: false, code: "subject_kind_mismatch", which: "candidate" };

  // A run compared with itself is always "stable", and a candidate measured
  // before its baseline shows no progress. Neither is a comparison.
  if (baseline.digest === candidate.digest || baseline.run === candidate.run) return { ok: false, code: "same_run", which: "candidate" };
  if (utcMs(candidate.started_at) < utcMs(baseline.started_at)) return { ok: false, code: "run_order", which: "candidate" };

  const kind = baseline.subject.version === candidate.subject.version ? "drift" : "improvement";
  const diff = cohortDiff(cA, cB);
  const A = new Map(baseline.results.map((x) => [x.task, x.outcome])), B = new Map(candidate.results.map((x) => [x.task, x.outcome]));
  const meta = new Map(cB.tasks.map((t) => [t.task, t]));
  // Tasks taken out of the held-out set leave the comparison. Taking out the
  // ones that broke turns a regression into an improvement, so say when there are many.
  const was = new Map(cA.tasks.map((t) => [t.task, t]));
  const gone = [...diff.removed, ...diff.changed].filter((t) => A.get(t) === "pass");
  const bySplit = Object.fromEntries(SPLITS.map((s) => [s, paired(diff.common.filter((t) => meta.get(t).split === s), A, B, opts, kind, gone.filter((t) => was.get(t).split === s).length)]));
  const heldBefore = cA.tasks.filter((t) => t.split === "heldout").length;
  const lost = [...diff.removed, ...diff.changed].filter((t) => was.get(t).split === "heldout").length;
  if (heldBefore && lost / heldBefore > opts.max_excluded_share) bySplit.heldout.warnings.push("heldout_tasks_dropped");
  const skills = [...new Set(diff.common.map((t) => meta.get(t).skill))].sort();
  const bySkill = Object.fromEntries(skills.map((s) => [s, paired(diff.common.filter((t) => meta.get(t).skill === s && meta.get(t).split === "heldout"), A, B, opts, kind,
    gone.filter((t) => was.get(t).skill === s && was.get(t).split === "heldout").length)]));
  const nA = naiveRate(baseline), nB = naiveRate(candidate);
  const comparable = diff.same && diff.common.every((task) => isScored(A.get(task)) === isScored(B.get(task)));
  const naiveNote = !diff.same ? "cohorts differ; not evidence of improvement" : comparable
    ? "same scored tasks" : "scored tasks differ. Use the paired result.";
  const notQualifying = [];
  for (const [w, r] of [["baseline", baseline], ["candidate", candidate]]) if (r.source_kind !== "measured") notQualifying.push(`${w}_${r.source_kind}`);

  const content = {
    schema: REPORT_SCHEMA,
    contract: CONTRACT_ID,
    kind,
    subject: { kind: baseline.subject.kind, id: baseline.subject.id, baseline_version: baseline.subject.version, candidate_version: candidate.subject.version },
    baseline: { run: baseline.run, digest: baseline.digest, cohort: baseline.cohort, started_at: baseline.started_at, evaluator: baseline.evaluator, source_kind: baseline.source_kind },
    candidate: { run: candidate.run, digest: candidate.digest, cohort: candidate.cohort, started_at: candidate.started_at, evaluator: candidate.evaluator, source_kind: candidate.source_kind },
    cohort_change: { same: diff.same, added: diff.added, removed: diff.removed, changed: diff.changed, common: diff.common.length },
    verdict: bySplit.heldout.verdict,
    verdict_basis: "held-out tasks common to both cohorts with the same task digest; paired exact sign test",
    splits: bySplit,
    by_skill: { exploratory: true, note: "per-skill p-values are not corrected for multiple comparisons", skills: bySkill },
    heldout_totals: { note: "every held-out result per skill, also on tasks only one run has; an error or skip is not scored", baseline: heldoutTotals(baseline, cA), candidate: heldoutTotals(candidate, cB) },
    naive: {
      comparable,
      baseline: nA, candidate: nB, delta: nA.n && nB.n ? r4(nB.k / nB.n - nA.k / nA.n) : null,
      note: naiveNote,
    },
    qualifying: notQualifying.length === 0,
    not_qualifying_reasons: notQualifying,
    options: { alpha: opts.alpha, min_pairs: opts.min_pairs, max_excluded_share: opts.max_excluded_share, z: Z95 },
  };
  return { ok: true, report: { ...content, digest: sha(canon(content)) } };
}

/** Re-runs compare() and checks the report matches byte for byte. Returns { ok, code }. */
export function reproduce(report, baseline, candidate, { cohorts } = {}) {
  if (!isObj(report) || !isObj(report.options)) return { ok: false, code: "report_malformed" };
  const { z, ...options } = report.options;
  if (z !== Z95) return { ok: false, code: "report_method_changed" };
  const r = compare(baseline, candidate, { cohorts, ...options });
  if (!r.ok) return { ok: false, code: r.code };
  if (canon(r.report) !== canon(report)) return { ok: false, code: r.report.digest === report.digest ? "report_edited" : "report_mismatch" };
  return { ok: true, code: null };
}

/**
 * A subject's history: runs ordered by start time, each compared with the
 * previous one and with the first. Cohort versions may change along the way;
 * each report says so.
 */
export function series(runs, { cohorts, ...options } = {}) {
  const ordered = runs.map((r) => {
    const time = utcMs(r.started_at);
    return { r, time: Number.isFinite(time) ? time : Infinity };
  }).sort((a, b) => ascending(a.time, b.time) || ascending(a.r.run, b.r.run) || ascending(a.r.digest, b.r.digest))
    .map(({ r }) => r);
  const steps = [];
  for (let i = 1; i < ordered.length; i++) {
    const prev = compare(ordered[i - 1], ordered[i], { cohorts, ...options });
    const first = compare(ordered[0], ordered[i], { cohorts, ...options });
    steps.push({ run: ordered[i].run, vs_previous: prev.ok ? summary(prev.report) : { error: prev.code }, vs_first: first.ok ? summary(first.report) : { error: first.code } });
  }
  return { runs: ordered.map((r) => r.run), steps };
}
const summary = (r) => ({ kind: r.kind, verdict: r.verdict, cohort_same: r.cohort_change.same, common: r.cohort_change.common, delta: r.splits.heldout.delta, p: r.splits.heldout.sign_test.p_two_sided, digest: r.digest });

/** The machine-readable contract (tools/intel/contracts/longitudinal-eval.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/eval/longitudinal.mjs describe(); do not edit by hand. INT-067 (#1135).",
    id: CONTRACT_ID,
    status: STATUS,
    schemas: { cohort: COHORT_SCHEMA, run: RUN_SCHEMA, report: REPORT_SCHEMA },
    cohort_fields: ["schema", "cohort", "version", "tasks[task, digest, skill, split]", "digest"],
    run_fields: ["schema", "run", "subject{kind, id, version}", "cohort{cohort, version, digest}", "operator", "evaluator", "source_kind", "started_at", "results[task, digest, outcome]", "digest"],
    digests: "sha256 over canonical JSON without `digest`; tasks and results sorted by task id",
    splits: SPLITS,
    outcomes: OUTCOMES,
    source_kinds: SOURCE_KINDS,
    qualifying: "only when both runs are `measured`; INT-064 (#1132) decides qualification",
    comparison: {
      unit: "tasks common to both cohorts with the same digest, split and skill; error and skipped outcomes excluded from pairs",
      interval: `Wilson score, z = ${Z95} (same as INT-064)`,
      test: "exact two-sided sign test on fixed vs broken tasks",
      verdict_split: "heldout",
      warnings: { exclusions_high: "more than max_excluded_share of the pairs errored or were skipped", heldout_tasks_dropped: "more than max_excluded_share of the baseline's held-out tasks were removed or changed", passes_lost: "an improvement that does not hold when baseline passes without a candidate score count as broken" },
      lost_passes: "a baseline pass the candidate errored on or skipped counts towards a regression; `improved` must also hold when those and the removed or changed ones count as broken",
      heldout_totals: "per skill, passed, scored and total over every held-out result of each run",
      naive_comparability: "equivalent cohorts and identical scored task membership",
      series_order: "UTC instant, then run ID and digest",
      kinds: { improvement: "subject versions differ", drift: "same subject version re-run" },
    },
    defaults: DEFAULTS,
    verdicts: VERDICTS,
    rejection_codes: REJECTION_CODES,
    reproduce_codes: ["report_malformed", "report_method_changed", "report_mismatch", "report_edited"],
  };
}
