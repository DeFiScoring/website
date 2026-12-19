## Unreleased — Internal intelligence: architecture record, threat matrix and interface contract (#1069)

- `docs/intel/architecture.md` records the isolated architecture of the internal engineering intelligence system:
  - the data flow from GitHub Actions to local sync;
  - trust zones and identities, data classes, resource isolation, failure modes and ownership;
  - the account decision, which is still open with the owner.
- `tools/intel/contracts/threats.v1.json` covers untrusted PR artifacts, credential leakage, poisoning, replay, compromised clients and cross-environment access. Each threat has controls, an owning INT issue and a negative test.
- `tools/intel/contracts/interfaces.v1.json` lists what INT-001 to INT-030 provide, consume and depend on.
- `test/intel-architecture.mjs` keeps the record, the matrix and the contract consistent. No production file changes, and nothing is provisioned or deployed.
- The account decision is recorded: the designated owner chose a separate Cloudflare account (option A) on 2026-12-19.
