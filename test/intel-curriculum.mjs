/* Curriculum and task-difficulty progression (INT-069, #1137): positive,
 * negative and adversarial cases on synthetic registries, pools and reports.
 *
 * Acceptance: progression is blocked on a failed prerequisite, and there is
 * no evaluator leakage — held-out material is never selected or even
 * received beyond digests, training material may not overlap it, and
 * mastery counts only from qualifying reports by an independent evaluator.
 *
 * Standalone, offline: node --no-warnings test/intel-curriculum.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { plan, masteryFrom, describe, REFUSAL_CODES } from "../tools/intel/eval/curriculum.mjs";
import { sealRegistry } from "../tools/intel/eval/skills.mjs";
import { compare, wilson } from "../tools/intel/eval/longitudinal.mjs";
import { discover } from "../tools/intel/eval/gaps.mjs";
import { tasks, cohort, run, digestOf } from "./fixtures/intel-eval/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const clone = (x) => structuredClone(x);
const ids = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${String(from + i).padStart(3, "0")}`);
const passing = (list) => { const s = new Set(list); return (t) => (s.has(t) ? "pass" : "fail"); };

/* ---------- registry: parsing → {queries, caching} → planning; docs alone ---------- */
const REG = sealRegistry({ skills: [
  { skill: "parsing", risk: "high", prerequisites: [] },
  { skill: "queries", risk: "medium", prerequisites: ["parsing"] },
  { skill: "caching", risk: "high", prerequisites: ["parsing"] },
  { skill: "docs", risk: "low", prerequisites: [] },
  { skill: "planning", risk: "medium", prerequisites: ["queries", "caching"] },
] });
const LEARNER = { kind: "specialist", id: "coder", operator: "ops-a" };

/* ---------- held-out evaluation (INT-067 report) ---------- */
const H = { parsing: tasks("pa", 30, { skill: "parsing" }), queries: tasks("qu", 30, { skill: "queries" }), caching: tasks("ca", 30, { skill: "caching" }), planning: tasks("pl", 30, { skill: "planning" }) };
const TR_IN_COHORT = tasks("tc", 30, { skill: "docs", split: "training" });   // docs measured only on training tasks
const C1 = cohort("cur", 1, [...Object.values(H).flat(), ...TR_IN_COHORT]);
const COH = new Map([[C1.digest, C1]]);
function reportFor(passList, opts = {}) {
  const b = run("cur-v1", C1, { version: "v1", outcome: () => "fail", started_at: "2026-12-10T00:00:00Z", ...opts.base });
  const c = run("cur-v2", C1, { version: "v2", outcome: passing(passList), started_at: "2026-12-17T00:00:00Z", ...opts.cand });
  return compare(b, c, { cohorts: COH }).report;
}
const PASS = [...ids("pa", 1, 29), ...ids("qu", 1, 10), ...ids("ca", 1, 30), ...ids("pl", 1, 15), ...ids("tc", 1, 30)];
const REPORT = reportFor(PASS);
const HELDOUT = C1.tasks.filter((t) => t.split === "heldout").map((t) => ({ digest: t.digest, skill: t.skill }));

/* ---------- training pool: 3 levels × 4 tasks per skill ---------- */
const TRAINING = [];
for (const s of ["parsing", "queries", "caching", "docs", "planning"]) for (let d = 1; d <= 3; d++) for (let i = 1; i <= 4; i++) {
  const task = `t-${s}-l${d}-${i}`;
  TRAINING.push({ task, digest: digestOf(`train:${task}`), skill: s, difficulty: d, answer: `expected output ${i}` });
}

/* ---------- mastery ---------- */
const M = masteryFrom(REPORT, LEARNER);
const MS = M.mastery || {};
check("mastery: from a qualifying report by an independent evaluator", M.ok, M);
check("mastery: fixture premise — 29/30 and 30/30 lower bounds ≥ 0.8; 10/30 and 15/30 below", wilson(29, 30)[0] >= 0.8 && wilson(30, 30)[0] >= 0.8 && wilson(15, 30)[0] < 0.8);
check("mastery: parsing and caching mastered; queries and planning failed",
  MS.parsing?.status === "mastered" && MS.caching?.status === "mastered" && MS.queries?.status === "failed" && MS.planning?.status === "failed", MS);
check("mastery: docs (training tasks only in the report) is not mastered — training results never count", !MS.docs || MS.docs.status !== "mastered", MS.docs);
check("mastery: only counts, intervals and the report digest leave masteryFrom",
  Object.values(MS).every((m) => Object.keys(m).sort().join() === "ci,k,n,report,status"));
check("mastery: no held-out task id reaches the planner's input", !/"(pa|qu|ca|pl)-\d{3}"/.test(JSON.stringify(MS)));

const BASE = { registry: REG, training: TRAINING, heldout: HELDOUT, mastery: MS, learner: LEARNER, seed: "s1" };

/* ---------- the acceptance case: progression blocked on a failed prerequisite ---------- */
const P = plan(BASE);
const row = (p, s) => p.plan.skills.find((r) => r.skill === s);
check("plan: ok", P.ok, P);
check("plan: skills listed in prerequisite order", P.plan?.skills.map((r) => r.skill).join() === "docs,parsing,caching,queries,planning");
check("plan: mastered skills get no tasks", row(P, "parsing").state === "mastered" && row(P, "caching").state === "mastered" && row(P, "parsing").tasks.length === 0);
check("plan: queries (failed, prerequisite mastered) is open at level 1", row(P, "queries").state === "open" && row(P, "queries").level === 1 && row(P, "queries").tasks.length === 4);
check("plan: planning is BLOCKED because its prerequisite queries failed", row(P, "planning").state === "blocked" && row(P, "planning").blocked_by.map((b) => `${b.skill}:${b.reason}`).join() === "queries:prerequisite_failed", row(P, "planning"));
check("plan: a blocked skill gets no tasks", row(P, "planning").tasks.length === 0 && !P.plan.selection.some((x) => x.skill === "planning"));
check("plan: docs (no prerequisites, unmeasured) is open", row(P, "docs").state === "open");
check("plan: selection = 4 docs + 4 queries at level 1, capped at k = 10", P.plan.selection.length === 8 && P.plan.selection.every((x) => x.difficulty === 1));
{
  const fixedQ = { ...MS, queries: { ...MS.queries, status: "mastered" } };
  check("progression: an interval that does not follow from the counts is refused", plan({ ...BASE, mastery: { ...MS, parsing: { ...MS.parsing, ci: [0.99, 1] } } }).code === "mastery_malformed");
  const contradicted = plan({ ...BASE, mastery: fixedQ });
  check("progression: a mastery label cannot override failing held-out counts", row(contradicted, "planning").state === "blocked");
  const stronger = masteryFrom(reportFor([...PASS, ...ids("qu", 11, 30)]), LEARNER).mastery;
  const p2 = plan({ ...BASE, mastery: stronger });
  check("progression: once queries is mastered, planning opens", row(p2, "planning").state === "open" && row(p2, "planning").tasks.length > 0);
  const { queries: ignored, ...unm } = MS;
  check("progression: an unmeasured prerequisite also blocks (prerequisite_unmeasured)", row(plan({ ...BASE, mastery: unm }), "planning").blocked_by[0].reason === "prerequisite_unmeasured");
  const noParse = masteryFrom(reportFor(PASS.filter((task) => !task.startsWith("pa-"))), LEARNER).mastery;
  const p3 = plan({ ...BASE, mastery: noParse });
  check("progression: a failed root blocks its unmastered dependents, transitively (planning via parsing and queries)",
    row(p3, "queries").state === "blocked" && row(p3, "planning").state === "blocked" && row(p3, "planning").blocked_by.map((b) => `${b.skill}:${b.reason}`).join() === "parsing:prerequisite_failed,queries:prerequisite_failed", row(p3, "planning"));
  check("progression: a skill already mastered on held-out stays mastered (measured), and is not a blocker", row(p3, "caching").state === "mastered");
  check("progression: …and only the root and independent skills get tasks", p3.plan.selection.every((x) => ["parsing", "docs"].includes(x.skill)));
  check("progression: mastery absent from the map counts as unmeasured", row(plan({ ...BASE, mastery: {} }), "queries").blocked_by[0].reason === "prerequisite_unmeasured");
  const strict = plan({ ...BASE, mastery: stronger, min_n: 31 });
  check("progression: the planner applies its own minimum to derived counts",
    row(strict, "planning").state === "blocked" && row(strict, "planning").blocked_by.every((p) => p.reason === "prerequisite_unmeasured"));
  const higherTarget = plan({ ...BASE, mastery: stronger, mastery_target: 0.95 });
  check("progression: the planner applies its own Wilson lower-bound target",
    higherTarget.plan.options.mastery === 0.95 && row(higherTarget, "planning").blocked_by.some((p) => p.reason === "prerequisite_failed"));
}

/* ---------- adaptive difficulty ---------- */
{
  const at = (s, d) => TRAINING.filter((t) => t.skill === s && t.difficulty === d).map((t) => t.task);
  const h = (list, outcome) => list.map((task) => ({ task, outcome }));
  const five = [...at("queries", 1), at("queries", 1)[0]];
  const up = plan({ ...BASE, history: h(five, "pass") });
  check("difficulty: 5 passes at level 1 → level 2", row(up, "queries").level === 2 && row(up, "queries").tasks.every((t) => t.includes("-l2-")), row(up, "queries"));
  const down = plan({ ...BASE, history: [...h(five, "pass"), ...h([...at("queries", 2), at("queries", 2)[0]], "fail")] });
  check("difficulty: then 5 fails at level 2 → back to level 1", row(down, "queries").level === 1);
  const mixed = plan({ ...BASE, history: h(five, "pass").map((x, i) => (i % 2 ? { ...x, outcome: "fail" } : x)) });
  check("difficulty: 3 of 5 passes stays at level 1", row(mixed, "queries").level === 1);
  const four = plan({ ...BASE, history: h(at("queries", 1), "pass") });
  check("difficulty: fewer than `window` attempts do not move the level", row(four, "queries").level === 1);
  const passedFirst = plan({ ...BASE, history: h(at("queries", 1).slice(0, 2), "pass"), per_skill: 2 });
  check("selection: tasks not yet passed come first", row(passedFirst, "queries").tasks.every((t) => !at("queries", 1).slice(0, 2).includes(t)), row(passedFirst, "queries").tasks);
  const replay = plan({ ...BASE, history: [...h(five, "pass"), ...h(five, "pass")] });
  check("difficulty: repeating easier tasks after moving up does not move the level again", row(replay, "queries").level === 2, row(replay, "queries"));
  const top = plan({ ...BASE, history: h([...at("queries", 1), at("queries", 1)[0], ...at("queries", 2), at("queries", 2)[0], ...at("queries", 3), at("queries", 3)[0]], "pass") });
  check("difficulty: beyond the pool's top level, no tasks are invented", row(top, "queries").level === 4 && row(top, "queries").tasks.length === 0 && row(top, "queries").available === 0);
}

/* ---------- mastery needs enough held-out tasks and a confident lower bound ---------- */
{
  const U = { parsing: tasks("up", 30, { skill: "parsing" }), docs: tasks("ud", 10, { skill: "docs" }) };
  const CU = cohort("cur-u", 1, Object.values(U).flat());
  const pass = passing([...ids("up", 1, 26), ...ids("ud", 1, 10)]);
  const rep = compare(run("u-v1", CU, { version: "v1", outcome: () => "fail", started_at: "2026-12-01T00:00:00Z" }), run("u-v2", CU, { version: "v2", outcome: pass, started_at: "2026-12-18T00:00:00Z" }), { cohorts: new Map([[CU.digest, CU]]) }).report;
  const m = masteryFrom(rep, LEARNER).mastery;
  check("mastery: 26/30 (0.87 point estimate, lower bound < 0.8) is failed, not mastered", m.parsing.status === "failed" && m.parsing.k === 26 && m.parsing.ci[0] < 0.8, m.parsing);
  check("mastery: 10/10 on only 10 tasks (< min_n 20) is unmeasured", m.docs.status === "unmeasured" && m.docs.n === 10, m.docs);
}

/* ---------- no evaluator leakage ---------- */
{
  const heldDigests = new Set(HELDOUT.map((x) => x.digest));
  const all = [P, plan({ ...BASE, mastery: {} }), plan({ ...BASE, k: 100, per_skill: 100 })];
  check("leakage: no selected task is on the held-out list (all plans, uncapped too)", all.every((p) => p.ok && p.plan.selection.every((x) => !heldDigests.has(x.digest))));
  check("leakage: the plan carries no held-out digest or task id", all.every((p) => ![...heldDigests].some((d) => JSON.stringify(p.plan).includes(d)) && !/"(pa|qu|ca|pl)-\d{3}"/.test(JSON.stringify(p.plan))));
  const overlap = [...TRAINING, { task: "t-sneaky", digest: HELDOUT[0].digest, skill: "parsing", difficulty: 1, answer: "copied" }];
  check("leakage: a training task that is a held-out task → heldout_overlap", plan({ ...BASE, training: overlap }).code === "heldout_overlap");
  const invalidTrainingDigest = [...TRAINING, { ...overlap.at(-1), digest: [HELDOUT[0].digest] }];
  check("leakage: training digests must be strings", plan({ ...BASE, training: invalidTrainingDigest }).code === "training_malformed");
  const invalidHeldoutDigest = HELDOUT.map((h, i) => i === 0 ? { ...h, digest: [h.digest] } : h);
  check("leakage: held-out digests must be strings", plan({ ...BASE, heldout: invalidHeldoutDigest }).code === "heldout_malformed");
  const exposed = [...HELDOUT.slice(1), { ...HELDOUT[0], answer: "42" }];
  check("leakage: a held-out entry carrying an answer → heldout_answer_exposed", plan({ ...BASE, heldout: exposed }).code === "heldout_answer_exposed");
  const prompt = [...HELDOUT.slice(1), { ...HELDOUT[0], prompt: "…" }];
  check("leakage: a held-out entry carrying a prompt → heldout_answer_exposed", plan({ ...BASE, heldout: prompt }).code === "heldout_answer_exposed");
  const selfEval = reportFor(PASS, { cand: { evaluator: "ops-a", operator: "ops-z" } });
  check("leakage: a report evaluated by the learner's operator gives no mastery → evaluator_not_independent", masteryFrom(selfEval, LEARNER).code === "evaluator_not_independent");
  const baselineSelfEval = reportFor(PASS, { base: { evaluator: "OPS-A", operator: "ops-z" } });
  check("leakage: the baseline evaluator also must be independent of the learner's operator",
    masteryFrom(baselineSelfEval, LEARNER).code === "evaluator_not_independent");
  check("leakage: …nor by the learner itself", masteryFrom(REPORT, { ...LEARNER, operator: "eval-b" }).code === "evaluator_not_independent");
  const syn = reportFor(PASS, { cand: { source_kind: "synthetic" } });
  check("mastery: a non-qualifying (synthetic) report → report_not_qualifying", masteryFrom(syn, LEARNER).code === "report_not_qualifying");
  check("mastery: a report about another subject → subject_mismatch", masteryFrom(REPORT, { ...LEARNER, id: "other" }).code === "subject_mismatch");
  const t = clone(REPORT); t.by_skill.skills.queries.candidate.k = 30;
  check("mastery: a tampered report (queries inflated to 30/30) → report_rejected", masteryFrom(t, LEARNER).code === "report_rejected");
  const histHeld = [{ task: "pa-001", outcome: "pass" }];
  check("history: an attempt on a non-training task (a held-out id) → history_unknown_task", plan({ ...BASE, history: histHeld }).code === "history_unknown_task");
  check("leakage: mastery counts require enough entries in that skill's digest inventory",
    plan({ ...BASE, heldout: HELDOUT.filter((h) => h.skill !== "queries") }).code === "mastery_malformed");
  check("leakage: a digest cannot count towards two different held-out skills",
    plan({ ...BASE, heldout: [...HELDOUT, { ...HELDOUT[0], skill: "docs" }] }).code === "heldout_malformed");
}

/* ---------- gap-driven ordering (INT-068) ---------- */
{
  const gaps = discover({ registry: REG, reports: [REPORT], knowledge: [], now: "2026-12-19T12:00:00Z" }).result;
  const g = plan({ ...BASE, gaps, k: 4 });
  const qPri = Math.max(...gaps.gaps.filter((x) => x.skill === "queries").map((x) => x.priority));
  const dPri = Math.max(...gaps.gaps.filter((x) => x.skill === "docs").map((x) => x.priority));
  check("gaps: fixture premise — queries has a higher gap priority than docs", qPri > dPri, { qPri, dPri });
  check("gaps: with k = 4, the higher-priority open skill (queries) gets the tasks", g.plan.selection.every((x) => x.skill === "queries") && g.plan.inputs.gaps === gaps.digest, g.plan.selection);
  check("gaps: without gaps, prerequisite order decides (docs first)", plan({ ...BASE, k: 4 }).plan.selection.every((x) => x.skill === "docs"));
  check("gaps: a blocked skill stays blocked whatever its gap priority", row(plan({ ...BASE, gaps: { gaps: [{ skill: "planning", priority: 999 }] } }), "planning").state === "blocked");
}

/* ---------- determinism ---------- */
{
  const a = plan(BASE).plan, b = plan({ ...BASE, training: [...TRAINING].reverse() }).plan;
  check("deterministic: training order does not change the plan", a.digest === b.digest);
  const item = TRAINING.find((t) => t.skill === "docs" && t.difficulty === 1);
  const aliases = [item, { ...item, task: "t-docs-alias" }];
  const left = plan({ ...BASE, training: aliases, k: 1 }).plan;
  const right = plan({ ...BASE, training: [...aliases].reverse(), k: 1 }).plan;
  check("deterministic: training aliases with the same digest use task IDs to break ties", left.digest === right.digest);
  const picks = ["s1", "s2", "s3", "s4", "s5"].map((seed) => plan({ ...BASE, seed, per_skill: 2 }).plan.selection.map((x) => x.task).join());
  check("deterministic: different seeds pick different tasks within a level", new Set(picks).size > 1, picks);
  check("selection: k caps the total (k = 3 → 3 tasks; k = 6 → 4 + 2)", plan({ ...BASE, k: 3 }).plan.selection.length === 3 && plan({ ...BASE, k: 6 }).plan.selection.map((x) => x.skill).join() === "docs,docs,docs,docs,queries,queries");
  const c = plan({ ...BASE, seed: "s2" }).plan;
  check("deterministic: the seed changes task order within a level, not the skill states", c.digest !== a.digest && JSON.stringify(c.skills.map((r) => [r.skill, r.state, r.level])) === JSON.stringify(a.skills.map((r) => [r.skill, r.state, r.level])));
  check("plan inputs are recorded by digest (the seed hashed)", /^[0-9a-f]{64}$/.test(a.inputs.mastery) && a.inputs.seed !== "s1" && a.inputs.heldout_count === 120);
}

/* ---------- malformed input ---------- */
{
  const code = (over) => plan({ ...BASE, ...over }).code;
  check("refused: training task of an unknown skill", code({ training: [...TRAINING, { task: "t-x", digest: digestOf("x"), skill: "alchemy", difficulty: 1 }] }) === "training_unknown_skill");
  check("refused: difficulty out of range", code({ training: [...TRAINING, { task: "t-x", digest: digestOf("x"), skill: "docs", difficulty: 9 }] }) === "training_malformed");
  check("refused: duplicate training task", code({ training: [...TRAINING, TRAINING[0]] }) === "training_malformed");
  check("refused: unknown mastery status", code({ mastery: { parsing: { status: "great" } } }) === "mastery_malformed");
  check("refused: a bare mastery label has no held-out counts", code({ mastery: { parsing: { status: "mastered" } } }) === "mastery_malformed");
  check("refused: zero difficulty window, out-of-range level, and reversed thresholds",
    [{ window: 0 }, { max_level: 6 }, { up: 0.4, down: 0.8 }].every((options) => code(options) === "malformed"));
  check("refused: nonpositive held-out minimum in both entry points",
    code({ min_n: 0 }) === "malformed" && masteryFrom(REPORT, LEARNER, { min_n: 0 }).code === "malformed");
  check("refused: bad history outcome", code({ history: [{ task: TRAINING[0].task, outcome: "maybe" }] }) === "history_malformed");
  check("refused: invalid registry", code({ registry: { ...REG, digest: "0" } }) === "registry_invalid");
  check("refused: malformed learner", code({ learner: { id: "coder" } }) === "learner_malformed");
  check("refused: malformed held-out entry", code({ heldout: [{ digest: "x", skill: "docs" }] }) === "heldout_malformed");
  check("every refusal used is documented", ["heldout_overlap", "heldout_answer_exposed", "history_unknown_task", "training_unknown_skill"].every((c) => REFUSAL_CODES.includes(c)));
}

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/curriculum.v1.json");
  check("contract: file matches describe() (regenerate with curriculum-cli.mjs --write-contract)", fs.readFileSync(file, "utf8") === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cu-"));
  const f = path.join(dir, "in.json");
  fs.writeFileSync(f, JSON.stringify({ registry: REG, training: TRAINING, heldout: HELDOUT, report: REPORT, learner: LEARNER, seed: "s1" }));
  const r = spawnSync(process.execPath, [path.join(root, "tools/intel/eval/curriculum-cli.mjs"), "plan", f], { encoding: "utf8" });
  check("cli: plan exits 0 with the library's digest", r.status === 0 && JSON.parse(r.stdout).plan.digest === P.plan.digest, r.stderr || r.stdout.slice(0, 300));
  const g = path.join(dir, "bad.json");
  fs.writeFileSync(g, JSON.stringify({ registry: REG, training: TRAINING, heldout: HELDOUT, report: REPORT, learner: { ...LEARNER, operator: "eval-b" } }));
  const b = spawnSync(process.execPath, [path.join(root, "tools/intel/eval/curriculum-cli.mjs"), "plan", g], { encoding: "utf8" });
  check("cli: a self-evaluated report exits 1", b.status === 1 && JSON.parse(b.stdout).code === "evaluator_not_independent");
  fs.writeFileSync(f, JSON.stringify({ registry: REG, training: TRAINING, heldout: HELDOUT, report: REPORT, learner: LEARNER, min_n: 31 }));
  const strict = spawnSync(process.execPath, [path.join(root, "tools/intel/eval/curriculum-cli.mjs"), "plan", f], { encoding: "utf8" });
  const result = JSON.parse(strict.stdout);
  check("cli: custom mastery options apply to prerequisite blocking", strict.status === 0
    && row(result, "queries").blocked_by[0]?.reason === "prerequisite_unmeasured");
  fs.writeFileSync(f, JSON.stringify({ registry: REG, training: TRAINING, heldout: HELDOUT, report: REPORT, learner: LEARNER, mastery_target: 0.95 }));
  const high = spawnSync(process.execPath, [path.join(root, "tools/intel/eval/curriculum-cli.mjs"), "plan", f], { encoding: "utf8" });
  const highResult = JSON.parse(high.stdout);
  check("cli: a custom Wilson lower-bound target applies to prerequisite blocking", high.status === 0
    && highResult.plan.options.mastery === 0.95 && row(highResult, "queries").blocked_by[0]?.reason === "prerequisite_failed");
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // 20 of 30 parsing tasks errored; the 10 that ran all passed.
  const errs = reportFor([], { cand: { outcome: (t) => (t.startsWith("pa-") ? (Number(t.slice(3)) <= 20 ? "error" : "pass") : t.startsWith("ca-") && t === "ca-001" ? "skipped" : "pass") } });
  const m = masteryFrom(errs, LEARNER).mastery;
  check("mastery: tasks that errored count against the skill", m?.parsing.status === "failed" && m.parsing.k === 10 && m.parsing.n === 30, m?.parsing);
  check("mastery: one skipped task of 30 is counted, not hidden", m?.caching.n === 30 && m.caching.k === 29, m?.caching);
  // Sealed again after the edit, so that the content is what is judged and not the digest.
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
  const edited = (edit) => { const { digest, ...x } = clone(errs); edit(x); return { ...x, digest: createHash("sha256").update(canon(x)).digest("hex") }; };
  check("control: a report sealed again without an edit is accepted", masteryFrom(edited(() => {}), LEARNER).ok, masteryFrom(edited(() => {}), LEARNER));
  const older = edited((x) => { delete x.heldout_totals; });
  check("mastery: a report from before the totals is outdated, not rejected as broken", masteryFrom(older, LEARNER).code === "report_outdated", masteryFrom(older, LEARNER));
  const forged = edited((x) => { delete x.heldout_totals.candidate.parsing.scored; });
  check("mastery: a report that does not say how many were left out is refused", masteryFrom(forged, LEARNER).code === "report_rejected", masteryFrom(forged, LEARNER));
}

/* ---------- tasks the baseline did not have, and tasks that did not run ---------- */
{
  const more = cohort("cur", 2, [...C1.tasks, ...tasks("np", 80, { skill: "parsing" })]);
  const b = run("cur-v1", C1, { version: "v1", outcome: () => "fail", started_at: "2026-12-10T00:00:00Z" });
  const with80 = (how) => masteryFrom(compare(b, run("cur-v2", more, { version: "v2", outcome: (t) => (t.startsWith("np") ? how : passing(PASS)(t)), started_at: "2026-12-17T00:00:00Z" }), { cohorts: new Map([...COH, [more.digest, more]]) }).report, LEARNER).mastery.parsing;
  for (const how of ["fail", "error", "skipped"]) check(`mastery: 80 new tasks that ${how === "fail" ? "fail" : how === "error" ? "error" : "are skipped"} end mastery`, with80(how).status !== "mastered" && with80(how).n === 110, with80(how));
  check("mastery: 80 new tasks that pass keep it", with80("pass").status === "mastered" && with80("pass").k === 109);
}

suiteResult(passed, failed);
