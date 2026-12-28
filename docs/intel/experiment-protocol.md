# Controlled fine-tuning and adapter experiments: protocol (INT-071) — design only

- **Issue:** DeFiScoring/website#1139, session `DFS-20261219-INT-S24`.
- **Status:** provisional, **design only**.
- **Audited commits:** original design `681edb54`, independent verification `54db5c99`.

**Nothing in this repository trains a model, acquires or downloads weights, provisions compute or
spends money.**
- `tools/intel/experience/experiment-protocol.mjs` validates protocols and answers one question:
  may this action happen now?
- The committed protocol, `protocols/xp-adapter-pilot-1.json`, is a **proposal**. Its budget is
  zero, its base model is not acquired, it has no results, and no approval exists for it.
- No experiment has been executed, and no capability is claimed.

## The protocol (`intel.experiment-protocol/1`)

A protocol pre-registers everything that decides the outcome before anything runs. Its digest
covers the design (everything except `digest`, `status` and `results`), so approving or
withdrawing a protocol does not change what was approved.

| Part | Requirement |
|---|---|
| `subject` | The method (`lora_adapter`, `full_finetune`, `prompt_only` or `rag_generation`) and a base model by INT-051 registry reference with its licence status. `acquired: false` in a design |
| `datasets.training` | The source: an INT-070 generation, using consolidated entries only. Also the item digest and count, and rights for use `training` (`pending`, or `cleared` with evidence digests) |
| `datasets.evaluation` | The INT-062 restricted held-out set, by digest. `access: evaluator_only`; `answers_in_protocol: false` |
| `datasets.disjointness` | Item-digest intersection of training and evaluation. A checked claim needs distinct pinned datasets, a positive training item count, evidence and zero overlap. The helper accepts either bare INT-062 task pins or `sha256:`-prefixed digests and matches them by digest |
| `baselines` | Always `base_unchanged`, usually also `rag_only` (the same generation through the INT-042 retriever). Each has a `frozen_digest`: `null` until its exact configuration is pinned |
| `evaluation` | The primary metric; an INT-067 paired comparison; `min_pairs` ≥ 30; `alpha` ≤ 0.05; a success criterion; `pre_registered: true` |
| `gates` | `INT-064 qualification`, `INT-066 negative tests` and `INT-040 regression fixtures`, all mandatory |
| `compute` | GPU hours, USD, hardware and maximum runs. Proposed designs have zero resource budget and zero runs. `estimate` is `measured` (GPU hours, peak memory, wall hours, evidence digests) or `unmeasured`: then the amounts are `null`, never a guess |
| `stop_conditions` | All eight conditions below, each with the text that applies to this experiment |
| `rollback` | A plan; `revert_to: base_unchanged`; `artifacts_quarantined: true`. Promotion is INT-072's job |
| `risks`, `provenance` | Risks; author, time and references |
| `results` | Not allowed unless the design is approved, and then only `source_kind: measured` with evidence digests |

## Authorization

`authorize(protocol, action, { design_approval, approvals, now, request })` returns
`{ allowed, refusal?, detail }` and never acts.

The **resource actions** are `acquire_model`, `download_weights`, `use_dataset_for_training`,
`provision_compute`, `spend` and `train`. Each needs all of the following:
1. A valid protocol whose status is `approved_design`.
2. An owner design approval for this digest, given by a named person independent of the author, at a valid UTC time at or before `now`.
3. An owner approval for this exact action and digest. Its approver must not be the author (the
   comparison ignores case and surrounding spaces), and it must be dated at or before `now` and
   unexpired.
4. Its own preconditions:
   - `acquire_model`, `download_weights` and `train` need a base model whose INT-051 status is
     `rights-qualified` or `qualified`;
   - `train` needs frozen baselines, and a measured estimate or an approval that says
     `accepts_unmeasured_estimate: true` (the first metered run is what measures it);
   - `train` needs `progress`, and no stop condition may be met;
   - `train` and `use_dataset_for_training` need a trainable method, training rights `cleared` and
     disjointness checked;
   - `spend`, `provision_compute` and `train` need a positive resource request with finite, nonnegative numeric amounts. The entire request must fit both the protocol budget and a single current approval. Training also needs a positive run allowance. When `progress` is given, what is already used counts against both.

`run_evaluation` needs a valid design approval, frozen baselines and an evaluator-only set pinned by digest. INT-062 controls access to the held-out artifacts.

### Stop conditions

`stopCheck(protocol, observed, now)` says whether a run must stop. A condition the host cannot state
counts as met. Stopping means: quarantine the artifacts and revert to `base_unchanged`.

| Condition | Met when |
|---|---|
| `protocol_changed` | The design digest is no longer the approved one |
| `approval_ended` | An approval expired or was withdrawn |
| `budget_reached` | Runs, GPU hours or spending reached the approved amount |
| `training_data_revoked` | A lesson, source or licence of the training set was revoked, or its right ended |
| `contamination_found` | A training item is also an evaluation item |
| `mandatory_gate_failed` | A mandatory gate failed, or did not run when due |
| `candidate_regressed` | The pre-registered comparison says `regressed` |
| `sample_complete` | The pre-registered number of pairs is reached. The result is judged once |

### Training rights

`trainingSet(generation, state, { at, notice })` in `knowledge-adapter.mjs` reads the durable logs. It
selects consolidated `do` lessons that nothing has revoked and whose INT-023 right `training` is
granted, for the lesson and for each source in the crosswalk. A right to retrieve is no right to
train. It returns the `datasets.training` pins. It builds no dataset.

### Refusals

| Refusal | Cause |
|---|---|
| `unknown_action` | An action outside the list |
| `protocol_invalid` | Fails `validateProtocol` |
| `protocol_not_approved` | Status is not `approved_design`, or there is no owner design approval for this digest |
| `approval_missing` | No approval for this action |
| `approval_for_other_digest` | The approval names another design |
| `approval_not_owner` | The approver's role is not `owner` |
| `approver_is_author` | The design's author approved it |
| `approval_expired` | Expired, dated in the future, or an approval date or the clock is invalid |
| `approval_invalid` | The approver identity, approval list or an action approval's budget fields are malformed |
| `rights_not_cleared` | Training rights are still `pending` |
| `disjointness_not_checked` | The training/evaluation overlap is not checked |
| `budget_zero` | The protocol budget or request is zero, or training has no run allowance |
| `budget_exceeds_approval` | The request exceeds the protocol's budget or the approval's |
| `budget_invalid` | Malformed request or an amount outside the finite nonnegative numbers |
| `method_not_trainable` | `rag_generation` or `prompt_only` cannot be trained |
| `licence_not_qualified` | The base model's licence is not qualified in INT-051 |
| `baseline_not_frozen` | A baseline has no `frozen_digest` |
| `estimate_not_measured` | The compute estimate is unmeasured, and no approval accepts that |
| `run_stopped` | A stop condition is met, or `progress` is missing |
| `evaluation_not_isolated` | The evaluator-only set is missing a valid manifest pin |

## The committed proposal: `xp-adapter-pilot-1`

**Hypothesis.** A small LoRA adapter, trained on an admitted experience generation, beats the same
base model with RAG over that generation on held-out repair tasks.

**Success criterion.** The adapter must beat `rag_only` with p < 0.05 (two-sided sign test) over at
least 100 pairs, with no mandatory gate failing.

**What it needs before anything can run:**
- an INT-051 qualified base model;
- INT-023 training rights for the generation's items;
- the INT-062 restricted held-out set;
- a disjointness check;
- both baselines frozen by digest;
- a measured compute estimate, or an owner who accepts a first run without one;
- an owner design approval;
- owner approvals for each action, with a budget.

**Status:** INT-062 and INT-051 have landed. This pilot still has no selected eligible model, dataset pins, or approval.

## Dependencies

| Issue | Status at audit | Use |
|---|---|---|
| INT-070 (#1138) | landed via #1199 | training source |
| INT-023 (#1091) | landed via #1150 | training rights |
| INT-062 (#1130) | landed via #1278 | restricted held-out manifest |
| INT-067 (#1135) | on main | paired comparison |
| INT-064 (#1132) | landed via #1185 | qualification gate |
| INT-066 (#1134) | on main | negative-test gate |
| INT-051 (#1119) | landed from the #1181 stack | base model registry |

## Limitations

- **Trusted inputs.** Callers authenticate owner identities and approval records, resolve dataset pins with INT-062, and verify evidence and rights through their authoritative registries before using this decision. This validator checks the supplied records and references.
- **Budgets are declared amounts.** The host meters runs, compute and spend and passes them in as `progress`. This module cannot check them.
- **Disjointness is by exact digest.** A reworded copy of an evaluation item is not found.
- **The pilot is a proposal.** Its sample size and effect expectations are unvalidated, and it
  needs independent review of the protocol itself, as #1139's acceptance requires.
- **Outside documents.** The linked documents were read from extracts the owner supplied on
  2026-12-22. They name no requirement for INT-071, so the GitHub issue is the specification. The
  architecture document is an older proposal with its own INT numbers: an INT number here always
  means the GitHub issue.
