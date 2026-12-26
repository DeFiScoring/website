# Outcome definitions, warning metrics and the calibration rule

Status: **draft specification v0.1.3** (#249). Machine form: [`scripts/validation/outcomes.mjs`](../../scripts/validation/outcomes.mjs), offline tooling only. Tests: [`test/outcomes.mjs`](../../test/outcomes.mjs) on labelled synthetic series.

These definitions say what counts as a bad outcome, so that a model's historical warnings can be compared with what happened. They describe history, not forecasts. **Every numeric threshold below is pending baseline measurement.** In the code they are `null`, and labelling functions take thresholds as explicit arguments. The values used in the test fixtures are fixture parameters, not proposals.

## Outcomes

Duration: only `peg_loss` has a minimum duration. `severe_drawdown` and `liquidity_shock` start at the first sample at or beyond the threshold and end at the last such sample. Any confirmed `redemption_suspension` counts from its dated start.

| Outcome | Definition | Source | Threshold | Horizon | Classes | Exclusions |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `peg_loss` | \|price − reference\| / reference above a deviation, continuously for at least a minimum duration. A missing, non-finite or explicitly unavailable price is a gap; it ends a breach at the last valid sample. | Reference price series per subject (market feed) | deviation, minimum duration: pending baseline measurement | 30 days | stablecoin, pegged receipts | no stated peg; announced re-pegs |
| `severe_drawdown` | Decline from the running peak in a trailing window at or beyond a threshold. A decline that recovers inside the window still counts. Missing, non-finite and unavailable prices are skipped, never read as zero. | Reference price series | decline, window: pending baseline measurement | 30 days | native crypto, protocol tokens, RWA, NFT, derivative positions | pegged assets (use `peg_loss`); dated redenominations |
| `redemption_suspension` | A dated, sourced and reviewed gate, pause or suspension of redemption or withdrawal. Never derived from price. Unreviewed, undated or disputed items are kept as candidates and not counted. | Issuer notice, contract event or filing | none (evidence-based) | 30 days | stablecoin, RWA, derivative positions | announced maintenance |
| `liquidity_shock` | Executable depth at a stated trade size falls by at least a threshold relative to its trailing-window maximum. An unavailable or non-finite reading is skipped, never read as zero. | Order books or pool state | drop, window, trade size: pending baseline measurement | 30 days | all | venue outages (unavailable, not zero) |

Event states: `confirmed`, `candidate` (awaiting evidence review), `disputed`, `not_applicable` to the class, `censored` (the horizon runs past the archive).

**At the threshold.** Shares are compared at 12 decimals, so a price of 0.995 is exactly 0.5% from 1 and not above 0.5%. A fall of exactly the threshold counts.

**Refused input.** A labelling function refuses a threshold that is not set (`threshold_not_set`), a time it cannot read (`unreadable_time`) and two different readings for one time (`conflicting_readings`). The order of the samples does not matter. A negative price or depth is not a reading.

## Event ledger

Each event records subject id, outcome type, start and end, source evidence, labeller and review status. Events for delisted subjects are kept. Two labellers working on the same evidence set produce a recorded agreement rate, and their disagreements stay in the ledger. Ledger tables follow #114. Real events need the point-in-time archive (#245).

## Warning metrics

A **warning** is a band crossing or threshold breach under a rule stated with the model version. For one class / outcome / horizon cell:

- **Lead time**: event start minus the earliest warning in the horizon before it. Reported as a distribution (min, quartiles, median, max), never only a mean.
- **Missed event**: an event with no warning before its start within the horizon. A warning at or after the start is **late** and the event counts as missed, not as a zero-lead success.
- **False alarm**: a warning with no event within its horizon, where that horizon ends inside the archive. A warning whose horizon runs past the archive end is **censored**, not a false alarm.
- **Repeated warnings** for one subject inside the dedupe window count once.
- **Abstentions** (the model withheld) are counted separately and are never treated as correct silence.
- Overlapping events are kept as separate rows. Events that begin before coverage starts are censored at the start, counted in `censored_events`, and excluded from the event and missed denominators. No covered events means no rate. The late-warning and default-gap-limit definitions remain pending their owner rulings.

Every reported metric carries its horizon and data range.

## Calibration rule

A probability for a cell is estimated and shown only when the cell has at least a minimum number of events (pending baseline measurement), and always with its horizon and data range. The count is of subjects with an event, so it cannot exceed the subjects at risk; a cell where it does is refused. Below that minimum, or while the minimum is unset, the output shows counts only: no probability and no rate with implied precision. A shown probability is a historical frequency over the stated horizon, not a forecast. Until then the product shows ordinal bands (#178) and event counts.

## Versioning

Definitions are versioned (`OUTCOMES_VERSION`) and fixed before any walk-forward report that uses them (#248). Changing a definition or a threshold creates a new version. `definitionsHash()` hashes the definitions as written; the test pins it to the version, and every walk-forward report carries it.
