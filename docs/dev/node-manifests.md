# Node control-plane manifests: preflight and drift (#257, simulator slice)

`scripts/node-manifest-check.mjs` checks **sanitized** JSON manifests for the
node control plane. It reads no Cloudflare API, `wrangler.jsonc`, secret or
network. It answers two questions:

1. **Preflight** (`preflight(desired)`): is this desired environment acceptable
   on its own? It refuses missing required bindings, references into another
   environment, consumers and triggers outside the reviewed allowlist, scopes
   beyond each binding type's allowlist, dispatch bindings or real targets in
   `local-sim`/`preview`, live credential references in isolated environments,
   a credential reference with any field other than `ref` and `state`,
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

### Revocation across a restore, against the real credential table (#210)

`test/node-restore-credentials.mjs` runs the rehearsal against the real
`worker/lib/chain/credentials.js` and migration `0033` (#360) over the D1
shim, with fake values made at runtime. On a base without #360 its module
checks are reported **not applicable**, not passed.

The restore is simulated as a freshly migrated database holding the backup's
rows. A point-in-time restore replaces the database, so the table's triggers
never see it. `test/sim/restore-credentials.mjs` is fixture-only glue:
`snapshotTables`, `restoreInto` and `applyRehearsalStates`, which applies the
rehearsal's credential states downgrade-only and through the table's own edges
(active → retiring → retired; any live state → revoked).

| Step | What runs | Result |
| --- | --- | --- |
| live | real `withCredential`, `resolveCredential`, 0033 triggers | revoked in flight → `revoked_in_flight`; next resolve → `no_active_credential`; raising it again → `credential_transition` |
| plain restore, row-only revocation | real `resolveCredential` on the restored rows | **observation**: the revoked reference resolves again and its fingerprint still matches, because revocation lives only in the restored table and the secret value is still in the secret store |
| plain restore, secret deleted (2a) | real `resolveCredential` / `withCredential` | fails closed with `secret_missing`; other endpoints unaffected; deletion held while another live reference shares the secret |
| guarded restore (staging) | real `credentialInventory` → `revokedSince` → `rehearseRestore` → `applyRehearsalStates` | the revoked reference stays refused, an unrevoked one still resolves, routing stays off until fresh revalidation, and revalidation does not revive the revoked reference |
| isolated restore (preview) | same | every manifest reference is lowered; targets become simulator targets; a new reference is needed |
| production class | real `resolveCredential` | `production_not_enabled` until step-up is enforced |

**Owner decision 2026-12-10: 2a plus 2c.**

- **2a: revoking also deletes the secret value** from the secret store (`wrangler secret delete`, out of band; the worker cannot do it).
  - A plain point-in-time restore then still brings the row back `active`, but it **fails closed** with `secret_missing`.
  - `withCredential` refuses before any call goes out.
  - Other endpoints are unaffected.
  - Deleting is held when another live reference names the same secret (`secretSharedByLive`), because the schema does not make `secret_name` unique.

  The row-only observation stays in the run, labelled as the hole 2a closes.
- **2c: the restore runbook** below.

### Restore runbook (non-production; decision 2c)

1. **Before restoring:** export the credential inventory of the live database, `credentialInventory`. References revoked or retired since the backup become `revokedSince` and `retiredSince`.
2. **Check the secret store.** Every revoked reference's secret must already be deleted (2a). If one is not, delete it now. Hold the deletion if `secretSharedByLive` names another live reference, and rotate that one first.
3. **Rehearse:** `node scripts/node-manifest-check.mjs --restore backup.json --into <env> --revoked … --retired …`. Production is refused. A cross-environment restore must go into `preview` or `local-sim`.
4. **Restore the database** (D1 Time Travel overwrites in place), with routing disabled.
5. **Apply the rehearsal's credential states, downgrade-only**, through the table's own edges (active → retiring → retired; any live state → revoked). A revoked or retired reference is never raised again; a new reference is added instead.
6. **Revalidate every network target after the restore**: identity `pass` and the same checkpoint hash (`canRouteAfterRestore`). Evidence from before the restore is stale.
7. **Re-enable routing** as a separate, authorized step.

`test/node-restore-credentials.mjs` runs steps 1, 2, 3, 5 and 6 against the real module. Step 4 is simulated, and step 7 belongs to the console. The real runbook, the secret deletion and the apply path belong to #210's owner (session 08) and the release lane. This is the order they have to keep.

```bash
NODE_RESTORE_CRED_OUT=restore-cred-ledger.json node test/node-restore-credentials.mjs
```

### CI preflight over every reviewed manifest

`scripts/node-manifest-preflight.mjs` runs the validator above over a whole
directory of reviewed manifests (default `test/fixtures/node-manifests`). It is
read-only and offline. It fails (exit 1) when:

- a `*.desired.json` fails preflight;
- two desired manifests name the same environment;
- an `*.effective.json` has no desired manifest for its environment, or two of
  them name the same environment;
- a reconcile is `blocked` (for example a retired credential still active);
- a desired migration level has no file in `migrations/`;
- a file is unreadable JSON, is not an object (`null` included), writes one key
  twice, or has neither suffix;
- a credential, target or binding is listed twice, in either manifest;
- the directory has no desired manifest.

`drifted` and `awaiting_binding` are reported and do not fail, because an
unbound environment is the normal state until the owner provisions it.
`--strict` fails on them too (exit 2). Errors name a file, a path and a code,
never the value.

```bash
node scripts/node-manifest-preflight.mjs            # the reviewed fixtures
node scripts/node-manifest-preflight.mjs --strict path/to/manifests
```

`test/control-plane-observe.mjs` runs it as its own process and over scratch
copies with one defect each, so `npm test` in CI already covers the reviewed
manifests. No separate workflow step is needed.

**Limits.** The manifest format (`node-control-plane-manifest/1`) is a
proposal. The real manifests, bindings, credential handling, the read-only
reconciliation job, the authorized apply path belong to the
control-plane implementation (session 08 and the release-lane owners). This
tool is meant to be what that job calls, and its format will follow theirs.
Real-infrastructure prerequisites are tracked in #202.
