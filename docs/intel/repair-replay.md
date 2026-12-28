# Repair retrieval and held-out historical replay (INT-042)

Issue: DeFiScoring/website#1110. Status: **provisional**. This builds on INT-041 (rejected
solutions) and INT-040 (regression fixtures). The held-out replay uses stand-ins for INT-036 (#1104)
and INT-039 (#1107), because it is frozen (see "Dependencies").

This is internal engineering-intelligence tooling. It is offline, involves no model, and makes no
network calls. Everything is measured on this repository's own history. **Nothing here qualifies a
capability.**

## What it does

Given a failure description and a cutoff time, the retriever returns:
- **repairs**: earlier repairs that may help, ranked, each with source provenance (the commit and its
  time);
- **rejected solutions** (INT-041) that had already been recorded before the cutoff, in a separate
  list. A rejection never appears among repairs.

The held-out replay asks whether the retriever would have surfaced useful earlier repairs for real
past fixes, using only what existed before each fix.

## Offering a repair at a revision

The retriever ranks by words, and matching words do not show that a repair fits. So its result is a
reading list. `tools/intel/replay/offer.mjs` answers the other question: which repair patterns
(INT-039) apply to this failure at this commit?

```bash
node tools/intel/replay/offer.mjs request.json --repo <clone>
```

The request holds the target revision, the INT-037 fingerprint, INT-007 artifacts, the INT-038
ledger, patterns, the INT-025 log with its head, fixtures and rejected solutions. Nothing is
offered at all when the failure itself is not established:

| Refusal | When |
|---|---|
| `malformed`, `revision_unknown`, `artifact_invalid`, `ledger_invalid` | An input is not valid, or the clone does not have the commit |
| `failure_unknown`, `failure_not_at_revision` | No artifact records this failure, or none does at the target commit |
| `failure_not_identified` | The fingerprint names no single failure, such as a bare `exit code 1` |
| `admission_log_invalid`, `admission_log_cut`, `admission_head_missing` | The log was edited, was cut short, or came without a head to compare with |

Each pattern is then offered, or withheld with every reason that applies:

| Withheld | When |
|---|---|
| `pattern_invalid`, `not_admitted` | The pattern was edited, or has no independent admission, or it was revoked |
| `repository_differs`, `failure_class_differs` | Another repository, failure kind or test assertion. The same words from another check do not count |
| `cause_not_confirmed_now`, `confirmation_differs`, `repair_differs` | The cause behind it is not confirmed now by the confirmation it cites |
| `repair_not_in_history`, `changes_differ_from_history` | git does not have the repair, or the repair changed other files than the pattern says |
| `repair_already_present` | The target already holds the change, so it did not prevent this failure |
| `code_differs_from_before_repair` | The code has moved on: git cannot apply the change as it is |
| `fixture_not_reproduced`, `defect_absent_at_revision` | The repair's regression fixture does not replay, or passes at the target: this is another defect |

An offer says how it matched: `same_failure`, or `same_check` when the assertion is the same and the
message is not. Its `gaps` name a missing fixture, and `unchecked_constraints` are the pattern's own
conditions for a person to judge. Rejected solutions about the same code, and earlier proposed or
attempted repairs, are listed apart and never as offers. The command changes nothing in the clone.

**Limits.** That a change applies does not prove that it repairs. git places a change by its
surrounding lines, so a copy of the same lines elsewhere in the file can match. No admitted pattern
exists for this repository yet, so only synthetic requests have been answered.

## Data (`tools/intel/replay/data/`)

The data is built by `build-corpus.mjs` from a fixed git range, plus a snapshot of issue titles
(number, title and `created_at` only, fetched once on 2026-12-19 with the GitHub REST issues
list). The suite rebuilds the files and checks they are byte-identical.

**The range is explicit:** `fe61a09b..681edb54`, using `--ancestry-path`, so only descendants of
the base are included, and the base itself is excluded. The base is excluded because in this
session's shallow clone it is the graft root, and git reports its whole tree (339 files) as its
change. An earlier version of this data included it as a fake repair (see "Run history").

With an explicit range, the data does not depend on clone depth. A full clone (fetched into a
scratch directory, no shallow file) and this shallow clone produce byte-identical data. The build
refuses when the base is missing, or when a commit in the range is a shallow graft. The suite
checks both behaviours on a synthetic repository cloned at different depths.

| File | Contents | Who reads it |
|---|---|---|
| `corpus.json` | 545 repair records: non-merge commits that touch `worker/`, with time, subject, text files (binary and image assets dropped) and issue refs | evaluator only; each retrieval process receives the records before its cutoff |
| `cases.json` | 321 cases: the issue title (written before the fix) as the query, the cutoff (the fixing commit's time) and the split. No fix commit, no gold files | evaluator only; each retrieval process receives its own case |
| `answer-key.json` | for each case, the fix commit and the gold files (the `worker/` files it changed), plus a canary string | evaluator only, after retrieval |
| `issues.json` | the reduced title snapshot | builder and evaluator |

**The corpus file holds every record, including each case's own fix.** The fix commit's time is
the case's cutoff. That is why no retrieval process opens the file: see "Isolation".

A **case** is a commit that touches `worker/` and whose subject names exactly one issue (not a PR)
created before the commit.

The **split** is `tune` when the first byte of `sha256("int042-split:"+issue)` is below 64, and
`heldout` otherwise. That gives 62 tune and 259 held-out cases, over 36 and 127 issues. Splitting
by issue keeps every case of one issue on the same side.

**Relevance proxy:** a retrieved repair is relevant when it touched at least one gold file.

## Methods

| Method | Ranking |
|---|---|
| `system` | BM25F over the commit subject and changed-path tokens. Parameters live in `params.json`, chosen by grid search on the tune split only (24 settings, objective MRR@10): `k1 1.6, b 0.75, w_subject 1, w_path 1` |
| `lexical` | BM25 over the subject only (baseline) |
| `recency` | the most recent repairs first (baseline) |

Each method runs in two modes:
- **default**: every repair before the cutoff;
- **strict**: also excludes earlier commits that name the same issue. Earlier partial fixes of the
  same issue are legitimately available history, but they make the task easier, so the strict mode
  measures cross-issue retrieval.

All statistics come from records strictly before each cutoff: document frequencies, average lengths
and the candidate pool. This is guaranteed by construction, because the retrieval process holds
no other records (see "Isolation").

## Isolation

Retrieval runs **once per case**, in a separate Node process under `--permission`. Its read grant
is only its own three code files (`retrieve.mjs`, `run-retrieval.mjs`,
`../memory/negative-knowledge.mjs`). It receives its whole input on stdin from the evaluator:
- the case (id, query, cutoff, issue);
- the corpus records strictly before the cutoff, which never include the fix commit;
- the INT-041 rejected solutions recorded before the cutoff;
- the parameters.

So a retriever that ignored the cutoff, or computed statistics over the whole corpus, would still
see nothing later than the cutoff. The process cannot open the corpus, the cases, the issues,
the parameters or the answer key. Runtime probes confirm each is unreadable, and a control
confirms the probe can read the process's own code.

The evaluator then:
- re-runs every case in-process on the same input and requires identical output
  (`rankings_reproduce_in_process`), so the reported rankings are exactly what the audited code
  produces;
- reads the answer key only after retrieval has finished.

The evaluator reads the rejected-solution records itself. It refuses a symbolic link or any
non-regular file in that directory. The retriever has no read grant on the directory.

## Held-out results (259 cases, 127 issues)

These are the actual numbers from `node tools/intel/replay/evaluate.mjs` on 2026-12-19, after the
review fixes. They are committed as `docs/intel/repair-replay-report.json`, and the suite checks
that a rerun reproduces them exactly.

**Lead with strict mode.** In 151 of the 259 held-out cases, an earlier commit of the same issue is
visible before the cutoff. In 111 of those, such a commit touched a gold file, so the default
mode partly measures "find the earlier commit of this issue". Strict mode removes those commits
and measures cross-issue retrieval.

| Method | hit@1 | hit@5 | MRR@10 |
|---|---|---|---|
| `system:strict` | 0.154 | 0.247 | 0.202 |
| `lexical:strict` | 0.104 | 0.235 | 0.154 |
| `recency:strict` | 0.027 | 0.093 | 0.057 |
| `system` | 0.402 | 0.486 | 0.439 |
| `lexical` | 0.355 | 0.483 | 0.406 |
| `recency` | 0.043 | 0.170 | 0.093 |

| Comparison | Mean Δ | 95% CI (issue bootstrap) | W / L / T |
|---|---|---|---|
| system:strict vs lexical:strict (hit1) | +0.050 | [0.008, 0.097] | 18 / 5 / 236 |
| system:strict vs lexical:strict (hit5) | +0.012 | [-0.032, 0.062] | 17 / 14 / 228 |
| system:strict vs lexical:strict (mrr10) | +0.048 | [0.013, 0.085] | 40 / 23 / 196 |
| system:strict vs recency:strict (hit1) | +0.127 | [0.072, 0.187] | 39 / 6 / 214 |
| system:strict vs recency:strict (hit5) | +0.154 | [0.090, 0.225] | 53 / 13 / 193 |
| system:strict vs recency:strict (mrr10) | +0.144 | [0.088, 0.204] | 73 / 22 / 164 |
| system vs lexical (hit1) | +0.046 | [0.008, 0.089] | 17 / 5 / 237 |
| system vs lexical (hit5) | +0.004 | [-0.022, 0.030] | 7 / 6 / 246 |
| system vs lexical (mrr10) | +0.032 | [0.004, 0.062] | 27 / 26 / 206 |
| system vs recency (hit1) | +0.359 | [0.285, 0.431] | 99 / 6 / 154 |
| system vs recency (hit5) | +0.317 | [0.238, 0.392] | 98 / 16 / 145 |
| system vs recency (mrr10) | +0.346 | [0.273, 0.414] | 123 / 22 / 114 |

The 95% intervals come from a bootstrap that resamples issues (2,000 resamples, fixed seed), so cases
of one issue move together.

**Reading:**
- `system` beats `recency` by a wide margin in both modes.
- Against `lexical`, `system` gains are small:
  - strict mode: hit@1 and MRR@10 have intervals that exclude 0, hit@5 does not;
  - default mode: the same pattern; MRR@10's lower bound (0.004) is close to 0, and
    wins/losses are almost even (27 / 26).
- Most cases are ties.
- These are three evaluations of one held-out set (see "Run history"), so the intervals overstate
  confidence somewhat.

**Branch ancestry, disclosed.** The cutoff is the fixing commit's committer time. A record can
therefore be visible because it was committed earlier on another branch, without being in the
fix's own history. That record existed before the fix, so this is not leakage, but the developer
on the fixing branch may not have had it. `node tools/intel/replay/disclose-ancestry.mjs`
measures this:
- `system`: 864 of 2,493 retrieved records (34.7%) are not ancestors of the fix;
- `system:strict`: 926 of 2,488 (37.2%).

**Run history, disclosed.** The held-out split has been evaluated three times.
1. **First run.** Image and binary assets were still in the corpus file lists. It tuned
   `w_path 1` and gave `system` MRR@10 of 0.438 (default) and 0.219 (strict).
2. **Second run.** The assets were dropped, because retina image names tripped the intelligence
   tree's privacy scan. The tune split was re-tuned (`k1 0.9, b 0.5, w_path 2`). This run gave
   0.433 and 0.220, and system vs lexical MRR@10 of +0.033 [0.004, 0.064]. That was the headline
   in the first version of PR #1197 and in the progress comment on #1110.
3. **Third run (this report).** A fresh-context review found two problems:
   - the shallow-clone graft root (`fe61a09b`, 339 files) was a fake repair that drove much of the
     default-mode gain. Without it, the reviewer measured system vs lexical MRR@10 at +0.023
     [−0.003, 0.051];
   - the retriever could read the whole corpus, including each case's fix.

   The base was then excluded by an explicit range, retrieval was moved to per-case truncated
   input, the tune split was re-tuned (the new best setting is 0.003 above the next one, so the
   choice is noisy), and the held-out split was evaluated once more.

   The review itself looked at held-out numbers. The decision to fix these defects was therefore
   made with knowledge of held-out results. The fixes were chosen because they are defects, not
   for their effect on the score, but the held-out set is no longer untouched.

## Contamination checks

`evaluate.mjs` reports each check, and exits 0 only when all pass. The suite plants each kind of
contamination and shows that the matching check fails.

| Check | What it rules out |
|---|---|
| `no_future_records` | A retrieved record at or after the cutoff |
| `fix_commit_never_retrieved` | The case's own fixing commit among the results |
| `retriever_given_only_records_before_cutoff` | Any retrieval process input that holds a record at or after the cutoff, the fix commit, a rejection recorded at or after the cutoff, or a record that differs from the corpus |
| `considered_equals_input` | A reported candidate pool that differs from what the process was given (minus same-issue records in strict mode) |
| `rankings_reproduce_in_process` | Reported rankings that differ from the audited code's output on the same input |
| `strict_mode_excludes_same_issue` | A same-issue record in strict results |
| `retriever_cannot_read_data_files` | A retrieval process able to read the answer key, corpus, cases, issues or parameters (runtime probes). A control requires the probe to read the process's own code, and the retriever source must not name a data file |
| `canary_absent_outside_answer_key` | The answer key's canary appearing in the corpus, cases, retrieval output or retriever source |
| `split_disjoint_by_issue` | An issue present in both the tune and held-out splits |
| `params_reproduce_on_tune_split` | Parameters whose recorded tuning-set digest is not the tune split's, that are not the best of their recorded grid, or whose recorded tune score a fresh tune-split run does not reproduce. Only the chosen setting is re-run, not the whole grid |
| `query_written_before_fix` | An issue title created at or after its fix |
| `fix_commit_not_in_query` | The fix commit's hash in a query |
| `disclosure_query_names_a_gold_file` | A disclosure, not a failure: 55 of 259 held-out titles name a gold file's module, which makes those cases easier |
| `disclosure_same_issue_history` | A disclosure, not a failure: 151 of 259 held-out cases have an earlier same-issue commit before the cutoff, and in 111 of those such a commit is relevant |

## Commands

```bash
node tools/intel/replay/evaluate.mjs
```

```bash
node tools/intel/replay/evaluate.mjs --tune --write
```

```bash
node tools/intel/replay/build-corpus.mjs --check
```

```bash
node tools/intel/replay/disclose-ancestry.mjs
```

The evaluation takes about 30 s, because it starts one restricted process per case. Tuning takes
about 2 minutes.

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-repair-replay.mjs
```

## Dependencies

These are the inputs of the held-out replay. The offer above uses the real modules.

| Issue | Interface | Stand-in used here |
|---|---|---|
| INT-036 (#1104) | indexed engineering history | `build-corpus.mjs` reads git directly and freezes the result |
| INT-039 (#1107) | approved repair patterns | commits that touch `worker/`. These are knowledge candidates for evaluation only, not admitted repairs |
| INT-040 (#1108) | regression fixtures | not consumed by the replay. Fixture verdicts could later serve as stronger relevance labels |
| INT-041 (#1109) | rejected solutions | consumed directly: a separate `rejected` list, with the cutoff applied to `recorded_at` |
| INT-025 (#1093) | admission | records are served only with an admission, or with `includeCandidates` as used by the evaluator |

## Failure modes

| Failure | Behaviour |
|---|---|
| Invalid cutoff | `visible()` throws; it never returns the whole corpus |
| Retrieval process fails | `evaluate.mjs` throws with the exit code |
| A data file made readable | `retriever_cannot_read_data_files` fails |
| A symbolic link in the rejected-records directory | `loadRejected` refuses it |
| Base commit missing from the local history | the build refuses; the suite skips the rebuild and reports it; the frozen data is still used |
| A shallow graft inside the range | the build refuses |
| Both ends present, but the path between them is cut | the build refuses: the audited range must hold 3,183 commits |
| Rejected record recorded after the cutoff | not listed |

## Limitations

- **Relevance is a proxy.** "Touched a file the fix touched" rewards file-level similarity. It does
  not show that the earlier repair would have helped. Recency gets credit for active files.
- **Some frozen repairs change only comments.** At least 7 of the 321 (`case-0003`, `0047`, `0048`, `0066`,
  `0098`, `0190`, `0311`) touch code files but change no code; 55 could not be checked in a clone with
  limited history. `repair-patterns` does not notice such a change either: it sees line counts, not text. Taking them out would change frozen data
  and the published figures, so it waits for the next freeze, which the owner decides.
- **Queries are issue titles.** They are written before the fix, but some name the module (see the
  disclosure).
- **Subjects can be written in hindsight.** Commit subjects in the corpus were written when each
  commit was made, which is before the cutoff, so this is not leakage. Squash and rebase practice
  can still make history look tidier than it was.
- **Small, single-repository corpus.** The 545 repairs span 2026-05-10 to 2026-12-19. 515 of them
  are from December, and every case cutoff falls between 9 and 18 December. 259 held-out cases
  over 127 issues is small, and the intervals are wide.
- **Light, noisy tuning.** The tune split has 62 cases and the grid is small. Its best MRR@10 is
  0.340, and the next two settings are within 0.003, so the chosen parameters are not well
  determined.
- **The held-out set has been used three times.** See "Run history".
- **Not admitted.** The corpus has no admission (INT-025), and the evaluator lists rejected
  solutions as candidates.
- **Outside documents.** The linked documents were read from extracts the owner supplied on
  2026-12-22. They name no requirement for INT-042, so the GitHub issue is the specification. The
  architecture document is an older proposal with its own INT numbers: an INT number here always
  means the GitHub issue.
- **Review still needed.** Independent review by another session is required.
