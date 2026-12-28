# Qualified experience consolidation (INT-070)

- **Issue:** DeFiScoring/website#1138, session `DFS-20261219-INT-S24`.
- **Status:** provisional.
- **Audited commits:** original implementation `681edb54`, independent verification `54db5c99`.
- **Nature:** internal engineering-intelligence tooling only. It is a pure module with no I/O, no
  network access and no model.

## What it does

`tools/intel/experience/consolidate.mjs` builds an **experience generation**
(`intel.experience-generation/1`) from approved lessons (`intel.lesson/1`). A generation is
immutable and digest-bound. Each one names its parent and the revocation sequence it was built
against. INT-072 compares, promotes and rolls back generations.

A lesson carries:
- a **kind**: `repair_pattern` (INT-039), `rejected_solution` (INT-041) or `guidance`;
- a **claim**, made of a subject, a polarity (`do` / `avoid`) and a statement;
- a **scope**: paths, `valid_from`, and optionally `valid_until`;
- **dependencies** on other lessons;
- **provenance**: sources, recorder and time.

The id (`ls1:`) covers the kind, claim and scope. The digest covers everything except itself.

## Rules

1. **Admission (INT-025).** A lesson enters only with an INT-025 admission record
   (`admissionRecord()`) of kind `lesson`, in state `admitted`, bound to its id and
   digest. INT-025's state machine calls that state `approved`, but its records say `admitted`;
   only that exact word admits. The reviewer must be neither the submitter nor the recorder; this
   comparison ignores case and surrounding spaces. A `revoked` record for the same id always wins,
   whatever its case, kind or digest.
2. **Rights (INT-023).** Use `rag` must be granted at build time. The adapter grants only when
   `evaluate()` returns `permitted: true`, for the lesson and for each source in the crosswalk.
3. **Validity.** A lesson that is expired or not yet valid at build time is excluded.
4. **Revocation (INT-029).** A lesson is excluded when its id is revoked, when one of
   its sources is revoked, or when anything it depends on is revoked or missing (transitively).
   The revocation sequence never decreases from parent to child. Each child retains the parent's
   revoked IDs and adds the current notice targets and revoked admissions. An omitted ID in a
   later notice does not restore it. Once the parent records a positive sequence, the child
   requires a notice.
5. **Conflicts.** These apply when two lessons have the same subject and overlapping scope, in both
   paths and time. Paths are compared part by part: `*`, `**`, `?`, `[…]` and `{…}` are patterns, `./` is
   ignored, and two patterns that may share a file count as overlapping:
   - **Opposite polarity is a contradiction.** Both lessons are kept, both are marked `contested`,
     and the pair is listed. Neither wins and they are never merged. `serve()` returns a contested
     lesson only as a contradiction with both sides and their sources, never as guidance or avoid.
   - **Same polarity is an overlap.** It is listed, and both lessons stay `consolidated`.
6. **Nothing is dropped silently.** Every input lesson is either included or listed in `excluded`
   with a reason.
7. **Snapshots and determinism.** Lessons are snapshotted once, as plain data. Input order does not
   change the digest.

## The real logs

`tools/intel/experience/knowledge-adapter.mjs` reads what `knowledge.mjs` `load()` returns: the
INT-022 crosswalk, the INT-023 rights ledger and the INT-025 admission log.

- In those logs an item is named by its **crosswalk id** (`int:knowledge:…`), and a signed notice
  names it that way too. So a lesson is first observed with `lessonObservation()`.
- `lessonInputs(lessons, state)` returns `admissions`, `rights` and `revoked` for `build()`. It
  replays the admission log. An approval counts only if the INT-026 reviewer gate allowed it.
- Each entry carries `record_ids`: the crosswalk ids of the lesson and of its sources. A notice that
  names one of them revokes the lesson, in the next build and in a generation already built.
- An item revoked in the log counts at once, before a notice about it is published.

**Open decision.** `reviewer-authz.v1.json` has no knowledge kind `lesson`, so the real reviewer gate
refuses every lesson. No lesson can be admitted until the owner says which role may review one. The
tests use an in-memory copy of that contract with the kind added.

`verifyGeneration(gen, notice?)` checks:
- the digest;
- that each entry's projected fields match its embedded lesson;
- dependencies;
- that conflicts recomputed from the embedded lessons match the stored records and statuses;
- that no lesson is revoked, directly or transitively, under the generation's own notice or a
  newer one, using the embedded lessons' sources and dependencies.

An old generation that fails verification under a newer notice is no longer eligible. INT-072 uses
this check when rolling back.

### Exclusion reasons

| Reason | Meaning |
|---|---|
| `invalid_lesson` | Fails `validateLesson` (schema, fields, id or digest) |
| `not_admitted` | No `admitted` record of kind `lesson` for this id |
| `admission_digest_mismatch` | Admission is for another version of the lesson |
| `reviewer_not_independent` | Reviewer is the submitter or the recorder |
| `rights_not_granted` | Use `rag` is denied or unresolved |
| `revoked` | The lesson, or its admission, is revoked |
| `revoked_source` | One of its sources is revoked |
| `revoked_dependency` | Something it depends on is revoked (transitively) |
| `dependency_missing` | Something it depends on is absent or excluded for another reason |
| `expired` | `valid_until` is at or before the build time |
| `not_yet_valid` | `valid_from` is after the build time |
| `duplicate` | The same id appeared twice; the first is kept |

### Refusals (no generation is built)

| Refusal | Meaning |
|---|---|
| `notice_sequence_regressed` | The notice's sequence is lower than the parent's, or the parent has a positive sequence and the build omitted its notice |
| `notice_invalid` | The notice is malformed, or had expired at `built_at` |
| `parent_invalid` | The parent fails `verifyGeneration` |
| `parent_after_build` | The parent was built after this build time |
| `built_at_invalid` | The build time is not ISO UTC |

## Dependencies

| Issue | Status at audit | Used as |
|---|---|---|
| INT-025 (#1093) | landed via #1326 | the flat record its `admissionRecord()` returns |
| INT-029 (#1097) | landed via #1311 | the signed notice payload, mapped by `notice-adapter.mjs` to `{schema, sequence, issued_at, expires_at, revoked[]}` |
| INT-022 (#1090) | on main | the crosswalk ids of a lesson and its sources |
| INT-023 (#1091) | on main | `evaluate()`, behind a `rights(id, use, at)` function |
| INT-026 (#1094) | on main; has no kind `lesson` | the reviewer gate's result in the admission log |
| INT-039 (#1107) | on main | lesson kind `repair_pattern` |
| INT-041 (#1109) | landed via #1184 | lesson kind `rejected_solution`, always `avoid` |
| INT-067 (#1135) | on main | used by INT-072, not here |

## Limitations

- **Synthetic verification.** The tests run the real crosswalk, rights, admission, reviewer and
  notice modules on synthetic lessons. No real lesson has been reviewed.
- **A source outside the crosswalk cannot be named by a signed notice** if it is written like `#759`.
  Such a source is revoked only through the lesson itself. Cite crosswalk ids where they exist.
- **Contradictions are only made visible.** They are not resolved. Resolving one needs a newer
  admitted lesson plus revocation of the losing side.
- **Conflicts are found by exact subject string.** Two subjects that mean the same thing but are
  spelled differently are not detected.
- **The notice signature is not checked here.** Signature verification belongs to INT-029.
- **A notice about one digest revokes the whole id here.** An experience source cites a record id
  without a version, so `notice-adapter.mjs` takes the stricter reading.
- **Revoked channel generations are not mapped.** They number sync releases, not experience
  generations. The publisher must list the records of a bad release.
- **A superseded lesson has no state of its own.** INT-025 has no such state; PR #1311 revokes the
  old record with reason `superseded`. Here it is excluded as `revoked`.
- **Outside documents.** The linked documents were read from extracts the owner supplied on
  2026-12-22. They name no requirement for INT-070, so the GitHub issue is the specification. The
  architecture document is an older proposal with its own INT numbers: an INT number here always
  means the GitHub issue.
- **Independent review is still required.**
