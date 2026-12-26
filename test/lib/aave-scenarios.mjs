/* Synthetic Aave V3 markets for the version checks (#790). Every name, amount,
 * price, block and time here is made up; none was read from a chain.
 *
 * scenario(version, seed) gives a replay manifest (one borrower's history under
 * the rules of that contract version) and one liquidation to ask about.
 * afterLiquidation() adds the events such a liquidation logs. Nothing here
 * computes a balance: the numbers come from the readers and from the compiled
 * contracts (scripts/oracle/aave-solidity-vectors.mjs).
 */
export const VERSIONS = ["3.0", "3.1", "3.2", "3.3", "3.4", "3.5", "3.6", "3.7"];
const RAY = 10n ** 27n, minor = (v) => Number(v.split(".")[1]);
export const hashAt = (b) => `0x${b.toString(16).padStart(64, "0")}`;
export const START = 100, T0 = 1_700_000_000;

/** A small seeded generator (32-bit xorshift-multiply). */
export function seeded(seed) {
  let a = (seed * 2654435761) >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const DEC = { "COL-A": 18, "COL-B": 8, "DBT-A": 6, "DBT-B": 18 }, USD = { "COL-A": 2000, "COL-B": 50000, "DBT-A": 1, "DBT-B": 4 };
const IDS = { "COL-A": 0, "COL-B": 3, "DBT-A": 5, "DBT-B": 17 };

/**
 * Positions exactly on a liquidation boundary and one unit to either side of it:
 * one collateral and one debt, both 8 decimals at a price of 1.00000000, so one
 * token unit is one unit of the base currency. [collateral, debt, threshold, bonus, asked]
 */
const E8 = 10n ** 8n, D18 = 10n ** 18n;
export const BOUNDARIES = {
  "hf-one-wei-below-1": [2n * D18 - 2n, D18, 5000, 10_500, "max"],
  "hf-exactly-1": [2n * D18, D18, 5000, 10_500, "max"],
  "hf-one-wei-above-1": [2n * D18 + 2n, D18, 5000, 10_500, "max"],
  "hf-one-wei-below-0.95": [19n * D18 / 10n - 2n, D18, 5000, 10_500, "max"],
  "hf-exactly-0.95": [19n * D18 / 10n, D18, 5000, 10_500, "max"],
  "hf-one-wei-above-0.95": [19n * D18 / 10n + 2n, D18, 5000, 10_500, "max"],
  "debt-worth-2000": [2160n * E8, 2000n * E8, 9000, 10_100, "max"],
  "debt-worth-2000-less-one": [2160n * E8, 2000n * E8 - 1n, 9000, 10_100, "max"],
  "collateral-worth-2000": [2000n * E8, 2000n * E8, 9700, 10_100, "max"],
  "collateral-worth-2000-less-one": [2000n * E8 - 1n, 2000n * E8, 9700, 10_100, "max"],
  "debt-left-1000": [4000n * E8, 3000n * E8, 7000, 10_100, 2000n * E8],
  "debt-left-1000-less-one": [4000n * E8, 3000n * E8, 7000, 10_100, 2000n * E8 + 1n],
  "collateral-left-1000": [3000n * E8, 3000n * E8, 9000, 12_500, 1600n * E8],
  "collateral-left-1000-less-one": [3000n * E8, 3000n * E8, 9000, 12_500, 1600n * E8 + 1n],
};

/** One reserve pair with the given terms; the starting point of the hand-made cases. */
export function boundary(version, name) {
  const [supplied, owed, lt_bps, bonus, asked] = BOUNDARIES[name], n = minor(version), one = { liquidity_index: String(RAY), variable_borrow_index: String(RAY) };
  const reserve = (reserve_id, more) => ({ decimals: 8, reserve_id, asset_mode: "standard", lt_bps, ltv_bps: lt_bps - 500, liquidation_bonus_bps: bonus, liquidation_protocol_fee_bps: 1000, borrowable_in_isolation: true, ...(n >= 1 && n <= 3 ? { virtual_accounting: true } : {}), ...(n <= 1 ? { emode_category: 0 } : {}), metadata_observation: `obs:${reserve_id}`, ...more });
  const at = (block, log_index, e) => ({ id: `e${block}-${log_index}`, block, hash: hashAt(block), log_index, account: "borrower", ...e });
  const blocks = [START, START + 1, START + 2], price = { round_id: "round:one", block: START + 2, price: "100000000" };
  const manifest = {
    schema: "aave-replay-manifest/1", chain_id: 1, market: "synthetic-boundary", pool: "syn-pool", addresses_provider: "syn-provider", abi: { id: "syn-abi", digest: "syn-abi-1" },
    implementation: { id: `syn-impl-${version}`, contract_version: version, code_hash: "syn-code", valid_from_block: 0, valid_to_block: 100_000 },
    cutoff: { block: START + 2, hash: hashAt(START + 2) }, headers: Object.fromEntries(blocks.map((b) => [b, hashAt(b)])), ranges: [[START + 1, START + 2]], block_times: Object.fromEntries(blocks.map((b, i) => [b, T0 + 12 * i])),
    reserves: { COL: reserve(0), DBT: reserve(1) }, emode_categories: {}, oracle_rounds: { COL: price, DBT: price },
    start_state: { available: true, block: START, hash: hashAt(START), indices: { COL: one, DBT: one }, accounts: {}, emode: { borrower: 0, peer: 0, liquidator: 0, treasury: 0 } },
    events: [
      at(START + 1, 0, { type: "supply", reserve: "COL", amount: String(supplied) }), at(START + 1, 1, { type: "collateral", reserve: "COL", enabled: true }),
      at(START + 2, 0, { type: "borrow", reserve: "DBT", amount: String(owed) }),
    ],
    governance: [], reads: [],
  };
  return { version, seed: name, manifest, ask: { account: "borrower", debt_reserve: "DBT", collateral_reserve: "COL", debt_to_cover: String(asked) } };
}

/** seed: a number for a generated market, or the name of a boundary case. */
export function scenario(version, seed) {
  if (typeof seed === "string") return boundary(version, seed);
  const n = minor(version), r = seeded(seed * 100 + n);
  const int = (k) => Math.floor(r() * k), chance = (p) => r() < p, pick = (xs) => xs[int(xs.length)];
  const names = Object.keys(DEC), bitmap = n >= 2;
  const isolated = n <= 6 && chance(0.25), inMode = chance(0.55), stable = n === 0 && chance(0.6);
  // An amount worth about `usd` at the round price above, with noise in the last units.
  const worth = (name, usd) => String((BigInt(Math.max(1, Math.round(usd * 1000))) * 10n ** BigInt(DEC[name])) / BigInt(USD[name] * 1000) + BigInt(int(997)));

  const reserves = {};
  for (const name of names) {
    const lt = chance(0.1) ? 0 : 6500 + int(2500), ceiling = isolated && name === "COL-A";
    reserves[name] = {
      decimals: DEC[name], reserve_id: IDS[name], asset_mode: ceiling ? "isolation" : "standard", ...(ceiling ? { debt_ceiling: "900000000" } : {}),
      lt_bps: ceiling ? 7000 : lt, ltv_bps: lt === 0 || chance(0.15) ? 0 : 6000 + int(500),
      liquidation_bonus_bps: 10_100 + int(1400), liquidation_protocol_fee_bps: pick([0, 1000, 2000, 333]),
      borrowable_in_isolation: true, ...(n >= 1 && n <= 3 ? { virtual_accounting: true } : {}),
      ...(bitmap ? {} : { emode_category: 0 }), metadata_observation: `obs:${name}`,
    };
  }
  const categories = {}, bits = (xs) => `0x${xs.reduce((a, x) => a | (1n << BigInt(IDS[x])), 0n).toString(16)}`;
  if (inMode) {
    const lt = 9000 + int(600), members = names.filter(() => chance(0.6)), debts = ["DBT-A", "DBT-B"];
    categories["1"] = { ltv_bps: lt - 200, lt_bps: lt, liquidation_bonus_bps: 10_100 + int(300), observation: "obs:emode-1" };
    if (bitmap) Object.assign(categories["1"], { collateral_bitmap: bits(members), borrowable_bitmap: bits(debts) });
    else {
      categories["1"].price_source = chance(0.4) ? "EMODE-1" : null;
      for (const x of new Set([...members, ...debts])) reserves[x].emode_category = 1;
    }
    if (n >= 6) categories["1"].ltvzero_bitmap = bits(members.filter(() => chance(0.3)));
    if (n >= 7) categories["1"].isolated = chance(0.5);
  }

  const m = {
    schema: "aave-replay-manifest/1", chain_id: 1, market: "synthetic-versions", pool: "syn-pool", addresses_provider: "syn-provider", abi: { id: "syn-abi", digest: "syn-abi-1" },
    implementation: { id: `syn-impl-${version}`, contract_version: version, code_hash: "syn-code", valid_from_block: 0, valid_to_block: 100_000 },
    cutoff: null, headers: { [START]: hashAt(START) }, ranges: null, block_times: { [START]: T0 }, reserves, emode_categories: categories,
    start_state: { available: true, block: START, hash: hashAt(START), indices: {}, accounts: {}, emode: { borrower: inMode ? 1 : 0, peer: 0, liquidator: 0, treasury: 0 }, ...(isolated ? { isolation_debt: { "COL-A": String(int(5000)) } } : {}) },
    events: [], governance: [], reads: [],
  };
  const idx = Object.fromEntries(names.map((x) => [x, [RAY + (RAY * BigInt(int(300_000))) / 1_000_000n + BigInt(int(1e9)), RAY + (RAY * BigInt(int(500_000))) / 1_000_000n + BigInt(int(1e9))]]));
  const say = (x) => ({ liquidity_index: String(idx[x][0]), variable_borrow_index: String(idx[x][1]) });
  for (const x of names) m.start_state.indices[x] = say(x);

  let block = START, log = 0;
  const next = () => { block += 1 + int(50); log = 0; m.headers[block] = hashAt(block); m.block_times[block] = m.block_times[START] + (block - START) * 12 + int(5); };
  const emit = (e) => m.events.push({ id: `e${m.events.length}`, block, hash: hashAt(block), log_index: log++, ...e });
  const accrue = (x) => { for (const i of [0, 1]) idx[x][i] += (idx[x][i] * BigInt(1 + int(2_000_000 + 1_000_000 * i))) / 1_000_000_000n + BigInt(int(1e6)); emit({ type: "index_update", reserve: x, ...say(x) }); };
  const act = (type, reserve, account, usd, more = {}) => { next(); accrue(reserve); emit({ type, reserve, account, amount: worth(reserve, usd), ...more }); };
  const rate = () => String((RAY * BigInt(20 + int(180))) / 1000n + BigInt(int(1e9)));

  const size = pick([700, 1500, 2100, 4500, 20_000, 300_000]) * (0.8 + r() * 0.5);
  const cols = isolated ? ["COL-A"] : chance(0.45) ? ["COL-A", "COL-B"] : [pick(["COL-A", "COL-B"])];
  if (!isolated && chance(0.2)) cols.push("DBT-A");
  for (const c of cols) { act("supply", c, "borrower", size / cols.length); emit({ type: "collateral", account: "borrower", reserve: c, enabled: true }); }
  if (chance(0.3) && !cols.includes("DBT-B")) act("supply", "DBT-B", "borrower", size / 5);       // supplied, not collateral
  act("supply", cols[0], "peer", size);
  const owes = chance(0.4) ? ["DBT-A", "DBT-B"] : [pick(["DBT-A", "DBT-B"])];
  for (const d of owes) act("borrow", d, "borrower", (size * 0.62) / owes.length);
  if (stable) act("stable_borrow", owes[0], "borrower", size * 0.11, { rate: rate() });
  for (let k = 0, steps = 2 + int(6); k < steps; k++) {
    const c = pick(cols), d = pick(owes), small = size * (0.005 + r() * 0.03);
    const kind = pick(["supply", "withdraw", "in", "out", "borrow", "repay", ...(stable ? ["stable_borrow", "stable_repay", "rebalance", "to_variable", "to_stable"] : [])]);
    if (kind === "supply") act("supply", c, "borrower", small);
    else if (kind === "withdraw") act("withdraw", c, "borrower", small);
    else if (kind === "in" || kind === "out") { next(); accrue(c); emit({ type: "transfer", reserve: c, amount: worth(cols[0] === c ? c : cols[0], small), ...(kind === "in" ? { from: "peer", to: "borrower" } : { from: "borrower", to: "peer" }), ...(cols[0] === c ? {} : { reserve: cols[0] }) }); }
    else if (kind === "borrow") act("borrow", d, "borrower", small);
    else if (kind === "repay") act("repay", d, "borrower", small);
    else if (kind === "stable_borrow") act("stable_borrow", owes[0], "borrower", small, { rate: rate() });
    else if (kind === "stable_repay") act("stable_repay", owes[0], "borrower", small / 4);
    else if (kind === "rebalance") { next(); accrue(owes[0]); emit({ type: "stable_rebalance", account: "borrower", reserve: owes[0], rate: rate() }); }
    else if (kind === "to_variable") { next(); accrue(owes[0]); emit({ type: "rate_swap", account: "borrower", reserve: owes[0], to: "variable" }); act("stable_borrow", owes[0], "borrower", small * 3, { rate: rate() }); }
    else { next(); accrue(owes[0]); emit({ type: "rate_swap", account: "borrower", reserve: owes[0], to: "stable", rate: rate() }); act("borrow", owes[0], "borrower", size * 0.25); }
  }
  next();
  for (const x of names) accrue(x);
  m.cutoff = { block, hash: hashAt(block) };
  m.ranges = [[START + 1, block]];
  // Prices last: they move the health factor to both sides of 0.95 and 1.
  const drop = pick([0.35, 0.6, 0.8, 0.9, 0.95, 1, 1.1]) * (0.97 + r() * 0.06);
  const price = (x, k) => ({ round_id: `round:${x}`, block: block - int(9), price: String(Math.round(USD[x] * k * 1e8) + int(100)) });
  m.oracle_rounds = Object.fromEntries(names.map((x) => [x, price(x, x.startsWith("COL") ? drop : 0.98 + r() * 0.04)]));
  if (categories["1"]?.price_source) m.oracle_rounds["EMODE-1"] = price("DBT-A", 1000 + int(900));

  const dbt = pick(owes);
  return { version, seed, manifest: m, ask: { account: "borrower", debt_reserve: dbt, collateral_reserve: pick(cols), debt_to_cover: chance(0.6) ? "max" : worth(dbt, size * r() * 0.7) } };
}

/**
 * The manifest one block later, after a liquidation at unchanged indices.
 * out: { paid, to_liquidator, fee, collateral_gone, deficits: { reserve: amount } }
 */
export function afterLiquidation({ manifest, ask }, out) {
  const m = structuredClone(manifest), block = m.cutoff.block + 1;
  let log = 0;
  m.headers[block] = hashAt(block); m.block_times[block] = m.block_times[block - 1];
  m.cutoff = { block, hash: hashAt(block) }; m.ranges = [[START + 1, block]];
  const emit = (e) => m.events.push({ id: `l${log}`, block, hash: hashAt(block), log_index: log++, ...e });
  if (out.collateral_gone) emit({ type: "collateral", account: ask.account, reserve: ask.collateral_reserve, enabled: false });
  if (out.fee !== "0") emit({ type: "transfer", reserve: ask.collateral_reserve, from: ask.account, to: "treasury", amount: out.fee });
  for (const [r, amount] of Object.entries(out.deficits ?? {})) emit({ type: "deficit", account: ask.account, reserve: r, amount });
  emit({ type: "liquidation", borrower: ask.account, liquidator: "liquidator", collateral_reserve: ask.collateral_reserve, debt_reserve: ask.debt_reserve, collateral_seized: out.to_liquidator, debt_to_cover: out.paid, receive_a_token: false });
  return m;
}
