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
- State changes are a compare-and-swap on `version`, protected by the `batch_guards` table from migration 0032.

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

- **Mapping the legacy global keys onto references per endpoint** (the compatibility layer). It lands when `lib/providers.js` moves onto the adapters (#205/#212).
- **Typed-operation integration with the chain interface.** The interface is #205, PR #307. `READ_METHODS` is the egress-level allowlist those operations map onto.
- **The connector key format.** Out of scope; it belongs to #207.
- **Route wiring.** Deferred through #200.
