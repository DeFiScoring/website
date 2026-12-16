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

**Assembling.** `--print` writes the assembled file to stdout, and `--write` writes it to `CHANGELOG.md`. The notes go between two marker comments directly under `# Changelog`, highest number first and then by slug. The output depends only on the set of notes: the suite shuffles the input 200 times and compares bytes. Text outside the markers is never changed. With no notes and no markers, the file is returned unchanged, so this trial does not touch `CHANGELOG.md`. `--release` turns the notes into ordinary sections above the existing ones and deletes the note files. After that, `--base` does not report them as lost, because their headings are now in `CHANGELOG.md`.

**Publication.** The leading `_` keeps `_changelog/` out of both builds: `scripts/build-site.mjs` `ignored()` skips the directory for `dist/`, and Jekyll skips it for `_site/` because it is not a collection. `test/changelog.mjs` asserts this against `_config.yml` and against the publish manifest for both targets. `test/site-build.mjs` lists `_changelog` as never published, and `scripts/verify-pages.mjs` expects the trial note's path to return 404.

**What the suite covers.** `test/changelog.mjs` runs in `npm test`. It covers one fixture per failure under `test/fixtures/changelog/` and the determinism and byte-equality checks. It also uses a temporary Git repository: two branches that each add a note merge cleanly and assemble in order, and a third branch that reuses a file name conflicts on exactly that file. The CLI is exercised end to end. The suite checks the tool and the notes on the checkout. No CI step runs `--check --base` against a pull request's base yet; adding one is an owner decision.

**When `--union CHANGELOG.md` is still needed.** It is still needed when a merged branch adds a section to `CHANGELOG.md` directly. This applies to every branch opened before the trial, including #300, #308, #498, #499 and #500 until they move their sections into notes. It also applies to a release that runs `--write` or `--release` on more than one branch. Branches whose only changelog change is a new note never need it. If a union-resolved `CHANGELOG.md` stays in the result, run `node scripts/changelog.mjs --check` on it afterwards. A union merge can drop the blank line before a heading, interleave sections and keep two accounts of one change, and the check catches conflict markers and contradicting notes but not those side effects.

**Open for the owner (#598):** whether to adopt notes (A), union merging (B) or neither (C). If A: the order rule (number, as here, or merge order), and whether the assembled `CHANGELOG.md` is committed per PR or written at release. Committing it per PR brings the single insertion point back. Also whether a note is required per PR (`--expect`), and whether `--check --base` becomes a CI step that warns or one that blocks. The real trial also needs two PRs opened from the same main, each with one note, merged without updating either for the changelog.
