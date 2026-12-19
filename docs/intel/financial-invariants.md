# Intel financial invariants and property-based testing (INT-046, DeFiScoring/website#1114)

Status: **proposed**. Contract version `1`. Internal engineering-intelligence
pipeline only: this is not a customer-facing feature, holds no customer data and
is not part of the published site (`tools/` is excluded from the site build).
Nothing here changes `worker/`, scoring, deployment or CI.

- Code: `tools/intel/finance/prng.js`, `property.js`, `invariants.js`, `mutants.js`
- Contract: `tools/intel/contracts/financial-invariants.v1.json`
- Counterexample register: `tools/intel/finance/counterexamples.v1.json`
- Tests: `test/intel-financial-invariants.mjs` (offline, synthetic inputs, real `worker/lib` modules)

```
node --import ./test/lib/net-guard.mjs test/intel-financial-invariants.mjs
node --import ./test/lib/net-guard.mjs test/intel-financial-invariants.mjs --no-mutants       # skip the mutation check
node --import ./test/lib/net-guard.mjs test/intel-financial-invariants.mjs --properties-only  # what each mutant run executes
TEST_SEED=<uint32> node --import ./test/lib/net-guard.mjs test/intel-financial-invariants.mjs # another seed (default 1114)
```

## Purpose

Example tests pin a handful of hand-picked positions. The invariants here state
what must hold for *every* position in a declared domain, generate a few
hundred positions per invariant from a fixed seed (over-sampling the boundaries:
0, 1, the largest value, one step at a scale, values exactly equal to a
threshold), and report the smallest counterexample they can find. A mutation
check then shows that realistic bugs in the lending math are caught by the
invariant written for that kind of bug.

The harness is generic. The lending math is the first system under test.

## Interfaces

All four modules are pure ES modules under `tools/intel/finance/`. None imports
anything outside `tools/intel/` (enforced by `tools/intel/isolation.mjs`, which
`scripts/intel-isolation-check.mjs` and the test both run). `mutants.js` uses
`node:` built-ins and is Node-only; the other three have no I/O.

### `prng.js`

| Export | Meaning |
| --- | --- |
| `mulberry32(seed)`, `parseSeed(raw)`, `seeded(suite, defaultSeed, env)` | vendored from `test/lib/seed.mjs` (same API shape) |
| `caseSeed(seed, index)` | the seed of one case, so a case replays without the cases before it |
| `G.int`, `G.bigint`, `G.decimal`, `G.pick`, `G.weighted`, `G.oneOf`, `G.constant`, `G.map`, `G.chain`, `G.array`, `G.record`, `G.permutation` | generators `rnd => value` |
| `formatScaled(n, scale)` | BigInt mantissa and scale to a decimal string |

`G.int`, `G.bigint` and `G.decimal` draw from a boundary set with probability
`EDGE_P` (0.3): `min`, `max`, `min+1`, `max−1`, `0` and `1` when in range, one
step at the minimum and maximum scale, and any `edges` the caller passes (for
example a threshold). `G.decimal` keeps trailing zeros, so `"1.50"` and `"1.5"`
both occur.

### `property.js`

`checkProperty({ name, gen, prop, runs = 200, seed, assume, shrink, examples, maxDiscardRatio = 0.5, maxCases = runs × 10, maxShrinkAttempts = 2000 })`

- `examples` run first (fixture cases), then random cases until `runs` have been tested.
- Conditional invariants: `assume(input) === false`, or the property returning
  `{ discard: true, reason }` after calling the system under test, discards a case.
  Discards are counted per reason. More than `maxDiscardRatio` discards
  (`too_many_discards`) or fewer than `runs` tested cases within `maxCases`
  (`too_few_cases`) is a **failure**.
- A property returns `true` / `{ ok: true }`, `false` / `{ ok: false, reason, detail }`,
  or `{ ok: true, known_divergence: "DIV-NNN", detail }`. A thrown error fails.
  Known divergences are counted and the first input of each is kept in
  `divergence_samples`; they are never silent.
- On failure the input is shrunk greedily (`shrinkValue`): integers and BigInts
  toward 0 by halving steps, decimal strings toward `"0"`, `"1"`, fewer
  fractional digits and a smaller integer part, arrays by dropping elements,
  objects field by field. A candidate is kept only if it still satisfies
  `assume` and still fails.
- Counterexample record: `{ property, seed, case_index, source, input, shrunk, error, shrunk_error, shrink_steps, shrink_exhausted }`.
  `replay({ gen, seed, case_index })` regenerates a random case. BigInts are
  written as `{ "$bigint": "…" }` (`encode` / `decode`).
- Register (`intel.financial-counterexamples/1`): a JSON list of minimal
  counterexamples, each `{ id, property, status, divergence_id, reason, input, … }`.
  `replayRegister` replays every entry: `fixed` must pass (regression case),
  `known_divergence` must still report its `divergence_id` (a clean pass means the
  divergence is resolved and the register must be updated), `open` must still fail.

### `invariants.js`

An invariant is `{ id, area, sut, statement, applicability, units, rounding, fixture, known_divergences, gen(ctx), check(input, sut, ctx) }`.

- **System under test (injected).** `SUT_INTERFACE` is
  `{ positionMeasures, scopeHealth, decimal: { add, sub, mul, div, cmp, round, normalize } }`.
  The test fills it from the real modules (see Provenance).
- **Numerical reference (injected), provisional until DeFiScoring/website#1112.**
  `REFERENCE_INTERFACE` is `{ id, provisional_until, positionTotals, protocolHealth, scopeTotals, scopeOf }`.
  `defaultReference` is a small exact rational oracle over BigInt written for
  this issue. It shares no code with `worker/lib`, but it has not been
  independently qualified: INT-044 (#1112) is to replace it, and
  `validateReference` refuses a reference that does not name #1112 while it is
  provisional.
- **Chain-state fixtures (injected), provisional until DeFiScoring/website#1113.**
  `FIXTURE_INTERFACE` is `{ id, provisional_until, synthetic, legs(), positions() }`.
  Fixture inputs become `examples` for the invariants that declare `fixture`.
  Only a synthetic source exists (in the test); `validateFixtureSource` refuses a
  source that is not marked synthetic or does not name #1113. INT-045 (#1113)
  is to supply admitted chain-state fixtures.
- `runInvariants({ sut, reference, fixtures, seed, runs, only, provenance })`
  validates the three injections and returns the report
  (`intel.financial-invariants.report/1`).

### `mutants.js`

`runMutants({ root, copy, mutants, command, linkNodeModules, tmpdir })`, modelled
on `scripts/score-mutants.mjs` (#592) but with the files, mutants and suite
command injected. A mutant `{ id, area, file, before, after }` replaces text that
must occur exactly once, in a temporary copy outside the checkout. It is
**detected** only by a `FAIL` line whose name starts with `"<area>: "`.
`exitCodeFor` returns 0 (all detected), 1 (a survivor) or 2 (setup error: text
not found once, the unchanged copy fails, the suite stopped without a FAIL
line). The run fails if a source in the checkout changed.

## Provenance

| What | Source | Commit |
| --- | --- | --- |
| Audited base | `main` | `681edb54` |
| System under test: `positionMeasures` | `worker/lib/position-math.js` | `cf14268f` |
| System under test: `scopeHealth` | `worker/lib/loan-health.js` | `d9073157` |
| System under test: decimal arithmetic | `worker/lib/decimal.js` | `45d86367` |
| Vendored PRNG (`mulberry32`, `parseSeed`, `seeded`) | `test/lib/seed.mjs` (#199) | `263ceb53` |
| Mutant runner conventions | `scripts/score-mutants.mjs` (#592) | `156fa6e6` |

The test compares the vendored `mulberry32` with `test/lib/seed.mjs` stream for
stream and fails on drift. Every expected value comes from the reference
computed from the *inputs*, never from the module's own outputs, except where an
invariant is explicitly relational (shock, monotonicity, scaling, permutation).

## Invariants and applicability

Every invariant runs 200 random cases (plus fixture examples) from seed 1114.

| Id | Area | Statement (short) | Applies when | Known divergences |
| --- | --- | --- | --- | --- |
| PM-01 | Shock | HF non-increasing as the collateral shock deepens; relation never improves | outcome `computed`; debt > 0; shocks in [−100%, 0%], collateral only; basis hypothetical | DIV-004 |
| PM-02 | Monotonicity | HF non-decreasing in collateral amount, non-increasing in debt amount | outcome `computed`; debt > 0 before and after; one amount grows | DIV-004 |
| PM-03 | Bounds | 0 ≤ weighted ≤ eligible; threshold in [0, 1]; LTV = D/E; buffer = W − D; HF = W/D; definedness iff denominator > 0 | outcome `computed` | DIV-004 |
| PM-04 | Liquidation boundary | below iff exact W < D, at iff equal, above iff greater; HF < 1 iff below | outcome `computed`; debt > 0 | DIV-004 |
| PM-05 | Scaling | moving decimals between amount and price, trailing zeros, rescaling all prices by 10^m leave ratios, relation and displays unchanged | outcome `computed`; protocol (8-place base) fields excluded under rescaling, by design | DIV-004 |
| PM-06 | Permutation | every aggregate is invariant to leg order | unique leg ids; for non-computed outcomes only the kind is compared | DIV-004, DIV-005 |
| PM-07 | Conservation | W = Σ per-leg weighted = reference; same for eligible and debt; disabled collateral contributes 0 | outcome `computed` | DIV-004 |
| PM-08 | Display rounding | displays are the exact value rounded half even; the relation follows the exact comparison even when HF displays 1.00 | outcome `computed` | DIV-001, DIV-004 |
| PM-09 | Protocol rounding | protocol HF equals the Aave V3 style reference (8-place base truncation, truncated average threshold, half-up percentMul and wadDiv) | outcome `computed`; debt > 0; reference provisional until #1112 | DIV-004 |
| PM-10 | Applicability | a stale or unknown price is never computed through; first offending leg in input order is reported; no measures | at least one stale / unknown / null price | — |
| LH-01 | Liquidation boundary | breached iff exact W < D, at_threshold iff equal, healthy iff greater | values ≤ 18 places; no missing price; debt > 0; no shocks | DIV-002 |
| LH-02 | Rounding direction | rounding is conservative: an exactly breached scope is never reported better | 18-place values, 4-place thresholds (products below one step); collateral and debt shocks | DIV-002, DIV-003 |
| LH-03 | Scope netting | one result per (protocol, account, isolated market); each scope equals itself computed alone; no cross-scope HF | unique claim ids; scope identity from the reference | — |
| LH-04 | Shock | a deeper collateral shock never raises a scope's HF or improves its state | the shocked asset is not held as debt (a shock also moves same-asset debt); no missing price | — |
| LH-05 | Display rounding | 4-place HF and 2-place deficit/buffer within half a step (plus 18-place resolution) of exact; breached ⇒ HF ≤ 1.0000, healthy ⇒ HF ≥ 1.0000 | no missing price; debt > 0 | — |
| LH-06 | Permutation | `scopeHealth` is invariant to position order | unique claim ids (with duplicates the first in input order counts, by design) | — |
| LH-07 | Applicability | missing price or threshold ⇒ scope `unknown`, no HF, every missing input counted; other scopes unaffected | missing = `null`, more than 18 places, or no threshold | — |
| DEC-01 | Decimal rounding | `div(a, b, s)` is a/b rounded half even | b ≠ 0; s in [0, 20] | — |
| DEC-02 | Decimal rounding | `add`, `sub`, `mul` exact; `cmp` is the sign; `round` half even; `normalize` canonical | canonical decimal strings | — |

Where an invariant does **not** hold by design, it is discarded, not passed: the
`unknown_price`, `stale_input`, `invalid_input`, `duplicate_input` and
`no_position` outcomes, zero debt for HF invariants, and loan-health scopes with a
missing price. Discards are counted per reason and printed on an `INFO` line for
each invariant (7–10% for the PM invariants at seed 1114, from the 2% stale and
unknown legs the generator draws on purpose).

## Divergences found in the system under test

These are real behaviours of `worker/lib` at `681edb54`, found by the properties.
**Worker code is not changed by this issue.** Each has a minimal counterexample
in the register, replayed on every run; the invariants report them as known
divergences (counted, sampled) instead of failing, and fail on anything else.

| Id | Module | What | Counterexample | Severity |
| --- | --- | --- | --- | --- |
| DIV-001 | position-math | HF, LTV and threshold displays are double rounded (`div` to 8 places, then half even to 2). Exact HF 0.994999999996 displays `1.00` (correct: `0.99`); 1.014999999996 displays `1.02` (correct: `1.01`). The relation is still decided exactly. | CX-001, CX-002 | display only; a below-threshold HF can display 1.00 |
| DIV-002 | loan-health | 18-place fixed point truncates products and the HF: within that resolution a scope is reported one state worse (e.g. exact HF 1.0000000000000000005 reported `at_threshold`). | CX-006 | conservative, ≤ 1e-18 relative |
| DIV-003 | loan-health | A shocked debt is truncated (rounded down) at 18 places: a scope breached by < 1e-18 USD per shocked debt can be reported `at_threshold`/`healthy`, and a shocked 1e-18 debt becomes `no_debt`. | CX-004, CX-005 | non-conservative direction, ≤ 1e-18 USD |
| DIV-004 | position-math | `positionMeasures` **throws** `RangeError: Division by zero` when debt is positive but its 8-place base value truncates to 0 (total debt < 1e-8), contrary to the module's "nothing divides by zero" contract. | CX-003 | crash on dust debt |
| DIV-005 | position-math | With both a stale and an unknown leg, the outcome kind (`stale_input` or `unknown_price`) depends on leg order. | CX-007 | order dependence of an error outcome |

DIV-004 is the one that warrants a worker fix (a defined outcome for a base debt
of 0). DIV-001 is a display defect. DIV-002, DIV-003 and DIV-005 are precision
or ordering limits that should at least be documented by the module owners.
Fixing any of them belongs to the owners of #791 and #850; when one is fixed the
register replay reports the entry as resolved and it moves to `fixed`.

## Mutation check

17 realistic mutants of the real modules, applied one at a time to a temporary
copy by `runMutants`; the suite is re-run with `--properties-only`. All 17 are
detected in their own area at seed 1114 (and at seeds 2, 77 and 123456). The run
takes about 8 s.

| Id | Area | File | Change | Killed by |
| --- | --- | --- | --- | --- |
| FM01 | Liquidation boundary | loan-health.js | `h < S` → `h <= S` (breached at the boundary) | LH-01 |
| FM02 | Liquidation boundary | position-math.js | `c < 0` → `c <= 0` (below at the boundary) | PM-04 |
| FM03 | Conservation | position-math.js | drop the first debt leg from the debt sum | PM-07 |
| FM04 | Conservation | position-math.js | ignore `collateral_enabled` | PM-07 |
| FM05 | Shock | position-math.js | swap the collateral and debt shock factors | PM-01 |
| FM06 | Shock | loan-health.js | `S + sh` → `S - sh` for collateral | LH-04 |
| FM07 | Scope netting | loan-health.js | isolated markets keyed as one account scope | LH-03 |
| FM08 | Scope netting | loan-health.js | account dropped from the scope key (nets accounts) | LH-03 |
| FM09 | Bounds | position-math.js | threshold divided by 1000, not 10000 | PM-03 |
| FM10 | Rounding direction | loan-health.js | fixed-point `mul` rounds up instead of truncating | LH-02 |
| FM11 | Display rounding | loan-health.js | display truncates instead of half up | LH-05 |
| FM12 | Protocol rounding | position-math.js | `wadDiv` truncates instead of half up | PM-09 |
| FM13 | Permutation | position-math.js | average threshold taken from the first collateral leg | PM-06 |
| FM14 | Scaling | position-math.js | price rounded to 6 places before multiplying | PM-05 |
| FM15 | Applicability | position-math.js | stale prices no longer refused | PM-10 |
| FM16 | Applicability | loan-health.js | a missing debt price no longer makes the scope unknown | LH-07 |
| FM17 | Decimal rounding | decimal.js | half even → half up on ties | DEC-01 |

No mutant targets PM-02 (Monotonicity) alone: every realistic change that breaks
monotonicity found so far also breaks conservation or bounds, and is killed
there. PM-02 stays as an independent statement of the property.

## How to add an invariant

1. Add a spec to `INVARIANTS` in `tools/intel/finance/invariants.js`: a new id
   (`PM-`, `LH-` or `DEC-` and two digits), an `area` from `AREAS` (add one if
   needed), the `statement`, every applicability assumption as a sentence, units
   and rounding, a generator `gen(ctx)` that over-samples the boundary the
   statement is about, and a `check` that computes its expectation from the
   reference and returns pass, fail, discard or a declared known divergence.
2. Mirror the spec in `tools/intel/contracts/financial-invariants.v1.json` (the
   test compares the two field by field).
3. Add a row to the table above and, if it targets a new kind of bug, a mutant
   whose `area` is the new invariant's area. Run the full test and confirm the
   mutant is detected and nothing else regresses.
4. If the property finds a real divergence: do not change the generator to
   avoid it. Add it to `DIVERGENCES`, have `check` recognise exactly that case,
   add the shrunk counterexample to the register as `known_divergence`, and
   report it to the module owner.

## Failure modes of the harness

- **False confidence from discards.** A conditional invariant can pass because
  almost nothing satisfied its condition. The harness fails above 50% discards
  or when `runs` applicable cases are not reached, and prints the discard ratio
  and reasons per invariant.
- **Generator bias.** Random decimals rarely land on a rounding midpoint, a
  threshold or a scale edge. The generators over-sample boundary values and the
  position generators add debt exactly at, one step above or one step below
  weighted collateral; even so, DIV-001 was not hit by random cases at seed 1114
  and is covered by a fixture example and the register. Bugs that need a
  specific multi-leg structure may still be missed.
- **Shrinking limits.** Shrinking is greedy and local, bounded at 2000 attempts
  (`shrink_exhausted` says when the bound was hit). The shrunk input is small,
  not necessarily minimal, and may fail for a different reason than the
  original (`shrunk_error` is recorded separately).
- **Floating point.** None. All arithmetic in the harness and the reference is
  BigInt or exact decimal strings; the only floats are PRNG draws and permutation
  sort keys, which never enter a financial value.
- **Reference shares assumptions.** The reference was written from the module
  documentation for this issue. It catches implementation errors, not a wrong
  specification. Qualification against independent references is #1112.

## Limitations and what is provisional

- **Provisional until DeFiScoring/website#1112:** `defaultReference` (exact
  rational and Aave V3 style protocol rounding). PM-09 in particular checks the
  module against a re-statement of the same rounding rules, not against the
  protocol contracts.
- **Provisional until DeFiScoring/website#1113:** the fixture source. All
  fixtures are synthetic; no chain state, protocol deployment or customer data
  is read.
- Only `worker/lib/position-math.js`, `worker/lib/loan-health.js` and
  `worker/lib/decimal.js` are covered. Score, alert and freshness logic are
  covered by `scripts/score-mutants.mjs`, not here.
- 200 cases per invariant at one seed is evidence, not proof; other seeds were
  run by hand (see Mutation check) but are not part of the default run.
- The suite is registered as a deferred entry in `test/manifest.json` (owner
  #1114); it is not wired into `test/run.mjs` by this change.
