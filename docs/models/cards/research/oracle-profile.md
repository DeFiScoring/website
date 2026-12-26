# Research card: oracle dependency profile · dependency-profiles@0.1.0-draft

**Issue:** #521 (parent #113). **Status:** `draft` research card. Fixture-only. **Not reviewed:** review by risk research is an owner action.
- Reference functions: [`worker/lib/dependency-profiles.js`](../../../../worker/lib/dependency-profiles.js).
- Tests: [`test/dependency-profiles.mjs`](../../../../test/dependency-profiles.mjs).
- Companion: [bridge profile](bridge-profile.md).

An oracle profile is per **consumer**: the asset or deployment whose price is read from a feed. It is a set of dated facts and features for each feed that consumer reads. **It is not a rating** until it passes the #186 gate. It carries no score, band or severity, and no probability of manipulation or failure is given. **The number of feeds or sources is reported as a fact and never used as a quality measure.**

## Which feeds

The feeds come from stored `priced_by` edges in the #517 as-of view, through `feedsByAsset` (#675), so no caller types a feed list. A consumer with no current `priced_by` edge is `withheld`, with the reason. A consumer may read several feeds, and each is profiled on its own.

## Facts (per feed)

Fact states and the as-of rule are the same as on the [bridge card](bridge-profile.md): `value`, `none`, `unknown`, `stale` or `conflicting`, from dated observations, where the latest date decides.

| Fact | Unit | Evidence type (#194) | Source class | Availability |
|---|---|---|---|---|
| `feed` | feed deployment id (dep_) | `chain_state` | contract_read | M2-external |
| `source_count` | integer | `chain_state` | contract_read | M2-external |
| `aggregation_method` | enum: median \| mean \| twap \| single_source \| other | `issuer_disclosure` | project_documentation | M2-external |
| `update_rule` | heartbeat in seconds + deviation trigger in basis points | `chain_state` | contract_read | M2-external |
| `fallback` | feed id, or none | `chain_state` | contract_read | M2-external |
| `circuit_breaker` | min/max answer or deviation bound, or none | `chain_state` | contract_read | M2-external |
| `sequencer_dependence` | boolean + sequencer uptime feed id | `chain_state` | contract_read | M2-external |
| `config_authority` | holder type + delay in seconds | `chain_state` | contract_read | M2-external |
| `manipulation_cost` | USD, with method | `derived` | first_party_depth_reads | later-first-party |

- **No M2 fact needs an owner-operated node.**
- `manipulation_cost` is a feasibility note only. It is tagged `later-first-party` and is not part of any profile state.
- A consumer with no fallback records `fallback: none` and an informational `no_fallback` finding. That is a fact, not a rating.

## Features from observations

| Feature | Unit | Limit |
|---|---|---|
| `feed_age` | seconds since the last update at or before `as_of`, exact to the millisecond | the feed's own heartbeat. `stale_beyond_rule` when the age exceeds it. Any further limit is set after baseline measurement. |
| `divergence` | `(feed − market) / market`, 12 dp half-even | to be set after baseline measurement |
| `market_venues` | the venues behind the platform's corroborated market price (#177, #184) | — |

Divergence is computed only against a **corroborated** market price. Otherwise it is `unknown`, with no number.

**Fixtures:**
- An age of 5400 s against a 3600 s heartbeat is `stale_beyond_rule`, overdue by 1800 s. 1800.5 s is `within_rule`.
- Divergence (1.0025 − 1) / 1 = 0.0025.
- Divergence (0.97 − 1.01) / 1.01 = −0.039603960396.

## Change detection (alerting support only)

`cusum(series, { target, k, h })` is a two-sided cumulative sum over a divergence series, in exact decimals:

`S⁺ₜ = max(0, S⁺ₜ₋₁ + xₜ − target − k)` and `S⁻ₜ = max(0, S⁻ₜ₋₁ − xₜ + target − k)`. It flags the first index where either exceeds `h`.

- `k` and `h` are required inputs, to be set after baseline measurement. They are never defaulted.
- A flag asks for review. **It is not evidence of manipulation**, and it is no rating input without #185.

**Fixtures** (`k` = 0.002, `h` = 0.01):
- A flat series at 0.001 is not flagged.
- A step from 0 to 0.01 at index 10 is flagged at index 11 (S⁺ = 0.008, then 0.016).
- A step down to −0.02 is flagged at its first point (S⁻ = 0.018).

## Failure paths, in words

`oracleProfile()` takes `failure_paths` under the same rules as the [bridge card](bridge-profile.md#failure-paths-in-words): evidence or `not evidenced`, no probability, and manipulation cost only as a tagged note.

Paths every oracle profile is expected to state. This card describes no particular feed, so all are `not evidenced` here; a profile replaces the mark with its own evidence item:
1. The feed stops updating and the consumer keeps reading the last answer. What limits the damage: the consumer's own age check, and a fallback feed. *(not evidenced)*
2. The feed or the consumer's oracle configuration is changed. What limits the damage: the delay and who holds the configuration authority. *(not evidenced)*
3. The feed answers outside what the market supports. What limits the damage: the consumer's circuit breaker. *(not evidenced)*
4. The rollup's sequencer stops while positions stay open. What limits the damage: a sequencer uptime check. *(not evidenced)*
5. Feasibility note, `later-first-party`: what moving the underlying venues would cost. It is not a finding. *(not evidenced)*

## Critical findings

A feed stale beyond its own update rule (`feed_stale_beyond_own_rule`, with the overdue seconds) **qualifies dependents' status rather than being blended** into a number. The mechanism is owned by #178 and #184. This module only reports the finding, with `blended: false`.

## How consumers would read a profile

Formulas change only through a #185 model version.
- **#189 (stablecoins):** `oracle_dependence` would read each feed's facts and the stale finding.
- **#191 (derivative positions):** reads the profile of the feed a lending position is valued by.
- **Stress lab:** `oracle_interruption@1` (#231) already takes its feeds from `feedsByAsset`. A profile adds the feed's own rule.

## Constants and literals this would replace (through #185)

- `worker/lib/class-stablecoin.js`, the `oracle_dependence` dimension: severity = `P.oracle.severity_per_dependency` × the number of listed dependencies. A count stands in for quality there, and this card replaces it with per-feed facts.
- `assets/js/oracle-integrity.js`, the hand-written `ORACLE_DATA` dossier keyed by issuer name: `latencyMs`, `failurePatterns`, `freshnessHours`, `navAccuracy` and `riskScoreBase` literals. Their provenance is tracked by #128. They would be replaced by dated facts and `feed_age` and `divergence` from observations.

Each replacement is a #185 model version with its own fixtures. Nothing here changes them.

## Subject type

An oracle feed is a deployment (`dep_`) in the #517 edges. A separate `oracle` subject type is proposed to #156. That is an owner decision.

## Out of scope

Edge storage (#517), collectors (#182, #115), monitoring the platform's own sources (#201), alert rules (#227), configuration-change events (protocol batch), and choosing or paying for a feed (#195).

## Change history

- 0.1.0-draft (2026-12-15): per-consumer facts from stored feeds, feed age, divergence, CUSUM change detection and critical findings. Reference functions and synthetic fixtures only.
- 2026-12-25: failure paths, each with its evidence mark, and no probability in a path's words or inside a fact (#521).
