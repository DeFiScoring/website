// Isolated loan health before any consolidation (#850, parent #843).
//
// A pooled health factor across accounts that the protocol does not net can
// look safe while one account is liquidatable. This module computes health
// per protocol-defined collateral scope, exposes every breached scope and its
// deficit, and never produces a cross-scope health factor.
//
// Exact decimal arithmetic on strings (fixed scale 1e18, BigInt). No floats.
//
// Position: { claim_id, account_id, protocol, scope: 'account' | 'market', market?,
//             side: 'collateral' | 'debt', asset_id, issuer?, oracle?,
//             value_usd: "decimal" | null (null = price missing), threshold?: "0.80" }
// Collateral-scope key: protocol + account (+ market when the protocol
// isolates markets). Positions with the same key are netted by the protocol;
// different keys never are.

const S = 10n ** 18n;
export function dec(x) {
  if (typeof x !== 'string' || !/^-?\d+(\.\d+)?$/.test(x)) return null;
  const neg = x.startsWith('-'); const [i, f = ''] = (neg ? x.slice(1) : x).split('.');
  if (f.length > 18) return null;
  const v = BigInt(i) * S + BigInt((f + '0'.repeat(18)).slice(0, 18));
  return neg ? -v : v;
}
const mul = (a, b) => (a * b) / S;
const div = (a, b) => (a * S) / b;
/** Fixed-point to a decimal string, rounded half-up to `dp` places. */
export function str(v, dp = 4) {
  const neg = v < 0n; let a = neg ? -v : v;
  const unit = 10n ** BigInt(18 - dp);
  a = (a + unit / 2n) / unit;
  const s = a.toString().padStart(dp + 1, '0');
  const out = dp ? s.slice(0, -dp) + '.' + s.slice(-dp) : s;
  return (neg && a !== 0n ? '-' : '') + out;
}

/** Rounded away from zero: for a deficit or shortfall, which must not read as none. */
export function strUp(v, dp = 4) {
  const unit = 10n ** BigInt(18 - dp), a = v < 0n ? -v : v, up = ((a + unit - 1n) / unit) * unit;
  return str(v < 0n ? -up : up, dp);
}
/** Every digit, with at least `min` decimals: a small amount is never shown as zero. */
export function strExact(v, min = 2) {
  const [i, f] = str(v, 18).split('.');
  return i + '.' + f.replace(/0+$/, '').padEnd(min, '0');
}

export const scopeKey = (p) => [p.protocol, p.account_id, p.scope === 'market' ? `market:${p.market}` : 'account'].join('|');

/**
 * Health per scope. opts.shock: { [asset_id]: "-0.15" } applied to collateral
 * value (and to debt of the same asset) in the scope where it is held.
 */
function scopeHealthExact(positions, { shock = {} } = {}) {
  const seen = new Set();
  const dupes = [];
  const scopes = new Map();
  for (const p of positions) {
    // A wrapper and its underlying claim are one exposure: count a claim once.
    if (seen.has(p.claim_id)) { dupes.push(p.claim_id); continue; }
    seen.add(p.claim_id);
    const k = scopeKey(p);
    if (!scopes.has(k)) scopes.set(k, { key: k, protocol: p.protocol, account_id: p.account_id, market: p.scope === 'market' ? p.market : null, collateral: [], debt: [] });
    scopes.get(k)[p.side === 'debt' ? 'debt' : 'collateral'].push(p);
  }
  const out = [];
  const exact = new Map();
  for (const sc of [...scopes.values()].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    let weighted = 0n, debt = 0n, gross = 0n, missingCol = 0, missingDebt = 0;
    for (const c of sc.collateral) {
      const v = dec(c.value_usd), t = dec(c.threshold ?? '');
      const sh = dec(shock[c.asset_id] ?? '0');
      if (v === null || v < 0n || t === null || t < 0n || t > S || sh === null || sh < -S) { missingCol++; continue; }
      const shocked = mul(v, S + sh);
      gross += shocked; weighted += mul(shocked, t);
    }
    for (const d of sc.debt) {
      const v = dec(d.value_usd);
      const sh = dec(shock[d.asset_id] ?? '0');
      if (v === null || v < 0n || sh === null || sh < -S) { missingDebt++; continue; }
      debt += mul(v, S + sh);
    }
    let state, hf = null, deficit = null, buffer = null;
    if (missingCol || missingDebt) state = 'unknown';
    else if (debt === 0n) state = 'no_debt';
    else {
      const h = div(weighted, debt);
      // Rounding never crosses the line: 0.99996 is a breach and must not read
      // as 1.0000, nor its deficit as 0.00.
      hf = weighted < debt && str(h, 4) === '1.0000' ? '0.9999' : str(h, 4);
      state = weighted < debt ? 'breached' : weighted === debt ? 'at_threshold' : 'healthy';
      if (weighted < debt) deficit = strUp(debt - weighted, 2); else buffer = str(weighted - debt, 2);
    }
    exact.set(sc.key, { debt, weighted });
    out.push({
      scope: sc.key, protocol: sc.protocol, account_id: sc.account_id, market: sc.market, state, health_factor: hf,
      known_debt_usd: str(debt, 2), known_collateral_usd: str(gross, 2), weighted_collateral_usd: str(weighted, 2),
      deficit_usd: deficit, buffer_usd: buffer, missing_prices: missingCol + missingDebt,
    });
  }
  return { scopes: out, duplicate_claims: dupes, exact };
}

export function scopeHealth(positions, opts) {
  const { scopes, duplicate_claims } = scopeHealthExact(positions, opts);
  return { scopes, duplicate_claims };
}

/**
 * Portfolio view: breached scopes ranked first, known totals, and coverage.
 * There is deliberately no portfolio health factor in the result.
 */
export function portfolioLoans(positions, opts) {
  const { scopes, duplicate_claims, exact } = scopeHealthExact(positions, opts);
  const rank = { breached: 0, unknown: 1, at_threshold: 2, healthy: 3, no_debt: 4 };
  // Worst first by exact ratio; rounded strings are presentation only.
  const byHf = (a, b) => {
    if (a.health_factor === null || b.health_factor === null) return (a.health_factor === null) - (b.health_factor === null);
    const x = exact.get(a.scope), y = exact.get(b.scope);
    const left = x.weighted * y.debt, right = y.weighted * x.debt;
    return left < right ? -1 : left > right ? 1 : 0;
  };
  const ranked = [...scopes].sort((a, b) => rank[a.state] - rank[b.state] || byHf(a, b) || (a.scope < b.scope ? -1 : 1));
  const debtSum = (rows) => str(rows.reduce((t, s) => t + exact.get(s.scope).debt, 0n), 2);
  const breached = scopes.filter((s) => s.state === 'breached');
  return {
    schema: 'loan-health/1',
    scopes: ranked,
    breached: breached.map((s) => s.scope),
    breached_debt_usd: debtSum(breached),
    known_debt_usd: debtSum(scopes),
    coverage: scopes.some((s) => s.state === 'unknown') ? 'incomplete' : 'complete',
    cross_scope_health_factor: 'suppressed',
    duplicate_claims,
    exposure: exposureBy(positions),
  };
}

/** Gross exposure by asset, protocol, issuer and oracle; each claim once per category. */
export function exposureBy(positions) {
  const seen = new Set(); const cats = { asset: new Map(), protocol: new Map(), issuer: new Map(), oracle: new Map() }; const unknown = { asset: new Map(), protocol: new Map(), issuer: new Map(), oracle: new Map() };
  for (const p of positions) {
    if (seen.has(p.claim_id) || p.side === 'debt') continue;
    seen.add(p.claim_id);
    const v = dec(p.value_usd);
    for (const [c, k] of [['asset', p.asset_id], ['protocol', p.protocol], ['issuer', p.issuer ?? 'unknown'], ['oracle', p.oracle ?? 'unknown']]) {
      if (v === null || v < 0n) unknown[c].set(k, (unknown[c].get(k) ?? 0) + 1);
      else cats[c].set(k, (cats[c].get(k) ?? 0n) + v);
    }
  }
  const gross_usd = Object.fromEntries(Object.entries(cats).map(([c, sums]) => [c, Object.fromEntries([...sums].map(([k, v]) => [k, str(v, 2)]))]));
  const unpriced_positions = Object.fromEntries(Object.entries(unknown).map(([c, counts]) => [c, Object.fromEntries(counts)]));
  return { gross_usd, unpriced_positions };
}

/** Projections for mobile, API and export: same numbers, different envelopes. */
export function project(view, kind) {
  const rows = view.scopes.map((s) => ({ scope: s.scope, state: s.state, hf: s.health_factor, debt: s.known_debt_usd, deficit: s.deficit_usd }));
  if (kind === 'api') return { schema: 'loan-health-api/1', breached: view.breached, coverage: view.coverage, rows };
  if (kind === 'mobile') return { cards: rows.map((r) => ({ title: r.scope, badge: r.state, value: r.hf, sub: r.deficit ? `deficit ${r.deficit}` : `debt ${r.debt}` })) };
  if (kind === 'export') return ['scope,state,health_factor,known_debt_usd,deficit_usd', ...rows.map((r) => [r.scope, r.state, r.hf ?? '', r.debt, r.deficit ?? ''].join(','))].join('\n');
  throw new Error('unknown projection ' + kind);
}
