# X5 #825 and X7 #827: boundaries, assumptions grid and exception rules (S07)

Artificial inputs only, on `main` at `266da9dd`. No market data, trades or approvals.

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/risk-exit-depth.mjs
```

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/risk-mandate.mjs
```

```bash
python3 -I scripts/oracle/exit_mandate_oracle.py
```

## Observed

- `risk-exit-depth` 55/55 (31 before), `risk-mandate` 47/47 (28 before).
- The Python oracle agrees on 60 sets of competing exits and 120 portfolios.
- The versions on `main` also agree with the oracle on all of these. Their arithmetic on valid inputs was right. This change is about inputs that should be refused, the missing grid, and rules that were documented but not applied.

## Reproduced on main

| Input | Before | Now |
| --- | --- | --- |
| Claims of −50 and 150 on 100 units | The second claim fills 150 | Fills 100 |
| Cash with no known time | Usable at every horizon | Never usable, listed as `untimed` |
| Confirmation 12 hours after the deadline | `missed_deadline: false` | `confirmed_late`, missed |
| Exception for another policy that shares a version and group | Excuses the breach | Does not apply |
| One approved and one rejected exception | Depends on list order | Rejection wins |
| Approved exception with no recorded review, or past the policy's expiry limit | Excuses the breach | Does not excuse it |

## Assumptions grid

100 units, a pool with 42 executable units at a 2% limit, and one unconfirmed quote of 52 assumed to settle in 24 hours. Each horizon shows usable units without / with the unconfirmed quote.

| Keeper outage | Paused | Conversion cap | 1 h | 24 h | 168 h | No route |
| --- | --- | --- | --- | --- | --- | --- |
| 0 h | No | None | 42 / 42 | 42 / 94 | 42 / 94 | 6 |
| 0 h | No | 30 | 30 / 30 | 30 / 82 | 30 / 82 | 18 |
| 0 h | Yes | None | 0 / 0 | 0 / 0 | 0 / 0 | 100 |
| 0 h | Yes | 30 | 0 / 0 | 0 / 0 | 0 / 0 | 100 |
| 30 h | No | None | 0 / 0 | 0 / 0 | 42 / 94 | 6 |
| 30 h | No | 30 | 0 / 0 | 0 / 0 | 30 / 82 | 18 |
| 30 h | Yes | None | 0 / 0 | 0 / 0 | 0 / 0 | 100 |
| 30 h | Yes | 30 | 0 / 0 | 0 / 0 | 0 / 0 | 100 |

**Limitations.** The pool, quote and timings are invented. The repository holds no depth history, no real quote and no documented L2 inclusion bound, so the grid is an example of the method, not evidence about any market.

## Still open

- #825: the owner confirms the original DS-18 bucket definitions.
- #827: design frames, screen-reader review, server routes and a policy store.
