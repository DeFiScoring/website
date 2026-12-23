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
//   conflictTable(reports, t)             → values, disagreements and incomparable bases
//   evaluateHoldout(cases, run)           → errors against a written answer key
//
// A report: { report_id, publisher, origin_ref, data_origin, lineage: copy|independent|unknown,
//   first_observed_at, supersedes?, kind?: report|correction|recovery,
//   supporting_evidence?, contradicting_evidence?,
//   claim: { subject, issuer_ref?, deployment_ref?, measure, value, unit, window, family, venue, at } }
//   window  instant_low | hourly_open | daily_close | point_in_time | …
//   family  issuer_claim | settlement | oracle | market | governance
// ----------------------------------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const GOVERNANCE_STAGES = Object.freeze(["proposed", "voted", "executed", "finalized"]);
const EFFECTIVE = new Set(["executed", "finalized"]);
const named = (value) => typeof value === "string" && value.trim().length > 0;
const knownOrigin = (report) => named(report.origin_ref) && ["copy", "independent"].includes(report.lineage);
const evidenceRefs = (refs) => Array.isArray(refs)
  ? [...new Set(refs.filter((ref) => typeof ref === "string" && /^ev_[A-Za-z0-9_-]{4,64}$/.test(ref)))].sort()
  : [];

function parseWhen(value) {
  if (typeof value !== "string" || !ISO.test(value)) return null;
  const time = Date.parse(value);
  const second = value.slice(0, 19);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== second) return null;
  // Use the UTC second plus canonical fractional digits for exact ordering.
  const fraction = value.slice(19, -1).slice(1).replace(/0+$/, "");
  return `${second}.${fraction}`;
}

const byCutoff = (value, cutoff) => { const time = parseWhen(value); return time !== null && cutoff !== null && time <= cutoff; };

/**
 * Copies of one disclosure count as one root. Roots that repeat the same
 * underlying data are one independent observation. Unknown lineage is kept
 * aside as uncertain: never merged, never counted as independent.
 */
export function groupByOrigin(reports) {
  const uncertain = [], roots = new Map();
  for (const r of reports) {
    if (!knownOrigin(r)) { uncertain.push({ report_id: r.report_id, publisher: r.publisher, reason: "lineage unknown" }); continue; }
    if (!roots.has(r.origin_ref)) roots.set(r.origin_ref, { origin_ref: r.origin_ref, data_origins: new Set(), reports: new Set(), publishers: new Set() });
    const g = roots.get(r.origin_ref);
    g.reports.add(r.report_id);
    if (named(r.publisher)) g.publishers.add(r.publisher);
    if (named(r.data_origin)) g.data_origins.add(r.data_origin);
  }
  const list = [...roots.values()].map((g) => {
    const origins = [...g.data_origins].sort();
    const reports = [...g.reports].sort();
    if (origins.length > 1) uncertain.push({ origin_ref: g.origin_ref, reports, data_origins: origins, reason: "conflicting data origins" });
    if (!origins.length) uncertain.push({ origin_ref: g.origin_ref, reports, reason: "data origin unknown" });
    return { origin_ref: g.origin_ref, data_origin: origins.length === 1 ? origins[0] : null, copies: reports.length, publishers: [...g.publishers].sort(), reports };
  }).sort((a, b) => a.origin_ref.localeCompare(b.origin_ref));
  const dataOrigins = [...new Set(list.map((g) => g.data_origin).filter(Boolean))].sort();
  return {
    known_roots: list.length, roots: list,
    independent_observations: dataOrigins.length, data_origins: dataOrigins,
    distinct_publishers: [...new Set(list.flatMap((g) => g.publishers))].sort(),
    uncertain,
    note: uncertain.length ? `${uncertain.length} uncertain lineage record(s) are not counted as independent.` : null,
  };
}

const LABEL = { instant_low: "an instantaneous market low", hourly_open: "an hourly opening price", daily_close: "a daily close", point_in_time: "a point-in-time reading" };
const SCOPE = ["subject", "issuer_ref", "deployment_ref", "measure", "unit", "family"];
const scopeOf = (claim) => SCOPE.map((field) => claim?.[field] || null);

/** Two observations can be combined only when they measure the same thing the same way. */
export function combinable(a, b) {
  const ca = a.claim || a, cb = b.claim || b;
  const reasons = [];
  if ([ca, cb].some((claim) => ["subject", "measure", "unit", "family", "window"].some((field) => !named(claim[field])))) reasons.push("missing observation dimensions");
  if (ca.subject !== cb.subject) reasons.push("different subject");
  if ((ca.issuer_ref || null) !== (cb.issuer_ref || null)) reasons.push("different issuer");
  if ((ca.deployment_ref || null) !== (cb.deployment_ref || null)) reasons.push("different deployment");
  if (ca.measure !== cb.measure) reasons.push("different measure");
  if (ca.unit !== cb.unit) reasons.push("different unit");
  if (ca.family !== cb.family) reasons.push(`different source family: ${String(ca.family).replace(/_/g, " ")} vs ${String(cb.family).replace(/_/g, " ")}`);
  if (ca.window !== cb.window) reasons.push(`different window: ${LABEL[ca.window] || ca.window} vs ${LABEL[cb.window] || cb.window}`);
  if ((ca.venue || null) !== (cb.venue || null)) reasons.push("different venue");
  const aTime = parseWhen(ca.at), bTime = parseWhen(cb.at);
  if (aTime === null || bTime === null) reasons.push("unknown observation time");
  else if (aTime !== bTime) reasons.push("different observation time");
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

function toUnits(value) {
  const s = String(value);
  if (!/^-?\d+(\.\d{1,18})?$/.test(s)) return null;
  const [integer, fraction = ""] = s.split(".");
  return BigInt(integer + fraction.padEnd(18, "0"));
}
const fromUnits = (v) => { const neg = v < 0n; const a = (neg ? -v : v).toString().padStart(19, "0"); return `${neg ? "-" : ""}${a.slice(0, -18)}.${a.slice(-18)}`.replace(/\.?0+$/, ""); };

/** A mean only when every pair is combinable; otherwise a refusal naming the first pair that is not. */
export function combine(obs) {
  if (!obs.length) return { ok: false, reason: "no observations" };
  for (let i = 0; i < obs.length; i++) for (let j = i + 1; j < obs.length; j++) {
    const c = combinable(obs[i], obs[j]);
    if (!c.ok) return { ok: false, reason: "not_combinable", pair: [obs[i].report_id, obs[j].report_id], reasons: c.reasons };
    const a = obs[i], b = obs[j];
    if (!knownOrigin(a) || !knownOrigin(b) || !named(a.data_origin) || !named(b.data_origin)) return { ok: false, reason: "independence_unknown", pair: [a.report_id, b.report_id] };
    if (a.origin_ref === b.origin_ref || a.data_origin === b.data_origin) return { ok: false, reason: "shared_origin", pair: [a.report_id, b.report_id] };
  }
  const vals = obs.map((o) => toUnits((o.claim || o).value));
  if (vals.includes(null)) return { ok: false, reason: "value not decimal" };
  return { ok: true, value: fromUnits(vals.reduce((s, x) => s + x, 0n) / BigInt(vals.length)), n: obs.length };
}

/**
 * What was known at t. A report counts from its first observation, not its
 * publication or occurrence time. A correction or recovery applies only once
 * it was itself observed: adding a later one never changes an earlier answer.
 */
export function asKnown(reports, t) {
  const cutoff = parseWhen(t);
  if (cutoff === null) return { ok: false, reason: "time_unknown" };
  const byId = new Map();
  const notPlaced = new Set();
  for (const report of reports) {
    const observedAt = parseWhen(report.first_observed_at);
    if (observedAt === null) notPlaced.add(report.report_id);
    else if (observedAt <= cutoff) byId.set(report.report_id, byId.has(report.report_id) ? null : report);
  }
  const superseded = new Set(), unresolved = [];
  for (const [id, report] of byId) {
    if (!report) { notPlaced.add(id); continue; }
    if (!report.supersedes) continue;
    const previous = byId.get(report.supersedes);
    if (previous?.claim && report.claim && knownOrigin(report) && knownOrigin(previous) && report.origin_ref === previous.origin_ref
        && !(named(report.data_origin) && named(previous.data_origin) && report.data_origin !== previous.data_origin)
        && parseWhen(previous.first_observed_at) < parseWhen(report.first_observed_at)
        && JSON.stringify(scopeOf(report.claim)) === JSON.stringify(scopeOf(previous.claim))) {
      superseded.add(report.supersedes);
    } else unresolved.push({ report_id: id, supersedes: report.supersedes });
  }
  const current = [...byId.keys()].filter((id) => byId.get(id) && !superseded.has(id)).sort();
  const result = { ok: true, at: t, current, superseded: [...superseded].sort(), not_placed: [...notPlaced].sort() };
  if (unresolved.length) result.unresolved_supersession = unresolved.sort((a, b) => a.report_id.localeCompare(b.report_id));
  return result;
}

/** The governance stage known at t. Proposed or voted is not in effect. */
export function governanceStage(events, t) {
  const cutoff = parseWhen(t);
  const known = events.filter((e) => byCutoff(e.first_observed_at, cutoff) && GOVERNANCE_STAGES.includes(e.stage))
    .sort((a, b) => parseWhen(b.first_observed_at).localeCompare(parseWhen(a.first_observed_at)));
  if (!known.length) return { stage: "unknown", in_effect: false };
  const stage = GOVERNANCE_STAGES.findLast((stage) => known.some((event) => event.stage === stage));
  const last = known.find((event) => event.stage === stage);
  const execution = known.find((event) => event.stage === "executed");
  const effectiveAt = last.effective_at ?? execution?.effective_at;
  const inEffect = EFFECTIVE.has(stage) && (effectiveAt == null || byCutoff(effectiveAt, cutoff));
  return { stage, in_effect: inEffect, label: inEffect ? "in effect" : `${stage}, not in effect` };
}

/** One row per claim known at t, with each source family's values side by side. Families are never merged. */
export function conflictTable(reports, t) {
  const k = asKnown(reports, t);
  if (!k.ok) return k;
  const cutoff = parseWhen(t);
  const byId = new Map(reports.filter((r) => byCutoff(r.first_observed_at, cutoff)).map((r) => [r.report_id, r]));
  const rows = new Map();
  for (const id of k.current) {
    const r = byId.get(id);
    const c = r.claim;
    const issuer = c.issuer_ref || null, deployment = c.deployment_ref || null;
    const key = JSON.stringify([c.subject, issuer, deployment, c.measure]);
    if (!rows.has(key)) rows.set(key, { subject: c.subject, issuer_ref: issuer, deployment_ref: deployment, measure: c.measure, entries: [] });
    rows.get(key).entries.push({
      report_id: id, publisher: r.publisher ?? null, source_id: r.source_id ?? null, origin_ref: r.origin_ref ?? null, data_origin: r.data_origin ?? null,
      family: c.family, window: c.window, venue: c.venue || null, value: c.value, unit: c.unit, at: c.at,
      first_observed_at: r.first_observed_at, lineage: r.lineage, supersedes: r.supersedes ?? null,
      supporting_evidence: evidenceRefs(r.supporting_evidence), contradicting_evidence: evidenceRefs(r.contradicting_evidence),
    });
  }
  return { ...k, rows: [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => {
    const families = [...new Set(row.entries.map((e) => e.family))].sort();
    const conflicts = [], incomparable = [];
    const { subject, measure, issuer_ref, deployment_ref } = row;
    const claimScope = { subject, measure, issuer_ref, deployment_ref };
    for (const [i, a] of row.entries.entries()) for (const b of row.entries.slice(i + 1)) {
      const ids = [a.report_id, b.report_id];
      const comparison = combinable({ ...a, ...claimScope }, { ...b, ...claimScope });
      if (!comparison.ok) incomparable.push({ ids, reasons: comparison.reasons });
      else {
        const aValue = toUnits(a.value), bValue = toUnits(b.value);
        if (aValue !== null && bValue !== null && aValue !== bValue) conflicts.push(ids);
      }
    }
    return { ...row, families, disputed: conflicts.length > 0, conflicts, incomparable };
  }) };
}

/**
 * Run a holdout case with all calculations using the same visible snapshot.
 * Reports come from the source admission step before the replay runs.
 */
export function replayCase({ reports, at, combine_ids = [], events }) {
  const snapshot = asKnown(reports, at);
  const active = new Set(snapshot.current || []);
  const cutoff = parseWhen(at);
  const current = reports.filter((report) => active.has(report.report_id) && byCutoff(report.first_observed_at, cutoff));
  const grouping = groupByOrigin(current);
  const result = { ...snapshot, independent_observations: grouping.independent_observations };
  if (combine_ids.length) {
    const byId = new Map(current.map((report) => [report.report_id, report]));
    const missing = combine_ids.filter((id) => !active.has(id));
    result.combination = missing.length ? { ok: false, reason: "observation unavailable", missing } : combine(combine_ids.map((id) => byId.get(id)));
  }
  if (events) result.governance = governanceStage(events, at);
  return result;
}

/** Score a replay against a separately specified answer key. An alternate runner lets the verifier test the scorecard itself. */
export function evaluateHoldout(cases, run = replayCase) {
  const out = { cases: cases.length, correct: 0, erroneous_combinations: [], missed_corrections: [], independence_errors: [], look_ahead: [], results: [] };
  for (const c of cases) {
    const ids = c.combine_ids ?? c.expect.combine_ids;
    const observed = run({ ...c, combine_ids: ids });
    const actual = {
      current: observed.current, superseded: observed.superseded, not_placed: observed.not_placed,
      independent_observations: observed.independent_observations,
      combine_ok: observed.combination?.ok, combine_reason: observed.combination?.reason, combine_value: observed.combination?.value,
      stage: observed.governance?.stage, in_effect: observed.governance?.in_effect,
      unresolved_supersession: observed.unresolved_supersession,
    };
    const errors = [];
    for (const [field, expected] of Object.entries(c.expect)) {
      if (field === "combine_ids") continue;
      const got = actual[field];
      const ordered = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value].sort() : value;
      if (JSON.stringify(ordered(got)) !== JSON.stringify(ordered(expected))) errors.push({ field, expected, observed: got });
    }
    if (c.expect.independent_observations !== undefined && c.expect.independent_observations !== observed.independent_observations) {
      out.independence_errors.push({ id: c.id, got: observed.independent_observations, want: c.expect.independent_observations });
    }
    const missed = (c.expect.superseded || []).filter((id) => !observed.superseded?.includes(id) || observed.current?.includes(id));
    if (missed.length) out.missed_corrections.push({ id: c.id, reports: missed });
    const cutoff = parseWhen(c.at);
    const late = c.reports.filter((report) => {
      const time = parseWhen(report.first_observed_at);
      return cutoff !== null && time !== null && time > cutoff && observed.current?.includes(report.report_id);
    });
    if (late.length) out.look_ahead.push({ id: c.id, reports: late.map((report) => report.report_id).sort() });
    if (c.expect.combine_ok === false && observed.combination?.ok) out.erroneous_combinations.push({ id: c.id, ids });
    if (!errors.length && !missed.length && !late.length) out.correct++;
    out.results.push({ id: c.id, at: c.at, expected: c.expect, observed: actual, errors });
  }
  return out;
}
