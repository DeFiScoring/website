/* Systemic risk and stress-testing benchmark fixtures (INT-047, DeFiScoring/website#1115).
 *
 * Internal engineering-intelligence pipeline only. Checks the synthetic stress
 * benchmarks in tools/intel/finance/stress-benchmarks.v1.json against the
 * exact oracles (tools/intel/finance/stress-oracles.js), runs sensitivity,
 * permutation and conservation properties through the #1114 harness, cross-
 * checks the oracles against validation/lib/liquidation-cascade.js (#509),
 * scripts/validation/stress-propagation.mjs (#520) and
 * worker/lib/model-compare.js jointShock where their models coincide, and runs
 * a mutation check on a temporary copy.
 *
 *   node --import ./test/lib/net-guard.mjs test/intel-stress-benchmarks.mjs
 *   ... --core          benchmarks, properties and cross-checks only (what each mutant run executes)
 *   ... --no-mutants    skip the mutation check
 *   TEST_SEED=<uint32>  another property seed (default 1115)
 *
 * Offline, synthetic inputs only. No engine under validation/, scripts/ or
 * worker/ is edited: mutants are applied to a temporary copy. Every number is
 * a scenario result for stated synthetic inputs and rules: not a probability,
 * forecast or expected loss.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCascade, attribute, CASCADE_FIXTURES, sameRational } from "../validation/lib/liquidation-cascade.js";
import { propagate, lookThroughExposure } from "../scripts/validation/stress-propagation.mjs";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import { jointShock } from "../worker/lib/model-compare.js";
import { seeded, mulberry32, G } from "../tools/intel/finance/prng.js";
import { checkProperty, replay } from "../tools/intel/finance/property.js";
import * as O from "../tools/intel/finance/stress-oracles.js";
import * as S from "../tools/intel/finance/stress-scenarios.js";
import { q, qAdd, qSub, qMul, qDiv, qCmp, qSum } from "../tools/intel/finance/invariants.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE = process.argv.includes("--core");
const NO_MUTANTS = process.argv.includes("--no-mutants");
/** Set by the mutant runner: only this area counts for the mutant, so only it runs. */
const ONLY_AREA = process.argv.includes("--core") ? process.env.INTEL_ONLY_AREA || null : null;
const inArea = (area) => !ONLY_AREA || area === ONLY_AREA;
const results = [];
function check(name, cond, detail) {
  if (ONLY_AREA && !name.startsWith(`${ONLY_AREA}: `)) return;
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? v.toString() : v))?.slice(0, 900)));
}
const info = (s) => console.log(`INFO  ${s}`);
const safe = (f) => { try { return f(); } catch (e) { return { state: "threw", error: e?.message ?? String(e) }; } };
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const eqJ = (a, b) => S.canonicalJson(a) === S.canonicalJson(b);
// Outputs can be longer than any input (e.g. 36 places from 18-place inputs), so read them with the unbounded canonical parser.
const V = (s) => O.parseCanonical(s);
const cmpS = (a, b) => qCmp(V(a), V(b));
const subset = (a, b) => a.every((x) => b.includes(x));
const fail = (reason, detail = null) => ({ ok: false, reason, detail });
const discard = (reason) => ({ discard: true, reason });
const ratStr = (x) => `${x.n}/${x.d}`;

const { seed, reproduce } = seeded("intel-stress-benchmarks", 1115);
const RUNS = 150;
const BENCH = "tools/intel/finance/stress-benchmarks.v1.json";
const bench = readJson(BENCH);
const FAM_AREA = { contagion: "Contagion", liquidity: "Liquidity", solvency: "Solvency" };
const prop = (area, name, args) => {
  if (!inArea(area)) return null;
  const r = checkProperty({ name, seed, runs: RUNS, ...args });
  check(`${area}: ${name}`, r.ok, r.failure === "counterexample" ? { reproduce: reproduce(), counterexample: r.counterexample } : { failure: r.failure, passed: r.passed, discard_ratio: r.discard_ratio, reasons: r.discard_reasons });
  info(`${name}: ${r.passed} passed (${r.examples_checked} examples), ${r.discarded} discarded (${(r.discard_ratio * 100).toFixed(1)}%), seed ${seed}`);
  return r;
};
const valid = (family) => (p) => O.validateParams(family, p).length === 0;

// ================================================================ benchmarks: hand-derived and seeded cases
{
  check("Benchmarks: file schema, status and provisional markers", bench.schema === S.BENCHMARK_SCHEMA && bench.status === "synthetic"
    && bench.reference.provisional_until === "DeFiScoring/website#1112" && bench.fixtures.provisional_until === "DeFiScoring/website#1113");
  for (const fam of S.FAMILIES) {
    const hand = bench.hand_cases.filter((c) => c.family === fam);
    check(`Benchmarks: at least 4 hand-derived ${fam} cases`, hand.length >= 4, hand.length);
  }
  const contagionIds = bench.hand_cases.filter((c) => c.family === "contagion").map((c) => c.id);
  check("Benchmarks: contagion hand cases cover chain, ring, star and complete graph", ["chain", "ring", "star", "complete"].every((t) => contagionIds.includes(`contagion-${t}`)));
  const edgeIds = bench.hand_cases.map((c) => c.id).join(" ");
  check("Benchmarks: edge cases cover zero liabilities, everyone defaults, nobody defaults and exactly at threshold",
    /zero-liabilities/.test(edgeIds) && /everyone/.test(edgeIds) && /nobody/.test(edgeIds) && /exactly-at-threshold|at-level-boundary/.test(edgeIds));
  for (const c of bench.hand_cases) {
    const area = FAM_AREA[c.family];
    if (!inArea(area)) continue;
    const probs = S.validateScenario(c);
    check(`${area}: hand ${c.id} is a valid synthetic scenario with hand provenance`, probs.length === 0 && c.seed === null && c.provenance.derivation === "hand", probs);
    const r = safe(() => S.checkScenario(c));
    check(`${area}: hand ${c.id} — oracle equals the hand derivation`, r.ok, r.diff ?? r);
  }
  const regen = safe(() => S.generatedSuite({ seed: bench.generator.seed, perFamily: bench.generator.per_family }));
  check("Benchmarks: seeded cases regenerate from the recorded seed", Array.isArray(regen) && regen.length === bench.generated_cases.length, regen.error ?? regen.length);
  for (const [i, c] of bench.generated_cases.entries()) {
    const area = FAM_AREA[c.family];
    if (!inArea(area)) continue;
    const probs = S.validateScenario(c);
    check(`${area}: generated ${c.id} is valid, oracle-derived and hash-pinned`, probs.length === 0 && c.provenance.derivation === "oracle" && Number.isInteger(c.seed), probs);
    const g = Array.isArray(regen) ? regen[i] : null;
    check(`${area}: generated ${c.id} replays: same params, expected and hash from seed ${c.seed}`, g && eqJ(g.params, c.params) && eqJ(g.expected, c.expected) && g.expected_sha256 === c.expected_sha256,
      g && { expected: c.expected_sha256, got: g.expected_sha256 });
  }
  const fileProblems = safe(() => S.validateBenchmarkFile(bench));
  check("Benchmarks: file-level validation — unique ids, hand cases without a seed, every generated case replays from its seed to the same hash", Array.isArray(fileProblems) && fileProblems.length === 0, fileProblems);
  const families = new Set(bench.generated_cases.map((c) => c.family));
  check("Benchmarks: seeded cases cover every family with 3–8 node networks", S.FAMILIES.every((f) => families.has(f)) && bench.generated_cases.every((c) => c.params.nodes.length >= 3 && c.params.nodes.length <= 8));
}

// ================================================================ oracle algorithms: termination, bounds, uniqueness
{
  const all = bench.hand_cases.concat(bench.generated_cases);
  const contagion = all.filter((c) => c.family === "contagion").map((c) => ({ c, r: safe(() => O.contagionOracle(c.params)) }));
  check("Contagion: fictitious-default rounds ≤ n and linear solves ≤ n on every benchmark", contagion.every(({ c, r }) => r.state === "computed" && r.rounds <= c.params.nodes.length && r.linear_solves <= c.params.nodes.length),
    contagion.filter(({ c, r }) => !(r.rounds <= c.params.nodes.length)).map(({ c }) => c.id));
  const nonUnique = bench.hand_cases.find((c) => c.id === "contagion-non-unique-ring");
  const lower = { ...nonUnique.params };
  const sys = O.contagionSystem(lower);
  const half = sys.pbar.map(() => q(5n));
  check("Contagion: non-unique ring — a lower constant vector (5, 5, 5) also clears; the oracle reports the greatest (10) and flags not_guaranteed",
    O.clearingMap(sys, half).every((v, i) => qCmp(v, half[i]) === 0) && O.contagionOracle(lower).clearing.A === "10" && O.contagionOracle(lower).uniqueness === "not_guaranteed");
  // Zero-surplus cycles away from node 0: a lower vector also clears, and only the flag says so.
  for (const [id, lowerOf] of [["contagion-idle-pair", { B: 4n, C: 4n }], ["contagion-mixed-components", { D: 1n, E: 1n }]]) {
    const hc = bench.hand_cases.find((c) => c.id === id);
    const sy = O.contagionSystem(hc.params), r = O.contagionOracle(hc.params);
    const greatest = hc.params.nodes.map((n) => V(r.clearing[n]));
    const low = hc.params.nodes.map((n, i) => (n in lowerOf ? q(lowerOf[n]) : greatest[i]));
    check(`Contagion: ${id} — the zero-surplus cycle (not containing node 0) also clears at ${Object.entries(lowerOf).map(([k, v]) => `${k} = ${v}`).join(", ")}; the oracle reports the greatest vector and flags not_guaranteed`,
      O.clearingMap(sy, low).every((v, i) => qCmp(v, low[i]) === 0) && low.some((v, i) => qCmp(v, greatest[i]) < 0) && r.uniqueness === "not_guaranteed", { clearing: r.clearing, uniqueness: r.uniqueness });
  }
  const ringP = bench.hand_cases.find((c) => c.id === "contagion-ring").params;
  const it = [1, 2, 5, 20].map((k) => O.clearingIterate(ringP, k));
  const ringExact = O.contagionOracle(ringP);
  check("Contagion: on the ring, plain iteration from full payment decreases toward the exact vector without reaching it in 20 steps (why the oracle solves exactly)",
    it.every((p, k) => k === 0 || p.every((v, i) => qCmp(v, it[k - 1][i]) <= 0)) && it[3].every((v, i) => qCmp(v, V(ringExact.clearing[ringP.nodes[i]])) >= 0) && it[3].some((v, i) => qCmp(v, V(ringExact.clearing[ringP.nodes[i]])) > 0));
  const liq = all.filter((c) => c.family === "liquidity").map((c) => ({ c, r: safe(() => O.liquidityOracle(c.params)) }));
  check("Liquidity: equilibrium rounds ≤ ladder levels + 1 on every benchmark", liq.every(({ c, r }) => r.state === "computed" && r.rounds <= c.params.ladder.length + 1));
  const atT = bench.hand_cases.find((c) => c.id === "solvency-exactly-at-threshold").params;
  const crit = O.solvencyCriticalShock(atT, 2);
  check("Solvency: solvencyCriticalShock at l = (1 − τ)V exactly (node C of solvency-exactly-at-threshold: l = 90 = 0.9·100) is { kind: at, shock: 0 }, not always",
    crit.kind === "at" && crit.shock === "0" && !O.solvencyOracle({ ...atT, shock: atT.shock.map(() => "0") }).breach_set.includes("C"), crit);
  const sp = O.solveExact([[q(1n), q(-1n)], [q(-1n), q(1n)]], [q(0n), q(0n)]);
  check("Contagion: the exact solver reports a singular system instead of dividing by zero", sp === null);
}

// ================================================================ sensitivity properties (#1114 checkProperty)
const cGen = S.paramsGen("contagion"), lGen = S.paramsGen("liquidity"), sGen = S.paramsGen("solvency");
{
  // Uniqueness flag on networks where e' = 0 (shock 1) and b = 0 are allowed, so zero-surplus cycles occur:
  // "guaranteed" must imply that the plain iteration from 0 (least fixed point) reaches the reported greatest vector.
  let flagged = 0, nonUnique = 0;
  const zeroGen = G.chain(G.record({ p: cGen, z: G.array(G.int(0, 2), { min: 8, max: 8 }) }), ({ p, z }) => () => ({
    ...p, shock: p.shock.map((x, i) => (z[i] === 0 ? "1" : x)), external_liabilities: p.external_liabilities.map((x, i) => (z[i] >= 1 ? "0" : x)) }));
  const num = (x) => Number(x.n) / Number(x.d);
  prop("Contagion", "uniqueness: on networks with e' = 0 and b = 0 allowed, guaranteed ⇒ the iteration from 0 converges to the reported greatest vector", {
    gen: zeroGen, assume: valid("contagion"),
    examples: bench.hand_cases.filter((c) => c.family === "contagion").map((c) => c.params),
    prop: (p) => {
      const r = O.contagionOracle(p), sys = O.contagionSystem(p);
      if (r.state !== "computed") return fail("not computed", r);
      const pbar = sys.pbar.map(num), e = sys.e.map(num), Pi = sys.L.map((row, i) => row.map((x) => (sys.pbar[i].n > 0n ? num(x) / pbar[i] : 0)));
      let lo = pbar.map(() => 0), step = Infinity;
      for (let k = 0; k < 20000 && step > 1e-13; k++) {
        const nx = lo.map((_, i) => Math.min(pbar[i], e[i] + lo.reduce((acc, pj, j) => acc + Pi[j][i] * pj, 0)));
        step = Math.max(...nx.map((v, i) => Math.abs(v - lo[i])));
        lo = nx;
      }
      const scale = Math.max(1, ...pbar);
      if (step > 1e-9 * scale) return discard("iteration from 0 did not settle in 20000 steps");
      const gap = Math.max(...p.nodes.map((id, i) => num(V(r.clearing[id])) - lo[i]));
      if (r.uniqueness === "not_guaranteed") { flagged++; if (gap > 1e-6 * scale) nonUnique++; return true; }
      return gap <= 1e-6 * scale || fail("flag guaranteed but the least fixed point is below the greatest", { gap, clearing: r.clearing, least: lo });
    },
  });
  info(`uniqueness flag: ${flagged} cases flagged not_guaranteed, ${nonUnique} of them with a lower fixed point found by iterating from 0`);
}
const handOf = (fam) => bench.hand_cases.filter((c) => c.family === fam).map((c) => c.params);
const handPairs = (fam, extra) => handOf(fam).map((p) => ({ p, ...extra }));
const sumMap = (m) => qSum(Object.values(m).map(V));
{
  // ---- contagion ----
  const bump = G.array(G.int(0, 100), { min: 8, max: 8 });
  const withShock = (p, b) => ({ ...p, shock: p.shock.map((s, i) => O.fmtQ(qAdd(V(s), qMul(qSub(q(1n), V(s)), q(BigInt(b[i]), 100n))))) });
  prop("Sensitivity", "contagion: a larger shock never reduces the default set, the default count or the total shortfall", {
    gen: G.record({ p: cGen, b: bump }), assume: (x) => valid("contagion")(x.p) && x.b.length === 8,
    examples: handPairs("contagion", { b: [10, 0, 50, 100, 0, 0, 0, 0] }),
    prop: ({ p, b }) => {
      const a = O.contagionOracle(p), m = O.contagionOracle(withShock(p, b));
      if (a.state !== "computed" || m.state !== "computed") return fail("not computed", { a: a.state, m: m.state });
      if (!subset(a.default_set, m.default_set)) return fail("default set shrank", { a: a.default_set, m: m.default_set });
      return cmpS(m.total_shortfall, a.total_shortfall) >= 0 || fail("shortfall fell", { a: a.total_shortfall, m: m.total_shortfall });
    },
  });
  const addAssets = (p, b) => ({ ...p, external_assets: p.external_assets.map((e, i) => O.fmtQ(qAdd(V(e), q(BigInt(b[i]), 10n)))) });
  prop("Sensitivity", "contagion: more external assets (liquidity) never increase defaults or shortfall", {
    gen: G.record({ p: cGen, b: bump }), assume: (x) => valid("contagion")(x.p) && x.b.length === 8,
    examples: handPairs("contagion", { b: [5, 5, 5, 5, 5, 5, 5, 5] }),
    prop: ({ p, b }) => {
      const a = O.contagionOracle(p), m = O.contagionOracle(addAssets(p, b));
      if (!subset(m.default_set, a.default_set)) return fail("default set grew", { a: a.default_set, m: m.default_set });
      return cmpS(m.total_shortfall, a.total_shortfall) <= 0 || fail("shortfall rose", { a: a.total_shortfall, m: m.total_shortfall });
    },
  });
  prop("Sensitivity", "contagion: continuity — added external assets Δ raise outside recovery and total equity each by between 0 and ΣΔ·(1 − s)", {
    gen: G.record({ p: cGen, b: bump }), assume: (x) => valid("contagion")(x.p) && x.b.length === 8,
    examples: handPairs("contagion", { b: [1, 2, 3, 4, 5, 6, 7, 8] }),
    prop: ({ p, b }) => {
      const a = O.contagionOracle(p), m = O.contagionOracle(addAssets(p, b));
      const dE = qSum(p.nodes.map((_, i) => qMul(q(BigInt(b[i]), 10n), qSub(q(1n), V(p.shock[i])))));
      const dR = qSub(V(m.external_recovery), V(a.external_recovery)), dV = qSub(sumMap(m.equity), sumMap(a.equity));
      const inRange = (x) => x.n >= 0n && qCmp(x, dE) <= 0;
      return (inRange(dR) && inRange(dV)) || fail("outside [0, ΣΔ]", { dR: ratStr(dR), dV: ratStr(dV), dE: ratStr(dE) });
    },
  });
  prop("Sensitivity", "contagion: stepwise at the threshold — a solvent node whose external assets fall by exactly its equity is at its threshold (no default, same clearing); by any ε more it defaults", {
    gen: G.record({ p: cGen, k: G.int(0, 7) }), assume: (x) => valid("contagion")(x.p),
    examples: [{ p: bench.hand_cases.find((c) => c.id === "contagion-nobody-defaults").params, k: 0 }],
    prop: ({ p, k }) => {
      const base = O.contagionOracle(p);
      const sys = O.contagionSystem(p);
      const cand = p.nodes.map((id, i) => i).filter((i) => !base.default_set.includes(p.nodes[i]) && V(base.equity[p.nodes[i]]).n > 0n && qCmp(sys.e[i], V(base.equity[p.nodes[i]])) >= 0);
      if (!cand.length) return discard("no solvent node with positive equity covered by its external assets");
      const setAt = (i, x) => ({ ...p, shock: p.shock.map((s, j) => (j === i ? "0" : s)), external_assets: p.external_assets.map((e, j) => (j === i ? ratStr(x) : e)) });
      const atOf = (i) => qSub(sys.e[i], V(base.equity[p.nodes[i]]));
      // Only candidates whose threshold value is representable within the bounds (fraction parts ≤ 24 digits, denominator lcm ≤ 30 digits).
      const rep = cand.filter((i) => valid("contagion")(setAt(i, atOf(i))));
      if (!rep.length) return discard("threshold value not representable within the bounds");
      const i = rep[k % rep.length], id = p.nodes[i];
      const at = atOf(i);
      const set = (x) => setAt(i, x);
      const atP = set(at);
      const r = O.contagionOracle(atP);
      if (r.default_set.includes(id) || !eqJ(r.clearing, base.clearing)) return fail("not exactly at the threshold", { id, base: base.clearing, at: r.clearing, defaults: r.default_set });
      if (at.n === 0n) return true;
      const eps = qCmp(at, q(1n, 1000n)) < 0 ? at : q(1n, 1000n);
      const below = set(qSub(at, eps));
      if (!valid("contagion")(below)) return true;
      const r2 = O.contagionOracle(below);
      return r2.default_set.includes(id) || fail("did not default below the threshold", { id, defaults: r2.default_set });
    },
  });
  // ---- liquidity ----
  const lBump = G.array(G.int(0, 1000), { min: 8, max: 8 });
  const addTo = (key, p, b, scale = 1n) => ({ ...p, [key]: p[key].map((x, i) => O.fmtQ(qAdd(V(x), q(BigInt(b[i]) * scale)))) });
  prop("Sensitivity", "liquidity: larger withdrawals never raise the price, shrink the illiquid set or reduce the shortfall", {
    gen: G.record({ p: lGen, b: lBump }), assume: (x) => valid("liquidity")(x.p), examples: handPairs("liquidity", { b: [100, 0, 300, 0, 0, 0, 0, 0] }),
    prop: ({ p, b }) => {
      const a = O.liquidityOracle(p), m = O.liquidityOracle(addTo("withdrawals", p, b));
      if (cmpS(m.price, a.price) > 0) return fail("price rose", { a: a.price, m: m.price });
      if (!subset(a.illiquid_set, m.illiquid_set)) return fail("illiquid set shrank", { a: a.illiquid_set, m: m.illiquid_set });
      return cmpS(m.total_shortfall, a.total_shortfall) >= 0 || fail("shortfall fell", { a: a.total_shortfall, m: m.total_shortfall });
    },
  });
  prop("Sensitivity", "liquidity: more cash never lowers the price, grows the illiquid set or raises the shortfall", {
    gen: G.record({ p: lGen, b: lBump }), assume: (x) => valid("liquidity")(x.p), examples: handPairs("liquidity", { b: [50, 50, 50, 0, 0, 0, 0, 0] }),
    prop: ({ p, b }) => {
      const a = O.liquidityOracle(p), m = O.liquidityOracle(addTo("cash", p, b));
      if (cmpS(m.price, a.price) < 0) return fail("price fell", { a: a.price, m: m.price });
      if (!subset(m.illiquid_set, a.illiquid_set)) return fail("illiquid set grew", { a: a.illiquid_set, m: m.illiquid_set });
      return cmpS(m.total_shortfall, a.total_shortfall) <= 0 || fail("shortfall rose", { a: a.total_shortfall, m: m.total_shortfall });
    },
  });
  prop("Sensitivity", "liquidity: a deeper ladder (every level's capacity doubled) never lowers the equilibrium price", {
    gen: lGen, assume: valid("liquidity"), examples: handOf("liquidity"),
    prop: (p) => {
      const deeper = { ...p, ladder: p.ladder.map((l) => ({ ...l, quantity: O.fmtQ(qMul(V(l.quantity), q(2n))) })) };
      if (!valid("liquidity")(deeper)) return discard("deeper ladder out of bounds");
      const a = O.liquidityOracle(p), m = O.liquidityOracle(deeper);
      return cmpS(m.price, a.price) >= 0 || fail("price fell", { a: a.price, m: m.price });
    },
  });
  prop("Sensitivity", "liquidity: stepwise — the equilibrium price is always one of p0, p0·f_k or p0·floor, and a fixed point of price(total sold)", {
    gen: lGen, assume: valid("liquidity"), examples: handOf("liquidity"),
    prop: (p) => {
      const r = O.liquidityOracle(p), sys = O.liquiditySystem(p), P = V(r.price);
      if (!sys.levels.some((x) => qCmp(x, P) === 0)) return fail("price not on the ladder", r.price);
      return qCmp(sys.price(V(r.total_sold)), P) === 0 || fail("not a fixed point", { price: r.price, sold: r.total_sold });
    },
  });
  // ---- solvency ----
  const sBump = G.array(G.int(0, 100), { min: 3, max: 3 });
  prop("Sensitivity", "solvency: a larger shock never shrinks the breach or insolvent sets or reduces either shortfall", {
    gen: G.record({ p: sGen, b: sBump }), assume: (x) => valid("solvency")(x.p), examples: handPairs("solvency", { b: [5, 50, 0] }),
    prop: ({ p, b }) => {
      const more = { ...p, shock: p.shock.map((s, k) => O.fmtQ(qAdd(V(s), qMul(qSub(q(1n), V(s)), q(BigInt(b[k]), 100n))))) };
      const a = O.solvencyOracle(p), m = O.solvencyOracle(more);
      if (!subset(a.breach_set, m.breach_set) || !subset(a.insolvent_set, m.insolvent_set)) return fail("a set shrank", { a: [a.breach_set, a.insolvent_set], m: [m.breach_set, m.insolvent_set] });
      return (cmpS(m.capital_shortfall, a.capital_shortfall) >= 0 && cmpS(m.insolvency_shortfall, a.insolvency_shortfall) >= 0) || fail("a shortfall fell", { a, m });
    },
  });
  prop("Sensitivity", "solvency: lower liabilities (more capital) never grow the breach set", {
    gen: G.record({ p: sGen, b: G.array(G.int(0, 100), { min: 8, max: 8 }) }), assume: (x) => valid("solvency")(x.p), examples: handPairs("solvency", { b: [100, 100, 100, 0, 0, 0, 0, 0] }),
    prop: ({ p, b }) => {
      const less = { ...p, liabilities: p.liabilities.map((l, i) => O.fmtQ(qMul(V(l), q(BigInt(100 - b[i]), 100n)))) };
      const a = O.solvencyOracle(p), m = O.solvencyOracle(less);
      return subset(m.breach_set, a.breach_set) || fail("breach set grew", { a: a.breach_set, m: m.breach_set });
    },
  });
  {
    const z = { nodes: ["A", "B", "C"], assets: ["X"], prices: ["1"], holdings: [["10"], ["0"], ["1"]], liabilities: ["0", "0", "0"], shock: ["0"], threshold: "0.1" };
    check("Solvency: solvencyCriticalShock is never for a node without liabilities, with or without assets, and the oracle agrees at a full shock",
      O.solvencyCriticalShock(z, 0).kind === "never" && O.solvencyCriticalShock(z, 1).kind === "never" && O.solvencyOracle({ ...z, shock: ["1"] }).breach_set.length === 0);
  }
  // Node k's liabilities are set to a share (1–99%) of (1 − τ)·V_k, so a critical uniform shock exists for it.
  const uniform = G.chain(G.record({ p: sGen, s: G.int(0, 100), k: G.int(0, 7), f: G.int(1, 99) }), ({ p, s, k, f }) => () => {
    const kk = k % p.nodes.length, sys = O.solvencySystem(p);
    const l = qMul(qMul(qSub(q(1n), sys.tau), sys.V[kk]), q(BigInt(f), 100n));
    return { p: { ...p, shock: p.shock.map(() => O.fmtQ(q(BigInt(s), 100n))), liabilities: p.liabilities.map((x, i) => (i === kk ? O.fmtQ(l) : x)) }, k: kk };
  });
  prop("Sensitivity", "solvency: stepwise at the critical uniform shock s* — not breached at s*, breached at s* + ε", {
    gen: uniform, assume: (x) => valid("solvency")(x.p),
    examples: [{ p: bench.hand_cases.find((c) => c.id === "solvency-exactly-at-threshold").params, k: 0 }],
    prop: ({ p, k }) => {
      const i = k % p.nodes.length, id = p.nodes[i];
      const c = O.solvencyCriticalShock(p, i);
      if (c.kind !== "at") return discard(`critical shock ${c.kind}`);
      const sStar = V(c.shock);
      const at = { ...p, shock: p.shock.map(() => ratStr(sStar)) };
      if (!valid("solvency")(at)) return discard("s* not representable");
      if (O.solvencyOracle(at).breach_set.includes(id)) return fail("breached exactly at s*", { id, s: c.shock });
      const eps = q(1n, 10n ** 9n), up = qAdd(sStar, eps);
      if (qCmp(up, q(1n)) > 0) return true;
      return O.solvencyOracle({ ...p, shock: p.shock.map(() => ratStr(up)) }).breach_set.includes(id) || fail("not breached just above s*", { id, s: c.shock });
    },
  });
  prop("Sensitivity", "solvency: continuity — |Δ capital shortfall| ≤ (1 − τ)·Σ h·p·|Δs| (piecewise linear, no jumps)", {
    gen: G.record({ p: sGen, b: sBump }), assume: (x) => valid("solvency")(x.p), examples: handPairs("solvency", { b: [7, 3, 0] }),
    prop: ({ p, b }) => {
      const t = p.shock.map((s, k) => O.fmtQ(q(BigInt(b[k]), 100n)));
      const a = O.solvencyOracle(p), m = O.solvencyOracle({ ...p, shock: t });
      const sys = O.solvencySystem(p), keep = qSub(q(1n), sys.tau);
      let bound = q(0n);
      for (const row of p.holdings) row.forEach((h, k) => { const d = qSub(V(t[k]), V(p.shock[k])); bound = qAdd(bound, qMul(qMul(V(h), sys.prices[k]), d.n < 0n ? q(-d.n, d.d) : d)); });
      bound = qMul(keep, bound);
      const d = qSub(V(m.capital_shortfall), V(a.capital_shortfall));
      return qCmp(d.n < 0n ? q(-d.n, d.d) : d, bound) <= 0 || fail("jump larger than the Lipschitz bound", { d: ratStr(d), bound: ratStr(bound) });
    },
  });
}

// ================================================================ permutation (node relabelling)
{
  const perm = (n) => G.permutation(n);
  for (const fam of S.FAMILIES) {
    const gen = G.chain(S.paramsGen(fam), (p) => G.map(perm(p.nodes.length), (pi) => ({ p, pi })));
    const examples = handOf(fam).map((p) => ({ p, pi: p.nodes.map((_, i) => p.nodes.length - 1 - i) }));
    prop("Permutation", `${fam}: reordering nodes (ids carried) and renaming ids leave every per-node outcome and total unchanged`, {
      gen, examples, assume: (x) => valid(fam)(x.p) && Array.isArray(x.pi) && x.pi.length === x.p.nodes.length && [...x.pi].sort((a, b) => a - b).every((v, i) => v === i),
      prop: ({ p, pi }) => {
        const a = O.runOracle(fam, p), b = O.runOracle(fam, S.permuteParams(fam, p, pi));
        const ea = S.expectedOf(fam, a), eb = S.expectedOf(fam, b);
        if (!eqJ(ea, eb)) return fail("reordering changed the outcome", { a: ea, b: eb });
        const names = Object.fromEntries(p.nodes.map((id, i) => [id, `R${p.nodes[pi[i]]}`]));
        const c = S.expectedOf(fam, O.runOracle(fam, S.renameNodes(p, names)));
        const back = JSON.parse(JSON.stringify(c), function (k, v) {
          if (Array.isArray(v) && v.every((x) => typeof x === "string" && x.startsWith("R"))) return v.map((x) => Object.keys(names).find((o) => names[o] === x)).sort();
          if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk.startsWith("R") ? Object.keys(names).find((o) => names[o] === kk) : kk, vv]));
          return v;
        });
        return eqJ(back, ea) || fail("renaming changed the outcome", { a: ea, renamed: back });
      },
    });
  }
}

// ================================================================ conservation
{
  prop("Conservation", "contagion: 0 ≤ p ≤ pbar, p ≤ external assets + receipts, Φ(p) = p, Σ e' = Σ equity + outside recovery, and plain iteration from pbar stays ≥ p and non-increasing", {
    gen: cGen, assume: valid("contagion"), examples: handOf("contagion"),
    prop: (p) => {
      const r = O.contagionOracle(p), sys = O.contagionSystem(p);
      const pv = p.nodes.map((id) => V(r.clearing[id]));
      for (let i = 0; i < sys.n; i++) {
        if (pv[i].n < 0n || qCmp(pv[i], sys.pbar[i]) > 0) return fail("payment outside [0, pbar]", { node: p.nodes[i] });
        if (qCmp(pv[i], qAdd(sys.e[i], sys.inflow(pv, i))) > 0) return fail("pays more than it has", { node: p.nodes[i] });
      }
      if (!O.clearingMap(sys, pv).every((v, i) => qCmp(v, pv[i]) === 0)) return fail("not a fixed point");
      if (qCmp(qSum(sys.e), qAdd(sumMap(r.equity), V(r.external_recovery))) !== 0) return fail("value not conserved", { e: ratStr(qSum(sys.e)), equity: ratStr(sumMap(r.equity)), outside: r.external_recovery });
      const paidIn = qSum(p.nodes.map((_, i) => sys.inflow(pv, i)));
      const paidOut = qSum(pv.map((v, i) => (sys.pbar[i].n > 0n ? qSub(v, qMul(v, qMul(sys.b[i], q(sys.pbar[i].d, sys.pbar[i].n)))) : q(0n))));
      if (qCmp(paidIn, paidOut) !== 0) return fail("interbank payments received ≠ paid", { paidIn: ratStr(paidIn), paidOut: ratStr(paidOut) });
      let prev = null;
      for (let k = 0; k <= 4; k++) {
        const it = O.clearingIterate(p, k);
        if (it.some((v, i) => qCmp(v, pv[i]) < 0)) return fail("iteration from pbar went below the greatest clearing vector", { k });
        if (prev && it.some((v, i) => qCmp(v, prev[i]) > 0)) return fail("iteration from pbar increased", { k });
        prev = it;
      }
      return true;
    },
  });
  prop("Conservation", "liquidity: units ≤ holdings, units·P ≤ uncovered withdrawals, Σ units = total sold, proceeds = units·P, shortfall = max(0, need − holdings·P)", {
    gen: lGen, assume: valid("liquidity"), examples: handOf("liquidity"),
    prop: (p) => {
      const r = O.liquidityOracle(p), sys = O.liquiditySystem(p), P = V(r.price);
      for (const [i, id] of p.nodes.entries()) {
        const u = V(r.units_sold[id]);
        if (qCmp(u, sys.hold[i]) > 0) return fail("sold more than held", { id });
        if (qCmp(qMul(u, P), sys.need[i]) > 0) return fail("sold more than needed", { id });
        if (qCmp(V(r.proceeds[id]), qMul(u, P)) !== 0) return fail("proceeds ≠ units·P", { id });
        const s = qSub(sys.need[i], qMul(sys.hold[i], P));
        if (qCmp(V(r.shortfall[id]), s.n > 0n ? s : q(0n)) !== 0) return fail("shortfall", { id });
      }
      if (qCmp(sumMap(r.units_sold), V(r.total_sold)) !== 0) return fail("Σ units ≠ total sold");
      return qCmp(sumMap(r.shortfall), V(r.total_shortfall)) === 0 || fail("Σ shortfall ≠ total");
    },
  });
  prop("Conservation", "solvency: capital = assets − liabilities, insolvent ⊆ breached (τ ≥ 0), capital shortfall ≥ insolvency shortfall", {
    gen: sGen, assume: valid("solvency"), examples: handOf("solvency"),
    prop: (p) => {
      const r = O.solvencyOracle(p);
      for (const [i, id] of p.nodes.entries()) if (qCmp(V(r.capital[id]), qSub(V(r.assets_after[id]), V(p.liabilities[i]))) !== 0) return fail("capital", { id });
      if (!subset(r.insolvent_set, r.breach_set)) return fail("insolvent but not breached", r);
      return cmpS(r.capital_shortfall, r.insolvency_shortfall) >= 0 || fail("capital shortfall < insolvency shortfall", r);
    },
  });
  // Cascade attribution (validation/lib/liquidation-cascade.js attribute()). indirect is defined as joint − direct, so
  // direct + indirect = joint is an identity (a consistency check, not evidence). The evidence is: direct equals the
  // market run alone (computed here independently), joint equals the joint run, indirect = 0 on disjoint assets and
  // indirect ≠ 0 when two markets share one thin ladder.
  const attrGen = (rnd) => {
    const lv = G.int(1, 2)(rnd);
    const depth = Array.from({ length: lv }, (_, i) => ({ quantity: String(G.int(1, 8)(rnd)), price_fraction: i === 0 ? "0.98" : "0.9" }));
    const p1 = String(G.int(55, 95)(rnd)), p2 = String(G.int(50, Number(p1))(rnd));
    const pos = (id) => ({ id, collateral: String(G.int(1, 12)(rnd)), debt: String(G.int(100, 900)(rnd)) });
    const market = (id) => ({ id, collateral_asset: "X", oracle_delay_steps: G.int(0, 1)(rnd),
      params: { liquidation_threshold: "0.8", close_factor: "0.5", liquidation_bonus: "0.05", gas_cost: "1", reserve: String(G.int(0, 50)(rnd)) },
      positions: Array.from({ length: G.int(1, 2)(rnd) }, (_, j) => pos(`P${j}`)) });
    return { schema: "liquidation-cascade-input/1",
      assets: { X: { price_path: ["100", p1, p2], depth, impact_per_unit: G.pick(["0", "1/1000", "1/200"])(rnd), replenish_rate: G.pick(["0", "1/2"])(rnd) } },
      markets: [market("M1"), market("M2")] };
  };
  const alone = (input, id) => runCascade({ ...input, markets: input.markets.filter((m) => m.id === id) });
  const identity = (input) => {
    const a = attribute(input);
    if (a.state !== "computed") return discard(`attribution ${a.state}`);
    const joint = runCascade(input);
    for (const [m, row] of Object.entries(a.markets)) {
      const solo = alone(input, m);
      if (solo.state !== "computed") return fail("standalone run not computed", { m, solo });
      for (const f of ["shortfall", "reserve_drawdown", "bad_debt"]) {
        if (!sameRational(row[f].direct, solo.markets[m][f])) return fail("direct ≠ the market run alone", { m, f, direct: row[f].direct, alone: solo.markets[m][f] });
        if (!sameRational(row[f].joint, joint.markets[m][f])) return fail("joint ≠ the joint run", { m, f, joint: row[f].joint, run: joint.markets[m][f] });
      }
    }
    for (const f of ["shortfall", "reserve_drawdown", "bad_debt"]) {
      let d = q(0n), ind = q(0n);
      for (const [m, row] of Object.entries(a.markets)) {
        const x = row[f];
        if (!sameRational(qAddStr(x.direct, x.indirect), x.joint)) return fail("per-market direct + indirect ≠ joint", { m, f, x });
        d = qAdd(d, V(x.direct)); ind = qAdd(ind, V(x.indirect));
      }
      if (qCmp(qAdd(d, ind), V(a.totals[f].joint)) !== 0 || !a.totals[f].identity_holds) return fail("Σ direct + Σ indirect ≠ joint total", { f, totals: a.totals[f] });
    }
    return true;
  };
  prop("Conservation", "cascade attribution: direct = the market run alone and joint = the joint run (both recomputed here), and direct + indirect = joint per market and in total (validation/lib/liquidation-cascade.js)", {
    gen: attrGen, examples: Object.entries(CASCADE_FIXTURES).filter(([k]) => k !== "C5_out_of_domain").map(([, f]) => f()), prop: identity,
  });
  // Disjoint assets: M2 moved onto its own asset Y (a copy of X), so nothing is shared and indirect must be 0.
  const disjoint = (rnd) => { const x = attrGen(rnd); x.assets.Y = JSON.parse(JSON.stringify(x.assets.X)); x.markets[1].collateral_asset = "Y"; return x; };
  prop("Conservation", "cascade attribution: markets on disjoint assets have indirect = 0 for every field", {
    gen: disjoint,
    prop: (input) => {
      const a = attribute(input);
      if (a.state !== "computed") return discard(`attribution ${a.state}`);
      for (const [m, row] of Object.entries(a.markets)) for (const f of ["shortfall", "reserve_drawdown", "bad_debt"]) if (V(row[f].indirect).n !== 0n) return fail("indirect ≠ 0 with nothing shared", { m, f, row: row[f] });
      return true;
    },
  });
  // Shared thin ladder (hand derivation in docs/intel/stress-benchmarks.md): M1 and M2 each hold P0 (10 X, debt 500),
  // price 100 → 40, LT 0.8, cf 0.5, bonus 0.05, ladder 8 units at 0.98. Each seizes 250·1.05/40 = 6.5625.
  // Alone: liquidates, debt 250, collateral 3.4375, shortfall 250 − 137.5 = 112.5. Jointly M1 goes first (tie on HF,
  // market id order) and leaves 1.4375 units, so M2 is refused (depth_exhausted, unsold 5.125): shortfall 500 − 400 = 100.
  const thin = { schema: "liquidation-cascade-input/1",
    assets: { X: { price_path: ["100", "40"], depth: [{ quantity: "8", price_fraction: "0.98" }], impact_per_unit: "0", replenish_rate: "0" } },
    markets: ["M1", "M2"].map((id) => ({ id, collateral_asset: "X", oracle_delay_steps: 0,
      params: { liquidation_threshold: "0.8", close_factor: "0.5", liquidation_bonus: "0.05", gas_cost: "0", reserve: "0" }, positions: [{ id: "P0", collateral: "10", debt: "500" }] })) };
  const at = safe(() => attribute(thin));
  const thinRow = at.markets?.M2?.shortfall;
  check("Conservation: cascade attribution on one shared thin ladder — M2 direct 112.5 (alone), joint 100, indirect −12.5 ≠ 0; M1 indirect 0",
    at.state === "computed" && sameRational(thinRow.direct, "112.5") && sameRational(thinRow.joint, "100") && sameRational(thinRow.indirect, "-12.5") && sameRational(at.markets.M1.shortfall.indirect, "0")
    && sameRational(alone(thin, "M2").markets.M2.shortfall, "112.5"), at);
}
function qAddStr(a, b) { return O.fmtQ(qAdd(V(a), V(b))); }

// ================================================================ cross-checks where the models coincide
{
  // X1 solvency (one asset) ↔ cascade baseline_single_step and the shortfall when no liquidation executes.
  const toCascade = (p) => ({
    schema: "liquidation-cascade-input/1",
    assets: { X: { price_path: [p.prices[0], O.fmtQ(qMul(V(p.prices[0]), qSub(q(1n), V(p.shock[0]))))], depth: [{ quantity: "1/1000000000", price_fraction: "1" }], impact_per_unit: "0", replenish_rate: "0" } },
    markets: [{ id: "M", collateral_asset: "X", oracle_delay_steps: 0, params: { liquidation_threshold: O.fmtQ(qSub(q(1n), V(p.threshold))), close_factor: "0.5", liquidation_bonus: "0", gas_cost: "0", reserve: "0" },
      positions: p.nodes.map((id, i) => ({ id, collateral: p.holdings[i][0], debt: p.liabilities[i] })) }],
  });
  const oneAsset = S.paramsGen("solvency", { assets: 1 });
  const atThreshold = { nodes: ["A", "B", "C"], assets: ["X"], prices: ["100"], holdings: [["1"], ["1"], ["1"]], liabilities: ["81", "81.01", "80.99"], shock: ["0.1"], threshold: "0.1" };
  prop("Cross-check", "solvency ↔ liquidation-cascade: breach count = baseline_single_step.positions_breaching, and with no executed liquidation the cascade shortfall = insolvency shortfall", {
    gen: oneAsset, examples: [atThreshold, ...handOf("solvency").filter((p) => p.assets.length === 1)],
    assume: (p) => valid("solvency")(p) && p.assets.length === 1 && V(p.shock[0]).n < V(p.shock[0]).d,
    prop: (p) => {
      const c = runCascade(toCascade(p)), r = O.solvencyOracle(p);
      if (c.state !== "computed") return fail(`cascade ${c.state}`, c.problems ?? c.missing);
      if (c.baseline_single_step.positions_breaching !== r.breach_set.length) return fail("breach count differs", { cascade: c.baseline_single_step.positions_breaching, oracle: r.breach_set });
      const moved = c.markets.M.positions_after.some((x, i) => !sameRational(x.debt, p.liabilities[p.nodes.indexOf(x.id)]) || !sameRational(x.collateral, p.holdings[p.nodes.indexOf(x.id)][0]));
      if (moved) return discard("a liquidation executed: models no longer coincide");
      return sameRational(c.totals.shortfall, r.insolvency_shortfall) || fail("shortfall differs", { cascade: c.totals.shortfall, oracle: r.insolvency_shortfall });
    },
  });
  // X2 ladderProceeds ↔ cascade single liquidation (seize amount and ladder proceeds).
  // Seize and repay of one liquidation at mark P1 (no impact, delay 0): r = cf·debt, s = r(1 + bonus)/P1; when s
  // exceeds the collateral, s = collateral and r = s·P1/(1 + bonus).
  const seizeRepay = (x, pos) => {
    const P1 = V(x.p1), onePlus = qAdd(q(1n), V(x.bonus));
    let r = qMul(V(x.cf ?? "0.5"), V(pos.debt)), s = qDiv(qMul(r, onePlus), P1);
    if (qCmp(s, V(pos.collateral)) > 0) { s = V(pos.collateral); r = qDiv(qMul(s, P1), onePlus); }
    return { s, r };
  };
  const liqGen = (rnd) => {
    const c = String(G.int(1, 100)(rnd)), p1 = String(G.int(1, 99)(rnd));
    const k = G.int(85, 120)(rnd);
    const debt = O.fmtQ(qMul(qMul(V(c), V(p1)), q(BigInt(k), 100n)));
    const lv = G.int(1, 4)(rnd);
    const fr = Array.from({ length: lv }, () => G.int(50, 100)(rnd)).sort((a, b) => b - a);
    const depth = fr.map((f) => ({ quantity: String(G.int(1, 60)(rnd)), price_fraction: O.fmtQ(q(BigInt(f), 100n)) }));
    return { c, p1, debt, depth, bonus: G.pick(["0", "0.05", "0.1"])(rnd), cf: G.pick(["0.5", "1"])(rnd) };
  };
  const toLiq = (x, positions = [{ id: "P", collateral: x.c, debt: x.debt }]) => ({ schema: "liquidation-cascade-input/1", options: { profitability_rule: false },
    assets: { X: { price_path: ["100", x.p1], depth: x.depth, impact_per_unit: "0", replenish_rate: "0" } },
    markets: [{ id: "M", collateral_asset: "X", oracle_delay_steps: 0, params: { liquidation_threshold: "0.8", close_factor: x.cf ?? "0.5", liquidation_bonus: x.bonus, gas_cost: "0", reserve: "0" }, positions }] });
  let capped = 0;
  prop("Cross-check", "ladderProceeds ↔ liquidation-cascade: one liquidation repays cf·debt and seizes cf·debt·(1 + bonus)/price, or seizes the collateral and repays collateral·price/(1 + bonus) when capped; its proceeds equal the ladder walk at the mark", {
    gen: liqGen, examples: [{ c: "10", p1: "90", debt: "750", depth: [{ quantity: "5", price_fraction: "0.98" }, { quantity: "3", price_fraction: "0.97" }], bonus: "0.05" },
      // capped: s = 860·1.1/90 = 10.51… > 10, so s = 10 and r = 10·90/1.1 = 9000/11
      { c: "10", p1: "90", debt: "860", depth: [{ quantity: "20", price_fraction: "0.98" }], bonus: "0.1", cf: "1" }],
    prop: (x) => {
      const r = runCascade(toLiq(x));
      if (r.state !== "computed") return fail(`cascade ${r.state}`, r.problems ?? r.missing);
      const { s, r: repay } = seizeRepay(x, { collateral: x.c, debt: x.debt });
      if (qCmp(s, V(x.c)) === 0) capped++;
      const walk = O.ladderProceeds(s, x.depth, V(x.p1));
      const ev = r.liquidations.find((e) => e.step === 1) ?? r.refusals.find((e) => e.step === 1);
      if (!ev) return fail("no liquidation attempt at step 1 for a breached position", r);
      if (!sameRational(ev.seize, O.fmtQ(s))) return fail("seize differs", { cascade: ev.seize, oracle: O.fmtQ(s) });
      if (!sameRational(ev.repay, O.fmtQ(repay))) return fail("repay differs", { cascade: ev.repay, oracle: O.fmtQ(repay) });
      if (V(walk.unsold).n > 0n) return (ev.reason === "depth_exhausted" && sameRational(ev.unsold, walk.unsold)) || fail("ladder too thin but cascade did not refuse with the same unsold", { ev, walk });
      return (ev.proceeds != null && sameRational(ev.proceeds, walk.proceeds)) || fail("proceeds differ", { cascade: ev.proceeds, oracle: walk.proceeds });
    },
  });
  info(`ladderProceeds ↔ cascade: ${capped} checked cases had the seize capped at the collateral`);
  // X2b: two positions sharing one ladder, so the first sale consumes depth the second walks; a position exactly at
  // its threshold (collateral·price·LT = debt) is not eligible and must have no event.
  const liq2Gen = (rnd) => {
    const p1 = String(G.int(1, 99)(rnd));
    const pos = (id) => { const c = String(G.int(1, 40)(rnd)); const k = G.int(80, 120, { edges: [80] })(rnd); return { id, collateral: c, debt: O.fmtQ(qMul(qMul(V(c), V(p1)), q(BigInt(k), 100n))) }; };
    const lv = G.int(1, 3)(rnd);
    const fr = Array.from({ length: lv }, () => G.int(50, 100)(rnd)).sort((a, b) => b - a);
    const depth = fr.map((f) => ({ quantity: String(G.int(1, 30)(rnd)), price_fraction: O.fmtQ(q(BigInt(f), 100n)) }));
    return { p1, depth, bonus: G.pick(["0", "0.05", "0.1"])(rnd), cf: G.pick(["0.5", "1"])(rnd), positions: [pos("P0"), pos("P1")] };
  };
  let consumed = 0, atThresholdSeen = 0;
  prop("Cross-check", "ladderProceeds ↔ liquidation-cascade, two positions on one ladder: liquidations in health-factor order walk the depth the earlier ones left; a position exactly at its threshold is not liquidated", {
    gen: liq2Gen,
    examples: [
      // P0 at threshold (10·90·0.8 = 720), P1 breached; then two breached positions whose second sale needs the depth the first used.
      { p1: "90", depth: [{ quantity: "5", price_fraction: "0.98" }, { quantity: "10", price_fraction: "0.9" }], bonus: "0.05", cf: "0.5", positions: [{ id: "P0", collateral: "10", debt: "720" }, { id: "P1", collateral: "10", debt: "800" }] },
      { p1: "90", depth: [{ quantity: "5", price_fraction: "0.98" }, { quantity: "4", price_fraction: "0.9" }], bonus: "0.05", cf: "0.5", positions: [{ id: "P0", collateral: "10", debt: "800" }, { id: "P1", collateral: "10", debt: "810" }] },
    ],
    prop: (x) => {
      const r = runCascade(toLiq(x, x.positions));
      if (r.state !== "computed") return fail(`cascade ${r.state}`, r.problems ?? r.missing);
      const P1 = V(x.p1), LT = q(4n, 5n);
      const events = (id) => [...r.liquidations, ...r.refusals].filter((e) => e.position === id);
      const queue = [];
      for (const pos of x.positions) {
        const hf = qDiv(qMul(qMul(V(pos.collateral), P1), LT), V(pos.debt));
        if (qCmp(hf, q(1n)) < 0) queue.push({ pos, hf });
        else {
          if (qCmp(hf, q(1n)) === 0) atThresholdSeen++;
          if (events(pos.id).length) return fail("a position at or above its threshold was liquidated or attempted", { pos, events: events(pos.id) });
        }
      }
      queue.sort((a, b) => qCmp(a.hf, b.hf) || (a.pos.id < b.pos.id ? -1 : 1));
      let ladder = x.depth.map((l) => ({ ...l }));
      for (const [k, { pos }] of queue.entries()) {
        const { s, r: repay } = seizeRepay(x, pos);
        const walk = O.ladderProceeds(s, ladder, P1);
        const ev = events(pos.id);
        if (ev.length !== 1) return fail("expected exactly one event for a breached position", { pos, ev });
        if (!sameRational(ev[0].seize, O.fmtQ(s)) || !sameRational(ev[0].repay, O.fmtQ(repay))) return fail("seize or repay differs", { pos, ev: ev[0], s: O.fmtQ(s), r: O.fmtQ(repay) });
        if (V(walk.unsold).n > 0n) {
          if (ev[0].reason !== "depth_exhausted" || !sameRational(ev[0].unsold, walk.unsold)) return fail("remaining depth too thin but cascade did not refuse with the same unsold", { pos, ev: ev[0], walk, ladder });
          continue;
        }
        if (ev[0].proceeds == null || ev[0].reason || !sameRational(ev[0].proceeds, walk.proceeds)) return fail("proceeds on the remaining depth differ", { pos, ev: ev[0], walk, ladder });
        if (k > 0 && ladder.some((l, i) => qCmp(V(l.quantity), V(x.depth[i].quantity)) < 0)) consumed++;
        ladder = ladder.map((l, i) => ({ ...l, quantity: O.fmtQ(qSub(V(l.quantity), V(walk.fills[i] ?? "0"))) }));
      }
      return true;
    },
  });
  info(`two positions on one ladder: ${consumed} checked cases sold into depth an earlier liquidation had consumed, ${atThresholdSeen} positions exactly at the threshold`);
  // X3 uniform clearing price (liquidityOracle) ↔ discriminatory ladder walk: equal inside level 1, uniform ≤ walk across levels.
  let inside = 0, across = 0, beyond = 0;
  prop("Cross-check", "liquidity uniform price ↔ ladder walk (consistency check between two oracle helpers): equal when everything sold fits level 1, uniform proceeds ≤ walk proceeds across levels (documented non-coincidence)", {
    gen: lGen, assume: valid("liquidity"), examples: handOf("liquidity"),
    prop: (p) => {
      const r = O.liquidityOracle(p), sys = O.liquiditySystem(p), sold = V(r.total_sold);
      if (sold.n === 0n) return discard("nothing sold");
      const walk = O.ladderProceeds(sold, p.ladder, sys.p0), uni = sumMap(r.proceeds);
      if (V(walk.unsold).n > 0n) { beyond++; return true; }
      if (qCmp(sold, sys.caps[0].upTo) <= 0) { inside++; return qCmp(uni, V(walk.proceeds)) === 0 || fail("inside level 1 but proceeds differ", { uni: ratStr(uni), walk: walk.proceeds }); }
      across++;
      return qCmp(uni, V(walk.proceeds)) <= 0 || fail("uniform above discriminatory", { uni: ratStr(uni), walk: walk.proceeds });
    },
  });
  info(`uniform vs walk regimes: ${inside} inside level 1 (must agree), ${across} across levels (uniform ≤ walk), ${beyond} beyond the ladder (not comparable)`);
  // X4 solvency ↔ worker/lib/model-compare.js jointShock breach (18-place fixed point; exact for ≤ 2-place inputs).
  const toJoint = (p) => jointShock(p.nodes.map((id, i) => ({ id, asset_id: "ast_x", collateral_units: p.holdings[i][0], price: p.prices[0], debt_usd: p.liabilities[i], threshold: O.fmtQ(qSub(q(1n), V(p.threshold))) })),
    { price_shock: { ast_x: V(p.shock[0]).n === 0n ? "0" : `-${p.shock[0]}` }, depth: { ast_x: "0" } });
  prop("Cross-check", "solvency ↔ model-compare jointShock: the same positions need liquidation (inputs with ≤ 2 decimals, so 18-place fixed point is exact)", {
    gen: oneAsset, examples: [atThreshold], assume: (p) => valid("solvency")(p) && p.assets.length === 1,
    prop: (p) => {
      const j = toJoint(p), r = O.solvencyOracle(p);
      if (j.exclusions.length) return fail("jointShock excluded a position", j.exclusions);
      const needs = j.rows.filter((x) => x.driver !== "none").map((x) => x.id).sort();
      return eqJ(needs, r.breach_set) || fail("breach sets differ", { jointShock: needs, oracle: r.breach_set });
    },
  });
  // X5 contagion ↔ stress-propagation: reach and timing bounds (transmission 1, threshold 0, delay 0).
  // Dependency-graph ids allow only some letters (no i, l, o, u), so node k becomes prt_n<k> by position.
  let PRT_MAP = {};
  const PRT = (id) => PRT_MAP[id];
  const usePrt = (p) => { PRT_MAP = Object.fromEntries(p.nodes.map((id, i) => [id, `prt_n${i}`])); return p; };
  const T0 = 1_700_000_000_000;
  const viewOf = (p) => {
    usePrt(p);
    let seq = 0;
    const deps = [];
    p.nodes.forEach((debtor, i) => p.nodes.forEach((creditor, j) => {
      if (V(p.liabilities[i][j]).n === 0n) return;
      deps.push({ id: ++seq, kind: "depends_on", dependency_type: "upstream_protocol", from_id: PRT(creditor), to_id: PRT(debtor), state: "current", valid_from: T0, valid_to: null, basis: "source_declared",
        source_ref: "src:synthetic-stress-benchmark", observed_at: T0, recorded_at: T0 + 1, recorded_by: "intel:s16-fixture", evidence_locator: "fixture://intel/stress/1",
        exposure: { amount: O.fmtQ(V(p.liabilities[i][j])), unit: "USD", source_ref: "src:synthetic-stress-benchmark", as_of: T0 } });
    }));
    return graphAsOf({ relationships: [], dependencies: deps }, T0 + 1000).view;
  };
  let contagionCases = 0;
  const RULES = { "depends_on:upstream_protocol": { transmission: "1", threshold: "0", delay: 0, feedback: true, requires_exposure: true, source: "benchmark assumption: full transmission, no threshold (synthetic)" } };
  // Buffers make every node exactly solvent or better at full payment, so only the shocked node can start a cascade.
  const buffered = G.chain(G.record({ p: cGen, k: G.int(0, 7), buf: G.array(G.int(0, 50), { min: 8, max: 8 }) }), ({ p, k, buf }) => () => {
    const sys = O.contagionSystem({ ...p, shock: p.shock.map(() => "0") });
    const e = p.nodes.map((_, i) => { const gap = qSub(sys.pbar[i], qSum(p.nodes.map((__, j) => V(p.liabilities[j][i])))); return O.fmtQ(qAdd(gap.n > 0n ? gap : q(0n), q(BigInt(buf[i] ?? 0), 10n))); });
    const kk = k % p.nodes.length;
    return { p: { ...p, external_assets: e, shock: p.shock.map((_, i) => (i === kk ? "1" : "0")) }, k: kk };
  });
  prop("Cross-check", "contagion ↔ stress-propagation: every default lies in the shocked node's propagation reach, and default round − 1 ≥ propagation steps (single shocked node)", {
    gen: buffered, assume: (x) => valid("contagion")(x.p),
    examples: [{ p: bench.hand_cases.find((c) => c.id === "contagion-just-below-threshold").params, k: 0 }],
    prop: ({ p, k }) => {
      const r = O.contagionOracle(p);
      const pr = propagate(viewOf(p), { node: PRT(p.nodes[k]), stress: "1" }, RULES, { max_depth: 8, max_steps: 20, min_increment: "0.01" });
      if (!pr.ok) return fail("propagate refused", pr.problems);
      const steps = pr.result.vector.steps_to_reach;
      for (const id of r.default_set) {
        if (id === p.nodes[k]) continue;
        if (!(PRT(id) in steps)) return fail("a default outside the propagation reach", { id, reach: Object.keys(steps) });
        if (r.default_rounds[id] - 1 < steps[PRT(id)]) return fail("defaulted earlier than the shortest path allows", { id, round: r.default_rounds[id], step: steps[PRT(id)] });
      }
      if (r.default_set.some((id) => id !== p.nodes[k] && r.default_rounds[id] === 1)) return fail("a round-1 default other than the shocked node", r.default_rounds);
      if (r.default_set.length > 1) contagionCases++;
      const lt = lookThroughExposure(viewOf(p), { node: PRT(p.nodes[k]) }, { max_depth: 8 });
      return lt.subjects_reached === pr.result.vector.subjects_reached || fail("propagation and look-through reach differ with transmission 1, threshold 0", { lt: lt.subjects_reached, pr: pr.result.vector.subjects_reached });
    },
  });
  info(`contagion ↔ stress-propagation: ${contagionCases} checked cases had defaults beyond the shocked node`);
  // Exact coincidence on the hand chain: everyone on the path defaults one round per hop.
  const chain = bench.hand_cases.find((c) => c.id === "contagion-just-below-threshold");
  const pr = propagate(viewOf(chain.params), { node: PRT("A"), stress: "1" }, RULES, { max_depth: 8 });
  check("Cross-check: on the hand chain (C 0.01 short) default rounds − 1 equal propagation steps exactly (B 1, C 2)",
    pr.ok && pr.result.vector.steps_to_reach[PRT("B")] === chain.expected.default_rounds.B - 1 && pr.result.vector.steps_to_reach[PRT("C")] === chain.expected.default_rounds.C - 1, pr.result?.vector);
  const exact = bench.hand_cases.find((c) => c.id === "contagion-chain");
  const pr2 = propagate(viewOf(exact.params), { node: PRT("A"), stress: "1" }, RULES, { max_depth: 8 });
  check("Cross-check: documented non-coincidence — with C exactly at its obligations propagation still reaches C (stress has no capacity); Eisenberg–Noe does not default it",
    pr2.ok && PRT("C") in pr2.result.vector.steps_to_reach && !exact.expected.default_set.includes("C"));
}

if (!CORE) await fullSuite();

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-stress-benchmarks checks passed`);
process.exit(nfail ? 1 : 0);

// ================================================================ contract, adversarial, determinism, isolation, docs, mutation
async function fullSuite() {
  const M = await import("../tools/intel/finance/mutants.js");
  const { importViolations } = await import("../tools/intel/isolation.mjs");
  // ---- adversarial inputs ----
  {
    const base = bench.hand_cases.find((c) => c.id === "contagion-chain").params;
    const bad = (label, params, family = "contagion", re = null) => {
      const r = safe(() => O.runOracle(family, params));
      check(`Adversarial: ${label} is refused as invalid, without throwing`, r.state === "invalid" && (!re || r.problems.some((x) => re.test(x))), r);
    };
    bad("a negative external asset", { ...base, external_assets: ["-5", "3", "2"] });
    bad("NaN (string)", { ...base, external_assets: ["NaN", "3", "2"] });
    bad("NaN (number)", { ...base, external_assets: [NaN, "3", "2"] });
    bad("Infinity and exponent notation", { ...base, external_assets: ["Infinity", "1e3", "2"] });
    bad("a self-loop (A owes A)", { ...base, liabilities: [["1", "10", "0"], ["0", "0", "10"], ["0", "0", "0"]] }, "contagion", /self-loop/);
    bad("a huge value (1e13 > bound 1e12)", { ...base, external_assets: ["10000000000000", "3", "2"] }, "contagion", /above/);
    bad("more than 8 nodes", { nodes: Array.from({ length: 9 }, (_, i) => `N${i}`), external_assets: Array(9).fill("1"), shock: Array(9).fill("0"), liabilities: Array.from({ length: 9 }, () => Array(9).fill("0")), external_liabilities: Array(9).fill("0") }, "contagion", /9 nodes/);
    bad("fewer than 3 nodes", { nodes: ["A", "B"], external_assets: ["1", "1"], shock: ["0", "0"], liabilities: [["0", "1"], ["0", "0"]], external_liabilities: ["0", "0"] }, "contagion", /2 nodes/);
    bad("a shock above 1", { ...base, shock: ["1.5", "0", "0"] });
    bad("19 decimal places", { ...base, external_assets: ["0.0000000000000000001", "3", "2"] });
    bad("a zero-denominator fraction", { ...base, external_assets: ["1/0", "3", "2"] });
    bad("a ragged liabilities matrix", { ...base, liabilities: [["0", "10"], ["0", "0", "10"], ["0", "0", "0"]] });
    bad("duplicate node ids", { ...base, nodes: ["A", "A", "C"] });
    bad("an unknown parameter", { ...base, extra: 1 });
    const lq = bench.hand_cases.find((c) => c.id === "liquidity-spiral").params;
    bad("a ladder that is not best first", { ...lq, ladder: [{ quantity: "1", price_fraction: "0.5" }, { quantity: "1", price_fraction: "0.9" }] }, "liquidity", /best first/);
    bad("a zero price", { ...lq, price: "0" }, "liquidity");
    bad("a floor above the last fraction", { ...lq, floor_fraction: "0.6" }, "liquidity");
    bad("five ladder levels", { ...lq, ladder: Array(5).fill({ quantity: "1", price_fraction: "0.5" }) }, "liquidity");
    const sv = bench.hand_cases.find((c) => c.id === "solvency-mixed").params;
    bad("a threshold of 1", { ...sv, threshold: "1" }, "solvency", /< 1/);
    bad("four assets", { ...sv, assets: ["W", "X", "Y", "Z"] }, "solvency");
    check("Adversarial: an unknown family is refused", O.runOracle("bogus", {}).state === "invalid" && O.validateParams("bogus", {}).length === 1);
    const cyc = { nodes: ["A", "B", "C"], external_assets: ["0.5", "0.5", "0.5"], shock: ["0", "0", "0"], liabilities: [["0", "50", "0"], ["0", "0", "50"], ["50", "0", "0"]], external_liabilities: ["1", "1", "1"] };
    const rc = O.contagionOracle(cyc);
    check("Adversarial: a payment cycle is accepted and cleared exactly (each owes 51 and has 0.5 + 50/51 of its debtor's payment: p = 0.5 + 50p/51, so p = 25.5 and all default in round 1)", rc.state === "computed" && rc.default_set.length === 3 && rc.rounds === 1 && Object.values(rc.clearing).every((v) => sameRational(v, "25.5")), rc);
    const big = { nodes: ["A", "B", "C"], external_assets: ["999999999999.999999999999999999", "0", "0"], shock: ["0.000000000000000001", "0", "0"],
      liabilities: [["0", "1000000000000", "0"], ["0", "0", "1000000000000"], ["0", "0", "0"]], external_liabilities: ["0", "0", "1000000000000"] };
    const rb = O.contagionOracle(big);
    check("Adversarial: values at the 1e12 bound with 18 places stay exact (no float drift)", rb.state === "computed" && rb.default_set.join() === "A,B,C" && rb.clearing.A === O.fmtQ(qMul(V("999999999999.999999999999999999"), qSub(q(1n), V("0.000000000000000001")))), rb);
    const sing = S.validateScenario({ ...bench.hand_cases[0], expected_sha256: "0".repeat(64) });
    check("Adversarial: a tampered expected hash is detected", sing.some((x) => /does not match/.test(x)));
    const tampered = JSON.parse(JSON.stringify(bench.hand_cases[0])); tampered.expected.total_shortfall = "6";
    check("Adversarial: a tampered expected value fails the oracle check", !S.checkScenario(tampered).ok);
    check("Adversarial: a scenario that drops a family assumption is refused", S.validateScenario({ ...bench.hand_cases[0], assumptions: bench.hand_cases[0].assumptions.slice(1) }).some((x) => /need/.test(x)));
    check("Adversarial: a non-synthetic status is refused", S.validateScenario({ ...bench.hand_cases[0], status: "observed" }).some((x) => /synthetic/.test(x)));
    // ---- hostile JavaScript values: refused with a reason, never thrown (params are snapshotted once) ----
    const clone = (x) => JSON.parse(JSON.stringify(x));
    const getter = (obj, key, get) => Object.defineProperty(clone(obj), key, { enumerable: true, configurable: true, get });
    bad("a getter that throws", getter(base, "shock", () => { throw new Error("boom"); }), "contagion", /plain JSON/);
    bad("a Proxy that throws on get", new Proxy(clone(base), { get(t, k) { if (k === "liabilities") throw new Error("proxy"); return t[k]; } }), "contagion", /plain JSON/);
    bad("a Proxy whose ownKeys hides the fields", new Proxy(clone(base), { ownKeys: () => ["nodes"] }), "contagion");
    bad("a cyclic params object", (() => { const c = clone(base); c.self = c; return c; })(), "contagion", /plain JSON/);
    bad("a BigInt value", { ...base, external_assets: [5n, "3", "2"] }, "contagion", /plain JSON/);
    bad("a hole in external_assets", { ...base, external_assets: [, "3", "2"] }, "contagion", /external_assets\[0\]/);
    bad("a hole in nodes", { ...base, nodes: [, "B", "C"] }, "contagion", /ids must match/);
    bad("a hole in a liabilities row", { ...base, liabilities: [[, "10", "0"], ["0", "0", "10"], ["0", "0", "0"]] }, "contagion", /liabilities\[0\]\[0\]/);
    bad("a hole in liquidity cash", { ...lq, cash: [, "80", "0"] }, "liquidity", /cash\[0\]/);
    bad("a hole in a solvency holdings row", { ...sv, holdings: [[, "0"], ["0", "10"], ["1", "10"]] }, "solvency", /holdings\[0\]\[0\]/);
    bad("a hole in the solvency shock", { ...sv, shock: [, "0"] }, "solvency", /shock\[0\]/);
    bad("an unknown key in a ladder level", { ...lq, ladder: lq.ladder.map((l, i) => (i ? l : { ...l, evil: 1 })) }, "liquidity", /unknown keys: evil/);
    bad("a ladder level given as an array", { ...lq, ladder: [["10", "0.9"], ...lq.ladder.slice(1)] }, "liquidity", /ladder\[0\]/);
    bad("a 25-digit fraction part", { ...base, external_assets: ["1/1000000000000000000000001", "3", "2"] }, "contagion", /not a non-negative exact value/);
    bad("many unrelated 12-digit denominators (lcm above 30 digits)", { ...base, external_assets: ["1/999999999989", "1/999999999959", "1/999999999947"] }, "contagion", /least common multiple/);
    {
      let reads = 0;
      const good = clone(base.shock);
      const p = getter(base, "shock", () => (++reads === 1 ? good : ["-3", "0", "0"]));
      const r = safe(() => O.contagionOracle(p));
      check("Adversarial: a getter that changes its value after the first read is read once (the snapshot); the result is the oracle on that snapshot", reads === 1 && r.state === "computed" && eqJ(S.expectedOf("contagion", r), S.expectedOf("contagion", O.contagionOracle(base))), { reads, r });
      let reads2 = 0;
      const p2 = getter(base, "external_assets", () => (++reads2 === 1 ? ["5000000000000000000000000000", "3", "2"] : ["5", "3", "2"]));
      const r2 = safe(() => O.contagionOracle(p2));
      check("Adversarial: a getter that is out of bounds on its first read is refused, even if later reads would pass", reads2 === 1 && r2.state === "invalid", { reads2, r2 });
    }
    check("Adversarial: validateParams and solvencyCriticalShock refuse a throwing Proxy without throwing", (() => {
      const px = new Proxy(clone(sv), { get() { throw new Error("proxy"); } });
      const v = safe(() => O.validateParams("solvency", px)), c = safe(() => O.solvencyCriticalShock(px, 0));
      return Array.isArray(v) && v.length === 1 && c.kind === "invalid" && safe(() => O.solvencyCriticalShock(sv, 7)).kind === "invalid";
    })());
    check("Adversarial: runOracle refuses family names that are Object.prototype keys (toString, __proto__, constructor)", ["toString", "__proto__", "constructor", "hasOwnProperty"].every((f) => safe(() => O.runOracle(f, base)).state === "invalid"));
    const unk = safe(() => S.checkScenario({ family: "nope", params: {}, expected: {} }));
    check("Adversarial: checkScenario refuses an unknown family, a missing expected block and a throwing reference without throwing",
      unk.ok === false && /family/.test(unk.problems?.[0]) && safe(() => S.checkScenario({ ...bench.hand_cases[0], expected: null })).ok === false
      && safe(() => S.checkScenario(bench.hand_cases[0], { ...S.defaultReference, contagion: () => { throw new Error("x"); } })).problems?.[0]?.includes("threw"), unk);
    // ---- benchmark-file integrity: tampered copies ----
    const bomb = { ...bench.hand_cases[0] };
    Object.defineProperty(bomb, "params", { get() { throw new Error("x"); }, enumerable: true });
    check("Adversarial: a scenario or a file with a throwing getter is refused without throwing", /could not be read/.test(safe(() => S.validateScenario(bomb))?.[0]) && /could not be read/.test(safe(() => S.validateBenchmarkFile({ ...bench, get hand_cases() { throw new Error("x"); } }))?.[0]));
    const tamper = (f) => { const b = clone(bench); f(b); return S.validateBenchmarkFile(b); };
    check("Adversarial: benchmark file with a duplicate id is refused", tamper((b) => { b.hand_cases[1].id = b.hand_cases[0].id; b.hand_cases[1].expected_sha256 = S.scenarioHash(b.hand_cases[1]); }).some((x) => /duplicate id/.test(x)));
    check("Adversarial: benchmark file with a duplicate id across hand and generated cases is refused", tamper((b) => { b.generated_cases[0].id = b.hand_cases[0].id; }).some((x) => /duplicate id/.test(x)));
    check("Adversarial: a hand case carrying a seed is refused", tamper((b) => { b.hand_cases[0].seed = 5; }).some((x) => /hand.*seed null/.test(x))
      && S.validateScenario({ ...bench.hand_cases[0], seed: 5 }).some((x) => /seed null/.test(x)));
    check("Adversarial: a hand case with a wrong expected value that was hashed again is refused by the file validator", tamper((b) => { const c = b.hand_cases[0]; c.expected[Object.keys(c.expected).find((k) => /total|price|rounds/.test(k))] = "12345"; c.expected_sha256 = S.scenarioHash(c); }).some((x) => /expected differs from the reference/.test(x)));
    check("Adversarial: a benchmark file with an empty case list is refused", ["hand_cases", "generated_cases"].every((k) => tamper((b) => { b[k] = []; }).includes(`${k} must not be empty`)));
    check("Adversarial: the same case under a second id is refused", tamper((b) => { b.generated_cases.push({ ...b.generated_cases[0], id: "another-id" }); }).some((x) => /same family and params as generated_cases\[0\]/.test(x)));
    check("Adversarial: a generated case whose seed no longer replays to its hash is refused (hash itself still matches its params)", tamper((b) => { b.generated_cases[0].seed = 1; }).some((x) => /does not replay from seed 1/.test(x)));
    check("Adversarial: a generated case whose params were edited and rehashed is refused (does not replay)", tamper((b) => {
      const c = b.generated_cases[3]; c.params.external_assets[0] = "1"; c.expected = S.expectedOf(c.family, O.runOracle(c.family, c.params)); c.expected_sha256 = S.scenarioHash(c);
    }).some((x) => /do not replay/.test(x)));
    check("Adversarial: an expected block with an extra field (rehashed) or an unknown scenario key is refused", (() => {
      const e = clone(bench.hand_cases[0]); e.expected.injected = "x"; e.expected_sha256 = S.scenarioHash(e);
      return S.validateScenario(e).some((x) => /exactly/.test(x)) && S.validateScenario({ ...bench.hand_cases[0], extra: 1 }).some((x) => /unknown scenario keys/.test(x));
    })());
  }
  // ---- numerical: canonical outputs read back, and the worst-case cost at the bounds ----
  {
    const p18 = { nodes: ["A", "B", "C"], assets: ["X"], prices: ["1.000000000000000001"], holdings: [["1.000000000000000001"], ["1"], ["1"]], liabilities: ["0", "0", "0"], shock: ["0"], threshold: "0" };
    const r18 = O.solvencyOracle(p18), a = r18.assets_after.A;
    const exact = qMul(q(1000000000000000001n, 10n ** 18n), q(1000000000000000001n, 10n ** 18n));
    check("Numerical: 18-place inputs give a 36-place assets_after; parseCanonical reads it exactly, sameValue(x, x) holds, and the bounded input parser refuses it",
      a === "1.000000000000000002000000000000000001" && qCmp(O.parseCanonical(a), exact) === 0 && O.sameValue(a, a) && O.sameValue(a, exact) && O.parseValue(a) === null && O.parseSigned(a) === null, { a });
    check("Numerical: parseCanonical reads signed decimals and fractions of any length and refuses non-canonical text",
      O.sameValue("-" + "9".repeat(60) + "/7", q(-(10n ** 60n - 1n), 7n)) && [" 1", "1e3", "NaN", "1/0", "+1", "1.", ".5"].every((x) => O.parseCanonical(x) === null));
    // Deterministic worst-case shapes (review of #1115, finding F1). Digits come from mulberry32, so the shapes are fixed.
    const rndW = mulberry32(1115);
    const digitsW = (k) => Array.from({ length: k }, (_, i) => String(Math.floor(rndW() * 10) || (i === 0 ? 1 : 0))).join("");
    const n8 = Array.from({ length: 8 }, (_, i) => `N${i}`);
    const dense = (cell) => n8.map((_, i) => n8.map((__, j) => (i === j ? "0" : cell(i, j))));
    // The reviewer's slow shape: complete 8-node graph, every value a fraction with ~38-digit parts and its own denominator.
    const slow = { nodes: n8, external_assets: n8.map(() => `${digitsW(38)}/${digitsW(37)}1`), shock: n8.map(() => "0"),
      liabilities: dense(() => `${digitsW(38)}/${digitsW(37)}1`), external_liabilities: n8.map(() => `${digitsW(38)}/${digitsW(37)}1`) };
    check("Numerical: the reviewer's slow shape (complete 8-node graph, 38-digit fractions with distinct denominators; about 10 s before the bounds were tightened) is refused", O.validateParams("contagion", slow).length > 0);
    const P15 = ["999999999999989", "999999999999947"], D12 = "999999999989";
    const worst = {
      // Same graph, at the new bounds: 24-digit numerators over two 15-digit primes (lcm 30 digits).
      "complete graph, 24-digit numerators over two 15-digit denominators": { nodes: n8, external_assets: n8.map((_, i) => `${digitsW(24)}/${P15[i % 2]}`), shock: n8.map(() => "0"),
        liabilities: dense((i, j) => `${digitsW(24)}/${P15[(i + j) % 2]}`), external_liabilities: n8.map((_, i) => `${digitsW(24)}/${P15[(i + 1) % 2]}`) },
      // Complete graph mixing 18-place decimals near 1e11 with 24-digit numerators over one 12-digit prime (lcm 30 digits), 18-place shocks.
      "complete graph, 18-place decimals mixed with fractions over a 12-digit denominator": { nodes: n8, external_assets: n8.map(() => `${digitsW(11)}.${digitsW(18)}`), shock: n8.map(() => `0.${digitsW(18)}`),
        liabilities: dense((i, j) => ((i + j) % 2 ? `${digitsW(11)}.${digitsW(18)}` : `${digitsW(23)}/${D12}`)), external_liabilities: n8.map(() => `${digitsW(10)}.${digitsW(18)}`) },
    };
    // Staged: a chain of ≈1e11 obligations (18 places) with every other pair linked by a fraction over the 12-digit prime,
    // external assets set so each node keeps a 5% buffer at full payment: the defaults arrive one per round (8 rounds, 8 solves).
    {
      const L = dense((i, j) => (j === i + 1 ? `9${digitsW(10)}.${digitsW(18)}` : `${digitsW(12)}/${D12}`));
      const b = n8.map((_, i) => (i === 7 ? `9${digitsW(10)}.${digitsW(18)}` : "0"));
      const sysW = O.contagionSystem({ nodes: n8, external_assets: n8.map(() => "0"), shock: n8.map(() => "0"), liabilities: L, external_liabilities: b });
      const ceil18 = (x) => { const m = (x.n * 10n ** 18n + x.d - 1n) / x.d; const t = (m < 0n ? 0n : m).toString().padStart(19, "0"); return `${t.slice(0, -18)}.${t.slice(-18)}`; };
      const e = n8.map((_, i) => ceil18(i === 0 ? qMul(sysW.pbar[0], q(1n, 2n)) : qAdd(qSub(sysW.pbar[i], sysW.inflow(sysW.pbar, i)), qMul(sysW.pbar[i], q(1n, 20n)))));
      worst["staged chain, every pair linked, defaults one per round"] = { nodes: n8, external_assets: e, shock: n8.map(() => "0"), liabilities: L, external_liabilities: b };
    }
    const timed = (label, p) => {
      const pr = O.validateParams("contagion", p);
      if (pr.length) { check(`Numerical: worst-case shape "${label}" is within the bounds`, false, pr); return; }
      const t0 = performance.now(); const r = O.contagionOracle(p); const ms = performance.now() - t0;
      const len = Math.max(...Object.values(r.clearing).map((x) => x.length));
      check(`Numerical: worst-case shape "${label}" at the bounds runs in < 2 s and its outputs read back`, r.state === "computed" && ms < 2000 && Object.values(r.clearing).every((x) => O.sameValue(x, x)), { ms, rounds: r.rounds });
      info(`worst-case shape "${label}": ${ms.toFixed(0)} ms, ${r.rounds} rounds, ${r.linear_solves} linear solves, longest clearing string ${len} characters`);
    };
    for (const [label, p] of Object.entries(worst)) timed(label, p);
  }
  // ---- seeds: determinism and replay ----
  {
    for (const fam of S.FAMILIES) {
      const a = S.generateScenario(fam, 42), b = S.generateScenario(fam, 42), c = S.generateScenario(fam, 43);
      check(`Determinism: ${fam} — the same seed gives the same scenario and hash; another seed differs`, eqJ(a, b) && a.expected_sha256 !== c.expected_sha256);
      const viaReplay = replay({ gen: S.paramsGen(fam), seed: 1115, case_index: 3 });
      const again = S.paramsGen(fam)(mulberry32((await import("../tools/intel/finance/prng.js")).caseSeed(1115, 3)));
      check(`Determinism: ${fam} — a property case replays from (seed, case_index) alone`, eqJ(viaReplay, again));
    }
    const s1 = S.generatedSuite({ seed: 7, perFamily: 2 }), s2 = S.generatedSuite({ seed: 7, perFamily: 2 });
    check("Determinism: generatedSuite is reproducible and every case validates", eqJ(s1, s2) && s1.every((c) => S.validateScenario(c).length === 0));
    let threw = 0; for (const sd of [-1, 1.5, 2 ** 32]) { try { S.generateScenario("contagion", sd); } catch { threw++; } }
    check("Determinism: generateScenario refuses a seed that is not a uint32", threw === 3);
  }
  // ---- contract ----
  {
    const c = readJson("tools/intel/contracts/stress-benchmarks.v1.json");
    check("contract: schemas, families and versions match the modules", c.schema === "intel.stress-benchmarks.contract/1" && c.scenario.schema === S.SCENARIO_SCHEMA && c.benchmarks.schema === S.BENCHMARK_SCHEMA
      && eqJ(c.families, S.FAMILIES) && c.oracles.version === O.ORACLES_VERSION && c.scenario.generator_version === S.SCENARIOS_VERSION);
    check("contract: assumption vocabulary and per-family assumption sets match", eqJ(c.assumptions.vocabulary, S.ASSUMPTIONS) && eqJ(c.assumptions.per_family, S.FAMILY_ASSUMPTIONS));
    check("contract: result schema (fields per family) and param fields match", eqJ(c.result.fields, S.RESULT_FIELDS) && eqJ(c.scenario.params, O.PARAM_FIELDS));
    check("contract: bounds match", eqJ(c.scenario.bounds, O.BOUNDS));
    check("contract: interfaces and provisional markers match", eqJ(c.interfaces.reference.shape, S.REFERENCE_INTERFACE) && eqJ(c.interfaces.fixtures.shape, S.FIXTURE_INTERFACE)
      && c.interfaces.reference.provisional_until === "DeFiScoring/website#1112" && c.interfaces.fixtures.provisional_until === "DeFiScoring/website#1113");
    check("contract: the default reference is marked provisional and well formed", S.validateReference(S.defaultReference).length === 0 && S.defaultReference.provisional_until.includes("DeFiScoring/website#1112"));
    check("contract: an unmarked built-in reference or an incomplete one is refused", S.validateReference({ ...S.defaultReference, provisional_until: [] }).length > 0 && S.validateReference({ id: "x" }).length > 0);
    const synth = { id: "synthetic-stress/1", provisional_until: ["DeFiScoring/website#1113"], synthetic: true, scenarios: () => bench.hand_cases };
    check("contract: a synthetic fixture source is accepted; a non-synthetic or unmarked one is refused (#1113)", S.validateFixtureSource(synth).length === 0
      && S.validateFixtureSource({ ...synth, synthetic: false }).length > 0 && S.validateFixtureSource({ ...synth, provisional_until: [] }).length > 0);
    check("contract: every scenario carries every field the contract requires", [...bench.hand_cases, ...bench.generated_cases].every((s) => c.scenario.required.every((f) => f in s)));
    check("contract: every computed oracle result carries the result fields and basis", S.FAMILIES.every((f) => { const r = O.runOracle(f, bench.hand_cases.find((h) => h.family === f).params); return c.result.common.every((k) => k in r) && S.RESULT_FIELDS[f].every((k) => k in r); }));
    check("contract: no predictive claim — the basis states it", /not a probability, forecast or expected loss/.test(O.BASIS) && /not a probability, forecast or expected loss/i.test(c.claims));
    check("contract: the engines named for cross-checks exist", c.cross_checks.every((x) => fs.existsSync(path.join(root, x.engine))));
  }
  // ---- isolation ----
  // The shared importViolations (tools/intel/isolation.mjs) covers only the
  // tools/intel <-> worker/ boundary; other tools/intel code may import
  // repository helpers. The finance oracles are held to the stricter rule
  // here: no relative import may leave tools/intel (engines under
  // validation/ and worker/ included).
  const outsideIntel = (files) => {
    const out = [...importViolations(files)];
    const re = /\b(?:import|export)\s[^'"`]*?from\s*['"`]([^'"`]+)['"`]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\bimport\s*['"`]([^'"`]+)['"`]|\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    for (const f of files) {
      const src = f.source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      for (const m of src.matchAll(re)) {
        const spec = m[1] || m[2] || m[3] || m[4];
        if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
        const parts = spec.startsWith("/") ? [] : f.path.split("/").slice(0, -1);
        for (const seg of spec.split("/")) { if (seg === "..") parts.pop(); else if (seg && seg !== ".") parts.push(seg); }
        const target = parts.join("/");
        if (!target.startsWith("tools/intel/") && !(target === "worker" || target.startsWith("worker/"))) out.push({ code: "import-outside-intel", path: f.path, detail: `imports ${spec}, outside tools/intel` });
      }
    }
    return out;
  };
  {
    const dir = "tools/intel/finance";
    const mine = ["stress-oracles.js", "stress-scenarios.js"].map((f) => ({ path: `${dir}/${f}`, source: fs.readFileSync(path.join(root, dir, f), "utf8") }));
    check("isolation: stress-oracles.js and stress-scenarios.js import nothing outside tools/intel", outsideIntel(mine).length === 0, outsideIntel(mine));
    const all = fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(".js")).map((f) => ({ path: `${dir}/${f}`, source: fs.readFileSync(path.join(root, dir, f), "utf8") }));
    check("isolation: tools/intel/finance as a whole has no import outside tools/intel", outsideIntel(all).length === 0, outsideIntel(all));
    check("isolation: the scan would catch an engine import", outsideIntel([{ path: `${dir}/x.js`, source: 'import { runCascade } from "../../../validation/lib/liquidation-cascade.js";' }]).length === 1);
    check("isolation: the scan would catch a worker import", outsideIntel([{ path: `${dir}/x.js`, source: 'import { scopeHealth } from "../../../worker/lib/loan-health.js";' }]).length === 1);
    check("isolation: node built-ins and tools/intel imports are allowed", outsideIntel([{ path: `${dir}/x.js`, source: 'import fs from "node:fs";\nimport { a } from "./prng.js";\nimport { b } from "../isolation.mjs";' }]).length === 0);
  }
  // ---- docs and changelog ----
  const MUT = mutantsList();
  {
    const doc = fs.readFileSync(path.join(root, "docs/intel/stress-benchmarks.md"), "utf8");
    check("docs: every hand case is derived in the doc", bench.hand_cases.every((c) => doc.includes(`### ${c.id}`)), bench.hand_cases.filter((c) => !doc.includes(`### ${c.id}`)).map((c) => c.id));
    check("docs: every mutant is listed", MUT.every((m) => doc.includes(m.id)));
    check("docs: provisional interfaces name #1112 and #1113", /provisional until DeFiScoring\/website#1112/i.test(doc) && /provisional until DeFiScoring\/website#1113/i.test(doc));
    check("docs: no predictive claim is stated, no repository-host links, no live-data wording", /not a probability, a forecast or an expected loss/i.test(doc) && !/github\.com\/DeFiScoring/i.test(doc) && !/real[- ]time/i.test(doc));
    check("docs: failure modes cover non-unique clearing, cycles and numerical issues", /non-unique/i.test(doc) && /cycle/i.test(doc) && /numerical/i.test(doc));
    const cl = fs.readFileSync(path.join(root, "_changelog/1115-stress-benchmarks.md"), "utf8");
    check("docs: changelog note heading names #1115", /^## Unreleased — .+ \(#1115\)$/m.test(cl));
  }
  // ---- mutation check ----
  if (NO_MUTANTS) { console.log("SKIP  mutation check (--no-mutants)"); return; }
  {
    const t0 = Date.now();
    let report;
    try {
      report = await M.runMutants({
        root, mutants: MUT,
        copy: ["package.json", "tools/intel/finance", "validation/lib", "scripts/validation/stress-propagation.mjs", "worker/lib", "test/lib/net-guard.mjs", "test/intel-stress-benchmarks.mjs"],
        command: { args: ["--no-warnings", "--import", "./test/lib/net-guard.mjs", "test/intel-stress-benchmarks.mjs", "--core"], env: { DEFI_NET_GUARD: "enforce" }, areaEnv: "INTEL_ONLY_AREA", timeoutMs: 120_000 },
      });
    } catch (e) { report = { setup_error: e.message, results: [] }; }
    for (const line of M.formatResults(report).split("\n")) info(`mutants: ${line}`);
    check("mutation: the unchanged copy passes", !report.setup_error, report.setup_error);
    for (const r of report.results) check(`mutation: ${r.id} (${r.area}) ${r.file.split("/").pop()} ${r.before.slice(0, 48)} → ${r.after.slice(0, 48)} is killed in its own area`, r.outcome === "detected", r.reason);
    check("mutation: at least 8 mutants, both the oracle and the cascade engine mutated, exit code 0", report.results.length >= 8 && MUT.some((m) => m.file.includes("stress-oracles")) && MUT.some((m) => m.file.includes("liquidation-cascade")) && M.exitCodeFor(report) === 0, M.exitCodeFor(report));
    info(`mutation check took ${((Date.now() - t0) / 1000).toFixed(1)} s for ${report.results.length} mutants`);
  }
}

function mutantsList() {
  const OR = "tools/intel/finance/stress-oracles.js", CA = "validation/lib/liquidation-cascade.js";
  return [
    { id: "SM01", area: "Contagion", file: OR, before: "if (qCmp(qAdd(e[i], sys.inflow(p, i)), pbar[i]) < 0) short.add(i);", after: "if (qCmp(qAdd(e[i], sys.inflow(p, i)), pbar[i]) <= 0) short.add(i);" },
    { id: "SM02", area: "Contagion", file: OR, before: "if (isPos(L[j][i])) s = qAdd(s, qDiv(qMul(L[j][i], p[j]), pbar[j]));", after: "if (isPos(L[i][j])) s = qAdd(s, qDiv(qMul(L[i][j], p[j]), pbar[j]));" },
    { id: "SM03", area: "Contagion", file: OR, before: "const pbar = L.map((row, i) => qAdd(qSum(row), b[i]));", after: "const pbar = L.map((row) => qSum(row));" },
    { id: "SM04", area: "Contagion", file: OR, before: "qMul(parseValue(x), qSub(ONE, parseValue(params.shock[i])))", after: "qMul(parseValue(x), parseValue(params.shock[i]))" },
    { id: "SM05", area: "Liquidity", file: OR, before: "if (qCmp(S, c.upTo) <= 0) return qMul(p0, c.frac);", after: "if (qCmp(S, c.upTo) < 0) return qMul(p0, c.frac);" },
    { id: "SM06", area: "Liquidity", file: OR, before: "const units = (P) => need.map((x, i) => qMin(hold[i], qDiv(x, P)));", after: "const units = (P) => need.map((x) => qDiv(x, P));" },
    { id: "SM07", area: "Liquidity", file: OR, before: "if (c === 0) break;", after: "if (c === 0 || rounds === 1) break;" },
    { id: "SM08", area: "Liquidity", file: OR, before: "const short = sys.need.map((x, i) => qMax(ZERO, qSub(x, qMul(sys.hold[i], P))));", after: "const short = sys.w.map((x, i) => qMax(ZERO, qSub(x, qMul(sys.hold[i], P))));" },
    { id: "SM09", area: "Solvency", file: OR, before: "const breach = (i) => qCmp(C[i], qMul(tau, A[i])) < 0;", after: "const breach = (i) => qCmp(C[i], qMul(tau, A[i])) <= 0;" },
    { id: "SM10", area: "Solvency", file: OR, before: "qMax(ZERO, qSub(x, qMul(keep, A[i])))", after: "qMax(ZERO, qSub(qMul(keep, x), A[i]))" },
    { id: "SM11", area: "Cross-check", file: CA, before: "if (cmp(mul(mul(rat(x.collateral), p1), LT), rat(x.debt)) < 0) breaching++;", after: "if (cmp(mul(mul(rat(x.collateral), p1), LT), rat(x.debt)) <= 0) breaching++;" },
    { id: "SM12", area: "Cross-check", file: CA, before: "proceeds = add(proceeds, mul(mul(take, a.levels[i].frac), mark));", after: "proceeds = add(proceeds, mul(take, mark));" },
    { id: "SM13", area: "Cross-check", file: CA, before: "shortfall = add(shortfall, hi(ZERO, sub(x.debt, mul(x.coll, v))));", after: "shortfall = add(shortfall, sub(x.debt, mul(x.coll, v)));" },
    { id: "SM14", area: "Cross-check", file: CA, before: "let s = div(mul(r, onePlusBonus), o);", after: "let s = div(r, o);" },
    { id: "SM15", area: "Conservation", file: CA, before: "return [f, { direct: fmt(d), indirect: fmt(sub(j, d)), joint: fmt(j) }];", after: "return [f, { direct: fmt(d), indirect: fmt(sub(d, j)), joint: fmt(j) }];" },
    // Survivors of the independent review of #1115 (reviewer ids kept), now killed.
    { id: "RM08", area: "Contagion", file: OR, before: "if (!ok) return \"not_guaranteed\";", after: "if (!ok && i === 0) return \"not_guaranteed\";" },
    { id: "RM16", area: "Solvency", file: OR, before: "  if (!isPos(cap) || qCmp(l[i], cap) > 0) return { kind: \"always\" };", after: "  if (!isPos(cap) || qCmp(l[i], cap) >= 0) return { kind: \"always\" };" },
    { id: "VM22", area: "Solvency", file: OR, before: "  if (!isPos(l[i])) return { kind: \"never\" };\n", after: "" },
    { id: "RM17", area: "Cross-check", file: CA, before: "if (cmp(mul(mul(x.coll, o), LT), x.debt) < 0) queue.push", after: "if (cmp(mul(mul(x.coll, o), LT), x.debt) <= 0) queue.push" },
    { id: "RM19", area: "Conservation", file: CA, before: "for (const [i, take] of fills) { a.levels[i].left = sub(a.levels[i].left, take);", after: "for (const [i, take] of fills) { a.levels[i].left = a.levels[i].left;" },
    { id: "RM20", area: "Conservation", file: CA, before: "const j = rat(joint.markets[id][f]), d = rat(solo.markets[id][f]);", after: "const j = rat(joint.markets[id][f]), d = rat(joint.markets[id][f]);" },
    { id: "RM21", area: "Cross-check", file: CA, before: "if (cmp(s, x.coll) > 0) { s = x.coll; r = div(mul(s, o), onePlusBonus); }", after: "if (cmp(s, x.coll) > 0) { s = x.coll; r = mul(s, o); }" },
  ];
}
