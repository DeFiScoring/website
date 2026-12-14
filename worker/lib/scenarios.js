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

export const SCENARIOS_CONTRACT_VERSION = "1.0.0";

export const SCENARIO_DISCLAIMER =
  "This is a what-if under the listed assumptions, not a forecast or a probability.";

// Statuses a leg may carry whose value can be summed. Everything else is
// listed and counted, never valued (#119 vocabulary; `unknown_asset` and
// `opaque` come from #229 / #230).
const VALUED = new Set(["observed", "observed_zero", "partial", "stale"]);

const SHARE_SCALE = 12;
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
    template: run.template, subject: run.subject, as_of: run.as_of, horizon,
    parameters: params, thresholds: request.thresholds || {}, inputs: inputIds,
    legs: sortRows([...legs]), evidence: inputs.evidence || {},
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

function checkLegs(legs) {
  if (!Array.isArray(legs)) return fail("invalid_request", 400, { field: "inputs.legs" });
  const seen = new Set();
  const out = [];
  for (const l of legs) {
    if (!l || typeof l.position_id !== "string" || !Array.isArray(l.path) || !l.path.length) {
      return fail("invalid_request", 400, { field: "inputs.legs", leg: l?.position_id ?? null });
    }
    const k = legKey(l);
    // The look-through counts each unit of an underlying once; a repeated
    // position/path would double count it, so it is refused, not summed.
    if (seen.has(k)) return fail("invalid_request", 400, { field: "inputs.legs", duplicate: k });
    seen.add(k);
    if (l.value != null && !D.isDecimal(l.value)) {
      return fail("invalid_request", 400, { field: "inputs.legs.value", leg: k });
    }
    out.push(l);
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
  const { valued, excluded } = partition(legs, (l) => underlying(l) === target);
  if (!valued.length && !excluded.length) return notApplicable();
  if (!valued.length) {
    return fail("insufficient_inputs", 422, {
      missing: excluded.map((l) => ({ evidence: "value", position_id: l.position_id, path: l.path, status: l.status })),
    });
  }
  const affected = D.sum(valued.map((l) => l.value));
  const total = totalValued(legs);
  const d = params.discount;
  const loss = (x) => D.mul(affected, x);                       // positive amount lost
  const change = (x) => D.neg(loss(x));
  const shareAfter = (x) => {
    const denom = D.sub(total, loss(x));
    return D.isZero(denom) ? "0" : D.div(D.sub(affected, loss(x)), denom, SHARE_SCALE);
  };
  const basis = `discount ${d.low}–${d.high} (stated parameter range)`;
  const results = [
    exactResult("affected_exposure", "USD", affected),
    // The larger discount gives the lower (more negative) change.
    result("value_change", "USD", change(d.value), change(d.high), change(d.low), basis),
    exactResult("concentration_share_before", "fraction of valued exposure", D.div(affected, total, SHARE_SCALE)),
    result("concentration_share_after", "fraction of valued exposure",
      shareAfter(d.value), shareAfter(d.high), shareAfter(d.low), basis),
  ];
  const breaches = [];
  if (thresholds.concentration_share != null && D.cmp(D.div(affected, total, SHARE_SCALE), thresholds.concentration_share) > 0) {
    breaches.push({ metric: "concentration_share_before", threshold: thresholds.concentration_share, subject: target });
  }
  return {
    ok: true, status: excluded.length ? "partial" : "computed", results,
    affected: sortRows(valued.map(affectedRow)), excluded: sortRows(excluded.map(excludedRow)), breaches,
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
  const hf = (l, dev) => D.div(D.mul(D.mul(l.lending.collateral_value, D.sub("1", dev)), l.lending.liquidation_threshold),
    l.lending.debt_value, RATIO_SCALE);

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
      if (D.cmp(at(dv.value), limit) < 0) {
        nValue++;
        breaches.push({ metric: `health_factor:${l.position_id}`, threshold: limit, position_id: l.position_id });
      }
      if (D.cmp(at(dv.low), limit) < 0) nLow++;
      if (D.cmp(at(dv.high), limit) < 0) nHigh++;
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
