// Synthetic evaluation cohorts and runs for the Epic 12 tests (INT-067 to
// INT-069, #1135–#1137). Invented task ids, digests, subjects and people; no
// real task, model or result.
import { createHash } from "node:crypto";
import { sealCohort, sealRun } from "../../../tools/intel/eval/longitudinal.mjs";

export const digestOf = (s) => createHash("sha256").update(`fixture-task:${s}`).digest("hex");

/** Tasks: `${prefix}-001`… with a skill and split. `rev` changes the task digest (same id, new content). */
export function tasks(prefix, n, { skill = "parsing", split = "heldout", rev = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const task = `${prefix}-${String(i + 1).padStart(3, "0")}`;
    return { task, digest: digestOf(`${task}#${rev}`), skill, split };
  });
}

export const cohort = (name, version, list) => sealCohort({ cohort: name, version, tasks: list });

/**
 * A run. `outcome(task, index)` returns pass | fail | error | skipped.
 * Defaults: measured source, operator ops-a, evaluator eval-b.
 */
export function run(id, c, { subject = "coder", version = "v1", kind = "specialist", outcome = () => "pass",
  source_kind = "measured", operator = "ops-a", evaluator = "eval-b", started_at = "2026-12-19T12:00:00Z" } = {}) {
  return sealRun({
    run: id, subject: { kind, id: subject, version }, cohort: { cohort: c.cohort, version: c.version, digest: c.digest },
    operator, evaluator, source_kind, started_at,
    results: c.tasks.map((t, i) => ({ task: t.task, digest: t.digest, outcome: outcome(t.task, i) })),
  });
}

/** Outcome helper: pass for indexes in [0, passFirst), fail after; `flip` lists task ids whose outcome is inverted. */
export const firstPass = (passFirst, flip = []) => (task, i) => {
  const base = i < passFirst ? "pass" : "fail";
  return flip.includes(task) ? (base === "pass" ? "fail" : "pass") : base;
};
