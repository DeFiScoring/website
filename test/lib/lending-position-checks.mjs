// C6 (#790) + C7 (#791) + C11 (#795), called from test/lending-pilot.mjs.
//
//   1. inputs the replay and the look-through must refuse;
//   2. replay → position legs → exact LTV and health factor;
//   3. a second program, scripts/oracle/lending_position_oracle.py, that
//      reconstructs the same positions from the same manifests. It shares no
//      code with the modules. Without python3 that part prints NOT RUN.
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as AR from "../../worker/lib/lending/aave-replay.js";
import * as MO from "../../worker/lib/lending/morpho-lookthrough.js";
import { positionMeasures } from "../../worker/lib/position-math.js";

const clone = (x) => JSON.parse(JSON.stringify(x));
const RAY = 10n ** 27n;
const N_RANDOM = Number(process.env.ORACLE_RANDOM ?? 250), SEED = Number(process.env.ORACLE_SEED ?? 20261223);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }; }
const hashAt = (b) => `fx-h-${b}`;

/** A two-reserve manifest at index 1, so a boundary is exact in smallest units. */
function flat({ supply, debt, lt = 8000, coll = {}, events = [] }) {
  const reserve = (decimals, lt_bps) => ({ decimals, asset_mode: "standard", emode_category: 0, ltv_bps: Math.max(0, lt_bps - 500), lt_bps, metadata_observation: "obs:meta" });
  const one = { liquidity_index: String(RAY), variable_borrow_index: String(RAY) };
  return {
    schema: AR.MANIFEST_SCHEMA, chain_id: 1, market: "fx-flat", pool: "fx-pool", addresses_provider: "fx-provider", abi: { id: "fx-abi", digest: "fx-abi-1" },
    implementation: { id: "fx-impl", contract_version: "3.0", code_hash: "fx-code", valid_from_block: 0, valid_to_block: 1000 },
    cutoff: { block: 100, hash: hashAt(100) }, headers: Object.fromEntries([0, 50, 100].map((b) => [b, hashAt(b)])), ranges: [[1, 100]],
    reserves: { COL: reserve(6, lt), DBT: reserve(6, 7500) },
    oracle_rounds: { COL: { round_id: "c", price: "100000000", block: 90 }, DBT: { round_id: "d", price: "100000000", block: 90 } },
    start_state: { available: true, block: 0, hash: hashAt(0), indices: { COL: one, DBT: one }, accounts: { a: { COL: { scaled_supply: String(supply), scaled_debt: "0", collateral: true, ...coll }, DBT: { scaled_supply: "0", scaled_debt: String(debt), collateral: false } } } },
    events, governance: [], reads: [],
  };
}

/** A seeded manifest: 3 reserves, 3 accounts, up to 14 events, an executed and a proposed change. */
function randomManifest(r) {
  const int = (n) => Math.floor(r() * n), pick = (xs) => xs[int(xs.length)];
  const names = ["R0", "R1", "R2"], accts = ["a", "b", "c"], dec = [6, 8, 18];
  const index = () => (RAY + (RAY * BigInt(int(400_000))) / 1_000_000n + BigInt(int(1e9))).toString();
  const amount = (i, max) => String(BigInt(1 + int(max)) * 10n ** BigInt(dec[i] - 3) + BigInt(int(997)));
  const m = {
    ...flat({ supply: 0, debt: 0 }), market: "fx-random",
    headers: Object.fromEntries(Array.from({ length: 101 }, (_, b) => [b, hashAt(b)])),
    reserves: Object.fromEntries(names.map((n, i) => [n, { decimals: dec[i], asset_mode: "standard", emode_category: 0, ltv_bps: 7000, lt_bps: pick([0, 7000, 7800, 8250, 9300]), metadata_observation: `obs:${n}` }])),
    oracle_rounds: Object.fromEntries(names.map((n) => [n, { round_id: n, price: String(1 + int(4e9) * (1 + int(90))), block: 95 }])),
    start_state: {
      available: true, block: 0, hash: hashAt(0),
      indices: Object.fromEntries(names.map((n) => [n, { liquidity_index: index(), variable_borrow_index: index() }])),
      accounts: Object.fromEntries(accts.map((a) => [a, Object.fromEntries(names.map((n, i) => [n, { scaled_supply: amount(i, 9e6), scaled_debt: r() < 0.5 ? amount(i, 4e6) : "0", collateral: r() < 0.7 }]))])),
    },
  };
  const n = int(15);
  for (let k = 0; k < n; k++) {
    const block = 1 + int(99), i = int(3), base = { id: `e${k}`, block, log_index: k, hash: hashAt(block), reserve: names[i] };
    const small = amount(i, 900);
    m.events.push(pick([
      { ...base, type: "supply", account: pick(accts), amount: small },
      { ...base, type: "borrow", account: pick(accts), amount: small },
      { ...base, type: "collateral", account: pick(accts), enabled: r() < 0.5 },
      { ...base, type: "transfer", from: "a", to: "b", amount: String(1 + int(900)) },
      { ...base, type: "withdraw", account: pick(accts), amount: String(1 + int(900)) },
      { ...base, type: "index_update", liquidity_index: index(), variable_borrow_index: index() },
    ]));
  }
  // A liquidation of c by a, in aTokens or in the asset itself.
  if (r() < 0.6) m.events.push({ id: "liq", block: 99, log_index: 90, hash: hashAt(99), type: "liquidation", borrower: "c", liquidator: "a", collateral_reserve: "R1", debt_reserve: "R0", collateral_seized: String(1 + int(900)), debt_to_cover: r() < 0.5 ? "0" : String(1 + int(900)), receive_a_token: r() < 0.5 });
  // Indices only grow, in log order.
  const last = Object.fromEntries(names.map((x) => [x, { ...m.start_state.indices[x] }]));
  for (const e of [...m.events].sort((a, b) => a.block - b.block || a.log_index - b.log_index)) if (e.type === "index_update") {
    for (const k of ["liquidity_index", "variable_borrow_index"]) e[k] = last[e.reserve][k] = String(BigInt(last[e.reserve][k]) + BigInt(int(1e9)) * 10n ** 16n);
  }
  m.governance = [
    { id: "x", type: "execution", reserve: pick(names), block: 40, hash: hashAt(40), lt_bps: pick([0, 6500, 8100]) },
    { id: "p", type: "proposal", reserve: pick(names), block: 60, hash: hashAt(60), lt_bps: 100 },
  ];
  // Two changes of one reserve in one block: the later log wins, whatever the list order.
  if (r() < 0.3) m.governance.unshift({ ...m.governance[0], id: "y", log_index: 7, lt_bps: 7100 });
  return m;
}

export function lendingPositionChecks({ check, root, raw, morpho }) {
  const run = (m) => AR.replay(AR.sealManifest(m));
  const has = (x, code) => x.reasons.some((r) => r.code === code);
  const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(String(e.message)); } };
  const good = run(clone(raw));

  // ── 1. refused inputs ──
  for (const price of ["0", "-5"]) {
    const m = clone(raw); m.oracle_rounds.USDC.price = price;
    const x = run(m);
    check(`#790 a price of ${price} on the debt asset withholds the account; it never reads as no debt`, has(x, "missing_reserve_price") && x.aggregates.accounts["acct-1"].withheld && x.aggregates.reserves.USDC.withheld && x.status === "partial", x.aggregates);
  }
  {
    const m = clone(raw), e = m.events.find((v) => v.type === "supply");
    m.events.push(clone(e));
    const x = run(m);
    check("#790 a log delivered twice is applied once and withholds its reserve", has(x, "duplicate_event") && x.aggregates.reserves[e.reserve].withheld && x.balances[e.account][e.reserve].supply === good.balances[e.account][e.reserve].supply, x.reasons);
    const m2 = clone(raw); m2.events.push({ ...clone(e), id: "renamed" });
    check("#790 a duplicate is found by block and log index even under another id", has(run(m2), "duplicate_event"));
  }
  {
    const m = clone(raw); Object.assign(m.reads[0], { after_event: "no-such-event", supply: "1" });
    const x = run(m);
    check("#790 a read tied to no event is reported, not skipped", has(x, "unanchored_read") && x.aggregates.reserves[m.reads[0].reserve].withheld, x.reasons);
  }
  {
    const m = clone(raw), b = m.events[0].block;
    delete m.headers[b];
    for (const y of [...m.events, ...m.reads, ...m.governance]) if (y.block === b) delete y.hash;
    check("#790 a block with no recorded hash on either side is not a match", has(run(m), "mixed_block_hash"));
  }
  {
    const x = run({ ...clone(raw), reads: [] });
    check("#790 coverage says how many balances were compared with a read: all of them in the fixture, none without reads",
      good.reconciliation_coverage.compared === good.reconciliation_coverage.balances && x.reconciliation_coverage.compared === 0 && x.reconciliation_coverage.uncompared.length === x.reconciliation_coverage.balances, [good.reconciliation_coverage, x.reconciliation_coverage]);
  }
  for (const [scope, edit] of [["cutoff", (m) => { m.cutoff.hash = "fx-other-branch"; }], ["start", (m) => { m.start_state.hash = "fx-other-branch"; }]]) {
    const m = clone(raw); edit(m);
    const x = run(m);
    check(`#790 a ${scope} on another branch withholds everything; no health factor is given`, x.status === "withheld" && has(x, "mixed_block_hash") && Object.values(x.aggregates.accounts).every((a) => a.withheld) && Object.values(x.aggregates.reserves).every((a) => a.withheld), x.aggregates);
  }
  {
    const m = clone(raw); m.reserves.WETH.emode_category = 1;
    const x = run(m);
    check("#790 a reserve in an eMode category is refused, not computed with the standard threshold", has(x, "unsupported_asset_mode") && x.aggregates.reserves.WETH.withheld && x.aggregates.accounts["acct-1"].withheld, x.reasons);
  }
  {
    const liq = (v) => { const m = clone(raw), e = m.events.find((y) => y.type === "liquidation"); if (v === undefined) delete e.receive_a_token; else e.receive_a_token = v; m.reads = m.reads.filter((rd) => rd.after_event !== e.id); return run(m); };
    const paid = liq(false), tokens = liq(true), unsaid = liq(undefined);
    check("#790 a liquidator paid in the asset gets no aTokens; the borrower's loss is the same", !paid.balances["acct-liq"]?.WETH && tokens.balances["acct-liq"].WETH.supply !== "0" && paid.balances["acct-1"].WETH.supply === tokens.balances["acct-1"].WETH.supply, paid.balances);
    check("#790 a liquidation that does not say how it was paid withholds the collateral reserve", has(unsaid, "liquidation_mode_unstated") && unsaid.aggregates.reserves.WETH.withheld, unsaid.reasons);
  }
  {
    const m = clone(raw); m.events.find((e) => e.id === "e08").variable_borrow_index = "1081000000000000000000000000"; m.reads = [];
    check("#790 a borrow index that falls withholds its reserve", has(run(m), "index_decreased") && run(m).aggregates.reserves.USDC.withheld, run(m).reasons);
    const lim = (limits) => run({ ...clone(raw), limits });
    check("#790 the age of the last index and price is always reported", good.freshness.reserves.USDC.index_lag_blocks === 200 && good.freshness.reserves.USDC.oracle_lag_blocks === 10 && good.freshness.limits.index_lag_blocks === null, good.freshness);
    check("#790 an index or price older than the manifest's own limit is refused", has(lim({ index_lag_blocks: 199 }), "stale_index") && has(lim({ oracle_lag_blocks: 4 }), "stale_price") && lim({ index_lag_blocks: 200, oracle_lag_blocks: 10 }).status === "complete");
    for (const [name, block] of [["no block", undefined], ["a null block", null], ["a block that is not a number", "unknown"]]) for (const limits of [undefined, { oracle_lag_blocks: 100 }]) {
      const p = clone(raw); p.limits = limits; p.oracle_rounds.USDC.block = block;
      const x = run(p);
      check(`#790 a price with ${name} is not a price at the cutoff${limits ? ", also under an age limit" : ""}`, x.status !== "complete" && has(x, "missing_reserve_price") && x.aggregates.reserves.USDC.withheld && x.aggregates.accounts["acct-1"].withheld && !x.reasons.some((r) => r.code === "missing_reserve_price" && r.at.reserve !== "USDC"), [x.status, x.reasons]);
    }
    const g = clone(raw), x1 = g.governance.find((v) => v.type === "execution");
    g.governance.push({ ...x1, id: "gov-x2", lt_bps: 7000 });
    check("#790 two rule changes at one log position have no order, so the reserve is withheld", has(run(g), "ambiguous_rule_order") && run(g).aggregates.reserves.WETH.withheld, run(g).reasons);
    g.governance.at(-1).log_index = 1;
    check("#790 with log positions the later change is in force", AR.ltAt(g, "WETH", 21000000) === 7000 && run(g).status === "complete", run(g).reasons);
  }
  {
    const m = MO.openMarket(morpho.markets[0]), snap = () => JSON.stringify(m, (k, v) => (typeof v === "bigint" ? String(v) : v));
    MO.act(m, { t: m.lastUpdate, who: "s", kind: "supply", assets: "1000" });
    MO.act(m, { t: m.lastUpdate, who: "b", kind: "borrow", assets: "900" });
    const before = snap(), t = m.lastUpdate + 1000;
    check("#795 a refused borrow, withdrawal, repayment or negative amount changes nothing", throws(() => MO.act(m, { t, who: "new", kind: "borrow", assets: "200" }), /insufficient_liquidity/)
      && throws(() => MO.act(m, { t, who: "s", kind: "withdraw", assets: "500" }), /insufficient_liquidity/) && throws(() => MO.act(m, { t, who: "b", kind: "repay", assets: "5000" }), /repay_exceeds_debt/)
      && throws(() => MO.act(m, { t, who: "s", kind: "supply", assets: "-1" }), /negative_amount/) && snap() === before, [before, snap()]);
    check("#795 a market with a protocol fee is withheld; the fee is not modelled", MO.openMarket({ ...morpho.markets[0], fee_wad: "100000000000000000" }).reason === "unsupported_market_fee" && !MO.openMarket({ ...morpho.markets[0], fee_wad: "0" }).withheld);
  }
  {
    const mk = () => { const m = MO.openMarket(morpho.markets[0]); for (const a of morpho.actions.filter((v) => v.market === m.id)) MO.act(m, a); return m; };
    const m = mk();
    check("#795 accruing to an earlier time is refused, so no interval is charged twice", throws(() => MO.accrue(m, m.lastUpdate - 1), /accrual_out_of_order/));
    const bad = MO.openMarket({ ...morpho.markets[0], params: { ...morpho.markets[0].params, lltv: "1" } });
    const v = { ...morpho.vault, allocations: {} };
    check("#795 a withheld market withholds the look-through instead of throwing", MO.lookThrough({ markets: { x: bad }, vault: v, holder: "holder-1" }).reason === "unknown_market_configuration");
    check("#795 a holder with more shares than the vault has issued is withheld", MO.lookThrough({ markets: { [m.id]: m }, vault: { ...v, total_shares: "1", holders: { "holder-1": "2" } }, holder: "holder-1" }).reason === "vault_shares_inconsistent");
  }

  // ── 2. the exact position from the replay ──
  const exact = (m, account) => {
    const sealed = AR.sealManifest(m), x = AR.replay(sealed), l = AR.positionLegs(sealed, x, account);
    return { run: x, legs: l, pos: l.withheld ? null : positionMeasures({ legs: l.legs, as_of: l.as_of }) };
  };
  for (const [name, debt, relation] of [["one unit below", 8000_000001n, "below"], ["exactly", 8000_000000n, "at"], ["one unit above", 7999_999999n, "above"]]) {
    const { pos } = exact(flat({ supply: 10000_000000n, debt }), "a");
    check(`#791 ${name} health factor 1 from replayed balances → ${relation}`, pos.relation === relation && pos.health_factor.display === (relation === "below" ? "0.99" : "1.00") && (relation !== "at" || (pos.ltv.exact === "4/5" && pos.health_factor.exact === "1/1")), pos);
  }
  {
    const m = flat({ supply: 100_000000n, debt: 70_000000n });
    m.reserves.ZERO = { ...m.reserves.COL, lt_bps: 0 };
    m.oracle_rounds.ZERO = m.oracle_rounds.COL;
    m.start_state.indices.ZERO = m.start_state.indices.COL;
    m.start_state.accounts.a.ZERO = { scaled_supply: "100000000", scaled_debt: "0", collateral: true };
    const { run: x, pos } = exact(m, "a");
    check("#790 collateral with a zero threshold is left out: LTV 70%, not 35%", x.aggregates.accounts.a.collateral_base === "10000000000" && pos.ltv.exact === "7/10", [x.aggregates.accounts.a, pos.ltv]);
    m.oracle_rounds.DBT.price = "0";
    const w = exact(m, "a").legs;
    check("#791 a withheld account has reasons and no legs", w.withheld && w.reasons.includes("missing_reserve_price:DBT") && !("legs" in w), w);
    const other = AR.sealManifest(flat({ supply: 1n, debt: 0n }));
    check("#791 a run is not combined with another manifest", AR.positionLegs(other, x, "a").reasons.join() === "manifest_mismatch");
  }

  // ── 3. the independent program ──
  if (spawnSync("python3", ["--version"]).status !== 0) { console.log("NOT RUN  #790 #791 independent oracle: python3 not available"); return; }
  const r = rng(SEED), cases = [clone(raw)];
  for (const d of [-1n, 0n, 1n]) cases.push(flat({ supply: 10000_000000n, debt: 8000_000000n + d }));
  let rejected = 0;
  while (cases.length < N_RANDOM + 4 && rejected < N_RANDOM) { const m = randomManifest(r); try { run(m); cases.push(m); } catch { rejected += 1; } }
  const py = spawnSync("python3", ["-I", path.join(root, "scripts/oracle/lending_position_oracle.py")], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 1 << 28 });
  if (py.status !== 0) { check("#790 #791 the independent oracle ran", false, py.stderr); return; }
  const want = JSON.parse(py.stdout), diffs = [], seen = {};
  let positions = 0;
  cases.forEach((m, i) => {
    for (const [a, w] of Object.entries(want[i])) {
      const { run: x, legs, pos } = exact(m, a);
      positions += 1;
      if (legs.withheld) { diffs.push([i, a, "withheld", legs.reasons]); continue; }
      const g = x.aggregates.accounts[a], empty = pos.outcome === "no_position";
      const got = {
        balances: Object.fromEntries(Object.entries(x.balances[a]).map(([k, b]) => [k, { supply: b.supply, debt: b.debt }])),
        collateral_base: g.collateral_base, debt_base: g.debt_base, avg_lt_bps: g.avg_lt_bps,
        ltv: empty ? null : pos.ltv.exact ?? null, hf: empty ? null : pos.health_factor.exact ?? null,
        hf_wad: g.health_factor_wad, relation: empty ? "no_debt" : pos.relation,
      };
      seen[w.relation] = (seen[w.relation] ?? 0) + 1;
      for (const k of Object.keys(w)) if (JSON.stringify(sorted(w[k])) !== JSON.stringify(sorted(got[k]))) diffs.push([i, a, k, w[k], got[k]]);
      if (!empty && (pos.health_factor.protocol_wad ?? null) !== w.hf_wad) diffs.push([i, a, "protocol_wad", w.hf_wad, pos.health_factor]);
    }
  });
  check(`#790 #791 the independent oracle agrees on balances, LTV, HF and relation for ${positions} positions in ${cases.length} manifests (seed ${SEED})`, diffs.length === 0 && cases.length === N_RANDOM + 4, diffs.slice(0, 4));
  check("#791 the sample covers below, at, above and no debt", ["below", "at", "above", "no_debt"].every((k) => seen[k] > 0), seen);
}
const sorted = (v) => (v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
