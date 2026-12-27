# Trusted artifact collector (INT-011, #1079)

Status: **provisional**.

| Part | Where |
|---|---|
| Contract `intel.collector-upload/1.4.0` | `tools/intel/contracts/collector-upload.v1.json` |
| Library | `tools/intel/lib/collector.mjs` |
| Command | `tools/intel/local/collect.mjs` ([below](#the-collector-command)) |
| Workflow lint | `tools/intel/lib/collector-lint.mjs` |
| Example workflow (**not active**) | `docs/intel/collector.workflow.example.yml` |
| Tests | `test/intel-collector.mjs`, `test/intel-local-collect.mjs` (the command) |

This is part of the internal engineering intelligence system (#1069). It is not customer-facing. No workflow is added under `.github/workflows`, and no secret, environment or required check is created or changed. The library downloads one CI artifact, checks it, and builds a signed upload envelope. The library sends nothing: the command does, to files, to a local workspace or to the ingest Worker (INT-013). INT-012 (backfill) calls `collectArtifact` for historical runs.

## What it guarantees

| Guarantee | How | Refusal |
|---|---|---|
| Only listed workflows are read | `run.path` must be in `trusted_source.workflow_paths`, checked **before** any request | `untrusted-workflow` |
| The run is finished and in this repository | `status == completed`, `repository.full_name == repo` | `run-not-completed`, `repo-mismatch` |
| The artifact belongs to this run, commit, name and attempt | `workflow_run.id`, `workflow_run.head_sha`, the expected name, and the run's attempt with `artifact.created_at >= run.run_started_at`. For an earlier attempt the caller gives `expect.next_attempt_started_at`, and the artifact must be older | `mismatched` |
| Old or expired artifacts are not used | `expired` flag, storage `410`, and `max_age_days` (30) | `expired`, `stale` |
| The bytes are the bytes GitHub listed | The listing must carry `sha256:<hex>`, and the downloaded bytes must hash to it | `digest-missing`, `tampered` |
| Downloads are bounded | Listed size, then `content-length`, then a streamed count against `max_zip_bytes` (50 MiB); 30 s timeout | `oversized`, `fetch-failed` |
| The token reaches only the API | First request: token, `redirect: manual`. One redirect only, to an `https` host ending in a listed suffix, with no userinfo. Second request: no headers, `credentials: omit`, `redirect: error` | `redirect-untrusted` |
| The archive is safe to read | See [Archive limits](#archive-limits) | see below |
| Artifact content is never run | Entries are kept as bytes with their SHA-256. Nothing is written to disk, imported, evaluated or spawned | — |
| Trust comes from the API, never from the artifact | See [Trust and provenance](#trust-and-provenance) | (accepted as `untrusted`) |
| HTTP errors are named | `classifyHttp` (copied from `scripts/release-evidence.mjs` into `tools/intel/lib/http.mjs`, because tools/intel may not import outside itself; the test checks the copies still agree) | `rate-limited`, `permission-denied`, `not-found` |

A refusal returns `{state: "refused", reason, detail, schema_version, collected_at, provenance}`. Every reason is listed in the contract's `refusals` map. A `rate-limited` refusal also has `rate_limit`, with the server's `retry-after` and `x-ratelimit-reset` where it sent them.

Branch and entry names are free text that anyone who opens a pull request can choose. A receipt carries them redacted ([failures.md](failures.md#redaction)); the comparisons above use the original values.

## Archive limits

`inspectZip` reads the central directory and checks every member before anything is inflated. `extractEntries` then inflates each member with `maxOutputLength` set to its declared size and checks the size and CRC-32.

| Check | Limit | Refusal |
|---|---|---|
| Not a zip / zip64 / multi-disk | — | `not-zip`, `unsupported-zip` |
| Number of members | 1000 | `too-many-entries` |
| Member names: `..`, absolute, drive letter, backslash, NUL or control characters, empty segment, depth, length | depth 8, 255 bytes | `traversal` |
| Same name twice (case-insensitive) | — | `duplicate-entry` |
| Symbolic link (Unix mode `S_IFLNK`, whatever system the archive says it was made on) | — | `symlink` |
| Encrypted member | — | `encrypted` |
| Method other than stored (0) or deflate (8) | — | `unsupported-method` |
| Member size / total size | 20 MiB / 200 MiB | `oversized` |
| Compression ratio | 100:1 | `ratio-exceeded` |
| Inflated size differs from declared | — | `size-mismatch` |
| CRC-32 differs | — | `crc-mismatch` |
| Local header missing, or its name, method, flags, sizes or CRC differ from the central directory (sizes and CRC may be zero there when a data descriptor follows the data) | — | `header-mismatch` |
| Bytes that belong to no member: before, between or after members, after compressed data, in the central directory, or an archive comment | — | `unaccounted-data` |
| Two members share bytes | — | `overlap` (reported as `header-mismatch` when the local header check fails first) |

## Trust and provenance

Provenance always comes from the API's run object (`apiProvenance`), with `source: "github-actions-api"`.

A run is `trusted` only if all of these hold:
- the event is `push`, `schedule` or `workflow_dispatch`;
- the branch is `main`;
- the head repository is this repository;
- the run is attached to no pull request.

Otherwise the artifact is accepted as `untrusted`, and `trust_reasons` says why. A merge-queue run is untrusted: its branch is `gh-readonly-queue/…`, not `main`.

An artifact may carry `intel-provenance.json`. The collector compares it with the API's provenance and records `embedded_provenance: {present, used: false, differs}`. It is never used as provenance. Any disagreement makes the envelope `untrusted`, even for a main-branch run (threat NT-T01-a in `tools/intel/contracts/threats.v1.json`, #1141).

## Collector workflow context

`collectorContextProblems(process.env, {repo})` refuses to run unless all of these hold:
- the event is `workflow_run`;
- the ref is `refs/heads/main`;
- the repository is this one;
- `GITHUB_WORKFLOW_REF` names the collector workflow (`intel-collector.yml` in the workflows directory; the contract lists file names because the workflow does not exist yet) at `refs/heads/main`.

So a copy of the workflow on a branch, or a `pull_request_target` trigger, does not collect.

`lintCollectorWorkflow(text)` in `collector-lint.mjs` parses the workflow file and compares it with an allow-list (NT-T04-a). A trigger, key, action, command, environment variable or expression that is not on the list is a problem, and so is a file that cannot be read. Among others it refuses:
- `pull_request_target` or `pull_request` triggers, or no `workflow_run` trigger;
- no top-level `permissions`, or any permission other than `read` or `none`, however it is written;
- a checkout with any `ref` or `repository`;
- a command other than one `node tools/intel/….mjs` call or one quoted `echo`;
- an action other than checkout and setup-node pinned to a commit;
- a secret other than the signing key and `GITHUB_TOKEN`;
- a variable other than `INTEL_INGEST_URL` and `INTEL_COLLECTOR_KEY_ID`;
- a checkout without `persist-credentials: false`;
- `secrets: inherit`;
- the signing key used outside a job with `environment: intel-collector`, checked for each job.

`docs/intel/collector.workflow.example.yml` passes the lint. It runs after `Tests` and `CI intelligence coverage`, the workflows that run on `main` and upload records; `CI` runs only for pull requests and the merge queue. It is kept outside `.github/workflows` so that it never runs. Activating it is an owner decision: it needs the `intel-collector` environment and its signing key (INT-004), a deployed ingest endpoint (INT-013), and INT-014 registering the INT-007 record kinds (see below).

## The collector command

```bash
node --no-warnings tools/intel/local/collect.mjs --repo OWNER/NAME --run RUN_ID \
  --artifact 'ci-intel-{attempt}' [--attempt N]  \
  --out DIR | --workspace DIR | --ingest-url URL --key-id KEY_ID
```

It reads one run, its attempts and its artifacts from the GitHub API, collects
each expected artifact, builds its batches and hands them to the one
destination named:

| Destination | What happens | Where it may run |
|---|---|---|
| `--out DIR` | A dry run. One receipt per artifact and its unsigned batches, as files in a new or empty directory. A batch in which INT-015 finds a credential or customer data is not written. | anywhere |
| `--workspace DIR` | The real path on a local workspace ([local.md](local.md)): signed, ingested, processed, until the artifact is staged evidence. The workspace must exist. | anywhere |
| `--ingest-url URL` | Signed requests to the hosted ingest Worker. | only the collector workflow |

- **Expected artifacts.** `--artifact` can be repeated or be a comma-separated
  list. `{attempt}` stands for the attempt number. `tests.yml=NAME` expects the
  name only from runs of that workflow file. A missing one is reported as `absent`.
- **Attempts.** Without `--attempt`, all of them. The workflow names the attempt
  that triggered it, so a new attempt that is already running does not matter.
- **Untrusted runs** are never delivered. A dry run keeps their receipt only.
- **In GitHub Actions** the [context](#collector-workflow-context) is checked before any request, whatever the destination.
- It needs no installed package, only the Node version of `.node-version`.

Exit codes: **0** every expected artifact arrived; **1** something was refused,
held, absent or failed; **2** wrong usage. The report on stdout is JSON and names
each artifact's `state` and `reason`. It holds no token, key or
record text, and no branch, entry or field name: whoever made the artifact chose
those. For a refused download the receipt of a dry run has the details. The
local Workers' log lines go to stderr.

### Delivering to a workspace

The two Worker modules run as they are, with the workspace's bindings
(`tools/intel/local/pipeline.mjs`). The signing key is made for the run and stays
in memory. Its **public** half is written to `ingest-keys.sqlite` in the workspace
before it is first used: after a crash, the next run can still verify what the
last one stored.

- A run that stopped anywhere is finished by running it again. It first processes
  what is still waiting in the inbox, and does not send a settled batch again.
  It may wait up to two minutes for work the dead run had claimed.
- `held`, `dead` and `refused` are final. `held` means that a credential was found.
- INT-006's quota applies here too: 600 batches an hour.
- **Backup.** Finish an interrupted run before you back up the workspace. The
  public keys are not in the bundle, so a receipt that is still waiting cannot be
  verified after a restore.

### Hosted contract

This is what the owner has to provide. Nothing of it exists yet, and the example
workflow is not active.

| | |
|---|---|
| Identity | `collector`, audience `intel-ingest` ([identities.md](identities.md)) |
| Job | `intel-collector.yml` on `main`, event `workflow_run`, environment `intel-collector`, permissions `contents: read` and `actions: read` |
| Secret (name) | `INTEL_COLLECTOR_SIGNING_KEY` in that environment: an Ed25519 private key in PKCS #8, as PEM or as one line of base64 |
| Variables of the same environment | `INTEL_INGEST_URL`: exactly `https://<host>/ingest`. `INTEL_COLLECTOR_KEY_ID`: the key's id in `INTEL_COLLECTOR_VERIFY_KEYS` on both Workers |
| Token | `GH_TOKEN`, the job's own token. It goes to `api.github.com` only |
| Network (all https) | `api.github.com`; the storage hosts under `redirect_hosts` in the contract; the ingest host |

| The endpoint answers | The command |
|---|---|
| 200 or 202 about the same batch id | goes on. `exact: false` means that ingest removed a credential: reported as `held` |
| no answer, 5xx, 429, or a 2xx that cannot be read | sends the same batch again with a new nonce and signature: at most 4 times, waiting for `Retry-After` or 2, 8 and 30 seconds. A wait over 60 seconds, or 240 seconds in all, ends the run with `retry_after_s` |
| 409, 413 or 422 | final for this artifact; the others go on |
| any other 4xx | final for the run |
| a redirect | final for the run, never followed |

429 is the one 4xx that is tried again: it is how ingest says that the queue is
busy or the quota used ([ingest-api.md](ingest-api.md)). A failed job can be run
again as it is, because ingest and the processor recognise a repeated batch.

When you rotate the key, keep the old public key on both Workers for the overlap.
While a batch waits for the processor, ingest refuses the same batch under
another key id (409); it can be sent again once it has been processed.

## Upload envelope

The envelope has the fields `schema_version`, `collected_at`, `trust`, `trust_reasons`, `provenance`, `artifact`, `entries` (name, size, sha256) and `embedded_provenance`. `envelopeProblems` refuses unknown versions, unknown fields, missing provenance, provenance not from the API, bad digests and unsafe entry names.

The envelope is the collector's receipt. It is not what is sent.

## Ingest request (contract 1.4.0)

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
- 208 test names (0.6 % of the records) looked like credentials, for example `0013_api_keys.sql: replayed`, and held 13 of the 18 batches as `restricted`. Since #1659 the test runner withholds such a name before it writes the file ([ci-instrumentation.md](ci-instrumentation.md)). The detectors and the ingestion rules did not change.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-collector.mjs
```

Result on this branch: **206/206 passed**, offline. `test/lib/net-guard.mjs` blocks real network access; the GitHub API and the storage host are fakes that record every request. Every zip is built by the test, including hostile ones. The token is a made-up string. The Ed25519 key pairs are generated for each run and never written anywhere.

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
- **NT-T04-a:** seven context refusals and 26 workflow-lint variants.
- **Envelope:** contract checks.
- **Code boundaries:** the library contains no `child_process`, `eval`, dynamic `import()` or file writes, and a `.js` member is never executed.

The test is listed in `test/manifest.json` in lane `deferred`. Adding it to `test/run.mjs` is requested from Session 03 (#200), as for the other `intel-*` tests.

## Limits and open points

- **Contracts are provisional.** Version 1.4.0 follows INT-007, INT-013, INT-014 and INT-018 as merged. Their contracts are themselves provisional or proposed.
- **Attempt binding is approximate.** The artifacts API does not say which attempt uploaded an artifact. The collector requires the run to be on the expected attempt and the artifact to be created after that attempt started. An artifact uploaded by a later attempt of the same run, after the listing was taken, is not detected. The caller should list artifacts and collect them in one pass.
- **The workflow lint is an allow-list, not proof that a workflow is safe.** actionlint and owner review still apply once a workflow is proposed under `.github/workflows`.
- **Redirect hosts are a suffix list** (`.blob.core.windows.net`, `.actions.githubusercontent.com`). If GitHub moves artifact storage, downloads are refused (`redirect-untrusted`) until the contract is updated. They do not fall back to an open redirect.
- **Not tried against the live API.** Real GitHub responses were not fetched. The fakes follow the documented shapes of `GET /repos/{owner}/{repo}/actions/runs/{id}`, `…/artifacts` and `…/artifacts/{id}/zip`.
- **The programme's Google documents were not read.** They are not reachable from the session that wrote this. The design follows the issue text, #1141 (`interfaces.v1.json`, `threats.v1.json`) and #1142 (identities).
