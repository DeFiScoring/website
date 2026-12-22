## Unreleased — Internal intelligence: signed, versioned release manifests (#1095)

- `tools/intel/lib/release-manifest.mjs` builds releases only from records that are admitted (INT-025), approved through the reviewer gate (INT-026), still permitted by usage rights (INT-023), and whose object bytes match the approved digest. Every other record is listed with an exclusion reason.
- The manifest is canonical JSON carrying object digests and sizes, the schema, a monotonic generation linked to the previous release, and a creation and expiry window of at most 30 days. It is signed with Ed25519 by the release identity.
- Building is reproducible: identical inputs give byte-identical signed releases.
- `verifyRelease()` and the offline CLI `tools/intel/release-verify.mjs` refuse:
  - tampered or non-canonical manifests;
  - untrusted or revoked keys;
  - expired or rolled-back generations;
  - unapproved records;
  - altered objects.
- `tools/intel/contracts/release-manifest.v1.json` is the contract, and `docs/intel/releases.md` documents it. `test/intel-release-manifest.mjs` has 59 checks, offline, using throw-away keys. Threat `NT-T08-b` is implemented.
- Internal tooling only: nothing is signed with a real key, written to a bucket or published.
