# Trusted artifact collector (INT-011, #1079)

Status: **provisional**.

| Part | Where |
|---|---|
| Contract `intel.collector-upload/1.0.0` | `tools/intel/contracts/collector-upload.v1.json` |
| Library | `tools/intel/lib/collector.mjs` |
| Example workflow (**not active**) | `docs/intel/collector.workflow.example.yml` |
| Test | `test/intel-collector.mjs` |

This is part of the internal engineering intelligence system (#1069). It is not customer-facing. No workflow is added under `.github/workflows`, and no secret, environment or required check is created or changed. The library downloads one CI artifact, checks it, and builds a signed upload envelope. It does not send the envelope anywhere: the ingest Worker is INT-013. INT-012 (backfill) calls `collectArtifact` for historical runs.

## What it guarantees

| Guarantee | How | Refusal |
|---|---|---|
| Only listed workflows are read | `run.path` must be in `trusted_source.workflow_paths`, checked **before** any request | `untrusted-workflow` |
| The run is finished and in this repository | `status == completed`, `repository.full_name == repo` | `run-not-completed`, `repo-mismatch` |
| The artifact belongs to this run, commit, name and attempt | `workflow_run.id`, `workflow_run.head_sha`, the expected name, and the run's attempt with `artifact.created_at >= run.run_started_at` | `mismatched` |
| Old or expired artifacts are not used | `expired` flag, storage `410`, and `max_age_days` (30) | `expired`, `stale` |
| The bytes are the bytes GitHub listed | The listing must carry `sha256:<hex>`, and the downloaded bytes must hash to it | `digest-missing`, `tampered` |
| Downloads are bounded | Listed size, then `content-length`, then a streamed count against `max_zip_bytes` (50 MiB); 30 s timeout | `oversized`, `fetch-failed` |
| The token reaches only the API | First request: token, `redirect: manual`. One redirect only, to an `https` host ending in a listed suffix, with no userinfo. Second request: no headers, `credentials: omit`, `redirect: error` | `redirect-untrusted` |
| The archive is safe to read | See [Archive limits](#archive-limits) | see below |
| Artifact content is never run | Entries are kept as bytes with their SHA-256. Nothing is written to disk, imported, evaluated or spawned | — |
| Trust comes from the API, never from the artifact | See [Trust and provenance](#trust-and-provenance) | (accepted as `untrusted`) |
| HTTP errors are named | `classifyHttp` (copied from `scripts/release-evidence.mjs` into `tools/intel/lib/http.mjs`, because tools/intel may not import outside itself; the test checks the copies still agree) | `rate-limited`, `permission-denied`, `not-found` |

A refusal returns `{state: "refused", reason, detail, schema_version, collected_at, provenance}`. Every reason is listed in the contract's `refusals` map.

## Archive limits

`inspectZip` reads the central directory and checks every member before anything is inflated. `extractEntries` then inflates each member with `maxOutputLength` set to its declared size and checks the size and CRC-32.

| Check | Limit | Refusal |
|---|---|---|
| Not a zip / zip64 / multi-disk | — | `not-zip`, `unsupported-zip` |
| Number of members | 1000 | `too-many-entries` |
| Member names: `..`, absolute, drive letter, backslash, NUL or control characters, empty segment, depth, length | depth 8, 255 bytes | `traversal` |
| Same name twice (case-insensitive) | — | `duplicate-entry` |
| Symbolic link (Unix mode `S_IFLNK`) | — | `symlink` |
| Encrypted member | — | `encrypted` |
| Method other than stored (0) or deflate (8) | — | `unsupported-method` |
| Member size / total size | 20 MiB / 200 MiB | `oversized` |
| Compression ratio | 100:1 | `ratio-exceeded` |
| Inflated size differs from declared | — | `size-mismatch` |
| CRC-32 differs | — | `crc-mismatch` |
| Local header missing, or its name or method differs from the central directory | — | `header-mismatch` |
| Two members share bytes | — | `overlap` (reported as `header-mismatch` when the local header check fails first) |

## Trust and provenance

Provenance always comes from the API's run object (`apiProvenance`), with `source: "github-actions-api"`.

A run is `trusted` only if all of these hold:
- the event is `push`, `schedule`, `workflow_dispatch` or `merge_group`;
- the branch is `main`;
- the head repository is this repository;
- the run is attached to no pull request.

Otherwise the artifact is accepted as `untrusted`, and `trust_reasons` says why.

An artifact may carry `intel-provenance.json`. The collector compares it with the API's provenance and records `embedded_provenance: {present, used: false, differs}`. It is never used as provenance. Any disagreement makes the envelope `untrusted`, even for a main-branch run (threat NT-T01-a in `tools/intel/contracts/threats.v1.json`, #1141).

## Collector workflow context

`collectorContextProblems(process.env, {repo})` refuses to run unless all of these hold:
- the event is `workflow_run`;
- the ref is `refs/heads/main`;
- the repository is this one;
- `GITHUB_WORKFLOW_REF` names the collector workflow (`intel-collector.yml` in the workflows directory; the contract lists file names because the workflow does not exist yet) at `refs/heads/main`.

So a copy of the workflow on a branch, or a `pull_request_target` trigger, does not collect.

`lintCollectorWorkflow(text)` is a line-based check of the workflow file (NT-T04-a). It refuses:
- `pull_request_target` or `pull_request` triggers, or no `workflow_run` trigger;
- no top-level `permissions`, `write-all`, or any `<scope>: write`;
- a checkout of the run's head ref or head repository;
- a checkout without `persist-credentials: false`;
- `secrets: inherit`;
- the signing key used in a job without `environment: intel-collector`.

`docs/intel/collector.workflow.example.yml` passes the lint. It is kept outside `.github/workflows` so that it never runs. Activating it is an owner decision: it needs the `intel-collector` environment and its secret (INT-004, #1142), the ingest endpoint (INT-013) and the INT-018 signature format.

## Upload envelope

The envelope has the fields `schema_version`, `collected_at`, `trust`, `trust_reasons`, `provenance`, `artifact`, `entries` (name, size, sha256) and `embedded_provenance`. `envelopeProblems` refuses unknown versions, unknown fields, missing provenance, provenance not from the API, bad digests and unsafe entry names.

`signUpload(envelope, key, {timestamp, nonce})` signs it with HMAC-SHA256 over `timestamp \n nonce \n canonical JSON`. It returns the body and the headers `x-intel-timestamp`, `x-intel-nonce` and `x-intel-signature: hmac-sha256=<hex>`. `verifyUpload` checks the signature in constant time. The key comes from `INTEL_COLLECTOR_SIGNING_KEY` in the `intel-collector` environment (INT-004). Keys shorter than 32 characters are refused. This format is provisional until INT-018; replay protection (nonce store, timestamp window) belongs to the receiver, INT-013.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-collector.mjs
```

Result on this branch: **118/118 passed**, offline. `test/lib/net-guard.mjs` blocks real network access; the GitHub API and the storage host are fakes that record every request. Every zip is built by the test, including hostile ones. The token and key are made-up strings.

What the test covers:
- **Positive control:** a trusted artifact is accepted, the envelope validates, and the signature verifies. Changing the body, the nonce or the key breaks the signature.
- **NT-T01-b:** an untrusted workflow is refused with zero requests.
- **NT-T01-a:** a fork pull-request artifact that claims main is accepted only as `untrusted`, with the API's provenance.
- **NT-T02-b:** tampered bytes are refused.
- **Refusals:** stale, expired (flag and 410) and oversized (listing, `content-length`, stream).
- **Archive:** each archive refusal above, including bombs and lies about size, CRC and headers.
- **Binding:** seven run, commit, name and attempt mismatches.
- **Redirects:** five bad redirect targets and a second redirect. The token is never sent to storage.
- **HTTP classification:** rate-limit, 401, 404 and network errors.
- **NT-T04-a:** seven context refusals and eleven workflow-lint variants.
- **Envelope:** contract checks.
- **Code boundaries:** the library contains no `child_process`, `eval`, dynamic `import()` or file writes, and a `.js` member is never executed.

The test is listed in `test/manifest.json` in lane `deferred`. Adding it to `test/run.mjs` is requested from Session 03 (#200), as for the other `intel-*` tests.

## Limits and open points

- **Contracts are provisional.** Field names may change when INT-007 (#1075) publishes the shared record schemas. The signature format may change with INT-018.
- **Attempt binding is approximate.** The artifacts API does not say which attempt uploaded an artifact. The collector requires the run to be on the expected attempt and the artifact to be created after that attempt started. An artifact uploaded by a later attempt of the same run, after the listing was taken, is not detected. The caller should list artifacts and collect them in one pass.
- **The workflow lint is line-based, not a YAML parser.** It is a guard against known-bad patterns, not proof that a workflow is safe. actionlint and owner review still apply once a workflow is proposed under `.github/workflows`.
- **Redirect hosts are a suffix list** (`.blob.core.windows.net`, `.actions.githubusercontent.com`). If GitHub moves artifact storage, downloads are refused (`redirect-untrusted`) until the contract is updated. They do not fall back to an open redirect.
- **Not tried against the live API.** Real GitHub responses were not fetched. The fakes follow the documented shapes of `GET /repos/{owner}/{repo}/actions/runs/{id}`, `…/artifacts` and `…/artifacts/{id}/zip`.
- **The programme's Google documents were not read.** They are not reachable from the session that wrote this. The design follows the issue text, #1141 (`interfaces.v1.json`, `threats.v1.json`) and #1142 (identities).
