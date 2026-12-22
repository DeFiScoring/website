// Curriculum and task-difficulty progression (INT-069, #1137).
//
// Chooses the next training tasks for a learner (a model or specialist
// configuration) over the INT-068 skill registry, keeping training and
// evaluation apart:
//
//   training pool   tasks the learner may practise on: { task, digest,
//                   skill, difficulty 1..5, answer? }. Only these are ever
//                   selected.
//   held-out list   digests only, { digest, skill }: what the evaluator uses.
//                   An entry that carries anything else (an answer, a
//                   prompt) is refused, and a training task whose digest is on
//                   the list is refused, so practice never touches evaluation
//                   material.
//   mastery         derived from INT-067 reports by masteryFrom(): per skill,
//                   held-out counts and a Wilson interval only. The planner
//                   never sees held-out task ids, results or answers. A report
//                   counts only if its digest checks, it is about this learner,
//                   it is `qualifying` (measured runs) and its evaluator is
//                   neither the learner nor the learner's operator.
//
// Progression:
//   - a skill is `mastered` when its held-out Wilson lower bound reaches
//     `mastery` (0.8) on at least `min_n` (20) tasks; `failed` when it has
//     enough tasks but does not; `unmeasured` otherwise;
//   - a skill opens only when every prerequisite, transitively, is mastered.
//     Otherwise it is blocked with the reason for each prerequisite
//     (`prerequisite_failed` or `prerequisite_unmeasured`) and gets no tasks;
//   - within an open skill, difficulty adapts to the learner's training
//     history: up one level after `window` (5) consecutive attempts at a level
//     reach `up` (0.8) success, down one when they fall to `down` (0.4) or
//     below, from level 1;
//   - open skills are ordered by INT-068 gap priority when gaps are given,
//     then by prerequisite order; tasks within a skill by a seeded hash,
//     preferring tasks not yet passed.
//
// Pure: no I/O, no clock, no network. Status: provisional.
import { createHash } from "node:crypto";
import { checkRegistry, topoOrder, prerequisitesOf } from "./skills.mjs";
import { reportDigestOk } from "./gaps.mjs";
import { wilson } from "./longitudinal.mjs";

export const CONTRACT_ID = "intel.curriculum.v1";
export const SCHEMA = "intel.curriculum-plan/1";
export const STATUS = "provisional";
export const DEFAULTS = Object.freeze({ mastery: 0.8, min_n: 20, window: 5, up: 0.8, down: 0.4, max_level: 5, k: 10, per_skill: 4 });
export const SKILL_STATES = Object.freeze(["mastered", "open", "blocked"]);
export const MASTERY = Object.freeze(["mastered", "failed", "unmeasured"]);
export const REFUSAL_CODES = Object.freeze([
  "registry_invalid", "training_malformed", "training_unknown_skill", "heldout_malformed", "heldout_answer_exposed",
  "heldout_overlap", "history_malformed", "history_unknown_task", "mastery_malformed", "learner_malformed", "malformed",
]);
export const MASTERY_CODES = Object.freeze(["report_rejected", "subject_mismatch", "report_not_qualifying", "evaluator_not_independent"]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const r4 = (x) => Number(x.toFixed(4));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function learnerOk(l) {
  return exactKeys(l, ["kind", "id", "operator"]) && ["model", "specialist"].includes(l.kind) && SLUG.test(l.id) && ACTOR.test(l.operator);
}

/**
 * Per-skill held-out mastery from one INT-067 report about this learner.
 * Returns { ok: true, mastery: { skill: { status, k, n, ci, report } } } or
 * { ok: false, code }. Only counts and intervals leave this function.
 */
export function masteryFrom(report, learner, options = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!learnerOk(learner)) return { ok: false, code: "learner_malformed" };
  if (!reportDigestOk(report)) return { ok: false, code: "report_rejected" };
  if (report.subject.kind !== learner.kind || report.subject.id !== learner.id) return { ok: false, code: "subject_mismatch" };
  if (report.qualifying !== true) return { ok: false, code: "report_not_qualifying" };
  const ev = report.candidate.evaluator;
  if (same(ev, learner.operator) || same(ev, learner.id)) return { ok: false, code: "evaluator_not_independent" };
  const mastery = {};
  for (const [skill, c] of Object.entries(report.by_skill.skills).sort()) {
    const k = c.candidate.k, n = c.candidate.n;
    const ci = n ? wilson(k, n) : null;
    const status = n < o.min_n ? "unmeasured" : ci[0] >= o.mastery ? "mastered" : "failed";
    mastery[skill] = { status, k, n, ci: ci ? ci.map(r4) : null, report: report.digest };
  }
  return { ok: true, mastery };
}

function trainingOk(t) {
  const keys = Object.keys(t || {});
  const base = ["task", "digest", "skill", "difficulty"];
  if (!isObj(t) || !base.every((k) => keys.includes(k)) || !keys.every((k) => [...base, "answer"].includes(k))) return false;
  return SLUG.test(t.task) && HEX64.test(t.digest) && SLUG.test(t.skill) && Number.isInteger(t.difficulty) && t.difficulty >= 1 && t.difficulty <= 5;
}

/** Replays a skill's training history into a difficulty level. */
function levelFor(attempts, o) {
  let level = 1, run = [];
  for (const a of attempts) {
    if (a.difficulty !== level) continue;           // attempts at other levels do not move this level
    run.push(a.outcome === "pass");
    if (run.length >= o.window) {
      const rate = run.slice(-o.window).filter(Boolean).length / o.window;
      if (rate >= o.up && level < o.max_level) { level++; run = []; } else if (rate <= o.down && level > 1) { level--; run = []; }
    }
  }
  return level;
}

/**
 * Plans the next training tasks. Returns { ok: true, plan } or { ok: false, code }.
 *   registry  intel.skill-registry/1
 *   training  training pool
 *   heldout   [{ digest, skill }] — the evaluator's set, digests only
 *   mastery   per-skill map from masteryFrom() (skills absent from it are unmeasured)
 *   learner   { kind, id, operator }
 *   history   [{ task, outcome: pass | fail }] in order, training tasks only
 *   gaps      optional INT-068 result, to order open skills
 *   seed      string for the task order
 */
export function plan({ registry, training, heldout, mastery, learner, history = [], gaps = null, seed = "", ...options } = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!checkRegistry(registry).ok) return { ok: false, code: "registry_invalid" };
  if (!learnerOk(learner)) return { ok: false, code: "learner_malformed" };
  if (typeof seed !== "string" || seed.length > 200 || !Number.isInteger(o.k) || o.k < 0 || !Number.isInteger(o.per_skill) || o.per_skill < 0) return { ok: false, code: "malformed" };
  if (!Array.isArray(training) || !training.every(trainingOk) || new Set(training.map((t) => t.task)).size !== training.length) return { ok: false, code: "training_malformed" };
  const skills = new Map(registry.skills.map((s) => [s.skill, s]));
  if (training.some((t) => !skills.has(t.skill))) return { ok: false, code: "training_unknown_skill" };
  if (!Array.isArray(heldout)) return { ok: false, code: "heldout_malformed" };
  for (const h of heldout) {
    if (!isObj(h)) return { ok: false, code: "heldout_malformed" };
    if (!exactKeys(h, ["digest", "skill"])) return { ok: false, code: Object.keys(h).some((k) => !["digest", "skill"].includes(k)) ? "heldout_answer_exposed" : "heldout_malformed" };
    if (!HEX64.test(h.digest) || !SLUG.test(h.skill)) return { ok: false, code: "heldout_malformed" };
  }
  const held = new Set(heldout.map((h) => h.digest));
  if (training.some((t) => held.has(t.digest))) return { ok: false, code: "heldout_overlap" };
  if (!isObj(mastery)) return { ok: false, code: "mastery_malformed" };
  for (const m of Object.values(mastery)) if (!isObj(m) || !MASTERY.includes(m.status)) return { ok: false, code: "mastery_malformed" };
  const byTask = new Map(training.map((t) => [t.task, t]));
  if (!Array.isArray(history) || !history.every((h) => exactKeys(h, ["task", "outcome"]) && ["pass", "fail"].includes(h.outcome))) return { ok: false, code: "history_malformed" };
  if (history.some((h) => !byTask.has(h.task))) return { ok: false, code: "history_unknown_task" };

  const statusOf = (s) => (mastery[s] ? mastery[s].status : "unmeasured");
  const gapPriority = new Map();
  if (gaps && Array.isArray(gaps.gaps)) for (const g of gaps.gaps) if (skills.has(g.skill)) gapPriority.set(g.skill, Math.max(gapPriority.get(g.skill) ?? 0, Number(g.priority) || 0));

  const order = topoOrder(registry);
  const rows = order.map((s) => {
    const st = statusOf(s);
    if (st === "mastered") return { skill: s, state: "mastered", mastery: st, level: null, blocked_by: [], tasks: [] };
    const blocked_by = prerequisitesOf(registry, s).filter((p) => statusOf(p) !== "mastered")
      .map((p) => ({ skill: p, reason: statusOf(p) === "failed" ? "prerequisite_failed" : "prerequisite_unmeasured" }));
    if (blocked_by.length) return { skill: s, state: "blocked", mastery: st, level: null, blocked_by, tasks: [] };
    const attempts = history.map((h) => ({ ...h, difficulty: byTask.get(h.task).difficulty, skill: byTask.get(h.task).skill })).filter((a) => a.skill === s);
    return { skill: s, state: "open", mastery: st, level: levelFor(attempts, o), blocked_by: [], tasks: [], attempts: attempts.length };
  });

  // Select: open skills by gap priority, then prerequisite order; tasks by seeded hash, unpassed first.
  const passedTasks = new Set(history.filter((h) => h.outcome === "pass").map((h) => h.task));
  const open = rows.filter((r) => r.state === "open").sort((a, b) => (gapPriority.get(b.skill) ?? 0) - (gapPriority.get(a.skill) ?? 0) || order.indexOf(a.skill) - order.indexOf(b.skill));
  let left = o.k;
  const selection = [];
  for (const r of open) {
    if (left <= 0) break;
    const pool = training.filter((t) => t.skill === r.skill && t.difficulty === r.level)
      .map((t) => ({ t, key: sha(`${seed}\u0000${t.digest}`), passed: passedTasks.has(t.task) }))
      .sort((a, b) => Number(a.passed) - Number(b.passed) || (a.key < b.key ? -1 : 1));
    const take = pool.slice(0, Math.min(o.per_skill, left));
    r.tasks = take.map(({ t }) => t.task);
    r.available = pool.length;
    for (const { t } of take) selection.push({ task: t.task, digest: t.digest, skill: t.skill, difficulty: t.difficulty });
    left -= take.length;
  }
  // Belt and braces: nothing selected may be evaluation material.
  if (selection.some((x) => held.has(x.digest))) return { ok: false, code: "heldout_overlap" };

  const content = {
    schema: SCHEMA,
    contract: CONTRACT_ID,
    learner: { kind: learner.kind, id: learner.id },
    options: { mastery: o.mastery, min_n: o.min_n, window: o.window, up: o.up, down: o.down, max_level: o.max_level, k: o.k, per_skill: o.per_skill },
    inputs: {
      registry: registry.digest,
      training: sha(canon([...training].map((t) => ({ task: t.task, digest: t.digest })).sort((a, b) => (a.task < b.task ? -1 : 1)))),
      heldout_count: held.size,
      mastery: sha(canon(mastery)),
      history: sha(canon(history)),
      gaps: gaps && typeof gaps.digest === "string" ? gaps.digest : null,
      seed: sha(seed),
    },
    skills: rows.map(({ attempts, ...r }) => r),
    selection,
  };
  return { ok: true, plan: { ...content, digest: sha(canon(content)) } };
}

/** The machine-readable contract (tools/intel/contracts/curriculum.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/eval/curriculum.mjs describe(); do not edit by hand. INT-069 (#1137).",
    id: CONTRACT_ID,
    status: STATUS,
    schema: SCHEMA,
    inputs: {
      registry: "intel.skill-registry/1 (INT-068 skills.mjs)",
      training: "[{ task, digest, skill, difficulty 1..5, answer? }] — the only tasks ever selected",
      heldout: "[{ digest, skill }] — digests only; any other field is refused (heldout_answer_exposed)",
      mastery: "masteryFrom(INT-067 report, learner): per-skill { status, k, n, ci, report } from held-out counts only",
      learner: "{ kind, id, operator }",
      history: "[{ task, outcome }] over training tasks, in order",
      gaps: "optional INT-068 result: orders open skills by gap priority",
    },
    mastery_rule: "mastered when the Wilson lower bound ≥ mastery with n ≥ min_n; failed when n ≥ min_n and below; unmeasured otherwise",
    mastery_report_rules: ["digest checks", "about this learner", "qualifying (measured runs)", "evaluator is neither the learner nor its operator"],
    gate: "a skill opens only when every transitive prerequisite is mastered; else blocked with prerequisite_failed or prerequisite_unmeasured",
    difficulty: "replayed from history per skill: start 1; after `window` attempts at the level, up when success ≥ up, down when ≤ down",
    leakage_guards: ["held-out entries carry digests only", "no training digest on the held-out list", "selection drawn from training only, re-checked", "planner sees mastery counts, never held-out task ids or results"],
    defaults: DEFAULTS,
    skill_states: SKILL_STATES,
    refusal_codes: REFUSAL_CODES,
    mastery_codes: MASTERY_CODES,
  };
}
