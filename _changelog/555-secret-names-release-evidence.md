## Unreleased — Publish allowlist refuses secret files with ordinary names; release evidence at d059a87b (#555, #126)

- `scripts/publish-manifest.json` has a new `forbidden_names` list, checked by
  `scripts/publish-manifest.mjs` against each file's base name. Both static
  builds now refuse `credentials.json`, `secrets.json`, `service-account.json`,
  `id_rsa`/`id_ed25519(.pub)`, `htpasswd`, `wrangler.json` and
  `*.p12`/`*.pfx`/`*.p8`/`*.jks`/`*.keystore`. The extension rule alone would
  have published these. Today's 2402-file build passes unchanged.
  `test/release-assets.mjs` 46 → 51, and fails 4 checks without the rule.
- `test/worker-release-contract.mjs` 96 → 101: a `/health` reporting
  `{ok:true, release:<candidate>}` proves liveness and revision only. It opens
  neither the D1 attestation gate nor the evidence gate, and the gate never
  reads `/health`.
- `docs/release-evidence-record-2026-12-16.md`: commit, runs, artifact
  digests, check results and the unresolved owner actions (A1–A6, the choice
  of required check, #585) at main `d059a87b`, read through the GitHub API.
  `test/publishers.mjs` applies its privacy checks to it (111/111).
