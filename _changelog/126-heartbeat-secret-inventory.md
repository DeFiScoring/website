## Unreleased — Heartbeat secret in the dated prerequisites inventory (#126)

- `docs/release-evidence-record-2026-12-14.md` §3.1 lists `ATTEST_HEARTBEAT_URL`
  (repository secret, owner-provisioned, not yet set), the external completion
  heartbeat for the scheduled attestation that #681 added to `attest.yml`.
  `test/publishers.mjs` is back to 108/108.
- The Ruby row now records that `.ruby-version` (3.3.5) and the CI
  workflows (`ruby-version: '3.3.14'`) disagree, and that CI builds on 3.3.14.
