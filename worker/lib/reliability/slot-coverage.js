// worker/lib/reliability/slot-coverage.js — scheduled attempt vs completed coverage (#753).
// ----------------------------------------------------------------------------
// A cron invocation that returned 200 answers "did the scheduler fire?", not
// "is this slot covered?". A slot is covered only by a run that completed with
// complete evidence for every expected asset (or a recorded deliberate skip).
// Fact age is taken from the observation time of the data, never from when a
// value was (re)written, so rewriting a stale cached value cannot reset it.
// A disabled job and a stalled job are reported differently.
// Pure functions; the clock is injected.
// ----------------------------------------------------------------------------

export const SLOT_COVERAGE_VERSION = "1.0.0";
export const SLOT_STATE = Object.freeze({
  COVERED: "covered",               // completed, evidence complete
  ATTEMPTED: "attempted_not_covered", // invoked (maybe HTTP 200) but not completed with full evidence
  DUE: "due",                       // no qualifying run and past slot + grace
  PENDING: "pending",               // not yet past slot + grace
  DISABLED: "disabled",             // job disabled by an operator: not due, not covered
});
const H = 3600_000;

export function expectedSlots(startIso, hours) {
  const t0 = Date.parse(startIso);
  if (t0 % H !== 0) throw new Error("slots start on a UTC hour");
  return Array.from({ length: hours }, (_, i) => new Date(t0 + i * H).toISOString());
}

/**
 * runs: [{ run_id, slot, invoked: true, status: "completed"|"failed"|"started",
 *          assets: { [asset]: { observed_at, written_at } | { skipped: "deliberate" } } }]
 * job: { enabled: boolean, disabled_at? }
 */
export function slotCoverage(slots, runs, { now, grace_ms = 15 * 60_000, assets, job = { enabled: true } }) {
  const seen = new Set(), duplicates = [];
  const bySlot = new Map();
  for (const r of runs) {
    if (seen.has(r.run_id)) { duplicates.push(r.run_id); continue; }   // duplicated run record counts once
    seen.add(r.run_id);
    if (!bySlot.has(r.slot)) bySlot.set(r.slot, []);
    bySlot.get(r.slot).push(r);
  }
  const rows = slots.map((slot) => {
    const rs = bySlot.get(slot) ?? [];
    const disabled = job.enabled === false && (job.disabled_at == null || Date.parse(slot) >= Date.parse(job.disabled_at));
    const complete = rs.find((r) => r.status === "completed" && assets.every((a) => r.assets?.[a] && (r.assets[a].skipped === "deliberate" || Date.parse(r.assets[a].observed_at) <= now)));
    const skips = complete ? assets.filter((a) => complete.assets[a].skipped === "deliberate") : [];
    let state;
    if (complete) state = SLOT_STATE.COVERED;
    else if (disabled) state = SLOT_STATE.DISABLED;
    else if (rs.length) state = now > Date.parse(slot) + grace_ms ? SLOT_STATE.ATTEMPTED : SLOT_STATE.PENDING;
    else state = now > Date.parse(slot) + grace_ms ? SLOT_STATE.DUE : SLOT_STATE.PENDING;
    return { slot, state, attempts: rs.length, deliberate_skips: skips, run: complete?.run_id ?? null };
  });
  // Fact age per asset: from the newest observation actually covered, never from written_at.
  const factAge = {};
  for (const a of assets) {
    const obs = rows.filter((x) => x.run).map((x) => bySlot.get(x.slot).find((r) => r.run_id === x.run).assets[a]).filter((v) => v && Date.parse(v.observed_at) <= now).map((v) => Date.parse(v.observed_at));
    factAge[a] = obs.length ? Math.round((now - Math.max(...obs)) / 1000) : null;
  }
  const lastCovered = rows.filter((x) => x.state === SLOT_STATE.COVERED).map((x) => Date.parse(x.slot)).sort((a, b) => b - a)[0] ?? null;
  const overdue = rows.filter((x) => x.state === SLOT_STATE.DUE || x.state === SLOT_STATE.ATTEMPTED).length;
  const jobState = job.enabled === false ? "disabled" : overdue >= 2 && (lastCovered == null || now - lastCovered > 2 * H) ? "stalled" : "running";
  return {
    rows, duplicates, fact_age_s: factAge, job_state: jobState,
    counts: Object.fromEntries(Object.values(SLOT_STATE).map((s) => [s, rows.filter((x) => x.state === s).length])),
    still_due: rows.filter((x) => x.state === SLOT_STATE.DUE || x.state === SLOT_STATE.ATTEMPTED).map((x) => x.slot),
  };
}
