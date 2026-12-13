# Model change control (#185)

Code: `worker/lib/model-change.js`. Schema: `migrations/0025_model_change_control.sql`. Test: `test/model-change.mjs`.

This page covers model **parameters** held in the registry (#176). Code that computes features still ships through the normal release path and the #83 fixtures. Roles are role names, not people; role and step-up enforcement is #117. Until the admin flow exists (M3), each step runs as a reviewed, logged script that calls these functions.

## Which versions this applies to
It applies to a **change**: a new version for a family and class that has already had an active version.

The first version of a class reaches active through the class readiness gate (#186), which has its own reviewer sign-offs.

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
   - Candidate evaluations are recorded in lineage (#175) but never enter a snapshot or any public endpoint.
   - The impact report (`model-impact/1`) lists band changes per subject, abstention changes, coverage changes (assessed-dimension counts), the largest dimension moves and the shares.
   - The report is stored with its SHA-256 and a replay reference. The reference reads `pending` until the archived replay set (#245/#118) exists.
3. **Canary** (`startCanary`). The subset is `sha256(version_id|subject_id) < fraction`, so it is deterministic. Before the canary starts, the subset, entry criteria, exit criteria and three guardrail limits are written down:
   - `max_band_change_share`
   - `max_abstention_rate`
   - `max_evaluation_failures`

   The publication job takes `canary: { version_id, subject_ids }`. It serves those subjects on the candidate, marked `model_role: "canary"`, and everyone else on the active version.
4. **Guardrails** (`checkGuardrails`). Read the canary against an eligible control (`canaryVsControl`, S05-083): the active-served items of the same snapshot that had a previous label. A market move shifts both groups; only the canary's excess over the control (`excess_band_change_share`, `excess_abstention_rate`) is attributable to the candidate. With no eligible control the comparison is `null`, never 0. The declared guardrails still use the canary's own shares. Any breach records a guardrail event and halts the canary (`canary → rolled_back`); a halted version cannot be promoted.
5. **Promotion** (`promote`). The approval must still cover what ships (S05-081): the latest approved review must name the version that is active now as the one replaced (`review_base_changed` otherwise), and no model card may have been recorded for the candidate after that review (`card_changed_after_review`). Either case needs a fresh review. Then one batch does all of the following:
   - writes the promotion row with its changelog (`what`, `why`, `expected_effect`);
   - retires the previous active version;
   - activates the candidate;
   - records a class-gate event naming the new version.

   The next snapshot uses the new version. Where the label under the new version differs from the label the previous version gives **on the same features**, the item carries `attribution: { kind: "model_change", cause: "promotion", previous_version_id, previous_label, comparable }`. This lets consumers and alerts (#116) tell a model change apart from a market move. Where no model attribution applies, the item is compared with the cohort's latest snapshot before its as-of under the same version (S05-088): a band move with both sides rated is `input_change` (comparable); a move into or out of a data withholding (`below_onboarding_threshold`, `required_dimension_insufficient`, `sources_in_conflict`, `input_stale`) is `coverage_change` (not comparable). Both name `previous_snapshot_id` and `previous_label`. A re-run at an earlier cutoff never compares with a later snapshot.
   - `comparable` is true only when both versions rate the item, so the two labels are bands. A change that withholds an item, or rates one the previous version withheld, is attributed with `comparable: false` and must not be read as a band move.
   - Items whose label is the same under both versions, including items withheld by both, carry no attribution.
6. **Rollback** (`rollback`). One recorded rollback withdraws the active version (`active → rolled_back`) and restores the version it replaced (`retired → active`). It needs no deploy, and the next publication uses the restored version.
   - The schema allows `retired → active` only for the version the latest rollback row restores.
   - The next publication attributes items exactly as after a promotion, with `cause: "rollback"` and `previous_version_id` naming the **withdrawn** version, so a band reverting after a rollback is not read as a market move.
   - Snapshots produced by the withdrawn version stay readable, and their items show `model_withdrawn: true`. Because that marker can appear after publication, reads by id are cached for five minutes rather than as immutable.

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
- the content of an existing version's table. `row_counts` catches a dropped row, not a row and its count edited together; that is what review of the table is for.

**Open for the model owner.** Just above 80% the portfolio pillar and the concentration penalty disagree. The pillar bands the exact largest-holding share; the -50 `over_concentrated` adjustment compares the share after rounding to three decimals. A largest holding of 80.04% therefore takes the lower pillar value (63 instead of 73 in the fixture wallet) without the penalty, which applies only once the share rounds to 80.1%. The table pins this as it is today (80.00%: 678, 80.04%: 664, 80.10%: 614). Whether it is intended is not decided; changing it is a model revision.

## Candidate states
`candidateState` derives the display state from the registry state and the change-control records:

`draft`, `in_review`, `rejected`, `shadow`, `canary`, `halted_by_guardrail`, `promoted`, `rolled_back`, `retired`.

## Public reads
- `listTransitionsPublic(version_id)` is the body for `GET /api/v1/models/{id}/transitions`. It returns roles, reasons and times, no people. Routing waits for #200.
- `changelog(family_id)` returns one entry per promoted version, newest first, with the card reference and a withdrawn flag.

## Not set yet
- The number of shadow cycles, the canary fraction and the guardrail limits are arguments. The test uses fixture values only; real values follow baseline measurement (#247/#118).
- No AI-based gate is involved (#101).
