# CI24 traceability: collector, backfill and failure records

Status: **self-assessment, not qualification.** This document maps the twelve
CI24 acceptance items to the code and tests of INT-010 (#1078), INT-011 (#1079)
and INT-012 (#1080) as of contract 1.1.0. It is written by the session that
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
- This session could not open either document. The wording below comes from a
  read-only export the owner made on 2026-12-20. The full acceptance
  specifications (Wave 14 `03_Independent_Collector_Qualification.tsv`, the
  Muse W01R `02-ci24-control-mapping.md`) were not available. The architecture
  document says: "Retrieve actual acceptance specifications before claiming
  qualification."

**Numbering.** The architecture document numbers its backlog differently from
the GitHub issues. Its "INT-009 trusted collector" is issue #1079 (INT-011)
here. Its "INT-017 historical reconciliation" is issue #1080 (INT-012). This
document uses the GitHub issue numbers.

## Summary

| Item | Requirement (architecture §08) | Here | Where |
|---|---|---|---|
| CI24-01 | Redirect credential isolation | Implemented, own tests | collector |
| CI24-02 | Digest admission | Implemented, own tests (stricter than the register row) | collector |
| CI24-03 | Bounded streaming download | Implemented, own tests | collector |
| CI24-04 | Bounded decompression, safe paths | Implemented, own tests | collector |
| CI24-05 | Secret redaction before persistence | Partly here; **open conflict** in ingest | failures; ingest (INT-013/015) |
| CI24-06 | Transactional checkpoint semantics | Partly: see the gap | backfill |
| CI24-07 | Strict UTF-8, bounded JSONL, closed schemas | Implemented, own tests | collector (via INT-007), failures, backfill |
| CI24-08 | Run, attempt, job, artifact attribution | Partly: jobs not bound, attempt approximate | collector |
| CI24-09 | Sidecar failure isolation | Not in these modules | INT-008/009 emitter (#1076, #1077) |
| CI24-10 | Stable assertion ids, duplicate rejection | Not in these modules; the collector enforces INT-007's check | INT-007 (#1075) |
| CI24-11 | Fixture schema and semantic validation | Not in these modules | regression fixtures |
| CI24-12 | Exact patch revision binding | Not in these modules | repair linkage |

"Own tests" means tests in `test/intel-collector.mjs`, `test/intel-backfill.mjs`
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

**Difference from the register.** Row W14-CI24-02 says a missing or unsupported
digest "stays unverified". This collector refuses it outright. That is
stricter, but a reviewer should confirm it is what was meant: some older
artifacts have no digest, and the collector cannot collect them.

### CI24-03 Bounded streaming download

> Stream with actual byte limits; discard partial data.

`readBounded` reads the body in chunks and stops once it passes
`max_zip_bytes`. A `content-length` over the limit is refused without reading.
A listing over the limit is refused without a request. A refusal returns no
bytes.

Tests: the three "oversized: …" cases (listing, `content-length`, streamed body
without a length).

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
rule) and "artifact code is never executed".

### CI24-05 Secret redaction

> Redact before persistence, embeddings or model calls.

- **Failure records (#1078):** messages are redacted before they go into a
  record. Each record states how many redactions were made (`redactions`).
  This is tested in `test/intel-failures.mjs`.
- **Collector (#1079):** the collector does not redact. It forwards the
  artifact's records to the ingest Worker, which classifies each record with
  INT-015 (`classifyRecord`).
- **Open conflict, not in these modules.** `docs/intel/ingest-api.md` says:
  "Records with a credential (`restricted`) are stored. Quarantine is the one
  place the architecture allows them … The processor (INT-017) redacts before
  writing evidence." The architecture document's §07 says: "Store only
  sanitized evidence. Quarantine means unqualified, not permission to persist
  secrets." Register row W14-CI24-05 also asks to review "quarantine
  persistence before qualification". The two documents disagree. The owner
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

**Gaps against the strict reading:**

1. **A failed download moves on.** It is retried twice (`transient_retries`),
   then recorded as an explicit `ci.evidence-gap` (`fetch-failed`), and the
   cursor moves on. The gap is durable and the artifact's receipt is not, so
   running the same range again retries it. Nothing retries it on its own. If
   CI24-06 means the cursor must not pass a failed retrieval at all, this is a
   gap.
2. **"Durable admission" is not reached.** The backfill writes to the store it
   is given, and does not submit to the ingest Worker. Wiring it to
   `buildIngestBatch` and `signIngestRequest`, and advancing only on a 200 or
   202 from the Worker, is still to do. It also waits for the record-kind gap
   under CI24-07.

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
- **Open gap, owned by INT-014 (#1082) and INT-013 (#1081):** the ingest
  validator routes each record on `record_type`, `schema_version` and
  `record_id`, and no INT-007 kind is registered. The real handler therefore
  refuses INT-007 records at line 2. Test: "INT-013 handler: INT-007 records
  are refused today (422)".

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

1. Get the Wave 14 acceptance specifications and compare them with the items
   above.
2. Write independent tests: not by this session and not reusing these
   fixtures. Use at least the negative cases the architecture lists: a
   cross-origin redirect, a missing or mismatched digest, an oversized
   download, zip traversal and bombs, secret leakage, a restart, malformed
   JSONL, an identity mismatch, a sidecar failure, a duplicate assertion, an
   invalid fixture and a stale patch.
3. Get the owner's decisions on the open points:
   - storing credentials in quarantine (CI24-05);
   - whether a failed retrieval may become a gap so the cursor can move on
     (CI24-06);
   - whether an artifact without a digest is refused or kept as unverified
     (CI24-02).
4. Only then update the register rows, with the reviewer's evidence.
