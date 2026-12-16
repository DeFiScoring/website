# Test-infrastructure verification, 2026-12-16 (S14 batch 5)

Scope: 20 acceptance items across #199, #206, #556, #568, #579, #580 and #593–#598.
Base: `main` @ `1fc15193`. Branch: `claude/gallant-clarke-365o9k-tests`.

The probes are in `scripts/verification/test-infra-probes.mjs`:

```bash
node scripts/verification/test-infra-probes.mjs [--root DIR] [--json] [--skip-slow]
```

Each probe checks one item from outside the existing suites. It reads the tree, calls that tree's own modules and mutates temporary copies. No probe calls a provider or the network, and every fixture involved is synthetic.

## Trees probed

| Tree | Revision | Pass | Finding |
|---|---|---|---|
| main | `1fc15193` | 14 | 6 (items 1, 5, 9, 11, 18, 19) |
| this branch | main + `263ceb53` | 16 | 4 (items 9, 11, 18, 19) |
| main + #696 (S01) | `d186a0ed` | 17 | 3 (items 1, 5, 19) |
| main + #698 (S01) | `c886c6bd` | 17 | 3 (items 1, 5, 18) |
| main + #696 + this branch | local merge | 19 | 1 (item 19, which #698 closes) |

#696 and #698 both contain main. Each conflicts with the other in `test/manifest.json` and `.github/workflows/tests.yml`, so they cannot be probed as one tree. Whichever merges second resolves the conflict. Once both PRs and this branch are merged, all 20 items pass.

## Items

| # | Issue | Item | Result | Evidence |
|---|---|---|---|---|
| 1 | #199 | Recorded fixtures name their source, capture date and permitted use | **Built here** | Before this branch, `recordedManifest()` wrote only a licence class. It now writes `source` (hosts taken from the credential-free request identities), `captured_at` and `permitted_use`. `verifyDataset()` rejects a recording that lacks any of the three. `test/replay.mjs` goes from 51 to 61 checks. No recorded dataset is committed. |
| 2 | #199 | Synthetic fixtures are marked | Pass on main | 12/12 datasets carry `provenance: synthetic`, licence class `synthetic` and the fixed disclaimer. All three relabelling mutations are rejected: disclaimer replaced, provenance set to `recorded`, provenance removed. This branch also rejects a synthetic dataset that has no generator seed. |
| 3 | #199 | Replay inputs and expected outputs are versioned together | Pass on main | One manifest holds `version`, `expect` and the hash of each input file. Dropping one recorded request fails with `hash_mismatch:responses.json`. |
| 4 | #199 | Replay is deterministic | Pass on main | All 12 generator scenarios regenerate byte-identically and match the files on disk. `test/replay.mjs` ran 3 times with identical check lines. |
| 5 | #199 | Randomized tests record their seed and reproduce failures | **Built here** | Added `test/lib/seed.mjs`: mulberry32, a literal default seed, a `TEST_SEED` override, and failure details that name the seed and the command that replays it. `test/ids.mjs` uses it; its stream is unchanged and its result is still 45/45. The 10 other PRNG suites use a literal seed, so a rerun reproduces any failure, but they do not accept `TEST_SEED`. `cap-math` and `reliability-coverage` are open in #928 and #925, so they move to the helper after those PRs land. No test draws from `Math.random` for its inputs. |
| 6 | #199 | Missing, stale, partial and corrected observations | Pass on main | Missing: `partial` and `provider-timeout`. Stale: `stale`. Partial: `partial` and `out-of-order-pages`. Corrected: `restatement` and `conflicting-sources`. All verify. |
| 7 | #199 | Timeout, invalid response and valid empty response are distinct | Pass on main | The expected outcomes are `unavailable/timeout`, `unavailable/malformed` and `observed_zero`. `provider-scenarios` passes 10/10. |
| 8 | #206 | Simulator covers finality, reorg, lag, wrong network and disconnect | Pass on main | `sim-chain` passes 120/120. Passing checks per condition: finality 16, reorg 11, lag 4, wrong network 4, disconnect 7. |
| 9 | #556 | Each test script is registered exactly once | Covered by #696 | On main there are no duplicates, but the manifest check exits 1: `test/pro-{acceptance,product,reports,review}.mjs` and `test/pro-{shell,ui}.cjs` are unclassified. With #696 or #698 applied, the check is clean. |
| 10 | #556 | A rename gives a useful failure | Pass on main | Renaming a runner suite gives `missing-file` and `unclassified`, naming both the old and the new file. |
| 11 | #556 | An unclassified new test fails CI before release | Covered by #696 | `test-manifest` is a SUITES entry, and a new unlisted file fails it. On main the suite already fails because of item 9, so a new file adds no separate signal. It passes once #696 lands. |
| 12 | #568 | Expected failures have signatures, owners, reviewers and expiry dates | Pass on main, owner input pending | The register has 16 entries. None is incomplete or uses a wildcard, and `validate()` reports no problems. The owner is recorded as the cited issue. All 16 reviewers are marked provisional. |
| 13 | #568 | Expired expected failures fail the required suite | Pass on main | With every allowance expired, `provider-scenarios` and `provider-matrix` each go from exit 0 to exit 1 and name the expiry. Both are SUITES entries. |
| 14 | #579 | Browser install recovery does not mask a failed check | Pass on main | A flaky install recovers on attempt 2. Three failed attempts exit 1 and say that no check ran. No browser check runs under `continue-on-error` or `\|\| true`, and none is chained into the install retry. |
| 15 | #579 | Traces are kept for failed checks and never shown as passes | Pass on main | `browserVerdict` handles 5/5 cases correctly: a failure, a newer failure after a success, a cancelled run and a skipped run are all "failed", and a preview success alone is "pending". The harness writes a first-failure capture, and `tests.yml` uploads it under `if: failure()` with 14-day retention. |
| 16 | #580 | Absent required inputs are recorded as unknown | Pass on main, pilot export pending | There is no `tvl ?? 0` default. `tvlOrNull` keeps an observed 0 and maps absent or invalid values to null. `validation-ops-adapter` passes 28/28 and `validation-pilot-cases` 44/44, with 14 passing checks about unknown inputs. The recorded pilot export has not arrived. |
| 17 | #593 | The runner reports complete totals before success | Pass on main | `classify` handles 6/6 cases correctly. Through `runSuite`, an exit-0 script with no total line is `incomplete`. `test/run.mjs` gates on the verdict, not the exit code. |
| 18 | #593 | Termination keeps diagnosable output | Covered by #696 | On main, a suite killed by SIGTERM after 2 PASS lines is reported as failed with "interrupted by SIGTERM after 2 check(s)". The runner has no per-suite timeout, though, and does not keep the name of the last check. With #696 both hold. |
| 19 | #596 | PR checks are tied to the revision expected to merge | Covered by #698 | On main, `tests.yml` runs on `pull_request`, whose default checkout is the merge ref. It has no `merge_group` trigger. #698 adds `ci.yml` with `pull_request` and `merge_group`, calling `tests.yml`. No workflow checks out the PR head instead, and there are no `pull_request_target` workflows. `ci-verdict` passes 78/78 on #698. |
| 20 | #597 | The `research_entry` rehearsal records the flag state | Pass on main | The flag is off in `_config.yml`. CI runs the flag-off control and a flag-on copy built into its own directory. Each run logs `research_entry=on\|off` with the site digest, and the job summary records it. The control fails if it is handed a flag-on build. |

## Owner-only

- **#568:** confirm the reviewer roles (16/16 provisional) and the maximum expiry window. Provide child issues so the 16 entries can stop citing #119.
- **#580:** export the pilot spreadsheet in the shape set out in the 2026-12-15 comment on #580. Until it arrives, nothing is described as measured.
- **#596 / #549:** in repository settings, require the "CI verdict" check and enable a merge queue on main. `merge_group` is inert until then.
- **#597 / #376:** turn `research_entry` on. The rehearsal evidence is in place.

## Blocked on merge order

- #696 and #698 conflict with each other. The second to merge resolves the conflict.
- Moving `cap-math` and `reliability-coverage` onto `test/lib/seed.mjs` waits on #928 and #925.
