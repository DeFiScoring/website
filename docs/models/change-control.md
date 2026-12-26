# Model change control (#185)

History: `CHANGE_CONTROL_VERSION` 0.4.0 (2026-12-25): a suspension survives promotion and rollback, shadow runs need a real set of past cycles against the version being replaced, and a declared `canary_cycles` is checked. 0.3.0 (2026-12-23): after the governance cutover, promotion also needs a current independent validation (#527, migration 0065). 0.2.0 (2026-12-14): role-only actors and public-text checks, no self-promotion, guarded canary and post-promotion publication cycles, live legacy families under change control, rollback rehearsal record. 2026-12-14: canary publications must match the recorded plan; published-only lineage reads. 2026-12-15: promotion checks the #526 activation rule once a governance cutover is recorded. 0.1.0: first version.

Code: `worker/lib/model-change.js`. Schema: `migrations/0025_model_change_control.sql`. Test: `test/model-change.mjs`.

This page covers model **parameters** held in the registry (#176). Code that computes features still ships through the normal release path and the #83 fixtures. Roles are role names, not people; role and step-up enforcement is #117. Until the admin flow exists (M3), each step runs as a reviewed, logged script that calls these functions.

## Which versions this applies to
It applies to a **change**: a new version for a family and class that has already had an active version.

The first version of a class reaches active through the class readiness gate (#186), which has its own reviewer sign-offs.

Live legacy families (`wallet-credit`, `wallet-health-legacy`, `protocol-safety`) are outside the readiness gate, and the 0025 trigger does not cover them. The registry library applies the same order to them (`change_control_required`, see registry.md): only their first registration may go `draft → active`. A wallet or protocol change therefore also needs an evaluator for `runShadow` and the gate artifacts `promote()` checks; until both exist those families are frozen at their registered versions.

## Actors
Every actor is a role name (`^[a-z][a-z0-9_]{0,47}$`), never a person: `reviewChange`, `startCanary`, `checkGuardrails`, `promote`, `rollback` and the publication cycles refuse anything else with `bad_role`. Public text (rollback reasons, review reasons, changelog fields, transition reasons) may not contain an email or a link (`reason_contains_contact`). The role that authored a version cannot promote it (`self_promotion`), in addition to the reviewer ≠ author rule. Which roles may do what, and step-up, are #117 (S12).

**Roles and people.** One person can hold two roles, so a version can also be registered with `author_ref`, an opaque `sha256:` reference (`personRef()` in `worker/lib/model-people.js`). Its review (`reviewer_ref`) and its promotion (`actor_ref`) then need another person, in code and in the database (migration 0088). Such a version becomes active only through `promote()`, also the first one of its class. The references are kept in `model_version_people` and appear in no public record. A route must take the reference from the signed-in account, never from the request, and must register versions with it. No route registers, reviews or promotes yet. Its validation record (0065) must name the recorded author (`author_ref_not_recorded_author`), so the author cannot validate it by naming somebody else. A version registered without an author keeps the role checks only, and only before the governance cutover: after it, registration needs `author_ref` (`author_ref_required`), and a row written past the library is neither reviewed nor promoted (`author_unrecorded`). The legacy models are exempt. Not tied to a person yet: gate artifacts and gate decisions (0019), governance reviews (0045), the canary and the rollback, which name roles. Two accounts of one person count as two people here; the verified identity link (#238) is what tells them apart.

For a change, the database (not just the code) refuses each transition below until its preconditions are met:

| Transition | Requires |
|---|---|
| draft → shadow | An approved review row whose reviewer role differs from the version's author role |
| shadow → canary | A completed shadow run **and** a canary plan written first |
| canary → active | A promotion row (with changelog) **and** no guardrail event for the version |

## Steps
1. **Review** (`reviewChange`). Records the leaf-level parameter diff against the version being replaced, the card reference and a hash of the fixture results.
   - A review with no parameter change, or one by the author, is refused.
   - A review is refused when the candidate has no model-card artifact (`card_required`), or when its latest card is identical to the replaced version's (`card_not_updated`). "Updated card" is checked by content hash, not assumed from the reference.
   - A rejected change is retired.
2. **Shadow** (`runShadow`). Evaluates the candidate beside the active version on the same stored features for each listed cycle.
   - Candidate evaluations are recorded in lineage (#175) but never enter a snapshot or any public endpoint. `lineageChain(db, id, { published_only: true })` refuses an evaluation id that no published snapshot item names (`evaluation_not_published`); reconstruct and the reviewer export read chains this way.
   - A run over no subjects or no cycles is refused (`shadow_set_empty`), as is a repeated cycle (`shadow_cycle_repeated`) or one that is unreadable or later than the run (`shadow_cycle_not_past`).
   - The run may be repeated while the version is in canary, because promotion needs a run against the version that is active then (`shadow_base_changed`).
   - The impact report (`model-impact/1`) lists band changes per subject, abstention changes, coverage changes (assessed-dimension counts), the largest dimension moves and the shares.
   - The report is stored with its SHA-256 and a replay reference. The reference reads `pending` until the archived replay set (#245/#118) exists.
3. **Canary** (`startCanary`). The subset is `sha256(version_id|subject_id) < fraction`, so it is deterministic. Before the canary starts, the subset, entry criteria, exit criteria and three guardrail limits are written down:
   - `max_band_change_share`
   - `max_abstention_rate`
   - `max_evaluation_failures`

   A canary publication (`runPublicationJob` with `canary`) is refused with `canary_plan_mismatch`, before anything is evaluated or written, unless its subject ids equal the version's latest recorded plan and every planned subject is in the run.

   The publication job takes `canary: { version_id, subject_ids }`. It serves those subjects on the candidate, marked `model_role: "canary"`, and everyone else on the active version.
4. **Guarded canary cycle** (`publishCanaryCycle`). Publishes one canary snapshot from the **recorded** plan: the version must be in `canary` (`not_in_canary`), and a caller-supplied subset is refused (`canary_subset_from_plan_only`). It then calls `checkGuardrails` on the canary's excess over the eligible control (basis `excess_over_control`, negative excess read as 0); only when no control is comparable does it use the canary's own shares (basis `canary_only`). The basis is returned and written into any halt reason. `runPublicationJob` itself refuses a `canary` argument that does not match the recorded plan (step 3).
   The first cycle of a cohort has no earlier labels, so its band-change share is `null` and listed in `unmeasured`: it is not judged, not read as 0, and not counted as a canary cycle.
5. **Guardrails** (`checkGuardrails`). Read the canary against an eligible control (`canaryVsControl`, S05-083): the active-served items of the same snapshot that had a previous label. A market move shifts both groups; only the canary's excess over the control (`excess_band_change_share`, `excess_abstention_rate`) is attributable to the candidate. With no eligible control the comparison is `null`, never 0. `checkGuardrails` compares the observed values it is given with the declared limits; `publishCanaryCycle` passes the excess (step 4), while a direct caller may still pass raw shares. Any breach records a guardrail event and halts the canary (`canary → rolled_back`); a halted version cannot be promoted.
6. **Promotion** (`promote`). The approval must still cover what ships (S05-081): the latest approved review must name the version that is active now as the one replaced (`review_base_changed` otherwise), and no model card may have been recorded for the candidate after that review (`card_changed_after_review`). Either case needs a fresh review. Once the owner has recorded a governance cutover (migration 0045, #526), a version created after it also needs a review record and a 'Monitoring and review' card section (`gate_not_passed` otherwise; see tiers-and-review.md), and a current independent validation of exactly its parameters by a person who did not author it (#527, migration 0065; see [validation.md](validation.md)).
   - If the plan's exit criteria declare `canary_cycles`, that many judged canary snapshots must be published (`exit_criteria_not_met`). Other exit criteria are recorded for the reviewer and not computed.

   Then one batch:
   - writes the promotion row with its changelog (`what`, `why`, `expected_effect`);
   - retires the previous active version;
   - activates the candidate;
   - records a class-gate event naming the new version.

   The next snapshot uses the new version. Where the label under the new version differs from the label the previous version gives **on the same features**, the item carries `attribution: { kind: "model_change", cause: "promotion", previous_version_id, previous_label, comparable }`. This lets consumers and alerts (#116) tell a model change apart from a market move. Where no model attribution applies, the item is compared with the cohort's latest snapshot before its as-of under the same version (S05-088): a band move with both sides rated is `input_change` (comparable); a move into or out of a data withholding (`below_onboarding_threshold`, `required_dimension_insufficient`, `sources_in_conflict`, `input_stale`) is `coverage_change` (not comparable). Both name `previous_snapshot_id` and `previous_label`. A re-run at an earlier cutoff never compares with a later snapshot.
   - `comparable` is true only when both versions rate the item, so the two labels are bands. A change that withholds an item, or rates one the previous version withheld, is attributed with `comparable: false` and must not be read as a band move.
   - Items whose label is the same under both versions, including items withheld by both, carry no attribution.
7. **Post-promotion cycle** (`publishAfterPromotion`). The first publications under a promoted version run the promotion-stage guardrail with the limits declared in its canary plan, on model-caused shares only (`promotionObservations`: items carrying `model_change` attribution, so a market move does not count). A breach records a `promotion` guardrail event and calls `rollback` in the same step, as role `guardrail`. The published snapshot stays readable and is marked withdrawn; the next publication uses the restored version.
8. **Rollback** (`rollback`). One recorded rollback withdraws the active version (`active → rolled_back`) and restores the version it replaced (`retired → active`). It needs no deploy, and the next publication uses the restored version.
   - The schema allows `retired → active` only for the version the latest rollback row restores. Without migration 0046 that row can be reused later (a stale rollback): after the restored version is retired again by a newer promotion, a raw insert can reactivate it. The library refuses the edge. Migration 0046 also requires that no version of the family and class is active and that the restored version has not transitioned since the rollback; the rehearsal below shows the raw insert accepted without it and refused with it.
   - The next publication attributes items exactly as after a promotion, with `cause: "rollback"` and `previous_version_id` naming the **withdrawn** version, so a band reverting after a rollback is not read as a market move.
   - Snapshots produced by the withdrawn version stay readable, and their items show `model_withdrawn: true`. Because that marker can appear after publication, reads by id are cached for five minutes rather than as immutable.

## Suspended classes
While a class's latest gate event is `suspended`, `promote`, `publishCanaryCycle` and `publishAfterPromotion` are refused with `class_suspended`. A suspended class withholds every item, and the guardrails would read that as a failure of the version. `rollback` still works, because withdrawing a version must always be possible, but it carries the suspension to the restored version instead of recording `passed`. Only a gate decision recorded with `recordGateEvent` ends a suspension.

## Operating constraints seen in shadow and canary evaluation (S05-095)

Observed on the synthetic fixtures; not measured on real data.

- **Shadow cost.** `runShadow` evaluates the active and the candidate version for every subject in every cycle, and records one lineage evaluation per candidate decision. Two cycles of 25 subjects write 50 candidate evaluations (`test/model-change.mjs`). Size the cohort and cycle count with that row growth in mind.
- **Same features only.** Shadow and attribution compare versions on the stored features as of each cycle (`featuresAsOf`). A shadow run cannot show the effect of inputs that are not yet collected: classes whose licensed inputs are missing (`docs/models/phases.md`) stay withheld under both versions, and the impact report shows no change for them.
- **Canary subset.** The subset is a deterministic hash of version id and subject id below the fraction. Small cohorts give a subset whose size only approximates the fraction, so guardrail shares on a few items are coarse. The plan and guardrails must be written before the canary starts.
- **Attribution after a change.** After a promotion or a rollback, each publication evaluates the replaced or withdrawn version once more per item, to attribute model-caused changes. This cost lasts until the next change. Data attribution (S05-088) reads the previous snapshot's items once per publication.
- **Approval binding.** A candidate approved against one active version must be reviewed again if another promotion or a rollback happens first, or if its card is re-recorded (S05-081). Serialise changes per class.
- **Re-runs.** Re-running a cutoff reproduces the same snapshot id only while no evidence computed at or before that cutoff changes. Evidence learned later is ignored (S05-065).

## Wallet-score thresholds in code (#592)

The wallet score's thresholds are literals in `worker/lib/score.js`, not registry parameters, so the transitions above do not gate them. Two things do.

- **Boundary suite.** `test/score-boundaries.mjs` runs in `npm test`. It evaluates each ladder of the wallet score just below, at and just above every threshold, and the composite score at the boundaries of its four adjustments and of the 300 to 850 clamp. The account age is also taken a fraction of a day below each threshold, which pins that it is rounded down to whole days. Expected values are the table for the current version in `test/fixtures/score-boundaries.json`, keyed by `SCORE_MODEL_VERSION` (and by `FRESHNESS_REGISTRY_VERSION` and `ALERT_STATE_VERSION` for those rows). A version with no table fails the suite and the failure says so. Each table records how many rows each ladder has (`row_counts`), so a row removed from a ladder fails the suite instead of leaving it green with fewer checks.
- **Freshness and alert rows.** These tables pin part of their modules, not all of them. Freshness: the budgets of `price_observation`, `wallet_score` and `governance_votes`, and the clock-skew allowance. Alert state: one rule alarming below its trigger and one alarming above it, each with its clear level, and the default delta of a `score_change` rule.
- **Rule.** A change that moves a row is a model revision: bump the version and add a table under the new key in the same reviewed change. An existing version's rows are not edited to make a changed threshold pass. The asset-risk reference bands have no version yet; their rows are tied to `REFERENCE_BANDS.effective_from` and are reviewed again when it is set. Whether a change to the table needs a second reviewer is a branch-rule setting (#549), not something the suite can enforce.

When a threshold, a version constant or the table changes, run the mutation list and put its output in the pull request:

```
node scripts/score-mutants.mjs
```

It copies the scoring code to a temporary directory, applies one change at a time there (a comparison flipped between strict and inclusive, a clamp bound, a composite weight, a version constant) and runs the boundary suite. The checkout is never edited. Exit 0: every change failed a check in its own area. Exit 1: a change survived, so the suite has a gap. Exit 2: setup error, nothing concluded (the list no longer matches the code, the suite did not pass before any change, or the copy could not be made). It is not part of `npm test`; `test/score-mutants.mjs` only keeps the runner working, including its three exit codes.

Limits: the list is targeted, not every possible edit. Not pinned:

- the legacy four-pillar ladder in `worker/index.js` (#551, PR #300) and the protocol-score thresholds;
- the freshness budgets of the other five datasets (`supply_observation`, `protocol_catalog`, `sanctions_list`, `nft_floor`, `rwa_dossier_review`): a changed budget there passes this suite and needs no version bump to do so;
- in the alert rules, the default triggers of `health_factor` (1.5) and `liquidation_risk` (1.1) rules, dwell and the coverage grace period;
- ~~the content of an existing version's table~~: closed (#592, owner decision 2026-12-16). `BOUNDARY_TABLE_SHA256` in `worker/lib/model-registry.js` records the sha256 of each published table (`score_model`, `freshness_registry`, `alert_state`; comment keys excluded). The suite fails when a recorded table changes, and when any version older than the code's current one has no recorded hash. Editing a published version's thresholds therefore means a new version and a new table. Recording the hash is part of the change that publishes the version.

**Decided (#760, owner decision 2026-12-16): a candidate version, 2026.12.** Just above 80% the portfolio pillar and the concentration penalty disagree under 2026.11. The pillar bands the exact largest-holding share, but the −50 `over_concentrated` adjustment compares the share after rounding to three decimals. A largest holding of 80.04% therefore takes the lower pillar value (63 instead of 73 in the fixture wallet) without the penalty. The 2026.11 table keeps pinning this (80.00%: 678, 80.04%: 664, 80.10%: 614); a published table does not change.

The candidate `CANDIDATE_MODEL_VERSION = '2026.12'` in `worker/lib/score.js` compares the exact share in basis points. Above 8000 bp the penalty applies and exactly 8000 bp it does not, so 80.004%, 80.04% and 80.06% give 614 and 80.00% gives 678. Its table is `score_model["2026.12"]` in `test/fixtures/score-boundaries.json`, which also checks every case with the inputs in reverse order. Some wallets just above 80% drop 50 points under it.

**Added to the candidate (#146, owner decision 2026-12-19): expired-input exclusion.** Under 2026.12, `computeWalletScore` runs every dated input through `excludeExpiredInputs()` (`worker/lib/score-freshness.js`). This happens before the honest-score gate, the composite, the adjustments and coverage. An input that `freshness()` does not call usable (expired, unknown-age or invalid-age) turns its pillar into a neutral 50 (`real: false`, `excluded: <reason>`). Its weight then leaves coverage, and no adjustment reads it; for example, an excluded portfolio takes neither `multichain_user` nor `over_concentrated`. An excluded portfolio is not a footprint, either.

Which inputs are dated:
- **Governance:** the Snapshot read made by the call, dated at the read (`governance_votes`).
- **Caller-supplied inputs:** `computeWalletScore(..., { model, inputs: [{ input, pillar, dataset, as_of }], now })`, for callers that score from stored observations.

The other pillars carry no observation time yet, so they are reported as `undated`, not excluded. Their sources are read live by the call (portfolio, DeFi positions), or they are an immutable fact (first-transaction time).

The result carries a top-level `input_freshness: { excluded, stale, undated }`, under the candidate only. Pillar objects keep their shape. With every input in budget the candidate scores exactly as before. On the live route this rule therefore changes nothing until a pillar is fed from stored observations. Tests are in `test/score-boundaries.mjs` (`Exclusion:` checks), and mutants X01–X05 are in `scripts/score-mutants.mjs`.

It is **not served**. `computeWalletScore` evaluates it only when called with `{ model: '2026.12' }`, and every route still scores, stores and labels 2026.11. To serve it, the owner takes it through change control (#185) and the code then follows:

1. Register `wallet-credit@2026.12` in the registry (a `LEGACY_MODELS` entry with the 2026.11 parameter document plus `concentration_penalty: { threshold_bp: 8000, share: "exact" }`).
2. Record an approved review against 2026.11, with this table's hash as `fixtures_hash`.
3. Run a shadow comparison of the stored wallets under both versions, and record the run and a canary plan.
4. Record the promotion, retire 2026.11, and in the same reviewed change:
   - set `SCORE_MODEL_VERSION = '2026.12'`;
   - record the 2026.12 table hash in `BOUNDARY_TABLE_SHA256`;
   - update `methodology.md` (version and history) and `_config.yml` `model_version`.

Steps 2–4 are owner actions on live records. The wallet score has no shadow evaluator in `worker/lib/model-change.js` yet; that runner covers asset-risk families.

## Shadow privacy
Shadow evaluations are written to lineage (`model_evaluations`) and the impact report to `model_shadow_runs`; no public read returns either. `test/model-change.mjs` runs a shadow cycle and then reads every `/api/v1/models` path, every GET path in `V1_ROUTES` (through `handleV1`) and the snapshot reads (latest, by id, items, and the shadow evaluation ids used as snapshot ids). None contains a shadow evaluation id, the impact hash or impact fields, and outside the registry listing none names the shadow version. The registry listing shows the shadow version's state and parameter hash only. Whether draft and shadow versions should be listed at all is an owner decision. The lineage reader `lineageChain(evaluation_id)` would return a shadow evaluation if a future route accepted an evaluation id; such a route must check that the id is referenced by a published snapshot item (request to the lineage/snapshot owner).

## Rollback rehearsal record (2026-12-14)
Fixture versions only, in-memory D1 (node:sqlite shim), no deployment, no network. It is part of `test/model-change.mjs` (`rehearse()`), run once on the schema without migration 0046 and once on the full set.

Command:

```
node --no-warnings --import ./test/lib/net-guard.mjs test/model-change.mjs
```

Result: 89/89 checks passed. The suite prints the full record as one `REHEARSAL [...]` JSON line. Steps and observed results (identical on both schemas unless noted):

| Step | Observed |
|---|---|
| v1 `stablecoin-risk@1.0.0` active via readiness gate; two publications | baseline |
| v2 `1.1.0` (high floor 60 → 55): review, shadow, canary plan (fraction 0.4, limits 0.5 / 0.2 / 0) | plan subset 12 subjects |
| `publishCanaryCycle` with a caller subset | refused `canary_subset_from_plan_only` |
| `publishCanaryCycle` from the plan | 12 canary items = plan subset; basis `excess_over_control`; band-change excess 0.083; not halted |
| `promote` by the author role | refused `self_promotion` |
| `promote` by `model_owner`, then `publishAfterPromotion` | all items on v2; 2 items carry `model_change` / `promotion` attribution; model-caused share 0.08 ≤ 0.5; not halted |
| `rollback` (role `model_owner`) | v1 restored, v2 `rolled_back`, one rollback row, no deploy |
| Snapshot rows before vs after rollback | byte-identical (hash of every `risk_snapshots` × `risk_snapshot_items` row: `5234ace97b87f878…`) |
| v2's snapshot after rollback | readable; every item `model_withdrawn: true`; still names v2 and keeps its `promotion` attribution naming v1 |
| Next publication | all 25 items on v1, none withdrawn; equals an independent v1 evaluation of the same stored features (25/25, not read from attribution); the 2 reverted items carry `cause: "rollback"` naming v2 |
| Guardrails after rollback | no guardrail event invented for v2; v2 cannot run a canary cycle or be promoted (`not_in_canary`); v1 is not under a promotion guardrail (`no_promotion_record`) |
| v3 `1.2.0` (elevated 20, moderate 10), canary fraction 0.2, limit 0.3 | shadow showed 40 % movers; canary subset had 20 %; canary not halted |
| `publishAfterPromotion` on v3 | breach `band_change_share 0.4 > 0.3`; `promotion` event; rolled back by role `guardrail` in the same step; v3 reads `halted_by_guardrail`; its snapshot marked withdrawn |
| Next publication | all items on v1, attributed `rollback` of `stablecoin-risk@1.2.0` |
| Draft v4 as canary | refused `not_in_canary` |
| v4 promoted (v1 retired), raw `retired → active` for v1 reusing the last rollback row | without 0046: **accepted** (gap); with 0046: **refused**, also after v4 is retired by hand |
| Transition actors | every row names a role |

The limits and fractions are fixture values chosen to exercise the paths; real limits are unset until baseline measurement (#247/#118).

## Candidate states
`candidateState` derives the display state from the registry state and the change-control records:

`draft`, `in_review`, `rejected`, `shadow`, `canary`, `halted_by_guardrail`, `promoted`, `rolled_back`, `retired`.

## Public reads
- `listTransitionsPublic(version_id)` is the body for `GET /api/v1/models/{id}/transitions`. It returns roles, reasons and times, no people.
- `changelog(family_id)` returns one entry per promoted version, newest first, with the card reference and a withdrawn flag; served as `GET /api/v1/models/changelog?family=<family_id>`.
- Both are served by `worker/handlers/v1/models.js`, routed through `V1_ROUTES`. A link from methodology.md to the changelog is requested from its owner.

## Not set yet
- The number of shadow cycles, the canary fraction and the guardrail limits are arguments. The test uses fixture values only; real values follow baseline measurement (#247/#118).
- No AI-based gate is involved (#101).
