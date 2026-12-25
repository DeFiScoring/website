// worker/lib/scenarios.js
// ----------------------------------------------------------------------------
// Stress-lab scenario engine (#231). Pure and deterministic: no D1, KV, fetch
// or clock. The caller resolves the subject into exposure legs (the #230
// look-through shape) and supplies evidence. This module applies a versioned
// template's explicit shocks and returns the run document described in
// docs/data-contracts/scenarios.md.
//
// A scenario is a what-if under listed assumptions. It is NOT a forecast and
// carries no probability. Every numeric result has a low/high range derived
// from the stated parameter ranges, or `range: null` with the reason.
//
// Money is exact decimal strings (worker/lib/decimal.js). No floats.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";

// 2.0.0 (#567): legs are put in canonical order before any template runs, a
// share over a zero denominator is `not_defined` (null) instead of an error or
// "0", lending breaches are classified on exact amounts, and the contract
// version is part of run_id so a run under an earlier rule keeps its own id.
export const SCENARIOS_CONTRACT_VERSION = "2.0.0";

export const SCENARIO_DISCLAIMER =
  "This is a what-if under the listed assumptions, not a forecast or a probability.";

// Statuses a leg may carry whose value can be summed. Everything else is
// listed and counted, never valued (#119 vocabulary; `unknown_asset` and
// `opaque` come from #229 / #230).
const VALUED = new Set(["observed", "observed_zero", "partial", "stale"]);

const SHARE_SCALE = 12;
export const BREACH_RULE = "exact: collateral × (1 − deviation) × LT < threshold × debt";
const RATIO_SCALE = 6;

// Bounds and defaults are provisional placeholders until #113 publishes
// per-class parameters. They are stated in every run as assumptions with
// source "template:provisional".
const PROVISIONAL = "template:provisional (until #113 parameters)";

export const TEMPLATES = Object.freeze([
  {
    id: "peg_loss", version: 1, status: "active",
    name: "Peg loss",
    description: "A pegged asset trades at a stated discount to its peg for the horizon.",
    horizon: { unit: "days", default: "7", min: "1", max: "90" },
    parameters: [
      { key: "asset_id", unit: "canonical asset id", kind: "id", prefix: "ast_" },
      { key: "discount", unit: "fraction of peg", kind: "decimal",
        default: "0.05", min: "0", max: "1", range: ["0.02", "0.1"], source: PROVISIONAL },
    ],
    not_modelled: [
      "recovery of the peg within the horizon",
      "second-order effects on other assets or protocols",
      "liquidations triggered by the price change",
      "redemption at par by the issuer",
    ],
  },
  {
    id: "liquidity_withdrawal", version: 1, status: "active",
    name: "Liquidity withdrawal",
    description: "Exit capacity for an asset falls by a stated fraction for the horizon.",
    horizon: { unit: "days", default: "7", min: "1", max: "90" },
    parameters: [
      { key: "asset_id", unit: "canonical asset id", kind: "id", prefix: "ast_" },
      { key: "withdrawal_fraction", unit: "fraction of depth", kind: "decimal",
        default: "0.5", min: "0", max: "1", range: ["0.25", "0.75"], source: PROVISIONAL },
    ],
    not_modelled: [
      "price impact or change in value",
      "other holders competing for the same exit capacity",
      "issuer redemption gates or queues",
    ],
  },
  {
    id: "oracle_interruption", version: 1, status: "active",
    name: "Oracle interruption",
    description: "A named price feed is stale, or reads below the market by a stated deviation, for the horizon.",
    horizon: { unit: "hours", default: "24", min: "1", max: "168" },
    parameters: [
      { key: "feed_id", unit: "feed id", kind: "id" },
      { key: "mode", unit: "enum", kind: "enum", values: ["deviation", "stale"], default: "deviation" },
      { key: "deviation", unit: "fraction below market", kind: "decimal",
        default: "0.1", min: "0", max: "0.9", range: ["0.05", "0.2"], source: PROVISIONAL },
    ],
    not_modelled: [
      "market price movement while the feed is stale",
      "keeper or liquidator behaviour",
      "protocol circuit breakers or fallback oracles",
      "cascading liquidations across protocols",
    ],
  },
]);

/** Public template listing (GET /api/v1/scenarios/templates shape). */
export function listTemplates(templates = TEMPLATES) {
  return templates.filter((t) => t.status === "active").map((t) => ({
    id: t.id, version: t.version, name: t.name, description: t.description,
    horizon: t.horizon,
    parameters: t.parameters.map((p) => ({ ...p })),
    not_modelled: [...t.not_modelled],
  }));
}

/* ------------------------------------------------------------------------- */

const fail = (error, http, detail) => ({ ok: false, error, http, ...detail });

/**
 * Run a scenario.
 *
 * request: { template_id, template_version, subject {type, id},
 *            horizon?, parameters {}, thresholds? {health_factor?, concentration_share?}, as_of }
 * inputs:  { snapshot_ids [], registry_version, legs [], evidence? { depth {asset_id: {value, as_of, source}} } }
 *
 * Returns { ok: true, run } or { ok: false, error, http, ... } with error one of
 * unknown_template (404), template_version_retired (409),
 * parameter_out_of_bounds (400), invalid_request (400), insufficient_inputs (422).
 */
export function runScenario(request, inputs, { templates = TEMPLATES } = {}) {
  const t = templates.find((x) => x.id === request?.template_id && x.version === request?.template_version);
  if (!t) return fail("unknown_template", 404, { template_id: request?.template_id ?? null });
  if (t.status !== "active") {
    const current = templates.find((x) => x.id === t.id && x.status === "active");
    return fail("template_version_retired", 409, { current_version: current?.version ?? null });
  }
  if (!request.subject?.type || !request.subject?.id) return fail("invalid_request", 400, { field: "subject" });
  if (typeof request.as_of !== "string") return fail("invalid_request", 400, { field: "as_of" });

  for (const [k, v] of Object.entries(request.thresholds || {})) {
    if (!["health_factor", "concentration_share"].includes(k) || !D.isDecimal(v)) {
      return fail("invalid_request", 400, { field: `thresholds.${k}` });
    }
  }
  const resolved = resolveParameters(t, request);
  if (!resolved.ok) return resolved;
  const { params, assumptions, horizon } = resolved;

  const legsCheck = checkLegs(inputs?.legs);
  if (!legsCheck.ok) return legsCheck;
  // Canonical order once, here: every template's results, breaches, affected,
  // excluded and insufficient-input lists then follow it, whatever order the
  // caller gave (#567).
  const legs = legsCheck.legs;

  const engine = { peg_loss: pegLoss, liquidity_withdrawal: liquidityWithdrawal, oracle_interruption: oracleInterruption }[t.id];
  const out = engine(params, legs, inputs.evidence || {}, request.thresholds || {});
  if (!out.ok) return out;

  const inputIds = {
    snapshot_ids: [...(inputs.snapshot_ids || [])].sort(),
    registry_version: inputs.registry_version ?? null,
  };
  const run = {
    run_id: null,
    kind: "scenario",
    contract_version: SCENARIOS_CONTRACT_VERSION,
    template: { id: t.id, version: t.version, name: t.name },
    subject: { type: request.subject.type, id: request.subject.id },
    as_of: request.as_of,
    horizon,
    status: out.status,
    assumptions: [...assumptions, ...(out.assumptions || [])],
    inputs: inputIds,
    results: out.results,
    affected: out.affected,
    excluded: out.excluded,
    breaches: out.breaches || [],
    not_modelled: [...t.not_modelled],
    disclaimer: SCENARIO_DISCLAIMER,
  };
  run.run_id = "scn_" + hex(sha256(new TextEncoder().encode(canonicalJson({
    contract_version: SCENARIOS_CONTRACT_VERSION,
    template: run.template, subject: run.subject, as_of: run.as_of, horizon,
    parameters: params, thresholds: request.thresholds || {}, inputs: inputIds,
    legs, evidence: inputs.evidence || {},
    ...(run.assumptions.some((a) => a.key === DEBT_HELD_CONSTANT.key) ? { leverage: DEBT_HELD_CONSTANT.key } : {}),
  })))).slice(0, 32);
  return { ok: true, run };
}

/* ---------- parameters ---------- */

function resolveParameters(t, request) {
  const given = request.parameters || {};
  const params = {};
  const assumptions = [];
  for (const p of t.parameters) {
    const raw = given[p.key];
    if (p.kind === "id") {
      if (typeof raw !== "string" || !raw || (p.prefix && !raw.startsWith(p.prefix))) {
        return fail("invalid_request", 400, { field: `parameters.${p.key}` });
      }
      params[p.key] = raw;
      assumptions.push({ key: p.key, value: raw, unit: p.unit, source: "request" });
      continue;
    }
    if (p.kind === "enum") {
      const v = raw ?? p.default;
      if (!p.values.includes(v)) return fail("invalid_request", 400, { field: `parameters.${p.key}` });
      params[p.key] = v;
      assumptions.push({ key: p.key, value: v, unit: p.unit, source: raw == null ? "template default" : "request" });
      continue;
    }
    // decimal: a string, or { value, low, high }
    const obj = typeof raw === "object" && raw !== null ? raw : { value: raw };
    const value = obj.value ?? p.default;
    const low = obj.low ?? (obj.value == null ? p.range?.[0] : value);
    const high = obj.high ?? (obj.value == null ? p.range?.[1] : value);
    for (const [k, v] of [["value", value], ["low", low], ["high", high]]) {
      if (!D.isDecimal(v)) return fail("invalid_request", 400, { field: `parameters.${p.key}.${k}` });
    }
    if (D.cmp(low, p.min) < 0 || D.cmp(high, p.max) > 0 || D.cmp(low, value) > 0 || D.cmp(value, high) > 0) {
      return fail("parameter_out_of_bounds", 400, {
        parameter: p.key, min: p.min, max: p.max, value, low, high,
      });
    }
    params[p.key] = { value: D.normalize(value), low: D.normalize(low), high: D.normalize(high) };
    assumptions.push({
      key: p.key, value: params[p.key].value, low: params[p.key].low, high: params[p.key].high,
      unit: p.unit, source: raw == null ? p.source : "request",
    });
  }
  const unknown = Object.keys(given).filter((k) => !t.parameters.some((p) => p.key === k));
  if (unknown.length) return fail("invalid_request", 400, { field: `parameters.${unknown[0]}` });

  const h = request.horizon ?? t.horizon.default;
  if (!D.isDecimal(h)) return fail("invalid_request", 400, { field: "horizon" });
  if (D.cmp(h, t.horizon.min) < 0 || D.cmp(h, t.horizon.max) > 0) {
    return fail("parameter_out_of_bounds", 400, { parameter: "horizon", min: t.horizon.min, max: t.horizon.max, value: h });
  }
  return { ok: true, params, assumptions, horizon: { value: D.normalize(h), unit: t.horizon.unit } };
}

/* ---------- legs ---------- */

function legKey(l) { return `${l.position_id}|${(l.path || []).join(">")}`; }

export function checkLegs(legs) {
  if (!Array.isArray(legs)) return fail("invalid_request", 400, { field: "inputs.legs" });
  // Shape first, over every leg, so the error named does not depend on input
  // order: the first bad leg in canonical-JSON order is reported.
  const badShape = legs.filter((l) => !l || typeof l.position_id !== "string" || !Array.isArray(l.path) || !l.path.length);
  if (badShape.length) {
    const first = badShape.map((l) => [canonicalJson(l ?? null), l]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0][1];
    return fail("invalid_request", 400, { field: "inputs.legs", leg: first?.position_id ?? null });
  }
  const out = sortRows([...legs]);
  const badValue = out.find((l) => l.value != null && !D.isDecimal(l.value));
  if (badValue) return fail("invalid_request", 400, { field: "inputs.legs.value", leg: legKey(badValue) });
  // The look-through counts each unit of an underlying once; a repeated
  // position/path would double count it, so it is refused, not summed.
  for (let i = 1; i < out.length; i++) {
    if (legKey(out[i]) === legKey(out[i - 1])) return fail("invalid_request", 400, { field: "inputs.legs", duplicate: legKey(out[i]) });
  }
  return { ok: true, legs: out };
}

const underlying = (l) => (l.status === "opaque" ? null : l.underlying_id ?? l.path[l.path.length - 1]);
const isValued = (l) => VALUED.has(l.status) && l.value != null;
// An opaque leg (#230: value known, composition not) is part of the valued
// denominator but never matches a shocked asset: its underlying is unknown.
const inDenominator = (l) => l.value != null && (VALUED.has(l.status) || l.status === "opaque");
const affectedRow = (l) => ({ position_id: l.position_id, path: [...l.path], direct: !!l.direct, value: l.value ?? null, status: l.status });
const excludedRow = (l) => ({ position_id: l.position_id, path: [...l.path], status: l.status, reason: l.value == null ? "no_value" : "status_not_valued" });

/**
 * The amount a price move acts on. A leg's value is net, so for a lending
 * position the move acts on the whole collateral while the debt stays as it is,
 * the same rule as oracle_interruption. Taking the net value would understate
 * the loss by the leverage. null: the lending fields do not add up to the
 * leg's value, so the amount is not known.
 */
export function shockedValue(l) {
  if (!l.lending) return l.value;
  const { collateral_value: c, debt_value: d } = l.lending;
  if (!D.isDecimal(c) || !D.isDecimal(d) || D.cmp(c, "0") < 0 || D.cmp(d, "0") < 0 || D.cmp(D.sub(c, d), l.value) !== 0) return null;
  return D.isZero(d) ? l.value : c;
}
export const isLeveraged = (l) => l.value != null && shockedValue(l) != null && D.cmp(shockedValue(l), l.value) !== 0;
/** Added to a run that shocks a leveraged leg; such a run's id covers it. */
export const DEBT_HELD_CONSTANT = Object.freeze({ key: "debt_held_constant", value: "true", unit: "flag",
  source: "lending positions: the shock moves the collateral; the debt asset is not recorded, so its value does not move" });
const lendingUnusable = (l) => ({ ...excludedRow(l), reason: "lending_fields_do_not_reconcile" });

function partition(legs, match) {
  const hit = legs.filter(match);
  return { valued: hit.filter(isValued), excluded: hit.filter((l) => !isValued(l)) };
}

function totalValued(legs) { return D.sum(legs.filter(inDenominator).map((l) => l.value)); }

function result(metric, unit, value, low, high, basis, status = "computed") {
  return { metric, unit, value, low, high, range_basis: basis, status };
}
function exactResult(metric, unit, value) {
  return result(metric, unit, value, value, value, "exact: does not depend on a ranged parameter");
}
function noRange(metric, unit, reason) {
  return { metric, unit, value: null, low: null, high: null, range_basis: null, status: "range_not_available", reason };
}
// A ratio whose denominator is zero has no value (#567). It is reported, with
// the reason, rather than thrown or shown as "0". When only a bound's
// denominator is zero, that bound is null and named in `undefined_bounds`.
function shareResult(metric, unit, value, low, high, basis, reason) {
  if (value == null) return { metric, unit, value: null, low: null, high: null, range_basis: null, status: "not_defined", reason };
  const r = result(metric, unit, value, low, high, basis);
  const nulls = [["low", low], ["high", high]].filter(([, v]) => v == null).map(([k]) => k);
  if (nulls.length) Object.assign(r, { undefined_bounds: nulls, reason });
  return r;
}
const ratio = (num, den, scale) => (D.isZero(den) ? null : D.div(num, den, scale));

function notApplicable(extra = []) {
  return {
    ok: true, status: "not_applicable",
    results: [exactResult("affected_exposure", "USD", "0"), ...extra],
    affected: [], excluded: [], breaches: [],
  };
}

function sortRows(rows) { return rows.sort((a, b) => legKey(a) < legKey(b) ? -1 : legKey(a) > legKey(b) ? 1 : 0); }

/* ---------- peg loss ---------- */

function pegLoss(params, legs, _evidence, thresholds) {
  const target = params.asset_id;
  const hit = partition(legs, (l) => underlying(l) === target), { excluded } = hit;
  const valued = hit.valued.filter((l) => shockedValue(l) != null), unusable = hit.valued.filter((l) => shockedValue(l) == null);
  if (!hit.valued.length && !excluded.length) return notApplicable();
  if (!valued.length) {
    return fail("insufficient_inputs", 422, {
      missing: [...excluded.map((l) => ({ evidence: "value", position_id: l.position_id, path: l.path, status: l.status })),
        ...unusable.map((l) => ({ evidence: "lending", position_id: l.position_id, path: l.path, status: l.status }))],
    });
  }
  const affected = D.sum(valued.map((l) => l.value));
  const shocked = D.sum(valued.map(shockedValue));              // collateral, not net, for a lending leg
  const total = totalValued(legs);
  const d = params.discount;
  const loss = (x) => D.mul(shocked, x);                        // positive amount lost
  const change = (x) => D.neg(loss(x));
  // Shares are undefined, not zero, when the valued total (or the total left
  // after the loss) is zero: a sole zero-valued holding, or a 100% discount on
  // a portfolio held wholly in the shocked asset (#567).
  const shareBefore = ratio(affected, total, SHARE_SCALE);
  const leveraged = valued.some(isLeveraged);
  // With debt, a loss can exceed what is held; a share of nothing or less is not defined.
  const shareAfter = (x) => {
    const left = D.sub(affected, loss(x)), all = D.sub(total, loss(x));
    return leveraged && (D.cmp(left, "0") < 0 || D.cmp(all, "0") <= 0) ? null : ratio(left, all, SHARE_SCALE);
  };
  const basis = `discount ${d.low}–${d.high} (stated parameter range)`;
  const results = [
    exactResult("affected_exposure", "USD", affected),
    // The larger discount gives the lower (more negative) change.
    result("value_change", "USD", change(d.value), change(d.high), change(d.low), basis),
    shareBefore == null
      ? shareResult("concentration_share_before", "fraction of valued exposure", null, null, null, null, "zero_valued_exposure: the valued total is zero")
      : exactResult("concentration_share_before", "fraction of valued exposure", shareBefore),
    shareResult("concentration_share_after", "fraction of valued exposure",
      shareAfter(d.value), shareAfter(d.high), shareAfter(d.low), basis,
      leveraged ? "zero_valued_exposure: the loss leaves no positive net value" : "zero_valued_exposure: nothing valued is left after the loss"),
  ];
  const breaches = [];
  if (thresholds.concentration_share != null && shareBefore != null && D.cmp(shareBefore, thresholds.concentration_share) > 0) {
    breaches.push({ metric: "concentration_share_before", threshold: thresholds.concentration_share, subject: target });
  }
  return {
    // Zero affected exposure is not an error and not a computed loss.
    ok: true, status: excluded.length || unusable.length ? "partial" : D.isZero(shocked) ? "not_applicable" : "computed", results,
    affected: sortRows(valued.map((l) => ({ ...affectedRow(l), ...(isLeveraged(l) ? { shocked_value: shockedValue(l) } : {}) }))),
    excluded: sortRows([...excluded.map(excludedRow), ...unusable.map(lendingUnusable)]), breaches,
    assumptions: leveraged ? [{ ...DEBT_HELD_CONSTANT }] : [],
  };
}

/* ---------- liquidity withdrawal ---------- */

function liquidityWithdrawal(params, legs, evidence) {
  const target = params.asset_id;
  const { valued, excluded } = partition(legs, (l) => underlying(l) === target);
  if (!valued.length && !excluded.length) return notApplicable();
  const depth = evidence.depth?.[target];
  const missing = [];
  if (!depth || !D.isDecimal(depth.value)) missing.push({ evidence: "depth", asset_id: target });
  if (!valued.length) {
    for (const l of excluded) missing.push({ evidence: "value", position_id: l.position_id, path: l.path, status: l.status });
  }
  if (missing.length) return fail("insufficient_inputs", 422, { missing });

  const affected = D.sum(valued.map((l) => l.value));
  const f = params.withdrawal_fraction;
  const exitBefore = D.min(affected, depth.value);
  const exitAfter = (x) => D.min(affected, D.mul(depth.value, D.sub("1", x)));
  const capChange = (x) => D.sub(exitAfter(x), exitBefore);
  const illiquid = (x) => D.sub(affected, exitAfter(x));
  const basis = `withdrawal_fraction ${f.low}–${f.high} (stated parameter range)`;
  return {
    ok: true, status: excluded.length ? "partial" : "computed",
    assumptions: [
      { key: "depth", value: D.normalize(depth.value), unit: "USD exit capacity within horizon",
        as_of: depth.as_of ?? null, source: depth.source ?? null },
      { key: "exit_capacity_sharing", value: "whole depth available to this subject", unit: "assumption",
        source: "template" },
    ],
    results: [
      exactResult("affected_exposure", "USD", affected),
      exactResult("exit_capacity_before", "USD", exitBefore),
      result("exit_capacity_change", "USD", capChange(f.value), capChange(f.high), capChange(f.low), basis),
      result("illiquid_exposure_after", "USD", illiquid(f.value), illiquid(f.low), illiquid(f.high), basis),
      noRange("value_change", "USD", "not modelled by this template: no price impact is assumed"),
    ],
    affected: sortRows(valued.map(affectedRow)), excluded: sortRows(excluded.map(excludedRow)),
  };
}

/* ---------- oracle interruption ---------- */

function oracleInterruption(params, legs, _evidence, thresholds) {
  const feed = params.feed_id;
  const hit = legs.filter((l) => Array.isArray(l.oracle_feeds) && l.oracle_feeds.includes(feed));
  if (!hit.length) return notApplicable([exactResult("positions_breaching", "count", "0")]);

  const valued = hit.filter(isValued);
  const excluded = hit.filter((l) => !isValued(l));
  const lending = hit.filter((l) => l.lending);
  const missing = [];
  for (const l of lending) {
    const x = l.lending;
    for (const k of ["collateral_value", "debt_value", "liquidation_threshold"]) {
      if (!D.isDecimal(x[k])) missing.push({ evidence: `lending.${k}`, position_id: l.position_id });
    }
  }
  if (!valued.length && !lending.length) {
    for (const l of excluded) missing.push({ evidence: "value", position_id: l.position_id, path: l.path, status: l.status });
  }
  if (missing.length) return fail("insufficient_inputs", 422, { missing });

  const limit = thresholds.health_factor ?? "1";
  const affected = D.sum(valued.map((l) => l.value));
  const results = [exactResult("affected_exposure", "USD", affected)];
  const breaches = [];

  const withDebt = lending.filter((l) => !D.isZero(l.lending.debt_value));
  const adjusted = (l, dev) => D.mul(D.mul(l.lending.collateral_value, D.sub("1", dev)), l.lending.liquidation_threshold);
  // Displayed ratio only: rounded half-even to 6 dp.
  const hf = (l, dev) => D.div(adjusted(l, dev), l.lending.debt_value, RATIO_SCALE);
  // Owner decision (#567, 2026-12-14): a breach is classified on exact amounts,
  // collateral × (1 − deviation) × LT < threshold × debt, before any rounding.
  // A ratio displayed as 1 can therefore be a breach.
  const breachesAt = (l, dev) => D.cmp(adjusted(l, dev), D.mul(limit, l.lending.debt_value)) < 0;

  if (params.mode === "stale") {
    results.push(exactResult("lending_positions_on_feed", "count", String(lending.length)));
    for (const l of withDebt) {
      results.push(noRange(`health_factor:${l.position_id}`, "ratio",
        "stale mode holds the last price; the market move while stale is not modelled"));
    }
  } else {
    const dv = params.deviation;
    const basis = `deviation ${dv.low}–${dv.high} (stated parameter range)`;
    let nValue = 0, nLow = 0, nHigh = 0;
    for (const l of withDebt) {
      const before = hf(l, "0");
      const at = (x) => hf(l, x);
      results.push(exactResult(`health_factor_before:${l.position_id}`, "ratio", before));
      results.push(result(`health_factor:${l.position_id}`, "ratio", at(dv.value), at(dv.high), at(dv.low), basis));
      if (breachesAt(l, dv.value)) {
        nValue++;
        breaches.push({ metric: `health_factor:${l.position_id}`, threshold: limit, position_id: l.position_id, rule: BREACH_RULE });
      }
      // The larger deviation gives more breaches: low count at the low deviation.
      if (breachesAt(l, dv.low)) nLow++;
      if (breachesAt(l, dv.high)) nHigh++;
    }
    results.push(result("positions_breaching", "count", String(nValue), String(nLow), String(nHigh), basis));
  }
  return {
    ok: true, status: excluded.length ? "partial" : "computed",
    assumptions: [{ key: "health_factor_threshold", value: limit, unit: "ratio",
      source: thresholds.health_factor == null ? "template default (liquidation at 1)" : "request" }],
    results,
    affected: sortRows(valued.map(affectedRow)), excluded: sortRows(excluded.map(excludedRow)), breaches,
  };
}

/* ---------- helpers ---------- */

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
