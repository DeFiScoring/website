# Chain-source credentials and egress limits (#210)

Owner: #210. Migration: `0033_chain_credentials.sql`. Code:
- `worker/lib/chain/credentials.js`: references, rotation, revocation, resolution and inventory.
- `worker/lib/chain/egress.js`: the outbound path, destination checks, budgets and log scrubbing.
- `worker/handlers/admin/credentials.js`: admin routes. Wiring them into `worker/index.js` is deferred through #200.

Test: `test/chain-credentials.mjs`.

## Reference model

`chain_credentials` has one row per reference:

| Column | Meaning |
|---|---|
| `ref` | `cred:<name>`, the primary key |
| `endpoint_id` | The provider-chain endpoint (#204). Credentials are per endpoint, not per service. |
| `secret_name` | The Worker secret that holds the value, in upper snake case. The value is never stored. |
| `env_class` | `fixture`, `simulator` or `production`. `production` is accepted only while step-up is enforced for `credentials`. |
| `fingerprint` | `fp:<8 hex>` of SHA-256, recorded once at verification and immutable after that |
| `state` | `pending_verification` → `active` → `retiring` → `retired`, or any live state → `revoked` |
| `created_*`, `verified_at`, `activated_at`, `last_used_at`, `last_rotated_at`, `expires_at`, `retired_at`, `revoked_at` | Inventory times. `last_used_at` is written at most once an hour. |

`expired` is a derived state (`expires_at <= now`), and an expired reference never resolves.

Database guards:
- At most one active, one pending and one retiring reference per endpoint.
- The binding fields are immutable.
- Only the lifecycle edges above are allowed.
- Activation requires a recorded verification.
- There is no delete.
- State changes are a compare-and-swap on `version`, protected by the `batch_guards` table from migration 0035.

## Operations

All of them go through `changeCredential`, which checks the permission, applies step-up when enforced, and commits the change and its audit row in one batch.

| Operation | From | To | Step-up when enforced |
|---|---|---|---|
| add | (none) | `pending_verification` | yes |
| verify (library; needs an adapter probe) | `pending_verification` | same state, with the fingerprint recorded | no |
| activate (the switch) | `pending_verification`, verified within 24 h (provisional) | `active`. The previous active reference becomes `retiring`. | yes |
| retire | `retiring` | `retired` | no (narrowing) |
| revoke | any live state | `revoked` | yes |

A step-up grant is bound to the kind of change, the reference, the endpoint and the payload. A grant issued for `activate` cannot be used to revoke.

Activation, and every later use, checks that the secret's current fingerprint equals the verified one. A secret swapped out of band is therefore refused with `secret_changed_since_verification` or `unavailable/fingerprint_mismatch`.

### Revocation deletes the secret (owner decision 2a, 2026-12-10)

The owner recorded on #210: "revoking also deletes the secret value from the secret store (`wrangler secret delete`
or the dashboard, out of band)", with the caveat that `secret_name` is not unique in 0033, so deleting a secret
another live reference still names would break that reference.

The Worker cannot delete a platform secret, so the revoke path reports the step instead of doing it:

- `revokeCredential` (and the admin `revoke` operation) returns
  `secret_delete: { ref, secret_name, action, shared_with }`. Retiring an endpoint (#214) returns one entry per
  reference it revoked.
- `action` is `delete_required` when no other live reference (`pending_verification`, `active`, `retiring`) names
  the secret, and `held_shared` otherwise, with those references in `shared_with`. The check is
  `secretSharedByLive(db, ref)`, product code in `credentials.js`.
- The revocation itself is never refused or delayed by this. The reference stops resolving at once either way.
- `credentialInventory` flags a revoked reference `secret_delete_due` or `secret_delete_held`. Given the Worker env
  as `secrets`, it drops the flag once the secret is gone from the store. Without it, the store is not visible and
  a due deletion stays listed.

Runbook after a revoke:

1. Read `secret_delete` from the response (or the inventory flags).
2. `delete_required`: delete the named secret out of band (`wrangler secret delete <secret_name>` or the
   dashboard). Production deletions are an owner action.
3. `held_shared`: rotate each reference in `shared_with` onto its own secret (add, verify, activate, retire the
   old one), then delete the shared secret once no live reference names it.
4. Confirm with the inventory, passing the env, that no revoked reference is still flagged.

After a database restore, a revoked reference whose secret was deleted comes back as a row but fails closed with
`unavailable/secret_missing` (`test/node-restore-credentials.mjs`). The restore runbook (decision 2c) is in
`docs/dev/node-manifests.md`.

A partial `UNIQUE` index on live `secret_name` would make the rule structural. It is a migration, requested from
session 03, not part of this module.

## Resolution

`withCredential(env, endpointId, fn)` resolves the active reference and calls `fn(value)`, then reads the reference's state again:
- **Revoked meanwhile:** the result is discarded with `unavailable/revoked_in_flight`.
- **Retiring meanwhile** (a rotation): the result is kept.

An endpoint with no references at all is keyless.

## Egress (`rpcCall`)

Checks run in this order:
1. The request is refused if the caller supplied a target in any of the keys `url`, `target`, `host`, `rpc_url`, `endpoint_url`, `base_url` or `baseUrl`.
2. The method must be a typed read-only JSON-RPC method. Write and administrative namespaces are refused before any I/O.
3. The endpoint must be in `verifying`, `shadow`, `canary` or `serving`. `quarantined` and `retired` are refused.
4. The URL comes from the row's `bind:` locator. It must:
   - use `https`;
   - have no userinfo;
   - not point at a loopback, private, link-local, CGNAT, multicast or reserved address;
   - not use an `.internal`, `.local` or `.localhost` name, or a bare name without a dot;
   - be on the host set derived from endpoints in those states.
5. The request must fit the per-endpoint budget: token bucket and concurrency, taken from the registry `rate_*` columns.

The credential is sent in an `authorization` header and never in the URL. `redirect: "manual"`, and any 3xx response is refused.

Errors carry an error code and the endpoint id only. `scrubLog` replaces known credential values and every URL in a log line.

Limit: a Worker cannot see DNS answers, so a public name that resolves to a private address is not caught by the address check. The registry-derived host allowlist is the control for that case.

## Not yet covered

- **Mapping the legacy global keys onto references per endpoint.** The URL overrides (`ETH_RPC_URL`, `RPC_URL_<chainId>`, `ARB_RPC_URL`, `POLY_RPC_URL`) are mapped onto registry endpoints by the #212 compatibility profile (`docs/data-contracts/https-rpc-adapter.md`). The account-wide API keys (`MORALIS_KEY`, `ETHERSCAN_API_KEY`) are not mapped yet. That lands when `lib/providers.js` moves onto the adapters (#205/#212).
- **Typed-operation integration with the chain interface.** The interface is #205, PR #307. `READ_METHODS` is the egress-level allowlist those operations map onto.
- **The connector key format.** Out of scope; it belongs to #207.
- **Route wiring.** Deferred through #200.

## History

- 2026-12-15 (S09): owner decision 2a in product code. `secretSharedByLive` and `secretDeletePlan` moved from the
  test helper into `credentials.js`; revoke and endpoint retire return `secret_delete`; the inventory gains
  `secret_delete_due` / `secret_delete_held`.
- 2026-12-18 (S24; S12 criteria 40, 43): an ended secret cannot return. `addCredential` refuses a `secret_name` held by
  a revoked reference, and `verifyCredential` refuses a value whose fingerprint belongs to a revoked or retired
  reference on any endpoint (`secret_revoked`, 409). A secret that a live reference still names is not ended
  (decision 2a) and stays shareable.
