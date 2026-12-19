# Repair retrieval and held-out historical replay (INT-042)

Issue: DeFiScoring/website#1110. Status: **provisional**. This builds on INT-041 (PR #1184, rejected
solutions) and on the INT-040 layout (PR #1177). INT-036 (#1104) and INT-039 (#1107) are not built,
so this work uses its own stand-in interfaces (see "Dependencies").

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

## Data (`tools/intel/replay/data/`)

The data is built by `build-corpus.mjs` from the local git history up to audited commit
`681edb54`, plus a snapshot of issue titles (number, title and `created_at` only, fetched once on
2026-12-19 with the GitHub REST issues list). The suite rebuilds the files and checks they are
byte-identical.

| File | Contents | Who reads it |
|---|---|---|
| `corpus.json` | 546 repair records: non-merge commits that touch `worker/`, with time, subject, text files (binary and image assets dropped) and issue refs | retriever |
| `cases.json` | 321 cases: the issue title (written before the fix) as the query, the cutoff (the fixing commit's time) and the split. No fix commit, no gold files | retriever |
| `answer-key.json` | for each case, the fix commit and the gold files (the `worker/` files it changed), plus a canary string | evaluator only |
| `issues.json` | the reduced title snapshot | builder and evaluator |

A **case** is a commit that touches `worker/` and whose subject names exactly one issue (not a PR)
created before the commit.

The **split** is `tune` when the first byte of `sha256("int042-split:"+issue)` is below 64, and
`heldout` otherwise. That gives 62 tune and 259 held-out cases, over 36 and 127 issues. Splitting
by issue keeps every case of one issue on the same side.

**Relevance proxy:** a retrieved repair is relevant when it touched at least one gold file.

## Methods

| Method | Ranking |
|---|---|
| `system` | BM25F over the commit subject and changed-path tokens. Parameters live in `params.json`, chosen by grid search on the tune split only (24 settings, objective MRR@10): `k1 0.9, b 0.5, w_subject 1, w_path 2` |
| `lexical` | BM25 over the subject only (baseline) |
| `recency` | the most recent repairs first (baseline) |

Each method runs in two modes:
- **default**: every repair before the cutoff;
- **strict**: also excludes earlier commits that name the same issue. Earlier partial fixes of the
  same issue are legitimately available history, but they make the task easier, so the strict mode
  measures cross-issue retrieval.

All statistics come from records strictly before each cutoff: document frequencies, average lengths
and the candidate pool.

## Held-out results (259 cases, 127 issues)

These are the actual numbers from `node tools/intel/replay/evaluate.mjs` on 2026-12-19. They are
committed as `docs/intel/repair-replay-report.json`, and the suite checks that a rerun reproduces them
exactly.

| Method | hit@1 | hit@5 | MRR@10 |
|---|---|---|---|
| `lexical` | 0.351 | 0.479 | 0.401 |
| `lexical:strict` | 0.100 | 0.228 | 0.150 |
| `recency` | 0.043 | 0.170 | 0.093 |
| `recency:strict` | 0.027 | 0.093 | 0.057 |
| `system` | 0.382 | 0.502 | 0.433 |
| `system:strict` | 0.162 | 0.301 | 0.220 |

| Comparison | Mean Δ | 95% CI (issue bootstrap) | W / L / T |
|---|---|---|---|
| system vs lexical (hit1) | +0.031 | [-0.007, 0.072] | 16 / 8 / 235 |
| system vs lexical (hit5) | +0.023 | [-0.013, 0.060] | 13 / 7 / 239 |
| system vs lexical (mrr10) | +0.033 | [0.004, 0.064] | 42 / 20 / 197 |
| system vs recency (hit1) | +0.340 | [0.256, 0.421] | 94 / 6 / 159 |
| system vs recency (hit5) | +0.332 | [0.259, 0.399] | 101 / 15 / 143 |
| system vs recency (mrr10) | +0.340 | [0.266, 0.413] | 127 / 22 / 110 |
| system:strict vs lexical:strict (hit1) | +0.062 | [0.015, 0.110] | 22 / 6 / 231 |
| system:strict vs lexical:strict (hit5) | +0.073 | [0.025, 0.124] | 29 / 10 / 220 |
| system:strict vs lexical:strict (mrr10) | +0.069 | [0.031, 0.109] | 60 / 19 / 180 |
| system:strict vs recency:strict (hit1) | +0.135 | [0.076, 0.198] | 41 / 6 / 212 |
| system:strict vs recency:strict (hit5) | +0.208 | [0.146, 0.272] | 65 / 11 / 183 |
| system:strict vs recency:strict (mrr10) | +0.162 | [0.103, 0.225] | 83 / 20 / 156 |

The 95% intervals come from a bootstrap that resamples issues (2,000 resamples, fixed seed), so cases
of one issue move together.

**Run history, disclosed:** the first full run, before image and binary assets were dropped from the
corpus file lists, tuned \`w_path 1\` and gave \`system\` MRR@10 0.438 (default mode) and 0.219
(strict). The assets were dropped because names such as retina image files tripped the
intelligence tree's privacy scan. The tune split was then re-tuned, and the evaluation was re-run
once. No held-out number was used to choose anything.

**Reading:**
- `system` beats `recency` by a wide margin in both modes.
- `system` beats `lexical` clearly in strict mode, on all three metrics.
- In default mode the gain over `lexical` is small. Only MRR@10 has an interval that excludes 0;
  hit@1 and hit@5 do not.
- Most cases are ties.

## Contamination checks

Each check is reported by `evaluate.mjs`; exit 0 only when all pass. The suite plants each kind of
contamination and shows that the matching check fails.

| Check | What it rules out |
|---|---|
| `no_future_records` | A retrieved record at or after the cutoff |
| `fix_commit_never_retrieved` | The case's own fixing commit among the results |
| `statistics_from_records_before_cutoff_only` | A candidate pool (and therefore statistics) larger than the records before the cutoff |
| `strict_mode_excludes_same_issue` | A same-issue record in strict results |
| `answer_key_unreadable_by_retriever` | The retriever reading the answer key. Retrieval runs in a separate Node process under `--permission`, with reads limited to the corpus, cases, params, rejected records and code. A runtime probe confirms the key is unreadable, a control confirms the probe can read the corpus, and the retriever source never names the key |
| `canary_absent_outside_answer_key` | The answer key's canary appearing in the corpus, cases, retrieval output or retriever source |
| `split_disjoint_by_issue` | An issue present in both the tune and held-out splits |
| `params_tuned_on_tune_split_only` | Parameters whose recorded tuning-set digest is not the tune split's |
| `query_written_before_fix` | An issue title created at or after its fix |
| `fix_commit_not_in_query` | The fix commit's hash in a query |
| `disclosure_query_names_a_gold_file` | A disclosure, not a failure: 55 of 259 held-out titles name a gold file's module, which makes those cases easier |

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
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-repair-replay.mjs
```

## Dependencies

| Issue | Interface | Stand-in used here |
|---|---|---|
| INT-036 (#1104) | indexed engineering history | `build-corpus.mjs` reads git directly and freezes the result |
| INT-039 (#1107) | approved repair patterns | commits that touch `worker/`. These are knowledge candidates for evaluation only, not admitted repairs |
| INT-040 (#1108, PR #1177) | regression fixtures | not consumed yet. Fixture verdicts could later serve as stronger relevance labels |
| INT-041 (#1109, PR #1184) | rejected solutions | consumed directly: a separate `rejected` list, with the cutoff applied to `recorded_at` |
| INT-025 (#1093) | admission | records are served only with an admission, or with `includeCandidates` as used by the evaluator |

## Failure modes

| Failure | Behaviour |
|---|---|
| Invalid cutoff | `visible()` throws; it never returns the whole corpus |
| Retrieval process fails | `evaluate.mjs` throws with the exit code |
| Answer key made readable | `answer_key_unreadable_by_retriever` fails |
| History not available locally (shallow clone) | the rebuild check is skipped and reported; the frozen data is still used |
| Rejected record recorded after the cutoff | not listed |

## Limitations

- **Relevance is a proxy.** "Touched a file the fix touched" rewards file-level similarity. It does
  not show that the earlier repair would have helped. Recency gets credit for active files.
- **Queries are issue titles.** They are written before the fix, but some name the module (see the
  disclosure).
- **Subjects can be written in hindsight.** Commit subjects in the corpus were written when each
  commit was made, which is before the cutoff, so this is not leakage. Squash and rebase practice
  can still make history look tidier than it was.
- **Small, single-repository corpus.** The 546 repairs span about ten days of intensive work, and
  259 held-out cases over 127 issues is small; the intervals are wide.
- **Light tuning.** The tune split has 62 cases. The grid is small, and its best MRR@10 (0.345) is
  close to the defaults.
- **Not admitted.** The corpus has no admission (INT-025), and the evaluator lists rejected
  solutions as candidates.
- **No outside documents.** The linked architecture and register documents were not reachable from
  this session.
- **Review still needed.** Independent review by another session is required.
