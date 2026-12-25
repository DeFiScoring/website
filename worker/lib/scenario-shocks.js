// worker/lib/scenario-shocks.js
// ----------------------------------------------------------------------------
// Dependency-failure and price-shock templates, composite runs and breach
// search for the stress lab (#519). Pure and deterministic: no D1, KV, fetch
// or clock. Builds on the #231 engine in worker/lib/scenarios.js (same leg
// shape, canonical leg order, exact decimals, disclaimer) and on the #517
// dependency view (worker/lib/dependency-graph.js graphAsOf): which holdings
// rest on a bridge, issuer, custodian or network is read from recorded edges,
// never typed by the caller.
//
// Contract: docs/data-contracts/scenarios.md (section "Dependency and price
// shocks", 2.1.0). Tests: test/scenarios.mjs (#519 section).
//
// A scenario is a what-if under stated assumptions. It is NOT a forecast and
// carries no probability. No shock size is set here: every size is stated by
// the request (until #113 publishes values), within structural bounds.
// The three #231 templates (TEMPLATES in scenarios.js) are unchanged.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";
import { SCENARIO_DISCLAIMER, TEMPLATES, canonicalJson, checkLegs, runScenario, shockedValue, isLeveraged, DEBT_HELD_CONSTANT } from "./scenarios.js";

export const SHOCKS_CONTRACT_VERSION = "2.1.0";
const SHARE_SCALE = 12;
const REQUEST_ONLY = "request only (no default until #113 publishes values)";
const HORIZON_DAYS = Object.freeze({ unit: "days", default: "7", min: "1", max: "90" });
export const MAX_COMPOSITE_SHOCKS = 8;
const RECOVERY = Object.freeze({
  key: "recovery", kind: "decimal", unit: "fraction of the value change reversed within the horizon",
  min: "0", max: "1", optional: true, class: "behaviour",
});
const COMMON_NOT_MODELLED = [
  "second-order propagation to other subjects (#520)",
  "liquidations or forced sales triggered by the shock",
];

export const SHOCK_TEMPLATES = Object.freeze([
  {
    id: "bridge_failure", version: 1, status: "active", name: "Bridge failure",
    description: "Representations that rest on a named bridge are marked down by a stated fraction, or cannot be transferred, for the horizon.",
    horizon: HORIZON_DAYS,
    requires_edge: [{ kind: "depends_on", dependency_type: "bridge" }],
    effect: "markdown_or_non_transferable",
    parameters: [
      { key: "bridge_id", kind: "id", prefix: "ent_", unit: "entity id of the bridge", class: "mechanics" },
      { key: "mode", kind: "enum", values: ["markdown", "non_transferable"], unit: "enum", class: "mechanics" },
      { key: "markdown", kind: "decimal", unit: "fraction of value", min: "0", max: "1", class: "behaviour",
        required_when: { mode: "markdown" }, forbidden_when: { mode: "non_transferable" }, monotone_metrics: ["value_change", "total_exposure_after"] },
      RECOVERY,
    ],
    not_modelled: [
      "the canonical asset on its home network (only the bridged representations are shocked)",
      "partial recovery through the bridge operator unless stated as `recovery`",
      ...COMMON_NOT_MODELLED,
    ],
  },
  {
    id: "issuer_unavailability", version: 1, status: "active", name: "Issuer or custodian unavailability",
    description: "Holdings resting on a named issuer or custodian cannot be redeemed for the horizon, with an optional stated discount.",
    horizon: HORIZON_DAYS,
    requires_edge: { issuer: [{ kind: "issued_by" }, { kind: "depends_on", dependency_type: "issuer" }],
      custodian: [{ kind: "custodied_by" }, { kind: "depends_on", dependency_type: "custodian" }] },
    effect: "non_redeemable",
    parameters: [
      { key: "entity_id", kind: "id", prefix: "ent_", unit: "entity id of the issuer or custodian", class: "mechanics" },
      { key: "role", kind: "enum", values: ["issuer", "custodian"], unit: "enum", class: "mechanics" },
      { key: "discount", kind: "decimal", unit: "fraction of value", min: "0", max: "1", optional: true, class: "behaviour",
        monotone_metrics: ["value_change", "total_exposure_after"] },
      RECOVERY,
    ],
    not_modelled: [
      "secondary-market price while redemption is unavailable, unless stated as `discount`",
      "legal recovery or the order of claims",
      ...COMMON_NOT_MODELLED,
    ],
  },
  {
    id: "network_halt", version: 1, status: "active", name: "Network halt",
    description: "Holdings that settle on a named network cannot be moved for a stated duration; value change is not modelled unless a discount is stated.",
    horizon: HORIZON_DAYS,
    requires_edge: [{ kind: "settles_on" }],
    effect: "immobile",
    parameters: [
      { key: "network_id", kind: "id", prefix: "col_", unit: "collection id of the network", class: "mechanics" },
      { key: "halt_hours", kind: "decimal", unit: "hours", min: "1", max: "2160", class: "behaviour" },
      { key: "discount", kind: "decimal", unit: "fraction of value", min: "0", max: "1", optional: true, class: "behaviour",
        monotone_metrics: ["value_change", "total_exposure_after"] },
      RECOVERY,
    ],
    not_modelled: [
      "value change during the halt, unless stated as `discount`",
      "reorganisation or rollback of settled transactions",
      ...COMMON_NOT_MODELLED,
    ],
  },
  {
    id: "price_shock", version: 1, status: "active", name: "Broad price shock",
    description: "A stated move applied to the listed classes or assets; pegged assets are excluded unless named.",
    horizon: HORIZON_DAYS,
    requires_edge: [],
    effect: "price_move",
    parameters: [
      { key: "direction", kind: "enum", values: ["down", "up"], unit: "enum", class: "mechanics" },
      { key: "magnitude", kind: "decimal", unit: "fraction of value", min: "0", max: "1", class: "behaviour",
        monotone_metrics: ["value_change", "total_exposure_after"] },
      { key: "classes", kind: "list", unit: "asset class names", optional: true, class: "mechanics" },
      { key: "asset_ids", kind: "list", prefix: "ast_", unit: "canonical asset ids", optional: true, class: "mechanics" },
      RECOVERY,
    ],
    not_modelled: [
      "co-movement between classes (each listed class moves by the same stated fraction)",
      "pegged assets, unless named in `asset_ids`",
      ...COMMON_NOT_MODELLED,
    ],
  },
]);

// peg_loss@1 from #231 joins composites as the depeg leg, through the same
// resolver; its own template object is read, not copied.
const PEG = TEMPLATES.find((t) => t.id === "peg_loss" && t.version === 1);
const COMPOSABLE = [...SHOCK_TEMPLATES, PEG];

// Monotone parameters of the three #231 templates, for breach search only.
// (TEMPLATES is not edited: its data and tests stay as they are.)
export const BREACH_MONOTONE = Object.freeze({
  "peg_loss@1": { discount: ["value_change", "concentration_share_after"] },
  "liquidity_withdrawal@1": { withdrawal_fraction: ["exit_capacity_change", "illiquid_exposure_after"] },
  "oracle_interruption@1": { deviation: ["positions_breaching", "health_factor:"] },
});

const VALUED = new Set(["observed", "observed_zero", "partial", "stale"]);
const fail = (error, http, detail) => ({ ok: false, error, http, ...detail });
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const legKey = (l) => `${l.position_id}|${(l.path || []).join(">")}`;
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Public template listing for the new templates (additive to listTemplates()). */
export function listShockTemplates(templates = SHOCK_TEMPLATES) {
  return templates.filter((t) => t.status === "active").map((t) => ({
    id: t.id, version: t.version, name: t.name, description: t.description, horizon: { ...t.horizon },
    requires_edge: JSON.parse(JSON.stringify(t.requires_edge)),
    parameters: t.parameters.map((p) => JSON.parse(JSON.stringify(p))),
    not_modelled: [...t.not_modelled],
  }));
}

/* ---------- parameters ---------- */

function resolve(t, given, horizonRaw) {
  given = given || {};
  const params = {};
  const assumptions = [];
  const unknown = Object.keys(given).filter((k) => !t.parameters.some((p) => p.key === k));
  if (unknown.length) return fail("invalid_request", 400, { field: `parameters.${unknown.sort()[0]}` });
  const cls = (p) => p.class ?? (p.kind === "decimal" ? "behaviour" : "mechanics");
  for (const p of t.parameters) {
    const raw = given[p.key];
    if (p.kind === "id") {
      if (typeof raw !== "string" || !raw || (p.prefix && !raw.startsWith(p.prefix))) return fail("invalid_request", 400, { field: `parameters.${p.key}` });
      params[p.key] = raw;
      assumptions.push({ key: p.key, value: raw, unit: p.unit, source: "request", class: cls(p) });
    } else if (p.kind === "enum") {
      const v = raw ?? p.default;
      if (!p.values.includes(v)) return fail("invalid_request", 400, { field: `parameters.${p.key}` });
      params[p.key] = v;
      assumptions.push({ key: p.key, value: v, unit: p.unit, source: raw == null ? "template default" : "request", class: cls(p) });
    } else if (p.kind === "list") {
      if (raw == null) { params[p.key] = []; continue; }
      if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string" && x && (!p.prefix || x.startsWith(p.prefix)))) {
        return fail("invalid_request", 400, { field: `parameters.${p.key}` });
      }
      params[p.key] = [...new Set(raw)].sort();
      assumptions.push({ key: p.key, value: [...params[p.key]], unit: p.unit, source: "request", class: cls(p) });
    } else {
      const forbidden = p.forbidden_when && Object.entries(p.forbidden_when).every(([k, v]) => params[k] === v);
      if (forbidden && raw != null) return fail("invalid_request", 400, { field: `parameters.${p.key}`, reason: "not used in this mode" });
      const required = p.required_when ? Object.entries(p.required_when).every(([k, v]) => params[k] === v) : !p.optional && !forbidden;
      if (raw == null && p.default == null) {
        if (required) return fail("invalid_request", 400, { field: `parameters.${p.key}`, reason: "required: " + REQUEST_ONLY });
        params[p.key] = null;
        continue;
      }
      const obj = typeof raw === "object" && raw !== null ? raw : { value: raw };
      const value = obj.value ?? p.default;
      const low = obj.low ?? (obj.value == null ? p.range?.[0] : value);
      const high = obj.high ?? (obj.value == null ? p.range?.[1] : value);
      for (const [k, v] of [["value", value], ["low", low], ["high", high]]) {
        if (!D.isDecimal(v)) return fail("invalid_request", 400, { field: `parameters.${p.key}.${k}` });
      }
      if (D.cmp(low, p.min) < 0 || D.cmp(high, p.max) > 0 || D.cmp(low, value) > 0 || D.cmp(value, high) > 0) {
        return fail("parameter_out_of_bounds", 400, { parameter: p.key, min: p.min, max: p.max, value, low, high });
      }
      params[p.key] = { value: D.normalize(value), low: D.normalize(low), high: D.normalize(high) };
      assumptions.push({ key: p.key, ...params[p.key], unit: p.unit, source: raw == null ? p.source : "request", class: cls(p) });
    }
  }
  if (t.id === "price_shock" && !params.classes.length && !params.asset_ids.length) {
    return fail("invalid_request", 400, { field: "parameters.classes", reason: "name at least one class or asset" });
  }
  const h = horizonRaw ?? t.horizon.default;
  if (!D.isDecimal(h)) return fail("invalid_request", 400, { field: "horizon" });
  if (D.cmp(h, t.horizon.min) < 0 || D.cmp(h, t.horizon.max) > 0) {
    return fail("parameter_out_of_bounds", 400, { parameter: "horizon", min: t.horizon.min, max: t.horizon.max, value: h });
  }
  return { ok: true, params, assumptions, horizon: { value: D.normalize(h), unit: t.horizon.unit } };
}

/* ---------- edges ---------- */

const matchesSpec = (e, s) => e.kind === s.kind && (s.dependency_type == null || e.dependency_type === s.dependency_type);
const specName = (s) => (s.dependency_type ? `${s.kind}:${s.dependency_type}` : s.kind);
const legNodes = (l) => [...l.path.filter((x) => x !== "opaque" && x !== "unresolved"), ...(l.deployment_id ? [l.deployment_id] : [])];

function edgeSpecs(t, params) {
  return Array.isArray(t.requires_edge) ? t.requires_edge : t.requires_edge[params.role];
}

/**
 * Nodes resting on the target through a current edge of a required kind.
 * Returns { ok, nodes: Set, rows } or a typed `template_not_available` when no
 * leg node has any current edge of a required kind (whatever its target).
 */
function restingOn(t, params, target, legs, view) {
  const specs = edgeSpecs(t, params);
  if (!view || !Array.isArray(view.edges)) {
    return fail("insufficient_inputs", 422, { missing: [{ evidence: "dependency_view", needed_for: specs.map(specName) }] });
  }
  const mine = new Set(legs.flatMap(legNodes));
  const cur = view.edges.filter((e) => e.state === "current" && mine.has(e.from) && specs.some((s) => matchesSpec(e, s)));
  if (!cur.length) {
    return fail("template_not_available", 422, {
      template_id: t.id, missing_edge_kind: specs.map(specName),
      reason: "no recorded current edge of the required kind from any holding of this subject",
    });
  }
  const hits = cur.filter((e) => e.to === target);
  const rows = hits.map((e) => ({ node: e.from, edge: { kind: e.kind, dependency_type: e.dependency_type ?? null, to: e.to,
    source_ref: e.source_ref ?? null, evidence_locator: e.evidence_locator ?? null, observed_at: e.observed_at ?? null } }))
    .sort((a, b) => cmpStr(a.node, b.node) || cmpStr(specName(a.edge), specName(b.edge)));
  return { ok: true, nodes: new Set(hits.map((e) => e.from)), rows };
}

/* ---------- per-template effects ---------- */

const valuedLeg = (l) => l.value != null && (VALUED.has(l.status) || l.status === "opaque");
const inDenominator = valuedLeg;
const underlying = (l) => (l.status === "opaque" ? null : l.underlying_id ?? l.path[l.path.length - 1]);

/**
 * Which legs a shock touches and how. Returns
 * { ok, hits: [{ leg, effect, fraction|null, sign }], excluded: [...], affected_nodes: [...] }
 * or a typed failure. `fraction` is the ranged parameter that moves value
 * (null when value change is not modelled). sign: -1 loss, +1 gain.
 */
function shockEffects(t, params, legs, inputs) {
  const view = inputs.dependency_view;
  const meta = inputs.asset_meta || {};
  let match;
  let effect;
  let fraction = null;
  let sign = -1;
  let affected_nodes = [];
  const excludedExtra = [];
  if (t.id === "bridge_failure" || t.id === "issuer_unavailability" || t.id === "network_halt") {
    const target = params.bridge_id ?? params.entity_id ?? params.network_id;
    const r = restingOn(t, params, target, legs, view);
    if (!r.ok) return r;
    affected_nodes = r.rows;
    match = (l) => legNodes(l).some((n) => r.nodes.has(n));
    if (t.id === "bridge_failure") {
      effect = params.mode === "markdown" ? "markdown" : "non_transferable";
      fraction = params.markdown;
    } else {
      effect = t.id === "network_halt" ? "immobile" : "non_redeemable";
      fraction = params.discount;
    }
  } else if (t.id === "price_shock") {
    effect = "price_move";
    fraction = params.magnitude;
    sign = params.direction === "down" ? -1 : 1;
    const named = new Set(params.asset_ids);
    const classes = new Set(params.classes);
    match = (l) => {
      const u = underlying(l);
      if (!u) return false;
      if (named.has(u)) return true;
      const m = meta[u];
      if (!classes.size) return false;
      if (!m || typeof m.class !== "string") { excludedExtra.push({ leg: l, reason: "class_unknown" }); return false; }
      if (!classes.has(m.class)) return false;
      if (m.pegged === true) { excludedExtra.push({ leg: l, reason: "pegged_not_named" }); return false; }
      return true;
    };
  } else if (t.id === "peg_loss") {
    effect = "markdown";
    fraction = params.discount;
    match = (l) => underlying(l) === params.asset_id;
  } else {
    return fail("unknown_template", 404, { template_id: t.id });
  }
  const hit = legs.filter(match);
  // Without a stated value change the net value is reported as it is; with one,
  // the amount that moves has to be known.
  const usable = (l) => valuedLeg(l) && (fraction == null || shockedValue(l) != null);
  const hits = hit.filter(usable).map((leg) => ({ leg, effect, fraction, sign }));
  const excluded = [
    ...hit.filter((l) => valuedLeg(l) && !usable(l)).map((l) => ({ leg: l, reason: "lending_fields_do_not_reconcile" })),
    ...hit.filter((l) => !valuedLeg(l)).map((l) => ({ leg: l, reason: l.value == null ? "no_value" : "status_not_valued" })),
    ...excludedExtra,
  ];
  return { ok: true, hits, excluded, affected_nodes };
}

// One leg's value change at a fraction f and recovery r: sign × amount × f × (1 − r).
// The amount is the leg's value, or the whole collateral of a lending position.
const legChange = (h, f, r) => {
  const amt = D.mul(D.mul(shockedValue(h.leg), f), D.sub("1", r));
  return h.sign < 0 ? D.neg(amt) : amt;
};
// Low and high of a leg's change from the stated ranges. Change is monotone in
// both: the larger fraction and the smaller recovery move value furthest.
function legChangeRange(h, rec) {
  const r = rec ?? { value: "0", low: "0", high: "0" };
  const far = legChange(h, h.fraction.high, r.low);
  const near = legChange(h, h.fraction.low, r.high);
  return { value: legChange(h, h.fraction.value, r.value), low: D.min(far, near), high: D.max(far, near) };
}

/* ---------- results ---------- */

const exact = (metric, unit, value) => ({ metric, unit, value, low: value, high: value, range_basis: "exact: does not depend on a ranged parameter", status: "computed" });
const ranged = (metric, unit, v, basis) => ({ metric, unit, value: v.value, low: v.low, high: v.high, range_basis: basis, status: "computed" });
const noRange = (metric, unit, reason) => ({ metric, unit, value: null, low: null, high: null, range_basis: null, status: "range_not_available", reason });
const rowOf = (l, extra = {}) => ({ position_id: l.position_id, path: [...l.path], direct: !!l.direct, value: l.value ?? null, status: l.status, ...extra });
const movesDebtLeg = (hits) => hits.some((h) => h.fraction != null && isLeveraged(h.leg));
const shockedOf = (h) => (h.fraction != null && isLeveraged(h.leg) ? { shocked_value: shockedValue(h.leg) } : {});
const debtAssumption = (hits) => (movesDebtLeg(hits) ? [{ ...DEBT_HELD_CONSTANT, class: "mechanics" }] : []);
const debtInId = (hits) => (movesDebtLeg(hits) ? { leverage: DEBT_HELD_CONSTANT.key } : {});
const sortRows = (rows) => rows.sort((a, b) => cmpStr(legKey(a), legKey(b)));
const sumRange = (list) => ({ value: D.sum(list.map((x) => x.value)), low: D.sum(list.map((x) => x.low)), high: D.sum(list.map((x) => x.high)) });
const addRange = (a, x) => ({ value: D.add(a, x.value), low: D.add(a, x.low), high: D.add(a, x.high) });

function rangeBasis(params) {
  const parts = Object.entries(params)
    .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v) && "low" in v && v.low !== v.high)
    .map(([k, v]) => `${k} ${v.low}–${v.high}`);
  return parts.length ? `${parts.join("; ")} (stated parameter range)` : "exact: stated values without a range";
}

const EXPOSURE_METRIC = { non_transferable: "non_transferable_exposure", non_redeemable: "non_redeemable_exposure", immobile: "immobile_exposure" };
const NO_VALUE_REASON = {
  non_transferable: "not modelled: the bridged representations cannot move, and no markdown is stated",
  non_redeemable: "not modelled: no discount is stated",
  immobile: "not modelled: no discount is stated",
};

function recoveryOf(params) {
  return params.recovery ? { ...params.recovery, source: "request", class: "behaviour" } : "none assumed";
}

/* ---------- single-template run ---------- */

/**
 * Run one of SHOCK_TEMPLATES.
 * request: { template_id, template_version, subject {type,id}, as_of, horizon?, parameters {} }
 * inputs:  { snapshot_ids[], registry_version, legs[] (look-through shape, optional deployment_id),
 *            dependency_view (graphAsOf(...).view), asset_meta? { [asset_id]: { class, pegged } } }
 * Errors: unknown_template 404, template_version_retired 409, invalid_request 400,
 * parameter_out_of_bounds 400, insufficient_inputs 422, template_not_available 422.
 */
export function runShockScenario(request, inputs, { templates = SHOCK_TEMPLATES } = {}) {
  const t = templates.find((x) => x.id === request?.template_id && x.version === request?.template_version);
  if (!t) return fail("unknown_template", 404, { template_id: request?.template_id ?? null });
  if (t.status !== "active") {
    const current = templates.find((x) => x.id === t.id && x.status === "active");
    return fail("template_version_retired", 409, { current_version: current?.version ?? null });
  }
  const head = checkHead(request);
  if (!head.ok) return head;
  const res = resolve(t, request.parameters, request.horizon);
  if (!res.ok) return res;
  const lc = checkLegs(inputs?.legs);
  if (!lc.ok) return lc;
  const legs = lc.legs;
  const eff = shockEffects(t, res.params, legs, inputs || {});
  if (!eff.ok) return eff;

  const total = D.sum(legs.filter(inDenominator).map((l) => l.value));
  const affected = D.sum(eff.hits.map((h) => h.leg.value));
  const effect = defaultEffect(t, res.params);
  const basis = rangeBasis(res.params);
  const results = [exact("total_exposure_before", "USD", total), exact("affected_exposure", "USD", affected)];
  if (EXPOSURE_METRIC[effect]) results.push(exact(EXPOSURE_METRIC[effect], "USD", affected));
  if (shockFraction(t, res.params) != null) {
    const change = sumRange(eff.hits.map((h) => legChangeRange(h, res.params.recovery)));
    results.push(ranged("value_change", "USD", change, basis));
    results.push(ranged("total_exposure_after", "USD", addRange(total, change), basis));
  } else {
    const reason = NO_VALUE_REASON[effect];
    results.push(noRange("value_change", "USD", reason), noRange("total_exposure_after", "USD", reason));
  }
  const excluded = sortRows(eff.excluded.map((x) => rowOf(x.leg, { reason: x.reason })));
  const status = !eff.hits.length ? (excluded.length ? "partial" : "not_applicable") : excluded.length ? "partial" : "computed";
  const shocks = [{ index: 0, template: { id: t.id, version: t.version }, parameters: res.params }];
  const inputIds = inputIdsOf(inputs);
  const run = {
    run_id: null, kind: "scenario", contract_version: SHOCKS_CONTRACT_VERSION,
    template: { id: t.id, version: t.version, name: t.name },
    subject: { type: request.subject.type, id: request.subject.id }, as_of: request.as_of, horizon: res.horizon,
    status, shocks, affected_nodes: eff.affected_nodes,
    assumptions: [...res.assumptions, ...debtAssumption(eff.hits), ...edgeAssumptions(eff.affected_nodes)],
    recovery: recoveryOf(res.params),
    inputs: inputIds, results,
    affected: sortRows(eff.hits.map((h) => rowOf(h.leg, { effect: h.effect, ...shockedOf(h) }))),
    excluded, breaches: [], not_modelled: [...t.not_modelled], disclaimer: SCENARIO_DISCLAIMER,
  };
  run.run_id = runId({ shocks, subject: run.subject, as_of: run.as_of, horizon: res.horizon, inputs: inputIds, legs, meta: inputs.asset_meta || {}, ...debtInId(eff.hits) });
  return { ok: true, run };
}

function shockFraction(t, params) {
  if (t.id === "bridge_failure") return params.markdown;
  if (t.id === "price_shock") return params.magnitude;
  return params.discount ?? null;
}
function defaultEffect(t, params) {
  if (t.id === "bridge_failure") return params.mode === "markdown" ? "markdown" : "non_transferable";
  return { issuer_unavailability: "non_redeemable", network_halt: "immobile", price_shock: "price_move", peg_loss: "markdown" }[t.id];
}
function checkHead(request) {
  if (!request?.subject?.type || !request?.subject?.id) return fail("invalid_request", 400, { field: "subject" });
  if (typeof request.as_of !== "string") return fail("invalid_request", 400, { field: "as_of" });
  return { ok: true };
}
function inputIdsOf(inputs) {
  return {
    snapshot_ids: [...(inputs?.snapshot_ids || [])].sort(),
    registry_version: inputs?.registry_version ?? null,
    dependency_view: inputs?.dependency_view?.version ?? null,
  };
}
// Recorded edges are mechanics: their source is the edge's own reference.
function edgeAssumptions(rows) {
  return rows.map((r) => ({ key: `rests_on:${r.node}`, value: `${specName(r.edge)} → ${r.edge.to}`, unit: "recorded edge",
    source: r.edge.source_ref, evidence_locator: r.edge.evidence_locator, class: "mechanics" }));
}
function runId(o) {
  return "scn_" + hex(sha256(new TextEncoder().encode(canonicalJson({ contract_version: SHOCKS_CONTRACT_VERSION, ...o })))).slice(0, 32);
}

/* ---------- composite ---------- */

/**
 * An ordered list of shocks applied to one subject. A leg touched by several
 * shocks is affected once, by the first in order; later shocks that touch it
 * are listed in `also_touched_by` and change nothing. Total exposure is
 * conserved: before = affected + unaffected, after = before + value change.
 *
 * request: { subject, as_of, horizon?, shocks: [{ template_id, template_version, parameters }] }
 * Shocks: the four SHOCK_TEMPLATES and peg_loss@1 (the depeg leg).
 */
export function runComposite(request, inputs) {
  const head = checkHead(request);
  if (!head.ok) return head;
  const list = request.shocks;
  if (!Array.isArray(list) || list.length < 2 || list.length > MAX_COMPOSITE_SHOCKS) {
    return fail("invalid_request", 400, { field: "shocks", reason: `2 to ${MAX_COMPOSITE_SHOCKS} shocks` });
  }
  const lc = checkLegs(inputs?.legs);
  if (!lc.ok) return lc;
  const legs = lc.legs;
  const resolved = [];
  for (const [i, s] of list.entries()) {
    const t = COMPOSABLE.find((x) => x.id === s?.template_id && x.version === s?.template_version);
    if (!t) return fail("unknown_template", 404, { template_id: s?.template_id ?? null, shock: i });
    if (t.status !== "active") return fail("template_version_retired", 409, { shock: i });
    const res = resolve(t, s.parameters, request.horizon);
    if (!res.ok) return { ...res, shock: i };
    resolved.push({ i, t, res });
  }
  const horizon = resolved[0].res.horizon;
  const claimed = new Map();        // legKey -> { hit, by }
  const touched = new Map();        // legKey -> [shock indices after the first]
  const shocks = [];
  const assumptions = [];
  const nodes = [];
  const excluded = new Map();
  for (const { i, t, res } of resolved) {
    const eff = shockEffects(t, res.params, legs, inputs || {});
    const entry = { index: i, template: { id: t.id, version: t.version }, parameters: res.params, recovery: recoveryOf(res.params) };
    if (!eff.ok) {
      if (eff.error !== "template_not_available" && eff.error !== "insufficient_inputs") return { ...eff, shock: i };
      shocks.push({ ...entry, status: eff.error, ...(eff.missing_edge_kind ? { missing_edge_kind: eff.missing_edge_kind } : { missing: eff.missing }) });
      continue;
    }
    let mine = 0, already = 0;
    for (const h of eff.hits) {
      const k = legKey(h.leg);
      if (claimed.has(k)) { already++; touched.set(k, [...(touched.get(k) || []), i]); continue; }
      claimed.set(k, { hit: { ...h, recovery: res.params.recovery }, by: i });
      mine++;
    }
    for (const x of eff.excluded) excluded.set(legKey(x.leg), rowOf(x.leg, { reason: x.reason, shock: i }));
    shocks.push({ ...entry, status: eff.hits.length ? "applied" : "not_applicable", legs_affected: mine, legs_already_affected: already,
      value_change_modelled: shockFraction(t, res.params) != null });
    assumptions.push(...res.assumptions.map((a) => ({ ...a, shock: i })), ...edgeAssumptions(eff.affected_nodes).map((a) => ({ ...a, shock: i })));
    nodes.push(...eff.affected_nodes.map((r) => ({ ...r, shock: i })));
  }
  const total = D.sum(legs.filter(inDenominator).map((l) => l.value));
  const entries = [...claimed.entries()].sort((a, b) => cmpStr(a[0], b[0]));
  const affected = D.sum(entries.map(([, c]) => c.hit.leg.value));
  const unaffected = D.sub(total, affected);
  const moved = entries.filter(([, c]) => c.hit.fraction != null);
  const change = sumRange(moved.map(([, c]) => legChangeRange(c.hit, c.hit.recovery)));
  const notMoved = D.sum(entries.filter(([, c]) => c.hit.fraction == null).map(([, c]) => c.hit.leg.value));
  const perShock = shocks.map((s) => {
    const mineMoved = moved.filter(([, c]) => c.by === s.index).map(([, c]) => legChangeRange(c.hit, c.hit.recovery));
    return { ...s, value_change: mineMoved.length ? sumRange(mineMoved).value : s.status === "applied" && s.value_change_modelled ? "0" : null };
  });
  const basis = "each shock's stated parameter range, applied to the legs it affects";
  const results = [
    exact("total_exposure_before", "USD", total),
    exact("affected_exposure", "USD", affected),
    exact("unaffected_exposure", "USD", unaffected),
    exact("affected_without_value_change", "USD", notMoved),
    ranged("value_change", "USD", change, basis),
    ranged("total_exposure_after", "USD", addRange(total, change), basis),
  ];
  const applied = shocks.filter((s) => s.status === "applied").length;
  const status = applied === 0 ? "not_applicable" : applied < shocks.length || excluded.size ? "partially_applicable" : "computed";
  const attribution = entries.map(([k, c]) => rowOf(c.hit.leg, { effect: c.hit.effect, ...shockedOf(c.hit), affected_by: c.by, also_touched_by: touched.get(k) || [] }));
  const inputIds = inputIdsOf(inputs);
  const subject = { type: request.subject.type, id: request.subject.id };
  const run = {
    run_id: null, kind: "scenario", composite: true, contract_version: SHOCKS_CONTRACT_VERSION,
    subject, as_of: request.as_of, horizon, status, shocks: perShock,
    affected_nodes: nodes, assumptions: [...assumptions, ...debtAssumption(entries.map(([, c]) => c.hit))],
    inputs: inputIds, results,
    conservation: { total_before: total, affected, unaffected, holds: D.cmp(D.add(affected, unaffected), total) === 0 },
    attribution, excluded: sortRows([...excluded.values()]), breaches: [],
    not_modelled: [...new Set([...resolved.flatMap(({ t }) => t.not_modelled),
      "interaction between shocks: a leg touched by several shocks is affected once, by the first in order"])],
    disclaimer: SCENARIO_DISCLAIMER,
  };
  run.run_id = runId({ composite: true, shocks: resolved.map(({ t, res }) => ({ template: { id: t.id, version: t.version }, parameters: res.params })),
    subject, as_of: request.as_of, horizon, inputs: inputIds, legs, meta: inputs.asset_meta || {}, ...debtInId(entries.map(([, c]) => c.hit)) });
  return { ok: true, run };
}

/* ---------- breach search ---------- */

const COMPARATORS = { lt: (c) => c < 0, lte: (c) => c <= 0, gt: (c) => c > 0, gte: (c) => c >= 0 };

/** Evaluations a search may take: 2 end points + halvings until the bracket is within tolerance. */
export function evaluationBound(min, max, tolerance) {
  let w = D.sub(max, min);
  let k = 0;
  while (D.cmp(w, tolerance) > 0) { w = D.mul(w, "0.5"); k++; }
  return 2 + k;
}

/**
 * The smallest value of one numeric parameter, within its published bounds,
 * at which a named threshold is breached; or "not breached within bounds".
 * Deterministic bisection on exact decimals. A property of the scenario under
 * its stated assumptions, not a likelihood.
 *
 * search: { parameter, metric, comparator: lt|lte|gt|gte, limit, tolerance, max_evaluations? = 64 }
 * The breach is `metric comparator limit`. Refused (status search_refused) when
 * the parameter is not declared monotone for the metric, the bounds are not
 * published, or the tolerance would need more evaluations than allowed.
 */
export function breachSearch(request, inputs, search) {
  const key = `${request?.template_id}@${request?.template_version}`;
  const shock = SHOCK_TEMPLATES.find((x) => x.id === request?.template_id && x.version === request?.template_version);
  const base = TEMPLATES.find((x) => x.id === request?.template_id && x.version === request?.template_version);
  const t = shock || base;
  if (!t) return fail("unknown_template", 404, { template_id: request?.template_id ?? null });
  const { parameter, metric, comparator, limit, tolerance } = search || {};
  const maxEval = search?.max_evaluations ?? 64;
  if (!COMPARATORS[comparator] || !D.isDecimal(limit) || !D.isDecimal(tolerance) || D.cmp(tolerance, "0") <= 0 || typeof metric !== "string") {
    return fail("invalid_request", 400, { field: "breach_search" });
  }
  const p = t.parameters.find((x) => x.key === parameter && x.kind === "decimal");
  const head = { template: { id: t.id, version: t.version }, parameter, metric, comparator, limit, tolerance,
    note: "the smallest stated parameter value that breaches the threshold under this scenario's assumptions; not a likelihood",
    disclaimer: SCENARIO_DISCLAIMER };
  const refuse = (reason) => ({ ok: true, search: { ...head, status: "search_refused", reason, evaluations: 0 } });
  if (!p || !D.isDecimal(p.min ?? "") || !D.isDecimal(p.max ?? "")) return refuse("parameter_has_no_published_bounds");
  const monotone = shock ? p.monotone_metrics : BREACH_MONOTONE[key]?.[parameter];
  const isMono = (monotone || []).some((m) => (m.endsWith(":") ? metric.startsWith(m) : m === metric));
  if (!isMono) return refuse("parameter_not_monotone");
  const bound = evaluationBound(p.min, p.max, tolerance);
  if (bound > maxEval) return { ok: true, search: { ...head, status: "search_refused", reason: "tolerance_too_fine", evaluation_bound: bound, evaluations: 0 } };

  let evaluations = 0;
  const at = (v) => {
    evaluations++;
    const req = { ...request, parameters: { ...(request.parameters || {}), [parameter]: { value: v, low: v, high: v } } };
    const r = shock ? runShockScenario(req, inputs) : runScenario(req, inputs);
    if (!r.ok) return { error: r };
    const m = r.run.results.find((x) => x.metric === metric);
    if (!m || m.value == null) return { missing: true };
    return { breached: COMPARATORS[comparator](D.cmp(m.value, limit)), value: m.value };
  };
  // Every finished search states the parameter bounds it searched (#519).
  const done = (o) => ({ ok: true, search: { ...head, bounds: [p.min, p.max], ...o, evaluations, evaluation_bound: bound } });
  const lo0 = at(p.min);
  if (lo0.error) return lo0.error;
  if (lo0.missing) return done({ status: "search_refused", reason: "metric_not_available" });
  if (lo0.breached) return done({ status: "breach_found", value: D.normalize(p.min), bracket: { not_breached: null, breached: D.normalize(p.min) }, metric_value: lo0.value });
  const hi0 = at(p.max);
  if (hi0.error) return hi0.error;
  if (hi0.missing) return done({ status: "search_refused", reason: "metric_not_available" });
  if (!hi0.breached) return done({ status: "not_breached_within_bounds", bounds: [p.min, p.max] });
  let lo = D.normalize(p.min), hi = D.normalize(p.max), hiValue = hi0.value;
  while (D.cmp(D.sub(hi, lo), tolerance) > 0) {
    const mid = D.mul(D.add(lo, hi), "0.5");
    const r = at(mid);
    if (r.error) return r.error;
    if (r.missing) return done({ status: "search_refused", reason: "metric_not_available" });
    if (r.breached) { hi = mid; hiValue = r.value; } else lo = mid;
  }
  return done({ status: "breach_found", value: hi, bracket: { not_breached: lo, breached: hi }, metric_value: hiValue });
}

/* ---------- assumptions page (#220) ---------- */

/** Markdown assumptions page for one template version, generated from the data the engine reads. */
export function assumptionsPage(t) {
  const specs = Array.isArray(t.requires_edge) ? t.requires_edge.map(specName)
    : Object.entries(t.requires_edge).map(([role, list]) => `${role}: ${list.map(specName).join(" or ")}`);
  const fmt = (p) => {
    if (p.kind === "id") return `canonical id starting \`${p.prefix}\``;
    if (p.kind === "enum") return p.values.map((v) => `\`${v}\``).join(", ");
    if (p.kind === "list") return p.prefix ? `list of ids starting \`${p.prefix}\`` : "list of names";
    return `${p.min} to ${p.max}; ${p.default != null ? `default ${p.default}` : "no default: stated by the request"}`;
  };
  const req = (p) => (p.required_when ? `when ${Object.entries(p.required_when).map(([k, v]) => `${k} = ${v}`).join(", ")}` : p.optional ? "no" : "yes");
  return [
    `## ${t.name} (\`${t.id}@${t.version}\`)`,
    "",
    t.description,
    "",
    `- Horizon: ${t.horizon.min} to ${t.horizon.max} ${t.horizon.unit} (default ${t.horizon.default}).`,
    `- Affected holdings are read from recorded edges: ${specs.length ? specs.map((s) => `\`${s}\``).join(", ") : "none (classes and assets are named by the request)"}.`,
    "- Recovery: none assumed unless the request states `recovery`.",
    "",
    "| Parameter | Class | Unit | Values or bounds | Required |",
    "|---|---|---|---|---|",
    ...t.parameters.map((p) => `| \`${p.key}\` | ${p.class} | ${p.unit} | ${fmt(p)} | ${req(p)} |`),
    "",
    "Not modelled:",
    ...t.not_modelled.map((x) => `- ${x}`),
    "",
  ].join("\n");
}

export function assumptionsDocument(templates = SHOCK_TEMPLATES) {
  return [
    "# Stress-lab assumptions: dependency and price-shock templates",
    "",
    "<!-- Generated by assumptionsDocument() in worker/lib/scenario-shocks.js. Do not edit by hand: test/scenarios.mjs compares this file with the generator. -->",
    "",
    `Contract ${SHOCKS_CONTRACT_VERSION}. ${SCENARIO_DISCLAIMER} No shock size is set by a template: every size is stated by the request until #113 publishes values. "Mechanics" are read from recorded evidence or name what is shocked; "behaviour" is a stated size with its source.`,
    "",
    ...templates.filter((t) => t.status === "active").map(assumptionsPage),
  ].join("\n");
}
