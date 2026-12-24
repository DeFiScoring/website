# Exit depth, operational delays and overlapping claims (Assurance X5, #825)

Module `worker/lib/risk/exit-depth.js` (`exit-depth/3`); test `test/risk-exit-depth.mjs`. Fixtures only.

- `executableSize(pool, s)` is the exact largest input whose average price stays within slippage `s` of mid on a constant-product pool with fee f. It is 0 when the fee exceeds `s`.
- `exitBuckets` splits an exit into **executable** (observable pool depth), **conditional** (unconfirmed solver quotes; disputed quotes are not used) and **unresolved**. Units are underlying token units.
- `competingExits` makes simultaneous exits share depth and quotes in a given order. The aggregate never exceeds the remaining executable depth or unambiguous quote capacity, and unresolved claims are kept. Equivalent quote observations with the same ID, amount and state enter once; incompatible size or state observations for one ID are marked `conflicting_quote`, consume zero capacity and remain unresolved. All quote amounts must be nonnegative, in the same underlying unit, and have stable IDs. `shareCapacity` does the same for one facility.
- `completionAt` covers keeper outage, liveness delay, stale oracle, protocol pause, conversion cap and a disputed quote. Without a confirmation by the deadline the state is `unconfirmed` and nothing is usable.
- `l2Timing` is `unavailable` without documented bounds and a source; otherwise it is `conditional_research`. There is never an enrollment or an inferred remote receipt.
- `usableByHorizon` reports usable cash per horizon with and without optional liquidity. The conditional part is labelled separately.
- **DS-18 fixture.** The original DS-18 source is not in this repository. The fixture reproduces the stated 42 / 52 / 6 buckets for 100 units as follows: a 2,058/2,058 pool with no fee at a 2% slippage limit gives 42 executable units, one solver quote gives 52 conditional units, and 6 units have no route. The owner should confirm that these are the original bucket definitions.

## Refusals and boundaries (version 3)

| Case | Answer |
| --- | --- |
| A claim or exit that is negative, unreadable or listed with two amounts | Takes nothing. Its open amount is `null`, with `state` `invalid_amount` or `conflicting_claim` |
| A claim, exit or leg listed twice with the same terms | Counted once |
| A negative or unreadable quote | `invalid_quote`, not used |
| Negative pool, slippage, delay or used depth; slippage of 1 or more | An error that names the field |
| Confirmation exactly at the deadline | `confirmed` |
| Confirmation after the deadline | `confirmed_late`: a missed deadline, nothing usable in time |
| Confirmation dated before the start | `unconfirmed` |
| Leg with no known time | Usable at no horizon, reported in `untimed` |
| L2 bounds that are crossed or negative | `unavailable` |

`completionAt` also returns `unresolved_at_deadline`, so a conversion cap shows what is still owed.

`assumptionsGrid(base, axes, horizons)` is the assumptions grid: one row per combination of slippage limit, pool fee, keeper outage, liveness delay, stale oracle, pause and conversion cap. Each row gives usable cash at each horizon, with and without optional liquidity, and accounts for the whole amount. `missing_evidence` lists what no fixture supplies. The published example is in `docs/validation/risk/X5-X7-825-827-boundaries-s07.md`.

`scripts/oracle/exit_mandate_oracle.py` is a separate Python implementation. It finds depth by bisection on the trade itself and serves exits one unit at a time. Its 60 artificial cases are frozen in `test/fixtures/risk-exit-mandate-oracle.json`.
