// Attempts to make the lending pilot modules give a wrong answer quietly
// (#790, #792, #794, #795, #796). Each case below did so before it was fixed.
// Synthetic inputs only. Run by test/lending-pilot.mjs.
import * as AR from "../../worker/lib/lending/aave-replay.js";
import * as AC from "../../worker/lib/lending/alert-compare.js";
import * as CS from "../../worker/lib/lending/cohort-study.js";
import * as MO from "../../worker/lib/lending/morpho-lookthrough.js";
import * as TP from "../../worker/lib/lending/topology-risk.js";

const D = CS.DAY;

export function lendingAdversarialChecks({ check, fx }) {
  // ── #794: one position's outcome over a longer history ──
  {
    const at = (...events) => CS.classify({ opened_at: 20 * D, observed_until: 200 * D, events: events.map(([day, kind, more]) => ({ t: day * D, kind, ...more })) }, { cutoff: 200 * D, label_maturity_days: 30 });
    const again = at([50, "distress"], [51, "top_up"], [90, "distress"]);
    check("#794 distress that returns after a top-up is distress, not a rescue", again.outcome === "economic_distress" && again.at === 90 * D, again);
    const paidThen = at([40, "repay_full"], [90, "distress"]);
    check("#794 distress after an earlier full repayment is not a repaid position", paidThen.outcome === "economic_distress" && at([40, "repay_full"]).outcome === "repaid", paidThen);
    const gone = at([50, "distress"], [51, "top_up"], [90, "disappeared"]), moved = at([50, "distress"], [51, "top_up"], [90, "migration"]);
    check("#794 a position that leaves unexplained after a top-up is unresolved, never a success", gone.outcome === "unresolved" && moved.outcome === "unresolved", [gone, moved]);
    check("#794 a top-up before the distress does not hide the one that ended it", at([30, "top_up"], [50, "distress"], [51, "top_up"]).outcome === "rescued" && at([30, "top_up"], [50, "distress"]).outcome === "economic_distress");
    check("#794 a full repayment after distress is a rescue, whatever happens later", at([50, "distress"], [51, "repay_full"], [60, "disappeared"]).outcome === "rescued");

    const liq = (...rs) => at(...rs.map(([day, r]) => [day, "liquidation", r === undefined ? {} : { residual_debt: r }]));
    check("#794 residual debt is what the last liquidation left, in both directions", liq([50, "0"], [51, "900"]).residual_debt === "900" && liq([50, "500"], [51, "0"]).residual_debt === "0" && liq([50, "0"], [51, "900"]).at === 50 * D);
    check("#794 a last liquidation with no residual is unknown, not the earlier zero", liq([50, "0"], [51, undefined]).residual_debt === null);
    check("#794 two last liquidations that disagree leave the residual unknown", liq([50, "0"], [50, "7"]).residual_debt === null && liq([50, "7"], [50, "0"]).residual_debt === null && liq([50, "7"], [50, "007"]).residual_debt === "7");

    const doc = fx("cohort-slice.json"), sealed = CS.preregister(doc.prereg), base = CS.runStudy(sealed, doc.slice);
    const twice = structuredClone(doc.slice); twice.positions.push(structuredClone(twice.positions[0]));
    const r = CS.runStudy(sealed, twice);
    check("#794 a position listed twice counts once, and the repeat is a named exclusion", r.manifest.population === base.manifest.population && JSON.stringify(r.manifest.counts) === JSON.stringify(base.manifest.counts) && r.manifest.exclusions.some((e) => e.reason === "duplicate_position"), r.manifest);
    twice.positions.at(-1).events = [];
    const c = CS.runStudy(sealed, twice), flipped = CS.runStudy(sealed, { ...twice, positions: [...twice.positions].reverse() });
    check("#794 two different records of one position are both left out, in either order", c.manifest.population === base.manifest.population - 1 && c.manifest.exclusions.filter((e) => e.reason === "conflicting_duplicate").length === 2 && JSON.stringify(c.manifest.counts) === JSON.stringify(flipped.manifest.counts), c.manifest);
  }

  // ── #790: pins, rules and prices that are not there ──
  {
    const raw = fx("aave-market.json");
    const run = (f) => { const m = structuredClone(raw); f(m); return AR.replay(AR.sealManifest(m)); };
    const none = (x) => Object.values(x.aggregates.accounts).every((a) => a.withheld), has = (x, code) => x.reasons.some((r) => r.code === code);
    const late = run((m) => { m.implementation.valid_from_block = 20999500; });
    check("#790 code that was not yet live at the first replayed block withholds everything", late.status === "withheld" && has(late, "unknown_upgrade") && none(late), late.reasons);
    check("#790 code live from the first replayed block is enough", run((m) => { m.implementation.valid_from_block = m.start_state.block + 1; }).status === "complete");
    for (const [name, f] of Object.entries({ "ABI digest": (m) => { delete m.abi; }, "code hash": (m) => { m.implementation.code_hash = ""; }, pool: (m) => { delete m.pool; }, "addresses provider": (m) => { m.addresses_provider = null; } })) {
      const x = run(f);
      check(`#790 a manifest without its ${name} withholds everything`, x.status === "withheld" && has(x, "unpinned_input") && none(x), x.reasons);
    }
    const rule = run((m) => { m.governance.push({ id: "gov-x9", type: "execution", reserve: "WETH", block: 20999900, hash: "fx-h-20999900", log_index: 5 }); });
    check("#790 an executed change with no threshold withholds its reserve and does not throw", has(rule, "rule_value_missing") && rule.aggregates.reserves.WETH.withheld && !rule.aggregates.reserves.USDC.withheld && rule.aggregates.accounts["acct-1"].withheld, rule.reasons);
    const undated = run((m) => { delete m.oracle_rounds.WETH.block; });
    check("#790 a price round with no block is not a price at the cutoff", has(undated, "missing_reserve_price") && undated.aggregates.accounts["acct-1"].withheld, undated.reasons);
  }

  // ── #792: which warning counts, and a late retraction ──
  {
    const position = { id: "p", wallet: "w", collateral: [{ oracle: "E", amount: 1, lt_bps: 10000 }], debt: [{ oracle: "U", amount: 100 }] };
    const scenario = (updates, more = {}) => ({ id: "s", class: "synthetic", positions: [position], initial_prices: { E: "200", U: "1" }, heartbeat_s: 1e6, horizon_s: 3600, updates: updates.map(([t, round, price]) => ({ oracle: "E", t, round, price: String(price) })), ...more });
    // Warned at 100, cleared at 200, warned again at 3000, eligible at 3100.
    const s = scenario([[100, 1, 105], [200, 2, 200], [3000, 3, 105], [3100, 4, 90]]);
    const all = AC.score(s, AC.run(s, { rule: "shared", delay_s: 12 }));
    check("#792 lead time runs from the warning still standing, not one that had cleared: 85 s, not 2,985 s", all.lead_time_s.all.join() === "85" && all.share_warned_5min_ahead.n === 0, all.lead_time_s);
    const lost = AC.score(s, AC.run(s, { rule: "shared", delay_s: 12, drop: ["E#3"] }));
    check("#792 when the standing warning is lost, the cleared one does not hide the miss", lost.missed.join() === "p" && lost.missed_stressed_debt === "100", lost);
    const r = scenario([[100, 1, 150], [110, 2, 90]], { retracted: ["E#1"] });
    for (const rule of ["shared", "periodic"]) {
      const x = AC.run(r, { rule, delay_s: 12 });
      check(`#792 ${rule}: retracting an older round leaves the later price and its risk event in force`, x.final.p === "eligible" && x.incidents.length === 1 && x.incidents[0].status === "open", x.incidents);
    }
    const both = AC.run(scenario([[100, 1, 90], [110, 2, 90]], { retracted: ["E#1", "E#2"] }), { rule: "shared", delay_s: 12 });
    check("#792 retracting every round returns to the first price", both.final.p === "ok" && both.incidents.every((i) => i.status !== "open"), both.incidents);
  }

  // ── #795: quotes and vault shares that cannot be true ──
  {
    const d = fx("morpho-inputs.json"), mk = Object.fromEntries(d.markets.map((c) => [c.id, MO.openMarket(c)]));
    for (const a of d.actions) MO.act(mk[a.market], a);
    for (const m of Object.values(mk)) MO.accrue(m, d.actions.at(-1).t);
    const m1 = d.markets[0].id;
    for (const price of ["0", "-5"]) {
      const p = MO.positionState(mk[m1], "borrower-1", { market: m1, price });
      check(`#795 a quote of ${price} is a failed feed: no value and no health, not worthless collateral`, p.health.reason === "invalid_quote" && p.collateral_value.reason === "invalid_quote" && p.debt_assets !== "0", p);
    }
    const vault = { ...d.vault, allocations: Object.fromEntries(Object.values(mk).map((m) => [m.id, String(m.positions["vault-1"].supplyShares)])) };
    const look = (v) => MO.lookThrough({ markets: mk, vault: { ...vault, ...v }, holder: "holder-1" });
    check("#795 the pilot vault itself is still looked through", look({}).nav != null);
    const over = String(mk[m1].supplyShares + 1n);
    check("#795 a vault cannot hold more shares than the market issued, or fewer than none", look({ allocations: { ...vault.allocations, [m1]: over } }).reason === "allocation_exceeds_market_supply" && look({ allocations: { ...vault.allocations, [m1]: "-1" } }).reason === "allocation_exceeds_market_supply" && look({ allocations: { [m1]: String(mk[m1].supplyShares) } }).nav != null);
    const { "holder-1": _mine, ...others } = vault.holders;
    check("#795 a holder who was not read is withheld, not counted as holding nothing", look({ holders: others }).reason === "vault_holder_not_read" && look({ holders: others }).unread_shares === String(BigInt(vault.total_shares) - Object.values(others).reduce((a, v) => a + BigInt(v), 0n)) && look({ holders: others }).nav === undefined, look({ holders: others }));
    check("#795 a holder missing from a list that accounts for every share holds nothing", look({ holders: { ...others, someone_else: String(BigInt(vault.total_shares) - Object.values(others).reduce((a, v) => a + BigInt(v), 0n)) } }).vault_value === "0", null);
    check("#795 holders who together hold more than the vault issued are withheld", look({ holders: { ...vault.holders, extra: "1" } }).reason === "vault_shares_inconsistent");
  }

  // ── #796: impossible hub entries, a missing price and a rollback at the same time ──
  {
    const t = fx("topology.json"), hub = () => structuredClone(t.hub_spoke), rep = (o) => ({ event_id: "x", spoke: "fx-spoke-lrt", amount: "10", reporter: "hub", ...o });
    const refused = (reports, reason, first = []) => { const f = hub(); if (first.length) TP.bookDeficit(f, first); const before = JSON.stringify(f), r = TP.bookDeficit(f, reports); return r.ok === false && r.reason === reason && JSON.stringify(f) === before; };
    check("#796 a deficit larger than the spoke's draw is refused, also when split over two events", refused([rep({ amount: "3000000000001" })], "deficit_exceeds_draw") && refused([rep({ amount: "2000000000000" }), rep({ event_id: "y", amount: "2000000000000" })], "deficit_exceeds_draw"));
    check("#796 one event reported for two spokes is a conflict", refused([rep({ spoke: "fx-spoke-main", reporter: "spoke" }), rep({})], "conflicting_deficit_reports"));
    check("#796 a booked event that comes back with another amount is a conflict, not a repeat", refused([rep({ amount: "99" })], "conflicting_deficit_reports", [rep({})]));
    check("#796 a zero or negative deficit and an unknown spoke are refused", refused([rep({ amount: "0" })], "invalid_amount") && refused([rep({ amount: "-1" })], "invalid_amount") && refused([rep({ spoke: "nobody" })], "unknown_spoke"));
    check("#796 a negative or zero draw is refused", ["-100", "0"].every((a) => { const f = hub(), before = JSON.stringify(f); return TP.draw(f, "fx-spoke-lrt", a).reason === "invalid_amount" && JSON.stringify(f) === before; }));
    check("#796 a pool metric without a price is withheld", [undefined, null, "", "0", "-3", "1e3"].every((price) => TP.hookedMetric(t.pool, { observation: { observed_at: 2000, price } }).reason === "missing_price"));
    const recs = [{ id: "a", deployment: "d", verdict: "admitted", effective_at: 5 }, { id: "r", kind: "rollback", deployment: "d", effective_at: 5 }];
    check("#796 a rollback at the same time as an admission wins, in either order", !TP.deploymentEnabled("d", recs).enabled && !TP.deploymentEnabled("d", [...recs].reverse()).enabled);
  }
}
