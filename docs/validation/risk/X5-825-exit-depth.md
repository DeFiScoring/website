# X5-825: #825 exit depth and operational delays, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-exit-depth.mjs`

## Observed
```
PASS  isolated small trade executes close to mid (≥ 99.6%)
PASS  thin-depth reversal: a large trade gets far worse than mid (< 70%)
PASS  at the executable size the average price is exactly at the slippage limit
PASS  a fee above the slippage limit leaves no executable size
PASS  DS-18: 100 units → 42 executable, 52 conditional, 6 unresolved (underlying token units)
PASS  the conditional quote is never confirmed
PASS  two simultaneous exits never consume more than the executable depth (42) or quote (52)
PASS  every unresolved claim is retained (A 6, B 100)
PASS  ordering changes who gets depth: B first takes 30, leaving A 12 executable and 52 conditional, 36 unresolved
PASS  shared capacity: two 80-unit claims on 100 fill 100 combined, 60 unresolved
PASS  a disputed quote is not used: 42 executable, 58 unresolved
PASS  normal completion confirmed before the deadline
PASS  keeper outage → unconfirmed, missed cash deadline
PASS  liveness delay → missed deadline, nothing usable
PASS  disputed quote → unconfirmed
PASS  stale oracle blocks
PASS  protocol pause blocks
PASS  conversion cap limits usable amount to 30
PASS  uncertain completion (no confirmation) stays unconfirmed even if the ETA is early
PASS  L2 timing without a documented source is unavailable; never enrolled, no inferred remote receipt
PASS  with documented bounds it is conditional research only
PASS  usable cash by horizon without optional liquidity: 10, 52, 52, 52
PASS  with optional liquidity the conditional part is labelled, never merged
PASS  assumptions grid fields published

24/24 passed
```

## Limitations
- No market evidence is admitted, so every depth here is a fixture. The DS-18 bucket definitions are reconstructed (see the contract) and await owner confirmation. L2 timing has no production enrollment.

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Unverified.**
  - The DS-18 bucket definitions (42 / 52 / 6) are reconstructed and need the owner's confirmation, because the DS-18 source is not in the repository.
  - The operational-delay scenarios (keeper outage, liveness delay, disputed quote, missed cash deadline) are scripted. They are not measured from a live venue.
  - L2 timing has no documented source, so it stays unavailable.
