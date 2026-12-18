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
## Changelog notes (trial, #598)

Every PR that adds a section directly under the title of `CHANGELOG.md` conflicts with every other PR that does the same, so most stacked runs above needed `--union CHANGELOG.md`. #598 trials option A: one note file per PR, assembled in a fixed order and checked. It is a trial. Adopting it, and the open choices listed below, are the designated owner's decision.

**Writing a note.** Add one file, `_changelog/<issue-or-pr-number>-<slug>.md`. The file stem is the note's ID, and there is one note per number. Line 1 is the heading used today, `## Unreleased — <title> (#N)`, where the first reference is the file's number; more references may follow (`(#N, #M)`). Then a blank line and the body. A note has no front matter and no second heading. Do not edit `CHANGELOG.md` for a note. Two PRs that each add their own note merge cleanly. Two PRs that pick the same file name conflict on that file, which is how a duplicate shows up in Git.

**Checking.** `node scripts/changelog.mjs --check --base origin/main` fails (exit 1) on any of these:

| Code | Meaning |
|---|---|
| `bad-name` | the file is not `<N>-<slug>.md` |
| `front-matter`, `no-heading`, `bad-heading` | line 1 is not the `## Unreleased — <title> (#N)` heading |
| `id-mismatch` | the heading's first `#N` is not the file's number (conflicting key) |
| `empty-body`, `extra-section` | nothing under the heading, or a second `#`/`##` heading in one note |
| `duplicate-id`, `duplicate-heading` | two notes for one number, or two notes with one heading |
| `conflict-marker` | a `<<<<<<<`, `=======`, `>>>>>>>` or `\|\|\|\|\|\|\|` line in a note or in `CHANGELOG.md` |
| `duplicate-in-changelog`, `conflicts-with-changelog` | `CHANGELOG.md` already has a section with the note's heading, with the same body or a different one |
| `lost-entry` (with `--base`) | a note at the base is neither a note now nor a heading in `CHANGELOG.md` |
| `missing-note` (with `--expect N`, opt-in) | no note for #N |
| `markers`, `no-title` | the two marker comments are malformed, or the file does not start with `# Changelog` |
| `stale` (with `--require-current`) | the assembled block is not what `--write` produces |

With `--base`, a section added directly to `CHANGELOG.md` is reported as the warning `direct-section`. `--report` prints the same output and always exits 0. `--json` prints the result as JSON. An unreadable `--base` exits 2; it is never treated as a pass.

**Assembling.** `--print` writes the assembled file to stdout, and `--write` writes it to `CHANGELOG.md`. The notes go between two marker comments directly under `# Changelog`, in merge order: the note that landed most recently comes first, and notes that have not landed yet go above every landed note. Notes that landed in the same commit, or have not landed, are ordered by highest number first and then by slug. `--order number` uses that number rule throughout.

The landing order is read from the first-parent history of one ref, which `--check` and `--write` name in their output. Pass it with `--landed-ref`. The default is `origin/main` when the clone has it, otherwise `HEAD`. Use `HEAD` only on main itself or in a `pull_request` checkout, where `HEAD` is the merge commit and its first parent is main. On a PR branch that has merged main, `HEAD`'s history shows every note landed since the branch point as arriving in one "Merge origin/main into …" commit. Those notes then fall back to number order. A branch that ran `--write` that way committed an order main does not have: on main `6e55342e`, `--check --require-current` failed for that reason. For a given set of notes and landing ref, the output does not depend on the order the notes are read in: the suite shuffles the input 200 times and compares bytes. Text outside the markers is never changed. With no notes and no markers, the file is returned unchanged, so this trial does not touch `CHANGELOG.md`. `--release` turns the notes into ordinary sections above the existing ones and deletes the note files. After that, `--base` does not report them as lost, because their headings are now in `CHANGELOG.md`.

**Publication.** The leading `_` keeps `_changelog/` out of both builds: `scripts/build-site.mjs` `ignored()` skips the directory for `dist/`, and Jekyll skips it for `_site/` because it is not a collection. `test/changelog.mjs` asserts this against `_config.yml` and against the publish manifest for both targets. `test/site-build.mjs` lists `_changelog` as never published, and `scripts/verify-pages.mjs` expects the trial note's path to return 404.

**What the suite covers.** `test/changelog.mjs` runs in `npm test`. It covers one fixture per failure under `test/fixtures/changelog/` and the determinism and byte-equality checks. It also uses a temporary Git repository: two branches that each add a note merge cleanly and assemble in order, and a third branch that reuses a file name conflicts on exactly that file. The CLI is exercised end to end. A further fixture covers the landing ref. A PR branch merges main and then runs `--write`. With `--landed-ref HEAD`, the merged-in notes fall back to number order, which reproduces the defect. With the default ref, the branch writes exactly what main assembles after the PR lands, and `--require-current` passes there. The suite checks the tool and the notes on the checkout, including the committed region's merge order. That check needs the full history. On a shallow clone it prints `SKIP … (not run: …)`, and the total line says "1 not run": it is never counted as a pass. No CI step runs `--check --base` against a pull request's base yet; adding one is an owner decision.

**When `--union CHANGELOG.md` is still needed.** It is still needed when a merged branch adds a section to `CHANGELOG.md` directly. This applies to every branch opened before the trial. #300, #308, #498, #499 and #500 have since merged. On 2026-12-18, 14 open PRs still edited `CHANGELOG.md` directly. It also applies to a release that runs `--write` or `--release` on more than one branch. Branches whose only changelog change is a new note never need it. If a union-resolved `CHANGELOG.md` stays in the result, run `node scripts/changelog.mjs --check` on it afterwards. A union merge can drop the blank line before a heading, interleave sections and keep two accounts of one change, and the check catches conflict markers and contradicting notes but not those side effects.

**Owner decision (#598, 2026-12-16):** option A, with notes in merge order and a committed `CHANGELOG.md`. PRs add note files. The region is refreshed with `node scripts/changelog.mjs --write`, on main or on a branch that has merged current main, using the default landing ref.

**Still open for the owner:**
- whether a note is required per PR (`--expect`);
- whether `--check --base` becomes a CI step that warns or one that blocks;
- whether CI checks out the full history (`fetch-depth: 0`), so that the merge-order check runs there instead of being reported as not run.

The last two are edits to shared workflow files.
