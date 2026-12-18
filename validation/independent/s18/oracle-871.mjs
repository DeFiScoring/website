// Independent financial oracle for the #871 two-wallet fixture, session DFS-20261218-S18.
//
// Exact rational arithmetic on BigInt. Imports nothing from worker/ or assets/:
// it reads test/fixtures/pro-acceptance/two-wallet.json and derives every figure
// from the fixture's primitive inputs (quantities, prices, thresholds, legs),
// never from the fixture's own "expected" blocks, which were written by the
// author of the code under test.

// ---- rationals --------------------------------------------------------------
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
export class Q {
  constructor(n, d = 1n) {
    if (d === 0n) throw new RangeError("division by zero");
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    this.n = n / g; this.d = d / g;
  }
  static of(s) {
    if (s instanceof Q) return s;
    const t = String(s).trim();
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(t);
    if (!m) throw new TypeError(`not an exact decimal: ${s}`);
    const frac = m[3] ?? "";
    const n = BigInt(m[2] + frac) * (m[1] ? -1n : 1n);
    return new Q(n, 10n ** BigInt(frac.length));
  }
  add(o) { o = Q.of(o); return new Q(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { o = Q.of(o); return new Q(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { o = Q.of(o); return new Q(this.n * o.n, this.d * o.d); }
  div(o) { o = Q.of(o); return new Q(this.n * o.d, this.d * o.n); }
  cmp(o) { o = Q.of(o); const x = this.n * o.d - o.n * this.d; return x < 0n ? -1 : x > 0n ? 1 : 0; }
  eq(o) { return this.cmp(o) === 0; }
  // Round to `scale` places. mode: "half_even" | "half_up" (away from zero).
  fixed(scale, mode = "half_even") {
    const p = 10n ** BigInt(scale);
    const neg = this.n < 0n;
    const num = (neg ? -this.n : this.n) * p;
    let q = num / this.d;
    const r = num % this.d;
    const twice = 2n * r;
    if (twice > this.d || (twice === this.d && (mode === "half_up" || q % 2n === 1n))) q += 1n;
    const s = q.toString().padStart(scale + 1, "0");
    const body = scale ? `${s.slice(0, -scale)}.${s.slice(-scale)}` : s;
    return (neg && q !== 0n ? "-" : "") + body;
  }
  toString() { return this.d === 1n ? this.n.toString() : `${this.n}/${this.d}`; }
}
const sum = (xs) => xs.reduce((a, x) => a.add(x), new Q(0n));

// ---- lending ----------------------------------------------------------------
// Per account: HF = Σ(collateral × threshold) ÷ Σ debt; buffer = Σ(c × t) − debt; LTV = debt ÷ collateral.
export function accountLoans(loans, shocks = {}) {
  const by = {};
  for (const l of loans) {
    const a = (by[l.account] ??= { coll: new Q(0n), adj: new Q(0n), debt: new Q(0n) });
    if (l.side === "collateral") {
      const v = Q.of(l.value_usd).mul(new Q(1n).add(Q.of(shocks[l.account] ?? "0")));
      a.coll = a.coll.add(v);
      a.adj = a.adj.add(v.mul(l.threshold));
    } else a.debt = a.debt.add(l.value_usd);
  }
  const out = {};
  for (const [acct, a] of Object.entries(by)) {
    out[acct] = { hf: a.adj.div(a.debt), buffer: a.adj.sub(a.debt), ltv: a.debt.div(a.coll), breach: a.adj.cmp(a.debt) < 0 };
  }
  return out;
}
export function pooledHf(loans) {
  const adj = sum(loans.filter((l) => l.side === "collateral").map((l) => Q.of(l.value_usd).mul(l.threshold)));
  return adj.div(sum(loans.filter((l) => l.side === "debt").map((l) => Q.of(l.value_usd))));
}

// ---- look-through -----------------------------------------------------------
// Walks wrapper legs down to priced assets. Returns leaves {account, asset, kind, units, value}.
export function lookThrough(w) {
  const leaves = [];
  const walk = (account, wrapper, share, seen) => {
    if (seen.has(wrapper)) throw new Error(`cycle at ${wrapper}`);
    const def = w.wrappers[wrapper];
    const total = Q.of(def.total_units);
    for (const leg of def.legs) {
      const units = share.mul(leg.units).div(total);
      if (w.wrappers[leg.to] && !leg.kind) { walk(account, leg.to, units, new Set([...seen, wrapper])); continue; }
      const price = Q.of(leg.price ?? w.assets[leg.to].price);
      leaves.push({ account, asset: leg.to, kind: leg.kind ?? "holding", units, value: units.mul(price) });
    }
  };
  for (const h of w.holdings) walk(h.account, h.wrapper, Q.of(h.units), new Set());
  return leaves;
}

// ---- flows --------------------------------------------------------------------
export function classifyFlows(movements, accounts) {
  const members = new Set(["A", "B"].map((k) => accounts[k].toLowerCase()));
  const isM = (a) => members.has(a.toLowerCase());
  const routes = {};
  const out = { member_gave: {}, pool_leg_inputs: new Q(0n), internal: 0, contributions: 0, unresolved: 0 };
  for (const m of movements) {
    if (m.kind === "swap_leg") {
      (routes[m.route_id] ??= []).push(m);
      continue;
    }
    if (isM(m.from) && isM(m.to)) out.internal++;
    else if (!isM(m.from) && isM(m.to) && m.purpose === "deposit") out.contributions++;
    else out.unresolved++;
  }
  for (const legs of Object.values(routes)) {
    for (const l of legs) {
      // Inputs to pools: every leg that does not land with a member.
      if (!isM(l.to)) out.pool_leg_inputs = out.pool_leg_inputs.add(l.amount);
      if (isM(l.from)) out.member_gave[l.asset_id] = (out.member_gave[l.asset_id] ?? new Q(0n)).add(l.amount);
    }
  }
  return out;
}

// ---- the whole fixture ---------------------------------------------------------
export function oracle(FX) {
  const excluded = new Set(FX.excluded_assets);
  const loanClaims = new Set(FX.loans.map((l) => l.claim_id));
  const direct = FX.holdings.filter((h) => !excluded.has(h.asset) && !loanClaims.has(h.claim_id));
  const leaves = lookThrough(FX.wrapped);
  const nav = sum(leaves.map((l) => l.value));
  const byAccount = {};
  for (const L of ["A", "B"]) {
    const coll = sum(FX.loans.filter((l) => l.account === L && l.side === "collateral").map((l) => Q.of(l.value_usd)));
    const debt = sum(FX.loans.filter((l) => l.account === L && l.side === "debt").map((l) => Q.of(l.value_usd)));
    const holdings = sum([...direct.filter((h) => h.account === L).map((h) => Q.of(h.value)), ...leaves.filter((x) => x.account === L).map((x) => x.value)]).add(coll);
    byAccount[L] = { holdings, debt, coll };
  }
  const kinds = {};
  for (const x of [...leaves, ...direct.map((h) => ({ kind: "holding", value: Q.of(h.value) }))]) kinds[x.kind] = (kinds[x.kind] ?? new Q(0n)).add(x.value);
  const scen = { baseline: accountLoans(FX.loans) };
  for (const s of FX.scenarios) {
    const shocks = s.account ? { [s.account]: s.shock } : { A: s.shock, B: s.shock };
    scen[s.id] = accountLoans(FX.loans, shocks);
  }
  return {
    scenarios: scen,
    pooled_hf: pooledHf(FX.loans),
    nav, leaves, direct_total: sum(direct.map((h) => Q.of(h.value))),
    by_account: byAccount,
    kind_subtotals: kinds,
    lending_subtotals: { collateral: sum(FX.loans.filter((l) => l.side === "collateral").map((l) => Q.of(l.value_usd))), debt: sum(FX.loans.filter((l) => l.side === "debt").map((l) => Q.of(l.value_usd))) },
    availability: {
      pending: sum(leaves.filter((l) => l.kind === "pending_withdrawal").map((l) => l.value)),
      receivable: sum(leaves.filter((l) => l.kind === "fee_receivable").map((l) => l.value)),
      restricted: sum(leaves.filter((l) => l.kind === "margin_restricted").map((l) => l.value)),
    },
    flows: classifyFlows(FX.movements, FX.accounts),
    position_rows: { total: FX.holdings.length - 1 + leaves.length + FX.loans.length, excluded: FX.holdings.filter((h) => excluded.has(h.asset)).length },
  };
}
