// Independent verification oracles and adversarial fixtures for the evidence
// and assurance modules: #747, #749, #750, #772, #773, #826, #828
// (DFS-20261218-S02). Offline and synthetic.
//
// Each "oracle" check recomputes a figure stated in the issue with this file's
// own exact BigInt rational arithmetic. It does not use the module's decimal
// library, so the module and the oracle cannot share a defect. Each
// "adversarial" check feeds an input that used to produce a figure, a rank or
// an independence claim from missing or malformed evidence; it must now
// produce an explicit abstention.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/evidence-oracles.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as CC from "../worker/lib/correction-cases.js";
import * as EA from "../worker/lib/economic-admission.js";
import * as G from "../worker/lib/lookthrough-graph.js";
import * as RE from "../scripts/validation/rare-event.mjs";
import * as AB from "../scripts/validation/alert-bias.mjs";
import * as AK from "../scripts/validation/as-known-replay.mjs";
import * as RS from "../scripts/validation/rank-stability.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const safe = (f) => { try { return f(); } catch (e) { return { threw: String(e?.message ?? e) }; } };

// ── exact rationals, independent of worker/lib/decimal.js ──
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
const Q = (n, d = 1n) => { n = BigInt(n); d = BigInt(d); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d) || 1n; return [n / g, d / g]; };
const qd = (s) => { const [i, f = ""] = String(s).split("."); return Q(BigInt(i + f), 10n ** BigInt(f.length)); };
const add = ([a, b], [c, d]) => Q(a * d + c * b, b * d);
const sub = (x, [c, d]) => add(x, [-c, d]);
const mul = ([a, b], [c, d]) => Q(a * c, b * d);
const div = ([a, b], [c, d]) => Q(a * d, b * c);
const eq = (x, y) => x[0] === y[0] && x[1] === y[1];
const str = ([n, d]) => (d === 1n ? String(n) : `${n}/${d}`);
// Round half to even at k places, as a plain decimal string without trailing zeros.
function roundHalfEven([n, d], k) {
  const s = 10n ** BigInt(k), num = n * s, q = num / d, r = num % d;
  let v = q; if (2n * r > d || (2n * r === d && q % 2n !== 0n)) v = q + 1n;
  const neg = v < 0n, a = (neg ? -v : v).toString().padStart(k + 1, "0");
  const out = (a.slice(0, -k) || "0") + "." + a.slice(-k);
  return (neg ? "-" : "") + out.replace(/\.?0+$/, "");
}

// ── #750 health factor: collateral × threshold / debt ──
{
  const hf = (c, t, d) => CC.healthFactor({ collateral: c, threshold: t, debt: d });
  const want88 = roundHalfEven(div(mul(qd("125000"), qd("0.8")), qd("88000")), 4);
  const want80 = roundHalfEven(div(mul(qd("125000"), qd("0.8")), qd("80000")), 4);
  check(`#750 oracle: 125,000 × 0.8 / 88,000 = ${want88} (stated 1.1364)`, want88 === "1.1364" && hf("125000", "0.8", "88000").value === want88, hf("125000", "0.8", "88000"));
  check(`#750 oracle: 125,000 × 0.8 / 80,000 = ${want80} (stated 1.2500)`, want80 === "1.25" && hf("125000", "0.8", "80000").value === want80);
  // A seeded sweep: the module and the oracle agree on every value.
  let s = 11; const R = () => ((s = (s * 1103515245 + 12345) >>> 0) % 900000) + 1000;
  const misses = [];
  for (let i = 0; i < 200; i++) {
    const c = String(R()), d = String(R()), t = `0.${String(R() % 99 + 1).padStart(2, "0")}`;
    const want = roundHalfEven(div(mul(qd(c), qd(t)), qd(d)), 4), got = hf(c, t, d).value;
    if (got !== want) misses.push({ c, t, d, want, got });
  }
  check("#750 oracle: 200 seeded health factors agree with exact half-even rounding to 4 places", misses.length === 0, misses.slice(0, 3));
  for (const [label, args, reason] of [
    ["negative debt", ["125000", "0.8", "-5"], "invalid_debt"],
    ["negative collateral", ["-125000", "0.8", "88000"], "invalid_collateral"],
    ["threshold written as a percent (80)", ["125000", "80", "88000"], "invalid_threshold"],
    ["threshold above 1", ["125000", "1.5", "88000"], "invalid_threshold"],
    ["threshold of 0", ["125000", "0", "88000"], "invalid_threshold"],
    ["missing debt", ["125000", "0.8", null], "debt_missing"],
    ["zero debt", ["125000", "0.8", "0.00"], "no_debt"],
  ]) {
    const r = hf(...args);
    check(`#750 adversarial: ${label} withholds HF (${reason}), never a figure`, r.status === "withheld" && r.value === null && r.reason === reason, r);
  }
}

// ── #772 competing hazards and robust ranking ──
{
  // S_t = Π(1 − l − x); loss = Σ S_{t−1}·l_t; exit = Σ S_{t−1}·x_t.
  const hz = [["0.1", "0.2"], ["0.05", "0.05"]];
  let S = Q(1), L = Q(0), X = Q(0);
  for (const [l, x] of hz) { L = add(L, mul(S, qd(l))); X = add(X, mul(S, qd(x))); S = mul(S, sub(sub(Q(1), qd(l)), qd(x))); }
  const m = RE.cumulativeIncidence(hz.map(([l, x]) => ({ loss: l, exit: x })));
  check(`#772 oracle: loss ${str(L)} = 13.5%, exit ${str(X)} = 23.5%, survival ${str(S)} = 63%`,
    eq(L, Q(135, 1000)) && eq(X, Q(235, 1000)) && eq(S, Q(63, 100)) && m.loss === str(L) && m.exit === str(X) && m.survival === str(S), m);
  check("#772 oracle: the three shares sum to exactly 1", eq(add(add(L, X), S), Q(1)) && m.sums_to_one === true);
  for (const [label, h] of [["sum above 1", { loss: "0.6", exit: "0.5" }], ["negative", { loss: "-0.1", exit: "0" }], ["missing exit", { loss: "0.1" }], ["not a number", { loss: "NaN", exit: "0" }]]) {
    check(`#772 adversarial: invalid hazard (${label}) is refused`, "threw" in safe(() => RE.cumulativeIncidence([h])));
  }
  const rr = RE.robustRanking;
  check("#772 oracle: A=[10,20], B=[15,25] keeps its order", rr([10, 20], [15, 25]).robust === true && rr([10, 20], [15, 25]).higher === "B");
  check("#772 oracle: A=[10,30], B=[15,20] flips, so no robust ranking", rr([10, 30], [15, 20]).robust === false && rr([10, 30], [15, 20]).reason === "order_flips_across_scenarios");
  check("#772 adversarial: missing scenario values are not zero and give no ranking", rr([null, null], [15, 25]).robust === false && rr([null, null], [15, 25]).reason === "scenario_value_missing", rr([null, null], [15, 25]));
  check("#772 adversarial: numeric strings are not scenario values", rr(["10", "20"], [15, 25]).reason === "scenario_value_missing");
  check("#772 adversarial: identical scenarios are a tie, not a flip", rr([10, 20], [10, 20]).reason === "tied_in_every_scenario");
  check("#772 adversarial: no scenarios gives no ranking", rr([], []).reason === "no_scenarios");
}

// ── #749 finite facility: allocations never exceed capacity ──
{
  const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/lookthrough-graph/portfolio.json"), "utf8"));
  const rev = fx.revisions[0];
  const f0 = G.evaluate(rev, "verified").facilities[0];
  const total = f0.requests.reduce((a, r) => add(a, qd(r.allocated)), Q(0));
  check("#749 oracle: two claims of 80 on 100 get 100 combined", eq(total, Q(100)) && eq(qd(f0.allocated), Q(100)), f0);
  let s = 5; const R = (n) => ((s = (s * 1103515245 + 12345) >>> 0) % n);
  const bad = [];
  for (let i = 0; i < 150; i++) {
    const r = JSON.parse(JSON.stringify(rev));
    const cap = `${R(500)}.${String(R(100)).padStart(2, "0")}`;
    r.facilities[0].capacity = cap;
    r.facilities[0].requests = Array.from({ length: 1 + R(5) }, (_, k) => ({ holding: `pos_fz${k}`, quantity: `${R(300)}.${String(R(1000)).padStart(3, "0")}` }));
    const f = safe(() => G.evaluate(r, "verified").facilities[0]);
    if (f.threw) { bad.push({ cap, threw: f.threw }); continue; }
    const asked = r.facilities[0].requests.reduce((a, q) => add(a, qd(q.quantity)), Q(0));
    const got = f.requests.reduce((a, q) => add(a, qd(q.allocated)), Q(0));
    const over = (x, y) => x[0] * y[1] > y[0] * x[1];
    const each = f.requests.every((q, k) => !over(qd(q.allocated), qd(r.facilities[0].requests[k].quantity)) && !qd(q.allocated)[0].toString().startsWith("-"));
    const fullWhenFits = over(asked, qd(cap)) || eq(got, asked);
    if (over(got, qd(cap)) || !each || !fullWhenFits) bad.push({ cap, asked: str(asked), got: str(got) });
  }
  check("#749 oracle: 150 seeded facilities never allocate above capacity or above a request, and fill in full when they fit", bad.length === 0, bad.slice(0, 3));
}

// ── #747 ledger reconciliation cannot be plugged ──
{
  const base = { opening: "1000", closing: "1000", rounding: "0", fee_behavior: "known", decimals: 6, movements: [], fees: [] };
  const rl = (p) => safe(() => EA.reconcileLedger({ ...base, ...p }));
  // Oracle: opening + Σin − Σout − Σfees + rounding = closing, exactly.
  const p = { opening: "1000", closing: "1094.996", movements: [{ id: "m1", kind: "in", amount: "100", receipt: "r1" }, { id: "m2", kind: "out", amount: "5", receipt: "r2" }], fees: ["0.004"], rounding: "0" };
  const want = sub(sub(add(qd("1000"), qd("100")), qd("5")), qd("0.004"));
  check("#747 oracle: 1000 + 100 − 5 − 0.004 = 1094.996 reconciles", eq(want, qd("1094.996")) && rl(p).ok === true, rl(p));
  for (const [label, q, re] of [
    ["a 5-unit hole plugged by rounding", { closing: "1005", rounding: "5" }, /exceeds one native unit/],
    ["rounding without stated decimals", { closing: "1000.000001", rounding: "0.000001", decimals: undefined }, /stated decimals/],
    ["a hole plugged by a negative fee", { closing: "1005", fees: ["-5"] }, /non-negative decimals/],
    ["a fee that is not a decimal", { fees: ["abc"] }, /non-negative decimals/],
    ["a movement direction typo", { closing: "900", movements: [{ id: "m1", kind: "In", amount: "100", receipt: "r1" }] }, /unknown direction/],
    ["a movement with no direction", { closing: "900", movements: [{ id: "m1", amount: "100", receipt: "r1" }] }, /unknown direction/],
    ["one receipt counted twice", { closing: "1200", movements: [{ id: "m1", kind: "in", amount: "100", receipt: "r1" }, { id: "m2", kind: "in", amount: "100", receipt: "r1" }] }, /reuses receipt/],
  ]) {
    const r = rl(q);
    check(`#747 adversarial: ${label} does not reconcile`, r.ok === false && (r.problems || []).some((x) => re.test(x)), r);
  }
  check("#747: rounding of exactly one native unit is still accepted", rl({ closing: "1000.000001", rounding: "0.000001" }).ok === true);
}

// ── #773 independent corroboration ──
{
  const ic = AB.independentCorroboration;
  check("#773: a shared upstream source is not independent", ic({ upstream: ["oracle_A", "indexer_1"] }, { upstream: ["indexer_1"] }).independent === false);
  check("#773: disjoint known upstreams are independent", ic({ upstream: ["oracle_A"] }, { upstream: ["oracle_B"] }).independent === true);
  for (const [label, a, b] of [["an empty upstream", { upstream: ["oracle_A"] }, { upstream: [] }], ["no upstream field", { upstream: ["oracle_A"] }, {}], ["blank names only", { upstream: ["oracle_A"] }, { upstream: ["  "] }]]) {
    const r = safe(() => ic(a, b));
    check(`#773 adversarial: ${label} is unknown provenance, not independence`, r.independent === false && r.reason === "upstream_unknown", r);
  }
  check("#773 adversarial: case and whitespace variants are the same source", ic({ upstream: ["Indexer_1"] }, { upstream: [" indexer_1 "] }).independent === false);
}

// ── #826 overlap counted once ──
{
  const ex = [{ dependency: "P", position: "A", amount: 400 }, { dependency: "P", position: "A", amount: 400 }, { dependency: "P", position: "B", amount: 300 }];
  const uniq = new Map(ex.map((e) => [`${e.dependency}|${e.position}`, e.amount]));
  const want = [...uniq.values()].reduce((a, b) => a + b, 0);
  const got = AK.overlapOnce(ex)[0];
  check(`#826 oracle: overlap is counted once per dependency and position (${want}, not 1,100)`, want === 700 && got.amount === 700 && got.status === "quantified", got);
  for (const [label, rows] of [
    ["the same position with conflicting amounts", [{ dependency: "P", position: "A", amount: 400 }, { dependency: "P", position: "A", amount: 900 }]],
    ["a string amount", [{ dependency: "P", position: "A", amount: "400" }]],
    ["a missing amount", [{ dependency: "P", position: "A" }]],
    ["a negative amount", [{ dependency: "P", position: "A", amount: -400 }]],
  ]) {
    const r = AK.overlapOnce(rows)[0], rev = AK.overlapOnce([...rows].reverse())[0];
    check(`#826 adversarial: ${label} leaves the dependency unresolved, whatever the order`, r.status === "unresolved" && r.amount === null && rev.status === "unresolved" && rev.amount === null, r);
  }
}

// ── #828 rank from known supply only ──
{
  const D = "2026-07-01T00:00:00Z";
  const cohort = (amounts, prices) => ({
    members: Object.keys(prices).map((id) => ({ id, listed_from: "2026-01-01T00:00:00Z" })),
    prices: Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, { [D]: v }])),
    supply: Object.entries(amounts).map(([id, amount]) => ({ id, date: D, kind: "circulating", amount, known_at: D })),
  });
  for (const [label, amt, reason] of [["NaN", NaN, "supply_invalid"], ["negative", -5, "supply_invalid"], ["numeric string", "100", "supply_invalid"], ["null", null, "supply_unknown"]]) {
    const r = RS.rankAt(cohort({ A: amt, B: 1 }, { A: 10, B: 1 }), D, { published_at: D });
    check(`#828 adversarial: a ${label} circulating amount yields no rank (${reason})`, !r.ranked.some((x) => x.id === "A") && r.unrankable.some((u) => u.id === "A" && u.reason === reason), r);
  }
  const t = RS.rankAt(cohort({ A: 3, B: 1 }, { A: 0.1, B: 0.3 }), D, { published_at: D });
  check("#828 oracle: equal capitalisations (3 × 0.1 and 1 × 0.3) compare equal despite float noise: order is by id", t.ranked.map((x) => `${x.id}:${x.rank}`).join() === "A:1,B:2" && t.ranked[0].cap === t.ranked[1].cap, t.ranked);
  const c3 = RS.rankAt(cohort({ A: 2, B: 1, C: 1, E: 1 }, { A: 1, B: 2, C: 2, E: 1 }), D, { published_at: D });
  check("#828 oracle: equal caps get distinct ranks, id ascending", c3.ranked.map((x) => `${x.id}:${x.rank}`).join() === "A:1,B:2,C:3,E:4", c3.ranked);
}

console.log(`\n${pass}/${pass + fail} evidence-oracles checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "evidence-oracles", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
