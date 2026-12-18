# Model card: network · network-profile-risk@0.1.0-draft

Owned by risk research (#514), with a data engineer for the inheritance function. Research draft only: this card publishes no rating.

This card lives under `docs/models/cards/research/`, not beside the class cards. It describes no asset class track: the class-card ownership check (S05-094 in `test/class-acceptance.mjs`) covers the six Session 05 class issues (#187 to #192) only. `test/class-native.mjs` (section `#514`) runs the same card check (`cardProblems`) on it.

Code: `worker/lib/network-profile.js`. Tests: the `#514` section of `test/class-native.mjs`, with synthetic fixtures in `test/fixtures/network-profile/networks.mjs`.

## Coverage
The subject is a **network**: the chain a deployment runs on, and for a network that settles to another network, that parent as well. The registry version is `network-profile-risk@0.1.0-draft`.

A network is not yet a subject type. `worker/lib/subject.js` lists wallet, asset, deployment, protocol, NFT collection, issuer and portfolio. Adding `network` is a subject-contract change owned by the S08 subject owners (#156) and lands through #200. It is not done here, and nothing in this card or its code depends on it: profiles are keyed by network id for evidence and dependency purposes only.

This version is a draft. Every threshold is null in `DRAFT_PARAMS`, so any overall reading abstains with `class_model_not_ready`. A profile is a set of dimension facts (`dimensions_only`) or `withheld`; no overall rating state exists in this version.

Mechanism classes are proof-of-work (`pow`), proof-of-stake (`pos`) and networks that settle to another network (`settles_to_parent`). The supported networks (`worker/lib/chains.js`) are classified below. Each row is a proposed classification that a dated, sourced observation must confirm before a profile is built; no factor value is stated for any of them.

| Network id | Proposed mechanism | Parent | Note |
|---|---|---|---|
| `ethereum` | `pos` | none | |
| `optimism` | `settles_to_parent` | `ethereum` | |
| `arbitrum` | `settles_to_parent` | `ethereum` | |
| `base` | `settles_to_parent` | `ethereum` | |
| `linea` | `settles_to_parent` | `ethereum` | |
| `scroll` | `settles_to_parent` | `ethereum` | |
| `zksync` | `settles_to_parent` | `ethereum` | |
| `bnb` | `pos` | none | small permissioned validator set; the concentration factor carries it |
| `avalanche` | `pos` | none | the C-Chain only |
| `gnosis` | `pos` | none | |
| `polygon` | unclassified | none | its own validator set also checkpoints to `ethereum`; a hybrid is not in the matrix until the research says which factors apply |

## Question and quantity
For the network under a deployment: what dated, sourced facts describe how its transactions are ordered, settled and kept live, and who can change it? The output is a profile of five dimension states with their facts. No `risk_severity` is produced in this version, and no network receives an overall score, band or rank.

## Direction, horizon and bands
- **Direction:** `higher_is_more_risk` once a quantity exists; none is produced in this version.
- **Horizon:** `point_in_time` for structural facts. Halts are counted over a window that is a model parameter, unset.
- **Bands:** none. No cut-off or hysteresis exists until #118 measurement and the #186 gate.

## Dimensions and features
One reporting frame of five dimensions, with mechanism-specific factors. A dimension takes the weakest state of its applicable factors (`assessed` < `later_first_party` < `stale` < `conflicting` < `insufficient`).

Factor states: `assessed`, `not_applicable` (with the reason `not_applicable_to_<mechanism>`), `insufficient`, `stale`, `conflicting` and `later_first_party`. A missing factor is `insufficient` with a null value: never a favourable or mid value. Two sources whose latest dated facts disagree are `conflicting`. The value is not averaged, and the more favourable fact is not picked.

**Applicability matrix**

| Dimension | Factor | `pow` | `pos` | `settles_to_parent` |
|---|---|---|---|---|
| consensus_security | hash_attack_cost | applies | n/a | n/a |
| consensus_security | stake_at_risk | n/a | applies | n/a |
| consensus_security | inherited_consensus | n/a | n/a | applies |
| decentralisation_control | block_producer_concentration | applies | applies | n/a |
| decentralisation_control | client_concentration | applies | applies | n/a |
| decentralisation_control | sequencer_operators | n/a | n/a | applies |
| decentralisation_control | upgrade_control | applies | applies | applies |
| settlement_finality | finality | applies | applies | n/a |
| settlement_finality | proof_system | n/a | n/a | applies |
| settlement_finality | challenge_window | n/a | n/a | applies |
| settlement_finality | data_availability | n/a | n/a | applies |
| settlement_finality | forced_exit | n/a | n/a | applies |
| settlement_finality | parent_settlement | n/a | n/a | applies |
| operational_resilience | recorded_halts | applies | applies | applies |
| economic_sustainability | security_budget | applies | applies | n/a |
| economic_sustainability | operator_economics | n/a | n/a | applies |

**Per factor: question, unit, required observations, sources, failure modes**

Each factor needs at least one observation with a value, a source and an `as_of`. Undated or unsourced observations are not used. Sources are candidates; none is collected by a running job today, and availability and licence class are unverified (a paid source is a row for #202).

| Factor | Question | Unit | Candidate sources | Tag | Failure mode |
|---|---|---|---|---|---|
| hash_attack_cost | Cost to command a majority of hash power for an hour | currency per hour, price source stated | public hash-rate and rental-market data | M2-external | rental market thin or missing → `insufficient` |
| stake_at_risk | Stake an attacker needs, and how much of it is slashable | native units and share of stake | public validator-set data, protocol documentation | M2-external | validator set unread → `insufficient` |
| inherited_consensus | Which parent settles this network | parent network id | network documentation, settlement contracts on the parent | M2-external | parent unstated → profile `withheld` |
| block_producer_concentration | Share of the largest operators or pools, at #513 entity level | share, with level and unattributed share | public explorers, pool tags | M2-external | attribution missing → reported as unattributed share, never merged |
| client_concentration | Share of the largest client implementation | share | public client-diversity surveys | M2-external | sources disagree → `conflicting` |
| sequencer_operators | Who orders transactions, and how many independent operators can | count, with identities | network documentation, sequencer contracts | M2-external | one operator → `single_sequencer` flag; unknown → flag null |
| upgrade_control | Who can upgrade, and with what delay | holder type, seconds | upgrade and admin contracts, governance documentation | M2-external | two sources give different delays → `conflicting` |
| finality | Finality type and time | type, seconds | protocol specification | M2-external | not stated → `insufficient` |
| proof_system | Proof type (fraud, validity, none) and maturity | type, stage | network documentation, verifier contracts | M2-external | missing → `insufficient`, never assumed present |
| challenge_window | Challenge or proof window before a withdrawal settles | seconds | settlement contracts on the parent | M2-external | two different windows → `conflicting` |
| data_availability | Where transaction data is published | location class | batch-posting contracts on the parent | M2-external | not stated → `insufficient` |
| forced_exit | Whether users can force inclusion and exit without the operator, and the delay | yes/no, seconds | inbox and bridge contracts on the parent | M2-external | not stated → `insufficient` |
| parent_settlement | Settlement state of the parent | inherited dimension state | the parent's profile | M2-external | parent withheld → `insufficient` |
| recorded_halts | Halt and degraded hours in the window | hours | status pages and incident records now; own observation later | later-first-party | no observation → `insufficient`, never "no halt" |
| security_budget | What the network pays for security per period | native units per day | public issuance and fee data | M2-external | not read → `insufficient` |
| operator_economics | Whether fees cover the cost of posting data and proofs | ratio over window | public fee and posting-cost data | M2-external | not read → `insufficient` |

No `M2-external` factor needs an owner-operated node. `recorded_halts` is `later-first-party`: its external reading lowers confidence until our own observation exists (#208, #209).

**Inheritance rule.** A network that settles to a parent inherits the parent's settlement state as `parent_settlement`. Its settlement dimension is the weakest of its own settlement factors and that inherited state, so it is never better than the parent's. A parent that is withheld or missing makes `parent_settlement`, and so the child's settlement dimension, `insufficient`.

A deployment's `operational_dependencies` dimension reads its network and every ancestor (`networkDependency`), and the weakest state wins. This reuses the weakest-dependency rule and the cycle protection of #191: a cycle, or a chain deeper than four networks, is `insufficient`. A `single_sequencer` flag anywhere in the chain is carried to the deployment.

## Required and optional inputs
Required for a profile: a network id, a mechanism class and, for `settles_to_parent`, the parent's id. Without them the profile is `withheld`. Every factor fact is optional in the sense that its absence is reported as `insufficient`; no fact is filled in.

## Intended use
To show, beside a deployment, the dated and sourced facts about the network it runs on and the network that network settles to, and to feed the deployment's `operational_dependencies` dimension with the weakest state along that chain.

## Uses it must not be put to
- Ranking or comparing networks by an overall score. None exists.
- Reading a network as having a probability of loss, halt or failure.
- Treating an `insufficient` factor as a favourable one.
- Advice on which network to hold assets on or deploy to.

## Exclusions
- Native-asset ratings: #187 (`subject_model_mismatch`).
- Bridges and wrapped forms: #191 (`subject_model_mismatch`).
- Operator attribution and concentration indices: #513 (this card consumes them).
- Adapters, finality policy and node telemetry: #205, #208, #209.
- Adding networks: #211.
- A network with no classified mechanism (currently `polygon`, see above) is `withheld` with `mechanism_unclassified` (`subject_excluded`).

## Known limitations and failure modes
- Every source in the factor table is unverified for availability and licence. A factor with no source in practice stays `insufficient`.
- Mechanism classes are coarse. Hybrids (a validator set that also checkpoints elsewhere) are unclassified until the research decides which factors apply.
- `conflicting` compares each source's latest fact exactly. Two sources that describe the same delay in different units read as conflicting until values are normalized.
- Staleness limits are null, so nothing is `stale` until #118 sets them.

## Fixture summary
Synthetic fixtures (`test/fixtures/network-profile/networks.mjs`):
- a proof-of-stake base network;
- one settling to it with a single ordering operator and an immediate upgrade key;
- one with proof-system facts missing;
- one where two sources disagree on the challenge window and on the upgrade delay;
- a deployment whose parent network profile is withheld;
- a two-network settlement cycle.

All pass in `test/class-native.mjs`, section `#514`.

## Validation status
Not yet validated against outcomes. No rating is produced; #118 would measure any thresholds before a later version proposes one.

## Change history
- 0.1.0-draft (2026-12-15): research draft for #514. Five-part frame, applicability matrix, inheritance rule and synthetic fixtures. All thresholds null; abstains with `class_model_not_ready`. `network` subject type proposed to #156 via #200, not added.
