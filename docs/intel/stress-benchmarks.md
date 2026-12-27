# Intel systemic-risk and stress-testing benchmark fixtures (INT-047, DeFiScoring/website#1115)

Status: **proposed**. Contract version `1`. Internal engineering-intelligence
pipeline only: this is not a customer-facing feature, holds no customer data and
is not part of the published site (`tools/` is excluded from the site build).
Nothing here changes `worker/`, `validation/`, `scripts/`, scoring, deployment or CI.

**No predictive claim.** Every node, value and parameter below is **synthetic**
and describes no real institution, protocol or asset. Every number is a
**scenario result** for the stated inputs and rules:
not a probability, a forecast or an expected loss. The benchmarks exist to check engines against
outcomes derived independently of them. They say nothing about how likely any
scenario is.

- Code: `tools/intel/finance/stress-scenarios.js` (scenario format, seeded generator), `tools/intel/finance/stress-oracles.js` (exact oracles)
- Benchmarks: `tools/intel/finance/stress-benchmarks.v1.json` (21 hand-derived cases, 15 seeded cases)
- Contract: `tools/intel/contracts/stress-benchmarks.v1.json`
- Tests: `test/intel-stress-benchmarks.mjs` (offline, synthetic inputs)
- Reuses from #1114 (DeFiScoring/website#1114): `prng.js` (mulberry32, `caseSeed`, generators), `property.js` (`checkProperty`, `replay`), `mutants.js` (`runMutants`), and the exact rational helpers in `invariants.js`. None of those files is changed.

```
node --import ./test/lib/net-guard.mjs test/intel-stress-benchmarks.mjs
node --import ./test/lib/net-guard.mjs test/intel-stress-benchmarks.mjs --no-mutants  # skip the mutation check
node --import ./test/lib/net-guard.mjs test/intel-stress-benchmarks.mjs --core        # what each mutant run executes
TEST_SEED=<uint32> node --import ./test/lib/net-guard.mjs test/intel-stress-benchmarks.mjs  # another property seed (default 1115)
```

## Purpose

The repository has deterministic stress engines:
- the liquidation cascade (`validation/lib/liquidation-cascade.js`, #509);
- rule-based stress propagation (`scripts/validation/stress-propagation.mjs`, #520);
- `jointShock` in `worker/lib/model-compare.js` (#851).

Their own suites pin hand-computed fixtures. This item adds what those suites
do not have:
- small-network benchmarks in three families with expected outcomes derived
  independently of every engine: by hand, or by exact oracles that share no
  code with the engines;
- sensitivity properties that must hold on every generated network;
- cross-checks of the oracles against the engines, restricted to the inputs
  where their models coincide;
- a mutation check: 21 deliberate bugs in the oracles and in the cascade
  engine, each killed by a check in its own area. This shows that these
  particular bugs are caught. It does not show that every realistic bug would
  be: the independent review of #1115 found six that the first version of the
  suite missed (RM08, RM16, RM17, RM19, RM20, RM21, now in the list).

This item does not build a new contagion model for use anywhere. The oracles
are for checking, not a replacement for the engines.

## Interfaces

### Scenario (`intel.stress-scenario/1`)

```
{ id, family, seed, params, assumptions[], expected, expected_sha256, provenance, status: "synthetic", title? }
```

| Field | Meaning |
|---|---|
| `id` | lower-case slug (`^[a-z0-9][a-z0-9-]{2,63}$`), unique in the file |
| `family` | `contagion`, `liquidity` or `solvency` |
| `seed` | uint32 for a seeded case (replay: `generateScenario(family, seed)`); `null` for a hand-derived case (required: a hand case with a seed is refused) |
| `params` | per family, below. Every value is a non-negative exact string: a decimal with at most 18 places, or `n/d` with parts of at most 24 digits |
| `assumptions` | the family's complete assumption set (`FAMILY_ASSUMPTIONS`), ids from the vocabulary in the contract. A scenario missing one is refused |
| `expected` | the family's result fields (`RESULT_FIELDS`) |
| `expected_sha256` | SHA-256 of the canonical JSON (sorted keys, no spaces) of `{ family, params, expected }` |
| `provenance` | `derivation: "hand"` (with the section of this page) or `"oracle"` (generator, oracle, PRNG, replay call, arithmetic module) |
| `status` | always `synthetic` |

**Bounds** (`BOUNDS`, mirrored in the contract), enforced by `validateParams` and refused with a reason, never thrown:
- 3–8 nodes with unique ids matching `^[A-Za-z][A-Za-z0-9_]{0,15}$` (asset ids too);
- every value ≥ 0 and ≤ 1e12: a decimal with at most 18 places, or a fraction `n/d` whose numerator and denominator have at most 24 digits each;
- the least common multiple of all reduced denominators in one params object has at most 30 digits. A decimal with 18 places has denominator 10^18 (19 digits), so decimal-only inputs always pass. This is the bound that keeps exact arithmetic fast: many unrelated denominators made one dense 8-node case take about 10 s before it existed (see Failure modes);
- no self-loop (`liabilities[i][i] > 0`);
- ranges (`BOUNDS.ranges`): shocks in [0, 1]; liquidity `price` in (0, 1e12]; ladder `quantity` in (0, 1e12]; `price_fraction` in (0, 1] and non-increasing from level to level; `floor_fraction` in (0, last `price_fraction`]; solvency `prices` in (0, 1e12]; `threshold` in [0, 1);
- a ladder of 1–4 levels, each exactly `{ quantity, price_fraction }` (unknown keys are refused);
- 1–3 assets.

Numbers (including `NaN` and `Infinity`) and exponent notation are refused: values are strings.

**Input handling.** Every oracle (and `validateParams` and `solvencyCriticalShock`)
first takes a plain-data snapshot of its params, `JSON.parse(JSON.stringify(params))`
inside try/catch, then validates the snapshot and computes only from it. So:
- a getter runs once; a value cannot pass validation and change before use;
- a throwing getter or Proxy, a cycle or a BigInt gives `state: "invalid"` with a reason;
- a sparse-array hole becomes `null` in the snapshot and is refused (arrays are also read by index, `i < length`);
- unknown keys are refused at the top level and in ladder levels;
- an unknown family is refused by `runOracle` (also `toString`, `__proto__` and other `Object.prototype` names) and by `checkScenario`, which returns `{ ok: false, problems }` instead of throwing.

### Families and params

| Family | params | Result fields |
|---|---|---|
| contagion | `nodes`, `external_assets` e, `shock` s (fraction of e lost), `liabilities` L (L[i][j] = owed by i to j), `external_liabilities` b (owed to creditors outside the network) | `clearing`, `default_set`, `default_rounds`, `rounds`, `total_shortfall`, `equity`, `external_recovery`, `uniqueness` |
| liquidity | `nodes`, `cash` c, `holdings` q (units of one illiquid asset), `withdrawals` w (due now), `price` p0, `ladder` [{`quantity`, `price_fraction`}], `floor_fraction` | `price`, `rounds`, `units_sold`, `total_sold`, `proceeds`, `illiquid_set`, `shortfall`, `total_shortfall` |
| solvency | `nodes`, `assets`, `prices`, `holdings` h (node × asset), `liabilities` l, `shock` s (per asset), `threshold` τ ∈ [0, 1) | `assets_after`, `capital`, `breach_set`, `insolvent_set`, `capital_shortfall`, `insolvency_shortfall` |

Every computed result also carries `version`, `state` (`computed`, `invalid`
or `singular`; `singular` is unreachable for valid params and kept only as a
guard, see Failure modes) and `basis` (the no-predictive-claim sentence). Values are
canonical exact strings: a terminating decimal without trailing zeros, or `n/d`.

### Modules

- `stress-oracles.js`:
  - `contagionOracle`, `liquidityOracle`, `solvencyOracle` and `runOracle(family, params)`;
  - `validateParams`, `snapshotParams`, `parseValue` (bounded input parser), `parseCanonical` (unbounded parser for canonical outputs, used by `sameValue`), `fmtQ` and `solveExact`;
  - `contagionSystem`, `clearingMap` (Φ), `clearingIterate` (Φᵏ from full payment) and `contagionUniqueness`;
  - `liquiditySystem`, `ladderProceeds` (a sale walked down a ladder, each level at its own price) and `solvencyCriticalShock`.
  - The `*System` functions, `clearingMap`, `clearingIterate` and `ladderProceeds` are helpers for the suite: they assume params that `validateParams` accepted and may throw on anything else. The oracles, `runOracle`, `validateParams` and `solvencyCriticalShock` are the entry points that refuse invalid input.
- `stress-scenarios.js`:
  - `paramsGen(family)` (`rnd => params`, plugs into `checkProperty`), `generateScenario(family, seed)` and `generatedSuite({ seed, perFamily })`;
  - `validateScenario`, `validateBenchmarkFile` (unique ids, hand cases without a seed, every seeded case replays from its seed to the same hash, hand cases match the reference, no empty list, no case repeated under another id), `checkScenario`, `scenarioHash` and `canonicalJson`;
  - `permuteParams` and `renameNodes`;
  - the vocabulary (`ASSUMPTIONS`, `FAMILY_ASSUMPTIONS`, `RESULT_FIELDS`), the interfaces and `defaultReference`.

### Injected interfaces

- **Numerical reference**: `REFERENCE_INTERFACE` `{ id, arithmetic, contagion, liquidity, solvency }`. The default is the oracles in `stress-oracles.js`. They compute with the exact rationals of INT-044 (`tools/intel/lib/numref.js`, `intel-numref/1`). numref has no clearing vector and no fire sale, so the oracles state those rules themselves. `generateScenario` and `checkScenario` take any reference that satisfies the interface.
- **Scenario source**: `FIXTURE_INTERFACE` `{ id, synthetic, scenarios }`. Only synthetic sources exist, and `validateFixtureSource` refuses any other. The INT-045 fixtures (#1113) describe tokens, a pool and a bridge, not a network of banks, so they supply no scenario here.

## Provenance

- **Hand cases** were computed by hand (below) before the oracle was run on
  them. The suite checks that the oracle reproduces each hand result exactly.
  The hand arithmetic does not depend on the oracle, the cascade engine or the
  propagation engine.
- **Seeded cases**: params come from `mulberry32(caseSeed(1115, f·1000 + i))`
  (#1114 PRNG, vendored from `test/lib/seed.mjs`). Expected values come from
  the oracles and are pinned by `expected_sha256`. The suite regenerates every
  seeded case and compares params, expected values and hash.
- **Oracles** use only `tools/intel/finance/invariants.js` rationals (#1114),
  which share no code with the engines. `tools/intel` imports nothing outside
  `tools/intel` (checked by `importViolations`).
- **Determinism**: no clock, no I/O, no `Math.random`. One seed gives one scenario.

## Oracle algorithms

### Contagion: Eisenberg–Noe clearing

Let `e'ᵢ = eᵢ(1 − sᵢ)`, `p̄ᵢ = Σⱼ Lᵢⱼ + bᵢ` and `Πᵢⱼ = Lᵢⱼ / p̄ᵢ`. A clearing vector is a fixed point of
`Φ(p)ᵢ = min(p̄ᵢ, e'ᵢ + Σⱼ Πⱼᵢ pⱼ)`.
Φ is monotone, so (Knaster–Tarski) a greatest fixed point exists. It is the limit of `Φᵏ(p̄)` from full payment downward.

That plain iteration can need infinitely many steps on a cycle. On the hand ring it is still above the exact value after 20 steps; the suite shows this. So the oracle uses the **fictitious-default algorithm**, which reaches the same limit exactly:

1. Start with `p = p̄` and `D = ∅`.
2. A node is short when `e'ᵢ + Σⱼ Πⱼᵢ pⱼ < p̄ᵢ`. This is strict: exactly enough is not a default.
3. Let D be the set of short nodes. Solve exactly (Gauss–Jordan over rationals) `pᵢ = e'ᵢ + Σⱼ Πⱼᵢ pⱼ` for i ∈ D, with pⱼ = p̄ⱼ for j ∉ D.
4. Repeat from 2 until D does not change.

**Termination.** The new p is ≤ the old p, so a node that was short stays short. D only grows. There are at most n rounds that add a node, plus one pass that confirms: at most n + 1 passes. The oracle throws if D ever shrinks or a pass beyond n + 1 would start. The suite records rounds ≤ n and linear solves ≤ n on every benchmark.

**Verification.** The result is checked to be a fixed point of Φ in [0, p̄]. A node's *default round* is the round in which it first enters D. Round 1 means it is short even with everyone else paying in full.

Other outputs:
- `total_shortfall = Σ(p̄ − p)`;
- `equity = e' + receipts − p`;
- `external_recovery = Σ bᵢ pᵢ / p̄ᵢ`.

**Uniqueness flag.** The result is `guaranteed` when every set closed under obligations (each node's risk orbit) contains a node through which value enters or leaves circulation: positive `e'`, positive `b`, or no obligations. This is a sufficient condition (Eisenberg–Noe regularity, with outside creditors read as a sink). Otherwise the flag is `not_guaranteed` and the greatest clearing vector is reported. Every node's orbit is checked, not only node 0's: `contagion-idle-pair` and `contagion-mixed-components` put the zero-surplus cycle away from node 0. Seeded contagion cases keep every `e' > 0` (shock ≤ 0.99), so they are `guaranteed`. A separate property draws networks where `e' = 0` and `b = 0` are allowed and checks that `guaranteed` implies the plain iteration from 0 (the least fixed point, in floating point, 20,000 steps at most) reaches the reported greatest vector to within 1e-6 of the largest obligation; cases where the iteration has not settled are discarded and counted.

### Liquidity: uniform-price fire sale on a step ladder

The price function is:
- `price(S) = p0` when nothing is sold;
- `p0·f_k` on the first level k whose cumulative capacity is ≥ S (a total exactly at a level's capacity stays on that level);
- `p0·floor` beyond the ladder.

Each node needs `needᵢ = max(0, wᵢ − cᵢ)` and sells `unitsᵢ(P) = min(qᵢ, needᵢ / P)`. An equilibrium is `P = price(Σ unitsᵢ(P))`.

The oracle iterates `P_{k+1} = price(S(P_k))` from `P₀ = p0`:
- S is non-increasing in P and price is non-increasing in S, so the map is non-decreasing and the sequence is non-increasing;
- P takes values in the finite set {p0, p0·f₁, …, p0·f_L, p0·floor}, so there are at most L + 1 strict decreases (`rounds`);
- any equilibrium P° satisfies P° ≤ P_k for every k, so the result is the **greatest** equilibrium.

A node is illiquid when `cᵢ + qᵢ·P < wᵢ`. Its shortfall is `max(0, needᵢ − qᵢ·P)`.

### Solvency: capital depletion

The oracle computes:
- assets `Aᵢ = Σ_k hᵢₖ·p_k·(1 − s_k)`;
- capital `Cᵢ = Aᵢ − lᵢ`;
- **breach** when `Cᵢ < τ·Aᵢ` (strict), equivalently `lᵢ > (1 − τ)Aᵢ`;
- **insolvent** when `Cᵢ < 0`.

Two totals follow:
- `capital_shortfall = Σ max(0, lᵢ − (1 − τ)Aᵢ)`;
- `insolvency_shortfall = Σ max(0, lᵢ − Aᵢ)`.

There is one round and no claims between nodes. `solvencyCriticalShock` gives, for one node, the uniform shock `s* = 1 − l / ((1 − τ)V)` at which the node sits exactly at its threshold. At `l = (1 − τ)V` exactly, `s* = 0`: the result is `{ kind: "at", shock: "0" }` (not breached with no shock), not `always`. The suite checks this on node C of `solvency-exactly-at-threshold` (l = 90, V = 100, τ = 0.1).

## Hand derivations

Shared liquidity ladder (`LAD`): 10 units at 0.9, 10 at 0.8, 20 at 0.5, floor 0.25, p0 = 100. So
price(0) = 100, price(0, 10] = 90, price(10, 20] = 80, price(20, 40] = 50, price(> 40) = 25.
Solvency cases use prices X = 100 and Y = 10 and τ = 0.1, unless stated otherwise.

### contagion-chain
A owes B 10, B owes C 10, C owes 10 outside. e = (5, 3, 2), no shock. p̄ = (10, 10, 10).
- **Round 1** (everyone pays in full): A has 5 < 10, so A is short. B has 3 + 10 = 13 and C has 2 + 10 = 12. D = {A}, and A pays 5.
- **Round 2**: B has 3 + 5 = 8 < 10, so B is short. C has 2 + 10 = 12. D = {A, B}, and B pays 8.
- **Round 3**: C has 2 + 8 = 10, which is **not** < 10. D is unchanged.

Result:
- clearing (5, 8, 10); defaults {A: 1, B: 2}; rounds 2;
- shortfall (10 − 5) + (10 − 8) = 7;
- equity 0, 0, 0 (C exactly at its obligations); outside recovery 10.

### contagion-ring
A → B → C → A, 10 each, and each owes 5 outside. p̄ = 15, Π to the next node = 2/3. e = (6, 6, 6), shock A = 1, so e' = (0, 6, 6).
- **Round 1**: A has 0 + 10 < 15, short. B and C have 16. D = {A}. Then p_A = (2/3)·15 = 10.
- **Round 2**: B has 6 + (2/3)·10 = 38/3 < 15, short. C has 6 + 10 = 16. D = {A, B}, with p_A = 10 and p_B = 6 + 20/3 = 38/3.
- **Round 3**: C has 6 + (2/3)(38/3) = 130/9 < 15, short. D = {A, B, C}. Solve:
  - p_A = (2/3)p_C, p_B = 6 + (2/3)p_A, p_C = 6 + (2/3)p_B;
  - substituting gives p_C = 10 + (8/27)p_C;
  - so p_C = 270/19, p_A = 180/19 and p_B = 234/19.

Result:
- clearing (180/19, 234/19, 270/19); defaults {A: 1, B: 2, C: 3}; rounds 3;
- Σp = 684/19 = 36, so shortfall 45 − 36 = 9;
- outside recovery (1/3)·36 = 12 = Σe' (all equity 0).

### contagion-star
Hub H owes each leaf L1–L3 10 (p̄_H = 30). Each leaf owes 8 outside and has e = 1. e_H = 24 with shock 0.5, so e'_H = 12.
- **Round 1**: H has 12 < 30, short. Each leaf has 1 + 10 = 11 ≥ 8. H pays 12, so each leaf receives 4.
- **Round 2**: each leaf has 1 + 4 = 5 < 8, so all three default and pay 5.
- **Round 3**: no change.

Result:
- defaults {H: 1, L1–L3: 2};
- shortfall 18 + 3·3 = 27;
- outside recovery 15 = Σe'.

### contagion-complete
K3: each node owes each other node 5 and owes 10 outside. p̄ = 20, Π = 1/4 to each node and 1/2 outside. e = (2, 12, 12).
- **Round 1**: A has 2 + 10 = 12 < 20, short. B and C have 22. A pays 2 + (1/4)(20 + 20) = 12.
- **Round 2**: B has 12 + (1/4)·12 + (1/4)·20 = 20, **not** < 20. C is the same. D is unchanged.

Result:
- clearing (12, 20, 20); defaults {A: 1}; shortfall 8;
- equity 0, 0, 0;
- outside recovery (1/2)(12 + 20 + 20) = 26.

### contagion-zero-liabilities
L = 0 and b = 0, so p̄ = 0. Every node pays 0 and nobody is short (0 ≥ 0).

Result: clearing 0; no defaults; shortfall 0; equity = e = (1, 2, 3); outside recovery 0.

### contagion-nobody-defaults
This is the chain with e = (20, 0, 0):
- A has 20 ≥ 10;
- B has 0 + 10 ≥ 10;
- C has 0 + 10 ≥ 10.

Result: clearing (10, 10, 10); no defaults; equity (10, 0, 0); outside recovery 10.

### contagion-everyone-fundamental
There are no interbank obligations. Each node owes 10 outside, with e = (1, 2, 3). Every node is short in round 1 and pays all it has.

Result: clearing (1, 2, 3); defaults all in round 1; shortfall 30 − 6 = 24; outside recovery 6.

### contagion-just-below-threshold
This is the chain with e_C = 1.99. Rounds 1 and 2 are as in contagion-chain. In round 3, C has 1.99 + 8 = 9.99 < 10, so C is short and pays 9.99.

Result: defaults {A: 1, B: 2, C: 3}; shortfall 5 + 2 + 0.01 = 7.01; outside recovery 9.99.

This pair (contagion-chain and this case) is the threshold step. A shortfall of 0.01 changes C's default status, while the clearing vector moves by only 0.01.

### contagion-non-unique-ring
A → B → C → A, 10 each, e = 0, no outside creditors. Every constant vector (c, c, c) with c ∈ [0, 10] satisfies Φ(p) = p. The suite checks (5, 5, 5) explicitly.

Result: the oracle reports the greatest vector, (10, 10, 10), with no defaults, and flags `uniqueness: not_guaranteed`.

### contagion-idle-pair
A owes 5 outside and has e = 8. B owes C 10 and C owes B 10; both have e = 0 and no outside creditors. p̄ = (5, 10, 10).
- **Round 1** (everyone pays in full): A has 8 ≥ 5. B has 0 + 10 = 10, **not** < 10; C is the same. Nobody is short.

Result:
- clearing (5, 10, 10); no defaults; rounds 0; shortfall 0;
- equity (3, 0, 0); outside recovery 5.

Uniqueness: A's orbit is {A}, and A has e' > 0, so it is fine. B's orbit is {B, C}: no e', no b, and both owe something. So the flag is `not_guaranteed`. Indeed (5, c, c) clears for every c ∈ [0, 10]; the suite checks (5, 4, 4). The zero-surplus cycle does not contain node 0, so a check of node 0's orbit alone (mutant RM08) reports `guaranteed`.

### contagion-mixed-components
Nodes A, B, C are contagion-chain: A owes B 10, B owes C 10, C owes 10 outside, e = (5, 3, 2). Separately D owes E 4 and E owes D 4, with e = 0 and no outside creditors. p̄ = (10, 10, 10, 4, 4).
- **Rounds 1–3** for A, B, C are exactly as in contagion-chain: A short in round 1 (pays 5), B in round 2 (3 + 5 = 8 < 10, pays 8), C has 2 + 8 = 10, not short.
- D and E have 0 + 4 = 4, **not** < 4, in every round.

Result:
- clearing (5, 8, 10, 4, 4); defaults {A: 1, B: 2}; rounds 2;
- shortfall 5 + 2 = 7; equity 0 everywhere; outside recovery 10.

Uniqueness: the orbit of A is {A, B, C} and contains C with b > 0. The orbit of D is {D, E}, with no surplus: `not_guaranteed`. The suite checks that (5, 8, 10, 1, 1) also clears.

### liquidity-no-sale
Cash (10, 10, 10) ≥ withdrawals (5, 10, 0), so need = 0. Nothing is sold and P = p0 = 100 with 0 rounds.

Result: no illiquid node; shortfall 0.

### liquidity-spiral
Cash c = (100, 80, 0), withdrawals w = (1000, 800, 300), holdings q = 10 each. Need = (900, 720, 300).
- **P = 100**: units are 9, 7.2 and 3, so S = 19.2 and price(19.2) = 80.
- **P = 80**: units are min(10, 11.25) = 10, 9 and 3.75, so S = 22.75 and the price is 50.
- **P = 50**: units are 10, min(10, 14.4) = 10 and 6, so S = 26 and the price is 50. This is a fixed point after 2 rounds.

Result:
- proceeds (500, 500, 300);
- A: 100 + 500 = 600 < 1000, illiquid, shortfall 400;
- B: 80 + 500 = 580 < 800, illiquid, shortfall 220;
- C: its 300 is met;
- total shortfall 620.

### liquidity-at-level-boundary
A needs 900 and holds 10. B and C need nothing.
- **P = 100**: A sells 9, so S = 9 and the price is 90.
- **P = 90**: A sells min(10, 10) = 10. S = 10 is **exactly** level 1's capacity, so the price stays 90. Fixed point, 1 round.

Result: A raises 10·90 = 900, exactly its need, so it is not illiquid; shortfall 0.

### liquidity-beyond-ladder
Holdings are 20 each, cash 0 and withdrawals 10000 each.
- **P = 100**: each node sells min(20, 100) = 20, so S = 60 > 40 and the price is the floor, 25.
- **P = 25**: each node still sells 20. Fixed point, 1 round.

Result: proceeds 500 each; shortfall 10000 − 500 = 9500 each, 28500 in total; all illiquid.

### liquidity-zero-holdings
Holdings are 0, cash (0, 50, 100) and withdrawals 100 each, so need = (100, 50, 0). Nothing can be sold and P = 100.

Result: illiquid {A, B}; shortfall (100, 50, 0) = 150.

### solvency-mixed
Holdings A (1 X), B (10 Y), C (1 X, 10 Y). Liabilities (80, 95, 150); shock X 0.1, Y 0. Assets after the shock are (90, 100, 190).

| Node | Capital | τ·A | Breach? |
|---|---|---|---|
| A | 10 | 9 | no |
| B | 5 | 10 | **yes** |
| C | 40 | 19 | no |

Result: capital shortfall 95 − 0.9·100 = 5; nobody insolvent.

### solvency-exactly-at-threshold
Each node holds 1 X with a 0.1 shock, so A = 90 and (1 − τ)A = 81. Liabilities are (81, 81.01, 90).

| Node | Capital | τ·A = 9 | Breach? | Insolvent? |
|---|---|---|---|---|
| A | 9 | equal | no (exactly at) | no |
| B | 8.99 | above | yes | no |
| C | 0 | above | yes | no (0 is not < 0) |

Result: capital shortfall 0 + 0.01 + 9 = 9.01; insolvency shortfall 0.

### solvency-nobody-breaches
No shock. Assets (100, 10, 110), liabilities (10, 1, 0), capital (90, 9, 110); each capital ≥ τ·A (10, 1, 11).

Result: no breach and no shortfall.

### solvency-everyone-insolvent
Shock X 1, Y 0.5. Assets are (0, 50, 50) and liabilities (1, 60, 51), so capital is (−1, −10, −1). Every node is breached and insolvent.

Result:
- capital shortfall 1 + (60 − 45) + (51 − 45) = 22;
- insolvency shortfall 1 + 10 + 1 = 12.

### solvency-empty-nodes
Holdings A (none), B (none) and C (2 X with a 0.5 shock). Liabilities (0, 5, 0).

| Node | Assets | Capital | Breach? | Insolvent? |
|---|---|---|---|---|
| A | 0 | 0 | no (0 < τ·0 = 0 is false) | no |
| B | 0 | −5 | yes | yes |
| C | 100 | 100 | no | no |

Result: both shortfalls 5.

## Sensitivity, permutation and conservation properties

Each property runs through #1114 `checkProperty`:
- 150 generated cases from seed 1115;
- the hand cases as explicit examples;
- discards counted, and a run fails if more than 50% are discarded;
- shrinking enabled.

| Area | Property |
|---|---|
| Sensitivity | contagion: a larger shock never shrinks the default set or reduces total shortfall |
| Sensitivity | contagion: more external assets never increase defaults or shortfall |
| Sensitivity | contagion continuity: adding Δ external assets raises outside recovery and total equity each by between 0 and ΣΔ(1 − s). The total shortfall is *not* 1-Lipschitz: one extra unit can raise every payment along a chain |
| Sensitivity | contagion stepwise: a solvent node whose external assets fall by exactly its equity is at its threshold (no default, same clearing vector); by any ε > 0 more it defaults. The node is chosen among those whose threshold value is representable within the bounds |
| Contagion | uniqueness flag on networks with `e' = 0` and `b = 0` allowed: `guaranteed` ⇒ the iteration from 0 reaches the reported greatest vector |
| Sensitivity | liquidity: larger withdrawals never raise the price, shrink the illiquid set or lower the shortfall; more cash does the opposite; doubling the ladder depth never lowers the price |
| Sensitivity | liquidity stepwise: the price is always one of the ladder levels and a fixed point of price(total sold) |
| Sensitivity | solvency: a larger shock never shrinks the breach or insolvent sets or lowers either shortfall; lower liabilities never grow the breach set |
| Sensitivity | solvency stepwise: at the critical uniform shock s* the node is not breached; at s* + 1e-9 it is |
| Sensitivity | solvency continuity: \|Δ capital shortfall\| ≤ (1 − τ)·Σ h·p·\|Δs\| |
| Permutation | all three families: reordering nodes (ids carried) and renaming ids leave every per-node outcome and every total unchanged |
| Conservation | contagion: 0 ≤ p ≤ p̄; p ≤ e' + receipts; Φ(p) = p; Σe' = Σ equity + outside recovery; interbank paid = received; Φᵏ(p̄) is non-increasing and stays ≥ p |
| Conservation | liquidity: units ≤ holdings; units·P ≤ need; Σ units = total sold; proceeds = units·P; shortfall formula |
| Conservation | solvency: capital = assets − liabilities; insolvent ⊆ breached; capital shortfall ≥ insolvency shortfall |
| Conservation | cascade `attribute()`: `direct` equals the market run alone and `joint` the joint run, both recomputed by the suite with `runCascade` (generated two-market inputs plus `CASCADE_FIXTURES`); `indirect = 0` for every field when the two markets use disjoint assets; on one shared thin ladder (below) `indirect = −12.5 ≠ 0`. `indirect` is defined as `joint − direct`, so `direct + indirect = joint` is an identity: the suite still checks it, as a consistency check, not as evidence |

The suite reports no predicted direction for holdings in the liquidity family.
More holdings can let a node meet its need, but can also lower the price for
everyone. That relation is not monotone, so no property states one.

**Shared thin ladder (attribution).** Markets M1 and M2 each hold one
position P0: 10 X, debt 500. Price 100 → 40, LT 0.8, close factor 0.5, bonus
0.05, gas 0, reserve 0, one ladder of 8 units at 0.98, no impact.
- Each is eligible (10·40·0.8 = 320 < 500), repays 0.5·500 = 250 and seizes 250·1.05/40 = 6.5625.
- **Alone**, each market sells 6.5625 ≤ 8 units: debt 250, collateral 3.4375, shortfall 250 − 3.4375·40 = 112.5.
- **Jointly**, both have the same health factor, so M1 goes first (market id order) and leaves 8 − 6.5625 = 1.4375 units. M2 is refused (`depth_exhausted`, unsold 5.125), keeps debt 500 and collateral 10: shortfall 500 − 400 = 100.
- So for M2: direct 112.5, joint 100, indirect −12.5. For M1: indirect 0.

With mutant RM19 (depth never consumed) M2 also liquidates jointly and indirect is 0; with RM20 (direct := joint) direct is 100, not 112.5. Both fail.

## Cross-checks: where the models coincide and where they do not

| Engine | Coincides (checked exactly) | Does not coincide (not forced) |
|---|---|---|
| `validation/lib/liquidation-cascade.js` (#509) | (a) One asset, price path [p, p(1 − s)], LT = 1 − τ: `baseline_single_step.positions_breaching` = solvency breach count, including exactly at the threshold. (b) *Consistency check*: same mapping with a ladder too shallow for any sale, one step, no impact, reserve 0: when no position changed, cascade `shortfall` = `insolvency_shortfall` (cases where a zero-size liquidation executes are discarded). Both sides compute Σ max(0, debt − collateral·price) on the same numbers, so this checks the mapping more than either engine. (c) One position, no impact, profitability rule off, close factor 0.5 or 1: repay = cf·debt and seize = repay·(1 + bonus)/p₁, or, when that exceeds the collateral, seize = collateral and repay = collateral·p₁/(1 + bonus); proceeds = `ladderProceeds(seize, depth, p₁)`; when the ladder is too thin, the refusal's `unsold` matches. A fixed example has the seize capped: debt 860, collateral 10, p₁ 90, cf 1, bonus 0.1 gives seize 10 and repay 9000/11. (d) Two positions on one ladder: liquidations in health-factor order (then position id) walk the depth the earlier ones left, with seize, repay, proceeds or refusal checked for each; a position exactly at its threshold (collateral·p₁·LT = debt, e.g. 10·90·0.8 = 720) has no event. (e) `attribute()`: direct = the market run alone, indirect = 0 on disjoint assets, indirect ≠ 0 on the shared thin ladder above | Multi-step paths, price impact, replenishment, oracle delay, the profitability rule and reserves have no oracle counterpart. The cascade prices each unit at its own level (discriminatory); `liquidityOracle` uses one uniform price |
| `scripts/validation/stress-propagation.mjs` (#520) | Each obligation L[i][j] > 0 becomes a current `depends_on:upstream_protocol` edge from creditor j to debtor i with exposure L[i][j], with the rule transmission 1, threshold 0, delay 0, feedback on. With every node at or above its obligations at full payment and one node fully shocked: every Eisenberg–Noe default lies in the propagation reach, default round − 1 ≥ propagation step, and propagation and look-through reach agree. These three are *one-sided consistency checks*: an engine that reached every node at step 0 would pass the first two. On the hand chain (`contagion-just-below-threshold`) the rounds equal the steps exactly (the one two-sided check) | Stress has no capacity, so propagation reaches nodes that clearing leaves solvent (`contagion-chain`: C is reached but not in default). A stress level is not a loss fraction. Attenuation, thresholds and delays have no clearing counterpart |
| `worker/lib/model-compare.js` `jointShock` (#851) | One asset, threshold = 1 − τ, inputs with at most 2 decimals (so 18-place fixed point is exact): the positions that need liquidation equal the solvency breach set | For longer decimals, `jointShock` truncates at 18 places. Its depth draw-down (first come, first served by id) has no oracle counterpart |

**Internal non-coincidence, checked (consistency check).** Uniform price and
the ladder walk give equal proceeds when everything sold fits in level 1.
Across levels, uniform proceeds are ≤ walk proceeds. Beyond the ladder the two
are not comparable. Both sides are helpers in `stress-oracles.js`, so this is
a consistency check between them, not independent evidence about either.

**Findings.** No disagreement was found between the oracles and any engine
on the coinciding inputs (seeds 1115, 2, 77, 31337 and 123456, 150 cases per
cross-check plus the examples). No bug was found in the reference engines.
Nothing in `validation/`, `scripts/` or `worker/` was changed.
If a later run finds one, record it here with the counterexample and its
replay seed, and leave the engine for its owner to fix.

## Mutation check

`runMutants` (#1114) copies the files to a temporary directory outside the
checkout. It runs `test/intel-stress-benchmarks.mjs --core` once per mutant.
A mutant counts as killed only by a FAIL in its own area.

| Id | Area | File | Change | Killed by |
|---|---|---|---|---|
| SM01 | Contagion | stress-oracles.js | default test `<` → `<=` (exactly enough counted as short) | `contagion-chain` (C gains a default round) |
| SM02 | Contagion | stress-oracles.js | receipts read from the transposed matrix | `contagion-chain` and others |
| SM03 | Contagion | stress-oracles.js | outside obligations left out of p̄ | `contagion-chain` and others |
| SM04 | Contagion | stress-oracles.js | shock applied as e·s instead of e·(1 − s) | `contagion-chain` and others |
| SM05 | Liquidity | stress-oracles.js | a total exactly at a level's capacity priced on the next level | `liquidity-at-level-boundary` |
| SM06 | Liquidity | stress-oracles.js | units sold not capped at holdings | `liquidity-spiral` and others |
| SM07 | Liquidity | stress-oracles.js | equilibrium iteration stops after one round | `liquidity-spiral` |
| SM08 | Liquidity | stress-oracles.js | shortfall ignores cash | `liquidity-spiral`, `liquidity-zero-holdings` |
| SM09 | Solvency | stress-oracles.js | breach `<` → `<=` | `solvency-exactly-at-threshold` |
| SM10 | Solvency | stress-oracles.js | (1 − τ) applied to liabilities, not assets | `solvency-mixed` and others |
| SM11 | Cross-check | liquidation-cascade.js | `baseline_single_step` `<` → `<=` | solvency ↔ cascade (at-threshold example) |
| SM12 | Cross-check | liquidation-cascade.js | ladder price fraction dropped from proceeds | ladderProceeds ↔ cascade |
| SM13 | Cross-check | liquidation-cascade.js | shortfall not floored at 0 | solvency ↔ cascade shortfall |
| SM14 | Cross-check | liquidation-cascade.js | liquidation bonus dropped from the seize | ladderProceeds ↔ cascade |
| SM15 | Conservation | liquidation-cascade.js | indirect = direct − joint (sign flipped) | attribution sum (consistency check) |
| RM08 | Contagion | stress-oracles.js | uniqueness: only node 0's orbit checked | `contagion-idle-pair`, `contagion-mixed-components` |
| RM16 | Solvency | stress-oracles.js | critical shock: `l > cap` → `l >= cap` (exactly at the threshold with no shock reported as `always`) | `solvencyCriticalShock` at l = (1 − τ)V |
| VM22 | Solvency | stress-oracles.js | critical shock: the `never` answer for a node without liabilities dropped | `solvencyCriticalShock` with l = 0 |
| RM17 | Cross-check | liquidation-cascade.js | liquidation eligibility `<` → `<=` | two positions on one ladder (position exactly at its threshold) |
| RM19 | Conservation | liquidation-cascade.js | ladder depth never consumed | attribution on the shared thin ladder (indirect ≠ 0) |
| RM20 | Conservation | liquidation-cascade.js | attribution `direct` read from the joint run | attribution: direct = the market run alone |
| RM21 | Cross-check | liquidation-cascade.js | repay not divided by (1 + bonus) when the seize is capped | ladderProceeds ↔ cascade (repay, capped example) |

RM08–RM21 keep the ids the independent review of #1115 gave them; each
survived the first version of the suite. The cascade mutants change a
temporary copy of `validation/lib/liquidation-cascade.js` only.

VM22 comes from a second independent check on 2026-12-22 by another session,
which wrote 15 oracle mutants without reference to this list; 14 were already
detected. That check also recomputed every hand and generated case with a
separate Python solver (`fractions`, contagion by trying every default set):
all 36 cases agree, and so do 600 further random networks. The solver is not in
the repository.

Result on 2026-12-22: 22 of 22 detected; the mutant runs took 48 s
while three other suites ran on the same machine.

## Failure modes

- **Non-unique clearing vectors.** A closed payment cycle with no surplus
  (`contagion-non-unique-ring`) has a continuum of clearing vectors. The oracle
  reports the greatest one and the flag `not_guaranteed`. A consumer must not
  read that vector as "the" outcome. The flag is a sufficient condition only:
  `not_guaranteed` does not prove non-uniqueness.
- **Cycles.** Cycles are accepted. The exact solve handles them; plain
  iteration does not terminate on them in finitely many steps (shown on the
  ring). A self-loop is refused as invalid. If a defaulting set's linear
  system were singular, the oracle would return `state: "singular"` with the
  set rather than divide by zero. **This state is unreachable for valid
  params**; it is kept only as a guard. Proof: Πᵀ restricted to D is
  substochastic (each node pays out at most what it owes), so `I − Π_DDᵀ` is
  singular only if D contains a nonempty set S that is closed (every member
  owes everything it owes to members of S, so b = 0 there). Take the first
  round whose D contains such an S, and let p be the payments of the previous
  pass. Every j in the previous default set D₋ paid exactly
  `p_j = e'_j + inflow_j(p)`; every other j paid `p_j = p̄_j`. S ⊄ D₋
  (otherwise the previous system was already singular; in round 1 D₋ = ∅), so
  some member of S paid `p̄_j` and is now short: `e'_j + inflow_j(p) < p̄_j = p_j`.
  Summing over S: Σ_S (e' + inflow(p)) < Σ_S p. But S is closed, so everything
  its members pay goes to S: Σ_S inflow(p) ≥ Σ_S p, and e' ≥ 0. Contradiction.
- **Numerical issues.** There is no floating point in the oracles, so there is
  no rounding, overflow, NaN or drift. The cost of exactness is size:
  denominators grow with network size and with the number of unrelated input
  denominators. Before the bounds were tightened (fractions with up to
  40-digit parts, no limit on how many distinct denominators), the review of
  #1115 timed a dense 8-node case with 40-digit fractions at about 10.6 s and
  clearing strings of 5,435 characters; a case of that shape took 7.8 s here. The
  bounds are now: fraction parts ≤ 24 digits, and the least common multiple of
  all denominators in one params object ≤ 30 digits. Measured at those bounds
  (2026-12-19, one container): the slowest of about 8,000 random dense
  8-node cases in six shapes (18-place decimals; fractions over one or two
  12- or 15-digit primes; mixtures of both) took about 0.23 s, and the
  longest clearing string was about 780 characters, and the suite's three fixed worst-case shapes take
  about 15–140 ms; the slowest, a staged chain where the defaults arrive one
  per round, needs 8 rounds and 8 linear solves. The suite fails if any of
  them takes 2 s or more. Each of the 36 benchmark cases takes under 1 ms
  once warm (measured the same day). An input beyond the bounds is refused, never
  approximated. A threshold value that is not representable within the bounds
  makes the contagion stepwise property choose another node, or discard the
  case when no node qualifies; discards are counted.
- **Thresholds.** Every comparison is strict as stated (default, breach), and
  every family has an exactly-at case. Changing a comparison is a model
  change: the hand cases and mutants SM01, SM05, SM09, RM16 and RM17 fail on
  it. Contagion states exactly at a threshold (a node with exactly enough)
  come only from the hand cases (`contagion-chain`, `contagion-complete`,
  `contagion-idle-pair`, `contagion-mixed-components`) and the stepwise
  property, which constructs them. The seeded generator produced none in
  2,000 draws at seed 1115 (measured 2026-12-19).
- **Generator coverage.** Seeded contagion keeps `e' > 0`, so uniqueness is
  always guaranteed there. Non-unique regimes are covered by the hand cases
  and by the uniqueness property, whose generator allows `e' = 0` and `b = 0`
  (at seed 1115 it drew 5 networks flagged `not_guaranteed`, 4 of them with a
  lower fixed point found). The singular state is unreachable (above). The
  liquidity generator rarely produces three or more rounds: measured on
  2026-12-19, 31 of 2,000 draws (1.6%) and 5 of the 150 property draws (3.3%)
  at seed 1115.
- **Monotonicity guards.** The oracles throw if an internal monotonicity
  argument is violated: the default set shrinks, the price rises, or a round
  bound is exceeded. The suite turns a throw into a FAIL.

## Limitations

- **Synthetic only.** No chain-state scenario exists, and none is admitted
  (#1093).
- **The oracles state the rules themselves.** INT-044 supplies the arithmetic
  only. A person must still review the clearing and fire-sale rules.
- **Not predictive.** The benchmarks check engines. They make no claim about
  real contagion, liquidity or solvency outcomes. They are not calibrated, not
  probabilities and not forecasts.
- **Model scope:**
  - one period;
  - no default costs and equal priority (Eisenberg–Noe);
  - one illiquid asset and a uniform price (liquidity);
  - no claims between nodes (solvency).
  Extensions such as Rogers–Veraart default costs, several fire-sale assets
  and overlapping-portfolio contagion are not covered.
- **Cross-check coverage** is limited to the coinciding sub-models listed
  above. Agreement there says nothing about the engines' multi-step,
  impact or delay mechanics.
- **Seeds.** Property cases use seed 1115 (`TEST_SEED` overrides). The pinned
  benchmark cases always use generator seed 1115.
- The suite is registered as a **deferred** entry in `test/manifest.json`.
  Registration in `test/run.mjs` is left to the runner owner.
