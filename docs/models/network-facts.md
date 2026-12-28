# Network facts: typed values, measures and critical facts

Issue: #514. Card: [`network-profile.md`](cards/network-profile.md). Code: `worker/lib/network-facts.js`. Version: `network-facts@0.1.0-draft`.

The profile says whether a fact is known. This page says what each fact may look like, what follows from the facts together, and which facts nothing else offsets.

**It gives no overall value for a network, and it says nothing about a wallet.** A wallet's credit score never reads it, and it never reads a wallet. Nothing here is registered, published or used by a page. No real network has been read: every example and test is synthetic.

## Values

An observation whose value breaks a rule is refused and listed with its problems. It is never repaired. The factor then has the state its other observations give it, or `insufficient`.

| Factor | Value | Rules |
|---|---|---|
| `consensus_mechanism`, `proof_system`, `proof_system_maturity`, `data_availability` | one word | from the factor's closed list |
| `stake_or_hash_participation` | number | proof of stake: a share from 0 to 1. Proof of work: a hashrate above 0 |
| `producer_concentration` | `{ top1, top3, top5, unattributed? }` | shares from 0 to 1, `top1` above 0. Some list of producers, largest first, must give all three. `top5 + unattributed` is at most 1 |
| `client_diversity` | `{ client: share }` | shares that add up to at most 1 |
| `upgrade_control` | `{ holder, delay_s, bypass? }` | `holder` is `eoa`, `multisig`, `governance` or `timelock`. `bypass` lists who can skip the delay; an empty list says nobody can |
| `transaction_ordering` | `{ operators, rule }` | at least one operator |
| `finality` | `{ type, seconds }` | `probabilistic` or `deterministic` |
| `challenge_window` | whole seconds | |
| `forced_exit` | `{ available, delay_s? }` | a delay exactly when an exit is available |
| `recorded_halts` | `{ count, seconds, window_days, observed_days? }` | count and duration are both zero or both not. Halted time fits in the observed time, and that in the window |
| `reorg_history` | `{ count, max_depth, window_days }` | count and depth are both zero or both not |
| `security_budget` | `{ issuance_per_day, fees_per_day }` | native units |
| `operator_economics` | `{ revenue_per_day, parent_cost_per_day }` | one unit for both |

Producer shares come from a source or from the concentration library (#513), which owns who is behind a producer.

### Halts from records

`haltsFromRecords(halts, gaps, window)` turns halt reports and unwatched periods into a `recorded_halts` value. Overlapping or touching reports are one halt. A halt without an end runs to the end of the window. Time outside the window does not count. `observed_days` is the window less the unwatched time that no recorded halt covers.

## Measures

A measure uses a fact only when it is `assessed` or `later_first_party`. Otherwise it is `not_known` and names the facts it needs.

- **`producers_to_control`** (networks with their own consensus): the fewest producers that together hold more than one third (proof of stake) or more than one half (proof of work) of production. Three shares do not fix this number, so it is a range over every list of producers that fits them. `at_least` also lets the largest producer own all of `unattributed`. `at_least: 6` means more than the five known, and `at_most: null` means no upper limit is known. If `unattributed` is not stated, the answer says so.
- **`exit_margin`** (networks that settle elsewhere), in seconds: the upgrade delay, less the forced-exit delay, less the challenge window. Below zero, an upgrade takes effect before a user can have left. If anyone can skip the delay, it counts as zero. If the source does not say, a delay above zero gives `bound: "at_most"`. Without a forced exit there is no margin, and `seconds` is null.
- **`halted_share`**: halted time over the window (`at_least`), and halted plus unwatched time over the window (`at_most`). `at_most` is null when the observed time is not stated.
- **`settled_after`** (the whole settlement path), in seconds: the challenge windows of every network on the way up, plus the finality time of the base network. It is a lower limit, because the time to post a batch is not included. If a network states a finality shorter than this, `stated_finality_is_confirmation` is true: the stated time is an operator's promise, not finality.

## Critical facts

Each has a state: `present`, `absent`, `not_known` or `not_applicable`. They are read one by one. They are not counted, weighted or added up, and a good fact elsewhere changes none of them. `not_known` is never shown as `absent`.

| Code | Present when | Applies to |
|---|---|---|
| `invalid_state_not_rejected` | there is no proof system, it is not live, or a fraud proof has a challenge window of zero | settles elsewhere |
| `upgrade_before_users_can_leave` | `exit_margin` is below zero, or there is no forced exit. Not known while a margin of zero or more is only an upper limit | settles elsewhere |
| `one_operator_and_no_forced_exit` | one operator orders transactions and users cannot force an exit | settles elsewhere |
| `data_not_on_parent` | data is not published on the parent | settles elsewhere |
| `one_producer_can_control` | `at_most` is 1. Absent only when `at_least` is above 1 and `unattributed` is stated | own consensus |
| `halt_recorded` | the window has a halt. Absent only when the whole window was observed | all |

A network inherits the critical facts of every network it settles to, each under the name of the network it belongs to.

These codes describe how a network is built. They are not the reviewed [critical conditions](critical-conditions.md) of #525, which a person records after an event. Nothing here creates one.

## Evidence

An observation may carry `evidence: { chain, block_number, block_hash, contract, final }`. It is a `chain_read` only when all of these hold:

- the chain is the one that holds the fact. For `proof_system_maturity`, `upgrade_control`, `challenge_window` and `forced_exit` of a network that settles elsewhere, that is its parent;
- the block has a number and a 32-byte hash, and is final;
- the contract address is given.

Anything else with a source is `stated`, with the problems found. The code checks that the reference is complete. It does not fetch the block, so a `chain_read` can be repeated but has not been repeated.

## What still needs a person or a source

- **No live evidence.** The networks' own documentation and public nodes are not reachable from the environment this was written in, and no reading was invented. The first real profile needs one dated observation per required factor, with a licence decision for each source (#195).
- **Factors that need the owner's own nodes** (#202): `client_diversity`, `reorg_history`, `security_budget` and `operator_economics`. All are optional and none withholds a profile. External data on them reads `later_first_party`.
- **The age limit** for observations is a parameter with no approved value. Without it every profile is withheld.
- **Independent review** of the rules on this page by a separate person.

## Checks

`scripts/oracle/network_oracle.py` is a second implementation written from this page. It tries every list of producers on a grid, and walks through time in steps, where the library uses formulas. `test/network-oracle.mjs` compares the two; `test/class-network.mjs` holds the worked examples.
