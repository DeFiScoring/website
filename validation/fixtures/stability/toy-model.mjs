// A deliberately simple FIXTURE model used only to exercise the #250
// invariant checkers. It is not a class model, not a proposal for one, and
// its weights, budgets, bands and floors are arbitrary synthetic parameters.
// SYNTHETIC DATA ONLY.
//
// Each `broken.*` variant carries exactly one defect that one checker must
// catch, so the test proves the checker can fail.

export const PARAMS = Object.freeze({
  weights: { drawdown: 0.35, depth: 0.25, volatility: 0.25, peg: 0.15 },
  budgets_ms: { drawdown: 2 * 86400000, depth: 1 * 86400000, volatility: 3 * 86400000, peg: 6 * 3600000 },
  coverage_floor: 0.6,
  band_edges: [25, 50, 75],          // severity 0..100
  band_names: ["low", "moderate", "elevated", "high"],
  hysteresis: 2,                     // severity points
});

const USABLE = new Set(["observed", "observed_zero", "partial"]);
const clamp = (x) => Math.max(0, Math.min(1, x));
// Each term maps an input to 0..1 risk; worsening conditions raise it.
const TERMS = {
  drawdown: (v) => clamp(v / 0.8),                       // fractional decline
  depth: (v) => clamp(1 - Math.log10(Math.max(v, 1)) / 8), // USD depth, deeper = safer
  volatility: (v) => clamp(v / 0.15),                    // daily vol
  peg: (v) => clamp(Math.abs(v) / 0.1),                  // deviation from peg
};

function bandOf(sev, prev, { hysteresis = PARAMS.hysteresis } = {}) {
  const idx = PARAMS.band_edges.filter((e) => sev >= e).length;
  const raw = PARAMS.band_names[idx];
  if (prev == null || prev === raw) return raw;
  const p = PARAMS.band_names.indexOf(prev);
  // Stay in the previous band while within `hysteresis` of the shared edge.
  const edge = idx > p ? PARAMS.band_edges[idx - 1] : PARAMS.band_edges[idx];
  if (Math.abs(idx - p) === 1 && Math.abs(sev - edge) < hysteresis) return prev;
  return raw;
}

// A gap (no value, no time) is not stale. A value with no known age is.
function isStale(v, now, budget, defect) {
  if (v.as_of == null && v.value == null) return false;
  const age = now - Date.parse(v.as_of ?? NaN);
  if (defect === "undated_is_fresh") return age > budget;
  return !(age >= 0 && age <= budget);
}

export function makeModel(defect = null) {
  return function model(inputs, ctx = {}) {
    const now = ctx.now ? Date.parse(ctx.now) : null;
    const reasons = [];
    const quarantined = [];
    let wsum = 0, acc = 0, partial = false;
    for (const [name, w] of Object.entries(PARAMS.weights)) {
      let v = inputs[name];
      if (!v) { reasons.push(`${name}:missing`); continue; }
      if (defect !== "no_quarantine" && now != null && isStale(v, now, PARAMS.budgets_ms[name], defect)) {
        quarantined.push(name); reasons.push(`${name}:stale`); continue;
      }
      const usable = USABLE.has(v.status) && (defect === "nan_passthrough" ? v.value != null : Number.isFinite(v.value));
      if (!usable) {
        if (defect === "zero_substitute") { v = { ...v, value: 0, status: "observed" }; }
        else { reasons.push(`${name}:${v.reason || (USABLE.has(v.status) ? "no_usable_value" : v.status)}`); continue; }
      }
      if (v.status === "partial") { partial = true; reasons.push(`${name}:partial`); }
      let value = v.value;
      if (defect === "currency_leak" && name === "depth" && ctx.fx) value = value * ctx.fx;
      let term = TERMS[name](value);
      if (defect === "non_monotone" && name === "depth" && value < 1e4) term = 0.1; // very thin depth wrongly "safe"
      if (defect === "unbounded" && name === "drawdown" && value > 0.3) term = 1;
      acc += w * term; wsum += w;
    }
    const coverage = Number(wsum.toFixed(12));
    const presentation = { currency: ctx.display_currency || "USD", depth_display: inputs.depth?.value != null ? inputs.depth.value * (ctx.fx || 1) : null };
    if (coverage < PARAMS.coverage_floor) {
      return { status: "abstained", severity: null, band: null, reasons: [...reasons, "coverage_below_floor"], coverage, quarantined, presentation };
    }
    const severity = Number((100 * acc / wsum).toFixed(6));
    const band = bandOf(severity, ctx.prev_band, { hysteresis: defect === "no_hysteresis" ? 0 : PARAMS.hysteresis });
    const status = defect === "zero_substitute" ? "rated" : (partial || reasons.length ? "partial" : "rated");
    return { status, severity, band, reasons, coverage, quarantined, presentation };
  };
}

export const model = makeModel();
export const broken = Object.freeze({
  currency_leak: makeModel("currency_leak"),
  zero_substitute: makeModel("zero_substitute"),
  no_quarantine: makeModel("no_quarantine"),
  no_hysteresis: makeModel("no_hysteresis"),
  non_monotone: makeModel("non_monotone"),
  unbounded: makeModel("unbounded"),
  nan_passthrough: makeModel("nan_passthrough"),
  undated_is_fresh: makeModel("undated_is_fresh"),
});

export const NOW = "2026-03-01T12:00:00.000Z";
const obs = (value, hoursAgo = 1) => ({ status: "observed", value, as_of: new Date(Date.parse(NOW) - hoursAgo * 3600000).toISOString(), source: "src_fixture" });
export const BASE_INPUTS = Object.freeze({ drawdown: obs(0.12), depth: obs(2.5e6), volatility: obs(0.04), peg: obs(0.003) });

export const SHOCKS = Object.freeze([
  { name: "price_gap", apply: (i, m) => ({ ...i, drawdown: { ...i.drawdown, value: i.drawdown.value + 0.5 * m } }) },
  { name: "liquidity_withdrawal", apply: (i, m) => ({ ...i, depth: { ...i.depth, value: i.depth.value * (1 - 0.999 * m) } }) },
  { name: "volatility_spike", apply: (i, m) => ({ ...i, volatility: { ...i.volatility, value: i.volatility.value * (1 + 3 * m) } }) },
  { name: "peg_deviation", apply: (i, m) => ({ ...i, peg: { ...i.peg, value: i.peg.value + 0.08 * m } }) },
]);
export const MAGNITUDES = Object.freeze([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);

/** Synthetic cohort: three display-currency FX tables, values in USD. */
export const DISPLAYS = Object.freeze([
  { display_currency: "USD", fx: 1 },
  { display_currency: "EUR", fx: 0.92 },
  { display_currency: "JPY", fx: 151.3 },
]);
export const COHORT = Object.freeze({
  ast_fixture_a: { ...BASE_INPUTS },
  ast_fixture_b: { ...BASE_INPUTS, depth: obs(8e3) },
  ast_fixture_c: { ...BASE_INPUTS, drawdown: obs(0.4) },
  ast_fixture_d: { ...BASE_INPUTS, depth: obs(9e8), volatility: obs(0.01) },
});
