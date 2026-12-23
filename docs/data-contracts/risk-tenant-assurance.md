# Tenant separation, encrypted records and data exit (Assurance X2, #822)

Module `worker/lib/risk/tenant-assurance.js` (`tenant-assurance/1`); test `test/risk-tenant-assurance.mjs`. This is a **reference** contract and is not wired to any route or binding.

## Current Cloudflare boundaries on main (redacted; no ids or values)
| Binding / control | What it holds | Tenant boundary today |
|---|---|---|
| Worker routes (site zone, workers.dev) | API and static assets (`ASSETS`) | Per-user session; no organisation or tenant model |
| D1 `HEALTH_DB` | accounts, scores, alerts, portfolios, reports | Queries are scoped by `user_id`; there is no `tenant_id` column |
| KV `PROFILE_CACHE`, `DEFI_CACHE` | caches | Keys are not tenant-scoped (public data) |
| Workers AI `AI` | explanation calls | No tenant data is sent beyond the request |
| Secrets (wrangler secrets) | provider and signing keys | Names only; values never appear in evidence |
| R2, queues, service bindings, Access, WAF rules | **not configured** in `wrangler.jsonc` | — |

## Data flow (reference; nothing below the boundary line is built)

```mermaid
flowchart LR
  user[Signed-in person] --> channels[ui, api, queue, viewer, admin]
  channels --> worker[Worker: session and user_id scope]
  worker --> d1[(D1 HEALTH_DB, per user)]
  worker --> kv[(KV caches, public data only)]
  worker --> ai[Workers AI, request data only]
  subgraph reference [Reference only, not wired]
    guard[Tenant guard: tenant, restriction, access review] --> sealed[(Sealed records, one key version each)]
    keys[Key ring, retired keys refused] --> sealed
    snapshot[(Older snapshot)] --> restore[Restore, then re-apply restrictions]
    restrictions[(Deletion and restriction list)] --> restore
    restore --> sealed
    guard --> exit[Exit manifest without restricted or deleted records]
  end
  worker -. needs a tenant model .-> guard
```

## Reference behaviour (tested on a synthetic two-tenant matrix)
- `guard(store, principal)` is the same guard for the `ui`, `api`, `queue`, `viewer` and `admin` channels.
  - A cross-tenant read returns exactly the same 404 as a missing record, and lists and counts are tenant-filtered, so no id, count or file name leaks.
  - A principal without a tenant matches nothing, a record without a tenant included.
  - Restricted records need `restricted_reader`. Admin reads, lists and counts need a current access review.
  - Denied attempts are audited with the target redacted.
- `seal`, `open` and `rotate` implement AES-GCM envelopes with a key id (`kid`) and the tenant id as AAD. Rotation re-seals every record; a retired key makes old envelopes `key_unavailable`.
- `restoreSnapshot(older, restrictions)` re-applies deletions and restrictions kept outside the snapshot, so a deleted record never reappears. A restriction kind this version does not know restricts the record.
- `exitManifest` produces a portable JSON-lines manifest with per-record sha256. Restricted and deleted records are excluded, with reasons and no ids.
- `offboard` revokes a user's roles; afterwards every channel denies.
- `UNSUPPORTED`: enterprise SSO, regional processing and customer-managed keys are **disabled**.

## Unresolved (owner and prerequisites)
- A tenant model, audit (#236), the role model (#239), purpose binding (#745) and revocation after restore (#751) are open prerequisites.
- SSO, regional processing and contractual terms are owner decisions.
- An independently reviewed set of release conditions needs a named reviewer.
