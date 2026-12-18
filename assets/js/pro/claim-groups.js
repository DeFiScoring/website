// assets/js/pro/claim-groups.js
// ----------------------------------------------------------------------------
// Group related reports by origin and keep disputed claims apart (#854).
// Pure: no DOM, no network, no inference.
//
//   groupByOrigin(reports)                → roots, independent observations, uncertain lineage
//   combinable(a, b)                      → { ok } or the reasons two observations differ
//   combine(observations)                 → a mean only when every pair is combinable
//   asKnown(reports, t)                   → what was known at t: no look-ahead
//   governanceStage(events, t)            → proposed | voted | executed | finalized, as known at t
//   conflictTable(reports, t)             → one row per claim, values by source family
//   evaluateHoldout(cases, run)           → errors against a human answer key
//
// A report: { report_id, publisher, origin_ref, data_origin, lineage: copy|independent|unknown,
//   first_observed_at, supersedes?, kind?: report|correction|recovery,
//   claim: { subject, measure, value, unit, window, family, venue, at } }
//   window  instant_low | hourly_open | daily_close | point_in_time | …
//   family  issuer_claim | settlement | oracle | market | governance
// ----------------------------------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const GOVERNANCE_STAGES = Object.freeze(["proposed", "voted", "executed", "finalized"]);
const EFFECTIVE = new Set(["executed", "finalized"]);

/**
 * Copies of one disclosure count as one root. Roots that repeat the same
 * underlying data are one independent observation. Unknown lineage is kept
 * aside as uncertain: never merged, never counted as independent.
 */
export function groupByOrigin(reports) {
  const uncertain = [], roots = new Map();
  for (const r of reports) {
    if (r.lineage === "unknown" || !r.origin_ref) { uncertain.push({ report_id: r.report_id, publisher: r.publisher, reason: "lineage unknown" }); continue; }
    if (!roots.has(r.origin_ref)) roots.set(r.origin_ref, { origin_ref: r.origin_ref, data_origin: r.data_origin || r.origin_ref, reports: [], publishers: new Set() });
    const g = roots.get(r.origin_ref);
    g.reports.push(r.report_id);
    g.publishers.add(r.publisher);
  }
  const list = [...roots.values()].map((g) => ({ origin_ref: g.origin_ref, data_origin: g.data_origin, copies: g.reports.length, publishers: [...g.publishers].sort(), reports: g.reports.sort() }))
    .sort((a, b) => (a.origin_ref < b.origin_ref ? -1 : 1));
  const dataOrigins = [...new Set(list.map((g) => g.data_origin))].sort();
  return {
    known_roots: list.length, roots: list,
    independent_observations: dataOrigins.length, data_origins: dataOrigins,
    distinct_publishers: [...new Set(list.flatMap((g) => g.publishers))].sort(),
    uncertain,
    note: uncertain.length ? `${uncertain.length} report(s) with unknown lineage are listed but not counted as independent.` : null,
  };
}

const LABEL = { instant_low: "an instantaneous market low", hourly_open: "an hourly opening price", daily_close: "a daily close", point_in_time: "a point-in-time reading" };

/** Two observations can be combined only when they measure the same thing the same way. */
export function combinable(a, b) {
  const ca = a.claim || a, cb = b.claim || b;
  const reasons = [];
  if (ca.subject !== cb.subject) reasons.push("different subject");
  if (ca.measure !== cb.measure) reasons.push("different measure");
  if (ca.unit !== cb.unit) reasons.push("different unit");
  if (ca.family !== cb.family) reasons.push(`different source family: ${String(ca.family).replace(/_/g, " ")} vs ${String(cb.family).replace(/_/g, " ")}`);
  if (ca.window !== cb.window) reasons.push(`different window: ${LABEL[ca.window] || ca.window} vs ${LABEL[cb.window] || cb.window}`);
  if ((ca.venue || null) !== (cb.venue || null)) reasons.push("different venue");
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

const toUnits = (s) => { const [i, f = ""] = String(s).split("."); return { v: BigInt(i + f.padEnd(18, "0").slice(0, 18)), ok: /^-?\d+(\.\d+)?$/.test(String(s)) }; };
const fromUnits = (v) => { const neg = v < 0n; const a = (neg ? -v : v).toString().padStart(19, "0"); return `${neg ? "-" : ""}${a.slice(0, -18)}.${a.slice(-18)}`.replace(/\.?0+$/, ""); };

/** A mean only when every pair is combinable; otherwise a refusal naming the first pair that is not. */
export function combine(obs) {
  if (!obs.length) return { ok: false, reason: "no observations" };
  for (let i = 0; i < obs.length; i++) for (let j = i + 1; j < obs.length; j++) {
    const c = combinable(obs[i], obs[j]);
    if (!c.ok) return { ok: false, reason: "not_combinable", pair: [obs[i].report_id, obs[j].report_id], reasons: c.reasons };
  }
  const vals = obs.map((o) => toUnits((o.claim || o).value));
  if (vals.some((x) => !x.ok)) return { ok: false, reason: "value not decimal" };
  return { ok: true, value: fromUnits(vals.reduce((s, x) => s + x.v, 0n) / BigInt(vals.length)), n: obs.length };
}

/**
 * What was known at t. A report counts from its first observation, not its
 * publication or occurrence time. A correction or recovery applies only once
 * it was itself observed: adding a later one never changes an earlier answer.
 */
export function asKnown(reports, t) {
  if (!ISO.test(t || "")) return { ok: false, reason: "time_unknown" };
  const known = reports.filter((r) => ISO.test(r.first_observed_at || "") && r.first_observed_at <= t);
  const unknownTime = reports.filter((r) => !ISO.test(r.first_observed_at || "")).map((r) => r.report_id);
  const superseded = new Set(known.filter((r) => r.supersedes).map((r) => r.supersedes));
  const current = known.filter((r) => !superseded.has(r.report_id));
  return { ok: true, at: t, current: current.map((r) => r.report_id).sort(), superseded: [...superseded].filter((id) => known.some((r) => r.report_id === id)).sort(), not_placed: unknownTime.sort() };
}

/** The governance stage known at t. Proposed or voted is not in effect. */
export function governanceStage(events, t) {
  const known = events.filter((e) => ISO.test(e.first_observed_at || "") && e.first_observed_at <= t && GOVERNANCE_STAGES.includes(e.stage));
  if (!known.length) return { stage: "unknown", in_effect: false };
  const stage = known.map((e) => e.stage).sort((a, b) => GOVERNANCE_STAGES.indexOf(a) - GOVERNANCE_STAGES.indexOf(b)).pop();
  return { stage, in_effect: EFFECTIVE.has(stage), label: EFFECTIVE.has(stage) ? "in effect" : `${stage}, not in effect` };
}

/** One row per claim known at t, with each source family's values side by side. Families are never merged. */
export function conflictTable(reports, t) {
  const k = asKnown(reports, t);
  if (!k.ok) return k;
  const byId = new Map(reports.map((r) => [r.report_id, r]));
  const rows = new Map();
  for (const id of k.current) {
    const r = byId.get(id);
    const key = `${r.claim.subject}|${r.claim.measure}`;
    if (!rows.has(key)) rows.set(key, { subject: r.claim.subject, measure: r.claim.measure, entries: [] });
    rows.get(key).entries.push({ report_id: id, family: r.claim.family, window: r.claim.window, venue: r.claim.venue || null, value: r.claim.value, unit: r.claim.unit, at: r.claim.at, lineage: r.lineage });
  }
  return { ok: true, at: t, rows: [...rows.values()].map((row) => {
    const families = [...new Set(row.entries.map((e) => e.family))].sort();
    const values = [...new Set(row.entries.map((e) => `${e.family}:${e.window}:${e.value}`))];
    return { ...row, families, disputed: values.length > 1, entries: row.entries.sort((a, b) => (a.report_id < b.report_id ? -1 : 1)) };
  }).sort((a, b) => (a.subject + a.measure < b.subject + b.measure ? -1 : 1)) };
}

/**
 * Score a run of this module against a human answer key. Each case:
 * { id, reports, at, expect: { independent_observations, current: [ids], combine_ok: bool, combine_ids?: [ids] } }.
 * Erroneous combinations and missed corrections are counted separately.
 */
export function evaluateHoldout(cases) {
  const out = { cases: cases.length, correct: 0, erroneous_combinations: [], missed_corrections: [], independence_errors: [], look_ahead: [] };
  for (const c of cases) {
    let ok = true;
    const g = groupByOrigin(c.reports.filter((r) => !r.first_observed_at || r.first_observed_at <= c.at));
    if (c.expect.independent_observations !== undefined && g.independent_observations !== c.expect.independent_observations) { ok = false; out.independence_errors.push({ id: c.id, got: g.independent_observations, want: c.expect.independent_observations }); }
    const k = asKnown(c.reports, c.at);
    if (c.expect.current) {
      const want = [...c.expect.current].sort();
      if (JSON.stringify(k.current) !== JSON.stringify(want)) {
        ok = false;
        const missed = want.filter((id) => !k.current.includes(id));
        const extra = k.current.filter((id) => !want.includes(id));
        if (extra.length) out.missed_corrections.push({ id: c.id, still_current: extra });
        if (missed.length) out.look_ahead.push({ id: c.id, missing: missed });
      }
    }
    if (c.expect.combine_ids) {
      const obs = c.reports.filter((r) => c.expect.combine_ids.includes(r.report_id));
      const m = combine(obs);
      if (m.ok !== c.expect.combine_ok) { ok = false; if (m.ok) out.erroneous_combinations.push({ id: c.id, ids: c.expect.combine_ids }); }
    }
    if (ok) out.correct++;
  }
  return out;
}
