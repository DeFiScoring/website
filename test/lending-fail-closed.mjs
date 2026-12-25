/* What a second reading of the lending pilot found (#712, #789, #790, #791, #795, #796, #832).
 *
 * Each case here once gave the wrong answer:
 *   1. a follower opened again on its store rewound a block it knew was final;
 *   2. collateral with a zero threshold made a healthy position read as 0;
 *   3. a reserve threshold outside 0 to 10,000 was used as it stood;
 *   4. two records that contradict each other were decided by their order;
 *   5. a pilot decision could read "go" without its evidence;
 *   6. an effect that threw lost the rest of its batch, and finality was taken
 *      by height, whatever the branch.
 * The position numbers are checked against an oracle written here on whole
 * fractions, which shares no code with worker/lib. Offline; synthetic data only.
 *   node --import ./test/lib/net-guard.mjs --no-warnings test/lending-fail-closed.mjs
 */
import fs from "node:fs";
import { D1 } from "./d1.mjs";
import { HASHED, tinyAdapter, tinyPolicy } from "./lib/tiny-chain.mjs";
import { createCheckpointer, createMemoryStore } from "../worker/lib/chain/checkpoint.js";
import { createD1CheckpointStore } from "../worker/lib/chain/checkpoint-store-d1.js";
import * as OB from "../worker/lib/chain/ingest-outbox.js";
import * as FR from "../worker/lib/chain/fork-recovery.js";
import { positionMeasures } from "../worker/lib/position-math.js";
import { replay, sealManifest } from "../worker/lib/lending/aave-replay.js";
import { liquidationBounds } from "../worker/lib/lending/aave-liquidation.js";
import { lookThrough, productionUse } from "../worker/lib/lending/morpho-lookthrough.js";
import { deploymentEnabled, hookedMetric } from "../worker/lib/lending/topology-risk.js";
import { gateStatus, testAccessVerdict, useVerdict } from "../worker/lib/gateway-eligibility.js";
import { evaluateSource } from "../worker/lib/source-activation.js";
import { decideSource, validateAdmission } from "../worker/lib/network-admission.js";
import * as PD from "../scripts/validation/pilot-decision.mjs";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? `${v}` : v))?.slice(0, 700)}`}`); };
const json = (f) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
let seed = 832;
const rnd = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };

/* ---------- 1. a block known to be final is never rewound, restart or not ---------- */
const follower = (ref, store, readClass = "interactive") => createCheckpointer({ chainId: "fx", policy: tinyPolicy, sources: [{ id: "s", adapter: tinyAdapter(ref) }], expected: { networkId: "fx", genesisHash: "a0" }, readClass, store });
const rounds = async (cp, n) => { let s; for (let i = 0; i < n; i++) s = await cp.round(); return s; };
{
  const wrong = []; let conflicts = 0, shallow = 0;
  for (let fork = 1; fork <= 10; fork++) for (let final = 0; final <= 10; final++) for (const restart of [false, true]) {
    const db = new D1("./migrations"); const ref = { c: HASHED(11), f: final };
    let durable = createD1CheckpointStore(db, "fx"), store = await durable.load(), cp = follower(ref, store);
    await rounds(cp, 2); await durable.commit(store);
    ref.c = HASHED(12, "b", fork);
    if (restart) { durable = createD1CheckpointStore(db, "fx"); store = await durable.load(); cp = follower(ref, store); }
    const s = await rounds(cp, 4), conflict = fork <= final, deep = 10 - (fork - 1) > tinyPolicy.max_reorg_depth;
    if (conflict) conflicts++; else if (!deep) shallow++;
    const held = store.blocks.get(final)?.hash === `a${final}`;
    if (conflict || deep ? s.status !== "halted" || !held : s.checkpoint.hash !== "b11") wrong.push({ fork, final, restart, status: s.status, at: s.checkpoint.hash });
  }
  check(`220 forks and final heights, half of them with a restart from D1: ${conflicts} that replace a final block halt and keep it, ${shallow} shallow ones are followed`, wrong.length === 0 && conflicts === 110 && shallow > 0, wrong);

  const store = createMemoryStore(), ref = { c: HASHED(11), f: 9 };
  await rounds(follower(ref, store), 2);
  ref.c = HASHED(12, "b", 8);
  const a = await rounds(follower(ref, store), 3), b = await rounds(follower(ref, store), 3);
  check("a follower that halted on a final block halts again in the next instance; nothing is orphaned", a.halt_reason === "reorg_too_deep" && b.halt_reason === "reorg_too_deep" && b.checkpoint.hash === "a10" && store.orphaned.length === 0, [a, b]);
  check("…and the floor is one event per rise, so it adds no row to a round that raised nothing", store.events.filter((e) => e.type === "final_floor").length === 1, store.events);
}
{
  const store = createMemoryStore(), ref = { c: HASHED(11), f: 9 }, cp = follower(ref, store, "published");
  const before = await rounds(cp, 2);
  ref.c = HASHED(12, "b", 8);
  const after = await rounds(cp, 1);
  check("published reads: another final hash at the checkpoint's own height halts with an alert at once, not when finality passes it", before.checkpoint.hash === "a9" && after.halt_reason === "reorg_below_final" && store.events.some((e) => e.type === "alert"), [before, after]);
  const low = createMemoryStore(), r2 = { c: HASHED(11), f: 9 }, cp2 = follower(r2, low, "published");
  await rounds(cp2, 2); r2.c = HASHED(9, "b", 7); r2.f = 8;
  check("…and the same when the source's final height went back on another branch", (await rounds(cp2, 1)).halt_reason === "reorg_below_final");
  const lag = createMemoryStore(), r3 = { c: HASHED(11), f: 9 }, cp3 = follower(r3, lag, "published");
  await rounds(cp3, 2); r3.f = 6;
  check("…but a source that only lags on the same branch does not halt", (await rounds(cp3, 3)).status === "waiting_for_finality");
}

/* ---------- 2. position measures against an oracle on whole fractions ---------- */
{
  const P = 10n ** 8n, scaled = (s) => { const [i, f = ""] = s.split("."); return BigInt(i) * P + BigInt((f + "00000000").slice(0, 8)); };
  const WAD = 10n ** 18n;
  const oracle = (legs) => {
    let coll = 0n, weighted = 0n, debt = 0n, cB = 0n, wB = 0n, dB = 0n;             // values in 1e-16
    for (const l of legs) {
      const v = scaled(l.amount) * scaled(l.price), base = v / P;                     // base units of 1e-8, truncated
      if (l.side === "debt") { debt += v; dB += base; }
      else if (l.collateral_enabled !== false && l.lt_bps > 0) { coll += v; weighted += v * BigInt(l.lt_bps); cB += base; wB += base * BigInt(l.lt_bps); }
    }
    const avg = cB ? wB / cB : 0n, adj = (cB * avg + 5000n) / 10000n, d = debt * 10000n;
    return { relation: !debt ? "no_debt" : weighted < d ? "below" : weighted === d ? "at" : "above", avg: Number(avg), wad: dB ? ((adj * WAD + dB / 2n) / dB).toString() : null, coll, debt };
  };
  const leg = (id, side, amount, price, lt_bps) => ({ id, side, amount, price, price_status: "observed", ...(side === "collateral" ? { lt_bps, collateral_enabled: true } : {}) });
  const measure = (legs) => positionMeasures({ legs, as_of: "2026-12-01T00:00:00Z", basis: "observed" });
  const dust = [leg("a", "collateral", "10000", "1", 8000), leg("b", "collateral", "90000000", "1", 0), leg("c", "debt", "5000", "1")];
  const r = measure(dust);
  check("10,000 at 80% beside 90,000,000 at 0%, debt 5,000: health factor 1.6 and LTV 50%, not 0 and 0.01%", r.health_factor?.protocol_wad === "1600000000000000000" && r.health_factor.protocol_avg_lt_bps === 8000 && r.ltv.exact === "1/2" && r.relation === "above", r);
  const only = measure([leg("b", "collateral", "100", "1", 0), leg("c", "debt", "1", "1")]);
  check("only zero-threshold collateral: debt with nothing behind it, never a healthy figure", only.relation === "below" && only.health_factor.protocol_wad === "0" && only.ltv.defined === false, only);
  const bad = []; const seen = { below: 0, at: 0, above: 0, no_debt: 0 }; let zero = 0;
  for (let i = 0; i < 3000; i++) {
    const legs = []; const n = 1 + rnd(4);
    for (let k = 0; k < n; k++) legs.push(leg(`c${k}`, "collateral", `${1 + rnd(9000)}.${rnd(100000)}`, `${1 + rnd(4000)}.${rnd(1000)}`, [0, 1, 5000, 7800, 8250, 9999, 10000][rnd(7)]));
    if (legs.some((l) => l.lt_bps === 0)) zero++;
    // Every third case puts the debt exactly on the threshold, or one unit beside it.
    if (i % 3 === 0) {
      const one = leg("c0", "collateral", `${10 * (1 + rnd(9000))}`, "100", 8000); legs.length = 1; legs[0] = one;
      legs.push(leg("d", "debt", `${BigInt(one.amount) * 80n}${["", ".00000001", ""][rnd(3)]}`, "1"));
    } else if (rnd(20)) legs.push(leg("d", "debt", `${1 + rnd(9000)}.${rnd(1000)}`, `${rnd(4000)}.${1 + rnd(999)}`));
    const got = measure(legs), want = oracle(legs);
    seen[want.relation]++;
    const same = got.outcome === "computed" && got.relation === want.relation && (want.relation === "no_debt" || (got.health_factor.protocol_wad === want.wad && got.health_factor.protocol_avg_lt_bps === want.avg));
    if (!same) bad.push({ legs, got: got.health_factor ?? got, want });
  }
  check(`3,000 seeded positions match the oracle: relation, average threshold and rounded health factor (${JSON.stringify(seen)}, ${zero} with a zero threshold)`, bad.length === 0 && seen.at > 100 && seen.below > 100 && seen.above > 100 && zero > 300, bad.slice(0, 2));
}

/* ---------- 3. a reserve's own threshold ---------- */
{
  const raw = json("test/fixtures/lending-pilot/aave-market.json"), good = replay(sealManifest(raw));
  const out = [78000, -7800, "", true, null, 80.5, "7800"].map((lt_bps) => { const m = clone(raw); m.reserves.USDC.lt_bps = lt_bps; const r = replay(sealManifest(m)); return { lt_bps, status: r.status, reserve: r.aggregates.reserves.USDC, codes: r.reasons?.map((x) => x.code) }; });
  check("a reserve threshold that is not a whole number from 0 to 10,000 withholds the reserve; the committed one still completes", good.status === "complete" && out.every((o) => o.status === "partial" && o.reserve.withheld && o.reserve.reasons.includes("rule_value_missing")), out);
}

/* ---------- 3b. the liquidation boundary (#790) ---------- */
{
  // One account: `coll` WETH (18 decimals) behind `debt` USDC (6 decimals), threshold 82.5%, bonus 5%, fee 10% of the bonus.
  const raw = json("test/fixtures/lending-pilot/aave-market.json"), RAY = (10n ** 27n).toString();
  const market = ({ coll, debt, price = "200000000000", lt_bps = 8250, enabled = true, terms = { liquidation_bonus_bps: 10500, liquidation_protocol_fee_bps: 1000 } }) => {
    const m = clone(raw);
    m.reserves.WETH = { ...m.reserves.WETH, lt_bps, ...terms }; m.reserves.USDC = { ...m.reserves.USDC, ...terms };
    m.governance = []; m.events = []; m.reads = []; m.oracle_rounds.WETH.price = price;
    m.start_state = { ...m.start_state, indices: Object.fromEntries(["WETH", "USDC"].map((r) => [r, { liquidity_index: RAY, variable_borrow_index: RAY }])), accounts: { x: { WETH: { scaled_supply: coll, scaled_debt: "0", collateral: enabled }, USDC: { scaled_supply: "0", scaled_debt: debt, collateral: false } } } };
    const s = sealManifest(m); return [s, replay(s)];
  };
  const bounds = (o, q = {}) => liquidationBounds(...market(o), { rules: "aave-v3.0", account: "x", debt_reserve: "USDC", collateral_reserve: "WETH", ...q });
  const ETH = 10n ** 18n, hf = (r) => BigInt(r.health_factor_wad ?? 0);
  // 1 WETH at 2,000 carries 1,650 USDC of debt at 82.5%.
  const at = bounds({ coll: `${ETH}`, debt: "1650000000" }), below = bounds({ coll: `${ETH}`, debt: "1650000001" });
  check("liquidation: at a health factor of exactly 1 nothing may be liquidated; one USDC unit more and half the debt may", at.withheld === false && !at.eligible && at.reason === "health_factor_not_below_one" && hf(at) === ETH && below.eligible && below.close_factor_bps === 5000 && below.max_debt === "825000001", [at, below]);
  // 1,650 / 0.95 = 1,736.842105…: the last whole unit above 0.95, and the first at or below it.
  const upper = bounds({ coll: `${ETH}`, debt: "1736842105" }), lower = bounds({ coll: `${ETH}`, debt: "1736842106" });
  check("liquidation: just above 0.95 the limit is half the debt, just below it all of it", hf(upper) > 95n * 10n ** 16n && upper.close_factor_bps === 5000 && hf(lower) < 95n * 10n ** 16n && lower.close_factor_bps === 10000, [upper, lower]);
  const exact = bounds({ coll: `${ETH * 95n / 100n}`, debt: "1650000000" });
  check("liquidation: at exactly 0.95 it is all of it", hf(exact) === 95n * 10n ** 16n && exact.close_factor_bps === 10000, exact);
  // By hand: 1,000 USDC buys 0.5 WETH, 0.525 with the bonus; the fee is 10% of the 0.025 bonus.
  const part = bounds({ coll: `${ETH}`, debt: "1700000000" }, { debt_to_cover: "500000000" });
  check("liquidation by hand: repaying 500 USDC takes 0.2625 WETH, of which 0.00125 is the protocol's", part.debt_repaid === "500000000" && part.collateral_seized === "262500000000000000" && part.protocol_fee === "1250000000000000" && part.to_liquidator === "261250000000000000" && part.limited_by === "debt_to_cover", part);
  const under = bounds({ coll: `${ETH}`, debt: "2500000000" });
  check("liquidation by hand: with less collateral than the debt needs, all of it goes for 2,000 / 1.05 USDC and debt is left", under.limited_by === "collateral_balance" && under.collateral_seized === `${ETH}` && under.debt_repaid === "1904761905" && under.collateral_left === "0" && under.debt_left === "595238095", under);
  const cases = {
    unsupported_rule_set: bounds({ coll: `${ETH}`, debt: "1700000000" }, { rules: "aave-v9.9" }),
    liquidation_terms_missing: bounds({ coll: `${ETH}`, debt: "1700000000", terms: {} }),
    unknown_account: bounds({ coll: `${ETH}`, debt: "1700000000" }, { account: "y" }),
    unknown_reserve: bounds({ coll: `${ETH}`, debt: "1700000000" }, { collateral_reserve: "DAI" }),
    invalid_debt_to_cover: bounds({ coll: `${ETH}`, debt: "1700000000" }, { debt_to_cover: "-1" }),
    "missing_reserve_price:WETH": bounds({ coll: `${ETH}`, debt: "1700000000", price: "0" }),
  };
  check("liquidation: an unknown rule set, missing terms, a missing price or a bad amount is withheld with its reason", Object.entries(cases).every(([k, r]) => r.withheld && r.reasons.includes(k)) && bounds({ coll: `${ETH}`, debt: "1700000000" }, { rules: "toString" }).withheld, cases);
  const off = bounds({ coll: `${ETH}`, debt: "1700000000", enabled: false }), none = bounds({ coll: `${ETH}`, debt: "0" });
  check("liquidation: collateral that is not in use cannot be taken, and an account without debt cannot be liquidated", off.reason === "collateral_cannot_be_liquidated" && none.reason === "no_debt", [off, none]);

  // The oracle states each amount as one fraction and rounds it where the contract does.
  const floor = (n, d) => n / d, half = (n, d) => floor(2n * n + d, 2n * d), wrong = [], kinds = {};
  for (let i = 0; i < 400; i++) {
    const coll = BigInt(1 + rnd(1e9)) * 10n ** BigInt(6 + rnd(10)), price = BigInt(1000 + rnd(1e9)) * 1000n, lt = 5000 + rnd(4500), bonus = 10000 + rnd(1500), fee = rnd(3000);
    const value = coll * price / 10n ** 18n; if (value < 10000n) continue;
    const debt = value * BigInt(lt) * BigInt(850 + rnd(400)) / 10n ** 9n; if (debt === 0n) continue;   // USDC units, health factor 0.8 to 1.2
    const ask = rnd(2) ? "max" : `${1n + debt * BigInt(rnd(1000)) / 1000n}`;
    const r = bounds({ coll: `${coll}`, debt: `${debt}`, price: `${price}`, lt_bps: lt, terms: { liquidation_bonus_bps: bonus, liquidation_protocol_fee_bps: fee } }, { debt_to_cover: ask });
    const h = half(half(value * BigInt(lt), 10000n) * ETH, debt * 100n);
    if (h >= ETH) { kinds.healthy = (kinds.healthy ?? 0) + 1; if (r.eligible !== false || hf(r) !== h) wrong.push([i, r, `${h}`]); continue; }
    const limit = h > 95n * 10n ** 16n ? half(debt, 2n) : debt, cover = ask === "max" || BigInt(ask) > limit ? limit : BigInt(ask);
    let take = half(floor(cover * 100n * 10n ** 18n, price) * BigInt(bonus), 10000n), pay = cover;
    if (take > coll) { take = coll; pay = floor(floor(price * coll, 100n * 10n ** 18n) * 10000n + BigInt(bonus) / 2n, BigInt(bonus)); }
    const plain = floor(take * 10000n + BigInt(bonus) / 2n, BigInt(bonus)), cut = half((take - plain) * BigInt(fee), 10000n);
    kinds[r.limited_by] = (kinds[r.limited_by] ?? 0) + 1;
    if (!r.eligible || r.debt_repaid !== `${pay}` || r.collateral_seized !== `${take}` || r.protocol_fee !== `${cut}` || BigInt(r.collateral_left) < 0n || BigInt(r.debt_left) < 0n) wrong.push([i, r, `${pay}`, `${take}`, `${cut}`]);
  }
  check(`liquidation: seeded positions match the oracle, on every limit (${JSON.stringify(kinds)})`, wrong.length === 0 && ["healthy", "close_factor", "debt_to_cover", "collateral_balance"].every((k) => kinds[k] > 5), wrong.slice(0, 2));
}

/* ---------- 4. records that contradict each other ---------- */
const both = (list, fn) => [fn(list), fn([...list].reverse())];
{
  const yes = { id: "r1", market: "m", verdict: "admitted" }, no = { id: "r2", market: "m", verdict: "refused" };
  check("Morpho: a market both admitted and refused is not allowed, in either order; one record still decides", both([yes, no], (l) => productionUse("m", l)).every((r) => !r.allowed && r.reason === "ambiguous_admission_records") && productionUse("m", [yes]).allowed && !productionUse("m", [no]).allowed);
  const market = { id: "m1", supplyAssets: 1000n, supplyShares: 1000n, lastUpdate: 1, positions: { h: { supplyShares: 1000n } } };
  const vault = { id: "v", total_shares: "0", holders: {}, allocations: {}, caps: {} };
  const one = lookThrough({ markets: { m1: market }, vault, holder: "h" }), two = lookThrough({ markets: { m1: market, M1: market }, vault, holder: "h" });
  check("Morpho: one market under two names is withheld, not counted twice", !one.withheld && two.withheld && two.reason === "market_id_mismatch", [one, two]);
}
{
  const at = (id, effective_at, over = {}) => ({ id, deployment: "d", verdict: "admitted", effective_at, ...over });
  const tie = both([at("a", 5), at("b", 5, { verdict: "refused" })], (l) => deploymentEnabled("d", l));
  const back = both([at("a", 5), at("x", 9, { kind: "rollback", to: "a" }), at("y", 9, { kind: "rollback" })], (l) => deploymentEnabled("d", l));
  const undated = both([at("a", 5), at("b", undefined, { verdict: "refused" })], (l) => deploymentEnabled("d", l));
  check("a deployment admitted and refused at one time, rolled back twice at one time, or with an undated record is off in either order", [...tie, ...back].every((r) => !r.enabled && r.reason === "ambiguous_records") && undated.every((r) => !r.enabled && r.reason === "undated_record"), { tie, back, undated });
  check("a record dated ahead is not in force yet, and an unknown time enables nothing", !deploymentEnabled("d", [at("a", 9e15)], { now: 100 }).enabled && deploymentEnabled("d", [at("a", 5), at("b", 200, { verdict: "refused" })], { now: 100 }).enabled && !deploymentEnabled("d", [at("a", 5)], { now: NaN }).enabled);
  const pool = { id: "p", config: {}, hook_revisions: [{ version: "1", code_hash: "a", effective_at: 5 }, { version: "2", code_hash: "b", effective_at: 5 }], reviewed_semantics: { 1: { dynamic_fee: false, returns_delta: false } } };
  const hook = [pool, { ...pool, hook_revisions: [...pool.hook_revisions].reverse() }].map((p) => hookedMetric(p, { observation: { observed_at: 9, price: "3000" } }));
  check("a pool with two hook revisions from one moment is withheld in either order", hook.every((r) => r.withheld && r.reason === "ambiguous_hook_revision"), hook);
}
const NOW = Date.parse("2026-12-24T00:00:00Z");
{
  const eligibility = (gates) => ({ gates }), ok = (id) => ({ id, status: "pass", reviewer: "role:owner", reviewed_on: "2026-12-10", expires_on: "2027-06-30" });
  const packet = json("docs/decisions/source-activation-packet.json");
  const all = [...new Set([...packet.gateway_packet.map((g) => g.id), "test_access"])].map(ok);
  const blocked = { id: "test_access", status: "blocked" };
  check("Gateway: a gate recorded twice is never a pass, in either order", testAccessVerdict(eligibility(all), NOW).permitted && [[blocked, ...all], [...all, blocked], [...all, ok("test_access")]].every((g) => !testAccessVerdict(eligibility(g), NOW).permitted)
    && useVerdict(eligibility(all), "private_review", NOW).permitted && all.every((g) => !["private_review"].some((u) => useVerdict(eligibility([{ ...g, status: "blocked" }, ...all]), u, NOW).permitted && useVerdict(eligibility(all.filter((x) => x.id !== g.id)), u, NOW).permitted === false)));
  check("Gateway: a gate read without a time does not pass", [NaN, undefined, null, "2026"].every((n) => gateStatus(ok("x"), n).status !== "pass"));

  const register = { schema: "source-licences/1", licences: [{ licence_id: "lic-fx", source: "fx", state: "active", redistribution: "api", effective: "2026-01-01", expires: "2027-12-31", decision_ref: "dec_fx", reviewer: "role:owner", upstreams: ["fx"] }] };
  const yes = packet.decisions.map((d) => ({ ...d, decided_on: "2026-12-16", effect: "permits" }));
  const run = (decisions, slug = "ethereum") => evaluateSource({ register, licence_id: "lic-fx", admission: { decision: "admitted", slug }, gates: packet.gateway_packet.map((g) => ok(g.id)), packet: { decisions } }, { use: "institutional_api", now: NOW }).activation;
  const d11 = yes.find((d) => d.id.startsWith("D11")), d07 = yes.find((d) => d.id.startsWith("D07"));
  check("owner decisions: the complete packet of permits is the control", run(yes).allowed, run(yes));
  const variants = ["d11-live-ingest-switch", "D11-live-ingest-switch ", "D11", " D11 "].map((id) => run([...yes, { id, decided_on: "2026-12-20", effect: "withholds" }]));
  check("owner decisions: a refusal under a misspelt id of a required decision blocks, with no tag to name it", variants.every((r) => !r.allowed && r.blockers.includes("owner_decision_D11-live-ingest-switch_ambiguous_id")), variants);
  const duplicates = both([...yes, { ...d11, effect: "withholds" }], run).concat(both([...yes, { ...d11 }], run), both([...yes, { ...d11, decided_on: null }], run));
  check("owner decisions: a duplicate blocks, whether it agrees, refuses or is unanswered, in either order", duplicates.every((r) => !r.allowed), duplicates);
  const finality = [undefined, null, "all except ethereum", { includes: () => true }, []].map((networks) => run(yes.map((d) => (d === d07 ? { ...d, networks } : d))));
  check("owner decisions: a finality rule that names no network, or names them in a sentence, covers none", finality.every((r) => !r.allowed), finality);
  check("owner decisions: a decision for Ethereum does not cover another network", !run(yes, "base").allowed);
  check("owner decisions: no time, no evaluation", [NaN, undefined, "2026-12-24"].every((now) => { try { evaluateSource({ packet: { decisions: yes } }, { use: "institutional_api", now }); return false; } catch (e) { return e instanceof TypeError; } }));
}
{
  const doc = json("docs/decisions/cloudflare-network-admission.json"), codes = (d) => validateAdmission(d).map((p) => p.code);
  const swap = (over) => { const d = clone(doc), i = d.production.findIndex((r) => r.slug === "arbitrum" || r.network.startsWith("Arbitrum")); d.production[i] = { ...clone(d.production.find((r) => r.slug === "ethereum")), ...over }; return d; };
  check("admission: the committed record is valid: Ethereum candidate-only, 24 blocked", codes(doc).length === 0 && doc.production.filter((r) => r.decision === "blocked").length === 24 && doc.production.find((r) => r.slug === "ethereum").decision === "candidate-only", codes(doc));
  check("admission: a second Ethereum in another network's place is refused, by spelling or by chain id", codes(swap({ slug: "ethereum ", network: "Ethereum " })).includes("duplicate_slug") && codes(swap({ slug: "ether", network: "Ether" })).includes("duplicate_chain_id"));
  const extra = clone(doc); extra.production.unshift({ ...clone(extra.production.find((r) => r.slug === "ethereum")), decision: "admitted" });
  const req = { mode: "strict", revision: { id: "r", signed: true }, activeRevisionId: "r" };
  const asked = ["ethereum", "Ethereum", 1].map((network) => decideSource(extra, { ...req, network }));
  check("admission: an admitted copy of Ethereum in front of the real row gives no live source", asked.every((r) => r.live_ingestion === false && r.effective_source === "none" && r.reason === "ambiguous_network_record"), asked);
}

/* ---------- 5. the pilot decision (#832) ---------- */
{
  const at = { now: Date.parse("2026-12-25T00:00:00Z") };
  const seedRec = PD.seedRecord(json("docs/decisions/cloudflare-network-admission.json"));
  const clean = () => ({ ...clone(seedRec),
    lines: seedRec.lines.map((l) => ({ ...l, status: "measured", stage: "restricted_pilot", revision: "rev", blocker: null, reviewer: "role:reviewer", evidence: ["synthetic"] })),
    verification: Object.fromEntries(PD.VERIFICATION_ITEMS.map((k) => [k, { author: "role:author", verified_by: "role:verifier", result: "pass" }])),
    signature: { signer: "role:owner", role: "owner", signed_on: "2026-12-24", decision: "go", scope: "synthetic", reevaluation_trigger: "any", stop_condition: "any" } });
  const status = (edit) => { const r = clean(); edit(r); return PD.checkRecord(r, at).outcome.status; };
  check("decision: the record as it stands is not decidable; a complete synthetic one is the control", PD.checkRecord(seedRec, at).outcome.status === "not_yet_decidable" && status(() => {}) === "go", PD.checkRecord(clean(), at).problems);
  const cases = {
    "author unknown": (r) => { r.verification.position.author = null; },
    "verifier is the author in other letters": (r) => { r.verification.position.verified_by = "Role:Author "; },
    "signer wrote the evidence": (r) => { r.signature.signer = "ROLE:author"; },
    "signed in the future": (r) => { r.signature.signed_on = "2099-01-01"; },
    "signed on 30 February": (r) => { r.signature.signed_on = "2026-02-30"; },
    "a line without reviewer": (r) => { r.lines[2].reviewer = null; },
    "a line without evidence": (r) => { r.lines[2].evidence = []; },
    "no lines": (r) => { r.lines = []; },
    "a line status nobody defined": (r) => { r.lines[0].status = "done"; },
    "a fixture line": (r) => { r.lines[0].status = "fixture"; },
    "a network missing": (r) => { r.networks.rows.pop(); },
    "no signature": (r) => { r.signature = null; },
    "only the owner's direction": (r) => { r.signature = null; r.owner_direction = { decision: "go" }; r.proposed_decision = "go"; },
  };
  const got = Object.fromEntries(Object.entries(cases).map(([k, f]) => [k, status(f)]));
  check(`decision: ${Object.keys(cases).length} single faults in that record each take the "go" away`, Object.values(got).every((s) => s === "not_yet_decidable"), got);
}

/* ---------- 6. the outbox, finality by hash, and unknown finality ---------- */
{
  const world = () => { const clock = () => 1e12, coord = OB.createCoordinator({ chain: "eip155:1", source: "g", clock }); return { coord, stores: OB.createStores(), queue: OB.createQueue({ clock }), fence: coord.acquire("w").token, partition: "p" }; };
  const win = (from, b = "a") => ({ from, to: from + 9, block_hash: `${b}${from + 9}`, events: [{ i: from }] });
  const w = world(), ran = []; let once = true;
  for (const f of [0, 10, 20, 30]) await OB.ingestWindow({ ...w, window: win(f) });
  const apply = (ref) => { if (once && ref.range[0] === 10) { once = false; throw new Error("fixture: isolate died"); } ran.push(ref.op_id); };
  const first = OB.consumeBatch({ ...w, apply });
  for (let i = 0; i < 5; i++) OB.consumeBatch({ ...w, apply });
  check("an effect that throws is retried, and the messages behind it still run: four windows, four effects, once each", first.retried === 1 && ran.length === 4 && new Set(ran).size === 4 && OB.watermarks(w.stores, "p").reconciled === 39, [first, ran]);
  const never = world(); for (const f of [0, 10]) await OB.ingestWindow({ ...never, window: win(f) });
  for (let i = 0; i < 20; i++) OB.consumeBatch({ ...never, apply: (ref) => { if (ref.range[0] === 0) throw new Error("fixture"); } });
  check("one that always throws ends as a dead letter, and the watermark waits there", never.queue.dead.length === 1 && OB.watermarks(never.stores, "p").reconciled === -1, never.queue.dead.length);

  const source = { 9: "a9", 19: "b19", 29: null };
  const hashAt = (n) => source[n];
  const n = OB.markFinalized(w.stores, "p", 39, { hashAt }), again = OB.markFinalized(w.stores, "p", 39, { hashAt });
  const signals = w.stores.d1.fork_signals.filter((s) => s.kind === "final_hash_mismatch");
  const release = OB.advanceRelease({ ...w, generation: w.coord.generation, pointer: { height: -1 } });
  check("finality by hash: only the window the source calls final becomes final; the other branch is one signal, and the release stops before it", n === 1 && again === 0 && signals.length === 1 && signals[0].held_hash === "a19" && signals[0].incoming_hash === "b19" && release.height === 9, [n, again, signals, release]);
  check("…so the window on the replaced branch can still be taken back", OB.rewindWindows({ ...w, ancestor: 9 }).retracted === 3);
}
{
  const stored = HASHED(11), theirs = HASHED(12, "b", 8), fork = (finalized) => FR.classifyFork({ stored, incoming: theirs[11], source: { header: (n) => theirs[n] ?? null }, finalized });
  check("a fork while the final height is unknown is quarantined, not rewound", [undefined, null, NaN, "9"].every((f) => fork(f).kind === "finalized_conflict") && fork(7).kind === "shallow_reorg" && fork(8).kind === "finalized_conflict", [undefined, null, NaN, "9"].map((f) => fork(f).kind));
  const q = { kind: "finalized_conflict", raised_by: "role:operator" };
  check("a quarantine is not released by the person who raised it, however they spell their name", ["Role:Operator", " role:operator "].every((reviewer) => !FR.releaseReview(q, { reviewer, decision: "release" }).released) && FR.releaseReview(q, { reviewer: "role:reviewer", decision: "release" }).released);
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
