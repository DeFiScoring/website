# CI24 traceability: collector, backfill and failure records

Status: **self-assessment, not qualification.** This document maps the twelve
CI24 acceptance items to the code and tests of INT-010 (#1078), INT-011 (#1079)
and INT-012 (#1080), compared on 2026-12-22 with the Wave 14 specification. It is written by the session that
wrote the code. It is input for an independent reviewer. It does not qualify
anything.

The Master Register rows W14-CI24-01 to W14-CI24-12 stay **NOT EXECUTED**. CI24
asks for *independent* acceptance tests. The tests named here are the
implementer's own.

## Where the requirements come from

- **Architecture proposal** (Google Doc, v1.0, 17 December 2026), section
  "08 / Security and CI24 qualification". It defines CI24-01 to 12 in one line
  each. Its backlog item INT-010 is "CI24 qualification: all twelve independent
  acceptance tests pass".
- **Master Register**, tab Testing and Verification, rows W14-CI24-01 to 12.
  They hold a purpose and a status per item (all NOT EXECUTED, NOT STARTED).
- **Wave 14 acceptance specification**
  (`03_Independent_Collector_Qualification.tsv`): the required behaviour,
  fail-closed behaviour, acceptance test and evidence for each item. All rows
  are NOT_EXECUTED.
- This session could not open these documents. It worked from read-only exports
  the owner made on 2026-12-20 and 2026-12-22. The Muse W01R
  `02-ci24-control-mapping.md` has not been seen.

**Numbering.** The architecture document numbers its backlog differently from
the GitHub issues. Its "INT-009 trusted collector" is issue #1079 (INT-011)
here. Its "INT-017 historical reconciliation" is issue #1080 (INT-012). This
document uses the GitHub issue numbers.

## Summary

| Item | Requirement (architecture §08) | Here | Where |
|---|---|---|---|
| CI24-01 | Redirect credential isolation | Meets the acceptance test | collector |
| CI24-02 | Digest admission | Meets the acceptance test; other status names | collector |
| CI24-03 | Bounded streaming download | Partly: caps met, no advance on overrun is not | collector |
| CI24-04 | Bounded decompression, safe paths | Partly: limits met, no isolation or CPU limit | collector |
| CI24-05 | Secret redaction before persistence | Failure records meet it; **open conflict** in ingest | failures; ingest (INT-013/015) |
| CI24-06 | Transactional checkpoint semantics | Partly: cursor blocked since 1.2.0; no atomic store | backfill |
| CI24-07 | Strict UTF-8, bounded JSONL, closed schemas | Meets the acceptance test at the batch step | collector (via INT-007), failures, backfill |
| CI24-08 | Run, attempt, job, artifact attribution | Partly: jobs not bound, attempt approximate | collector |
| CI24-09 | Sidecar failure isolation | Not in these modules | INT-008/009 emitter (#1076, #1077) |
| CI24-10 | Stable assertion ids, duplicate rejection | Not in these modules; the collector enforces INT-007's check | INT-007 (#1075) |
| CI24-11 | Fixture schema and semantic validation | Not in these modules | regression fixtures |
| CI24-12 | Exact patch revision binding | Not in these modules | repair linkage |

"Meets" is the implementer's own reading, checked with own tests, which are in `test/intel-collector.mjs`, `test/intel-backfill.mjs`
and `test/intel-failures.mjs`. They run offline, with synthetic fixtures and
fake HTTP. None of them ran against GitHub.

## Item by item

### CI24-01 Redirect credential isolation

> Manually validate HTTPS redirects, strip credentials on origin change and
> reject unapproved destinations.

`downloadArtifact` (`tools/intel/lib/collector.mjs`):

- asks the API with `redirect: "manual"` and the token;
- accepts one redirect, only to `https:` and a host ending in a listed suffix
  (`redirect_hosts` in `collector-upload.v1.json`);
- follows it without the token, with `credentials: "omit"` and
  `redirect: "error"`, so a second redirect fails.

Tests (`test/intel-collector.mjs`):

- "token goes to the API with redirect: manual";
- "token is never sent to the storage host; that hop refuses further redirects";
- five "redirect to … is refused and not followed" cases;
- "a redirect without a location is refused";
- "a second redirect from storage is not followed".

Limit: the approved hosts are a suffix list. If GitHub moves artifact storage,
downloads are refused until the contract changes.

### CI24-02 Digest admission

> Require trusted expected digest; reject mismatch or unsupported algorithm.

- **The expected digest** is the `digest` field of the GitHub artifacts API
  listing. That listing is read with the token, never from the artifact.
- **No digest, or not `sha256:<64 hex>`:** refused as `digest-missing`, before
  any download.
- **Bytes that differ:** refused as `tampered`.

Tests:

- "a listing without a digest is refused before download";
- "a digest that is not sha256 is refused";
- "NT-T02-b: bytes that differ from the listed digest are refused as tampered".

**Settled by the specification.** It asks for a missing or unsupported digest
to be "UNVERIFIED and admission denied", and a mismatch to be
INTEGRITY_FAILURE. This collector denies both. It says `digest-missing` for
missing and unsupported alike, and `tampered` for a mismatch.

### CI24-03 Bounded streaming download

> Stream with actual byte limits; discard partial data.

`readBounded` reads the body in chunks and stops once it passes
`max_zip_bytes`. A `content-length` over the limit is refused without reading.
A listing over the limit is refused without a request. A refusal returns no
bytes.

The backfill also stops a call at `max_bytes_per_call` (500 MiB of artifacts).

Tests: the three "oversized: …" cases (listing, `content-length`, streamed body
without a length) and the two "CI24-03" cases in `test/intel-backfill.mjs`.

**Differences from the specification:**

- The cap is 50 MiB per artifact; the specification's provisional cap is 100.
- It asks for no whole-body buffer. The body is held in memory, up to the cap.
- It asks for no checkpoint advance on an overrun. The backfill records an
  oversized artifact as a `rejected:oversized` gap and moves on, because the
  artifact will never fit.

### CI24-04 Bounded decompression

> Aggregate and per-member limits; reject unsafe archives.

`inspectZip` checks the whole archive before anything is inflated:

- entry count;
- names: traversal, absolute, drive letter, backslash, control characters,
  length, depth and duplicates;
- symlinks, encryption and compression methods;
- declared sizes, the total and the compression ratio;
- overlapping or out-of-range data, and local and central headers that
  disagree.

`extractEntries` then inflates each entry with an output cap and checks its
size and CRC. Nothing is written to disk and nothing is executed.

Tests: the "archive:" group (bombs, ratio, size lies, CRC, headers, every name
rule), "CI24-04, two members under the entry limit but over the total", and
"artifact code is never executed".

**Differences from the specification:** limits are lower (1,000 entries, 200 MiB
in total) and the reason is `oversized`, not DECOMPRESSION_LIMIT. Inflation runs
in the collector's process, with no separate sandbox, CPU or wall-time limit.

### CI24-05 Secret redaction

> Redact before persistence, embeddings or model calls.

- **Failure records (#1078):** messages are redacted before they go into a
  record. Each record states how many redactions were made (`redactions`).
  This is tested in `test/intel-failures.mjs`. Until 2026-12-22 the
  specification's own fixture token passed through unredacted, because the
  pattern did not allow underscores. That is fixed and tested, and Stripe,
  Google and npm keys were added.
- **Collector (#1079):** the collector does not redact. It forwards the
  artifact's records to the ingest Worker, which classifies each record with
  INT-015 (`classifyRecord`).
- **Open conflict, not in these modules.** `docs/intel/ingest-api.md` says:
  "Records with a credential (`restricted`) are stored. Quarantine is the one
  place the architecture allows them … The processor (INT-017) redacts before
  writing evidence." The architecture document's §07 says: "Store only
  sanitized evidence. Quarantine means unqualified, not permission to persist
  secrets." Register row W14-CI24-05 also asks to review "quarantine
  persistence before qualification". The specification says a suspected secret
  "causes raw-content quarantine and write block" and "No raw content leaves
  quarantine", which reads as allowing raw content inside quarantine. The
  documents disagree. The owner
  should decide, and the decision belongs to INT-013 (#1081) and INT-015
  (#1083).

### CI24-06 Checkpoint integrity

> Do not advance completion on failed artifact retrieval. (§06: do not advance
> the checkpoint before durable admission or explicit terminal quarantine.)

What `tools/intel/lib/backfill.mjs` does:

- **Listing failures.** A failure to list runs stops the backfill as `failed`,
  keeping its cursor. Calling it again resumes at the same place.
  Tests: "a run listing that keeps failing stops as failed, keeping its
  cursor" and "failed: calling again resumes to the same records".
- **Rate limits.** The backfill pauses with `resume_after` and does not move
  past the artifact.
- **Cursor order.** The cursor is persisted only after a run's records,
  receipts and gaps are written to the store. Records are keyed by content, so
  replaying a run adds nothing twice.

- **Failed items (since 1.2.0).** A read or download that fails with a network
  error, 5xx, 401 or 403 stops the backfill as `failed`. The cursor stays on
  that run, and the next call retries it. Before 1.2.0 it became a gap and the
  cursor moved on, which failed the specification's test. Tests: the "CI24-06"
  cases, including a 503 on the final artifact.

**Gaps:**

1. **The checkpoint is not byte-identical after a failure.** The cursor is, but
   `state`, `last_error`, `stats` and `updated_at` are saved.
2. **No atomic compare-and-swap or fsync.** The caller persists the checkpoint,
   and no durable store exists yet.
3. **Permanent failures still advance.** Expired, missing (404) and refused
   artifacts (tampered, oversized, no digest) become gaps. The architecture
   allows "explicit terminal quarantine"; a reviewer should confirm that a gap
   record counts.
4. **"Durable admission" is not reached.** The backfill does not submit to the
   ingest Worker. Advancing only on its 200 or 202 is still to do, and waits
   for the record-kind gap under CI24-07.

### CI24-07 Strict parsing and closed schemas

> Strict UTF-8, bounded JSONL and closed schemas.

- **Collector to ingest (since 1.1.0):** UTF-8 is decoded in fatal mode. Every
  `.jsonl` entry must pass INT-007's `validateArtifact`: line length, record
  count, no BOM or CR, duplicate keys refused (`parseStrict`), closed fields
  and known versions. One bad record refuses the whole artifact.
  Tests: "a record INT-007 refuses makes the whole artifact refused" and "a
  duplicate key is refused, not resolved last-wins".
- **Failure and backfill records:** both have closed schemas. Unknown fields,
  kinds or versions are refused.
- **INT-007 records through the ingest validator (since 1.2.0):** the
  collector sends them in the INT-014 envelope (`tools/intel/lib/ci-envelope.js`),
  and the real handler accepts them when the INT-007 kinds are registered.
  Tests: "INT-013 handler: accepts INT-007 records (202), all 8 clean" and the
  "envelope:" checks. The ingest Worker is not wired yet, so its registry is
  still to be set up.

### CI24-08 Run, attempt and artifact attribution

> Bind exact run, attempt, job and artifact.

- **Artifact to run:** the listing must name the same run id, commit,
  repository and artifact name, and must not be expired or older than the age
  limit. These are the binding tests ("seven run, commit, name and attempt
  mismatches").
- **Records to run (since 1.1.0):** every INT-007 `provenance` and `run` record
  must name the same repository, commit and run id as the API, and every
  `attempt` record the same attempt. Tests: the three "records naming another
  run / commit / attempt are refused (CI24-08)" cases. A mutation check
  confirmed the run-id test fails when that binding is removed.
- **API records to runner records:** failure and backfill records carry
  `ci_run` and `ci_attempt`, the ids of the matching INT-007 records
  (`tools/intel/lib/ci-join.mjs`).

**Gaps:**

- **Attempt binding is approximate.** The artifacts API does not say which
  attempt uploaded an artifact. The collector requires the run to be on the
  expected attempt and the artifact to be created after that attempt started.
- **Jobs are not bound.** INT-007 names a job by its workflow key
  (`GITHUB_JOB`) and the API gives only the display name.

### CI24-09 to CI24-12

These are not in INT-010, INT-011 or INT-012:

- **CI24-09, sidecar failure isolation:** keeping the test exit status when
  telemetry fails is the emitter's job (`test/run.mjs` and
  `tools/intel/ci/emit.mjs`, #1076 and #1077).
- **CI24-10, assertion identity:** assertion ids and duplicate rejection are
  INT-007's (`assertionKey`, `duplicate_id` in `validateArtifact`). The
  collector enforces that check because it runs `validateArtifact`, but there
  is no duplicate-id test here.
- **CI24-11 and CI24-12, fixture validation and patch binding:** these belong
  to regression fixtures and repair linkage, which are not implemented in these
  modules.

## What a reviewer should do

1. Check the comparison above against the Wave 14 specification itself.
2. Write independent tests: not by this session and not reusing these
   fixtures. Use at least the negative cases the architecture lists: a
   cross-origin redirect, a missing or mismatched digest, an oversized
   download, zip traversal and bombs, secret leakage, a restart, malformed
   JSONL, an identity mismatch, a sidecar failure, a duplicate assertion, an
   invalid fixture and a stale patch.
3. Get the owner's decision on storing credentials in quarantine (CI24-05).
4. Only then update the register rows, with the reviewer's evidence.
