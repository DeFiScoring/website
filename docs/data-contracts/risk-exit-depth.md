# Exit depth, operational delays and overlapping claims (Assurance X5, #825)

Module `worker/lib/risk/exit-depth.js` (`exit-depth/2`); test `test/risk-exit-depth.mjs`. Fixtures only.

- `executableSize(pool, s)` is the exact largest input whose average price stays within slippage `s` of mid on a constant-product pool with fee f. It is 0 when the fee exceeds `s`.
- `exitBuckets` splits an exit into **executable** (observable pool depth), **conditional** (unconfirmed solver quotes; disputed quotes are not used) and **unresolved**. Units are underlying token units.
- `competingExits` makes simultaneous exits share depth and quotes in a given order. The aggregate never exceeds the remaining executable depth or unambiguous quote capacity, and unresolved claims are kept. Equivalent quote observations with the same ID, amount and state enter once; incompatible size or state observations for one ID are marked `conflicting_quote`, consume zero capacity and remain unresolved. All quote amounts must be nonnegative, in the same underlying unit, and have stable IDs. `shareCapacity` does the same for one facility.
- `completionAt` covers keeper outage, liveness delay, stale oracle, protocol pause, conversion cap and a disputed quote. Without a confirmation by the deadline the state is `unconfirmed` and nothing is usable.
- `l2Timing` is `unavailable` without documented bounds and a source; otherwise it is `conditional_research`. There is never an enrollment or an inferred remote receipt.
- `usableByHorizon` reports usable cash per horizon with and without optional liquidity. The conditional part is labelled separately.
- **DS-18 fixture.** The original DS-18 source is not in this repository. The fixture reproduces the stated 42 / 52 / 6 buckets for 100 units as follows: a 2,058/2,058 pool with no fee at a 2% slippage limit gives 42 executable units, one solver quote gives 52 conditional units, and 6 units have no route. The owner should confirm that these are the original bucket definitions.
