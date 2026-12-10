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

`rehearseRestore(backup, { retiredSince, effective })` restores with routing
disabled (`activation: isolated`), keeps every credential retired since the
backup retired, and re-reconciles. A retired credential that is still active
in the effective environment **blocks**.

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
