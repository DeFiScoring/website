# Node control-plane manifests: preflight and drift (#257, simulator slice)

`scripts/node-manifest-check.mjs` checks **sanitized** JSON manifests for the
node control plane. It reads no Cloudflare API, `wrangler.jsonc`, secret or
network. It answers two questions:

1. **Preflight** (`preflight(desired)`): is this desired environment acceptable
   on its own? It refuses missing required bindings, references into another
   environment, consumers and triggers outside the reviewed allowlist, scopes
   beyond each binding type's allowlist, dispatch bindings or real targets in
   `local-sim`/`preview`, live credential references in isolated environments,
   and any value shaped like a URL, account or resource id, IP, hostname or
   secret. Errors carry a code and a path, never the value.
2. **Drift** (`reconcile(desired, effective)`): does the observed environment
   match? The result is `awaiting_binding`, `isolated`, `ready`, `drifted` or
   `blocked`, with a redacted diff and content-hash revision ids. Inputs are
   frozen, so detecting drift can never apply a change.

`canDispatchRealWork()` allows dispatch only for a reconciled, `ready`
staging/production environment in `shadow` or `live`, with a dispatch binding
and a non-simulator target. An unbound preview can never dispatch.

### Restore rehearsal

`rehearseRestore(backup, { into, retiredSince, revokedSince, effective, restoredAt })`:

- **Never into production.** A restore with `into: "production"` (or a production backup with no `into`) is refused with `restore_into_production`. Restoring production is an owner action, not a rehearsal.
- **Isolated namespace.** When a backup is restored into `preview` or `local-sim`:
  - every reference is re-scoped to that environment;
  - every network target becomes a simulator target;
  - dispatch bindings and consumers are dropped;
  - every credential reference becomes retired, or stays revoked.

  A cross-environment restore into a non-isolated target is refused.
- **Routing disabled.** The restored manifest always starts `isolated` and must be re-reconciled. A retired or revoked credential that is still active in the effective environment **blocks**.
- **Revocation is sticky.** A reference revoked after the backup (`revokedSince`), or already revoked in the backup, is `revoked` after the restore. It stays revoked even if the backup had it active or it is also listed as retired.
- **Revalidation before routing.** Every network target carries `revalidate_after: restoredAt`.

  `canRouteAfterRestore(rehearsal, evidence)` stays false until each target has its newest evidence taken **after** the restore, with identity `pass` and a matching checkpoint hash. The failure reasons are:
  - `revalidation_missing`
  - `revalidation_stale`
  - `identity_failed`
  - `checkpoint_mismatch`
  - `reconcile_blocked`

  Re-enabling routing is still a separate, authorized step.

The CLI is read-only. The test runs it in a directory made read-only and checks that nothing changed.

```bash
node scripts/node-manifest-check.mjs --restore test/fixtures/node-manifests/production.desired.json --into preview --revoked cred:PRODUCTION_CONNECTOR_A
```

Exit codes: 0 when the rehearsal is produced (routing disabled, revalidation pending), 1 when it is refused or the input is invalid.

```bash
node scripts/node-manifest-check.mjs test/fixtures/node-manifests/staging.desired.json test/fixtures/node-manifests/staging.effective.json
```

Exit codes: 0 for `ready`/`isolated`, 2 for `awaiting_binding`/`drifted`, 1 for `blocked` or invalid input.

**Limits.** The manifest format (`node-control-plane-manifest/1`) is a
proposal. The real manifests, bindings, credential handling, the read-only
reconciliation job, the authorized apply path and CI wiring belong to the
control-plane implementation (session 08 and the release-lane owners). This
tool is meant to be what that job calls, and its format will follow theirs.
Real-infrastructure prerequisites are tracked in #202.
