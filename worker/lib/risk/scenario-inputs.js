// worker/lib/risk/scenario-inputs.js
// ----------------------------------------------------------------------------
// Risk R2 (#761): one typed validation path for scenario and exposure inputs.
// Contract: docs/data-contracts/risk-scenario-inputs.md.
//
// Pure and deterministic: no D1, KV, fetch or clock. Exact decimals
// (worker/lib/decimal.js), never floats.
//
// An observation enters a historical decision only if, at the decision's
// cutoff, it was both effective and available, it names a source and a unit,
// and it passes its own kind's checks. Every refusal carries a stable code and
// the failing leg, so the caller can say exactly which input was rejected.
//
//   validateScenarioInputs(observations, { cutoff })
//   classifyHealth({ collateral_adjusted, debt }, { threshold, op })
//   lendingCoverage(loans, { threshold, op })
//   runScenarioAdmitted(request, inputs, observations)  → gate, then runScenario
// ----------------------------------------------------------------------------

import * as D from "../decimal.js";
import { runScenario } from "../scenarios.js";

export const SCENARIO_INPUTS_VERSION = "scenario-inputs/1";

export const KINDS = Object.freeze(["price", "quote", "depth", "ownership", "loan"]);

// Stable failure codes. Several may apply to one observation; each is listed.
export const FAILURE = Object.freeze({
  UNDATED: "undated",                                  // no effective_at
  AVAILABILITY_UNKNOWN: "availability_unknown",        // no available_at
  EFFECTIVE_AFTER_CUTOFF: "effective_after_cutoff",    // describes a later moment
  AVAILABLE_AFTER_CUTOFF: "available_after_cutoff",    // not known at the cutoff
  AVAILABLE_BEFORE_EFFECTIVE: "available_before_effective",
  SOURCE_MISSING: "source_missing",
  UNIT_MISSING: "unit_missing",
  UNIT_MISMATCH: "unit_mismatch",                      // not the declared unit, or units mixed within one leg and kind
  NOT_DECIMAL: "not_decimal",
  UNKNOWN_KIND: "unknown_kind",
  CONFLICTING: "conflicting",                          // same leg, kind and time, different values
  NEGATIVE_DEPTH: "negative_depth",
  INVALID_PRICE: "invalid_price",                      // ≤ 0
  INVALID_QUOTE: "invalid_quote",                      // bid or ask ≤ 0, or bid > ask
  SHARE_OUT_OF_RANGE: "share_out_of_range",            // < 0 or > 1, checked per share
  SHARES_NOT_ONE: "shares_not_one",                    // group does not sum to exactly 1
});

/** Depth states per leg: an observed zero is not a missing read. */
export const DEPTH_STATE = Object.freeze({ OBSERVED: "observed", OBSERVED_ZERO: "observed_zero", MISSING: "missing", REJECTED: "rejected" });

const ms = (t) => (typeof t === "number" ? (Number.isFinite(t) ? t : null) : typeof t === "string" ? (Number.isFinite(Date.parse(t)) ? Date.parse(t) : null) : null);
const isDec = (v) => typeof v === "string" && D.isDecimal(v);

/**
 * observations: [{ id, leg_id, kind, value?, unit, effective_at, available_at,
 *                  source_id, block?: { chain, number, hash }, bid?, ask?,
 *                  group? (ownership split id), holder? (ownership share holder) }]
 * cutoff: ISO or epoch ms — the decision time being replayed.
 *
 * Returns {
 *   version, cutoff, admitted: [obs], rejected: [{ id, leg_id, kind, codes[] }],
 *   legs: { [leg_id]: { state: "ok" | "rejected", codes[], depth: DEPTH_STATE } },
 *   ok: rejected.length === 0
 * }
 */
export function validateScenarioInputs(observations = [], { cutoff, units = null } = {}) {
  const cut = ms(cutoff);
  if (cut == null) throw new TypeError("cutoff (ISO time or epoch ms) required");
  const list = (observations || []).map((o, i) => ({ ...o, id: o?.id ?? `obs_${i}` }));
  const codes = new Map(list.map((o) => [o.id, []]));
  const fail = (o, c) => { const a = codes.get(o.id); if (!a.includes(c)) a.push(c); };

  for (const o of list) {
    if (!KINDS.includes(o.kind)) { fail(o, FAILURE.UNKNOWN_KIND); continue; }
    const eff = ms(o.effective_at), avail = ms(o.available_at);
    if (eff == null) fail(o, FAILURE.UNDATED);
    if (avail == null) fail(o, FAILURE.AVAILABILITY_UNKNOWN);
    if (eff != null && eff > cut) fail(o, FAILURE.EFFECTIVE_AFTER_CUTOFF);
    if (avail != null && avail > cut) fail(o, FAILURE.AVAILABLE_AFTER_CUTOFF);
    if (eff != null && avail != null && avail < eff) fail(o, FAILURE.AVAILABLE_BEFORE_EFFECTIVE);
    if (typeof o.source_id !== "string" || !o.source_id) fail(o, FAILURE.SOURCE_MISSING);
    // Every quantity carries a unit, loans included (collateral and debt are
    // compared in it). A declared unit per kind (opts.units) must match (#761).
    if (typeof o.unit !== "string" || !o.unit) fail(o, FAILURE.UNIT_MISSING);
    else if (units?.[o.kind] && o.unit !== units[o.kind]) fail(o, FAILURE.UNIT_MISMATCH);
    kindChecks(o, fail);
  }
  // One leg and kind in two units cannot be resolved by recency or by summing:
  // every such reading is refused until the units are reconciled (#761).
  const unitsSeen = new Map();
  for (const o of list) if (typeof o.unit === "string" && o.unit && KINDS.includes(o.kind)) {
    const k = `${o.leg_id ?? "(none)"}\u0000${o.kind}`;
    (unitsSeen.get(k) ?? unitsSeen.set(k, []).get(k)).push(o);
  }
  for (const group of unitsSeen.values()) if (new Set(group.map((o) => o.unit)).size > 1) for (const o of group) fail(o, FAILURE.UNIT_MISMATCH);
  ownershipChecks(list, fail);
  conflictChecks(list, codes, fail);

  const admitted = [], rejected = [];
  for (const o of list) {
    const c = codes.get(o.id);
    if (c.length) rejected.push({ id: o.id, leg_id: o.leg_id ?? null, kind: o.kind ?? null, codes: [...c].sort() });
    else admitted.push(o);
  }
  const legs = {};
  for (const o of list) {
    const k = o.leg_id ?? "(none)";
    legs[k] ||= { state: "ok", codes: [], depth: DEPTH_STATE.MISSING };
    const c = codes.get(o.id);
    if (c.length) { legs[k].state = "rejected"; for (const x of c) if (!legs[k].codes.includes(x)) legs[k].codes.push(x); }
  }
  // Depth per leg: the latest admitted depth decides; a rejected one never
  // turns into zero, and no depth at all is "missing", not zero.
  for (const k of Object.keys(legs)) {
    const ds = list.filter((o) => (o.leg_id ?? "(none)") === k && o.kind === "depth");
    const ok = ds.filter((o) => !codes.get(o.id).length).sort((a, b) => ms(b.effective_at) - ms(a.effective_at));
    if (ok.length) legs[k].depth = D.isZero(ok[0].value) ? DEPTH_STATE.OBSERVED_ZERO : DEPTH_STATE.OBSERVED;
    else if (ds.length) legs[k].depth = DEPTH_STATE.REJECTED;
    legs[k].codes.sort();
  }
  return { version: SCENARIO_INPUTS_VERSION, cutoff: new Date(cut).toISOString(), ok: rejected.length === 0, admitted, rejected, legs };
}

function kindChecks(o, fail) {
  if (o.kind === "price") {
    if (!isDec(o.value)) fail(o, FAILURE.NOT_DECIMAL);
    else if (D.cmp(o.value, "0") <= 0) fail(o, FAILURE.INVALID_PRICE);
  } else if (o.kind === "quote") {
    if (!isDec(o.bid) || !isDec(o.ask)) fail(o, FAILURE.NOT_DECIMAL);
    else if (D.cmp(o.bid, "0") <= 0 || D.cmp(o.ask, "0") <= 0 || D.cmp(o.bid, o.ask) > 0) fail(o, FAILURE.INVALID_QUOTE);
  } else if (o.kind === "depth") {
    if (!isDec(o.value)) fail(o, FAILURE.NOT_DECIMAL);
    else if (D.cmp(o.value, "0") < 0) fail(o, FAILURE.NEGATIVE_DEPTH);
  } else if (o.kind === "ownership") {
    if (!isDec(o.value)) fail(o, FAILURE.NOT_DECIMAL);
    else if (D.cmp(o.value, "0") < 0 || D.cmp(o.value, "1") > 0) fail(o, FAILURE.SHARE_OUT_OF_RANGE);
  } else if (o.kind === "loan") {
    // A failed read keeps whatever numbers it carried, but they are never used.
    if (o.read_status === "ok" && (!isDec(o.collateral_adjusted) || !isDec(o.debt))) fail(o, FAILURE.NOT_DECIMAL);
  }
}

// Each share is checked on its own first (above). The group must also sum to
// exactly 1, but a group that sums to 1 with an out-of-range share still fails:
// a 120% / −20% split is two failures, never a reconciled total.
function ownershipChecks(list, fail) {
  const groups = new Map();
  for (const o of list) if (o.kind === "ownership") {
    const g = `${o.leg_id}|${o.group ?? ""}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(o);
  }
  for (const members of groups.values()) {
    const decs = members.filter((o) => isDec(o.value));
    if (decs.length !== members.length) continue;
    if (D.cmp(D.sum(decs.map((o) => o.value)), "1") !== 0) for (const o of members) fail(o, FAILURE.SHARES_NOT_ONE);
  }
}

// Two observations of the same leg, kind (and holder) at the same effective
// time with different values: neither is admitted. Different times are not a
// conflict; the caller takes the latest admitted one.
function conflictChecks(list, codes, fail) {
  const key = (o) => `${o.leg_id}|${o.kind}|${o.holder ?? ""}|${ms(o.effective_at)}`;
  const val = (o) => (o.kind === "quote" ? `${o.bid}/${o.ask}` : o.kind === "loan" ? `${o.read_status}:${o.collateral_adjusted}/${o.debt}` : D.isDecimal(o.value ?? "") ? D.normalize(o.value) : String(o.value));
  const by = new Map();
  for (const o of list) {
    if (ms(o.effective_at) == null || !KINDS.includes(o.kind)) continue;
    const k = key(o);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(o);
  }
  for (const group of by.values()) {
    if (new Set(group.map(val)).size > 1) for (const o of group) fail(o, FAILURE.CONFLICTING);
  }
  void codes;
}

/* ---------- health classification (exact) ---------- */

export const HEALTH = Object.freeze({ BREACH: "breach", AT_THRESHOLD: "at_threshold", CLEAR: "clear", NO_DEBT: "no_debt" });

/**
 * Compares collateral_adjusted with threshold × debt exactly, before any
 * rounding. op "lt" (default): breach when strictly below. "le": at the
 * threshold also breaches. Equality is always reported as its own status.
 * hf_display is for people; it is never compared. Below 1 it never shows as 1.
 */
export function classifyHealth({ collateral_adjusted, debt }, { threshold = "1", op = "lt", display_scale = 6 } = {}) {
  if (!isDec(collateral_adjusted) || !isDec(debt)) throw new TypeError("collateral_adjusted and debt must be decimal strings");
  if (D.isZero(debt)) return { status: HEALTH.NO_DEBT, breach: false, hf_exact: null, hf_display: null, rule: ruleText(op, threshold) };
  const c = D.cmp(collateral_adjusted, D.mul(threshold, debt));
  const hf = D.div(collateral_adjusted, debt, 18);
  const status = c < 0 ? HEALTH.BREACH : c === 0 ? HEALTH.AT_THRESHOLD : HEALTH.CLEAR;
  const breach = c < 0 || (op === "le" && c === 0);
  return { status, breach, hf_exact: D.normalize(hf), hf_display: fixed(D.divBelowOne(collateral_adjusted, debt, display_scale), display_scale), rule: ruleText(op, threshold) };
}
/** Fixed-scale text for display only (D.round normalizes trailing zeros away). */
export function fixed(dec, scale) {
  const neg = dec.startsWith("-"), [i, f = ""] = (neg ? dec.slice(1) : dec).split(".");
  return (neg ? "-" : "") + i + (scale > 0 ? "." + f.padEnd(scale, "0").slice(0, scale) : "");
}
const ruleText = (op, t) => `exact: collateral_adjusted ${op === "le" ? "≤" : "<"} ${t} × debt`;

/* ---------- lending coverage over loan reads ---------- */

/**
 * loans: admitted `loan` observations. A loan with read_status other than "ok"
 * is unassessed: it contributes no breach and no exposure (null, never "0"),
 * and makes the whole result partial. Full-coverage language is allowed only
 * when every loan was read.
 */
export function lendingCoverage(loans = [], opts = {}) {
  const assessed = [], unassessed = [], breaches = [];
  for (const l of loans) {
    if (l.read_status !== "ok") { unassessed.push({ leg_id: l.leg_id, reason: "read_failed" }); continue; }
    const h = classifyHealth(l, opts);
    assessed.push({ leg_id: l.leg_id, ...h });
    if (h.breach) breaches.push({ leg_id: l.leg_id, debt: l.debt, hf_exact: h.hf_exact });
  }
  const complete = unassessed.length === 0;
  return {
    coverage: complete ? "complete" : "partial",
    full_coverage_language: complete,
    assessed, unassessed, breaches,
    // Debt at breach over the assessed loans only; null when nothing was read.
    affected_exposure: assessed.length ? D.sum(breaches.map((b) => b.debt)) : null,
    affected_exposure_scope: complete ? "all_loans" : "assessed_loans_only",
  };
}

/* ---------- gate in front of the stress engine ---------- */

/**
 * Validates the observations behind a scenario run at the request's as_of,
 * then runs scenarios.js only if every observation used was admissible.
 * Refusal: { ok: false, http: 422, error: "inadmissible_inputs", failures }.
 */
export function runScenarioAdmitted(request, inputs, observations, { units = null } = {}) {
  const v = validateScenarioInputs(observations, { cutoff: request?.as_of, units });
  if (!v.ok) return { ok: false, http: 422, error: "inadmissible_inputs", cutoff: v.cutoff, failures: v.rejected, legs: v.legs };
  // The engine computes from inputs.evidence, so each evidence item must be one
  // of the admitted observations (same source, time and value, on a leg that
  // holds that asset); otherwise clean observations could vouch for different
  // numbers (#761).
  const unbound = [];
  for (const [asset, e] of Object.entries(inputs?.evidence?.depth ?? {})) {
    const legIds = new Set((inputs.legs ?? []).filter((l) => l.underlying_id === asset || (l.path ?? []).includes(asset)).map((l) => l.position_id));
    const match = v.admitted.some((o) => o.kind === "depth" && o.source_id === e?.source && ms(o.effective_at) === ms(e?.as_of) &&
      typeof o.value === "string" && typeof e?.value === "string" && D.isDecimal(e.value) && D.cmp(o.value, e.value) === 0 && (!legIds.size || legIds.has(o.leg_id)));
    if (!match) unbound.push({ kind: "depth", asset_id: asset, as_of: e?.as_of ?? null, source: e?.source ?? null });
  }
  if (unbound.length) return { ok: false, http: 422, error: "inputs_not_admitted", cutoff: v.cutoff, unbound };
  const out = runScenario(request, inputs);
  return out.ok ? { ...out, input_validation: { version: v.version, cutoff: v.cutoff, admitted: v.admitted.map((o) => o.id).sort() } } : out;
}
