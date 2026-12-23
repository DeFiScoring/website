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
