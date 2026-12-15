# Integration evidence for stacked PRs

`scripts/integration-evidence.mjs` answers one question reproducibly: **do these branches, merged in this order onto this base, pass these suites?** It makes a throwaway worktree at `--base`, merges each `--merge` ref in order (local refs only: no fetch, no push), runs each `--suite` as `node --import test/lib/net-guard.mjs test/<suite>.mjs`, prints a JSON report, and removes the worktree. Nothing in the current checkout changes.

```bash
git fetch origin
node scripts/integration-evidence.mjs --base origin/main \
  --merge origin/<branch-a> --merge origin/<branch-b> \
  --union CHANGELOG.md --suite <suite> --suite <suite>
```

- The report gives each ref's commit, whether it merged, any conflicting files, and the resulting tree. Every suite gets its last `N/M` line and whether the network guard was preloaded.
- `--union <file>` resolves a conflict **in that file only** by keeping both sides (`git merge-file --union`), as for stacked CHANGELOG sections. The report lists each file resolved this way (`resolved_union`). Any other conflict stops the run with exit 1.
- The checkout's `node_modules` is symlinked into the worktree (`node_modules: true` in the report), so suites that import packages resolve them. A suite that exits non-zero without printing an `N/M` count is reported as `crashed`, with its first `Error …:` line, instead of the runtime banner. (Thanks to session 08, #436.)
- Exit status: 0 when every merge succeeds and every suite passes; 1 otherwise; 2 on bad arguments.
- **What it proves.** "Integrated" means merged locally and tested at the printed SHAs. It is not a claim that anything is merged on GitHub or deployed. Suites that need fixtures are fixture-only.

## Recorded runs (session 12, 2026-12-10)

| Base | Merged, in order | Suites | Result |
|---|---|---|---|
| `main` @ `727df06` | #405 @ `bfecfa5`, #369 @ `97ece4d`, #413 @ `33912c9`, #333 @ `32caa59`, #430 @ `bf91c18` (`--union CHANGELOG.md`; only CHANGELOG conflicted) | evidence-types 43/43, replay 51/51, evidence-store 46/46, ingest-contract 58/58, cohorts 97/97, source-monitor 74/74, freshness 42/42 | ok, tree `ed2f483` |
| #369 @ `97ece4d` | #405 @ `bfecfa5`, session 07's #377 @ `be0eb1c` | evidence-store 46/46, evidence-types 43/43, evidence-runtime 26/26, replay 51/51 | ok, tree `f57346e` |

To reproduce the first row:

```bash
B=origin/claude/hopeful-hopper-ti9onj
node scripts/integration-evidence.mjs --base 727df06 \
  --merge $B-194-credscan --merge $B-196-store --merge $B-197-ingest-main \
  --merge $B-198-cohorts --merge $B-201-monitor-main --union CHANGELOG.md \
  --suite evidence-types --suite replay --suite evidence-store \
  --suite ingest-contract --suite cohorts --suite source-monitor --suite freshness
```

The branch heads move as PRs are updated. To pin a run, pass commit SHAs instead of branch names.

## Reading open pull requests: stale results versus conflicts (#596)

`scripts/pr-readiness.mjs` reports, for a base and a set of open pull requests, which revision each was last tested on and whether that result still says anything about merging it now.

```bash
git fetch origin main 'refs/pull/*/head:refs/remotes/pr/*'
node scripts/pr-readiness.mjs --base origin/main --prs prs.json
```

`prs.json` holds, per pull request, its number, head SHA, the base it was last tested on (`tested_base`), its workflow runs and its check runs, built from three read-only REST calls listed in the script header. Per pull request it prints the merge result with the conflicting files, pair conflicts among the heads that merge cleanly, commits behind on the first-parent line, each counted workflow, the other failing checks, and one state:

| State | Meaning |
|---|---|
| `ready` | merges cleanly into the current base, and the newest run of every counted workflow succeeded on that base |
| `conflict` | a genuine merge conflict with the current base; staleness is listed as well |
| `failing` | the newest run of a counted workflow failed, was cancelled or was skipped |
| `missing-evidence` | a counted workflow has no run (`no_run`) or is still running; never counted as a failure or a success |
| `stale` | green, but only on an older base: update the branch and rerun |

- **Which checks count.** `readiness.counted_workflows` in `docs/branch-policy.json` (CI and Pages). Code scanning, the Cloudflare app and other check runs are listed and never change the state.
- **Before `ci.yml` is on main**, pull request runs are still named Tests and Security and quality, so CI shows `no_run` everywhere. Pass a copy of the policy with `"counted_workflows": ["Tests", "Pages", "Security and quality"]` via `--policy`. Run that way on 15 December 2026 against the 17 open pull requests into main (base `4f50091a`): 5 ready, 1 failing (#359), 1 stale (#684, one first-parent commit behind), 10 still running or without a Pages run, no merge conflicts, and pair conflicts listed for #359/#687/#692, #684/#685/#691, #670/#690 and #681/#682/#687.
- **Nothing is written to the repository.** Git runs with a temporary object directory and the repository's objects as an alternate. Pair merges wrap each clean tree in a throwaway commit with the base as parent, because Git 2.43 refuses bare trees as merge inputs. A Git error (missing object, unknown ref) exits 2 and is never recorded as a conflict.
- **Which revision a run tested.** Both Tests jobs write "Tested revision `<merge commit>` (base `<sha>`, head `<sha>`)" to their job summary, as the Pages build already did.

