## Unreleased — Internal intelligence: trusted artifact collector with digest verification (#1079)

- `tools/intel/lib/collector.mjs` downloads one CI artifact and checks it. It:
  - reads only listed workflows, refusing others before any request;
  - binds the artifact to its run, commit, name and attempt;
  - refuses stale and expired artifacts;
  - compares the bytes with the listed SHA-256 digest;
  - bounds the download;
  - sends the token only to the API, never across the storage redirect;
  - checks the zip for traversal, symlinks, duplicates, encryption, bombs, and size, CRC and header lies.

  Artifact content is never executed. Trust and provenance come from the API, never from the artifact. A fork or pull-request artifact is accepted only as `untrusted`.
- `tools/intel/contracts/collector-upload.v1.json` is the versioned contract (`intel.collector-upload/1.0.0`, provisional until INT-007 and INT-018). It covers the upload envelope, the HMAC signature, the limits and the refusal codes. A collector workflow context check and a workflow lint are included; `docs/intel/collector.md` documents everything, and `docs/intel/collector.workflow.example.yml` is an example workflow that is not active.
- `test/intel-collector.mjs` runs 118 offline checks. Internal only: no workflow, secret, required check or production file changes.
- Contract 1.1.0 follows the merged ingest path. `buildIngestBatch` builds the INT-013/INT-014 request body (batch header from the API provenance, then the artifact's INT-007 records, each validated and bound to the same run, commit and attempt). `signIngestRequest` signs it with INT-018 (Ed25519, identity `collector`, audience `intel-ingest`). The provisional HMAC signing is removed. Open gap for INT-014/INT-013: INT-007 record kinds are not yet registered with the ingest validator, so batches with records are refused at line 2; the test asserts this. `test/intel-collector.mjs` now runs 133 checks.
- `docs/intel/ci24-traceability.md` maps CI24-01 to 12 to the collector, backfill and failure-record code and tests: what is implemented, what is partial, what belongs elsewhere, and the open owner decisions. It is a self-assessment for the independent reviewer, not qualification.
- CI24-04: a test for two members under the entry limit but over the archive total. `test/intel-collector.mjs` now runs 134 checks. `docs/intel/ci24-traceability.md` is compared with the Wave 14 acceptance specification.
- Contract 1.2.0 closes that gap on the collector side. `tools/intel/lib/ci-envelope.js` converts INT-007 records to the INT-014 envelope and back without loss, and registers the INT-007 kinds with the ingest validator. `buildIngestBatches` splits an artifact over 2,000 records or 1 MiB into several batches. The ingest Worker still has to be wired to use the registry. `test/intel-collector.mjs` now runs 170 checks.
- Contract 1.4.0. An archive with bytes that belong to no entry is refused, and so is a symbolic link whatever system made the archive, or headers that disagree on size or CRC.
- A download that breaks off is a refusal, not a crash. A rate-limited refusal says how long the server asks to wait.
- The workflow check is now an allow-list (`tools/intel/lib/collector-lint.mjs`): whatever it does not know is refused. It missed write permissions on one line, a quoted ref and a checkout in a command.
- The example workflow follows the workflows that really run on `main`. Merge-queue runs are no longer listed as trusted; they were always untrusted because of their branch.
- Branch and entry names in a receipt are redacted.
- `tools/intel/local/collect.mjs` is the collector command. It collects one workflow run and writes a dry run to files, delivers into a local workspace until the records are staged evidence, or sends signed batches to the ingest Worker. The last one works only inside the collector workflow, which is still not active.
- A local delivery uses the real ingest and processor code (`tools/intel/local/pipeline.mjs`). Its signing key exists only for the run. A run that was killed at any point is finished by running it again.
- An untrusted run is never delivered. Redirects are never followed, refused batches are not sent again, and other failures are tried again only a few times.
- The workflow check allows two variables by name, for the endpoint's address and the key's id. `test/intel-local-collect.mjs` covers the command offline.
