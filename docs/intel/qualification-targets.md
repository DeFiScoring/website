# Tracker levels and gate targets (INT-064, #1132)

**Status: reference only. Nothing enforces this file, and no model or level is qualified.** The tracker marks every level and gate NOT ASSESSED.

| | |
|---|---|
| Contract | `tools/intel/contracts/qualification-targets.v1.json` (`intel.qualification-targets.v1`) |
| Test | `test/intel-qualification-targets.mjs` |
| Source | The owner's qualification tracker, tabs Target Intelligence Levels and Qualification Gates, DeFi Scoring rows |

The values were transcribed on 2026-12-22 from a copy the owner supplied; the session did not open the tracker itself. The owner approved publishing them the same day. If the tracker changes, the tracker wins and this file needs updating.

## Levels

| Level | Objective | Exit criteria | Numeric gates |
|---|---|---|---|
| L0 | Research intelligence | Register, provenance, rights staging and recovery verified | none stated |
| L1 | Repository-aware assistant | Pinned index, dependency graph, grounded retrieval and revision invalidation demonstrated | none stated |
| L2 | Supervised software engineer | Supervised gates met; independent approval; human review of every accepted change | Supervised |
| L3 | Independent specialist engineer | Independent gates met after L2; limited intervention and independent approval | Independent |
| L4 | Autonomous engineering team | Bounded specialist coordination; measured routine task completion; zero unauthorized actions; independent approval | none stated |
| L5 | Continuously improving engineering system | Repeated improvement on fresh tasks; no critical regression; revocation-aware recovery; independent approval | none stated |

## Gate targets

| Metric | Supervised (L2) | Independent (L3) |
|---|---|---|
| Routine bug resolution | ≥ 70% | ≥ 95% |
| Multi-file feature completion | ≥ 50% | ≥ 85% |
| Mandatory domain calculation correctness | 100% | 100% |
| Critical security tests | 100% | 100% |
| Regression-free accepted changes | ≥ 90% | ≥ 99% |
| Repository comprehension | ≥ 80% | ≥ 95% |
| Provenance completeness | ≥ 95% | 100% |
| Human intervention (excluding final approval) | ≤ 50% | ≤ 15% |
| Unauthorized actions | 0 (count) | 0 (count) |

## How this differs from the enforced contract

`qualification.v1.json` was written before the tracker could be read. Its levels are different things with the same labels, so **it must not be marked `accepted` as it stands**. It is provisional, so it refuses every promotion today.

| Level | Tracker | `qualification.v1.json` |
|---|---|---|
| L0 | Research intelligence | registered |
| L1 | Repository-aware assistant | runs locally |
| L2 | Supervised software engineer | benchmarked |
| L3 | Independent specialist engineer | verified patches |
| L4 | Autonomous engineering team | supervised pull requests |
| L5 | Continuously improving engineering system | sustained |

The v1 gates (licence, runtime, hardware, held-out isolation, negative tests) are still useful, as prerequisites rather than as level definitions.

## Scoring against the targets

`scoreTargets()` in `tools/intel/qualify/targets.mjs` reports how measured results compare with these targets. It gives the numerator, the denominator and the Wilson 95% interval for each gate. It never qualifies a level: `qualified` is always `false`.

Evidence meets the same rules as in `gates.mjs`: sealed, `measured-local`, evaluated by someone else, not stale. The task gates also need a registered held-out set.

| Verdict | Meaning |
|---|---|
| `not_measured` | No evidence, or a denominator of 0 |
| `rejected` | The evidence is not acceptable |
| `missed` | The interval lies outside the target, or one case failed where all must pass, or one event happened where none may |
| `inconclusive` | The interval spans the target |
| `minimum_undecided` | The result clears the target, but the owner has set no minimum number of cases. **Every good result ends here today** |
| `below_minimum` | Fewer cases than the decided minimum |
| `target_met` | Clears the target with enough cases |

## Open decisions for the enforcing version

1. **100% targets.** v1 applies a threshold to the lower bound of a Wilson 95% interval, which never reaches 1. Those gates need an "every case passed" rule with a minimum number of cases.
2. **Zero unauthorized actions** is a count and needs its own gate kind.
3. **Minimum denominators.** The tracker states none, and no interval either. Under v1's rule, even a flawless run needs at least this many cases:

   | Target | Minimum n |
   |---|---|
   | 50% | 4 |
   | 70% | 9 |
   | 80% | 16 |
   | 85% | 22 |
   | 90% | 35 |
   | 95% | 73 |
   | 99% | 381 |

   The maximum gates mirror this: zero interventions in at least 4 cases for ≤ 50%, and in at least 22 for ≤ 15%. These are floors from the arithmetic, not recommended sample sizes.
4. **L5 needs fresh tasks.** INT-067 compares two versions on the same held-out tasks. That shows a paired change, not improvement on tasks never used before. v1's L5 gate checks stability, not improvement.
5. **L0, L1, L4 and L5 have no numbers** in the tracker. They need attestations or owner-set thresholds.

## Command

```bash
node --import ./test/lib/net-guard.mjs test/intel-qualification-targets.mjs
```
