/* Aave V3 rules per contract version: eMode, isolation mode, stable debt,
 * rounding and the liquidation boundary (#790, pilot #712).
 *
 *   1. committed vectors that the published contracts computed, against the
 *      replay, the liquidation bounds and a second reader;
 *   2. generated markets, the replay against the second reader;
 *   3. what a version or a manifest does not support is withheld, with its reason.
 *
 * All data is synthetic. This shows agreement with the contract source on made-up
 * markets, not with any live Aave market.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/lending-aave-versions.mjs
 */
import fs from "node:fs";
import crypto from "node:crypto";
import * as AR from "../worker/lib/lending/aave-replay.js";
import { liquidationBounds, RULE_SETS } from "../worker/lib/lending/aave-liquidation.js";
import { CONTRACT_VERSIONS } from "../worker/lib/lending/aave-versions.js";
import { positionMeasures } from "../worker/lib/position-math.js";
import { BOUNDARIES, VERSIONS, afterLiquidation, scenario } from "./lib/aave-scenarios.mjs";
import { SecondReader } from "./lib/aave-second-reader.mjs";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) { pass++; console.log(`PASS  ${name}`); } else { process.exitCode = 1; console.log(`FAIL  ${name}${detail === undefined ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rules = (v) => `aave-v${v}`;
const REASON = { hf: "health_factor_not_below_one", collateral: "collateral_cannot_be_liquidated", debt: "no_debt_in_reserve", dust: "must_not_leave_dust" };

// ---- the replay's answer in the vectors' own columns ----
const run = (m) => { const sealed = AR.sealManifest(m); return { sealed, r: AR.replay(sealed) }; };
function shape(m, r) {
  const a = r.aggregates.accounts.borrower;
  return {
    balances: Object.fromEntries(Object.keys(m.reserves).map((x) => { const b = r.balances.borrower?.[x]; return [x, b ? [b.scaled_supply, b.supply, b.scaled_debt, b.debt, b.stable_debt ?? "0"] : ["0", "0", "0", "0", "0"]]; })),
    account: a.withheld ? a : [a.collateral_base, a.debt_base, String(a.avg_ltv_bps), String(a.avg_lt_bps), a.health_factor_wad],
  };
}
const isolated = (r) => Object.fromEntries(Object.entries(r.isolation).map(([k, x]) => [k, x.total_debt ?? x]));
const text = (q) => ({ paid: String(q.paid), to_liquidator: String(q.to_liquidator), fee_sent: String(q.fee_sent), collateral_gone: q.collateral_gone, deficits: Object.fromEntries(Object.entries(q.deficits).map(([k, x]) => [k, String(x)])) });

/** Every difference between the replay and `want` = { before, liquidation } for one scenario. */
function differences(s, want) {
  const { sealed, r } = run(s.manifest), out = [], L = want.liquidation;
  if (r.reasons.length) out.push(["reasons", r.reasons]);
  if (!same(shape(s.manifest, r), want.before)) out.push(["before", shape(s.manifest, r), want.before]);
  const b = liquidationBounds(sealed, r, { rules: rules(s.version), ...s.ask });
  if (L.revert) { if (b.withheld || b.eligible || b.reason !== REASON[L.revert]) out.push(["revert", b, L]); return out; }
  if (!b.eligible || b.debt_repaid !== L.paid || b.to_liquidator !== L.to_liquidator || (b.deficit ?? "0") !== (L.deficits[s.ask.debt_reserve] ?? "0")) out.push(["bounds", b, L]);
  // The pool sends at most the fee: a unit or two less when the last scaled units do not cover it.
  if (b.eligible && !(BigInt(b.protocol_fee) >= BigInt(L.fee_sent) && BigInt(b.protocol_fee) - BigInt(L.fee_sent) <= 2n)) out.push(["fee", b.protocol_fee, L.fee_sent]);
  const later = afterLiquidation(s, { ...L, fee: L.fee_sent }), r2 = run(later).r;
  if (r2.reasons.length) out.push(["after reasons", r2.reasons]);
  if (!same(shape(later, r2), L.after)) out.push(["after", shape(later, r2), L.after]);
  if (!same(isolated(r2), L.isolation)) out.push(["isolation", isolated(r2), L.isolation]);
  return out;
}
/** What the second reader gives, in the same form. */
function second(s) {
  const reader = new SecondReader(s.manifest), { isolation: _, ...before } = reader.state(), q = reader.liquidate(s.ask);
  if (q.revert) return { before, liquidation: q };
  const { isolation, ...after } = reader.state();
  return { before, liquidation: { ...text(q), after, isolation } };
}

// ---- 1. the published contracts ----
const golden = JSON.parse(fs.readFileSync(new URL("./fixtures/lending-pilot/aave-solidity-vectors.json", import.meta.url), "utf8"));
check("vectors: one set per supported version, from the source the version table names", same(Object.keys(golden.versions), VERSIONS) && same(VERSIONS, Object.keys(CONTRACT_VERSIONS))
  && VERSIONS.every((v) => golden.versions[v].source === CONTRACT_VERSIONS[v].source && /^[0-9a-f]{40}$/.test(golden.versions[v].commit)) && /SYNTHETIC/.test(golden.note));
for (const v of VERSIONS) {
  const set = golden.versions[v].vectors, stale = [], reader = [], worker = [];
  for (const g of set) {
    const s = scenario(v, g.seed), { seed, input, ...want } = g;
    if (crypto.createHash("sha256").update(JSON.stringify(s)).digest("hex").slice(0, 16) !== input) stale.push(seed);
    if (!same(second(s), want)) reader.push([seed, second(s), want]);
    const d = differences(s, want);
    if (d.length) worker.push([seed, ...d]);
  }
  check(`${v}: the ${set.length} vectors still belong to the scenarios that made them`, set.length >= 40 && stale.length === 0 && Object.keys(BOUNDARIES).every((b) => set.some((g) => g.seed === b)), stale);
  check(`${v}: the second reader gives what the contracts gave`, reader.length === 0, reader[0]);
  check(`${v}: replay and liquidation bounds give what the contracts gave`, worker.length === 0, worker[0]);
}

// ---- 2. generated markets against the second reader ----
const MARKETS = 250;
for (const v of VERSIONS) {
  const bad = [], seen = {};
  const saw = (k, yes = true) => { if (yes) seen[k] = (seen[k] ?? 0) + 1; };
  for (let seed = 1001; seed <= 1000 + MARKETS; seed++) {
    const s = scenario(v, seed), want = second(s), d = differences(s, want), m = s.manifest;
    if (d.length) bad.push([seed, ...d]);
    saw(want.liquidation.revert ?? "liquidated"); saw("emode", m.start_state.emode.borrower === 1); saw("isolation", !!m.start_state.isolation_debt);
    saw("stable", m.events.some((e) => e.type === "stable_borrow")); saw("deficit", Object.keys(want.liquidation.deficits ?? {}).length > 0);
  }
  const V = CONTRACT_VERSIONS[v], needed = ["liquidated", "hf", "emode", ...(V.isolation ? ["isolation"] : []), ...(V.stable_debt ? ["stable"] : []), ...(V.deficit ? ["deficit", "dust"] : [])];
  check(`${v}: ${MARKETS} generated markets, replay and second reader agree before and after a liquidation`, bad.length === 0, bad[0]);
  check(`${v}: those markets reach every rule of the version`, needed.every((k) => seen[k] >= 5), seen);
}

// ---- 3. withheld, never guessed ----
/** A boundary market of version v, changed by fn, replayed. */
const market = (v, fn = () => {}, name = "hf-one-wei-above-1") => { const s = structuredClone(scenario(v, name)); fn(s.manifest); return { m: s.manifest, ask: s.ask, ...run(s.manifest) }; };
const codes = (x) => [...new Set(x.r.reasons.map((y) => y.code))];
const held = (x, code, account = "borrower") => { const a = x.r.aggregates.accounts[account]; return a?.withheld === true && a.reasons.some((x) => x.split(":")[0] === code) && codes(x).includes(code); };
const event = (m, log_index, e, block = 102) => m.events.push({ id: `x${m.events.length}`, block, hash: m.headers[block], log_index, account: "borrower", ...e });
const withheldCase = (name, code, v, fn) => { const x = market(v, fn); check(name, held(x, code), { codes: codes(x), a: x.r.aggregates.accounts.borrower }); };

{
  const none = market("3.0", (m) => { delete m.implementation.contract_version; }), odd = ["3.8", "3", "v3.0", "3.0.2", 3.1, "toString", "__proto__"].map((x) => market("3.0", (m) => { m.implementation.contract_version = x; }));
  check("a manifest without a contract version gives no number at all", same(codes(none), ["contract_version_unstated"]) && none.r.status === "withheld" && same(none.r.balances, {}));
  check("an unknown contract version gives no number at all", odd.every((x) => same(codes(x), ["unsupported_contract_version"]) && x.r.status === "withheld" && same(x.r.balances, {})), odd.map(codes));
  check("a refused version also refuses the bounds and the legs", liquidationBounds(none.sealed, none.r, { rules: "aave-v3.0", ...none.ask }).withheld === true && AR.positionLegs(none.sealed, none.r, "borrower").withheld === true);
  withheldCase("a rounding mode of another version is a contradiction", "rounding_version_mismatch", "3.5", (m) => { m.rounding = "half_up"; });
  const x = market("3.3");
  check("the bounds of another version are refused", VERSIONS.filter((v) => v !== "3.3").every((v) => same(liquidationBounds(x.sealed, x.r, { rules: rules(v), ...x.ask }), { withheld: true, reasons: ["rule_set_not_of_this_version"] })) && same(Object.keys(RULE_SETS), VERSIONS.map(rules)));
}

// eMode
const category = (v, more = {}) => ({ ltv_bps: 9000, lt_bps: 9300, liquidation_bonus_bps: 10_200, observation: "obs:cat", ...(CONTRACT_VERSIONS[v].emode === "category" ? { price_source: null } : { collateral_bitmap: "0x1", borrowable_bitmap: "0x2" }), ...(CONTRACT_VERSIONS[v].emode_ltvzero ? { ltvzero_bitmap: "0x0" } : {}), ...(CONTRACT_VERSIONS[v].emode_isolated ? { isolated: false } : {}), ...more });
const enter = (v, more) => (m) => { m.emode_categories = { 1: category(v, more) }; m.start_state.emode.borrower = 1; if (CONTRACT_VERSIONS[v].emode === "category") for (const r of Object.values(m.reserves)) r.emode_category = 1; };
const hf = (x) => x.r.aggregates.accounts.borrower.health_factor_wad, lt = (x) => x.r.aggregates.accounts.borrower.avg_lt_bps;
for (const v of VERSIONS) {
  const bit = CONTRACT_VERSIONS[v].emode === "bitmap", x = market(v, enter(v));
  check(`${v}: eMode uses the category's threshold and LTV, and says which category`, lt(x) === 9300 && x.r.aggregates.accounts.borrower.avg_ltv_bps === 9000 && x.r.aggregates.accounts.borrower.emode_category === 1 && x.r.reasons.length === 0, x.r.aggregates.accounts.borrower);
  const out = market(v, (m) => { enter(v)(m); if (bit) m.emode_categories[1].collateral_bitmap = "0x4"; else m.reserves.COL.emode_category = 0; });
  check(`${v}: collateral outside the category keeps its own threshold`, lt(out) === 5000, out.r.aggregates.accounts.borrower);
  withheldCase(`${v}: a borrow the category does not allow is not this manifest's log`, "emode_borrow_not_allowed", v, (m) => { enter(v)(m); if (bit) m.emode_categories[1].borrowable_bitmap = "0x1"; else m.reserves.DBT.emode_category = 0; });
  withheldCase(`${v}: a category in the other version's form is refused`, "emode_form_not_in_version", v, (m) => { enter(v)(m); Object.assign(m.emode_categories[1], bit ? { price_source: null } : { collateral_bitmap: "0x1" }); });
  withheldCase(`${v}: a category that no input defines`, "emode_category_unknown", v, (m) => { enter(v)(m); m.start_state.emode.borrower = 2; });
  const bad = [{ lt_bps: 0 }, { lt_bps: 10_001 }, { lt_bps: null }, { ltv_bps: 9400 }, { liquidation_bonus_bps: 10_000 }, bit ? { collateral_bitmap: "zz" } : { price_source: undefined }, bit ? { borrowable_bitmap: undefined } : { price_source: "" }].map((c) => market(v, enter(v, c)));
  check(`${v}: a category with a missing or impossible value is refused`, bad.every((y) => held(y, "emode_category_invalid")), bad.map(codes));
  const said = market(v, (m) => { enter(v)(m); m.start_state.emode.borrower = 0; event(m, 9, { type: "emode_set", category: 1 }); });
  check(`${v}: a category entered in the log counts from there`, lt(said) === 9300 && said.r.reasons.length === 0, codes(said));
  const gov = (set, at = 102) => market(v, (m) => { enter(v)(m); m.governance = [{ id: "g1", type: "execution", emode_category: 1, block: at, hash: m.headers[at], log_index: 5, set }]; });
  check(`${v}: an executed category change is used`, lt(gov({ lt_bps: 9400 })) === 9400 && gov({ lt_bps: 9400 }).r.emode.borrower.source === "g1");
  check(`${v}: an executed change without values withholds the category`, held(gov(undefined), "rule_value_missing"), codes(gov(undefined)));
  check(`${v}: an executed change to a category field that is not modelled withholds it`, held(gov({ siloed: true }), "unsupported_rule_change"), codes(gov({ siloed: true })));
  const twice = market(v, (m) => { enter(v)(m); event(m, 9, { type: "emode_set", category: 0 }); event(m, 9, { type: "emode_set", category: 1 }); });
  check(`${v}: one log that sets two categories withholds the account`, held(twice, "duplicate_event"), codes(twice));
  const foreign = market(v, (m) => { enter(v)(m); event(m, 9, { type: "emode_set", category: 1 }); m.events.at(-1).hash = "0xother"; });
  check(`${v}: a category set on another chain branch withholds the account`, held(foreign, "mixed_block_hash"), codes(foreign));
  const quiet = market(v, (m) => { enter(v)(m); delete m.start_state.emode.borrower; });
  check(`${v}: an account whose category nobody states is withheld`, held(quiet, "emode_unstated"), codes(quiet));
}
withheldCase("3.2: bitmaps with no category list stated", "emode_unstated", "3.2", (m) => { delete m.emode_categories; delete m.start_state.emode; });
withheldCase("3.2: a reserve without its id cannot be read from a bitmap", "reserve_id_invalid", "3.2", (m) => { enter("3.2")(m); delete m.reserves.DBT.reserve_id; });
withheldCase("3.2: two reserves with one id", "reserve_id_invalid", "3.2", (m) => { enter("3.2")(m); m.reserves.DBT.reserve_id = 0; });
withheldCase("3.2: one category per reserve is the older form", "emode_form_not_in_version", "3.2", (m) => { m.reserves.COL.emode_category = 1; });
withheldCase("3.6: the category must say its zero-LTV reserves", "emode_category_invalid", "3.6", (m) => { enter("3.6")(m); delete m.emode_categories[1].ltvzero_bitmap; });
withheldCase("3.7: the category must say whether it is isolated", "emode_category_invalid", "3.7", (m) => { enter("3.7")(m); delete m.emode_categories[1].isolated; });
withheldCase("3.0: a category price source without a round", "missing_emode_price", "3.0", enter("3.0", { price_source: "FEED" }));
withheldCase("3.0: a category price source past the age limit", "stale_emode_price", "3.0", (m) => { enter("3.0", { price_source: "FEED" })(m); m.limits = { oracle_lag_blocks: 1 }; m.oracle_rounds.FEED = { round_id: "f", price: "100000000", block: 100 }; });

// isolation mode
const isolate = (m) => { Object.assign(m.reserves.COL, { asset_mode: "isolation", debt_ceiling: "9000000000000" }); m.start_state.isolation_debt = { COL: "500" }; };
for (const v of VERSIONS.filter((x) => CONTRACT_VERSIONS[x].isolation)) {
  const x = market(v, isolate), a = x.r.aggregates.accounts.borrower;
  check(`${v}: isolation mode leaves the health factor alone and counts the debt in hundredths`, a.isolated_by === "COL" && hf(x) === hf(market(v)) && x.r.isolation.COL.total_debt === "1000000000500" && x.r.isolation.COL.headroom === "7999999999500" && x.r.reasons.length === 0, [a, x.r.isolation, codes(x)]);
  withheldCase(`${v}: a borrow over the ceiling`, "isolation_ceiling_exceeded", v, (m) => { isolate(m); m.reserves.COL.debt_ceiling = "1000000000499"; });
  const full = market(v, (m) => { isolate(m); m.reserves.COL.debt_ceiling = "1000000000500"; });
  check(`${v}: a borrow exactly up to the ceiling is allowed`, full.r.isolation.COL.headroom === "0" && full.r.reasons.length === 0, codes(full));
  withheldCase(`${v}: an asset that may not be borrowed in isolation`, "isolation_borrow_not_allowed", v, (m) => { isolate(m); m.reserves.DBT.borrowable_in_isolation = false; });
  withheldCase(`${v}: an asset that does not say so`, "isolation_terms_missing", v, (m) => { isolate(m); delete m.reserves.DBT.borrowable_in_isolation; });
  withheldCase(`${v}: a second collateral beside an isolated one`, "isolated_collateral_not_alone", v, (m) => { isolate(m); event(m, 9, { type: "collateral", reserve: "DBT", enabled: true }); });
  const open = market(v, (m) => { isolate(m); delete m.start_state.isolation_debt; });
  check(`${v}: without the opening total only the isolation figure is withheld`, open.r.isolation.COL.reasons?.includes("isolation_debt_unstated") && hf(open) === hf(x), open.r.isolation);
  const told = (total) => market(v, (m) => { isolate(m); m.events.at(-1).log_index = 2; event(m, 1, { type: "isolation_debt", reserve: "COL", total_debt: total }); });
  check(`${v}: the pool's own total must match the replayed one`, told("1000000000500").r.reasons.length === 0 && told("1000000000501").r.isolation.COL.reasons?.includes("isolation_debt_mismatch"), [codes(told("1000000000500")), codes(told("1000000000501"))]);
}
withheldCase("3.7 has no isolation mode", "isolation_not_in_version", "3.7", isolate);
withheldCase("isolation without a ceiling", "unsupported_asset_mode", "3.3", (m) => { m.reserves.COL.asset_mode = "isolation"; });
withheldCase("a ceiling on a reserve said to be standard", "unsupported_asset_mode", "3.3", (m) => { m.reserves.COL.debt_ceiling = "100"; });
withheldCase("siloed borrowing is not modelled", "unsupported_asset_mode", "3.3", (m) => { m.reserves.DBT.asset_mode = "siloed"; });

// stable debt
const RATE = String(10n ** 26n), stable = (m) => event(m, 8, { type: "stable_borrow", reserve: "DBT", amount: "5000", rate: RATE }, 101);
{
  const x = market("3.0", (m) => { stable(m); m.reads = [{ id: "read:s", after_event: "e102-0", source: "syn", observation: "obs:s", account: "borrower", reserve: "DBT", block: 102, hash: m.headers[102], stable_debt: "5000" }]; });
  check("3.0: a stable balance is compared with a direct read and must be exact", x.r.reasons.length === 0 && x.r.reconciliation.some((y) => y.side === "stable_debt" && y.status === "exact"), [codes(x), x.r.reconciliation]);
  const y = market("3.0", (m) => { stable(m); m.reads = [{ id: "read:s", after_event: "e102-0", source: "syn", observation: "obs:s", account: "borrower", reserve: "DBT", block: 102, hash: m.headers[102], stable_debt: "5001" }]; });
  check("3.0: one unit off is unexplained, not rounding", held(y, "unreconciled_residual"), codes(y));
  for (const v of VERSIONS.slice(1)) withheldCase(`${v} has no stable debt`, "stable_debt_not_in_version", v, stable);
  withheldCase("3.0: stable debt without the time of the block", "block_time_missing", "3.0", (m) => { stable(m); delete m.block_times[102]; });
  withheldCase("3.0: stable debt without its rate", "stable_debt_invalid", "3.0", (m) => { stable(m); delete m.events.at(-1).rate; });
  withheldCase("3.0: more repaid than is owed", "stable_repay_exceeds_debt", "3.0", (m) => { stable(m); event(m, 9, { type: "stable_repay", reserve: "DBT", amount: "5002" }); });
  const start = market("3.0", (m) => { m.start_state.accounts = { borrower: { DBT: { stable_debt: { principal: "7000", rate: RATE, last_update: m.block_times[100] } } } }; });
  check("3.0: stable debt from before the first block is carried", start.r.balances.borrower.DBT.stable_debt === "7000" && start.r.reasons.length === 0, codes(start));
  withheldCase("3.0: stable debt from before the first block without its time", "stable_debt_invalid", "3.0", (m) => { m.start_state.accounts = { borrower: { DBT: { stable_debt: { principal: "7000", rate: RATE } } } }; });
}

// write-offs, virtual accounting, rule changes
for (const v of ["3.0", "3.1", "3.2"]) withheldCase(`${v} writes no debt off`, "deficit_not_in_version", v, (m) => event(m, 9, { type: "deficit", reserve: "DBT", amount: "5" }));
for (const v of VERSIONS.filter((x) => CONTRACT_VERSIONS[x].deficit)) {
  withheldCase(`${v}: a write-off that no liquidation completes`, "deficit_mismatch", v, (m) => event(m, 9, { type: "deficit", reserve: "DBT", amount: "5" }));
  withheldCase(`${v}: a write-off whose liquidation paid another amount than the rest`, "deficit_mismatch", v, (m) => { event(m, 9, { type: "deficit", reserve: "DBT", amount: "5" }); event(m, 10, { type: "liquidation", borrower: "borrower", liquidator: "liquidator", collateral_reserve: "COL", debt_reserve: "DBT", collateral_seized: "9", debt_to_cover: "7", receive_a_token: false }); });
  withheldCase(`${v}: a write-off above the debt`, "deficit_mismatch", v, (m) => event(m, 9, { type: "deficit", reserve: "DBT", amount: "1000000000000000001" }));
}
for (const v of ["3.1", "3.2", "3.3"]) withheldCase(`${v}: a reserve must say its virtual accounting`, "virtual_accounting_unstated", v, (m) => { delete m.reserves.DBT.virtual_accounting; });
withheldCase("3.3: a reserve outside virtual accounting has another debt token", "unsupported_virtual_accounting", "3.3", (m) => { m.reserves.DBT.virtual_accounting = false; });
withheldCase("an executed change to a parameter that is not modelled", "unsupported_rule_change", "3.3", (m) => { m.governance = [{ id: "g1", type: "execution", reserve: "COL", lt_bps: 5000, debt_ceiling: "5", block: 102, hash: m.headers[102], log_index: 5 }]; });
{
  const x = market("3.3", (m) => { m.governance = [{ id: "g1", type: "execution", reserve: "COL", lt_bps: 4000, block: 102, hash: m.headers[102], log_index: 5 }]; });
  check("an executed threshold without the bonus leaves the bonus unknown: bounds withheld, LTV null", same(liquidationBounds(x.sealed, x.r, { rules: "aave-v3.3", ...x.ask }).reasons, ["liquidation_terms_missing"]) && x.r.aggregates.accounts.borrower.avg_ltv_bps === null && lt(x) === 4000, x.r.aggregates.accounts.borrower);
}

// legs for position-math.js
for (const v of VERSIONS) {
  const wrong = [];
  for (let seed = 1; seed <= 40; seed++) {
    const { sealed, r } = run(scenario(v, seed).manifest), legs = AR.positionLegs(sealed, r, "borrower");
    if (CONTRACT_VERSIONS[v].rounding === "directional") { if (!same(legs, { withheld: true, reasons: ["leg_rounding_not_in_version"] })) wrong.push(seed); continue; }
    const p = positionMeasures(legs);
    if (JSON.stringify(p).includes(`"${r.aggregates.accounts.borrower.health_factor_wad}"`) !== true) wrong.push([seed, p, r.aggregates.accounts.borrower]);
  }
  check(`${v}: ${CONTRACT_VERSIONS[v].rounding === "directional" ? "legs are withheld, because their protocol figure would round the old way" : "the legs give the same protocol health factor"}`, wrong.length === 0, wrong[0]);
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
