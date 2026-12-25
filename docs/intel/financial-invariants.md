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
check then applies a fixed list of 65 mutants (17 written with the suite, 48
from the later checks listed below) and shows that each one is detected by an invariant
in its own area. That is evidence about these 65 changes only: it does not show
that every realistic bug in the lending math would be caught. The review of the
first version found 11 mutants that survived it; the invariants added since are
listed below.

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

`checkProperty({ name, gen, prop, runs = 200, seed, assume, shrink, examples, maxDiscardRatio = 0.5, maxCases = runs × 10, maxShrinkAttempts = 2000, maxExampleDiscardRatio = maxDiscardRatio, discardBudgets = {} })`

- `examples` run first (fixture cases), then random cases until `runs` have
  been tested. Example discards are counted apart (`examples_discarded`,
  `example_discard_reasons`); more than `maxExampleDiscardRatio` of them is a
  failure (`too_many_example_discards`), so a fixture set that never applies
  cannot pass silently.
- Conditional invariants: `assume(input) === false`, or the property returning
  `{ discard: true, reason }` after calling the system under test, discards a case.
  Discards are counted per reason. More than `maxDiscardRatio` discards
  (`too_many_discards`), a reason over its `discardBudgets` share
  (`discard_budget_exceeded`: the count is above the share *and* would occur
  with probability below 0.001 if the reason's true rate were the share, so a
  small run is not failed by chance), or fewer than `runs` tested cases within
  `maxCases` (`too_few_cases`) is a **failure**.
- A property returns `true` / `{ ok: true, tags? }`, `false` / `{ ok: false, reason, detail }`,
  or `{ ok: true, known_divergence: "DIV-NNN", detail }`. A thrown error fails.
  Known divergences are counted and the first input of each is kept in
  `divergence_samples`; they are never silent. Tags (for example
  `relation:at`, `state:at_threshold`) are counted in `report.tags`, so a run
  shows which boundaries it reached.
- On failure the input is shrunk greedily (`shrinkValue`): integers and BigInts
  toward 0 by halving steps, decimal strings toward `"0"`, `"1"`, fewer
  fractional digits and a smaller integer part, arrays by dropping elements,
  objects field by field. A candidate is kept only if it still satisfies
  `assume` and still fails.
- Counterexample record: `{ property, seed, case_index, source, input, shrunk, error, shrunk_error, shrink_steps, shrink_exhausted }`,
  `source` one of `SOURCES` (`random`, `example`). `replay({ gen, seed, case_index })`
  regenerates a random case.
- Encoding (`encode` / `decode`): BigInt as `{ "$bigint": "…" }`; `-0`, `NaN`
  and `±Infinity` as `{ "$num": "…" }`; any object key that starts with `$` is
  escaped with one more `$`, so a user object can never decode as a tag.
  Limitation: `undefined` values, functions, symbols, Maps, Sets, Dates and
  prototypes are not preserved (generated inputs use none of them).
- Register (`intel.financial-counterexamples/1`): a JSON list of minimal
  counterexamples, each `{ id, property, status, divergence_id, reason, input, … }`.
  `replayRegister` replays every entry: `fixed` must pass (regression case),
  `known_divergence` must still report its `divergence_id` (a clean pass means the
  divergence is resolved and the register must be updated), `open` must still fail.
  `validateRegister(reg, catalogue)` refuses a property outside the catalogue,
  an undocumented `divergence_id` or one the property does not declare, a
  `divergence_id` on a `fixed` or `open` entry, an unknown `source`, and a
  `seed` / `case_index` that is not a non-negative integer.
  `invariants.js` exports `validateRegisterEntries(reg)`, which passes this
  catalogue.

### `invariants.js`

An invariant is `{ id, area, sut, statement, applicability, units, rounding, fixture, known_divergences, examples?, gen(ctx), check(input, sut, ctx) }`.

- **System under test (injected).** `SUT_INTERFACE` is
  `{ positionMeasures, scopeHealth, decimal: { add, sub, mul, div, cmp, round, normalize } }`.
  The test fills it from the real modules (see Provenance). `portfolioLoans`,
  `exposureBy` and `project` in `loan-health.js` (portfolio ranking, the
  suppressed cross-scope health factor and projections) are **not** in the
  interface and are not covered; `test/loan-health.mjs` covers them by example.
- **Numerical reference (injected), provisional until DeFiScoring/website#1112.**
  `REFERENCE_INTERFACE` is `{ id, provisional_until, positionTotals, protocolHealth, scopeTotals, scopeOf }`.
  `defaultReference` is a small exact rational oracle over BigInt written for
  this issue. It shares no code with `worker/lib`, but it has not been
  independently qualified: INT-044 (#1112) is to replace it, and
  `validateReference` refuses a reference that does not name #1112 while it is
  provisional.
- **Expected outcomes.** `expectedOutcome(args)` restates `positionMeasures`'
  documented input rules independently: basis; any shock on an observed basis
  (a shock is any provided value, `0` included); the `lt_bps` override in
  [0, 10000]; then each leg in order (duplicate id, side and non-negative
  amount, unknown price, stale price, positive price, collateral threshold in
  [0, 10000]); no legs; shock factors below zero. Every position-math
  invariant uses it: a non-computed result is discarded only when
  `expectedOutcome` agrees the input is not valid; a valid input that comes
  back not computed **fails**.
- **Chain-state fixtures (injected), provisional until DeFiScoring/website#1113.**
  `FIXTURE_INTERFACE` is `{ id, provisional_until, synthetic, legs(), positions() }`.
  Fixture inputs become `examples` for the invariants that declare `fixture`.
  Only a synthetic source exists (in the test); `validateFixtureSource` refuses a
  source that is not marked synthetic or does not name #1113. INT-045 (#1113)
  is to supply admitted chain-state fixtures. Some invariants also carry their
  own `examples` (PM-11: the #791 table).
- Generators: `legsGen`, `positionGen` (boundary modes `at` / one step
  `above` / `below`, optionally under `shocksGen()` shocks), `shocksGen`,
  `pctGen`, `scopesGen` (`free` or `boundary`, collateral and debt shocks,
  18-place `subUlp` values, `small` values below 1 with at most 14 places),
  `mirrorGen` (one exactly healthy scope whose only rounding is a tiny debt shock).
- `runInvariants({ sut, reference, fixtures, seed, runs, only, provenance })`
  validates the three injections and returns the report
  (`intel.financial-invariants.report/1`).

### `mutants.js`

`runMutants({ root, copy, mutants, command, linkNodeModules, tmpdir })`, modelled
on `scripts/score-mutants.mjs` (#592) but with the files, mutants and suite
command injected. A mutant `{ id, area, file, before, after }` replaces text that
must occur exactly once, in a temporary copy outside the checkout; `after` may be
empty (a deletion mutant). It is **detected** only by a `FAIL` line whose name
starts with `"<area>: "`. `exitCodeFor` returns 0 (all detected), 1 (a survivor)
or 2 (setup error: text not found once, the unchanged copy fails, the suite
stopped without a FAIL line). Every file under the copied paths in the real
checkout is hashed before and after (`snapshot`); any write, creation or removal
there fails the run. With `command.areaEnv`, a mutant's child is told its area, so
that the suite runs only the checks that can count for it; the unchanged copy
always runs in full.

## Provenance

| What | Source | Commit |
| --- | --- | --- |
| Audited base | `main` | `681edb54` |
| System under test: `positionMeasures` | `worker/lib/position-math.js` | `cf14268f` |
| System under test: `scopeHealth` | `worker/lib/loan-health.js` | `d9073157` |
| System under test: decimal arithmetic | `worker/lib/decimal.js` | `45d86367` |
| Vendored PRNG (`mulberry32`, `parseSeed`, `seeded`) | `test/lib/seed.mjs` (#199) | `263ceb53` |
| Mutant runner conventions | `scripts/score-mutants.mjs` (#592) | `156fa6e6` |
| Reviewer mutants R01–R31 | independent review of `e554e5f4` | — |

The test compares the vendored `mulberry32` with `test/lib/seed.mjs` stream for
stream and fails on drift.

Where expected values come from:

- **From the reference, computed from the inputs:** PM-03 (totals and ratios),
  PM-04, PM-07, PM-08, PM-09, PM-11, LH-01, LH-02, LH-04 (shocked totals),
  LH-05, LH-07, DEC-01, DEC-02.
- **From the input domain alone** (what must be refused): LH-09, DEC-03.
- **From `expectedOutcome`, computed from the inputs:** PM-10, PM-13, and the
  applicability gate of every position-math invariant.
- **Relational: the module compared with itself on related inputs** (so a bug
  that shifts both sides equally is not seen there): PM-01, PM-02 and PM-12
  (monotonicity), PM-05 (scaling), PM-06 and LH-06 (permutation), LH-03 (each
  scope against itself computed alone, with only the scope count from the
  reference), LH-04 (monotonicity part), LH-08 (with and without duplicates),
  PM-14 (with and without the flag) and LH-10 (one row or two).

## Invariants and applicability

Every invariant runs 200 random cases (plus examples) from seed 1114.

| Id | Area | Statement (short) | Applies when | Known divergences |
| --- | --- | --- | --- | --- |
| PM-01 | Shock | HF non-increasing as the collateral shock deepens; relation never improves | outcome `computed`; debt > 0; shocks in [−100%, 0%], collateral only; basis hypothetical | none |
| PM-02 | Monotonicity | HF non-decreasing in collateral amount, non-increasing in debt amount | outcome `computed`; debt > 0 before and after; one amount grows | none |
| PM-03 | Bounds | 0 ≤ weighted ≤ eligible; threshold in [0, 1]; LTV = D/E; buffer = W − D; HF = W/D; definedness iff denominator > 0 | outcome `computed` (a valid input, including amount 0 and threshold 10000, must be computed) | none |
| PM-04 | Liquidation boundary | below iff exact W < D, at iff equal, above iff greater; HF < 1 iff below | outcome `computed`; debt > 0 | none |
| PM-05 | Scaling | moving decimals between amount and price, trailing zeros, rescaling all prices by 10^m leave ratios, relation and displays unchanged | outcome `computed`; protocol (8-place base) fields excluded under rescaling, by design | none |
| PM-06 | Permutation | every aggregate is invariant to leg order | unique leg ids; for non-computed outcomes only the kind is compared | DIV-005 |
| PM-07 | Conservation | W = Σ per-leg weighted = reference; same for eligible and debt; disabled collateral contributes 0 | outcome `computed` | none |
| PM-08 | Display rounding | displays are the exact value rounded half even, except DIV-001; the relation follows the exact comparison even when HF displays 1.00 | outcome `computed` | DIV-001 |
| PM-09 | Protocol rounding | protocol HF equals the Aave V3 style reference (8-place base truncation, truncated average threshold, half-up percentMul and wadDiv) | outcome `computed`; debt > 0; reference provisional until #1112 | none |
| PM-10 | Applicability | a stale or unknown price is never computed through; first offending leg in input order is reported; no measures | at least one stale / unknown / null price | — |
| PM-11 | Shock | under collateral, debt and threshold shocks, every leg value, eligibility and weight, W, E, D, exact HF and protocol HF equal the reference; a −100% shock is valid | basis hypothetical; valid observed legs; collateral_pct in [−100, 50], debt_pct in [−50, 100], lt_bps in [0, 10000]; #791 table as examples | none |
| PM-12 | Shock | HF non-increasing as the debt shock rises, non-decreasing as the threshold override rises | outcome `computed`; debt > 0; one shock varied at a time | none |
| PM-13 | Applicability | the outcome is `expectedOutcome`'s: valid inputs computed; duplicate id, empty, shock on observed basis, unknown basis, threshold out of range, negative amount, price not positive, unknown price status, shock below −100%, override out of range refused with their own outcome, reason or leg | observed legs; one rule broken per case, from a fixed list of kinds | none |
| PM-14 | Bounds | debt counts in full: `collateral_enabled: false` on a debt leg changes nothing | outcome `computed`; debt > 0 | none |
| LH-01 | Liquidation boundary | breached iff exact W < D, at_threshold iff equal, healthy iff greater | values ≤ 18 places (a quarter below 1 with ≤ 14 places, so nothing truncates and D < 1); no missing price; debt > 0; no shocks | DIV-002 |
| LH-02 | Rounding direction | rounding is conservative except DIV-003: an exactly breached scope is never reported better; a worse state only within DIV-002 | 18-place values, 4-place thresholds (products below one step), collateral and debt shocks; a quarter of cases are `mirrorGen` scopes | DIV-002, DIV-003 |
| LH-03 | Scope netting | one result per (protocol, account, isolated market); each scope equals itself computed alone; no cross-scope field | unique claim ids; scope identity from the reference | — |
| LH-04 | Shock | a deeper collateral shock never raises a scope's HF or improves its state; under any shock, gross, weighted and debt totals are the reference's to the cent | the deepened asset is not held as debt; collateral and debt shocks; no missing price | — |
| LH-05 | Display rounding | 4-place HF and 2-place deficit/buffer within half a step (plus 18-place resolution) of exact; breached ⇒ HF ≤ 1.0000, healthy ⇒ HF ≥ 1.0000; a deficit only when breached, a buffer only when at_threshold or healthy | no missing price; debt > 0; half the cases on the boundary | — |
| LH-06 | Permutation | `scopeHealth` is invariant to position order | unique claim ids (LH-08 covers repeated ids) | — |
| LH-07 | Applicability | missing price or threshold ⇒ scope `unknown`, no HF, every missing input counted; other scopes unaffected | missing = `null`, more than 18 places, or no threshold | — |
| LH-08 | Scope netting | rows with one claim id that agree count once, in any order, and are listed in `duplicate_claims`; when they disagree, every scope they name is `unknown` and the id is in `conflicting_claims`; other scopes are unchanged | copies placed at random among the originals, sometimes with another scope or value | — |
| LH-09 | Applicability | a negative value, a threshold outside [0, 1] or a shock below −100% ⇒ scope `unknown`, no HF, deficit or buffer, counted as missing, nothing added to the known totals; other scopes unaffected | one position, or one asset's shock, out of domain; 0, 1 and −100% are in domain | — |
| LH-10 | Shock | a claim reported under several assets takes the worst shock named (lowest for collateral, highest for debt), in either order; a differing threshold is a dispute | one claim repeated under a second asset | — |
| DEC-01 | Decimal rounding | `div(a, b, s)` is a/b rounded half even | b ≠ 0; s in [0, 20] | — |
| DEC-02 | Decimal rounding | `add`, `sub`, `mul` exact; `cmp` is the sign; `round` half even; `normalize` canonical | canonical decimal strings | — |
| DEC-03 | Decimal rounding | division by zero throws `RangeError`, however zero is written | b ∈ {0, 0.0, 0.000, −0} | — |

Where an invariant does **not** hold by design, it is discarded, not passed: the
`unknown_price`, `stale_input`, `invalid_input`, `duplicate_input` and
`no_position` outcomes (only when `expectedOutcome` agrees), zero debt for HF
invariants, and loan-health scopes with a missing price. Discards are counted per
reason and printed on an `INFO` line for each invariant (7–9% for the PM
invariants at seed 1114, from the 2% stale and unknown legs the generator draws
on purpose). Position-math invariants also have per-reason budgets: stale and
unknown discards above 10% each, or zero-debt discards above 20%, fail the run.

The `INFO` line also prints the boundary hits. The full run checks that PM-01,
PM-02 and PM-04 reach HF exactly 1 and both sides of it, that PM-11 covers each
shock alone and all three together, that PM-13 produces every outcome kind,
that LH-01 reaches breached, at_threshold and healthy exactly, that LH-02
reaches breached and healthy exactly, and that LH-04 sees a strict decrease.

## Divergences found in the system under test

These are real behaviours of `worker/lib` at `681edb54`, found by the properties.
Worker code was not changed by INT-046. Each has a minimal counterexample
in the register, replayed on every run; the invariants report them as known
divergences (counted, sampled) instead of failing, and fail on anything else.
Each divergence is matched narrowly (for example DIV-005 only when each order
reports the first stale-or-unknown leg of its own order; DIV-002 only within the
collateral truncation and HF resolution, never for debt truncation).

| Id | Module | What | Counterexample | Severity |
| --- | --- | --- | --- | --- |
| DIV-001 | position-math | HF, LTV and threshold displays are double rounded (`div` to 8 places, then half even to 2). Exact HF 0.994999999996 displays `1.00` (correct: `0.99`); 1.014999999996 displays `1.02` (correct: `1.01`). The relation is still decided exactly. | CX-001, CX-002 | display only; a below-threshold HF can display 1.00 |
| DIV-002 | loan-health | 18-place fixed point truncates collateral products: within that resolution a scope is reported one state worse (e.g. collateral 1.000000000000000001 at threshold 0.5 against debt 0.5 is reported `at_threshold`). Since #850 the state no longer reads the truncated HF; CX-006 (exact HF 1.0000000000000000005) is now a fixed regression case. | CX-015 | conservative, ≤ 1e-18 relative |
| DIV-003 | loan-health | A shocked debt is truncated (rounded down) at 18 places: a scope breached by < 1e-18 USD per shocked debt can be reported `at_threshold`/`healthy`, and a shocked 1e-18 debt becomes `no_debt`. | CX-004, CX-005 | non-conservative direction, ≤ 1e-18 USD |
| DIV-005 | position-math | With both a stale and an unknown leg, the outcome kind (`stale_input` or `unknown_price`) depends on leg order. | CX-007 | order dependence of an error outcome |

DIV-004 (dust debt divided by zero), DIV-006 (a threshold override of 0 was not
seen as a shock) and DIV-007 (the override was not validated) are fixed in
`worker/lib/position-math.js`. CX-003 and CX-010 to CX-014 are now regression
cases, and their ids are not reused. A debt below one base unit has a null
protocol HF with `protocol_reason: "debt_below_base_unit"`. DIV-001
is a display defect. DIV-002, DIV-003 and DIV-005 are precision or ordering
limits that should at least be documented by the module owners. Fixing any of
them belongs to the owners of #791 and #850; when one is fixed the register
replay reports the entry as resolved and it moves to `fixed`.

## Mutation check

65 mutants of the real modules, each applied alone to a temporary copy by
`runMutants`; the suite is re-run with `--properties-only`. All 58 are detected
in their own area at seed 1114 (the first 48 also at 2, 77 and 123456). The run takes about 30 s.

Suite mutants:

| Id | Area | File | Change | Killed by (own area) |
| --- | --- | --- | --- | --- |
| FM01 | Liquidation boundary | loan-health.js | `h < S` → `h <= S` (breached at the boundary) | LH-01 |
| FM02 | Liquidation boundary | position-math.js | `c < 0` → `c <= 0` (below at the boundary) | PM-04 |
| FM03 | Conservation | position-math.js | drop the first debt leg from the debt sum | PM-07 |
| FM04 | Conservation | position-math.js | ignore `collateral_enabled` | PM-07 |
| FM05 | Shock | position-math.js | swap the collateral and debt shock factors | PM-01, PM-11, PM-12 |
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
| FM17 | Decimal rounding | decimal.js | half even → half up on ties | DEC-01, DEC-02 |

Reviewer mutants (independent review of `e554e5f4`; R01–R07, R14, R17, R18,
R23, R27, R28, R30 and R31 survived that version):

| Id | Area | File | Change | Killed by (own area) |
| --- | --- | --- | --- | --- |
| R01 | Shock | position-math.js | collateral shock divided by 1000 | PM-11 |
| R02 | Shock | position-math.js | collateral shock factor rounded to 2 places | PM-11 |
| R03 | Applicability | position-math.js | shocks refused on historical, not observed, basis | PM-13 |
| R04 | Shock | position-math.js | leg threshold preferred over the override | PM-11 |
| R05 | Shock | position-math.js | a −100% shock refused | PM-01, PM-11 |
| R06 | Bounds | position-math.js | threshold 10000 refused | PM-03 |
| R07 | Bounds | position-math.js | amount 0 refused | PM-03 |
| R08 | Protocol rounding | position-math.js | percentMul truncates | PM-09 |
| R09 | Protocol rounding | position-math.js | average threshold rounded up | PM-09 |
| R10 | Display rounding | position-math.js | HF display from 3 places | PM-08 |
| R11 | Display rounding | position-math.js | threshold display from 5 places | PM-08 |
| R12 | Liquidation boundary | position-math.js | relation from 8-place rounded values | PM-04 |
| R13 | Scaling | position-math.js | ratios not reduced | PM-05 |
| R14 | Scope netting | loan-health.js | duplicate claims counted again | LH-08 |
| R14b | Scope netting | loan-health.js | a disputed claim keeps its values | LH-08 |
| R14c | Scope netting | loan-health.js | the first of two disagreeing rows wins | LH-08 |
| R15 | Liquidation boundary | loan-health.js | HF division rounds half up | LH-01 |
| R16 | Rounding direction | loan-health.js | debt truncated to 17 places | LH-02 |
| R17 | Shock | loan-health.js | weighted collateral from the unshocked value | LH-04 |
| R18 | Display rounding | loan-health.js | at_threshold shows a deficit, not a buffer | LH-05 |
| R19 | Applicability | loan-health.js | 19-place values accepted | LH-07 |
| R20 | Decimal rounding | decimal.js | negative ties rounded toward +∞ | DEC-01, DEC-02 |
| R21 | Decimal rounding | decimal.js | half even parity inverted | DEC-01, DEC-02 |
| R22 | Decimal rounding | decimal.js | division sign fix removed | DEC-01 |
| R23 | Shock | loan-health.js | debt shock halved | LH-04 |
| R24 | Display rounding | position-math.js | `fixed` truncates the last place | PM-08 |
| R25 | Rounding direction | loan-health.js | shocked debt lowered by one step | LH-02 |
| R26 | Rounding direction | loan-health.js | shocked collateral rounded up | LH-02 |
| R27 | Shock | position-math.js | debt shock sign inverted | PM-11, PM-12 |
| R28 | Shock | position-math.js | debt shock dropped | PM-11 |
| R29 | Rounding direction | loan-health.js | shocked debt rounded up | LH-02 |
| R30 | Shock | position-math.js | no shock applied | PM-11 |
| R31 | Shock | loan-health.js | collateral shock ignored | LH-04 |

Second independent check (2026-12-22). A separate session wrote 33 mutants
without reference to the lists above. Two do not change behaviour. Of the other
31, 25 were detected and these six survived; PM-13's zero price, LH-09 and
DEC-03 were added for them:

| Id | Area | File | Change | Killed by (own area) |
| --- | --- | --- | --- | --- |
| V01 | Applicability | position-math.js | a price of 0 accepted | PM-13 |
| V02 | Applicability | loan-health.js | thresholds up to 2 accepted | LH-09 |
| V03 | Applicability | loan-health.js | a collateral shock below −100% accepted | LH-09 |
| V04 | Applicability | loan-health.js | a negative debt value accepted | LH-09 |
| V05 | Applicability | loan-health.js | a negative collateral value accepted | LH-09 |
| V06 | Decimal rounding | decimal.js | division by zero returns 0 | DEC-03 |

Third check (2026-12-23). Disabling each line of LH-09 in turn showed that no
mutant depended on three of its checks. These four do:

| Id | Area | File | Change | Killed by (own area) |
| --- | --- | --- | --- | --- |
| W01 | Applicability | loan-health.js | a threshold of exactly 1 refused | LH-07, LH-09 |
| W02 | Applicability | loan-health.js | a collateral shock of exactly −100% refused | LH-09 |
| W03 | Applicability | loan-health.js | collateral with a threshold above 1 added to the known total | LH-09 |
| W04 | Applicability | loan-health.js | a threshold above 1 counted as two missing inputs | LH-09 |

Fourth check (2026-12-25). A review session wrote a list of mutants of
position-math, loan-health and decimal. These five survived; PM-14, LH-10 and the unknown price
status in PM-13 were added for them:

| Id | Area | File | Change | Killed by (own area) |
| --- | --- | --- | --- | --- |
| X01 | Bounds | position-math.js | debt left out when the leg has `collateral_enabled: false` | PM-14 |
| X02 | Shock | loan-health.js | the first of two shocks is taken, not the worst | LH-10 |
| X03 | Shock | loan-health.js | the lowest shock is taken for debt | LH-10 |
| X04 | Shock | loan-health.js | two thresholds for one claim are not a dispute | LH-10 |
| X05 | Applicability | position-math.js | an unknown price status is computed through | PM-13 |

No mutant targets PM-02 (Monotonicity) alone: every change that breaks
monotonicity in this list also breaks conservation, bounds or a shock
invariant, and is killed there. PM-02 stays as an independent statement of the
property.

## How to add an invariant

1. Add a spec to `INVARIANTS` in `tools/intel/finance/invariants.js`: a new id
   (`PM-`, `LH-` or `DEC-` and two digits), an `area` from `AREAS` (add one if
   needed), the `statement`, every applicability assumption as a sentence, units
   and rounding, a generator `gen(ctx)` that over-samples the boundary the
   statement is about, and a `check` that computes its expectation from the
   reference and returns pass (with tags for the boundaries reached), fail,
   discard or a declared known divergence.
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
  almost nothing satisfied its condition. The harness fails above 50% discards,
  above a per-reason budget, when `runs` applicable cases are not reached, or
  when most fixture examples are discarded, and prints the discard ratio and
  reasons per invariant. A non-computed outcome is discarded only when the
  independent `expectedOutcome` agrees it should not be computed.
- **Generator bias.** Random decimals rarely land on a rounding midpoint, a
  threshold or a scale edge. The generators over-sample boundary values and the
  position generators add debt exactly at, one step above or one step below
  weighted collateral; the boundary-hit counts make the reach visible. Even so,
  DIV-001 was not hit by random cases at seed 1114 and is covered by a fixture
  example and the register. Bugs that need a specific multi-leg structure may
  still be missed.
- **Shrinking limits.** Shrinking is greedy and local, bounded at 2000 attempts
  (`shrink_exhausted` says when the bound was hit). The shrunk input is small,
  not necessarily minimal, and may fail for a different reason than the
  original (`shrunk_error` is recorded separately).
- **Floating point.** None. All arithmetic in the harness and the reference is
  BigInt or exact decimal strings; the only floats are PRNG draws and permutation
  sort keys, which never enter a financial value.
- **Reference shares assumptions.** The reference and `expectedOutcome` were
  written from the module documentation for this issue. They catch
  implementation errors, not a wrong specification. Qualification against
  independent references is #1112.
- **Relational invariants** compare the module with itself and miss bugs that
  move both sides equally; see Provenance for which invariants are relational.

## Limitations and what is provisional

- **Provisional until DeFiScoring/website#1112:** `defaultReference` (exact
  rational and Aave V3 style protocol rounding). PM-09 and PM-11's protocol
  check compare the module against a re-statement of the same rounding rules,
  not against the protocol contracts.
- **Provisional until DeFiScoring/website#1113:** the fixture source. All
  fixtures are synthetic; no chain state, protocol deployment or customer data
  is read.
- Only `positionMeasures`, `scopeHealth` and `worker/lib/decimal.js` are
  covered. `portfolioLoans`, `exposureBy` and `project` are excluded (see
  Interfaces). Score, alert and freshness logic are covered by
  `scripts/score-mutants.mjs`, not here.
- Shock values themselves (non-decimal percentages, percentages with more than
  16 places) are outside the generated domain; the `lt_bps` override range is
  covered by PM-13.
- 200 cases per invariant at one seed is evidence, not proof; seeds 1, 2, 3, 7,
  42, 77, 99, 1000, 65535, 123456 and 4294967295 were also run by hand, but they
  are not part of the default run.
- The suite is registered as a deferred entry in `test/manifest.json` (owner
  #1114); it is not wired into `test/run.mjs` by this change.
