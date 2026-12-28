## Unreleased — Intel secret detection, redaction and data classification (#1083, INT-015)

- New, internal only: `tools/intel/lib/redaction.js` classifies records into the architecture's data classes (`ci-public`, `ci-internal`, `restricted`, `customer-data`) and returns a redacted copy.
- **Credentials** make a record `restricted`. They are redacted, and the record is quarantined and never released. This covers:
  - known token formats;
  - credentials in URLs and headers;
  - secret assignments and fields named like secrets;
  - uncertain high-entropy tokens.
- **E-mail addresses and public IPs** are `customer-data`. The batch is refused.
- **On-chain addresses** are redacted.
- `createLogger` logs allowlisted identifier fields only.
- Allow rules can waive uncertain and customer-data findings at a reviewed path. Credential detectors can never be waived. The false-positive review path is in `docs/intel/redaction.md`.
- The contract is `tools/intel/contracts/redaction.v1.json`. Nothing is deployed.
- Contract `intel-redaction/2`: a credential marker already in the input keeps the record `restricted`, so a stored redacted copy can never be released.
- GitLab tokens are detected, also in logs, dossiers and register exports.
