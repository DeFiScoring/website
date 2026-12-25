/* Reserve liquidity ladder and redemption-run scenario (#515). Pure; exact
 * decimals; no I/O, no route. Spec: docs/models/classes/stablecoin/reserve-ladder.md.
 *
 * - assessLadder(): reserve composition disclosed by tier of time-to-cash,
 *   each tier amount tied to a dated evidence item. States: assessed,
 *   partial (tiers sum below the reported reserves; the gap is shown),
 *   stale, insufficient (no tiered disclosure), conflicting.
 * - runRedemption(): a per-period what-if under stated demand, haircuts,
 *   settlement delays and an optional gate or custodian outage. It reports
 *   redemptions met, tiers drawn, remaining reserves by tier and the first
 *   period, if any, in which demand exceeds the cash available.
 *
 * Reserve coverage is reported separately from the secondary-market discount
 * (a #189 peg feature); neither is inferred from the other. No likelihood of a
 * run is given (#249). Haircuts and delays always name their source.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";
import { SCENARIO_DISCLAIMER, canonicalJson } from "./scenarios.js";

export const LADDER_TIERS_VERSION = "reserve-ladder-tiers@1";
/** Tier definitions (versioned): stated time-to-cash, in days. */
export const LADDER_TIERS = Object.freeze([
  { key: "t0_same_day", label: "cash and same-day deposits", max_days: 0 },
  { key: "t1_week", label: "convertible within 7 days", max_days: 7 },
  { key: "t2_month", label: "convertible within 30 days", max_days: 30 },
  { key: "t3_longer", label: "longer than 30 days", max_days: null },
]);
const TIER_KEYS = LADDER_TIERS.map((t) => t.key);

const PROVISIONAL = "template:provisional (until baseline measurement, #113)";
export const REDEMPTION_RUN_TEMPLATE = Object.freeze({
  id: "redemption_run", version: 2, name: "Stablecoin redemption run", status: "draft",
  applies_to: ["fiat_backed"],
  period: "1 day",
  parameters: [
    { key: "demand_fraction", unit: "fraction of outstanding supply per period", bounds: ["0", "1"], default: { value: "0.05", low: "0.02", high: "0.1" }, source: PROVISIONAL },
    { key: "horizon_periods", unit: "periods", bounds: ["1", "90"], default: { value: "10" }, source: PROVISIONAL },
    { key: "haircuts", unit: "fraction of tier amount, per tier", default: { t0_same_day: "0", t1_week: "0.01", t2_month: "0.03", t3_longer: "0.1" }, source: PROVISIONAL },
    { key: "settlement_delay", unit: "periods before a tier can pay out, per tier", default: { t0_same_day: "0", t1_week: "1", t2_month: "5", t3_longer: "30" }, source: PROVISIONAL },
    { key: "gate_from_period", unit: "period (1-based); redemptions stop from it", default: null, source: "request only" },
    { key: "custodian_unavailable", unit: "tiers held by an unavailable custodian", default: [], source: "request only" },
  ],
  not_modelled: ["legal enforceability of redemption claims", "issuer discretion", "contagion between issuers", "behavioural feedback between redemptions and demand"],
});

const ms = (t) => Date.parse(t);
const DAY = 86400000;

/**
 * disclosures: [{ source, reported_reserves: { amount, evidence }, tiers: [{ tier, amount, evidence: { id, source_document, as_of, attestor } }] }]
 * opts: { as_of, max_age_days } (max_age_days is the #189 evidence limit; unset withholds).
 */
export function assessLadder(disclosures, { as_of, max_age_days } = {}) {
  const T = ms(as_of);
  if (!Number.isFinite(max_age_days)) return { state: "withheld", reason: "parameters_unset", tiers_version: LADDER_TIERS_VERSION };
  const visible = (disclosures || []).map((d) => ({ ...d, tiers: (d.tiers || []).filter((t) => t.evidence && ms(t.evidence.as_of) <= T) }))
    .filter((d) => d.tiers.length);
  if (!visible.length) return { state: "insufficient", reason: "no_tiered_disclosure", tiers_version: LADDER_TIERS_VERSION };
  const unknown = visible.flatMap((d) => d.tiers.filter((t) => !TIER_KEYS.includes(t.tier)).map((t) => t.tier));
  if (unknown.length) return { state: "insufficient", reason: "tier_not_in_definitions", tiers: unknown, tiers_version: LADDER_TIERS_VERSION };
  const unevidenced = visible.flatMap((d) => d.tiers.filter((t) => !(t.evidence.id && t.evidence.source_document && t.evidence.attestor)).map((t) => t.tier));
  if (unevidenced.length) return { state: "insufficient", reason: "tier_amount_without_evidence_item", tiers: unevidenced, tiers_version: LADDER_TIERS_VERSION };
  // Latest disclosure date; two sources disagreeing on a tier at that date conflict, in any order.
  const latestAt = Math.max(...visible.flatMap((d) => d.tiers.map((t) => ms(t.evidence.as_of))));
  const at = visible.map((d) => ({ ...d, tiers: d.tiers.filter((t) => ms(t.evidence.as_of) === latestAt) })).filter((d) => d.tiers.length);
  const badAmount = (x) => !D.isDecimal(x) || D.cmp(x, "0") < 0;
  const unusable = at.flatMap((d) => d.tiers.filter((t) => badAmount(t.amount)).map((t) => t.tier));
  if (unusable.length) return { state: "insufficient", reason: "tier_amount_invalid", tiers: unusable, tiers_version: LADDER_TIERS_VERSION };
  // A reported total whose own evidence is dated after the evaluation time is invisible too.
  const totals = at.map((d) => d.reported_reserves).filter((r) => r && r.amount != null && !(ms(r.evidence?.as_of) > T));
  if (totals.some((r) => badAmount(r.amount))) return { state: "insufficient", reason: "reported_reserves_invalid", tiers_version: LADDER_TIERS_VERSION };
  const byTier = new Map();
  for (const d of at) for (const t of d.tiers) {
    if (!byTier.has(t.tier)) byTier.set(t.tier, new Map());
    // Equal amounts agree; the lowest evidence id stands for them, whatever the order.
    const seen = byTier.get(t.tier), key = D.normalize(t.amount);
    if (!seen.has(key) || t.evidence.id < seen.get(key).evidence.id) seen.set(key, t);
  }
  const conflicts = [...byTier].filter(([, vals]) => vals.size > 1).map(([tier, vals]) => ({ tier, amounts: [...vals.keys()].sort() }));
  if (conflicts.length) return { state: "conflicting", conflicts: conflicts.sort((a, b) => (a.tier < b.tier ? -1 : 1)), tiers_version: LADDER_TIERS_VERSION };
  const reportedAmounts = [...new Set(totals.map((r) => D.normalize(r.amount)))].sort();
  if (reportedAmounts.length > 1) return { state: "conflicting", conflicts: [{ tier: null, field: "reported_reserves", amounts: reportedAmounts }], tiers_version: LADDER_TIERS_VERSION };
  const tiers = TIER_KEYS.filter((k) => byTier.has(k)).map((k) => {
    const t = [...byTier.get(k).values()][0];
    return { tier: k, amount: D.normalize(t.amount), evidence: { ...t.evidence } };
  });
  const age = (T - latestAt) / DAY;
  const evidence_as_of = new Date(latestAt).toISOString();
  if (age > max_age_days) return { state: "stale", reason: "attestation_past_evidence_limit", evidence_as_of, age_days: +age.toFixed(3), tiers, tiers_version: LADDER_TIERS_VERSION };
  const sum = D.sum(tiers.map((t) => t.amount));
  const reported = totals[0];
  const base = { tiers, tiers_sum: sum, evidence_as_of, tiers_version: LADDER_TIERS_VERSION };
  if (reported && D.cmp(sum, reported.amount) < 0) {
    return { ...base, state: "partial", reported_reserves: D.normalize(reported.amount), gap: D.sub(reported.amount, sum), gap_reason: "tiers_sum_below_reported_reserves" };
  }
  return { ...base, state: "assessed", reported_reserves: reported ? D.normalize(reported.amount) : null };
}

function param(request, key) {
  const p = REDEMPTION_RUN_TEMPLATE.parameters.find((x) => x.key === key);
  const given = request.parameters?.[key];
  return given === undefined ? { value: p.default, source: p.source } : { value: given, source: "request" };
}
const asRange = (v) => (typeof v === "string" ? { value: v } : v);
const isFraction = (x) => D.isDecimal(x) && D.cmp(x, "0") >= 0 && D.cmp(x, "1") <= 0;
const isWhole = (x, low, high = Number.MAX_SAFE_INTEGER) => (typeof x === "number" || typeof x === "string") && /^\d+$/.test(String(x)) && Number(x) >= low && Number(x) <= high;

/** The first parameter outside its stated bounds, or null. A request value is never clamped or ignored. */
function invalidParameter(given = {}) {
  const known = REDEMPTION_RUN_TEMPLATE.parameters;
  const extra = Object.keys(given).find((k) => !known.some((p) => p.key === k));
  if (extra) return { field: extra, reason: "unknown parameter" };
  if (given.demand_fraction !== undefined) {
    const d = asRange(given.demand_fraction);
    if (!isFraction(d?.value)) return { field: "demand_fraction", reason: "must be a decimal string from 0 to 1" };
    if ((d.low == null) !== (d.high == null)) return { field: "demand_fraction", reason: "a range needs both low and high" };
    if (d.low != null && !(isFraction(d.low) && isFraction(d.high) && D.cmp(d.low, d.value) <= 0 && D.cmp(d.value, d.high) <= 0)) return { field: "demand_fraction", reason: "a range must satisfy 0 <= low <= value <= high <= 1" };
  }
  if (given.horizon_periods !== undefined) {
    const [low, high] = known.find((p) => p.key === "horizon_periods").bounds.map(Number);
    const h = given.horizon_periods;
    if (!isWhole(h !== null && typeof h === "object" ? h.value : h, low, high)) return { field: "horizon_periods", reason: `must be a whole number from ${low} to ${high}` };
  }
  for (const [key, ok, reason] of [["haircuts", isFraction, "must be a decimal string from 0 to 1"], ["settlement_delay", (x) => isWhole(x, 0), "must be a whole number of periods, 0 or more"]]) {
    if (given[key] === undefined) continue;
    if (given[key] === null || typeof given[key] !== "object" || Array.isArray(given[key])) return { field: key, reason: "must be an object keyed by tier" };
    for (const [tier, x] of Object.entries(given[key])) {
      if (!TIER_KEYS.includes(tier)) return { field: `${key}.${tier}`, reason: "tier is not in the definitions" };
      if (!ok(x)) return { field: `${key}.${tier}`, reason };
    }
  }
  if (given.gate_from_period != null && !isWhole(given.gate_from_period, 1)) return { field: "gate_from_period", reason: "must be a whole number, 1 or more" };
  const un = given.custodian_unavailable;
  if (un != null && !(Array.isArray(un) && un.every((t) => TIER_KEYS.includes(t)))) return { field: "custodian_unavailable", reason: "must list tiers in the definitions" };
  return null;
}

function simulate({ supply, demand, horizon, ladder, haircuts, delays, gateFrom, unavailable }) {
  // Liquid value of each tier = amount × (1 − haircut); drawn shortest tier first.
  const liquid = Object.fromEntries(ladder.tiers.map((t) => [t.tier, unavailable.includes(t.tier) ? "0" : D.mul(t.amount, D.sub("1", haircuts[t.tier]))]));
  let outstanding = supply, queue = "0", firstShortfall = null;
  const periods = [];
  for (let p = 1; p <= horizon; p++) {
    const gated = gateFrom != null && p >= gateFrom;
    // A claim already in the queue is not made again: new demand can only come
    // from the supply that has not asked yet.
    const newDemand = D.min(D.round(D.mul(outstanding, demand), 6), D.sub(outstanding, queue));
    const due = D.add(queue, newDemand);
    const drawn = {};
    let met = "0";
    if (!gated) {
      let need = due;
      for (const k of TIER_KEYS) {
        if (!(k in liquid) || D.cmp(need, "0") <= 0) continue;
        if (D.cmp(delays[k], String(p - 1)) > 0) continue; // not yet convertible
        const take = D.min(need, liquid[k]);
        if (D.cmp(take, "0") > 0) { drawn[k] = take; liquid[k] = D.sub(liquid[k], take); need = D.sub(need, take); met = D.add(met, take); }
      }
    }
    const unmet = D.sub(due, met);
    if (!gated && D.cmp(unmet, "0") > 0 && firstShortfall == null) firstShortfall = p;
    outstanding = D.sub(outstanding, met);
    queue = unmet;
    periods.push({ period: p, new_demand: newDemand, due, met, unmet, gated, tiers_drawn: drawn, remaining_liquid: { ...liquid } });
  }
  return { periods, first_shortfall_period: firstShortfall };
}

/**
 * request: { subject: { id, peer_group }, as_of, supply, parameters?: {...} }
 * ladder: the output of assessLadder().
 */
export function runRedemption(request, ladder) {
  const t = REDEMPTION_RUN_TEMPLATE;
  const head = { template: { id: t.id, version: t.version, tiers_version: LADDER_TIERS_VERSION }, subject: { ...request.subject }, as_of: request.as_of, disclaimer: SCENARIO_DISCLAIMER, not_modelled: [...t.not_modelled] };
  if (!t.applies_to.includes(request.subject?.peer_group)) return { ...head, state: "not_applicable", reason: `peer group ${request.subject?.peer_group ?? "unknown"} is not run against an off-chain reserve ladder (#189)` };
  if (!["assessed", "partial"].includes(ladder?.state)) return { ...head, state: "withheld", reason: `ladder_${ladder?.state ?? "missing"}`, ladder_reason: ladder?.reason ?? null };
  if (!D.isDecimal(String(request.supply ?? "")) || D.cmp(request.supply, "0") <= 0) return { ...head, state: "invalid_request", reason: "supply must be a positive decimal string" };

  if (!Number.isFinite(ms(request.as_of))) return { ...head, state: "invalid_request", field: "as_of", reason: "as_of must be a date-time" };
  if (ms(ladder.evidence_as_of) > ms(request.as_of)) return { ...head, state: "withheld", reason: "ladder_evidence_after_as_of", ladder_reason: null };
  const invalid = invalidParameter(request.parameters ?? undefined);
  if (invalid) return { ...head, state: "invalid_request", ...invalid };

  const demandP = param(request, "demand_fraction"), horizonP = param(request, "horizon_periods");
  const hcP = param(request, "haircuts"), delP = param(request, "settlement_delay");
  const gateP = param(request, "gate_from_period"), unP = param(request, "custodian_unavailable");
  const demand = asRange(demandP.value), horizon = Number(horizonP.value?.value ?? horizonP.value);
  const haircuts = { ...REDEMPTION_RUN_TEMPLATE.parameters.find((x) => x.key === "haircuts").default, ...(request.parameters?.haircuts || {}) };
  const delays = { ...REDEMPTION_RUN_TEMPLATE.parameters.find((x) => x.key === "settlement_delay").default, ...(request.parameters?.settlement_delay || {}) };
  const srcOf = (key, tier) => (request.parameters?.[key]?.[tier] !== undefined ? "request" : PROVISIONAL);
  const assumptions = [
    { key: "demand_fraction", ...demand, unit: "fraction of outstanding supply per period", source: demandP.source },
    { key: "horizon_periods", value: String(horizon), unit: `periods of ${t.period}`, source: horizonP.source },
    ...ladder.tiers.map((x) => ({ key: `haircut.${x.tier}`, value: haircuts[x.tier], unit: "fraction", source: srcOf("haircuts", x.tier) })),
    ...ladder.tiers.map((x) => ({ key: `settlement_delay.${x.tier}`, value: String(delays[x.tier]), unit: "periods", source: srcOf("settlement_delay", x.tier) })),
    { key: "gate_from_period", value: gateP.value == null ? null : String(gateP.value), source: gateP.source },
    { key: "custodian_unavailable", value: [...(unP.value || [])], source: unP.source },
    ...ladder.tiers.map((x) => ({ key: `tier_amount.${x.tier}`, value: x.amount, unit: "USD", source: `evidence item ${x.evidence.id}` })),
  ];
  const common = { supply: request.supply, horizon, ladder, haircuts, delays: Object.fromEntries(Object.entries(delays).map(([k, v]) => [k, String(v)])), gateFrom: gateP.value == null ? null : Number(gateP.value), unavailable: unP.value || [] };
  const central = simulate({ ...common, demand: demand.value });
  const hasRange = demand.low != null && demand.high != null;
  const lowRun = hasRange ? simulate({ ...common, demand: demand.low }) : null;
  const highRun = hasRange ? simulate({ ...common, demand: demand.high }) : null;
  const liquidStart = D.sum(ladder.tiers.map((x) => (common.unavailable.includes(x.tier) ? "0" : D.mul(x.amount, D.sub("1", haircuts[x.tier])))));
  const run = {
    ...head,
    state: ladder.state === "partial" ? "complete_on_partial_ladder" : "complete",
    ladder: { state: ladder.state, evidence_as_of: ladder.evidence_as_of, gap: ladder.gap ?? null },
    assumptions,
    periods: central.periods,
    first_shortfall_period: hasRange
      ? { value: central.first_shortfall_period, earliest: highRun.first_shortfall_period, latest: lowRun.first_shortfall_period, range_basis: `demand ${demand.low}–${demand.high} (stated parameter range)` }
      : { value: central.first_shortfall_period, range: "range not available", reason: "demand_fraction has no stated range" },
    reserve_coverage: { metric: "liquid_reserves_after_haircuts_over_supply", value: D.div(liquidStart, request.supply, 12), unit: "fraction", basis: "disclosed tiers only" },
    market_discount: { status: "not_inferred", note: "the secondary-market discount is a separate peg feature (#189) and is neither derived from nor used in this run" },
  };
  run.inputs = { ladder_evidence: ladder.tiers.map((x) => x.evidence.id).sort(), tiers_version: LADDER_TIERS_VERSION };
  run.run_id = "rrn_" + Array.from(sha256(new TextEncoder().encode(canonicalJson({ t: run.template, s: run.subject, a: run.as_of, as: assumptions, supply: request.supply })))).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return run;
}

/** A stored run stays readable after its template is retired: it carries every assumption it used. */
export function describeRun(run, templates = [REDEMPTION_RUN_TEMPLATE]) {
  const t = templates.find((x) => x.id === run.template?.id && x.version === run.template?.version);
  return { run_id: run.run_id, template: run.template, template_status: t ? t.status : "retired_or_unknown", readable: Array.isArray(run.assumptions) && Array.isArray(run.periods) };
}
