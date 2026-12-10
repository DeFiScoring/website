# Stability and robustness invariants (#250)

Status: draft. This covers the model-level checker slice only (session 10).
Implementation: `validation/lib/invariants.js`. Tests: `test/validation-stability.mjs`. Fixture model: `validation/fixtures/stability/toy-model.mjs` (synthetic; not a class model).

Every class model version, and the #251 baselines, must pass these on recorded or synthetic data before publication. Each checker returns `{ ok, failures }` and names every violation. The test runs every checker against a broken model variant to prove that it can fail.

> Tolerances, coverage floors, hysteresis widths and response bounds are arguments **pending baseline measurement**. The values in the fixture are arbitrary. These are test scenarios, not forecasts.

## Model interface

`model(inputs, ctx)` returns `{ status: rated | partial | abstained, severity, band, reasons[], coverage, quarantined[], presentation }`.
- `inputs` are #119 value objects.
- `ctx` is `{ now, display_currency, fx, prev_band }`.

## Families

| Family | Checker | Asserts | Broken variant caught |
|---|---|---|---|
| Display currency | `checkCurrencyInvariance` | Everything except declared presentation fields (severity, band, status, reasons, coverage) hashes identically across display currencies and FX tables, and so do cohort ranks. Only `presentation` differs. | Converts an input by display FX |
| Shocks: direction and bound | `sensitivityTable` + `checkShockResponse` | For price gap, liquidity withdrawal, volatility spike and peg deviation at graded magnitudes: severity is non-decreasing, and \|Δseverity\| ≤ `max_step` × Δmagnitude | Thin depth scored "safe"; step jump on drawdown |
| Shocks: stored table | `compareSensitivity` | The table (with `table_hash`) is stored with the model version. Drift beyond `tolerance` sets `needs_review`. | Changed response |
| Hysteresis | `countBandChanges` | ≤ 1 band change for an input oscillating inside the hysteresis width around a band edge | No hysteresis (19 changes in 20 steps) |
| Outage, model-input level | `checkOutageFamily` + `OUTAGE_MODES` | For each input and each of timeout, error, empty, malformed, partial and conflicting: the output is never `rated`, never equals the zero-substituted rating, and has a reason naming the input | Zero substitution |
| Stale quarantine | `checkStaleQuarantine` | On a controlled clock: an input is excluded exactly when age > budget (age = budget is still used) and is listed; coverage never rises with age; the model abstains below the coverage floor and not above it | Keeps aged inputs |

On the #251 baselines:
- a decision-day gap record makes the subject abstain (`unavailable` / `provider_outage`);
- depth exactly 2 days old is ranked, and 1 ms older abstains as `stale`.

## Boundaries with other work

- **HTTP-level provider faults** belong to #147 (session 07, `test/lib/provider-faults.mjs`). Its `FAULT_KINDS` map to the model-input modes here: `timeout` → timeout; `http429`, `http429-retry-after`, `http5xx` and `error-envelope` → error; `malformed` → malformed.
- **Freshness budgets** come from #109/#146 (session 07). Checkers take them as arguments.
- **Band thresholds and abstention codes** belong to #178 (session 05). The fixture model's bands are synthetic.
- **The existing `test/currency.mjs` and `test/governance.mjs`** are unchanged.

## Remaining #250 acceptance

- Run the four families for the asset, protocol and portfolio subjects, and for exports, once those models exist (#112 registry).
- Snapshot-hash identity on persisted snapshots (#179).
- Registration in `test/run.mjs` and CI. A request for `validation-stability` is on #200.
- Tolerance and floor values, set after baseline measurement.
