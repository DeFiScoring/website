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
- `tools/intel/contracts/release-manifest.v1.json` is the contract, and `docs/intel/releases.md` documents it. `test/intel-release-manifest.mjs` has 63 checks, offline, using throw-away keys. Threat `NT-T08-b` is implemented.
- Internal tooling only: nothing is signed with a real key, written to a bucket or published.

Follow-up: release channel publisher (#1096, #1097).

- `tools/intel/lib/release-publish.mjs`: turns a verified, signed intelligence release into the files the local sync client reads, and turns admission revocations into revocation-notice entries. Internal tooling; not wired or deployed.
- `test/intel-release-e2e.mjs`: the whole path over the real modules, from admission through review, release, sync and retrieval to revocation, with no test double.
- Record state comes from replaying the admission log, not from the caller's copy. A signing key that is revoked at verification time is refused for every release, including those created before the revocation.
- `tools/intel/lib/channel-store.mjs` writes a release and its notice to the bucket in a safe order, with checksums, read-back and conditional pointers. An interrupted write can be repeated. `tools/intel/contracts/release-channel.v1.json` now holds the versioned mapping between the release and the client formats. Not wired or deployed.
- `publishChannel()` asks the rights check again at publication. `writeChannel()` with `repair` needs the recorded notice and refuses one that drops a revocation. It also refuses a notice larger than clients read.
- `tools/intel/local/release.mjs` signs releases and revocation notices from a local workspace. The key comes from a file or variable you name. A releaser cannot be a reviewer, a log that was cut short releases nothing, and withdrawn records go into the next notice by themselves.
- `test/intel-local-chain.mjs` runs the local commands as one chain, from a collected CI artifact to a withdrawn record. `docs/intel/qualification-matrix.md` lists what each foundation issue still needs.
- `release.mjs publish` needs `--first` for a channel's first release. Before, a lost bucket and state together brought withdrawn records back. Someone who submitted an item or recorded its rights can no longer sign its release. `status` now fails on an expired notice or release and on missing or damaged objects. `docs/intel/releases.md` says what to do when the state is lost.
- `passages.mjs propose --first-heads` finishes a first proposal that was stopped before the heads were kept.
