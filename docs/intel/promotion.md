# Comparative evaluation, promotion and rollback (INT-072)

- **Issue:** DeFiScoring/website#1140, session `DFS-20261219-INT-S24`.
- **Status:** provisional. Stacked on INT-070 (PR #1199).
- **Audited commit:** `681edb54`.
- **Nature:** internal engineering-intelligence tooling only. It is a pure module with no I/O, no
  network access, no model and no deployment. Promoting means appending an entry to a log value;
  nothing is installed, served or published.

## What it does

`tools/intel/experience/promotion.mjs` decides whether a **candidate** may replace the entry in
force, records accepted promotions in an append-only, hash-chained **promotion log**, and rolls
back to the last eligible entry when a revocation makes the current one ineligible.

Candidates (`candidate_kinds`):
- `experience_generation`: an INT-070 generation, verified with `verifyGeneration(gen, notice)`.
- `model_adapter`: a digest-bound INT-071 adapter descriptor
  `{ id, protocol_digest, trained_from, lessons, built_by, digest }`. No adapter exists; no
  training has been authorised or run.

The **baseline** is `baseline:unchanged`: no experience and the unchanged base model.

## decide()

`decide({ candidate, baseline, evidence, approval, notice, now, requester })` snapshots its input
once as plain data and returns `intel.promotion-decision/1`:

- `decision`: `promote` or `blocked`;
- `effective`: true only when there are no blockers at all;
- `blockers`: a list of `{ code, detail? }`;
- `decision_digest`: sha256 over the candidate digest and label, the baseline digest, the four
  evidence digests and the notice sequence. An approval must name this exact digest, so any change
  to the evidence, the baseline or a newer revocation notice voids an earlier approval.

Evidence has four parts, each digest-bound (the digest covers every other field) and dated:

| Part | From | Passes when |
|---|---|---|
| `comparison` | INT-067 (PR #1189) | it names this candidate and this baseline, the verdict is `improved`, and both `source_kinds` are `measured` |
| `qualification` | INT-064 (PR #1185) | every mandatory gate is `passed`; `contract_status` is `qualified` for the decision to be effective |
| `negative_tests` | INT-066 (PR #1194) | the suite is non-empty and every mandatory test is `passed` |
| `regression_fixtures` | INT-040 (PR #1177) | at least one fixture, and every verdict is `reproduced`, `open` or `pending` |

### Blockers

| Blocker | Meaning |
|---|---|
| `candidate_invalid` | Unknown kind, malformed, digest mismatch, or the generation fails verification for a reason other than revocation |
| `candidate_contains_revoked` | The candidate, one of its lessons, a lesson's source, the adapter's protocol or its training generation is revoked |
| `evidence_missing` | One of the four evidence parts is absent |
| `evidence_invalid` | An evidence part's digest does not match its content (edited after digesting) |
| `evidence_revoked` | An evidence part's digest is in the revocation notice |
| `evidence_stale` | Evidence older than 90 days (INT-064 `max_age_days`), dated in the future, or the clock is unparseable |
| `evidence_for_other_candidate` | Evidence names another candidate, or the comparison names another baseline |
| `comparison_not_measured` | A comparison source is `synthetic` or `mock` |
| `comparison_regressed` | The INT-067 verdict is `regressed` |
| `comparison_not_improved` | The verdict is `no_significant_change`, `insufficient_data`, `drift_detected`, `stable` or anything other than `improved` |
| `gate_failed` | A mandatory INT-064 gate failed |
| `gate_not_run` | A mandatory INT-064 gate did not run |
| `negative_test_failed` | A mandatory INT-066 negative test failed |
| `negative_test_not_run` | A mandatory negative test did not run, or the suite is empty |
| `fixture_not_passing` | An INT-040 fixture is `regressed_at_head`, `fix_not_verified`, `invalid` or similar, or there are no fixtures |
| `approval_missing` | No approval |
| `approval_for_other_decision` | The approval names another decision digest, or the role is not `owner` |
| `approval_expired` | Outside `approved_at` … `expires_at`, or dated after now |
| `approver_not_independent` | The approver is empty, or is the builder, the evaluator or the requester (case and surrounding spaces ignored) |
| `contract_provisional` | The INT-064 contract is not `qualified`. The decision can still be `promote`, but `effective` is false: a rehearsal at most |

Every blocker except `contract_provisional` makes the decision `blocked`. Today INT-064 keeps its
contract provisional and its `promote()` refuses, so **no decision made today is effective**.

## Promotion log

`newLog(mode)` creates a log in mode `effective` or `rehearsal`. Each entry carries `seq`, `prev`
(the previous entry's hash) and `hash` over its canonical JSON; `verifyLog` reports any edit,
reorder or removal.

`promote(log, decision, candidate, at)` refuses:

| Refusal | Meaning |
|---|---|
| `log_invalid` | The log fails `verifyLog` |
| `decision_blocked` | The decision is `blocked` |
| `decision_not_effective` | An effective log was given a rehearsal (provisional) decision |
| `candidate_mismatch` | The candidate is not the one the decision was made for |
| `baseline_not_current` | The decision's baseline is not the entry currently in force |

## Rollback

`rollback(log, { notice, reason, at })` moves to the most recent earlier promoted entry that is
still eligible under the notice: its candidate verifies, nothing in it is revoked and none of its
evidence is revoked. Ineligible entries are skipped and listed. When none is eligible it goes to
the baseline. At the baseline it refuses with `already_at_baseline`.

`reconcile(log, notice, at)` applies a newer notice: when the entry in force is no longer
eligible it rolls back and logs the reason, the notice sequence and the skipped entries;
otherwise it changes nothing. A rolled-back generation cannot be promoted again under that
notice, because `decide()` blocks it with `candidate_contains_revoked`.

## Dependencies

| Issue | Status at audit | Used as |
|---|---|---|
| INT-070 (#1138) | PR #1199 open (this PR is stacked on it) | generation candidates and `verifyGeneration` |
| INT-071 (#1139) | PR #1200 open | adapter descriptor shape; no adapter exists |
| INT-067 (#1135) | PR #1189 open | comparison verdicts and `source_kinds` |
| INT-064 (#1132) | PR #1185 open; its contract is provisional and its `promote()` refuses | gates, contract status, 90-day evidence age |
| INT-066 (#1134) | PR #1194 open | negative-test details |
| INT-040 (#1108) | PR #1177 open | regression-fixture verdicts |
| INT-029 (#1097) | claimed by S10, no PR | minimal notice: `{schema, sequence, issued_at, revoked[]}` |

## Tests

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-promotion.mjs
```

All inputs are synthetic: three generations built with `consolidate.build`, synthetic evidence and
approvals. No comparison has been run against a real model or a real generation.

## Limitations

- **No measured evidence exists.** Every comparison, gate run, negative-test run and fixture
  result in the tests is synthetic. Nothing here shows that any generation or adapter improves
  anything.
- **Evidence is trusted as reported.** `decide()` checks that evidence is digest-bound, fresh,
  for this candidate and not revoked; it does not re-run the evaluation. Signed evidence belongs
  to INT-064 and INT-029.
- **The approval is a record, not a signature.** Binding it to a verified identity belongs to the
  identity and signing work.
- **The log is a value.** Where it is stored and who may append to it is out of scope.
- **The linked architecture and register documents were not reachable from this session.**
- **Independent review is still required.** A same-session review agent does not count.
