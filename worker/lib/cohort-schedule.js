/**
 * Collection and feature-computation schedule for the first cohort (#182).
 *
 * One daily run, in a fixed order, at one evaluation time (`as_of` = the tick):
 *   1. collect         scheduled collectors write observations (#197 contract)
 *   2. curated_review  curated records are read with their as-of and review-by dates
 *   3. compute         features and the coverage record per subject, at `as_of`
 *   4. publish         the gated publication job reads the coverage record (#179)
 * Daily matches the owner's #170 rule: seven consecutive daily snapshots.
 *
 * Nothing here runs or fetches. `planRun` turns the manifest into the ordered
 * plan for one tick; `scheduleProblems` checks that the schedule covers every
 * manifest entry exactly once and that every stage evaluates at the same time.
 * Wiring the run to a cron tick is the router's job (S03); freshness budgets
 * stay unset (#146), so every input reads `budget_unset` until they are set.
 */

export const SCHEDULE_VERSION = 'cohort-schedule/1';

export const COHORT_SCHEDULE = Object.freeze({
  version: SCHEDULE_VERSION,
  issue: 182,
  cadence: 'daily',
  cadence_seconds: 86400,
  // The existing daily tick in wrangler.jsonc. Not wired: an S03 request.
  trigger: Object.freeze({ cron: '17 3 * * *', wired: false }),
  stages: Object.freeze([
    Object.freeze({ key: 'collect', collector_kind: 'scheduled', after: [] }),
    Object.freeze({ key: 'curated_review', collector_kind: 'curated_record', after: [] }),
    Object.freeze({ key: 'compute', after: ['collect', 'curated_review'] }),
    Object.freeze({ key: 'publish', after: ['compute'] }),
  ]),
  // One attempt per input per tick. A failed attempt is recorded and the input
  // reads `unavailable`; nothing is carried forward as fresh (#182 acceptance).
  attempts_per_tick: 1,
  // Measured per run and recorded; limits set after baseline measurement.
  budgets: Object.freeze({ subrequests: null, cpu_ms: null }),
});

const isoOrNull = (t) => { const ms = Date.parse(t); return Number.isFinite(ms) ? new Date(ms).toISOString() : null; };

/** The plan for one tick. Deterministic: same manifest and tick give the same plan. */
export function planRun(manifest, tick, { classes = null, schedule = COHORT_SCHEDULE } = {}) {
  const as_of = isoOrNull(tick);
  if (!as_of) return { ok: false, reason: 'tick_not_a_time' };
  const entries = (manifest?.entries || []).filter((e) => !classes || classes.includes(e.class_label));
  const ids = (kind) => entries.filter((e) => e.collector?.kind === kind).map((e) => e.id).sort();
  const features = [...new Set(entries.flatMap((e) => e.collection?.features || []))].sort();
  const class_labels = [...new Set(entries.map((e) => e.class_label))].sort();
  const stages = schedule.stages.map((s) => ({
    key: s.key, after: [...s.after], as_of,
    ...(s.collector_kind ? { entries: ids(s.collector_kind) } : {}),
    ...(s.key === 'compute' ? { features } : {}),
    ...(s.key === 'publish' ? { class_labels } : {}),
  }));
  const budget_unset = entries.filter((e) => e.freshness_budget_ref == null).map((e) => e.id).sort();
  return { ok: true, version: schedule.version, cadence: schedule.cadence, as_of, snapshot_date: as_of.slice(0, 10), stages, budget_unset };
}

/** Problems with a schedule against a manifest. Empty = consistent (not "running"). */
export function scheduleProblems(manifest, schedule = COHORT_SCHEDULE) {
  const p = [];
  const keys = schedule.stages.map((s) => s.key);
  if (new Set(keys).size !== keys.length) p.push('stage_key_repeated');
  schedule.stages.forEach((s, i) => s.after.forEach((a) => { if (!keys.slice(0, i).includes(a)) p.push(`stage_order:${s.key}_after_${a}`); }));
  const inputKinds = schedule.stages.filter((s) => s.collector_kind).map((s) => s.collector_kind);
  for (const e of manifest?.entries || []) {
    const n = inputKinds.filter((k) => k === e.collector?.kind).length;
    if (n !== 1) p.push(`entry_not_scheduled_once:${e.id}`);
  }
  const compute = schedule.stages.find((s) => s.key === 'compute');
  if (!compute || !schedule.stages.filter((s) => s.collector_kind).every((s) => compute.after.includes(s.key))) p.push('compute_before_inputs');
  const publish = schedule.stages.find((s) => s.key === 'publish');
  if (!publish || !publish.after.includes('compute')) p.push('publish_before_compute');
  if (!(schedule.cadence === 'daily' && schedule.cadence_seconds === 86400)) p.push('cadence_not_daily');
  if (!(Number.isInteger(schedule.attempts_per_tick) && schedule.attempts_per_tick >= 1)) p.push('attempts_not_set');
  return p;
}

/**
 * Whether a budget (seconds) can ever read fresh under this cadence. A budget
 * shorter than one cadence period would make every input stale before the
 * next run; null is unset and reads `budget_unset`, never fresh.
 */
export function budgetFitsCadence(budget_seconds, schedule = COHORT_SCHEDULE) {
  if (budget_seconds == null) return { ok: false, reason: 'budget_unset' };
  if (!(Number.isFinite(budget_seconds) && budget_seconds > 0)) return { ok: false, reason: 'budget_not_positive' };
  return budget_seconds >= schedule.cadence_seconds ? { ok: true } : { ok: false, reason: 'budget_shorter_than_cadence' };
}
