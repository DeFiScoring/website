## Unreleased — Intel local synchronization client (#1096, INT-028)

- New, internal only: `tools/intel/lib/sync-client.mjs` is the read-only `sync` client of the Local AI Engineering Intelligence system.
  - **Verification:** it checks a signed release manifest (Ed25519, identity `release`, canonical payload) and then the size and SHA-256 of every object.
  - **Refusals:** it refuses unknown fields, expiry, rollback, equivocation and a broken chain.
  - **Activation:** it stages each generation and activates it with one atomic pointer rename, so a crash at any step leaves the previous generation active.
  - **Offline:** it serves the last-known-good generation until expiry, then fails closed.
- `tools/intel/lib/signed-envelope.mjs` signs and verifies the envelope. `tools/intel/lib/release-read.mjs` is a GET-only, token-hash-checked handler for the three release paths; it is not wired into the intel Worker yet.
- The accepted manifest shape is in `tools/intel/contracts/sync-client.v1.json`, proposed for INT-027 (#1095) to adopt or amend. The suites use a test double for the INT-027 publisher.
- Nothing is published, deployed or provisioned, and no key or token is stored.
- `test/intel-channel-store.mjs` runs the client over the read handler and a local R2 bucket: interruption, damaged objects, rolled-back pointers, bad signatures and competing publishers.
- `tools/intel/local/passages.mjs` proposes lines of a git commit as knowledge. The text is read from the commit, never from the working tree. The proposal must cite evidence collected from a CI run of the same commit. Someone else must still approve it.
- `tools/intel/local/sync.mjs` runs the client on one machine: sync, status, context, verify, rollback and recover. A rollback needs a signed notice that names the generation.
- `docs/intel/releases.md`, `sync.md` and `context.md` say what the hosted parts need. Nothing is deployed.
- A sync downloads only the records that no kept generation already holds. A held copy that is damaged is downloaded again.
