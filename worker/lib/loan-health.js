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
/** Fixed-point to a decimal string, rounded half-up to `dp` places. */
export function str(v, dp = 4) {
  const neg = v < 0n; let a = neg ? -v : v;
  const unit = 10n ** BigInt(18 - dp);
  a = (a + unit / 2n) / unit;
  const s = a.toString().padStart(dp + 1, '0');
  const out = dp ? s.slice(0, -dp) + '.' + s.slice(-dp) : s;
  return (neg && a !== 0n ? '-' : '') + out;
}

/**
 * A health factor for people: four places, half-even like the Pro report, so
 * both show the same figure (S18-F05). A breached loan never shows 1.0000.
 */
function healthText(weighted, debt) {
  const unit = 10n ** 4n, n = weighted * unit;
  let q = n / debt; const twice = 2n * (n % debt);
  if (twice > debt || (twice === debt && q % 2n)) q++;
  if (weighted < debt && q >= unit) q = unit - 1n;
  return `${q / unit}.${String(q % unit).padStart(4, '0')}`;
}

/** Every digit, with at least `min` decimals: a small amount is never shown as zero. */
export function strExact(v, min = 2) {
  const [i, f] = str(v, 18).split('.');
  return i + '.' + f.replace(/0+$/, '').padEnd(min, '0');
}

// One EVM address is one account or market, whatever its letter case.
const sameAddress = (x) => (typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x) ? x.toLowerCase() : x);
const scopeOnAnyChain = (p) => [p.protocol, sameAddress(p.account_id), p.scope === 'market' ? `market:${sameAddress(p.market)}` : 'account'].join('|');
/** The loans of one account in one protocol on two chains are two scopes: collateral on one cannot cover debt on the other. */
export const scopeKey = (p) => scopeOnAnyChain(p) + (p.chain ? `|${p.chain}` : '');

/** Why a row cannot be placed in one scope and on one side, or null. */
function rowProblem(p) {
  if (typeof p.claim_id !== 'string' || !p.claim_id) return 'no_claim_id';
  if (p.side !== 'collateral' && p.side !== 'debt') return 'unknown_side';
  if (p.scope !== 'account' && p.scope !== 'market') return 'unknown_scope';
  if (p.scope === 'market' && (typeof p.market !== 'string' || !p.market)) return 'no_market';
  return null;
}

/**
 * The rows that count, in input order (#850).
 * A wrapper and its underlying claim are one exposure: rows that agree on
 * scope, side, value and threshold count once, under every asset they name.
 * Rows that share a claim id but disagree are all kept, each without a value,
 * so every scope they name becomes unknown. The same goes for a row that has
 * no claim id, side, scope or market. No row is dropped because another came
 * first: that could hide a breached loan. When some rows of an account name
 * their chain and others do not, the others could belong to any of them, so
 * all of its scopes in that protocol become unknown.
 */
export function uniqueClaims(positions) {
  const groups = new Map();
  const kept = [], unidentified = [];
  const chains = new Map();
  for (const p of positions) { const k = scopeOnAnyChain(p); chains.set(k, (chains.get(k) ?? new Set()).add(p.chain || null)); }
  const unclear = (p) => { const seen = chains.get(scopeOnAnyChain(p)); return seen.has(null) && seen.size > 1; };
  for (const p of positions) {
    const problem = rowProblem(p);
    if (problem) {
      kept.push({ ...p, value_usd: null });
      unidentified.push({ scope: scopeKey(p), reason: problem });
      if (problem === 'no_claim_id') continue;
    }
    const num = (x) => dec(x)?.toString() ?? null;
    const digest = problem ? null : JSON.stringify([scopeKey(p), p.side, num(p.value_usd), p.side === 'debt' ? null : num(p.threshold)]);
    const g = groups.get(p.claim_id);
    if (!g) {
      const row = problem ? null : { ...p, assets: [p.asset_id] };
      if (row) kept.push(row);
      groups.set(p.claim_id, { digest, rows: row ? [row] : [], repeats: 0, conflict: false });
    } else if (digest !== null && digest === g.digest) {
      g.repeats++;
      if (!g.rows[0].assets.includes(p.asset_id)) g.rows[0].assets.push(p.asset_id);
    } else {
      g.conflict = true;
      if (!problem) { const row = { ...p, assets: [p.asset_id] }; g.rows.push(row); kept.push(row); }
    }
  }
  for (const p of kept) if (unclear(p)) { p.value_usd = null; if (!p.chain) unidentified.push({ scope: scopeKey(p), reason: 'no_chain' }); }
  const duplicate_claims = [], conflicting_claims = [];
  for (const [id, g] of groups) {
    if (g.conflict) { conflicting_claims.push(id); for (const r of g.rows) r.value_usd = null; }
    else for (let i = 0; i < g.repeats; i++) duplicate_claims.push(id);
  }
  return { positions: kept, duplicate_claims, conflicting_claims, unidentified };
}

// The shock for a row, or null when one is not a number. A claim known under
// several assets takes the worst one named, whichever row came first.
function shockOf(p, shock) {
  const named = (p.assets ?? [p.asset_id]).filter((a) => shock[a] != null).map((a) => dec(shock[a]));
  if (named.includes(null)) return null;
  return named.length ? named.reduce((a, b) => ((p.side === 'debt' ? b > a : b < a) ? b : a)) : 0n;
}

/**
 * Health per scope. opts.shock: { [asset_id]: "-0.15" } applied to collateral
 * value (and to debt of the same asset) in the scope where it is held.
 */
function scopeHealthExact(positions, { shock = {} } = {}) {
  const claims = uniqueClaims(positions);
  const scopes = new Map();
  for (const p of claims.positions) {
    const k = scopeKey(p);
    if (!scopes.has(k)) scopes.set(k, { key: k, protocol: p.protocol, account_id: p.account_id, ...(p.chain ? { chain: p.chain } : {}), market: p.scope === 'market' ? p.market ?? null : null, collateral: [], debt: [] });
    scopes.get(k)[p.side === 'debt' ? 'debt' : 'collateral'].push(p);
  }
  const out = [];
  const exact = new Map();
  for (const sc of [...scopes.values()].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    let weighted = 0n, debt = 0n, gross = 0n, missingCol = 0, missingDebt = 0;
    for (const c of sc.collateral) {
      const v = dec(c.value_usd), t = dec(c.threshold ?? '');
      const sh = shockOf(c, shock);
      if (v === null || v < 0n || t === null || t < 0n || t > S || sh === null || sh < -S) { missingCol++; continue; }
      const shocked = mul(v, S + sh);
      gross += shocked; weighted += mul(shocked, t);
    }
    for (const d of sc.debt) {
      const v = dec(d.value_usd);
      const sh = shockOf(d, shock);
      if (v === null || v < 0n || sh === null || sh < -S) { missingDebt++; continue; }
      debt += mul(v, S + sh);
    }
    let state, hf = null, deficit = null, buffer = null;
    if (missingCol || missingDebt) state = 'unknown';
    else if (debt === 0n) state = 'no_debt';
    else {
      hf = healthText(weighted, debt);
      state = weighted < debt ? 'breached' : weighted === debt ? 'at_threshold' : 'healthy';
      if (weighted < debt) deficit = str(debt - weighted, 2); else buffer = str(weighted - debt, 2);
      if (deficit === '0.00') deficit = '0.01'; // under half a cent short is still short
    }
    exact.set(sc.key, { debt, weighted });
    out.push({
      scope: sc.key, protocol: sc.protocol, account_id: sc.account_id, ...(sc.chain ? { chain: sc.chain } : {}), market: sc.market, state, health_factor: hf,
      known_debt_usd: str(debt, 2), known_collateral_usd: str(gross, 2), weighted_collateral_usd: str(weighted, 2),
      deficit_usd: deficit, buffer_usd: buffer, missing_prices: missingCol + missingDebt,
    });
  }
  return { scopes: out, duplicate_claims: claims.duplicate_claims, conflicting_claims: claims.conflicting_claims, unidentified: claims.unidentified, exact };
}

export function scopeHealth(positions, opts) {
  const { exact: _exact, ...view } = scopeHealthExact(positions, opts);
  return view;
}

/**
 * Portfolio view: breached scopes ranked first, known totals, and coverage.
 * There is deliberately no portfolio health factor in the result.
 */
export function portfolioLoans(positions, opts) {
  const { scopes, duplicate_claims, conflicting_claims, unidentified, exact } = scopeHealthExact(positions, opts);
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
    conflicting_claims,
    unidentified,
    exposure: exposureBy(positions),
  };
}

/** Gross exposure by asset, protocol, issuer and oracle; each claim once per category. */
export function exposureBy(positions) {
  const cats = { asset: new Map(), protocol: new Map(), issuer: new Map(), oracle: new Map() }; const unknown = { asset: new Map(), protocol: new Map(), issuer: new Map(), oracle: new Map() };
  for (const p of uniqueClaims(positions).positions) {
    if (p.side === 'debt') continue;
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
