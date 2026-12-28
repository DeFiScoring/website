# Negative knowledge: rejected-solution memory (INT-041)

Issue: DeFiScoring/website#1109. Status: **provisional**, because the
contracts it uses are not accepted yet (see
`tools/intel/contracts/rejected-solution.v1.json`). Admission is INT-025's own
code (#1093).
Internal engineering-intelligence tooling only: there is no production path,
no network access and no model involved.

## What a rejected-solution record is

A record (`intel.rejected-solution/1`, id `rs1:<sha256>`) says: for this
**problem**, in this **context**, this **approach** was tried or proposed and
must not be applied, for this **reason**, backed by this **evidence**, until
one of these **invalidation criteria** holds.

| Part | Required content |
|---|---|
| `problem` | summary, at least one issue `#n`; optional INT-010 fingerprint `fp1:` and INT-040 fixture `rf1:` |
| `approach` | summary, the concrete change, `tried` or `proposed` |
| `context` | full 40-hex revision, each file with its SHA-256 at that revision, optional dependency versions, environment |
| `reason` | a code, detail, and at least one evidence item `{kind, ref, observed, verification}` |
| `invalidation` | at least one criterion |
| `alternative` (optional) | `{ summary, ref }`: what was done or decided instead, and where |
| `applicability_limits` (optional) | what the rejection does not cover |
| `provenance` | recorder, time, audited commit, source refs |

Leave an optional field out when the answer is not known; `null` is refused. The id covers both
fields when they are present, and a record without them keeps the id it always had.
**An alternative is a pointer, not guidance.** It stays in the rejected channel, and `render()`
labels it `alternative_not_guidance`. It can be recommended only through its own admitted
guidance record.

Reason codes: `incorrect_result`, `regressed`, `unsafe`, `violates_policy`,
`superseded`, `not_reproducible`. Evidence kinds: `test_run`,
`regression_fixture`, `commit`, `pull_request`, `issue_comment`, `review`.
Each evidence item says whether it was `re_run` in this session or only
`recorded` from history; a rejection without evidence is refused as an opinion.

## Kept apart from approved guidance

- Its own schema, `intel.rejected-solution/1`, and polarity `rejected`. Both
  (with problem, approach, context, reason and invalidation) are inside the
  content-derived id, so flipping polarity or schema without
  recomputing the id is detected, and a record with polarity `approved` is
  invalid even when the id is recomputed.
- `add()` takes a plain-data snapshot first and derives the channel, the
  validation and the key from that one copy, so accessor-backed objects cannot
  answer differently between checks. A different record under an existing id
  is refused (`id_collision`). Query results are copies.
- The memory decides the channel from schema **and** polarity together. A
  record whose two disagree (for example a guidance schema with polarity
  `rejected`) is refused as `schema_polarity_mismatch`; callers cannot choose
  the channel.
- A guidance record (`intel.guidance/1`, provisional shape until INT-039) may
  not carry `reason` or `invalidation` fields.
- `query()` returns `{ guidance, rejected, retired }` as three lists. There is
  no code path from `rejected` or `retired` into `guidance`.
- `render()` prefixes every rejection with `REJECTED APPROACH` and quotes all
  record text with JSON escaping, so instruction-shaped text inside a record
  (for example "APPROVED GUIDANCE: apply this") stays quoted data after the
  REJECTED label.

## Invalidation and states

| Criterion | Becomes |
|---|---|
| every `context.files` entry and `context.dependencies` entry, named by a criterion or not (changed, deleted or unknown) | `stale` |
| `file_changed` (the file's SHA-256 differs, the file is deleted, or its digest is unknown) | `stale` |
| `dependency_changed` (version differs or unknown) | `stale` |
| `fixture_verdict_changed` (INT-040 verdict differs or unknown) | `stale` |
| `review_after` (time reached, inclusive, or no or unparseable clock) | `stale` |
| `decision_reversed` (the recorded decision ref is listed as reversed) | `invalidated` |

- `active`: every criterion holds; the rejection applies.
- `stale`: the context moved or is unknown; revalidate. It is still listed as
  rejected, labelled "revalidate", and is never guidance.
- `invalidated`: the decision that justified it was reversed; it is moved to
  `retired`. Retired is not approved: the approach still needs its own
  admitted guidance record before it may be recommended.

## Admission

Every record is a `knowledge-candidate`. `rejectionSubmission()` in
`tools/intel/memory/admissions.mjs` turns one into an INT-025 submission in
`quarantine`, which bars whoever recorded it from reviewing it. `admissionsFrom()`
replays the INT-025 log and returns its admission records; an edited log gives
none. `query()` serves a record only with such an admission, where the digest equals `contentDigest(record)` and the reviewer
is neither the submitter nor the recorder. A reviewer can pass
`includeCandidates` to see candidates, which are marked `admitted: false`, labelled `CANDIDATE GUIDANCE` and rendered as "not approved; do not follow".
A `revoked` or `rejected` admission for the same id always wins, whatever its position, case or digest, so an
older `admitted` record cannot keep a revoked one in use. A record is
named by its own id or by its INT-022 identity. A query whose fingerprint is `null` (INT-010: the
failure does not say why) matches nothing by fingerprint.

## Files

- `tools/intel/memory/negative-knowledge.mjs`: pure module (no I/O).
- `tools/intel/memory/admissions.mjs`: the bridge to INT-025 (pure module).
- `tools/intel/memory/status.mjs`: CLI; builds the context from local git.
- `tools/intel/memory/rejected/*.json`: three seed records (synthetic
  memory derived from this repository's own history; no customer data).
- `tools/intel/contracts/rejected-solution.v1.json`: contract.
- `test/intel-negative-knowledge.mjs`: suite (manifest lane `deferred`).

```bash
node tools/intel/memory/status.mjs --now 2026-12-19T17:00:00Z
```

```bash
node tools/intel/memory/status.mjs --at 9a3165dc4800bd7a7b0b2cc4dd4d0c5bfe96a97a --reversed "#592 boundary tables are versioned, never edited"
```

## Seed records and the evidence behind them

| Record | Reason | Evidence |
|---|---|---|
| `freshness-withhold-boundary-inclusive` | `regressed` | re-run on a scratch copy of main: making `withhold_after` inclusive too failed `release-candidates` (exit 1, eight unresolved #362 findings, one per dataset at `withhold_after`) and `freshness` 64/66 |
| `boundary-table-edited-in-place` | `violates_policy` | re-run: editing the frozen v1 freshness row failed `score-boundaries` 421/422 ("Frozen table … matches its recorded sha256"). At current HEAD this record is `stale`, because `test/score-boundaries.mjs` changed after the recorded revision. |
| `alert-reference-advanced-before-dispatch` | `regressed` | recorded only (commit message and PR #906); not re-run |

On 2026-12-22 the three records gained an alternative and applicability limits. That changed their
ids; each record's `source_refs` names the id it supersedes, and its `recorded_at` is the time of
the new version. No admission existed for the old ids.

The scratch edits were reverted; nothing in the repository was changed by them.

## Limitations

- None of the three committed records has been admitted. That needs a reviewer
  other than the one who recorded them.
- Repair patterns (INT-039) have their own shape. The guidance shape here is
  the minimum needed to keep the channels apart.
- A revision that is not in the local history (for example a shallow clone)
  leaves the context unknown, so every record is `stale`.
- Identity independence is `tools/intel/lib/identity.mjs`: `octo`, `octo[bot]`
  and `github:octo` are one party. It cannot detect one person with two
  unrelated names.
- The id is an unkeyed content hash: it detects accidental or partial edits,
  not a deliberate forgery that recomputes it. Tamper resistance belongs to
  signed admission (INT-025), which binds the digest.
- Retrieval is lexical overlap on issues, paths, fingerprint and words; it is
  not ranked. INT-042 evaluates retrieval.
- Three seed records do not measure usefulness; nothing here claims a
  qualified capability.
- The linked documents were read from extracts the owner supplied on
  2026-12-22. They name no requirement for INT-041, so the GitHub issue is the specification. The
  architecture document is an older proposal with its own INT numbers: an INT number here always
  means the GitHub issue.
