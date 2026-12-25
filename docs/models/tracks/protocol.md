# Research track: protocol risk · protocol-risk@draft-0.1.0

Status: **in research, not activated.** Issue #505 (parent #113). Library: `worker/lib/protocol-track.js` (`PROTOCOL_TRACK_VERSION`). Tests: `test/protocol-track.mjs`.

This document follows the #186 card template (`docs/models/cards/_template.md`; the test runs `cardProblems` on it) and adds the applicability matrix, the factor list, the unset draft thresholds, the entry-gate requirements and the catalog status. It is a research draft: nothing here is published, no rating is produced, and the track is not yet registered in the class gate (see "Entry gate").

## Coverage

- Subject type: `protocol`, identified by its registry `prt_` id (#149). Family `protocol-risk`, draft version `draft-0.1.0`.
- Categories in this track: `lending` (lending markets), `dex` (DEX and liquidity pools), `liquid_staking` (liquid staking and restaking). Every other category is `category-not-supported` with reason `class_model_not_ready`.
- Restaking: in scope under `liquid_staking`, but the catalog (`_data/protocols.yml`) has no restaking protocol today.
- A protocol, its token and positions in it are different subjects with different identifiers:

| Subject | Identifier | Rated by |
|---|---|---|
| The protocol | `prt_` id | this track (when activated) |
| The protocol's token | `ast_` id (its chain deployments are `dep_`) | protocol-token track (#188) |
| A position in the protocol | composite reference `{ kind: position, holder, protocol_id, market }`; there is no position id kind under #149 | position look-through (#191) |

`subjectKindOf` tells these apart and `evaluateProtocol` refuses anything that is not a `prt_` id (`subject_model_mismatch`).

## Question and quantity

Question: how severe could loss or impairment be for a depositor in this protocol, from its controls and mechanics? Quantity: `risk_severity` (docs/data-contracts/quantities.md), an **ordinal severity level**. It is **not a probability** of exploit or loss and is never presented as one (#249). This draft produces no severity value at all.

## Direction, horizon and bands

Direction `higher_is_more_risk`. Horizon: unset until baseline measurement. Band cut-offs: unset (#178); every threshold in the draft parameters is null (see "Draft thresholds"), so the overall rating is always withheld.

## Dimensions and features

Each factor maps to a #177 common dimension or is recorded as class-specific with a justification, and is tagged `M2-external` (obtainable from an admissible external source) or `later-first-party` (needs our own chain reads, #115). Weights: none; a weighting is a later, reviewed version.

### Factor list

<!-- generated:factors -->
| Factor | #177 dimension | Availability | Required | Evidence types (#194) | Window | Input |
|---|---|---|---|---|---|---|
| `control_evidence` | `governance` | `later-first-party` | yes | `chain_state`, `issuer_disclosure`, `curated_research` | point_in_time | #506 control observations per deployment (upgrade authority, admin role, timelock delay, pause power) |
| `audit_correspondence` | class-specific: whether reviewed code is the deployed code is a property of contract deployments; it is evidence about a stated scope, never a count | `M2-external` | no | `issuer_disclosure`, `chain_state` | point_in_time | #506 audit records with correspondence state |
| `oracle_dependence` | `data_oracle_quality` | `M2-external` | yes | `curated_research`, `chain_state` | point_in_time | typed oracle dependencies with source and as-of |
| `operational_dependencies` | `operational_dependencies` | `M2-external` | no | `curated_research`, `issuer_disclosure` | point_in_time | typed dependency list (bridge, custodian, sequencer, upstream protocol) |
| `loss_events` | `operational_dependencies` | `M2-external` | no | `curated_research` | all recorded history as of the date | #507 external loss events and subject reviews, as of the evaluation date |
| `collateral_concentration` | `concentration` | `later-first-party` | yes | `chain_state`, `chain_index` | point_in_time | collateral composition by asset id and share of total collateral |
| `utilisation_withdrawable` | `liquidity` | `later-first-party` | yes | `chain_state` | point_in_time | utilisation and withdrawable liquidity per market |
| `risk_parameters` | class-specific: loan-to-value, liquidation threshold, bonus, close factor and caps are lending-mechanism parameters with no counterpart in another category | `later-first-party` | yes | `chain_state`, `issuer_disclosure` | point_in_time | published risk parameters per market |
| `health_factor_definition` | class-specific: each protocol defines its own liquidation condition; one formula is not assumed for all | `M2-external` | yes | `issuer_disclosure` | point_in_time | the protocol-declared health factor formula with its documentation reference |
| `reserves` | class-specific: protocol reserves absorb losses before depositors; a lending-mechanism property | `later-first-party` | no | `chain_state` | point_in_time | reserve balances per market |
| `bad_debt` | class-specific: recorded under-collateralized debt is a solvency fact of a lending market | `later-first-party` | yes | `chain_state`, `issuer_disclosure` | point_in_time | recorded bad debt per market (explicit none when verified absent) |
| `exit_cost_ladder` | `liquidity` | `later-first-party` | yes | `chain_state`, `chain_index` | point_in_time | exit cost at the #177 trade-size ladder from pool state |
| `depth_near_price` | `liquidity` | `later-first-party` | yes | `chain_state` | point_in_time | concentrated-liquidity depth within a stated band of the current price |
| `provider_concentration` | `concentration` | `later-first-party` | yes | `chain_state`, `chain_index` | point_in_time | share of pool liquidity per provider |
| `pool_imbalance` | class-specific: the ratio of pooled reserves against the target weights exists only for pools | `later-first-party` | no | `chain_state` | point_in_time | reserve ratio against target weights |
| `incentive_dependence` | class-specific: liquidity that stays only while emissions last is specific to incentivized pools | `M2-external` | no | `chain_index`, `issuer_disclosure` | parameter (unset) | share of liquidity provider return paid as incentives, with schedule |
| `operator_concentration` | `concentration` | `M2-external` | yes | `chain_state`, `issuer_disclosure` | point_in_time | stake share per node operator |
| `withdrawal_queue` | `liquidity` | `later-first-party` | yes | `chain_state` | parameter (unset) | withdrawal queue size and observed redemption time |
| `receipt_discount` | `volatility_drawdown` | `later-first-party` | yes | `chain_state`, `market_feed` | parameter (unset) | market discount of the receipt token to its redemption value, from pool state |
| `underlying_solvency` | class-specific: whether staked assets back the receipts is separate from the market discount and has no counterpart outside staking | `later-first-party` | yes | `chain_state` | point_in_time | staked balance against receipt supply |
| `slashing_record` | `operational_dependencies` | `later-first-party` | no | `chain_state` | all recorded history as of the date | slashing events of the operator set (explicit none when verified absent) |
<!-- /generated:factors -->

### Applicability matrix

`not-applicable` is an explicit state, never a best value and never a zero.

<!-- generated:matrix -->
| Factor | `lending` | `dex` | `liquid_staking` |
|---|---|---|---|
| `control_evidence` | applies | applies | applies |
| `audit_correspondence` | applies | applies | applies |
| `oracle_dependence` | applies | applies | applies |
| `operational_dependencies` | applies | applies | applies |
| `loss_events` | applies | applies | applies |
| `collateral_concentration` | applies | `not-applicable` | `not-applicable` |
| `utilisation_withdrawable` | applies | `not-applicable` | `not-applicable` |
| `risk_parameters` | applies | `not-applicable` | `not-applicable` |
| `health_factor_definition` | applies | `not-applicable` | `not-applicable` |
| `reserves` | applies | `not-applicable` | `not-applicable` |
| `bad_debt` | applies | `not-applicable` | `not-applicable` |
| `exit_cost_ladder` | `not-applicable` | applies | `not-applicable` |
| `depth_near_price` | `not-applicable` | applies | `not-applicable` |
| `provider_concentration` | `not-applicable` | applies | `not-applicable` |
| `pool_imbalance` | `not-applicable` | applies | `not-applicable` |
| `incentive_dependence` | `not-applicable` | applies | `not-applicable` |
| `operator_concentration` | `not-applicable` | `not-applicable` | applies |
| `withdrawal_queue` | `not-applicable` | `not-applicable` | applies |
| `receipt_discount` | `not-applicable` | `not-applicable` | applies |
| `underlying_solvency` | `not-applicable` | `not-applicable` | applies |
| `slashing_record` | `not-applicable` | `not-applicable` | applies |
<!-- /generated:matrix -->

### Factor states

Per factor: `assessed`, `observed-none` (verified absent, with a source), `not-applicable`, `insufficient`, `stale`, `conflicting`. Inputs are dated, sourced observations as in the #506 contract (`controlState`): `none` and `unknown` never merge, two sources that disagree are `conflicting`. An observation that states no value (empty, `unknown`, `n/a`, a dash, not a number), names no source, or comes from an evidence type its factor does not list makes the factor `insufficient`, with the reason. So does one that carries a never-input such as TVL inside its value. An audit counts only as `matches` or `changed-since`. Observations recorded after the evaluation date are not read. `stale` needs a staleness limit, which is unset (so freshness is `unknown` until set). `control_evidence` needs all of upgrade authority, admin role, timelock delay and pause power per #506; any unknown facet makes it `insufficient`. `loss_events` reads the #507 record as of the evaluation date: events found is `assessed`, "none recorded as of the review date" is `observed-none`, a review past its review-by date is `stale`, and no review is `insufficient`.

## Required and optional inputs

Required (an `insufficient`, `conflicting` or `stale` value withholds the overall rating): the factors marked "yes" in the factor list. Missing control, parameter or liquidity evidence yields `insufficient`, never a neutral default. A source with no #195 grant leaves the factor `insufficient` (`source_not_admitted_195`). Optional factors enrich a dimension only.

Never inputs (not read by any factor, and injecting them changes nothing): audit count, TVL, token capitalization and the legacy protocol composite (`GET /api/score/{slug}`, frozen by #180). The number of audits is never evidence of safety (#506 `AUDIT_COUNT_RULE`); an audit enters only as a dated correspondence state about a stated scope.

### Admissible sources

| Source | State |
|---|---|
| Chain state read by us (#115) | admissible once first-party reads exist (`later-first-party`) |
| The protocol's own documentation and published parameters | admissible as `issuer_disclosure` with document date and hash |
| Audit reports published by the protocol | admissible as evidence about a stated scope (#506) |
| The Graph query results (incl. Aave v3 and Messari Compound III subgraphs) | not admitted: no publication right found; Gateway licence is for internal business purposes (#195) |
| Aave GraphQL API | not admitted: terms say some distribution may need a separate licence (#195) |
| Compound data via third parties | not admitted: no publication right found (#195) |
| DEX depth sources | unverified; not admitted |
| DeFiLlama, Rekt, SlowMist, Immunefi | pointers for a reviewer only (#195); never evidence |

## Intended use

Research: agreeing which evidence would support a protocol rating, finding the evidence gaps per catalog protocol, and testing that the evaluator withholds rather than guesses.

## Uses it must not be put to

Not a probability of exploit or loss. Not advice to deposit, withdraw, list or hold anything. Not a replacement for the legacy endpoint (#180). Not a rating of the protocol's token (#188) or of a position (#191). Not to be published or compared with any other quantity while the track is in research.

## Exclusions

The exclusions artifact is `EXCLUSIONS` in the library, stored in `docs/models/tracks/protocol.artifacts.json`. A dossier names an exclusion by its id in `excluded.reason_code`; the evaluator withholds with that item's #178 code. An id that is not in the artifact still excludes, with `subject_excluded` and the detail `exclusion_not_in_artifact`.

| Id | #178 code | When |
|---|---|---|
| `subject_not_protocol` | `subject_model_mismatch` | A token (`ast_`), deployment (`dep_`), position or unparseable id is given as the subject |
| `bridge_or_oracle_subject` | `subject_model_mismatch` | A bridge or an oracle is given as the subject (category `bridge` or `oracle`) |
| `category_not_in_track` | `class_model_not_ready` | The category is not lending, DEX or liquid staking (`category-not-supported`) |
| `fork_without_evidence` | `subject_excluded` | A fork or clone whose own deployments and controls are not evidenced |
| `protocol_identity_unverified` | `subject_excluded` | Identity not verified in the registry (#149, #150), including name lookalikes |
| `protocol_tombstoned` | `subject_tombstoned` | Merged, migrated or retired in the registry |

Also out of scope: position look-through (#191), liquidation or cascade simulation (#509), bands and thresholds (#178).

## Known limitations and failure modes

- No admissible source exists yet for most factors; every catalog protocol is withheld.
- Health factor differs by protocol; the track records each protocol's own definition rather than one formula, so a missing definition leaves lending protocols insufficient.
- Pool state read mid-block can be manipulated within a transaction; depth and exit cost need first-party reads with finality (#115).
- Receipt-token discount and underlying solvency are separate factors; a market discount with unchanged solvency evidence must not be read as insolvency.
- A protocol with many audits and a protocol with none are not ordered by that count.
- Control evidence is per deployment; a protocol with many deployments needs each one, and a missing deployment is not filled from another.

## Fixture summary

Two synthetic sets, neither describing a real protocol's state:

- `test/protocol-track.mjs` (inline): one healthy protocol per category (factors assessed, overall withheld because thresholds are unset); a lending market with one dominant collateral; a lending market with recorded bad debt; a pool whose depth comes from one provider; a receipt token at a sustained discount while solvency evidence is unchanged; missing control evidence (`insufficient`); an unsupported category; a token id and a position given as the subject (refused); audit count, TVL, capitalization and a legacy score injected (no change).
- `test/fixtures/protocol-track/gate-fixtures.mjs`: the #186 fixture set, one positive group and the six negative kinds. Negative cases include missing or unknown control facets, missing parameter and liquidity evidence, stale evidence under a test-only staleness limit (and the same evidence with the draft's unset limit, which stays fresh-unknown, not stale), two sources in conflict, each exclusion, a token, deployment, position, bridge or unsupported category given as the subject, a malformed `prt_` lookalike, a catalog slug as the id, control evidence borrowed from another protocol (`evidence_for_other_subject`), a source host without a #195 grant, and injected audit count and TVL.

The fixtures artifact is derived from the second set's results (generated; `UPDATE_FIXTURES=1 node test/protocol-track.mjs` refreshes it and the artifact file):

<!-- generated:fixtures -->
| Fixture kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 8 | 8 | 0 |
| missing_required_input | 7 | 7 | 0 |
| stale_input | 3 | 3 | 0 |
| conflicting_sources | 3 | 3 | 0 |
| excluded_structure | 4 | 4 | 0 |
| mislabelled_class | 5 | 5 | 0 |
| adversarial_lookalike | 5 | 5 | 0 |
<!-- /generated:fixtures -->

All five #186 artifacts (this card, exclusions, source hierarchy, fixtures, confidence rules) pass their structural checks when recorded against a registered draft version in the test; the gate then lists only the missing reviewer sign-off for each, and promotion to canary is refused. Reviewer sign-off is not claimed.

## Validation status

Not yet validated against outcomes. No outcome measurement exists for this track (#118, #249).

## Change history

- draft-0.1.0 (2026-12-14): first research draft (#505). Categories, factor list, applicability matrix, unset thresholds, entry-gate requirements, catalog status. Not registered in the class gate; not activated.
- draft-0.1.0 (2026-12-15, same version, no parameter change): the remaining #186 artifacts drafted (exclusions, source hierarchy, confidence rules, fixtures set and tally in `docs/models/tracks/protocol.artifacts.json`); evidence naming another protocol is refused (`evidence_for_other_subject`); bridges and oracles as subjects withhold with `subject_model_mismatch`; an upper-case `prt_` id is read in its canonical form.

## Draft thresholds

Every threshold is null, "to be set after baseline measurement". `DRAFT_ACTIVATION` is `in_research`, not activated, gate not passed. With any threshold null the evaluator returns `withheld` with `class_model_not_ready` (detail `thresholds_unset`).

<!-- generated:thresholds -->
| Factor | Severity cut-offs | Staleness limit | Note |
|---|---|---|---|
| `control_evidence` | unset (null) | unset (null) | to be set after baseline measurement |
| `audit_correspondence` | unset (null) | unset (null) | to be set after baseline measurement |
| `oracle_dependence` | unset (null) | unset (null) | to be set after baseline measurement |
| `operational_dependencies` | unset (null) | unset (null) | to be set after baseline measurement |
| `loss_events` | unset (null) | unset (null) | to be set after baseline measurement |
| `collateral_concentration` | unset (null) | unset (null) | to be set after baseline measurement |
| `utilisation_withdrawable` | unset (null) | unset (null) | to be set after baseline measurement |
| `risk_parameters` | unset (null) | unset (null) | to be set after baseline measurement |
| `health_factor_definition` | unset (null) | unset (null) | to be set after baseline measurement |
| `reserves` | unset (null) | unset (null) | to be set after baseline measurement |
| `bad_debt` | unset (null) | unset (null) | to be set after baseline measurement |
| `exit_cost_ladder` | unset (null) | unset (null) | to be set after baseline measurement |
| `depth_near_price` | unset (null) | unset (null) | to be set after baseline measurement |
| `provider_concentration` | unset (null) | unset (null) | to be set after baseline measurement |
| `pool_imbalance` | unset (null) | unset (null) | to be set after baseline measurement |
| `incentive_dependence` | unset (null) | unset (null) | to be set after baseline measurement |
| `operator_concentration` | unset (null) | unset (null) | to be set after baseline measurement |
| `withdrawal_queue` | unset (null) | unset (null) | to be set after baseline measurement |
| `receipt_discount` | unset (null) | unset (null) | to be set after baseline measurement |
| `underlying_solvency` | unset (null) | unset (null) | to be set after baseline measurement |
| `slashing_record` | unset (null) | unset (null) | to be set after baseline measurement |
<!-- /generated:thresholds -->

## Entry gate

Before this track may enter the #186 class gate, all of the following must hold. None is claimed here.

<!-- generated:gate -->
| Requirement | What must hold | Who |
|---|---|---|
| `class_track_registered` | CLASS_TRACKS in worker/lib/class-gate.js lists { class_label: 'protocol', issue: '#505' }; follow-up for the class-gate owner, whose test pins six tracks | class-gate owner (#186) |
| `blocked_by_closed` | Blocking issues closed: #186, #177, #176, #178, #159, #114, #506 | issue owners |
| `sources_admitted` | Each factor has at least one source admitted under #195 (no publication right found for The Graph, the Aave API or Compound data; DEX depth sources unverified) | #195 |
| `artifacts_complete` | The five #186 artifacts exist and pass their checks: model card, exclusions, source hierarchy, fixtures, confidence rules | track owner |
| `baseline_measured` | Every threshold and staleness limit set from baseline measurement, with the measurement cited | #118 / track owner |
| `independent_review` | An independent #186 reviewer signs off every artifact | independent reviewer |
| `owner_approval` | Owner approval before canary or active | owner |
<!-- /generated:gate -->

Follow-up (not done here): add `{ class_label: 'protocol', name: 'Protocols (lending, DEX, liquid staking)', issue: '#505' }` to `CLASS_TRACKS` in `worker/lib/class-gate.js`, regenerate `docs/models/gate-status.md` and update the six-track assertion in `test/class-gate.mjs`. That file belongs to the class-gate owner. The factor mapping should also be added to `CLASS_MAPPINGS` in `worker/lib/common-dimensions.js` by the #177 owner.

## Catalog status

Every catalog protocol, as of 2026-12-14. The `prt_` ids are minted when the registry is seeded (`worker/lib/registry-seed.js`, provider `repo-protocols`) and are resolved at read time, not copied here. No dossier exists for any of them, so every applicable factor is `insufficient`.

<!-- generated:catalog -->
| Catalog slug | Catalog category | Subject id | State | Reasons (#178) | Details | Factor states |
|---|---|---|---|---|---|---|
| `aave-v3` | lending | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 10 not-applicable, 11 insufficient |
| `aave-v2` | lending | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 10 not-applicable, 11 insufficient |
| `compound-v3` | lending | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 10 not-applicable, 11 insufficient |
| `morpho-blue` | lending | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 10 not-applicable, 11 insufficient |
| `uniswap` | dex | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `curve-finance` | dex | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `quickswap` | dex | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `camelot` | dex | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `lido` | liquid_staking | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `rocket-pool` | liquid_staking | registry prt_ (resolved at seed) | `withheld` | `class_model_not_ready`, `required_dimension_insufficient` | prt_id_resolved_at_seed, thresholds_unset, gate_not_passed, no_dossier | 11 not-applicable, 10 insufficient |
| `convex-finance` | yield | registry prt_ (resolved at seed) | `category-not-supported` | `class_model_not_ready` | category_not_in_track | none (category not in track) |
| `yearn-finance` | yield | registry prt_ (resolved at seed) | `category-not-supported` | `class_model_not_ready` | category_not_in_track | none (category not in track) |
| `pendle` | yield | registry prt_ (resolved at seed) | `category-not-supported` | `class_model_not_ready` | category_not_in_track | none (category not in track) |
| `gmx-v2` | derivatives | registry prt_ (resolved at seed) | `category-not-supported` | `class_model_not_ready` | category_not_in_track | none (category not in track) |
| `makerdao` | stablecoin | registry prt_ (resolved at seed) | `category-not-supported` | `class_model_not_ready` | category_not_in_track | none (category not in track) |
<!-- /generated:catalog -->
