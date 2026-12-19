## Unreleased — Failure fingerprints over CI records (#1105)

- `tools/intel/lib/failure-fingerprint.mjs` gives each INT-007 failure a 64-hex fingerprint built from its test key, assertion key, kind and noise-normalised message. The same failure in another run, attempt, commit or retry lands in one group; another assertion, suite, file, kind or message does not. Re-ingesting an artifact adds nothing, and a replay that changes an existing failure is reported as a conflict rather than merged.
- Failures whose message looks like a credential, and failures linked to a passing assertion, are refused and named by code, never by value. Root cause stays null.
- `node tools/intel/lib/fingerprint-cli.mjs <artifact.jsonl>` prints the groups. The contract is `tools/intel/contracts/failure-fingerprint.v1.json`, and the design is in `docs/intel/failure-intelligence.md`.
- Fixture-only, in memory, offline; nothing runs in CI yet. Status: provisional until INT-001 (#1069) is accepted.
