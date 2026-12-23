# Reserve liquidity ladder and redemption-run scenario (#515)

**Status:** draft.
- **Template:** `redemption_run` v2, status `draft`, defined in `worker/lib/reserve-ladder.js`.
- **Tier definitions:** `reserve-ladder-tiers@1`.
- **Tests:** `test/reserve-ladder.mjs`, on a synthetic issuer.
- **Not yet wired:** no route, page or stored run uses it. Registration in `scenarios.js` `TEMPLATES` is a follow-up (see below).

**Prepared:** 2026-12-15, S10.
**Related:** #189 (peg, redemption and reserve-evidence features; the evidence limit), #231 (scenario engine), #184 and #194 (evidence items and types), #249 (no run odds are given), #190 (tokenized funds, out of scope).

## Ladder (evidence)
Reserve composition is recorded by tier of stated time-to-cash:

| Tier | Time to cash |
|---|---|
| `t0_same_day` | cash and same-day deposits |
| `t1_week` | within 7 days |
| `t2_month` | within 30 days |
| `t3_longer` | longer than 30 days |

Each tier amount must come with an evidence item: id, source document, as-of date and attestor. A tier amount without one makes the ladder `insufficient`. It is never assumed.

The tier definitions are versioned. A change of definitions is a new version, and past runs keep the version they used.

| Ladder state | When |
|---|---|
| `assessed` | Tiers are evidenced, current, and sum to at least the reported reserves (or no total is reported) |
| `partial` | Tiers sum to less than the reported reserves. The gap is shown. |
| `stale` | The latest attestation is older than the #189 evidence limit |
| `insufficient` | There is no tiered disclosure, a tier is not in the definitions, a tier amount has no evidence item, or an amount is negative or not a decimal |
| `conflicting` | Two sources give different amounts for one tier, or for the reported total, at the same date, whatever order they arrive in |
| `withheld` | The evidence limit is unset (a model parameter) |

A disclosure dated after the evaluation time is invisible.

**Evidence type.** Registration as `reserve_ladder_disclosure` under #194 is requested, not done here.

## Redemption-run template

| Parameter | Unit | Default and source |
|---|---|---|
| `demand_fraction` | fraction of outstanding supply per period (1 day) | 0.05, range 0.02–0.1, `template:provisional` |
| `horizon_periods` | periods | 10, `template:provisional` |
| `haircuts` | fraction per tier | t0 0, t1 0.01, t2 0.03, t3 0.1; `template:provisional` |
| `settlement_delay` | periods before a tier can pay out | t0 0, t1 1, t2 5, t3 30; `template:provisional` |
| `gate_from_period` | period from which redemptions stop | none (request only) |
| `custodian_unavailable` | tiers held by an unavailable custodian | none (request only) |

The provisional defaults are placeholders until baseline measurement (#113). **No default is an observed fact**, and every run lists each haircut and delay with its source: `request`, `template:provisional` or an evidence item.

**Bounds.** Demand and haircuts are decimal strings from 0 to 1, and a demand range needs 0 ≤ low ≤ value ≤ high ≤ 1. The horizon is a whole number from 1 to 90. Delays are whole numbers, 0 or more. The gate starts at period 1 or later. Tier names must be in the definitions.

**Run rule (one period):**
1. New demand is `demand_fraction` × outstanding supply, and never more than the supply that is not already in the queue. A claim is counted once, so total claims cannot exceed the supply.
2. What is due is the new demand plus the queue carried from the last period.
3. Cash is drawn from the shortest tier first, using only tiers whose settlement delay has passed.
4. A tier's payable value is its amount × (1 − haircut).
5. Unmet demand carries forward as a queue.
6. A gated period pays nothing and is not counted as a cash shortfall.
7. A tier held by an unavailable custodian pays nothing.

**Output:**
- per period: new demand, due, met, unmet, gated, tiers drawn, and remaining payable value by tier;
- the first period in which demand exceeds the cash available, with a range from the stated demand range, or "range not available";
- reserve coverage (payable value after haircuts ÷ supply, over disclosed tiers only);
- the inputs (evidence ids), a deterministic `run_id`, `not_modelled` and the disclaimer.

**Separation.** The secondary-market discount is a #189 peg feature. A run neither derives it nor uses it: the output reports `market_discount: not_inferred`.

| Run state | When |
|---|---|
| `complete` | The ladder is assessed |
| `complete_on_partial_ladder` | The ladder is partial; the gap is carried in the output |
| `withheld` | The ladder is stale, insufficient, conflicting or withheld. Nothing is run on assumed composition. |
| `withheld` (`ladder_evidence_after_as_of`) | The ladder's evidence is dated after the run's as-of time |
| `invalid_request` | A parameter is unknown or outside its bounds. `field` names it. Nothing is clamped or ignored. |
| `not_applicable` | The peer group is crypto-collateralized or algorithmic (#189) |

**Not modelled:** the legal enforceability of redemption claims; issuer discretion; contagion between issuers; behavioural feedback.

**Retirement.** A stored run carries every assumption and its template version, so it stays readable after the template is retired (`describeRun`).

## Follow-up: registration in the #231 engine
`scenarios.js` runs portfolio legs through `runScenario` (contract 2.0.0). A redemption run takes one subject and its ladder. Adding it to `TEMPLATES` therefore needs one of:
- an engine entry point for subject-level templates, or
- a request shape that carries the ladder.

Either is a contract change for the #231 owner, and it moves the "three active templates" check in `test/scenarios.mjs`.

## Wording
Runs are what-ifs under stated assumptions. The run disclaimer is the only place the words "forecast" or "probability" may appear, and it appears there only to say a run is neither. The test checks every output and this file, except this section.
