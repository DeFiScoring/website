# Comparative evaluation, promotion and rollback (INT-072)

- **Issue:** DeFiScoring/website#1140, session `DFS-20261219-INT-S24`.
- **Status:** provisional. On main.
- **Audited commits:** original implementation `681edb54`, independent verification `54db5c99`.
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
  evidence digests, the notice sequence and a digest of its sorted unique revocation targets.
  Changes to the evidence, baseline or revocation targets require approval for the new decision.

The notice may be an INT-029 payload or the flat form; see `notice-adapter.mjs`. Evidence has four parts, each digest-bound (the digest covers every other field) and dated:

| Part | From | Passes when |
|---|---|---|
| `comparison` | INT-067 (PR #1189) | it names this candidate and this baseline, the verdict is `improved`, and both `source_kinds` are `measured` |
| `qualification` | INT-064 (PR #1185) | at least one mandatory gate is present and every mandatory gate is `passed`; an effective decision also needs the installed INT-064 contract to be `accepted` and the evidence to declare `qualified` |
| `negative_tests` | INT-066 (PR #1194) | at least one mandatory test is present and every mandatory test is `passed` |
| `regression_fixtures` | INT-040 (PR #1177) | at least one fixture, and every verdict is `reproduced`, `open` or `pending` |

### Evidence from the real producers

INT-067, INT-064, INT-066 and INT-040 each have their own report shape. `tools/intel/experience/evidence-adapter.mjs` turns a report into an evidence part, or refuses it with a code:

- `comparisonEvidence` recomputes the INT-067 comparison from its input.
- `qualificationEvidence` runs INT-064's own `assess()` for the requested level and every level below it.
- `negativeEvidence` checks the report's digest. A mandatory test that is missing, or that the report calls optional, counts as `not_run`.
- `fixtureEvidence` needs exactly one replay result for every fixture in the installed library.
- A comparison in which too many held-out tasks were excluded (`too_many_exclusions`) is refused: errors are left out of the verdict, so they can hide a regression.
- Qualification evidence carries the digest of the contract it was assessed with. It counts only if that is the installed, accepted contract. Which level a promotion needs is not decided: that belongs to INT-064 (#1132).

Each part keeps the producer's `source_digest` and the `input_digests` behind it (runs, cohorts, gate evidence), which the decision and the log entry carry as `evidence_sources`. The report's subject must be the candidate's digest.

### Blockers

| Blocker | Meaning |
|---|---|
| `candidate_invalid` | Unknown kind, malformed, digest mismatch, or the generation fails verification for a reason other than revocation |
| `candidate_contains_revoked` | The candidate, one of its lessons, a lesson's source, a crosswalk id of either (`record_ids`), the adapter's protocol or its training generation is revoked |
| `evidence_missing` | One of the four evidence parts is absent |
| `evidence_invalid` | An evidence part's digest does not match its content (edited after digesting), or its list of gates, tests or fixtures is not a list of objects |
| `evidence_revoked` | An evidence part's digest, or the digest of the report it came from, is in the revocation notice |
| `evidence_stale` | Evidence older than 90 days (INT-064 `max_age_days`), dated in the future, or the clock is unparseable |
| `evidence_for_other_candidate` | Evidence names another candidate, or the comparison names another baseline |
| `comparison_not_measured` | A comparison source is `synthetic` or `mock` |
| `comparison_regressed` | The INT-067 verdict is `regressed` |
| `comparison_not_improved` | The verdict is `no_significant_change`, `insufficient_data`, `drift_detected`, `stable` or anything other than `improved` |
| `gate_failed` | A mandatory INT-064 gate failed |
| `gate_not_run` | A mandatory INT-064 gate did not run, or the qualification lists no mandatory gates |
| `negative_test_failed` | A mandatory INT-066 negative test failed |
| `negative_test_not_run` | A mandatory negative test did not run, or the suite lists no mandatory tests |
| `fixture_not_passing` | An INT-040 fixture is `regressed_at_head`, `fix_not_verified`, `invalid` or similar, or there are no fixtures |
| `approval_missing` | No approval |
| `approval_for_other_decision` | The approval names another decision digest, or the role is not `owner` |
| `approval_expired` | Outside `approved_at` … `expires_at`, or dated after now |
| `approval_before_evidence` | Approved before the newest piece of evidence was produced |
| `approver_not_independent` | The approver is the builder, the evaluator or the requester (case ignored), or one of the four is missing or not a plain ASCII name, and so could be the same person under another spelling |
| `notice_invalid` | The revocation notice is malformed (for example `revoked` not a list) or has expired. It fails closed: nothing is promoted under a notice that cannot be read or that a newer one should have replaced |
| `contract_provisional` | The installed INT-064 contract is not `accepted`, or the evidence does not declare `qualified`. A passing decision is eligible for rehearsal only |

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
| `at_invalid` | The time is missing or not a real UTC instant to the second |
| `decided_at_another_time` | `now`, which ages and expiry are judged at, is not the time of the entry |
| `approval_reused` | This decision was promoted before, and its approval was given before the log's last entry. Promoting it again after a rollback needs a new approval |
| `decision_blocked` | The decision is `blocked` |
| `decision_not_effective` | An effective log was given a rehearsal (provisional) decision |
| `baseline_not_current` | The decision's baseline is not the entry currently in force |
| `notice_invalid` | The notice is malformed |
| `notice_sequence_regressed` | The notice's sequence is below the highest sequence recorded in the log |
| `notice_required` | A legacy log records a notice sequence without the revocation targets, and the caller omitted the complete notice |

Each promote entry records the baseline it replaced and the cumulative revocation state. Approvals for subsequent promotions must cover that state, including retained targets from earlier notices.

## Rollback

`rollback(log, { notice, reason, at, anchor? })` follows the entries **actually in force**: from
the current entry to the one it replaced, then the one that one replaced, and so on. It stops at
the first entry still eligible under the notice: its candidate verifies, nothing in it is
revoked, and none of its evidence is revoked. Ineligible entries are skipped and listed. When none
is eligible, it goes to the baseline.

After g1 → g2 → rollback to g1 → g3, rolling back g3 returns to g1. Each new rollback records the
exact sequence of the target promotion, so repeated promotions of a candidate keep their
respective evidence.

It refuses:
- `already_at_baseline`;
- `notice_invalid`;
- `notice_sequence_regressed`;
- `notice_required`;
- `at_invalid`;
- `log_invalid`.

`reconcile(log, notice, at, { anchor? })` checks the log and applies the notice. When the entry in
force becomes ineligible, it rolls back and records the reason, retained revocations and skipped
entries. When a notice advances the sequence or adds targets while the active entry remains
eligible, `changed` stays false and a new `notice` entry is still appended. Persist the returned
log in either case. Later rollback and promotion decisions use the recorded targets even when a
later notice omits them.

## Dependencies

| Issue | Status on 2026-12-23 | Used as |
|---|---|---|
| INT-070 (#1138) | landed via #1199 | generation candidates and `verifyGeneration` |
| INT-071 (#1139) | landed via #1200 | adapter descriptor shape; no adapter exists |
| INT-067 (#1135) | on main | comparison verdicts and `source_kinds` |
| INT-064 (#1132) | landed via #1185; its contract remains provisional | gates, installed policy status, 90-day evidence age |
| INT-066 (#1134) | on main | negative-test details |
| INT-040 (#1108) | landed via #1177 | regression-fixture verdicts |
| INT-029 (#1097) | landed via #1311 | the signed notice payload, through `notice-adapter.mjs` |

## Tests

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-promotion.mjs
```

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-promotion-evidence.mjs
```

The second suite runs the real INT-029, INT-040, INT-064, INT-066 and INT-067 modules on synthetic inputs, through the adapters, to a decision. The first suite uses three synthetic generations built with `consolidate.build` and synthetic
evidence and approvals.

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
- **Trusted notices and clocks.** Callers supply the newest verified notice and a trusted clock.
  Legacy logs can carry a notice sequence without its targets. Before using one, reconcile it with
  a complete authoritative notice.
- **Outside documents.** The linked documents were read from extracts the owner supplied on
  2026-12-22. They name no requirement for INT-072, so the GitHub issue is the specification. The
  architecture document is an older proposal with its own INT numbers: an INT number here always
  means the GitHub issue.
- **Independent review is still required.** A same-session review agent does not count.
