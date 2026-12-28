# Storage of the `/v2` API and assistant connections

**Proposed (#797, #798, #799, #800, #867).** The tables are in
[distribution-storage.sql](distribution-storage.sql), the code is
`worker/lib/distribution-store-d1.js`. The SQL is not a migration: `migrations/`
is closed while `.github/migration-hold.json` is on `main`. No route uses the
module yet.

The rules stay where they were, in `dev-keys.js`, `mcp-grants.js`,
`distribution-batch.js` and `distribution-events.js`. The storage module loads the
rows of one request, lets those rules decide, and writes with a condition.

## What is kept

| Table | Holds | Never holds | Ends |
|---|---|---|---|
| `distribution_drafts` | A key or connection waiting for confirmation | A key or token | After 10 minutes, or once used |
| `distribution_keys` | Hash, scopes, books, author, approval, times | The key | With the author's account |
| `distribution_grants` | Hash of the token, resource, the terms agreed to | The token | With the user's account |
| `distribution_revocations` | Opaque id and time of every end | Anything about a person | Never |
| `distribution_usage` | One count per customer, environment and day | What was read | Not decided |
| `distribution_activity` | Tool, outcome, number of fields | Values, subjects | After 90 days |
| `distribution_batches`, `_rows` | The rows asked for and their results | A result for a denied row | At the batch's expiry |
| `distribution_deliveries` | Attempts and outcome per event | The event's content, the address | Not decided |

## Rules a caller must keep

1. **Nothing is cached.** Every request reads the key or connection again. The MCP
   server reads it before the call, after the body, and after counting.
2. **No count, no answer.** If the count cannot be written the answer is
   `quota_unavailable`. If the database cannot be read, the MCP server answers 503.
3. **No record, no answer.** `grantSession().flush()` must finish before the response
   is sent. If it throws, send 503 instead.
4. **An end is final.** The tables refuse to clear or postpone one, or to change what
   a key or connection was given.
5. **A batch row is one transaction:** result, charge and position. A crash, a second
   runner or a cancellation cannot bill a row twice or bill one that was not stored.
6. **An event may arrive twice** if the Worker stops between sending and recording.
   Receivers use the event id, as `docs/api/v2/README.md` says.
7. **After a restore,** call `reapplyRevocations` with a journal kept outside this
   database before serving anything. Without one it refuses.

## Still open

| Item | Who |
|---|---|
| A migration slot after the hold (0091 is the next free one) | Integrator |
| The routes, behind flags that are off | After the slot |
| Copying `distribution_revocations` outside D1, with the ledger of #1509 | After #1509 merges |
| The tables in account export; `users` deletion already removes the personal rows | With the migration |
| How long counts and receipts are kept | Owner |
| The authorization server for connections (#800) | Owner |

A key that an administrator made by rotating belongs to that administrator. It stays
when the first author's account is deleted, as it does when they leave the team.

## Tested

`node test/distribution-store-d1.mjs` runs the same checks on node:sqlite, on top of
every migration, and on the D1 of a local workerd. It has not run on a remote D1.
