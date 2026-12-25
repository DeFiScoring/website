# Handoff: intelligence qualification, overnight (session `DFS-20261225-S10B`)

Continues [S10](./S10-local-ai-financial-intelligence.md). The branch contains #1418, which contains every commit of #1325, plus the fixes below. It has no migration and changes no product page.

**No issue may be closed on this work.** Each still needs a review by a person who did not write it. The owner decisions listed in the S10 handoff are still open and unset.

## What changed

Three separate reviewers attacked the tools. They had not written the code, but they were agents of this session, not people. What they found is fixed with tests, except three sandbox limits, documented in `docs/intel/sandbox.md`, and the known limits below.

| Boundary | What was still possible | Now |
|---|---|---|
| Answer keys | A script that rebuilds a key, exact copies of held-out files, and answers stated beside the same inputs could be retrieved | Excluded (policy version 5). Scored cases have inputs of their own |
| Stored index | An index made under an older exclusion policy was still served | Rebuilt or refused |
| Sandbox | A command that never started could look like a completed run. Credential files in subfolders were visible | Checked inside the sandbox first; hidden |
| Dropped or failed tasks | Passes that became errors did not count as broken | They count, and an improvement must hold with them counted |
| Mock results | A re-run, or a report with weaker settings, could hide a regression | Read separately, or not read |
| Independence | Another spelling of a name passed as another person | Refused, also when the name is not plain ASCII |
| Dates | Reports dated after the measurement, and approvals older than the evidence, were accepted | Refused |
| Recurrences | One that was refused once could be left out of the next request | Remembered |
| Repairs | Changing only an unusual kind of test file counted as a repair, also in a regression fixture | Refused |
| Accounting | Bridge IDs `7` and `"7"` were two messages, and misspelt options were ignored | Refused |

A fourth reviewer then compared the new behaviour with the old and found 12 side effects, such as older ledgers that no longer loaded and ordinary files read as documents. All are fixed. Ledgers written under the earlier rules (`rc/1`) load, but a cause confirmed under them must be confirmed again before a repair pattern can cite it.

## One improvement cycle, run for real

**Subject:** the rule that tells test files, documents and code apart. It is a deterministic program; no language model took part. A different agent wrote the labelled paths before it saw the rule, and also measured and verified. The author wrote only the correction.

1. **First round.** The first version of the fix read test files better (55 to 69 of 85), but broke 4 held-out paths. The cycle refused at `correction_not_verified`: the patch verifier could not take the patch or run Node. Both tools were fixed.
2. **Second round, new paths.** Patch verified in the real sandbox.

| Held-out paths read correctly | Before | After | Only paths the author had not seen |
|---|---|---|---|
| Test files | 76 of 97 | 86 | 64 to 73 of 84 (p = 0.012) |
| Documents | 73 of 98 | 90 | 41 to 43 of 50 (p = 0.5) |
| Code | 85 of 108 | 97 | 58 to 63 of 74 (p = 0.06) |

**Result: improved for test files, not shown for the other two. No gap closed, nothing promoted.** The gap finder saw no measurable gap, because the interval of the earlier version still reached the 80% target. The rule was changed twice more afterwards; that version has no independent measurement. Record: `test/fixtures/intel-path-classes/heldout/cohort-2026-12-25.json`.

## Index rebuilt

At `976c551c`: 3,993 files, 34,139 symbols, 4,508 edges. A separate Python check found every blob ID right, every symbol at its line, and none of 25 canaries. An update from 40 commits earlier equals a clean build. Rebuild after merging: `node tools/intel/code/cli.mjs index --store <folder outside the clone> --verify-clean`.

## CI qualification

| Suite | State |
|---|---|
| `intel-regression-fixtures` | **The only one that needs the full history.** Fails in a clone of depth 1, passes 86 of 86 in a full one (147 MB) |
| `intel-repair-replay`, `intel-negative-knowledge`, `intel-repository-comprehension` | Pass in a clone of depth 1 as well. `intel-repair-replay` then skips the rebuild of its corpus and says so |
| `intel-financial-invariants`, `intel-stress-benchmarks` | About 5 and 6 seconds instead of 16 each. All 242 and 238 checks and all 87 mutants kept, with the same check catching each |
| `intel-model-validation` | 289 of 293 on `main`, reproduced. It expected exactly four files in a folder that has since grown. Fixed here |

## What was not run

- **A real model.** None is installed or approved, and none was downloaded. The runtime was tested against a protocol server that holds no model, over TCP, a Unix socket and from inside the sandbox, including a server that is killed or runs out of memory.
- **Docker, Podman, other hardware, and real GitHub writes.**

## Known limits

- A patch that loosens a test and edits a comment in a code file passes the rule against test-only repairs. The independent review has to catch it.
- The patch verifier takes only requests marked synthetic, up to 512 KiB, and no contract files.
- `tools/intel/lib/admission.mjs` compares names without the new check for other spellings. It belongs to Session 09.

## Next actions

1. A person who did not write this: review the pull request, then record it on each issue.
2. Session 01: give one CI job `fetch-depth: 0` for `intel-regression-fixtures`. The other suites can be registered without it.
3. Sessions 01, 03 and 05: #1418, #1537 and #1663 all repair `intel-model-validation`. Whichever merges second should keep both sets of file names.
4. Session 09: `admission.mjs` can use `sameActor` from `tools/intel/lib/identity.mjs`.
