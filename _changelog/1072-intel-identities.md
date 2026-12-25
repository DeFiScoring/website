## Unreleased — Intel service identities and secret scan (#1072, INT-004)

- New, internal only: `tools/intel/contracts/identities.v1.json` defines separate `collector`, `processor`, `reviewer`, `release` and `sync` identities for the Local AI Engineering Intelligence system. It covers a permission matrix over 17 resource-scoped actions, separation of duties, a read-only `sync`, and credential names with rotation and revocation rules. The file holds names only; values live in GitHub environment secrets or Cloudflare Worker secrets.
- `tools/intel/lib/identities.mjs` decides requests default-deny with fixed reason codes. It refuses production names (`defiscoring`, `defi_health`, the production environments) and logs decisions without credential material.
- `scripts/intel-secret-scan.mjs` checks `tools/intel/`, `docs/intel/` and `.github/workflows/intel-*.yml` for secret material.
- Nothing is published, deployed or provisioned; neither site build ships `tools/` or `docs/`.
- The collector credential is recorded as an Ed25519 private key, as INT-018 uses. The contract still said HMAC.
