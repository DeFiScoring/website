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
| `evidence_invalid` | An evidence part's digest does not match its content (edited after digesting), or its list of gates, tests or fixtures is not a list of objects |
| `evidence_revoked` | An evidence part's digest is in the revocation notice |
| `evidence_stale` | Evidence older than 90 days (INT-064 `max_age_days`), dated in the future, or the clock is unparseable |
| `evidence_for_other_candidate` | Evidence names another candidate, or the comparison names another baseline |
| `comparison_not_measured` | A comparison source is `synthetic` or `mock` |
| `comparison_regressed` | The INT-067 verdict is `regressed` |
| `comparison_not_improved` | The verdict is `no_significant_change`, `insufficient_data`, `drift_detected`, `stable` or anything other than `improved` |
| `gate_failed` | A mandatory INT-064 gate failed |
| `gate_not_run` | A mandatory INT-064 gate did not run, or the qualification lists no gates at all |
| `negative_test_failed` | A mandatory INT-066 negative test failed |
| `negative_test_not_run` | A mandatory negative test did not run, or the suite is empty |
| `fixture_not_passing` | An INT-040 fixture is `regressed_at_head`, `fix_not_verified`, `invalid` or similar, or there are no fixtures |
| `approval_missing` | No approval |
| `approval_for_other_decision` | The approval names another decision digest, or the role is not `owner` |
| `approval_expired` | Outside `approved_at` … `expires_at`, or dated after now |
| `approver_not_independent` | The approver is empty, or is the builder, the evaluator or the requester (case and surrounding spaces ignored), or one of those three is unknown and so could be the approver |
| `notice_invalid` | The revocation notice is malformed (for example `revoked` not a list). It fails closed: nothing is promoted under a notice that cannot be read |
| `contract_provisional` | The INT-064 contract is not `qualified`. The decision can still be `promote`, but `effective` is false: a rehearsal at most |

Every blocker except `contract_provisional` makes the decision `blocked`. Today INT-064 keeps its
contract provisional and its `promote()` refuses, so **no decision made today is effective**.

## Promotion log

`newLog(mode)` creates a log in mode `effective` or `rehearsal`. Each entry carries:
- `seq`;
- `prev`, the previous entry's hash;
- the log's `mode`;
- `effective`;
- `hash`, over the entry's JSON-normalised canonical form, so a log survives a JSON round trip.

`verifyLog(log, anchor?)` reports:
- any edit, reordering or removal inside the chain;
- an entry whose mode differs from the log's, which catches a rehearsal log relabelled as
  effective;
- a non-effective promotion in an effective log;
- malformed entries.

**Limit:** the chain is not keyed. Removing trailing entries, or rewriting the whole chain with
recomputed hashes, is detected only against an **anchor**: a `head(log)` (`length`, `hash`)
recorded outside the log. Signing that head belongs to INT-029 and the identity work.

`promote(log, input, at, { anchor? })` takes the same input as `decide()` and **runs `decide()`
itself**, so a hand-made decision object cannot be recorded. It refuses:

| Refusal | Meaning |
|---|---|
| `log_invalid` | The log fails `verifyLog` (against the anchor, when given) |
| `at_invalid` | The time is missing or not ISO UTC |
| `decision_blocked` | The decision is `blocked` |
| `decision_not_effective` | An effective log was given a rehearsal (provisional) decision |
| `baseline_not_current` | The decision's baseline is not the entry currently in force |

Each promote entry records the baseline it replaced.

## Rollback

`rollback(log, { notice, reason, at, anchor? })` follows the entries **actually in force**: from
the current entry to the one it replaced, then the one that one replaced, and so on. It stops at
the first entry still eligible under the notice: its candidate verifies, nothing in it is
revoked, and none of its evidence is revoked. Ineligible entries are skipped and listed. When none
is eligible, it goes to the baseline.

An entry that was itself rolled away from is never a target. For example, after g1 → g2 →
rollback to g1 → g3, rolling back g3 goes to g1, not g2.

It refuses:
- `already_at_baseline`;
- `notice_invalid`;
- `at_invalid`;
- `log_invalid`.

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
- **The log is a value.** Where it is stored, who may append to it and where its head is anchored
  are out of scope.
- **Evidence producers declare which gates and tests are mandatory.** An entry marked
  `mandatory: false` is not required. A fixed list of required ids belongs to INT-064 and INT-066.
- **The caller supplies `now`, and `rollback()` accepts whatever notice it is given.** Using the
  newest signed notice and a trusted clock is the caller's duty until INT-029 exists.
- **The linked architecture and register documents were not reachable from this session.**
- **Independent review is still required.** A same-session review agent does not count.
