## Unreleased — Intel authenticated ingestion endpoint (#1081, INT-013)

- New, internal only: `tools/intel/lib/ingest.js` is the `POST /ingest` handler of the intelligence Worker. Checks run in this order, each one failing closed:
  1. a binding and environment allowlist, plus the INT-002 enable flag and the INT-006 kill switch;
  2. INT-018 signed requests (signature, audience, time window, body digest, single-use nonce);
  3. the `collector`-only `ingest.submit` grant (INT-004);
  4. size limits;
  5. INT-014 validation and INT-015 classification;
  6. an INT-016 create-only quarantine write, with provenance bound to the verified key.
- Responses and logs carry a request id and fixed codes only.
- The contract is `tools/intel/contracts/ingest-api.v1.json`. It is tested in a local workerd with in-memory R2.
- Nothing is deployed, and the production Worker is unchanged.
- Contract `intel-ingest-api/2`: credentials are removed before anything is written to quarantine (owner decision, CI24-05). A record with a credential is stored as its redacted copy; other lines keep their exact bytes. New refusals: `credential_in_header` and `not_redactable`. New response field: `exact`.
- The intel Worker now runs the whole path: signed batch, quarantine, queue, second check, staged evidence (`tools/intel/lib/pipeline.mjs`, `docs/intel/pipeline.md`). It ships switched off, has no route, and never admits evidence.
- Contract `intel-ingest-api/3`: `INTEL_ENVIRONMENT` takes the INT-004 names (the shipped configuration was refused before); new refusal `overloaded`; new response field `processing`.
- The processor stores the redacted form of a record, never the raw one, and derives ids and keys again after redaction (#1083).
- The collector refuses an artifact larger than the processor can join (16 MiB of records) (#1079).
- A receipt is stored before the message is sent, so a lost message is sent again (#1085).
- A dead letter can be replayed by a named reviewer, with a reason that is audited (`POST /review/replay`). The path has no route yet (#1085).
- New test `test/intel-pipeline.mjs`: real migrations, injected faults, hostile input, and the bundled Worker in local workerd.
- New `docs/intel/owner-readiness.md`: what the owner must decide and do before anything runs.
- The processor verifies the collector's signature again over the stored bytes and records only what those bytes say. A batch from which ingest removed a credential no longer matches its signature, so it is held for a reviewer and never becomes evidence.
