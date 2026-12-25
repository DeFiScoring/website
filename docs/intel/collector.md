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

`docs/intel/collector.workflow.example.yml` passes the lint. It is kept outside `.github/workflows` so that it never runs. Activating it is an owner decision: it needs the `intel-collector` environment and its signing key (INT-004), a deployed ingest endpoint (INT-013), and INT-014 registering the INT-007 record kinds (see below).

## Upload envelope

The envelope has the fields `schema_version`, `collected_at`, `trust`, `trust_reasons`, `provenance`, `artifact`, `entries` (name, size, sha256) and `embedded_provenance`. `envelopeProblems` refuses unknown versions, unknown fields, missing provenance, provenance not from the API, bad digests and unsafe entry names.

The envelope is the collector's receipt. It is not what is sent.

## Ingest request (contract 1.3.0)

`buildIngestBatch(result, {batch_id, created_at})` turns an accepted, **trusted** receipt into the body the INT-013 endpoint (`POST /ingest`, `tools/intel/contracts/ingest-api.v1.json`) expects:

- **Line 1, the INT-014 batch header** (`record_type: "batch"`, `schema_version: 1`), filled from the API provenance: `source_repository`, `source_commit`, `source_run_id`, `source_run_attempt`, `source_workflow` and `source_artifact`. The ingest Worker stores these as the batch's provenance.
- **Then the artifact's records**, in order, each in the INT-014 envelope (below). A record repeated in two entries is sent once; two records with one id and different content are `invalid-records`. Each file must pass INT-007's `validateArtifact()`. Every `provenance` and `run` record must name the same repository, commit and run id as the API, and every `attempt` record the same attempt (CI24-08). Otherwise the result is `records-mismatch`.
- **Refusals:** `not-accepted`, `untrusted` (an untrusted receipt is never sent), `no-records`, `invalid-records`, `records-mismatch`, and `too-large`.
- **Large artifacts:** `buildIngestBatches()` splits an artifact over INT-014's 2,000 records or 1 MiB into several batches, `<batch_id>.<n>of<total>`. The split is deterministic, so a retry sends the same bytes. `buildIngestBatch()` is for a single request and refuses such an artifact as `too-large`. Each part is signed and sent on its own; a processor must wait for every part before it checks references between records.

`signIngestRequest({body, privateKey, key_id, timestamp, nonce})` signs the batch with INT-018 (`tools/intel/lib/signature.js`): scheme `intel-ed25519-v1`, identity `collector`, audience `intel-ingest`, content type `application/x-ndjson`. It returns the method, path, headers (including `content-length`) and body. Nothing is sent from the library. The private key is a parameter: in the proposed workflow it is `INTEL_COLLECTOR_SIGNING_KEY` in the `intel-collector` environment. The Worker verifies against the public keys in `INTEL_COLLECTOR_VERIFY_KEYS` (INT-004).

The provisional HMAC `signUpload`/`verifyUpload` of 1.0.0 are removed. Nothing used them outside the collector's own test.

### Record envelope

INT-014's validator routes on `record_type`, `schema_version` and `record_id`, and has no `null`. INT-007 records carry `schema` and `id`, and use `null` for "not known". `tools/intel/lib/ci-envelope.js` maps between them. Neither contract changes.

| INT-007 | INT-014 |
|---|---|
| `schema: "ci-intel/run/1"` | `record_type: "run"`, `schema_version: 1` |
| `id` | `record_id` |
| a nullable field that is `null` | omitted; `fromEnvelope()` restores it |

- The ingest Worker must build its registry with `registerCiRecords(createRegistry(), contract)` and pass `allow: CI_ALLOW`. That is part of wiring `/ingest`, which is not done yet: until then a batch with records is still refused (422).
- `CI_ALLOW` waives the entropy guess on path-like fields, and the address detector on `v8_version`, whose four numbers look like an IPv4 address. Known credential formats are never waived. INT-015 asks for a reviewer and an expiry on each waiver; both are open for the independent reviewer.
- INT-014 checks the shape of one record. Exact string lengths, derived ids and references are INT-007's `validateArtifact()`: the collector runs it before sending, and the processor must run it again after `fromEnvelope()`.

### Measured with a real run

One full `npm test` with coverage on 2026-12-25 (551 suites, 34,372 records, 13.7 MB, 2.2 MB zipped) fits every limit and becomes 18 batches. Its bytes were made locally; only the run's identity was filled in for the test.

- Until contract 1.3.0 none of it could be collected: the coverage workflow was not a listed source, and the V8 version refused its batch as customer data.
- **Open: 208 test names (0.6 % of the records) look like credentials**, for example `0013_api_keys.sql: replayed` or a sample asset id in a URL. Ingest redacts them, their 13 batches are held as `restricted`, and so the artifact never becomes evidence. The rule is deliberate ([redaction.md](redaction.md)) and a definite detector cannot be waived. The way out is an owner's decision: rename those tests, have the test runner write a neutral name, or leave such records out and admit the rest.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-collector.mjs
```

Result on this branch: **170/170 passed**, offline. `test/lib/net-guard.mjs` blocks real network access; the GitHub API and the storage host are fakes that record every request. Every zip is built by the test, including hostile ones. The token is a made-up string. The Ed25519 key pairs are generated for each run and never written anywhere.

What the test covers:
- **Positive control:** a trusted artifact is accepted and the envelope validates.
- **Ingest request:** a trusted artifact of INT-007 records becomes a batch whose header satisfies INT-014. It is refused when untrusted, not accepted, without records, invalid (including a duplicate key) or bound to another run, commit or attempt. The INT-018 signature verifies, and fails for a changed body or another key. The real INT-013 handler accepts the signed header-only batch and stores the API provenance; it refuses INT-007 records (the open gap above).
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

- **Contracts are provisional.** Version 1.3.0 follows INT-007, INT-013, INT-014 and INT-018 as merged. Their contracts are themselves provisional or proposed.
- **Attempt binding is approximate.** The artifacts API does not say which attempt uploaded an artifact. The collector requires the run to be on the expected attempt and the artifact to be created after that attempt started. An artifact uploaded by a later attempt of the same run, after the listing was taken, is not detected. The caller should list artifacts and collect them in one pass.
- **The workflow lint is line-based, not a YAML parser.** It is a guard against known-bad patterns, not proof that a workflow is safe. actionlint and owner review still apply once a workflow is proposed under `.github/workflows`.
- **Redirect hosts are a suffix list** (`.blob.core.windows.net`, `.actions.githubusercontent.com`). If GitHub moves artifact storage, downloads are refused (`redirect-untrusted`) until the contract is updated. They do not fall back to an open redirect.
- **Not tried against the live API.** Real GitHub responses were not fetched. The fakes follow the documented shapes of `GET /repos/{owner}/{repo}/actions/runs/{id}`, `…/artifacts` and `…/artifacts/{id}/zip`.
- **The programme's Google documents were not read.** They are not reachable from the session that wrote this. The design follows the issue text, #1141 (`interfaces.v1.json`, `threats.v1.json`) and #1142 (identities).
