// Stability and robustness invariants for offline class models (#250).
// Contract: docs/models/stability.md.
//
// Model-agnostic checkers. A "model" here is any pure function
//
//   model(inputs, ctx) -> {
//     status: "rated" | "partial" | "abstained",
//     severity: number | null,     // risk severity, higher = riskier
//     band: string | null,
//     reasons: string[],           // machine-readable, one per affected input
//     coverage: number,            // share of required inputs used, 0..1
//     quarantined?: string[],      // input names excluded as stale
//     presentation?: object,       // display-only fields (currency, formatted values)
//   }
//
// where `inputs` maps input name -> #119 value object { status, value, as_of,
// source, reason? } and `ctx` carries { now, display_currency, fx, prev_band }.
// Each checker returns { ok, failures: [...] , ...evidence } and never throws
// on a model defect, so a test can report every violation at once.
//
// Numbers such as tolerances, coverage floors and hysteresis widths are
// arguments, pending baseline measurement (#250). Nothing here is a forecast.
import { contentHash } from "./canonical.js";

// ── 1. display currency ──────────────────────────────────────────────────────

/** Everything except declared presentation fields; its hash is the snapshot hash. */
export function substance(output, presentationFields = ["presentation"]) {
  const out = {};
  for (const [k, v] of Object.entries(output)) if (!presentationFields.includes(k)) out[k] = v;
  return out;
}

/**
 * Rating, band, rank and snapshot hash must not depend on display currency or
 * the display FX table. `displays` = [{ display_currency, fx }].
 * `cohort` (optional) = { subject_id: inputs } to also compare ranks.
 */
export function checkCurrencyInvariance(model, inputs, displays, { now, presentationFields, cohort = null } = {}) {
  const failures = [];
  const runs = displays.map((d) => model(inputs, { now, ...d }));
  const hashes = runs.map((o) => contentHash(substance(o, presentationFields)));
  displays.forEach((d, i) => {
    if (hashes[i] !== hashes[0]) {
      const a = substance(runs[0], presentationFields), b = substance(runs[i], presentationFields);
      const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      failures.push({ display: d.display_currency, fields });
    }
  });
  let ranks = null;
  if (cohort) {
    ranks = displays.map((d) => rankCohort(model, cohort, { now, ...d }).map((r) => r.subject_id).join(","));
    displays.forEach((d, i) => { if (ranks[i] !== ranks[0]) failures.push({ display: d.display_currency, fields: ["rank"] }); });
  }
  return { ok: failures.length === 0, failures, snapshot_hash: hashes[0] };
}

export function rankCohort(model, cohort, ctx) {
  return Object.entries(cohort)
    .map(([subject_id, inputs]) => ({ subject_id, o: model(inputs, ctx) }))
    .filter((r) => r.o.status !== "abstained" && r.o.severity != null)
    .sort((a, b) => b.o.severity - a.o.severity || (a.subject_id < b.subject_id ? -1 : 1))
    .map(({ subject_id, o }) => ({ subject_id, severity: o.severity }));
}

// ── 2. market shock sensitivity ──────────────────────────────────────────────

/**
 * Sensitivity table: severity at each magnitude of each scripted worsening.
 * `shocks` = [{ name, apply(inputs, magnitude) -> inputs }], magnitudes ascending
 * from 0 (no shock). Stored with the model version (hash included).
 */
export function sensitivityTable(model, inputs, shocks, magnitudes, ctx = {}) {
  const rows = shocks.map((s) => ({
    shock: s.name,
    points: magnitudes.map((m) => {
      const o = model(s.apply(inputs, m), ctx);
      return { magnitude: m, status: o.status, severity: o.severity, band: o.band };
    }),
  }));
  const table = { magnitudes, rows };
  return { ...table, table_hash: contentHash(table) };
}

/**
 * Membership under shock (#250, #748): a market shock may change a member's
 * severity or make it abstain, but it never changes who is in the frozen
 * cohort. At every shock and magnitude, each member is accounted for exactly
 * once, as ranked or as abstained with its reasons; nobody is added or
 * dropped. `rank(model, cohort, ctx)` is the cohort ranking under test and
 * must return { ranked: [{subject_id}], abstained: [{subject_id, reasons}] }
 * (default: accountedRanking). A ranking that filters abstentions out without
 * listing them is caught as a silent membership change.
 */
export function accountedRanking(model, cohort, ctx) {
  const rows = Object.entries(cohort).map(([subject_id, inputs]) => ({ subject_id, o: model(inputs, ctx) }));
  const abstained = rows.filter((r) => r.o.status === "abstained" || r.o.severity == null)
    .map((r) => ({ subject_id: r.subject_id, reasons: r.o.reasons?.length ? [...r.o.reasons] : ["no_severity"] }));
  const out = new Set(abstained.map((a) => a.subject_id));
  const ranked = rows.filter((r) => !out.has(r.subject_id))
    .sort((a, b) => b.o.severity - a.o.severity || (a.subject_id < b.subject_id ? -1 : 1))
    .map(({ subject_id, o }) => ({ subject_id, severity: o.severity }));
  return { ranked, abstained };
}
export function checkShockMembership(model, cohort, shocks, magnitudes, ctx = {}, { rank = accountedRanking } = {}) {
  const members = Object.keys(cohort).sort();
  const failures = [];
  const points = [];
  for (const s of shocks) for (const m of magnitudes) {
    const shocked = Object.fromEntries(members.map((id) => [id, s.apply(cohort[id], m)]));
    const r = rank(model, shocked, ctx);
    const ranked = (r.ranked ?? r).map((x) => x.subject_id);
    const abstained = (r.abstained ?? []).map((x) => x.subject_id);
    const seen = [...ranked, ...abstained];
    const missing = members.filter((id) => !seen.includes(id));
    const added = seen.filter((id) => !members.includes(id));
    const twice = seen.filter((id, i) => seen.indexOf(id) !== i);
    const unexplained = (r.abstained ?? []).filter((a) => !a.reasons?.length).map((a) => a.subject_id);
    if (missing.length || added.length || twice.length || unexplained.length) failures.push({ shock: s.name, magnitude: m, missing, added, twice, unexplained });
    points.push({ shock: s.name, magnitude: m, ranked: ranked.length, abstained: abstained.length });
  }
  return { ok: failures.length === 0, members: members.length, failures, points };
}

/**
 * Direction: risk does not improve as conditions worsen (severity
 * non-decreasing in magnitude). Bound: |Δseverity| between adjacent
 * magnitudes <= max_step * Δmagnitude. Abstention is allowed (it is not an
 * improvement) but is reported.
 */
export function checkShockResponse(table, { max_step = Infinity, epsilon = 1e-9 } = {}) {
  const failures = [];
  for (const row of table.rows) {
    let prev = null;
    for (const p of row.points) {
      if (p.severity == null) { prev = null; continue; }
      if (prev) {
        if (p.severity < prev.severity - epsilon) failures.push({ shock: row.shock, kind: "improved_under_worsening", from: prev, to: p });
        const dm = p.magnitude - prev.magnitude;
        if (Math.abs(p.severity - prev.severity) > max_step * dm + epsilon) failures.push({ shock: row.shock, kind: "unbounded_response", from: prev, to: p });
      }
      prev = p;
    }
  }
  return { ok: failures.length === 0, failures };
}

/** Compare a new sensitivity table with a stored one; beyond tolerance needs review. */
export function compareSensitivity(stored, current, { tolerance }) {
  const drift = [];
  for (const row of current.rows) {
    const old = stored.rows.find((r) => r.shock === row.shock);
    if (!old) { drift.push({ shock: row.shock, kind: "new_shock" }); continue; }
    row.points.forEach((p, i) => {
      const q = old.points[i];
      if (!q || q.magnitude !== p.magnitude) { drift.push({ shock: row.shock, kind: "magnitudes_changed" }); return; }
      if ((p.severity == null) !== (q.severity == null) || Math.abs((p.severity ?? 0) - (q.severity ?? 0)) > tolerance) {
        drift.push({ shock: row.shock, magnitude: p.magnitude, stored: q.severity, current: p.severity });
      }
    });
  }
  return { ok: drift.length === 0, needs_review: drift.length > 0, drift };
}

/**
 * Hysteresis: feed a sequence of inputs (an input hovering at a band
 * boundary), carrying the previous band in ctx.prev_band, and count changes.
 */
export function countBandChanges(model, inputSeq, ctx = {}) {
  let prev = null;
  let changes = 0;
  const bands = [];
  for (const inputs of inputSeq) {
    const o = model(inputs, { ...ctx, prev_band: prev });
    if (prev !== null && o.band !== prev) changes++;
    prev = o.band;
    bands.push(o.band);
  }
  return { changes, bands };
}

// ── 3. provider outage (model-input level) ───────────────────────────────────

// Six failure modes of #250, as the input a model receives (#119 words).
// HTTP-level injection is #147's harness (test/lib/provider-faults.mjs,
// session 07); its FAULT_KINDS map here: timeout -> timeout; http429,
// http429-retry-after, http5xx, error-envelope -> error; malformed -> malformed.
export const OUTAGE_MODES = Object.freeze({
  timeout: (v) => ({ status: "unavailable", value: null, as_of: null, source: v.source, reason: "timeout" }),
  error: (v) => ({ status: "unavailable", value: null, as_of: null, source: v.source, reason: "upstream_error" }),
  empty: (v) => ({ status: "unavailable", value: null, as_of: null, source: v.source, reason: "empty_unverified" }),
  malformed: (v) => ({ status: "unavailable", value: null, as_of: null, source: v.source, reason: "malformed" }),
  partial: (v) => ({ ...v, status: "partial", reason: "partial_response" }),
  conflicting: (v) => ({ status: "conflicting", value: null, as_of: v.as_of, source: v.source, reason: "sources_disagree" }),
});

// Values that claim to be observed but hold no usable number (#250; S28-F04,
// S28-F10). They are not provider failures: they reach a model from a caller
// that built its input outside an admitted archive. A model must treat them as
// a gap, with a reason, never as zero and never as a NaN rating.
export const IMPOSSIBLE_OBSERVATIONS = Object.freeze({
  observed_null: (v) => ({ ...v, status: "observed", value: null }),
  observed_absent: (v) => { const { value, ...rest } = v; return { ...rest, status: "observed" }; },
  observed_nan: (v) => ({ ...v, status: "observed", value: NaN }),
  observed_infinite: (v) => ({ ...v, status: "observed", value: Infinity }),
});

/**
 * For every input x every mode: the output must not be "rated" as if nothing
 * happened, must not equal the rating computed from a zero-substituted input,
 * and must carry a reason naming the input. "partial" inputs may still rate,
 * but only with status "partial". `table` holds the modes: OUTAGE_MODES by
 * default, or IMPOSSIBLE_OBSERVATIONS. A severity that is not a finite number
 * or null always fails.
 */
export function checkOutageFamily(model, inputs, ctx = {}, { table = OUTAGE_MODES, modes = Object.keys(table) } = {}) {
  const failures = [];
  const cells = [];
  for (const name of Object.keys(inputs)) {
    const zero = model({ ...inputs, [name]: { ...inputs[name], status: "observed", value: 0 } }, ctx);
    for (const mode of modes) {
      const o = model({ ...inputs, [name]: table[mode](inputs[name]) }, ctx);
      const reasonNamesInput = (o.reasons || []).some((r) => r.includes(name));
      const cell = { input: name, mode, status: o.status, severity: o.severity, reason: reasonNamesInput };
      cells.push(cell);
      if (o.status === "rated") failures.push({ ...cell, kind: "rated_despite_outage" });
      if (o.status !== "abstained" && zero.severity != null && o.severity === zero.severity && zero.severity !== model(inputs, ctx).severity) {
        failures.push({ ...cell, kind: "zero_substituted" });
      }
      if (o.severity != null && !Number.isFinite(o.severity)) failures.push({ ...cell, kind: "non_finite_severity" });
      if (!reasonNamesInput) failures.push({ ...cell, kind: "no_reason_code" });
    }
  }
  return { ok: failures.length === 0, failures, cells };
}

// ── 4. stale-data quarantine ─────────────────────────────────────────────────

/**
 * Clock-controlled: evaluate at each `now` and check that an input is
 * quarantined exactly when its age exceeds its budget (age == budget is still
 * fresh). A value whose time is missing, unreadable or in the future has no
 * known age, so it is quarantined at every step, never treated as fresh.
 * Also checks that quarantined inputs are listed, that coverage never rises as the
 * clock advances, and that the model abstains once coverage < floor.
 */
export function checkStaleQuarantine(model, inputs, budgets, clock, { coverage_floor }) {
  const failures = [];
  const steps = [];
  const aged = (k, now) => {
    if (budgets[k] == null) return false;
    const { as_of, value } = inputs[k];
    if (as_of == null) return value != null;   // a gap has no time and is not stale
    const age = Date.parse(now) - Date.parse(as_of);
    return !(age >= 0 && age <= budgets[k]);   // NaN and negative ages included
  };
  let prevCoverage = Infinity;
  for (const now of clock) {
    const o = model(inputs, { now });
    const expected = Object.keys(inputs).filter((k) => aged(k, now)).sort();
    const listed = [...(o.quarantined || [])].sort();
    steps.push({ now, status: o.status, coverage: o.coverage, quarantined: listed });
    if (JSON.stringify(expected) !== JSON.stringify(listed)) failures.push({ now, kind: "quarantine_mismatch", expected, listed });
    if (o.coverage > prevCoverage + 1e-12) failures.push({ now, kind: "coverage_rose_with_age", coverage: o.coverage });
    if (o.coverage < coverage_floor && o.status !== "abstained") failures.push({ now, kind: "no_abstention_below_floor", coverage: o.coverage });
    if (o.coverage >= coverage_floor && o.status === "abstained") failures.push({ now, kind: "abstained_above_floor", coverage: o.coverage });
    prevCoverage = o.coverage;
  }
  return { ok: failures.length === 0, failures, steps };
}
