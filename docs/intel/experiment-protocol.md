# Controlled fine-tuning and adapter experiments: protocol (INT-071) — design only

- **Issue:** DeFiScoring/website#1139, session `DFS-20261219-INT-S24`.
- **Status:** provisional, **design only**.
- **Audited commit:** `681edb54`.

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
| `datasets.disjointness` | Item-digest intersection of training and evaluation. Once `checked`, it needs evidence and an overlap of 0 |
| `baselines` | Always `base_unchanged`, usually also `rag_only` (the same generation through the INT-042 retriever) |
| `evaluation` | The primary metric; an INT-067 paired comparison; `min_pairs` ≥ 30; `alpha` ≤ 0.05; a success criterion; `pre_registered: true` |
| `gates` | `INT-064 qualification`, `INT-066 negative tests` and `INT-040 regression fixtures`, all mandatory |
| `compute` | GPU hours, USD, hardware and maximum runs. **Zero while proposed**; an owner approval sets the amount |
| `rollback` | A plan; `revert_to: base_unchanged`; `artifacts_quarantined: true`. Promotion is INT-072's job |
| `risks`, `provenance` | Risks; author, time and references |
| `results` | Not allowed unless the design is approved, and then only `source_kind: measured` with evidence digests |

## Authorization

`authorize(protocol, action, { design_approval, approvals, now, request })` returns
`{ allowed, refusal?, detail }` and never acts.

The **resource actions** are `acquire_model`, `download_weights`, `use_dataset_for_training`,
`provision_compute`, `spend` and `train`. Each needs all of the following:
1. A valid protocol whose status is `approved_design`.
2. An owner design approval for this digest, given by someone other than the author.
3. An owner approval for this exact action and digest. Its approver must not be the author (the
   comparison ignores case and surrounding spaces), and it must be dated at or before `now` and
   unexpired.
4. Its own preconditions:
   - `train` and `use_dataset_for_training` need a trainable method, training rights `cleared` and
     disjointness checked;
   - `spend`, `provision_compute` and `train` need a non-zero budget, with the request within both
     the protocol's budget and the approval's.

`run_evaluation` needs only the approved design and an isolated evaluation set.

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
| `approval_expired` | Expired, dated in the future, or the clock is unreadable |
| `rights_not_cleared` | Training rights are still `pending` |
| `disjointness_not_checked` | The training/evaluation overlap is not checked |
| `budget_zero` | The protocol budget is zero |
| `budget_exceeds_approval` | The request exceeds the protocol's budget or the approval's |
| `method_not_trainable` | `rag_generation` or `prompt_only` cannot be trained |
| `evaluation_not_isolated` | The evaluation set is not evaluator-only, or answers are in the protocol |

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
- an owner design approval;
- owner approvals for each action, with a budget.

**Status at audit:** INT-062 and INT-051 are not merged, so none of these exist yet.

## Dependencies

| Issue | Status at audit | Use |
|---|---|---|
| INT-070 (#1138) | PR #1199 | training source |
| INT-023 (#1091) | PR #1156 (merged into #1150's branch) | training rights |
| INT-062 (#1130) | unclaimed | restricted held-out set |
| INT-067 (#1135) | PR #1189 | paired comparison |
| INT-064 (#1132) | PR #1185 | qualification gate |
| INT-066 (#1134) | PR #1194 | negative-test gate |
| INT-051 (#1119) | PR #1181 | base model registry |

## Limitations

- **Owner approvals are plain records.** They are not signatures; signed approvals and identities
  belong to INT-004 and INT-025.
- **Budgets are declared amounts.** Metering actual spend is out of scope.
- **The pilot is a proposal.** Its sample size and effect expectations are unvalidated, and it
  needs independent review of the protocol itself, as #1139's acceptance requires.
- **The linked architecture and register documents were not reachable from this session.**
