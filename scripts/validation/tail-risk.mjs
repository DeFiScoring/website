/* Market tail-risk reference implementations (#511). Offline research tooling.
 *
 * Candidates compared, not assumed: realized volatility (the existing feature),
 * EWMA, GARCH(1,1), GJR-GARCH(1,1) with Student-t innovations, historical
 * VaR/ES, volatility-filtered historical simulation (FHS) on EWMA, GARCH and
 * GJR residuals, and a peaks-over-threshold (GPD) tail fit with a threshold
 * stability diagnostic and asymptotic parameter uncertainty.
 *
 * Inputs come only through scripts/validation/as-of-view.mjs. Every emitted
 * loss figure carries horizon, level, method, window and data range; a figure
 * without them is rejected (assertLabelled). A failed or non-converged fit
 * never yields a number. Nothing here is a probability of loss or a forecast:
 * figures are historical-simulation or model-filtered loss quantiles over a
 * stated window. No model is activated; publishing needs a #185 version change.
 *
 * Deterministic: no randomness in fitting (Nelder–Mead from fixed starts), and
 * fixtures use a seeded generator. Parameters below are REFERENCE VALUES for
 * the synthetic fixtures; production minimums, horizons and levels are model
 * version parameters (#176) to be set after baseline measurement.
 */
import { createView } from './as-of-view.mjs';
import { sha256 } from './walk-forward.mjs';

export const TAIL_RISK_VERSION = '0.2.0';
export const STATES = Object.freeze(['assessed', 'insufficient_history', 'fallback_prior', 'fit_failed', 'stale_input', 'withheld']);
export const METHODS = Object.freeze(['realized_vol', 'ewma', 'garch11', 'gjr_garch_t', 'historical', 'fhs_ewma', 'fhs_garch11', 'fhs_gjr_t', 'pot_gpd']);

export const REFERENCE_PARAMS = Object.freeze({
  status: 'reference_for_synthetic_fixtures; production values pending baseline measurement (#176)',
  horizon_days: 1,
  levels: [0.975, 0.99],
  window_days: 1000,
  ewma_lambda: 0.94,
  min_obs: { realized_vol: 20, ewma: 30, historical: 250, fhs_ewma: 250, garch11: 500, fhs_garch11: 500, gjr_garch_t: 750, fhs_gjr_t: 750, pot_gpd: 1000 },
  pot_threshold_quantiles: [0.9, 0.925, 0.95, 0.96, 0.97],
  pot_threshold: 0.95,
  max_gap_days: 3,
  stale_after_days: 3,
  // A daily series: no two prices closer than `min` days, and a median spacing of at most `max_median`.
  interval_days: { min: 0.5, max_median: 1.5 },
  peg: { band: 0.02, share: 0.95 },
  backtest_min_obs: 250,
});

const DAY = 86400000;
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();

// ── numerics ────────────────────────────────────────────────────────────────

export function mean(a) { let s = 0; for (const x of a) s += x; return s / a.length; }
export function std(a) { const m = mean(a); let s = 0; for (const x of a) s += (x - m) ** 2; return Math.sqrt(s / (a.length - 1)); }
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

/** Deterministic Nelder–Mead. Returns { x, f, iters, converged }. */
export function nelderMead(fn, x0, { step = 0.5, tol = 1e-9, maxIter = 4000 } = {}) {
  const n = x0.length;
  let simplex = [x0.slice()];
  for (let i = 0; i < n; i++) { const v = x0.slice(); v[i] += step; simplex.push(v); }
  let vals = simplex.map(fn);
  let iters = 0;
  while (iters++ < maxIter) {
    const order = vals.map((v, i) => i).sort((a, b) => vals[a] - vals[b]);
    simplex = order.map((i) => simplex[i]); vals = order.map((i) => vals[i]);
    if (Number.isFinite(vals[0]) && Math.abs(vals[n] - vals[0]) <= tol * (Math.abs(vals[0]) + tol)) return { x: simplex[0], f: vals[0], iters, converged: true };
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += simplex[i][j] / n;
    const pt = (t) => c.map((cj, j) => cj + t * (simplex[n][j] - cj));
    const xr = pt(-1), fr = fn(xr);
    if (fr < vals[0]) {
      const xe = pt(-2), fe = fn(xe);
      if (fe < fr) { simplex[n] = xe; vals[n] = fe; } else { simplex[n] = xr; vals[n] = fr; }
    } else if (fr < vals[n - 1]) { simplex[n] = xr; vals[n] = fr; }
    else {
      const xc = fr < vals[n] ? pt(-0.5) : pt(0.5), fc = fn(xc);
      if (fc < Math.min(fr, vals[n])) { simplex[n] = xc; vals[n] = fc; }
      else {
        for (let i = 1; i <= n; i++) { simplex[i] = simplex[i].map((v, j) => simplex[0][j] + 0.5 * (v - simplex[0][j])); vals[i] = fn(simplex[i]); }
      }
    }
  }
  return { x: simplex[0], f: vals[0], iters, converged: false };
}

/** Inverse standard normal CDF (Acklam). */
export function normInv(p) {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -normInv(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const normPdf = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
/** Upper tail of chi-square with 1 or 2 degrees of freedom. */
export function chi2Sf(x, df) {
  if (df === 2) return Math.exp(-x / 2);
  if (df === 1) return erfc(Math.sqrt(x / 2));
  throw new Error('df');
}
function erfc(x) { // Numerical Recipes erfcc, |err| < 1.2e-7
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
const lgamma = (x) => { // Lanczos
  const g = 7, c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1; let a = c[0]; const t = x + g + 0.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
};

/** Empirical quantile, deterministic: the ceil(p·n)-th order statistic. The 1e-9 keeps 0.07 × 100 at rank 7, not 8. */
export function quantile(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length - 1e-9) - 1))]; }
/** Upper tail of Student's t with `df` degrees of freedom. */
export function studentSf(t, df) {
  const half = 0.5 * incBeta(df / 2, 0.5, df / (df + t * t));
  return t >= 0 ? half : 1 - half;
}
function incBeta(a, b, x) { // regularized incomplete beta, Lentz continued fraction
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - incBeta(b, a, 1 - x);
  const tiny = 1e-300, keep = (v) => (Math.abs(v) < tiny ? tiny : v);
  let c = 1, d = 1 / keep(1 - (a + b) * x / (a + 1)), h = d;
  for (let m = 1; m <= 500; m++) {
    const even = m * (b - m) * x / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 / keep(1 + even * d); c = keep(1 + even / c); h *= d * c;
    const odd = -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 / keep(1 + odd * d); c = keep(1 + odd / c);
    const step = d * c; h *= step;
    if (Math.abs(step - 1) < 1e-15) break;
  }
  return Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x)) * h / a;
}

/**
 * Historical VaR and ES of losses at `level`. VaR is the ⌈αn⌉-th order
 * statistic. ES is the mean of the worst (1 − α) share of the sample, which
 * takes only a part of the observation at the VaR (Acerbi and Tasche 2002).
 * Averaging every loss ≥ VaR instead understates ES when losses tie there,
 * as they do for a price that often does not move.
 */
export function varEs(losses, level) {
  const s = losses.slice().sort((a, b) => a - b), n = s.length;
  const v = quantile(s, level);
  let over = 0;
  for (let i = n - 1; i >= 0 && s[i] > v; i--) over += s[i] - v;
  return { var: v, es: v + over / (n * (1 - level)), tail_n: s.filter((x) => x >= v).length };
}

// ── volatility models ─────────────────────────────────────────────────────────

export function realizedVol(r) { return { sigma: std(r) }; }

export function ewma(r, lambda) {
  let s2 = mean(r.slice(0, Math.min(30, r.length)).map((x) => x * x));
  const sig = [];
  for (const x of r) { sig.push(Math.sqrt(s2)); s2 = lambda * s2 + (1 - lambda) * x * x; }
  return { lambda, sigmas: sig, next: Math.sqrt(s2) };
}

/** Robust EWMA: EWMA of |r| scaled to a normal-equivalent sigma; used only for the labelled fallback. */
export function robustEwma(r, lambda) {
  let a = mean(r.map(Math.abs));
  for (const x of r) a = lambda * a + (1 - lambda) * Math.abs(x);
  return Math.sqrt(Math.PI / 2) * a;
}

function garchFilter(r, { omega, alpha, beta, gamma = 0 }) {
  const n = r.length, s2 = new Array(n);
  let h = mean(r.map((x) => x * x));
  for (let t = 0; t < n; t++) {
    s2[t] = h;
    const neg = r[t] < 0 ? 1 : 0;
    h = omega + (alpha + gamma * neg) * r[t] * r[t] + beta * h;
  }
  return { s2, next: h };
}

function unpackGarch(x) {
  const p = 0.9999 * sigmoid(x[1]), share = sigmoid(x[2]);
  return { omega: Math.exp(x[0]), alpha: p * share, beta: p * (1 - share) };
}
function unpackGjr(x) {
  const p = 0.9999 * sigmoid(x[1]);
  const e = [Math.exp(x[2]), Math.exp(x[3]), 1], s = e[0] + e[1] + e[2];
  // persistence p = alpha + gamma/2 + beta
  const alpha = p * e[0] / s, gamma = 2 * p * e[1] / s, beta = p * e[2] / s;
  return { omega: Math.exp(x[0]), alpha, gamma, beta, nu: 2.05 + Math.exp(x[4]) };
}

/** GARCH(1,1), Gaussian quasi-likelihood. A non-converged fit returns { ok:false }. */
export function fitGarch11(r) {
  const v = mean(r.map((x) => x * x));
  const nll = (x) => {
    const p = unpackGarch(x);
    const { s2 } = garchFilter(r, p);
    let l = 0;
    for (let t = 0; t < r.length; t++) { if (!(s2[t] > 0)) return Infinity; l += Math.log(s2[t]) + r[t] * r[t] / s2[t]; }
    return 0.5 * l;
  };
  const x0 = [Math.log(v * 0.05), Math.log(0.95 / 0.05), Math.log(0.1 / 0.9)];
  const fit = nelderMead(nll, x0, { maxIter: 6000 });
  if (!fit.converged || !Number.isFinite(fit.f)) return { ok: false, reason: 'not_converged', iters: fit.iters };
  const p = unpackGarch(fit.x);
  const { s2, next } = garchFilter(r, p);
  return { ok: true, params: { ...p, persistence: p.alpha + p.beta }, sigmas: s2.map(Math.sqrt), next: Math.sqrt(next), nll: fit.f, iters: fit.iters };
}

/** GJR-GARCH(1,1) with standardized Student-t innovations. */
export function fitGjrT(r) {
  const v = mean(r.map((x) => x * x));
  const nll = (x) => {
    const p = unpackGjr(x);
    const { s2 } = garchFilter(r, p);
    const nu = p.nu;
    const k = lgamma((nu + 1) / 2) - lgamma(nu / 2) - 0.5 * Math.log(Math.PI * (nu - 2));
    let l = 0;
    for (let t = 0; t < r.length; t++) {
      if (!(s2[t] > 0)) return Infinity;
      l -= k - 0.5 * Math.log(s2[t]) - ((nu + 1) / 2) * Math.log(1 + r[t] * r[t] / (s2[t] * (nu - 2)));
    }
    return l;
  };
  const x0 = [Math.log(v * 0.05), Math.log(0.95 / 0.05), Math.log(0.05 / 0.85), Math.log(0.05 / 0.85), Math.log(6)];
  const fit = nelderMead(nll, x0, { maxIter: 12000 });
  if (!fit.converged || !Number.isFinite(fit.f)) return { ok: false, reason: 'not_converged', iters: fit.iters };
  const p = unpackGjr(fit.x);
  const { s2, next } = garchFilter(r, p);
  return { ok: true, params: { ...p, persistence: p.alpha + p.gamma / 2 + p.beta }, sigmas: s2.map(Math.sqrt), next: Math.sqrt(next), nll: fit.f, iters: fit.iters };
}

/** Filtered historical simulation: standardized residuals scaled by the next-period sigma. */
export function fhs(r, sigmas, next, level) {
  // A filter with no variance at some date cannot standardize that return.
  if (!(next > 0) || sigmas.some((x) => !(x > 0))) return null;
  const z = r.map((x, i) => -x / sigmas[i]);
  const ve = varEs(z, level);
  return { var: ve.var * next, es: ve.es * next };
}

// ── peaks over threshold ───────────────────────────────────────────────────────

/** GPD fit to exceedances over the `q`-quantile of losses. Asymptotic SEs (Smith 1987) for ξ > -0.5. */
export function fitGpd(losses, q) {
  const s = losses.slice().sort((a, b) => a - b);
  const u = quantile(s, q);
  const y = s.filter((x) => x > u).map((x) => x - u);
  const nu = y.length;
  if (nu < 30) return { ok: false, reason: 'too_few_exceedances', u, n_exceed: nu };
  const nll = ([xi, lb]) => {
    const b = Math.exp(lb);
    let l = nu * Math.log(b);
    for (const v of y) {
      if (Math.abs(xi) < 1e-9) { l += v / b; continue; }
      const t = 1 + xi * v / b;
      if (t <= 0) return Infinity;
      l += (1 + 1 / xi) * Math.log(t);
    }
    return l;
  };
  const fit = nelderMead(nll, [0.1, Math.log(mean(y))], { step: 0.2, maxIter: 4000 });
  if (!fit.converged) return { ok: false, reason: 'not_converged', u, n_exceed: nu };
  const xi = fit.x[0], beta = Math.exp(fit.x[1]);
  if (xi <= -0.5) return { ok: false, reason: 'xi_outside_regular_range', u, n_exceed: nu };
  const se_xi = Math.sqrt((1 + xi) ** 2 / nu), se_beta = Math.sqrt(2 * beta * beta * (1 + xi) / nu);
  return { ok: true, u, n_exceed: nu, n: losses.length, xi, beta, se_xi, se_beta, ci95_xi: [xi - 1.96 * se_xi, xi + 1.96 * se_xi] };
}

/** VaR and ES from the fitted tail. Below the threshold the fit says nothing, so a level inside it has no figure. */
export function gpdVarEs(g, level) {
  const p = (g.n / g.n_exceed) * (1 - level);
  if (p > 1 + 1e-9) return { var: null, es: null, reason: 'level_below_threshold' };
  const v = Math.abs(g.xi) < 1e-9 ? g.u - g.beta * Math.log(p) : g.u + (g.beta / g.xi) * (p ** -g.xi - 1);
  if (g.xi >= 1) return { var: v, es: null, reason: 'es_undefined_for_this_tail' };
  return { var: v, es: (v + g.beta - g.xi * g.u) / (1 - g.xi) };
}

/**
 * ξ across thresholds. `stable` is true when every threshold was fitted and
 * every estimate lies in the chosen threshold's 95% interval, false when one
 * lies outside it, and null when a failed fit leaves the question open.
 */
export function thresholdStability(losses, qs, chosen) {
  const rows = qs.map((q) => { const g = fitGpd(losses, q); return g.ok ? { q, xi: g.xi, se_xi: g.se_xi, n_exceed: g.n_exceed } : { q, failed: g.reason }; });
  const c = fitGpd(losses, chosen);
  const outside = c.ok && rows.some((r) => !r.failed && (r.xi < c.ci95_xi[0] || r.xi > c.ci95_xi[1]));
  const stable = outside ? false : !c.ok || rows.some((r) => r.failed) ? null : true;
  return { rows, chosen, stable };
}

// ── series from the as-of view ──────────────────────────────────────────────────

/** Price series → log returns with gap, staleness and peg checks. Reads only through the view. */
export function returnsAt(view, subject_id, { dataset = 'price', source = null, params = REFERENCE_PARAMS, class_hint = null } = {}) {
  const pts = view.series(subject_id, dataset, { source });
  const D = ms(view.decision_time);
  if (!source && new Set(pts.map((p) => p.source)).size > 1) return { state: 'withheld', n: pts.length, reason: 'source_not_chosen' };
  const usable = pts.filter((p) => p.status !== 'missing' && Number.isFinite(p.value) && p.value > 0);
  if (!usable.length) return { state: 'insufficient_history', n: 0, reason: 'no_observations' };
  const last = usable[usable.length - 1];
  if (D - ms(last.observed_at) > params.stale_after_days * DAY) {
    return { state: 'stale_input', n: usable.length, last_observed_at: last.observed_at, reason: 'last_price_older_than_budget' };
  }
  const win = usable.filter((p) => ms(p.observed_at) > D - (params.window_days + 1) * DAY);
  const r = [], gaps = [], spacing = [];
  for (let i = 1; i < win.length; i++) {
    const dt = (ms(win[i].observed_at) - ms(win[i - 1].observed_at)) / DAY;
    spacing.push(dt);
    if (dt > params.max_gap_days) gaps.push({ from: win[i - 1].observed_at, to: win[i].observed_at, days: dt });
    r.push(Math.log(win[i].value / win[i - 1].value));
  }
  const pegged = class_hint === 'stablecoin' ||
    (win.length > 20 && win.filter((p) => Math.abs(p.value - 1) <= params.peg.band).length / win.length >= params.peg.share);
  if (pegged) return { state: 'withheld', n: r.length, reason: 'pegged_asset_routed_to_189' };
  if (gaps.length) return { state: 'withheld', n: r.length, reason: 'gap_in_series', gaps };
  // The horizon is one day, so the returns must be daily. Hourly prices would understate it, sparse ones overstate it.
  const limits = params.interval_days ?? REFERENCE_PARAMS.interval_days;
  const mid = quantile(spacing.slice().sort((a, b) => a - b), 0.5);
  if (spacing.some((d) => d < limits.min) || mid > limits.max_median) return { state: 'withheld', n: r.length, reason: 'series_not_daily' };
  if (r.length && r.every((x) => x === 0)) return { state: 'withheld', n: r.length, reason: 'price_never_changed' };
  return {
    state: 'ok', returns: r, n: r.length,
    data_range: { from: win[0].observed_at, to: last.observed_at },
    window_days: params.window_days,
    multi_day_returns: spacing.filter((d) => d > limits.max_median).length,
  };
}

// ── labelled figures ───────────────────────────────────────────────────────────

const LABEL_FIELDS = ['horizon_days', 'level', 'method', 'window_days', 'data_range'];
export class UnlabelledFigureError extends Error { constructor(missing) { super(`loss figure missing ${missing.join(', ')}`); this.code = 'unlabelled_figure'; this.missing = missing; } }

/** Throws unless the figure states horizon, level, method, window and data range. */
export function assertLabelled(fig) {
  const missing = LABEL_FIELDS.filter((k) => fig[k] == null || (k === 'data_range' && !(fig.data_range.from && fig.data_range.to)));
  if (missing.length) throw new UnlabelledFigureError(missing);
  return fig;
}

function figure(method, level, v, es, ctx, extra = {}) {
  if (!Number.isFinite(v) || !Number.isFinite(es)) throw new RangeError(`${method}: a loss figure must be a finite number`);
  return assertLabelled({
    method, level, horizon_days: ctx.horizon_days, window_days: ctx.window_days, data_range: ctx.data_range,
    n_obs: ctx.n, var: v, es, units: 'fractional log-return loss', basis: 'historical estimate over the stated window', ...extra,
  });
}

function fhsResult(method, r, filter, levels, ctx) {
  const fs = levels.map((lv) => ({ lv, f: fhs(r, filter.sigmas, filter.next, lv) }));
  if (fs.some((x) => !x.f)) return { state: 'fit_failed', reason: 'filter_has_no_variance' };
  return { state: 'assessed', figures: fs.map(({ lv, f }) => figure(method, lv, f.var, f.es, ctx)) };
}

/**
 * Tail figures for one subject at one decision time. Each method is assessed,
 * abstains with its count, falls back (labelled), fails or is withheld; never
 * a number from a failed fit.
 */
export function tailRiskAt(entries, { subject_id, as_of, dataset = 'price', source = null, class_hint = null, params = REFERENCE_PARAMS, methods = METHODS, peer_prior = null }) {
  const view = createView(entries, as_of);
  const s = returnsAt(view, subject_id, { dataset, source, params, class_hint });
  const out = { subject_id, as_of, version: TAIL_RISK_VERSION, horizon_days: params.horizon_days, series: { state: s.state, n: s.n, reason: s.reason || null, gaps: s.gaps || null, multi_day_returns: s.multi_day_returns ?? null }, methods: {} };
  if (s.state !== 'ok') {
    for (const m of methods) out.methods[m] = { state: s.state, reason: s.reason, n_obs: s.n };
    return out;
  }
  if (params.horizon_days !== 1) {
    for (const m of methods) out.methods[m] = { state: 'withheld', reason: 'horizon_not_supported_by_reference' };
    return out;
  }
  const r = s.returns, losses = r.map((x) => -x);
  const ctx = { horizon_days: 1, window_days: s.window_days, data_range: s.data_range, n: r.length };
  const fits = {};
  const short = (m) => r.length < params.min_obs[m];

  for (const m of methods) {
    if (short(m)) {
      if (peer_prior && (m === 'historical' || m === 'fhs_ewma')) {
        // Labelled fallback: robust EWMA, floored at the cohort prior. Lowers confidence, never severity.
        const sig = robustEwma(r, params.ewma_lambda);
        out.methods[m] = {
          state: 'fallback_prior', confidence: 'low', min_obs: params.min_obs[m], n_obs: r.length,
          prior: { cohort: peer_prior.cohort, as_of: peer_prior.as_of, n_subjects: peer_prior.n_subjects },
          figures: params.levels.map((lv) => {
            const z = normInv(lv), own = { var: sig * z, es: sig * normPdf(z) / (1 - lv) };
            const pr = peer_prior.by_level[String(lv)];
            return figure(`${m}:fallback_robust_ewma_with_peer_prior`, lv, Math.max(own.var, pr.var), Math.max(own.es, pr.es), ctx, { own_estimate: own, prior_estimate: pr });
          }),
        };
      } else {
        out.methods[m] = { state: 'insufficient_history', n_obs: r.length, min_obs: params.min_obs[m] };
      }
      continue;
    }
    if (m === 'realized_vol') {
      const { sigma } = realizedVol(r);
      out.methods[m] = { state: 'assessed', sigma, figures: params.levels.map((lv) => { const z = normInv(lv); return figure('realized_vol:normal', lv, sigma * z, sigma * normPdf(z) / (1 - lv), ctx); }) };
    } else if (m === 'ewma' || m === 'fhs_ewma') {
      fits.ewma ||= ewma(r, params.ewma_lambda);
      const e = fits.ewma;
      out.methods[m] = m === 'ewma'
        ? { state: 'assessed', lambda: e.lambda, sigma_next: e.next, figures: params.levels.map((lv) => { const z = normInv(lv); return figure('ewma:normal', lv, e.next * z, e.next * normPdf(z) / (1 - lv), ctx); }) }
        : fhsResult('fhs_ewma', r, e, params.levels, ctx);
    } else if (m === 'garch11' || m === 'fhs_garch11') {
      fits.garch ||= fitGarch11(r);
      const g = fits.garch;
      if (!g.ok) { out.methods[m] = { state: 'fit_failed', reason: g.reason }; continue; }
      out.methods[m] = m === 'garch11'
        ? { state: 'assessed', params: g.params, sigma_next: g.next, iterations: g.iters }
        : fhsResult('fhs_garch11', r, g, params.levels, ctx);
    } else if (m === 'gjr_garch_t' || m === 'fhs_gjr_t') {
      fits.gjr ||= fitGjrT(r);
      const g = fits.gjr;
      if (!g.ok) { out.methods[m] = { state: 'fit_failed', reason: g.reason }; continue; }
      out.methods[m] = m === 'gjr_garch_t'
        ? { state: 'assessed', params: g.params, sigma_next: g.next, iterations: g.iters }
        : fhsResult('fhs_gjr_t', r, g, params.levels, ctx);
    } else if (m === 'historical') {
      out.methods[m] = { state: 'assessed', figures: params.levels.map((lv) => { const f = varEs(losses, lv); return figure('historical', lv, f.var, f.es, ctx, { tail_n: f.tail_n }); }) };
    } else if (m === 'pot_gpd') {
      const g = fitGpd(losses, params.pot_threshold);
      if (!g.ok) { out.methods[m] = { state: 'fit_failed', reason: g.reason }; continue; }
      const stab = thresholdStability(losses, params.pot_threshold_quantiles, params.pot_threshold);
      const tails = params.levels.map((lv) => ({ level: lv, ...gpdVarEs(g, lv) }));
      const refused = tails.filter((f) => f.es == null).map(({ level, reason }) => ({ level, reason }));
      out.methods[m] = {
        ...(refused.length === tails.length ? { state: 'withheld', reason: 'no_level_has_a_figure' } : { state: 'assessed' }), gpd: { u: g.u, xi: g.xi, beta: g.beta, se_xi: g.se_xi, se_beta: g.se_beta, ci95_xi: g.ci95_xi, n_exceed: g.n_exceed },
        threshold_stability: stab,
        figures: tails.filter((f) => f.es != null).map((f) => figure('pot_gpd', f.level, f.var, f.es, ctx)),
        ...(refused.length ? { levels_without_figure: refused } : {}),
      };
    }
  }
  return out;
}

// ── exceedance backtests ─────────────────────────────────────────────────────────

/** Kupiec proportion-of-failures (unconditional coverage). */
export function kupiec(hits, level) {
  const n = hits.length, x = hits.filter(Boolean).length, p = 1 - level, ph = x / n;
  const ll = (q) => (x ? x * Math.log(q) : 0) + (n - x ? (n - x) * Math.log(1 - q) : 0);
  const llh = x === 0 || x === n ? 0 : ll(ph);
  const lr = -2 * (ll(p) - llh);
  return { n, exceedances: x, expected: n * p, lr, p_value: chi2Sf(Math.max(0, lr), 1) };
}
/** Christoffersen independence and conditional coverage. */
export function christoffersen(hits, level) {
  let n00 = 0, n01 = 0, n10 = 0, n11 = 0;
  for (let i = 1; i < hits.length; i++) {
    const a = hits[i - 1] ? 1 : 0, b = hits[i] ? 1 : 0;
    if (!a && !b) n00++; else if (!a && b) n01++; else if (a && !b) n10++; else n11++;
  }
  const L = (k, n, q) => (k ? k * Math.log(q) : 0) + (n - k ? (n - k) * Math.log(1 - q) : 0);
  const p01 = n01 / Math.max(1, n00 + n01), p11 = n11 / Math.max(1, n10 + n11), p = (n01 + n11) / Math.max(1, n00 + n01 + n10 + n11);
  const lrInd = -2 * (L(n01 + n11, n00 + n01 + n10 + n11, p || 1e-12) - L(n01, n00 + n01, p01 || 1e-12) - L(n11, n10 + n11, p11 || 1e-12));
  const uc = kupiec(hits.slice(1), level);
  const lrCc = uc.lr + Math.max(0, lrInd);
  return { lr_ind: lrInd, p_ind: chi2Sf(Math.max(0, lrInd), 1), lr_cc: lrCc, p_cc: chi2Sf(Math.max(0, lrCc), 2), transitions: { n00, n01, n10, n11 } };
}
/** McNeil–Frey (2000) exceedance-residual test for ES: on exceedance days (loss − ES)/σ has mean 0; one-sided t-test with n − 1 degrees of freedom. */
export function mcneilFrey(rows) {
  const e = rows.filter((x) => x.loss > x.var && x.sigma > 0).map((x) => (x.loss - x.es) / x.sigma);
  if (e.length < 2) return { n: e.length, t: null, p_value: null, note: 'too_few_exceedances' };
  const sd = std(e);
  if (!(sd > 1e-12 * Math.max(...e.map(Math.abs)))) return { n: e.length, mean_residual: mean(e), t: null, p_value: null, note: 'residuals_do_not_vary' };
  const t = mean(e) / (sd / Math.sqrt(e.length));
  return { n: e.length, mean_residual: mean(e), t, p_value: studentSf(t, e.length - 1) };
}
/** Wilson 95% interval for an exceedance rate. */
export function wilson(x, n) {
  const z = 1.959964, p = x / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/**
 * Rolling one-step exceedance backtest over decision dates, each computed from
 * a fresh as-of view (no look-ahead). The realized next-period loss is read
 * from a view at the following date only to score the past decision, and only
 * when it covers the figure's own horizon: a loss over a week says nothing
 * about a one-day figure. Cells below `backtest_min_obs` report counts only.
 */
export function exceedanceBacktest(entries, { subject_id, decision_times, method, level, params = REFERENCE_PARAMS, dataset = 'price', source = null }) {
  const rows = [];
  let abstained = 0, wrongHorizon = 0;
  const limits = params.interval_days ?? REFERENCE_PARAMS.interval_days;
  for (let i = 0; i < decision_times.length - 1; i++) {
    const out = tailRiskAt(entries, { subject_id, as_of: decision_times[i], dataset, source, params, methods: [method, 'ewma'] });
    const m = out.methods[method];
    const fig = m?.state === 'assessed' ? (m.figures || []).find((f) => f.level === level) : null;
    if (!fig) { abstained++; continue; }
    const nextView = createView(entries, decision_times[i + 1]);
    const pts = nextView.series(subject_id, dataset, { source }).filter((p) => p.status !== 'missing' && Number.isFinite(p.value) && p.value > 0 && ms(p.observed_at) <= ms(decision_times[i + 1]));
    const a = pts.filter((p) => ms(p.observed_at) <= ms(decision_times[i])).at(-1), b = pts.at(-1);
    if (!a || !b || a === b) { abstained++; continue; }
    const days = (ms(b.observed_at) - ms(a.observed_at)) / DAY;
    if (days < limits.min * params.horizon_days || days > limits.max_median * params.horizon_days) { abstained++; wrongHorizon++; continue; }
    const loss = -Math.log(b.value / a.value);
    const sigma = out.methods.ewma?.sigma_next > 0 ? out.methods.ewma.sigma_next : null; // no scale: left out of the ES test
    rows.push({ t: decision_times[i], loss, var: fig.var, es: fig.es, sigma, hit: loss > fig.var });
  }
  const hits = rows.map((r) => r.hit);
  const base = { subject_id, method, level, horizon_days: params.horizon_days, n: rows.length, abstained, abstained_wrong_horizon: wrongHorizon, exceedances: hits.filter(Boolean).length, expected: rows.length * (1 - level) };
  if (rows.length < params.backtest_min_obs) return { ...base, state: 'insufficient', note: 'counts only: below the minimum backtest length' };
  return { ...base, state: 'assessed', rate_ci95: wilson(base.exceedances, rows.length), kupiec: kupiec(hits, level), christoffersen: christoffersen(hits, level), es_backtest: { name: 'mcneil_frey_2000', ...mcneilFrey(rows) } };
}

/**
 * Compare a candidate's coverage with the #251-aligned volatility baseline
 * (realized volatility, normal quantile). "No demonstrated improvement" is a
 * valid and expected result. Rule: improvement is claimed only when the
 * baseline's 95% interval excludes the nominal rate and the candidate's
 * includes it.
 */
export function compareWithBaseline(candidate, baseline) {
  const nominal = 1 - candidate.level;
  const inside = (ci) => ci && nominal >= ci[0] && nominal <= ci[1];
  if (candidate.state !== 'assessed' || baseline.state !== 'assessed') {
    return { verdict: 'insufficient', candidate: { n: candidate.n, exceedances: candidate.exceedances }, baseline: { n: baseline.n, exceedances: baseline.exceedances } };
  }
  const verdict = !inside(baseline.rate_ci95) && inside(candidate.rate_ci95) ? 'better_calibrated_on_this_data' : 'no_demonstrated_improvement';
  return { verdict, nominal_rate: nominal, candidate: { method: candidate.method, rate_ci95: candidate.rate_ci95, kupiec_p: candidate.kupiec.p_value }, baseline: { method: baseline.method, rate_ci95: baseline.rate_ci95, kupiec_p: baseline.kupiec.p_value } };
}

/** Content hash of a result (excludes measured compute, which is not deterministic). */
export function resultHash(v) {
  const strip = (x) => JSON.parse(JSON.stringify(x, (k, val) => (k === 'compute' ? undefined : val)));
  return sha256(strip(v));
}

// ── synthetic generators (fixtures only) ──────────────────────────────────────────

export function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let spare = null;
  const normal = () => { if (spare != null) { const s = spare; spare = null; return s; } let x, y, s; do { x = 2 * u() - 1; y = 2 * u() - 1; s = x * x + y * y; } while (!s || s >= 1); const f = Math.sqrt(-2 * Math.log(s) / s); spare = y * f; return x * f; };
  const chi2 = (k) => { let s = 0; for (let i = 0; i < k; i++) { const z = normal(); s += z * z; } return s; };
  const studentStd = (nu) => normal() / Math.sqrt(chi2(nu) / nu) * Math.sqrt((nu - 2) / nu);
  return { u, normal, studentStd };
}

/** Simulate returns: { kind: 'constant'|'garch'|'gjr_t'|'student', ... }. */
export function simulate(spec, n, seed) {
  const g = rng(seed);
  const r = [];
  if (spec.kind === 'constant') { for (let i = 0; i < n; i++) r.push(spec.sigma * g.normal()); return r; }
  if (spec.kind === 'student') { for (let i = 0; i < n; i++) r.push(spec.scale * g.studentStd(spec.nu) / Math.sqrt((spec.nu - 2) / spec.nu)); return r; }
  const { omega, alpha, beta, gamma = 0, nu = null } = spec;
  let h = omega / (1 - alpha - gamma / 2 - beta);
  for (let i = 0; i < n + 500; i++) {
    const z = nu ? g.studentStd(nu) : g.normal();
    const x = Math.sqrt(h) * z;
    if (i >= 500) r.push(x);
    h = omega + (alpha + (x < 0 ? gamma : 0)) * x * x + beta * h;
  }
  return r;
}

/** Turn returns into pit-archive/1 price observations, one per day, ingested one hour after observation. */
export function toEntries(subject_id, returns, { start = '2020-01-01T00:00:00Z', p0 = 100, skip = [], dataset = 'price', source = 'synthetic' } = {}) {
  const out = [];
  let p = p0, t = ms(start);
  const push = () => out.push({ kind: 'observation', subject_id, source, dataset, observed_at: iso(t), ingested_at: iso(t + 3600000), value: p, status: 'ok' });
  push();
  returns.forEach((x, i) => { t += DAY; p *= Math.exp(x); if (!skip.includes(i)) push(); });
  return out;
}

export const REPORT_LANGUAGE = Object.freeze(['probability of loss', 'will lose', 'expected to lose', 'forecast', 'predict', 'guarantee']);
