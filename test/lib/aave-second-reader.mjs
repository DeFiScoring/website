/* A second reading of the Aave V3 rules, for the version checks (#790).
 *
 * It shares no code with worker/lib: the maths, the state and the control flow
 * are written again here, in the shape of the Solidity (one pool with token
 * ledgers, a user-configuration set, GenericLogic, LiquidationLogic) and not of
 * the replay. It is itself checked against numbers the compiled contracts gave
 * (test/fixtures/lending-pilot/aave-solidity-vectors.json).
 *
 *   core     aave/aave-v3-core@v1.19.4             contract version 3.0
 *   origin   aave-dao/aave-v3-origin@v3.1.0 to v3.7.0
 *
 * It trusts its input: it has no withholding, so it is no use on real data.
 */
const E27 = 10n ** 27n, E18 = 10n ** 18n, PCT = 10000n;

// WadRayMath and PercentageMath: the plain forms round half up, the others say which way.
const near = (x, y) => (x + y / 2n) / y;
const down = (x, y) => x / y;
const up = (x, y) => (x === 0n ? 0n : (x - 1n) / y + 1n);

export class SecondReader {
  constructor(manifest) {
    this.m = manifest;
    this.v = Number(manifest.implementation.contract_version.split(".")[1]);
    const directed = this.v >= 5;   // TokenMath.sol, origin v3.5.0
    this.token = directed
      ? { aMint: down, aBurn: up, aMove: up, vMint: up, vBurn: down, aBal: down, vBal: up }
      : { aMint: near, aBurn: near, aMove: near, vMint: near, vBurn: near, aBal: near, vBal: near };
    this.debtValue = directed ? up : down;
    this.aTok = new Map(); this.vTok = new Map(); this.sTok = new Map(); this.collateralOn = new Map();
    this.index = new Map(Object.entries(manifest.start_state.indices).map(([r, i]) => [r, [BigInt(i.liquidity_index), BigInt(i.variable_borrow_index)]]));
    this.ceilingUsed = new Map(Object.entries(manifest.start_state.isolation_debt ?? {}).map(([r, x]) => [r, BigInt(x)]));
    this.mode = { ...(manifest.start_state.emode ?? {}) };
    this.deficit = {};
    this.now = BigInt(manifest.block_times?.[manifest.start_state.block] ?? 0);
    for (const e of [...manifest.events].sort((x, y) => x.block - y.block || x.log_index - y.log_index)) { this.now = BigInt(manifest.block_times?.[e.block] ?? 0); this.log(e); }
    this.now = BigInt(manifest.block_times?.[manifest.cutoff.block] ?? 0);
  }

  // ---- ledgers ----
  static key(who, r) { return `${who}/${r}`; }
  move(ledger, who, r, by) { const k = SecondReader.key(who, r), x = (ledger.get(k) ?? 0n) + by; if (x < 0n) throw new Error(`underflow ${k}`); ledger.set(k, x); }
  scaledA(who, r) { return this.aTok.get(SecondReader.key(who, r)) ?? 0n; }
  scaledV(who, r) { return this.vTok.get(SecondReader.key(who, r)) ?? 0n; }
  aBalance(who, r) { return this.token.aBal(this.scaledA(who, r) * this.index.get(r)[0], E27); }
  vBalance(who, r) { return this.token.vBal(this.scaledV(who, r) * this.index.get(r)[1], E27); }
  aMint(who, r, x) { this.move(this.aTok, who, r, this.token.aMint(x * E27, this.index.get(r)[0])); }
  aBurn(who, r, x) { this.move(this.aTok, who, r, -this.token.aBurn(x * E27, this.index.get(r)[0])); }
  aSend(from, to, r, x) { const s = this.token.aMove(x * E27, this.index.get(r)[0]); this.move(this.aTok, from, r, -s); this.move(this.aTok, to, r, s); }
  vMint(who, r, x) { this.move(this.vTok, who, r, this.token.vMint(x * E27, this.index.get(r)[1])); }
  vBurn(who, r, x) { this.move(this.vTok, who, r, -this.token.vBurn(x * E27, this.index.get(r)[1])); }
  uses(who, r) { return this.collateralOn.get(SecondReader.key(who, r)) === true; }

  // ---- StableDebtToken.sol and MathUtils.calculateCompoundedInterest, core v1.19.4 ----
  growth(rate, from) {
    const dt = this.now - from, year = 365n * 24n * 3600n;
    if (dt === 0n) return E27;
    const minus1 = dt - 1n, minus2 = dt > 2n ? dt - 2n : 0n;
    const sq = near(rate * rate, E27) / (year * year), cube = near(sq * rate, E27) / year;
    return E27 + rate * dt / year + dt * minus1 * sq / 2n + dt * minus1 * minus2 * cube / 6n;
  }
  sBalance(who, r) { const u = this.sTok.get(SecondReader.key(who, r)); return u && u.principal !== 0n ? near(u.principal * this.growth(u.rate, u.stamp), E27) : 0n; }
  sMint(who, r, x, rate) {
    const was = this.sBalance(who, r), u = this.sTok.get(SecondReader.key(who, r)) ?? { rate: 0n }, giga = 1000000000n;
    const top = near(u.rate * (was * giga), E27) + near(x * giga * rate, E27);
    this.sTok.set(SecondReader.key(who, r), { principal: was + x, rate: near(top * E27, (was + x) * giga), stamp: this.now });
  }
  sBurn(who, r, x) {
    const was = this.sBalance(who, r), u = this.sTok.get(SecondReader.key(who, r));
    if (x > was) throw new Error("stable burn exceeds balance");
    this.sTok.set(SecondReader.key(who, r), x === was ? { principal: 0n, rate: 0n, stamp: 0n } : { principal: was - x, rate: u.rate, stamp: this.now });
  }

  // ---- UserConfiguration.getIsolationModeState, IsolationModeLogic ----
  ceiling(r) { return this.v <= 6 ? BigInt(this.m.reserves[r].debt_ceiling ?? 0) : 0n; }
  isolation(who) { const on = Object.keys(this.m.reserves).filter((r) => this.uses(who, r)); return on.length === 1 && this.ceiling(on[0]) !== 0n ? on[0] : undefined; }
  counted(r, x) { return x / 10n ** BigInt(this.m.reserves[r].decimals - 2); }
  addIsolated(who, r, x) { const c = this.isolation(who); if (c) this.ceilingUsed.set(c, (this.ceilingUsed.get(c) ?? 0n) + this.counted(r, x)); }
  cutIsolated(c, r, x) { if (!c) return; const left = (this.ceilingUsed.get(c) ?? 0n) - this.counted(r, x); this.ceilingUsed.set(c, left > 0n ? left : 0n); }

  log(e) {
    const x = e.amount === undefined ? 0n : BigInt(e.amount), who = e.account, r = e.reserve;
    if (e.type === "index_update") this.index.set(r, [BigInt(e.liquidity_index), BigInt(e.variable_borrow_index)]);
    else if (e.type === "supply") this.aMint(who, r, x);
    else if (e.type === "withdraw") this.aBurn(who, r, x);
    else if (e.type === "transfer") this.aSend(e.from, e.to, r, x);
    else if (e.type === "collateral") this.collateralOn.set(SecondReader.key(who, r), e.enabled);
    else if (e.type === "borrow") { this.vMint(who, r, x); this.addIsolated(who, r, x); }
    else if (e.type === "repay") { this.vBurn(who, r, x); this.cutIsolated(this.isolation(who), r, x); }
    else if (e.type === "emode_set") this.mode[who] = e.category;
    else if (e.type === "stable_borrow") { this.sMint(who, r, x, BigInt(e.rate)); this.addIsolated(who, r, x); }
    else if (e.type === "stable_repay") { this.sBurn(who, r, x); this.cutIsolated(this.isolation(who), r, x); }
    else if (e.type === "stable_rebalance") { const all = this.sBalance(who, r); this.sBurn(who, r, all); this.sMint(who, r, all, BigInt(e.rate)); }
    else if (e.type === "rate_swap" && e.to === "variable") { const all = this.sBalance(who, r); this.sBurn(who, r, all); this.vMint(who, r, all); }
    else if (e.type === "rate_swap") { const all = this.vBalance(who, r); this.vBurn(who, r, all); this.sMint(who, r, all, BigInt(e.rate)); }
    else throw new Error(`second reader: ${e.type}`);
  }

  // ---- eMode ----
  category(who) { const id = this.mode[who] ?? 0; return id === 0 ? undefined : { id, ...this.m.emode_categories[id] }; }
  listed(map, r) { return map !== undefined && (BigInt(map) / 2n ** BigInt(this.m.reserves[r].reserve_id)) % 2n === 1n; }
  covers(cat, r) { return cat !== undefined && (this.v <= 1 ? this.m.reserves[r].emode_category === cat.id : this.listed(cat.collateral_bitmap, r)); }
  price(key) { return BigInt(this.m.oracle_rounds[key].price); }
  /** The category's feed, where the version has one and the category names it. */
  feed(cat) { return this.v <= 1 && cat && cat.price_source ? cat.price_source : undefined; }

  /** GenericLogic.calculateUserAccountData. */
  account(who) {
    const cat = this.category(who);
    let collateral = 0n, debt = 0n, sumLt = 0n, sumLtv = 0n;
    for (const [r, cfg] of Object.entries(this.m.reserves)) {
      const unit = 10n ** BigInt(cfg.decimals), inside = this.covers(cat, r);
      const price = this.price((inside && this.feed(cat)) || r);
      if (this.uses(who, r) && (this.v >= 6 || cfg.lt_bps !== 0)) {
        const worth = this.aBalance(who, r) * price / unit;
        collateral += worth;
        sumLt += worth * BigInt(inside ? cat.lt_bps : cfg.lt_bps);
        let ltv = inside ? cat.ltv_bps : cfg.ltv_bps;
        if (this.v <= 5 && cfg.ltv_bps === 0) ltv = 0;
        if (this.v >= 6 && inside && this.listed(cat.ltvzero_bitmap, r)) ltv = 0;
        if (this.v >= 7 && !inside && cat?.isolated) ltv = 0;
        sumLtv += worth * BigInt(ltv);
      }
      debt += this.debtValue((this.vBalance(who, r) + this.sBalance(who, r)) * price, unit);
    }
    const avgLt = collateral ? sumLt / collateral : 0n, avgLtv = collateral ? sumLtv / collateral : 0n;
    let hf = null;
    if (debt !== 0n) hf = this.v >= 5 ? near(sumLt * E18, debt) / PCT : near(near(collateral * avgLt, PCT) * E18, debt);
    return { collateral, debt, avgLt, avgLtv, hf };
  }

  /** LiquidationLogic.executeLiquidationCall: { revert } or what it moved, with the ledgers changed. */
  liquidate({ account: who, collateral_reserve: c, debt_reserve: d, debt_to_cover }) {
    const { v } = this, before = this.account(who), cc = this.m.reserves[c], dc = this.m.reserves[d], cat = this.category(who);
    const holds = this.aBalance(who, c), variable = this.vBalance(who, d), owes = variable + this.sBalance(who, d);
    if (before.hf === null || before.hf >= E18) return { revert: "hf" };
    if (!this.uses(who, c) || (v <= 5 && cc.lt_bps === 0)) return { revert: "collateral" };
    if (owes === 0n) return { revert: "debt" };
    const inside = this.covers(cat, c), bonus = BigInt(inside ? cat.liquidation_bonus_bps : cc.liquidation_bonus_bps), feeRate = BigInt(cc.liquidation_protocol_fee_bps);
    const pc = this.price((inside && this.feed(cat)) || c), pd = this.price(this.feed(cat) || d), uc = 10n ** BigInt(cc.decimals), ud = 10n ** BigInt(dc.decimals);
    const small = 2000_00000000n, crumbs = 1000_00000000n, high = before.hf > 95n * E18 / 100n;

    let most = owes;
    if (v <= 2) { if (high) most = near(owes * 5000n, PCT); }
    else if (high && holds * pc / uc >= small && this.debtValue(owes * pd, ud) >= small) {
      const half = near(before.debt * 5000n, PCT);
      if (this.debtValue(owes * pd, ud) > half) most = half * ud / pd;
    }
    let pay = debt_to_cover === "max" || BigInt(debt_to_cover) > most ? most : BigInt(debt_to_cover);

    // _calculateAvailableCollateralToLiquidate
    let take = (v >= 7 ? down : near)((pd * pay * uc) / (pc * ud) * bonus, PCT);
    if (take > holds) { take = holds; pay = (v >= 5 ? up : near)((pc * take * ud) / (pd * uc) * PCT, bonus); }
    let fee = 0n;
    if (feeRate !== 0n) fee = v >= 7 ? up((take - down(take * PCT, bonus)) * feeRate, PCT) : near((take - near(take * PCT, bonus)) * feeRate, PCT);
    const toLiquidator = take - fee;
    if (v >= 3 && pay < owes && take < holds && (this.debtValue((owes - pay) * pd, ud) < crumbs || (holds - take) * pc / uc < crumbs)) return { revert: "dust" };

    let bare = false, gone = take === holds;
    if (v >= 3 && v <= 6) bare = take * pc / uc === before.collateral;
    if (v >= 7) {
      const li = this.index.get(c)[0], had = this.scaledA(who, c);
      let spent = up(toLiquidator * E27, li) + up(fee * E27, li);
      if (spent >= had) { spent = had; gone = true; } else gone = false;
      bare = down(spent * li, E27) * pc / uc === before.collateral;
    }
    if (gone || (v >= 7 && bare)) this.collateralOn.set(SecondReader.key(who, c), false);

    // _burnDebtTokens: variable debt first, then stable; the whole debt when nothing is left to seize.
    const written = {};
    if (bare) {
      this.vBurn(who, d, owes);
      if (owes > pay) written[d] = owes - pay;
    } else if (pay > variable) { if (variable > 0n) this.vBurn(who, d, variable); this.sBurn(who, d, pay - variable); }
    else this.vBurn(who, d, pay);
    if (v <= 2) this.cutIsolated(this.isolation(who), d, pay); else if (this.ceiling(c) !== 0n) this.cutIsolated(c, d, pay);

    this.aBurn(who, c, toLiquidator);
    let sent = fee;
    if (fee !== 0n) {
      const li = this.index.get(c)[0], left = this.scaledA(who, c);
      if (this.token.aMove(fee * E27, li) > left) sent = this.token.aBal(left * li, E27);
      this.aSend(who, "treasury", c, sent);
    }
    if (bare) for (const r of Object.keys(this.m.reserves)) { const all = this.vBalance(who, r); if (r !== d && all !== 0n) { this.vBurn(who, r, all); written[r] = all; } }
    return { paid: pay, to_liquidator: toLiquidator, fee, fee_sent: sent, collateral_gone: gone || (v >= 7 && bare), deficits: written };
  }

  /** Everything the checks compare, as plain strings. */
  state(who = "borrower") {
    const a = this.account(who), text = (x) => (x === null ? null : String(x));
    return {
      balances: Object.fromEntries(Object.keys(this.m.reserves).map((r) => [r, [this.scaledA(who, r), this.aBalance(who, r), this.scaledV(who, r), this.vBalance(who, r), this.sBalance(who, r)].map(String)])),
      account: [a.collateral, a.debt, a.avgLtv, a.avgLt, a.hf].map(text),
      isolation: Object.fromEntries([...this.ceilingUsed].filter(([r]) => this.ceiling(r) !== 0n).map(([r, x]) => [r, String(x)])),
    };
  }
}
