# Model card: network_profile · network-profile@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation; S09 from 2026-12-14), issue #514. Consumers owned elsewhere are listed below.
- The subject-type change for `network` is proposed to #156 and lands through #200.
- Operator attribution and concentration indices are owned by #513.
- Adapters, finality policy and node telemetry are owned by #205, #208 and #209.
- Adding networks is owned by #211.
- Bridges and wrapped forms are owned by #191.

## Coverage
This card covers a network as a subject for evidence and dependency purposes: a proof-of-work network, a proof-of-stake network, or a network that settles to another network.

The 11 supported networks in `worker/lib/chains.js` are all classified below. The profile version is `network-profile@0.1.0-draft`. **Nothing is registered as a rated model.**

| Network | Mechanism | Parent | Source | Note |
| :--- | :--- | :--- | :--- | :--- |
| `ethereum` | `pos` | — | [docs](https://ethereum.org/developers/docs/consensus-mechanisms/pos/) |  |
| `bnb` | `pos` | — | [docs](https://docs.bnbchain.org/bnb-smart-chain/overview/) | proof of staked authority: a small elected validator set; the concentration factor carries this |
| `avalanche` | `pos` | — | [docs](https://build.avax.network/docs/quick-start/primary-network) |  |
| `gnosis` | `pos` | — | [docs](https://docs.gnosischain.com/) |  |
| `polygon` | `pos` | — | [docs](https://docs.polygon.technology/pos/overview) | own validator set with checkpoints to Ethereum; checkpoints do not make Ethereum enforce its state, so not settles_elsewhere |
| `optimism` | `settles_elsewhere` | `ethereum` | [docs](https://docs.optimism.io/) |  |
| `arbitrum` | `settles_elsewhere` | `ethereum` | [docs](https://docs.arbitrum.io/) |  |
| `base` | `settles_elsewhere` | `ethereum` | [docs](https://docs.base.org/) |  |
| `linea` | `settles_elsewhere` | `ethereum` | [docs](https://docs.linea.build/) |  |
| `scroll` | `settles_elsewhere` | `ethereum` | [docs](https://docs.scroll.io/) |  |
| `zksync` | `settles_elsewhere` | `ethereum` | [docs](https://docs.zksync.io/) |  |

The classification is taken from each network's own documentation, which was not re-fetched for this draft. Each entry is dated when its first observation is taken.

## Question and quantity
**Question:** what dated, sourced facts describe the network a deployment depends on?

**Output:** a profile, which is a set of dimension facts in one five-part frame. It has no quantity from `docs/data-contracts/quantities.md`, and no overall score, band, rank or severity.

## Direction, horizon and bands
- **Direction:** none.
- **Bands:** none.
- **Horizon:** `point_in_time`. Each factor carries its own as-of time, and windowed factors (recorded halts, reorganisations) state their window.

A profile is not a rating. It feeds the `operational_dependencies` dimension of deployments only as a state.

## Dimensions and features
The frame has five dimensions: `consensus_security`, `decentralisation_control`, `settlement_finality`, `operational_resilience` and `economic_sustainability`.

**Applicability matrix** (`docs/models/classes/network/matrix.json`, generated from `worker/lib/network-profile.js`):

| Factor | Dimension | pow | pos | settles_elsewhere |
| :--- | :--- | :--- | :--- | :--- |
| `consensus_mechanism` | consensus_security | applies | applies | applies |
| `stake_or_hash_participation` | consensus_security | applies | applies | n/a |
| `proof_system` | consensus_security | n/a | n/a | applies |
| `proof_system_maturity` | consensus_security | n/a | n/a | applies |
| `producer_concentration` | decentralisation_control | applies | applies | applies |
| `client_diversity` | decentralisation_control | applies | applies | applies |
| `upgrade_control` | decentralisation_control | n/a | n/a | applies |
| `transaction_ordering` | decentralisation_control | n/a | n/a | applies |
| `finality` | settlement_finality | applies | applies | applies |
| `reorg_history` | settlement_finality | applies | applies | applies |
| `challenge_window` | settlement_finality | n/a | n/a | applies |
| `data_availability` | settlement_finality | n/a | n/a | applies |
| `forced_exit` | settlement_finality | n/a | n/a | applies |
| `recorded_halts` | operational_resilience | applies | applies | applies |
| `security_budget` | economic_sustainability | applies | applies | n/a |
| `operator_economics` | economic_sustainability | n/a | n/a | applies |

**Factors** (question, unit, required observations, sources with licence class, availability and failure modes):

| Factor | Question | Unit | Required | Candidate sources (licence class) | Availability | Failure modes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `consensus_mechanism` | How does the network agree on the next block? | enum: pow \| pos \| settles_elsewhere | required | protocol documentation (public_documentation) | `M2-external` | undocumented hybrid mechanism → unclassified |
| `stake_or_hash_participation` | How much stake or hashrate secures consensus, and how much of it participates? | share of total stake participating, or network hashrate (H/s) | required | public RPC / explorer (public_api_terms_unreviewed); own node (first_party) | `M2-external` | explorer estimate without method; participation sampled outside the window |
| `proof_system` | Which proof makes the parent network reject an invalid state: fraud proofs, validity proofs, or none? | enum: fraud \| validity \| none | required | protocol documentation (public_documentation); independent rollup research dataset (third_party_dataset_unreviewed) | `M2-external` | proof system documented but not live; permissioned provers only |
| `proof_system_maturity` | Is the proof system live, and can anyone submit a proof or challenge? | enum: not_live \| permissioned \| permissionless | required | protocol documentation (public_documentation); parent-chain contract reads (public_api_terms_unreviewed) | `M2-external` | allow-list hidden in contract |
| `producer_concentration` | What share of block production do the largest producers (pools, operators, sequencers) hold? | share held by the top 1, 3 and 5 producers | required | pool or validator distribution dataset (third_party_dataset_unreviewed); own node (first_party) | `M2-external` | pool or identity is not common ownership (#513 attribution) |
| `client_diversity` | How much of the network runs on each client implementation? | share per client implementation | optional | client-diversity dataset (third_party_dataset_unreviewed) | `later-first-party` | crawler sample misses private nodes; self-reported client IDs |
| `upgrade_control` | Who can upgrade the system, and with what delay? | holder type (eoa \| multisig \| governance \| timelock) and delay in seconds | required | parent-chain contract reads (public_api_terms_unreviewed); protocol documentation (public_documentation) | `M2-external` | emergency council can bypass the delay; sources disagree on the delay |
| `transaction_ordering` | Who orders transactions? | operator count and selection rule | required | protocol documentation (public_documentation) | `M2-external` | single operator presented as decentralised |
| `finality` | What kind of finality does the network give, and how long does it typically take? | type (probabilistic \| deterministic) and seconds to finality | required | protocol documentation (public_documentation); own node (first_party) | `M2-external` | confirmation policy mistaken for protocol finality |
| `reorg_history` | Have deep reorganisations or finality failures been recorded in the window? | count and maximum depth over the stated window | optional | official post-mortems (public_documentation); own node (first_party) | `later-first-party` | absence of a report read as absence of an event |
| `challenge_window` | How long is the challenge or proof window before a state is final on the parent? | seconds | required | parent-chain contract reads (public_api_terms_unreviewed) | `M2-external` | window changeable by an upgrade key |
| `data_availability` | Where is transaction data published? | enum: parent_chain \| external_committee \| none | required | protocol documentation (public_documentation) | `M2-external` | fallback to off-chain data without notice |
| `forced_exit` | Can users force inclusion and exit without the operator, and after what delay? | boolean and delay in seconds | required | parent-chain contract reads (public_api_terms_unreviewed); protocol documentation (public_documentation) | `M2-external` | mechanism exists but is disabled |
| `recorded_halts` | Has the network halted or degraded in the window, and for how long? | count and total duration (seconds) over the stated window | required | official status history and post-mortems (public_documentation); own node (first_party) | `M2-external` | our own observation gap read as a halt (kept separate, as in #187) |
| `security_budget` | What pays for security (issuance, fees), and how large is it relative to value secured? | issuance and fee revenue per day in the native unit | optional | public RPC / explorer (public_api_terms_unreviewed) | `later-first-party` | fee data from one source only |
| `operator_economics` | Does the operator's revenue cover the cost of publishing to the parent? | fee revenue and parent data cost per day | optional | parent-chain contract reads (public_api_terms_unreviewed) | `later-first-party` | subsidised operator not disclosed |

**Factor states**
- `assessed`
- `not_applicable`, with a reason
- `insufficient`
- `stale`, past the age budget, which is a model-version parameter. An unset budget withholds the profile.
- `conflicting`, when sources disagree, or one source gives two values for one date, in any order. A difference anywhere inside a value counts, and the order of its keys does not
- `later_first_party`, for external data on a factor that needs first-party data. It means reduced confidence.

**Dimension state.** The weakest state of its required factors, or of all its factors when none is required.

## Required and optional inputs
**Required:** every factor marked "required" that applies to the network's mechanism. A dimension with a required factor that is not assessed (insufficient, conflicting or stale) withholds the profile, with `required_dimension_not_assessed`.

**Optional:** client diversity, reorganisation history and the economic factors. They enrich a dimension but never withhold the profile.

**Missing input.** A missing factor is `insufficient`. It never takes a favourable or middle value. An observation that states no value (empty, `unknown`, `n/a`, a dash, not a number, below zero, or outside the factor's closed list) or that names another network counts as missing, with the reason. A stated consensus mechanism that differs from the network's classification is `conflicting`.

## Intended use
- To show the network under a deployment as dated, sourced facts.
- To feed a deployment's `operational_dependencies` dimension through the inheritance rule:
  - The deployment reads its network and, for a network that settles elsewhere, each ancestor.
  - The result is the weakest state along that chain.
  - A withheld or missing ancestor makes the dimension `insufficient`.
  - Traversal is bounded, and a cycle is `unresolved_loop` (the #191 rules).

## Uses it must not be put to
- Not an overall network score, band or rank, or a comparison table that orders networks.
- Not a substitute for the native-asset model (#187) or the bridge model (#191).
- Not for any claim about a network's safety or quality.

## Exclusions
- Bridges and wrapped forms (#191).
- Native-asset ratings (#187).
- Operator attribution (#513).
- Networks that are not in the registry (#211).
- A network whose mechanism is not documented is withheld as `mechanism_unclassified`.
- A network that settles elsewhere with an unknown parent is withheld as `parent_network_unknown`.

## Known limitations and failure modes
- **Hybrid mechanisms.** BNB Chain (proof of staked authority) and Polygon PoS (checkpoints to Ethereum) are classified as `pos`, with the reason stated. A different reading would change which factors apply.
- **Producer identity is not ownership.** Pool or validator identity is not common control, so concentration waits on #513 attribution.
- **Licences unreviewed.** Licence classes marked `third_party_dataset_unreviewed` or `public_api_terms_unreviewed` need review (#195) before any factor is published.
- **Absence is not evidence.** A missing report of a reorganisation or halt is recorded as missing, never as "none".

## Fixture summary
`test/class-network.mjs` uses synthetic networks:
- a proof-of-stake base network;
- a network settling to it, with a single ordering operator and an immediate upgrade key;
- a network with its proof-system facts missing;
- two sources disagreeing on the upgrade delay;
- a deployment whose parent network profile is withheld, which gives `insufficient` on its dependency dimension;
- a cycle, a future observation and a stale observation;
- an unclassified mechanism.

## Typed values, measures and critical facts
[`network-facts.md`](../network-facts.md) says what each factor's value may look like, what follows from the values together (producers needed for control, time left to leave before an upgrade, halted share, settlement time) and which facts nothing else offsets. It adds no overall value.

## Validation status
Not yet validated against outcomes. Profiles carry no prediction, so there is no outcome to validate until a rated model consumes them (#186).

## Change history
- 0.1.0-draft (2026-12-15): first frame, applicability matrix, factor inventory, classification of the 11 supported networks, and the inheritance rule (#514).
- 2026-12-23: two evidence rules corrected (#514). A disagreement inside a nested value, such as an upgrade delay, read as agreement and now reads `conflicting`. One source giving two values for one date took the last to arrive and now reads `conflicting`. An independent oracle checks the states and the inheritance rule (`docs/models/oracles-network.md`). No factor, threshold or classification changed.
- 2026-12-27: typed values, four measures, six critical facts and evidence references added in `worker/lib/network-facts.js` (#514). No factor, threshold or classification changed.
