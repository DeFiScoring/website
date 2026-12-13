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
