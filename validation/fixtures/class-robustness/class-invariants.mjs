// #250 invariant families run against the six class evaluators (#621 follow-up).
// Contract: docs/models/stability.md (Families; Class evaluators).
//
// The checkers in validation/lib/invariants.js take a model with the #250
// interface: model(inputs, ctx) -> { status, severity, band, reasons, coverage,
// quarantined, presentation }, where `inputs` are #119 value objects. A class
// evaluator takes a dossier instead. `classModel(spec)` is the bridge: it puts
// each observed #119 input back into its dossier field, runs the library's own
// evaluate*() and toDecideInput(), then decide() (#178) with the fixture's
// DECIDE_PARAMS, and reads the #250 fields off the result:
//
//   status      "rated" when decide() rates, else "abstained" (decide() gives no
//               overall rating for partially_assessed, withheld or excluded).
//   severity    decide().overall.severity, null unless rated.
//   reasons     decide() reasons, the evaluation's own reason, and
//               "<dimension>:<state>" for every applicable dimension that is not
//               assessed. Inputs are named by the dimension they feed, so a
//               reason names the input exactly when the library marked that
//               dimension (and not another) unusable.
//   coverage    share of applicable required dimensions that decide() assessed.
//   quarantined inputs whose dimension decide() reports as stale.
//
// Adapter policy (fixture code, not library behaviour):
//   - Only status "observed" with a value fills a field. Every other #119
//     status (unavailable, conflicting, partial) leaves the field absent: class
//     dossiers have no slot for a provider status or a partial delivery, and an
//     ingest that cannot vouch for a value must not hand one on.
//   - The display currency is modelled as the unit in which every
//     currency-valued input and parameter is expressed: ctx.fx re-denominates
//     all of them together (spec.denominate). A rating that moved would mean
//     the library reads some currency figure against a fixed one. Display-only
//     figures (market capitalization, RWA size) go to `presentation`.
//
// SYNTHETIC DATA ONLY: every dossier comes from test/fixtures/class-*/. Nothing
// here is a rating of a real asset.
import { decide } from "../../../worker/lib/asset-bands.js";
import { checkCurrencyInvariance, checkOutageFamily, checkStaleQuarantine } from "../../lib/invariants.js";

/** Symbol-keyed so Object.keys(inputs) never lists it; spreads keep it. Carries a cohort member's own dossier. */
export const SKELETON = Symbol("class-dossier-skeleton");
const DAY = 86400000;
const plusMs = (iso, n) => new Date(Date.parse(iso) + n).toISOString();
const GATE = { gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 };
export const DISPLAYS = [
  { display_currency: "USD", fx: 1 }, { display_currency: "EUR", fx: 0.92 },
  { display_currency: "JPY", fx: 151.3 }, { display_currency: "CHF", fx: 0.88 },
];

const fieldIO = (field, { as_of = (v) => v?.as_of, source = (v) => v?.source } = {}) => ({
  get: (d) => d[field], set: (d, v) => ({ ...d, [field]: v }), clear: (d) => { const c = { ...d }; delete c[field]; return c; }, as_of, source,
});

/** #119 value objects for a dossier, one per spec input. */
export function inputsOf(spec, d = spec.base) {
  const out = {};
  for (const [name, io] of Object.entries(spec.inputs)) {
    const v = io.get(d);
    out[name] = { status: "observed", value: v, as_of: io.as_of(v, d), source: io.source(v, d) ?? "fixture" };
  }
  return out;
}
const skeletonOf = (spec, d) => Object.values(spec.inputs).reduce((x, io) => io.clear(x), d);

/** The #250 model view of one class evaluator. */
export function classModel(spec) {
  const skeleton = skeletonOf(spec, spec.base);
  return function model(inputs, ctx = {}) {
    const now = ctx.now ?? spec.as_of;
    const fx = ctx.fx ?? 1;
    let d = inputs[SKELETON] ?? skeleton;
    for (const [name, io] of Object.entries(spec.inputs)) {
      const v = inputs[name];
      if (v && v.status === "observed" && v.value != null) d = io.set(d, v.value);
    }
    const { dossier, P } = spec.denominate ? spec.denominate(d, fx) : { dossier: d, P: undefined };
    const ev = spec.evaluate(dossier, now, P);
    const inp = spec.toDecideInput(ev, now);
    const dec = inp ? decide(inp, spec.decideParams(ev)) : null;
    const applicable = spec.required(ev).filter((k) => !(ev.dimensions || []).some((x) => x.key === k && x.state === "not_applicable"));
    const shown = dec?.dimensions || [];
    const coverage = applicable.length ? shown.filter((x) => applicable.includes(x.key) && x.state === "assessed").length / applicable.length : 0;
    const dimToInput = Object.fromEntries(Object.entries(spec.inputs).map(([n, io]) => [io.dim ?? n, n]));
    // decide() lists dimensions only while one is assessed; past that, classify the evaluation's dimensions by decide()'s own age rule.
    const maxAge = (spec.decideParams(ev).onboarding?.max_input_age_days ?? Infinity) * DAY;
    const staleDims = shown.length ? shown.filter((x) => x.state === "stale")
      : (inp ? ev.dimensions : []).filter((x) => x.state === "stale" || (x.state === "assessed" && x.as_of && Date.parse(now) - Date.parse(x.as_of) > maxAge));
    const quarantined = staleDims.filter((x) => dimToInput[x.key]).map((x) => dimToInput[x.key]);
    const reasons = [...(dec?.reasons || []), ...(ev.reason ? [`${ev.subject_state}:${ev.reason}`] : []),
      ...(ev.dimensions || []).filter((x) => x.state !== "assessed" && x.state !== "not_applicable").map((x) => `${x.key}:${x.state}`)];
    const rated = dec?.state === "rated";
    return {
      status: rated ? "rated" : "abstained", severity: rated ? dec.overall.severity : null, band: rated ? dec.overall.band : null,
      reasons, coverage, quarantined,
      presentation: { currency: ctx.display_currency ?? "USD", ...(spec.presentation ? spec.presentation(dossier, ev) : {}) },
    };
  };
}

/**
 * Run the three families for one spec. Returns raw checker results plus the
 * preconditions the test asserts; nothing here decides pass or fail.
 */
export function runFamilies(spec) {
  const model = classModel(spec);
  const inputs = inputsOf(spec);
  const base = model(inputs);
  const cohort = Object.fromEntries((spec.cohort || []).map(([id, d]) => [id, { ...inputsOf(spec, d), [SKELETON]: skeletonOf(spec, d) }]));
  const currency = checkCurrencyInvariance(model, inputs, DISPLAYS, { now: spec.as_of, cohort: Object.keys(cohort).length ? cohort : null });
  const outage = checkOutageFamily(model, inputs, {});
  // Clock: each budgeted input at exactly its budget (still fresh) and 1 ms past it, up to clock_end.
  const end = spec.clock_end ? Date.parse(spec.clock_end) : Infinity;
  const marks = new Set([Date.parse(spec.as_of)]);
  for (const [name, b] of Object.entries(spec.budgets)) {
    if (b == null) continue;
    const t = Date.parse(inputs[name].as_of) + b;
    for (const x of [t, t + 1]) if (x >= Date.parse(spec.as_of) && x <= end) marks.add(x);
  }
  if (Number.isFinite(end)) marks.add(end);
  const clock = [...marks].sort((a, b) => a - b).map((x) => new Date(x).toISOString());
  const stale = checkStaleQuarantine(model, inputs, spec.budgets, clock, { coverage_floor: 1 });
  // Optional dimensions are not inputs of the outage family: decide() rates without them by design. What must hold instead is
  // that an absent optional field leaves its dimension out, never filled with a default severity.
    const optional = (spec.optional || []).map((o) => {
    const without = { ...skeletonOf(spec, spec.base) }; delete without[o.field];
    const dossier = { ...spec.base }; delete dossier[o.field];
    const ev = spec.evaluate(dossier, spec.as_of);
    return { ...o, result: model({ ...inputs, [SKELETON]: without }), dims: ev.dimensions.map((x) => x.key), dimension: ev.dimensions.find((x) => x.key === o.name) || null };
  });
  // Required dimensions that apply to this subject (a derivative's matrix marks some not_applicable).
  const ev = spec.evaluate(spec.base, spec.as_of);
  const applicable = spec.required(ev).filter((k) => !(ev.dimensions || []).some((x) => x.key === k && x.state === "not_applicable"));
  return { model, inputs, base, currency, outage, stale, clock, optional, applicable };
}

// ── specs ─────────────────────────────────────────────────────────────────────
// Budgets are the effective freshness limit of each input as the library and
// decide() apply it together: the library's own max age for the field and, where
// the dimension is dated at the field's as_of, decide()'s max_input_age_days.

const scaleSteps = (L, k) => L && { ...L, steps: L.steps.map((s) => ({ ...s, notional: s.notional * k })) };

export function nativeSpec(m, fx) {
  const P = fx.FIXTURE_PARAMS, A = fx.AS_OF, maxIn = fx.DECIDE_PARAMS.onboarding.max_input_age_days * DAY;
  const oldest = (c) => (c && c.observations ? [...c.observations, c.clients].map((o) => o?.as_of).filter(Boolean).sort()[0] : undefined);
  return {
    name: "class-native", as_of: A, base: fx.pos("ast_native_inv"),
    inputs: {
      consensus_finality: fieldIO("consensus"),
      concentration: fieldIO("concentration", { as_of: oldest, source: (c) => c?.observations?.[0]?.source }),
      liveness: fieldIO("liveness", { as_of: (v) => v?.reviewed_as_of }),
      custody: fieldIO("custody"),
      market_liquidity: fieldIO("liquidity"),
    },
    budgets: { consensus_finality: Math.min(P.consensus.max_age_days * DAY, maxIn), concentration: Math.min(P.concentration.max_age_days * DAY, maxIn),
      liveness: P.liveness.review_max_age_days * DAY /* dimension dated at review; review limit < decide limit */, custody: Math.min(P.custody.max_age_days * DAY, maxIn),
      market_liquidity: Math.min(P.liquidity.max_age_days * DAY, maxIn) },
    evaluate: (d, as_of, Pd = P) => m.evaluateNative(d, Pd, { as_of }),
    toDecideInput: (ev, as_of) => m.toDecideInput(ev, { as_of, ...GATE }),
    decideParams: () => fx.DECIDE_PARAMS, required: () => fx.DECIDE_PARAMS.dimensions.required,
    currency_fields: ["liquidity.steps[].notional", "params.liquidity.reference_notional", "market_cap_usd (display)"],
    denominate: (d, k) => ({ dossier: { ...d, market_cap_usd: d.market_cap_usd == null ? d.market_cap_usd : d.market_cap_usd * k, liquidity: scaleSteps(d.liquidity, k) },
      P: { ...P, liquidity: { ...P.liquidity, reference_notional: P.liquidity.reference_notional * k } } }),
    presentation: (d) => ({ market_cap: d.market_cap_usd ?? null }),
    cohort: fx.FIXTURES.filter((f) => f.kind === "positive" || (f.kind === "behaviour" && f.expect.decision === "rated")).map((f) => [f.id, f.dossier]),
  };
}

export function protocolTokenSpec(m, fx) {
  const P = fx.FIXTURE_PARAMS, A = fx.AS_OF, maxIn = fx.DECIDE_PARAMS.onboarding.max_input_age_days * DAY;
  return {
    name: "class-protocol-token", as_of: A, base: fx.healthy("inv"),
    inputs: {
      supply_unlocks: fieldIO("supply", { as_of: (s) => s?.unlocks?.as_of, source: (s) => s?.unlocks?.source }),
      governance_controls: fieldIO("controls"), treasury: fieldIO("treasury"),
      exploit_history: fieldIO("incidents", { as_of: (v) => v?.reviewed_as_of }),
      realizable_liquidity: fieldIO("liquidity"),
    },
    // supply, controls, treasury and liquidity have no library age limit; their dimensions are dated at the field, so decide()'s limit applies.
    // The incident dimension is dated at the evaluation time, so only the library's review limit applies.
    budgets: { supply_unlocks: maxIn, governance_controls: maxIn, treasury: maxIn, exploit_history: P.incidents.review_max_age_days * DAY, realizable_liquidity: maxIn },
    evaluate: (d, as_of, Pd = P) => m.evaluateProtocolToken(d, Pd, { as_of }),
    toDecideInput: (ev, as_of) => m.toDecideInput(ev, { as_of, ...GATE }),
    decideParams: () => fx.DECIDE_PARAMS, required: () => fx.DECIDE_PARAMS.dimensions.required,
    currency_fields: ["liquidity.steps[].notional", "params.liquidity.reference_notional", "treasury.total_usd", "market_cap_usd (display)"],
    denominate: (d, k) => ({ dossier: { ...d, market_cap_usd: d.market_cap_usd == null ? d.market_cap_usd : d.market_cap_usd * k, liquidity: scaleSteps(d.liquidity, k),
      treasury: d.treasury && { ...d.treasury, ...(d.treasury.total_usd == null ? {} : { total_usd: d.treasury.total_usd * k }) } },
    P: { ...P, liquidity: { ...P.liquidity, reference_notional: P.liquidity.reference_notional * k } } }),
    presentation: (d) => ({ market_cap: d.market_cap_usd ?? null }),
    cohort: fx.FIXTURES.filter((f) => f.kind === "positive").map((f) => [f.id, f.dossier]),
  };
}

export function nftSpec(m, fx) {
  const P = fx.FIXTURE_PARAMS, A = fx.AS_OF, maxIn = fx.DECIDE_PARAMS.onboarding.max_input_age_days * DAY;
  return {
    name: "class-nft", as_of: A, base: fx.healthy("col_inv"),
    inputs: { sales_activity: fieldIO("sales"), ownership_concentration: fieldIO("holders"), bid_depth: fieldIO("bids"), metadata_mutability: fieldIO("metadata") },
    budgets: { sales_activity: Math.min(P.sales.max_age_days * DAY, maxIn), ownership_concentration: Math.min(P.concentration.max_age_days * DAY, maxIn),
      bid_depth: Math.min(P.bids.max_age_days * DAY, maxIn), metadata_mutability: Math.min(P.metadata.max_age_days * DAY, maxIn) },
    evaluate: (d, as_of, Pd = P) => m.evaluateNftCollection(d, Pd, { as_of }),
    toDecideInput: (ev, as_of) => m.toDecideInput(ev, { as_of, ...GATE }),
    decideParams: () => fx.DECIDE_PARAMS, required: () => fx.DECIDE_PARAMS.dimensions.required,
    currency_fields: ["sales.trades[].price", "sales.trades[].fee", "bids.levels[].price", "floor_observations[].floor (display)", "params.wash.zero_fee_min_price"],
    denominate: (d, k) => ({ dossier: { ...d,
      sales: d.sales && Array.isArray(d.sales.trades) ? { ...d.sales, trades: d.sales.trades.map((t) => ({ ...t, price: t.price * k, fee: t.fee * k })) } : d.sales,
      bids: d.bids && Array.isArray(d.bids.levels) ? { ...d.bids, levels: d.bids.levels.map((l) => ({ ...l, price: l.price * k })) } : d.bids,
      floor_observations: (d.floor_observations || []).map((f) => ({ ...f, floor: f.floor * k })) },
    P: { ...P, wash: { ...P.wash, zero_fee_min_price: P.wash.zero_fee_min_price * k } } }),
    presentation: (d, ev) => ({ floors: ev.display?.floors?.map((f) => f.floor) ?? null }),
    cohort: fx.FIXTURES.filter((f) => f.expect.decision === "rated").map((f) => [f.id, f.dossier]),
  };
}

export function derivativeSpec(m, fx) {
  const P = fx.FIXTURE_PARAMS, A = fx.AS_OF, maxIn = fx.DECIDE_PARAMS.onboarding.max_input_age_days * DAY;
  const lst = structuredClone(fx.FIXTURES.find((f) => f.id === "lst_native").position);
  const factorIO = (k) => ({ get: (d) => d.position.factors?.[k], set: (d, v) => ({ ...d, position: { ...d.position, factors: { ...d.position.factors, [k]: v } } }),
    clear: (d) => { const f = { ...d.position.factors }; delete f[k]; return { ...d, position: { ...d.position, factors: f } }; }, as_of: (v) => v?.as_of, source: (v) => v?.source });
  const edgeAge = Math.min(...fx.EDGES.filter((e) => e.from_id === lst.subject_id && e.state === "current").map((e) => e.observed_at));
  return {
    name: "class-derivative", as_of: A, base: { position: lst, ratings: fx.RATINGS },
    inputs: {
      underlying: { get: (d) => d.ratings, set: (d, v) => ({ ...d, ratings: v }), clear: (d) => ({ ...d, ratings: { snapshot_id: d.ratings.snapshot_id, items: {} } }),
        as_of: (r) => Object.values(r?.items || {}).flatMap((i) => (i.dimensions || []).map((x) => x.as_of)).filter(Boolean).sort()[0], source: (r) => r?.snapshot_id },
      counterparty: factorIO("counterparty"), slashing: factorIO("slashing"), depeg: factorIO("depeg"),
    },
    // Underlying, counterparty and slashing dimensions are dated at their inputs: decide()'s limit. Depeg also has the library's series limit.
    budgets: { underlying: maxIn, counterparty: maxIn, slashing: maxIn, depeg: Math.min(P.depeg.max_age_days * DAY, maxIn) },
    // The exchange-rate edge stops the whole evaluation once older than traversal.max_edge_age_days (withheld, exchange_rate_stale):
    // per-input quarantine is not observable after that, so the clock ends exactly at the edge budget (still fresh).
    clock_end: new Date(edgeAge + P.traversal.max_edge_age_days * DAY).toISOString(),
    edge_stop: new Date(edgeAge + P.traversal.max_edge_age_days * DAY + 1).toISOString(),
    evaluate: (d, as_of) => m.evaluatePosition(d.position, { edges: fx.EDGES, ratings: d.ratings, P, as_of }),
    toDecideInput: (ev, as_of) => m.toDecideInput(ev, { as_of, ...GATE }),
    decideParams: () => fx.DECIDE_PARAMS, required: () => fx.DECIDE_PARAMS.dimensions.required,
    // Exchange rates, discounts, leverage, operator stakes and LP legs are ratios or token units: no input is denominated in a currency.
    currency_fields: [],
    cohort: fx.FIXTURES.filter((f) => f.expect.decision === "rated").map((f) => [f.id, { position: f.position, ratings: fx.RATINGS }]),
  };
}

export function stablecoinSpec(m, fx) {
  const A = fx.AS_OF;
  const f = fx.FIXTURES.find((x) => x.id === "fiat_ok");
  const group = "fiat_backed", PEG = fx.FIXTURE_PARAMS.groups[group].peg, R = fx.FIXTURE_PARAMS.groups[group].reserve;
  const required = m.DIMENSIONS[group].required, params = fx.DECIDE_PARAMS(group, required), maxIn = params.onboarding.max_input_age_days * DAY;
  return {
    name: "class-stablecoin", as_of: A, base: structuredClone(f.dossier),
    inputs: {
      peg_stress: fieldIO("prices", { as_of: (p) => (Array.isArray(p) ? p.map((x) => x.t).sort().at(-1) : undefined), source: (p) => (Array.isArray(p) ? p[0]?.venue : undefined) }),
      reserve_evidence: fieldIO("attestations", { as_of: (a) => (Array.isArray(a) ? a.map((x) => x.date).sort().at(-1) : undefined), source: (a) => (Array.isArray(a) ? a[0]?.source : undefined) }),
      redemption: fieldIO("redemption"),
    },
    // The peg dimension is dated at the last price: the library's max_age_seconds (6 h) binds first. The reserve dimension is dated at
    // the evaluation time, so only the abstention age applies. The redemption dimension is dated at the fact: decide()'s limit.
    budgets: { peg_stress: Math.min(PEG.max_age_seconds * 1000, maxIn), reserve_evidence: R.abstain_age_days * DAY, redemption: maxIn },
    optional: [{ name: "freeze_controls", field: "freeze", note: "optional dimension (card, #189): an absent fact is insufficient with its reason, never a default severity, and the subject stays rated" }],
    evaluate: (d, as_of) => m.evaluateStablecoin(d, fx.FIXTURE_PARAMS, { as_of, hybrid_rules: fx.HYBRID_RULES }),
    toDecideInput: (ev, as_of) => (ev.group && ev.subject_state === "assessable" ? m.toDecideInput(ev, { as_of, ...GATE }) : null),
    decideParams: () => params, required: () => required,
    currency_fields: ["prices[].price", "labels.reference_value"],
    denominate: (d, k) => ({ dossier: { ...d, labels: { ...d.labels, reference_value: (d.labels.reference_value ?? 1) * k },
      prices: Array.isArray(d.prices) ? d.prices.map((p) => ({ ...p, price: p.price * k })) : d.prices } }),
    cohort: fx.FIXTURES.filter((x) => x.expect.decision === "rated" && fx.GROUP_OF_FIXTURE(x) === group && !x.id.includes(":")).map((x) => [x.id, x.dossier]),
  };
}

export function rwaSpec(m, fx) {
  const A = fx.AS_OF, P = fx.FIXTURE_PARAMS;
  const base = fx.complete("rwa_inv");
  const factorIO = (factor) => ({
    get: (d) => d.evidence.filter((e) => e.factor === factor),
    set: (d, v) => ({ ...d, evidence: [...d.evidence.filter((e) => e.factor !== factor), ...(Array.isArray(v) ? v : [v])] }),
    clear: (d) => ({ ...d, evidence: d.evidence.filter((e) => e.factor !== factor) }),
    as_of: (v) => (Array.isArray(v) ? v.map((e) => e.finding?.valuation_at || e.finding?.period_end || e.document_date).sort().at(-1) : undefined),
    source: (v) => (Array.isArray(v) ? v[0]?.source_class : undefined),
  });
  const nav = base.evidence.find((e) => e.factor === "nav_valuation").finding;
  const inputs = Object.fromEntries(fx.DECIDE_PARAMS.dimensions.required.map((k) => [k, factorIO(k)]));
  return {
    name: "class-rwa", as_of: A, base, inputs,
    // RWA dimensions are dated at the evaluation time, so decide()'s age limit never applies; the library ages NAV (abstention age, or the
    // issuer's disclosed frequency plus lag when shorter) and attestations (lapse). The other factors are terms documents with no age limit.
    budgets: { nav_valuation: Math.min(P.nav.abstain_age_days, nav.frequency_days + (nav.publication_lag_days ?? 0)) * DAY, reserve_attestation: P.attestation.lapse_days * DAY },
    // The review expires (whole subject withheld) after next_review_at + grace; the clock stops before that.
    clock_end: plusMs(base.review.next_review_at, P.review.expiry_grace_days * DAY),
    evaluate: (d, as_of) => m.evaluateRwa(d, P, { as_of }),
    toDecideInput: (ev, as_of) => m.toDecideInput(ev, { as_of, ...GATE }),
    decideParams: () => fx.DECIDE_PARAMS, required: () => fx.DECIDE_PARAMS.dimensions.required,
    currency_fields: ["size.distributed, size.represented, size.nav_total (display only, never read)"],
    denominate: (d, k) => ({ dossier: { ...d, size: d.size && Object.fromEntries(Object.entries(d.size).map(([key, v]) => [key, v == null ? v : v * k])) } }),
    presentation: (d, ev) => ({ size: ev.display?.size ?? null }),
    cohort: fx.FIXTURES.filter((x) => x.expect.decision === "rated").map((x) => [x.id, x.dossier]),
  };
}

/** A deliberately leaky bridge for the negative control: re-denominates the ladder but not the reference size. */
export function leakyNativeSpec(m, fx) {
  const s = nativeSpec(m, fx);
  return { ...s, denominate: (d, k) => ({ dossier: { ...d, liquidity: scaleSteps(d.liquidity, k) }, P: fx.FIXTURE_PARAMS }) };
}
