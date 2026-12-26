// Protocol safety score (GET /api/score/{slug}) — pure model, no I/O.
//
// S = 0.4·Trust + 0.3·Liveness + 0.3·Security, each pillar 0–100, built from
// six components. What changed in #119: every component carries a data status
// from worker/lib/data-status.js, and a component that was not observed
// contributes NO points. Before, an unknown 7-day TVL change earned the full
// 50 stability points, so a name-only DeFiLlama body scored 15/100 "red" and a
// market-data gap was indistinguishable from a dangerous protocol.
//
// Abstention rule: coverage = share of composite weight backed by a usable
// component. Below MIN_COVERAGE the score is withheld (score: null,
// status: insufficient). At or above it, the score is the points actually
// earned on the full 0–100 scale — a missing component earns nothing, as the
// age and security inputs already did — and status is `partial` with the
// coverage stated whenever coverage < 1. No neutral defaults anywhere.
//
// The threshold and the no-renormalisation choice are a risk-research call
// (#119 "risk research review of the abstention rule") that has not been
// made yet: MIN_COVERAGE is provisional (docs/data-status.md, "Open
// decisions"). Both live here as named constants so changing them is one
// diff with tests.
//
// The served payload names the registered legacy model, protocol-safety@legacy-2026
// (worker/lib/legacy-additive.js, #180). Registering this abstaining version is a
// registry lifecycle step, not done here.

import { STATUS, statusValue, isUsable } from "./data-status.js";

export const MIN_COVERAGE = 0.5;

export const PILLAR_WEIGHTS = Object.freeze({ trust: 0.4, liveness: 0.3, security: 0.3 });

// Component → pillar, its maximum points within the pillar, and its weight in
// the composite (pillar weight × max / 100). Weights sum to 1.
export const COMPONENTS = Object.freeze({
  age:             { pillar: "trust",    max: 50 },
  audits:          { pillar: "trust",    max: 50 },
  tvl_ratio:       { pillar: "liveness", max: 50 },
  tvl_stability:   { pillar: "liveness", max: 50 },
  source_verified: { pillar: "security", max: 60 },
  non_proxy:       { pillar: "security", max: 40 },
});
export const COMPONENT_WEIGHTS = Object.freeze(Object.fromEntries(
  Object.entries(COMPONENTS).map(([k, c]) => [k, Number((PILLAR_WEIGHTS[c.pillar] * c.max / 100).toFixed(4))]),
));

const DAY_MS = 86400000;
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Classify a DeFiLlama /protocol body before scoring. Returns
 * { ok: false, reason } when the body cannot be read as a protocol at all
 * (array, string, null, number) — the handler treats that exactly like an
 * upstream error: 502, `unavailable`, with a brief numeric-free abstention cache (#551).
 */
export function readLlamaInputs(body, { now = new Date(Date.now()) } = {}) {
  if (!isObj(body)) {
    return { ok: false, reason: body === null ? "upstream_null_body" : "upstream_malformed_body" };
  }
  const fetchedAt = now.toISOString();
  const src = { source: "defillama" };

  // TVL: same aggregation as before (sum of numeric currentChainTvls values,
  // else a numeric `tvl`), but an absent figure is unavailable, not 0.
  let tvl;
  if (isObj(body.currentChainTvls)) {
    const vals = Object.values(body.currentChainTvls).filter((v) => num(v) != null);
    tvl = vals.length
      ? observedOrZero(vals.reduce((a, b) => a + b, 0), { as_of: fetchedAt, ...src })
      : statusValue(STATUS.UNAVAILABLE, null, { ...src, reason: "tvl_missing" });
  } else if (num(body.tvl) != null) {
    tvl = observedOrZero(body.tvl, { as_of: fetchedAt, ...src });
  } else {
    tvl = statusValue(STATUS.UNAVAILABLE, null, { ...src, reason: "tvl_missing" });
  }

  // 7-day TVL change from the daily history.
  let tvlChange7d;
  const hist = Array.isArray(body.tvl) ? body.tvl.filter((p) => isObj(p) && num(p.totalLiquidityUSD) != null) : null;
  if (!hist) {
    tvlChange7d = statusValue(STATUS.UNAVAILABLE, null, { ...src, reason: "tvl_history_missing" });
  } else if (hist.length < 2) {
    tvlChange7d = statusValue(STATUS.INSUFFICIENT, null, { ...src, reason: "tvl_history_too_short" });
  } else {
    const last = hist[hist.length - 1];
    const sevenAgo = hist[Math.max(0, hist.length - 8)];
    // The last point's own date, when it reads as a seconds timestamp no later
    // than a day after this reading. Anything else (a string, milliseconds, a
    // value outside the Date range, which used to throw RangeError and answer
    // HTTP 500) falls back to the time of the reading.
    const lastMs = num(last.date) != null ? last.date * 1000 : NaN;
    const asOf = lastMs > 0 && lastMs <= now.getTime() + DAY_MS ? new Date(lastMs).toISOString() : fetchedAt;
    const window = historyWindowProblem(sevenAgo.date, last.date, now);
    if (window) {
      tvlChange7d = statusValue(STATUS.INSUFFICIENT, null, { ...src, as_of: asOf, reason: window });
    } else if (!(sevenAgo.totalLiquidityUSD > 0)) {
      tvlChange7d = statusValue(STATUS.INSUFFICIENT, null, { ...src, as_of: asOf, reason: "tvl_history_zero_base" });
    } else {
      const pct = +(((last.totalLiquidityUSD - sevenAgo.totalLiquidityUSD) / sevenAgo.totalLiquidityUSD) * 100).toFixed(2);
      tvlChange7d = observedOrZero(pct, { as_of: asOf, ...src });
    }
  }

  // Audit count: DeFiLlama sends a numeric string. Absent is unknown, not 0.
  let audits;
  const a = body.audits == null || body.audits === "" ? null : Number(body.audits);
  if (a == null || !Number.isFinite(a) || a < 0) {
    audits = statusValue(STATUS.UNAVAILABLE, null, { ...src, reason: "audits_missing" });
  } else {
    audits = observedOrZero(a, { as_of: fetchedAt, ...src });
  }

  const m = num(body.mcap);
  const mcap = m != null && m > 0
    ? statusValue(STATUS.OBSERVED, m, { as_of: fetchedAt, ...src })
    : statusValue(STATUS.UNAVAILABLE, null, { ...src, reason: "mcap_missing" });

  return { ok: true, inputs: { tvl_usd: tvl, tvl_change_7d_pct: tvlChange7d, audit_count: audits, mcap_usd: mcap } };
}

/**
 * Why two history points are not a 7-day change, or null (#119). The points are
 * daily, so "seven days" is read to the day: 6 to 8 days apart. A pair that ends
 * more than seven days ago covers no part of the last seven days. Only dates that
 * can be read refuse a pair; unreadable ones keep the count of points as before.
 */
function historyWindowProblem(from, to, now) {
  const [a, b] = [from, to].map((d) => (num(d) != null && d > 0 && d * 1000 <= now.getTime() + DAY_MS ? d * 1000 : NaN));
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  if (now.getTime() - b > 7 * DAY_MS) return "tvl_history_ended";
  const days = (b - a) / DAY_MS;
  return days < 6 ? "tvl_history_too_short" : days > 8 ? "tvl_history_has_gaps" : null;
}

function observedOrZero(v, meta) {
  return statusValue(v === 0 ? STATUS.OBSERVED_ZERO : STATUS.OBSERVED, v, meta);
}

/**
 * Contract-derived inputs. `primary` is null when DeFiLlama lists no primary
 * contract; ageDays/source are null when Etherscan did not answer.
 */
export function contractInputs({ primary, ageDays, source, now = new Date() }) {
  const at = now.toISOString();
  const why = primary ? null : "no_primary_contract";
  const age = ageDays != null && Number.isFinite(ageDays)
    ? observedOrZero(ageDays, { as_of: at, source: "etherscan" })
    : statusValue(STATUS.UNAVAILABLE, null, { source: "etherscan", reason: why || "contract_age_unavailable" });
  const src = source
    ? statusValue(STATUS.OBSERVED, { verified: !!source.verified, proxy: !!source.proxy }, { as_of: at, source: "etherscan" })
    : statusValue(STATUS.UNAVAILABLE, null, { source: "etherscan", reason: why || "source_unavailable" });
  return { contract_age_days: age, contract_source: src };
}

function comp(key, status, points, reason) {
  const c = { status, points: isUsable(status) ? points : null, max: COMPONENTS[key].max, weight: COMPONENT_WEIGHTS[key] };
  if (reason) c.reason = reason;
  return c;
}

export function scoreComponents(inputs) {
  const { tvl_usd: tvl, tvl_change_7d_pct: chg, audit_count: aud, mcap_usd: mcap,
    contract_age_days: age, contract_source: src } = inputs;
  const out = {};

  out.age = isUsable(age.status)
    ? comp("age", age.status, Math.min(50, Math.round((Math.min(age.value, 730) / 730) * 50)))
    : comp("age", age.status, null, age.reason);

  out.audits = isUsable(aud.status)
    ? comp("audits", aud.status, aud.value >= 2 ? 50 : aud.value === 1 ? 25 : 0)
    : comp("audits", aud.status, null, aud.reason);

  if (!isUsable(tvl.status)) {
    out.tvl_ratio = comp("tvl_ratio", tvl.status, null, tvl.reason);
  } else if (tvl.status === STATUS.OBSERVED_ZERO) {
    out.tvl_ratio = comp("tvl_ratio", STATUS.OBSERVED_ZERO, 0);
  } else if (isUsable(mcap.status)) {
    out.tvl_ratio = comp("tvl_ratio", STATUS.OBSERVED, Math.min(50, Math.round(Math.min(tvl.value / mcap.value, 2) * 25)));
  } else {
    // Unchanged rule: a non-zero TVL with no market cap earns 25 of 50. It is
    // labelled partial so the fallback is visible.
    out.tvl_ratio = comp("tvl_ratio", STATUS.PARTIAL, 25, "mcap_missing");
  }

  if (isUsable(chg.status)) {
    const p = chg.value;
    const pts = p <= -20 ? 0 : p < 0 ? Math.round(50 + (p / 20) * 50) : 50;
    out.tvl_stability = comp("tvl_stability", STATUS.OBSERVED, pts);
  } else {
    out.tvl_stability = comp("tvl_stability", chg.status, null, chg.reason);
  }

  if (isUsable(src.status)) {
    out.source_verified = comp("source_verified", STATUS.OBSERVED, src.value.verified ? 60 : 0);
    out.non_proxy = comp("non_proxy", STATUS.OBSERVED, src.value.proxy ? 0 : 40);
  } else {
    out.source_verified = comp("source_verified", src.status, null, src.reason);
    out.non_proxy = comp("non_proxy", src.status, null, src.reason);
  }
  return out;
}

function pillarStatus(cs) {
  const usable = cs.filter((c) => isUsable(c.status));
  if (!usable.length) return cs.some((c) => c.status === STATUS.UNAVAILABLE) ? STATUS.UNAVAILABLE : STATUS.INSUFFICIENT;
  if (usable.length < cs.length || usable.some((c) => c.status === STATUS.PARTIAL)) return STATUS.PARTIAL;
  return STATUS.OBSERVED;
}

/**
 * Compose the score from classified inputs. Returns the fields the handler
 * merges into its payload; pillar objects keep the legacy breakdown keys.
 */
export function composeProtocolScore(inputs) {
  const components = scoreComponents(inputs);
  const pillars = {};
  for (const [name, weight] of Object.entries(PILLAR_WEIGHTS)) {
    const keys = Object.keys(COMPONENTS).filter((k) => COMPONENTS[k].pillar === name);
    const cs = keys.map((k) => components[k]);
    const status = pillarStatus(cs);
    const value = isUsable(status) ? cs.reduce((s, c) => s + (c.points || 0), 0) : null;
    pillars[name] = { weight, value, status, components: Object.fromEntries(keys.map((k) => [k, components[k]])) };
  }

  let coverage = 0;
  for (const [k, c] of Object.entries(components)) if (isUsable(c.status)) coverage += COMPONENT_WEIGHTS[k];
  coverage = Number(coverage.toFixed(4));

  const anyUnavailable = Object.values(components).some((c) => c.status === STATUS.UNAVAILABLE);
  const anyPartial = Object.values(components).some((c) => c.status === STATUS.PARTIAL);

  if (coverage < MIN_COVERAGE) {
    return {
      score: null, band: null, status: STATUS.INSUFFICIENT, reason: "coverage_below_minimum",
      coverage, min_coverage: MIN_COVERAGE, pillars,
    };
  }
  const score = Math.round(
    Object.entries(PILLAR_WEIGHTS).reduce((s, [n, w]) => s + w * (pillars[n].value || 0), 0),
  );
  const status = coverage < 1 || anyPartial ? STATUS.PARTIAL : STATUS.OBSERVED;
  const res = { score, band: band(score), status, coverage, min_coverage: MIN_COVERAGE, pillars };
  if (status === STATUS.PARTIAL) res.reason = anyUnavailable || coverage < 1 ? "inputs_missing" : "fallback_rule_applied";
  return res;
}

export function band(score) {
  if (score >= 80) return "green";
  if (score >= 50) return "yellow";
  return "red";
}
