# X2-822: #822 tenant separation and data exit, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic or sanitized inputs only.
- Command: `node test/risk-tenant-assurance.mjs`

## Observed
```
PASS  ui: own record allowed
PASS  ui: cross-tenant read is the same 404 as a missing record, with no id or file name
PASS  ui: list and cached count include only own, unrestricted records
PASS  api: own record allowed
PASS  api: cross-tenant read is the same 404 as a missing record, with no id or file name
PASS  api: list and cached count include only own, unrestricted records
PASS  queue: own record allowed
PASS  queue: cross-tenant read is the same 404 as a missing record, with no id or file name
PASS  queue: list and cached count include only own, unrestricted records
PASS  viewer: own record allowed
PASS  viewer: cross-tenant read is the same 404 as a missing record, with no id or file name
PASS  viewer: list and cached count include only own, unrestricted records
PASS  admin: own record allowed
PASS  admin: cross-tenant read is the same 404 as a missing record, with no id or file name
PASS  admin: list and cached count include only own, unrestricted records
PASS  admin without a current access review is refused
PASS  a denied cross-tenant attempt is audited without the target id
PASS  restricted records need the restricted_reader role
PASS  offboarding revokes access on every channel
PASS  payloads open only for their own tenant (AAD binds the tenant)
PASS  rotation re-seals every envelope under the new key version
PASS  after retiring k1, rotated records still open
PASS  an old envelope under the retired key is unavailable
PASS  a deletion restriction survives restoring an older snapshot
PASS  restricted material stays inaccessible after restore; permitted evidence is restored
PASS  portable exit manifest lists only permitted records with digests and excludes restricted/deleted with reasons
PASS  …exclusions carry reasons but no ids
PASS  tenant B's exit contains only tenant B's records
PASS  unsupported options stay disabled (SSO, regional processing, customer keys)

29/29 passed
```

## Not run or blocked (labelled)
- UI, API, queue, viewer and admin are exercised through one reference guard, not through live routes. No tenant model exists on main.
- Claude Design frames for the organisation assurance panel are owner-run design work; no prototype page is built for #822 in this branch.
- Independent review of the release conditions, and the SSO, regional and contractual gaps, are owner items.
