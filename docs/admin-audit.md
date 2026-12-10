# Admin audit contract (#236)

Code: `worker/lib/audit.js` (contract, classification, redaction, chain),
`worker/lib/admin.js` (`recordAudited`, `readReason`) · Migration:
`0028_admin_audit_durable.sql` · Test: `test/admin-audit.mjs`

## What every row records

| Field | Meaning |
|---|---|
| `actor_id`, `actor_wallet` | the signed-in principal (SIWE session) |
| `actor_role` | role in force (#292): live role ids joined with `+` in roles mode, `legacy_admin` for the legacy flag, both in dual mode, `system` for the expiry job, `bootstrap_nominee` for the owner ceremony (#358), whose actor holds no role yet. `NULL` on rows written before #292. |
| `scope_env`, `target_type`, `target_id` | environment (`AUDIT_ENV`, else `unspecified`), resource class, resource id |
| `action`, `criticality` | from `ACTIONS` in `worker/lib/audit.js` |
| `before_json`, `after_json` | allowlisted and redacted snapshots |
| `reason` | required for critical actions (400 `reason_required` otherwise) |
| `request_id` | `cf-ray` (or `x-request-id`, or a generated id) |
| `outcome` | `succeeded`, `failed`, or `intent` (an external effect is pending) |
| `completes_id` | the intent row a `succeeded`/`failed` row completes |
| `chain_seq`, `prev_hash`, `row_hash` | tamper-evidence hash chain |
| `created_at` | unix ms |

Rows written before migration 0028 have none of the new fields. The API
returns them with `recorded: false` and nulls, and the console shows them as
"not recorded". Nothing is backfilled.

## Classification

| Action | Route | Criticality | External effect |
|---|---|---|---|
| `user.patch` | `PATCH /api/admin/users/{id}` changing `suspended` or `is_admin` | critical | — |
| `user.note` | `PATCH /api/admin/users/{id}` with a note only | routine | — |
| `sub.cancel` | `POST /api/admin/subscriptions/{id}/cancel` | critical | Stripe |
| `sub.refund` | `POST /api/admin/subscriptions/{id}/refund` | critical | Stripe |
| `sub.tier_override` | `PATCH /api/admin/subscriptions/{id}` | critical | — |
| `alert.replay` | `POST /api/admin/alerts/deliveries/{id}/replay` | routine | email / Telegram / webhook |
| `lead.opt_out` | `PATCH /api/admin/leads/{email}` | routine | — |
| `lead.delete` | `DELETE /api/admin/leads/{email}` | critical | — |
| `retention.run` | `POST /api/admin/retention/run` | critical | deletes in statements the handler does not own |
| `registry.endpoint.update` | (control plane, #204/#214) | critical | — |

A future control-plane mutation must get a row here and in `ACTIONS`. The
test fails for a mutating admin handler that does not commit through
`recordAudited`.

## Durability

- **Local mutation:** the change and its audit row go to D1 in one `batch`,
  which D1 runs as a single SQL transaction. The audit row goes first. If the
  batch cannot commit, the change has not happened and the route answers
  `503 audit_unavailable`. The test shim (`test/d1.mjs`) gives `batch` the
  same all-or-nothing behaviour.
- **External effect:** an `intent` row is committed before the call, and if
  it cannot be written, nothing is sent. Afterwards a `succeeded` or `failed`
  row completes it, carrying the same `request_id`, and any local change is
  committed with that completion row. If the completion cannot be written
  after the effect happened, the intent row remains as the record, and the
  response says `audit: "intent_only"` where it applies.
- **Concurrency:** `chain_seq` is unique. A writer that loses the race is
  retried on the new chain head, with its mutations, because the failed batch
  was rolled back.

## Redaction

Snapshots keep only each action's allowlisted fields. In those fields, any
value that looks like a credential is replaced by `redacted:<12 hex of
sha256>`: Stripe keys, `whsec_`, bearer tokens, JWTs, 32-byte hex,
credentials in a URL, or a key in a provider URL path. The same applies to any
field whose name looks like a secret. The same value always maps to the same
reference, so occurrences can be correlated without storing the value.

## Append-only, tamper evidence, retention

- Triggers refuse `UPDATE` and `DELETE` on `admin_audit_log`.
- `row_hash = sha256(JSON of the hashed fields, including prev_hash)`.
  `GET /api/admin/audit?verify=1` (and `verifyAuditStore`) re-computes the chain
  and reports `edited`, `broken_link` and `missing` rows.
- **Retention:** audit rows are kept for the life of the service. The daily
  retention prune does not touch `admin_audit_log`, and the test asserts that
  a prune leaves every row, including one dated 1970. Moving old rows to
  long-term storage is #114's decision, and the chain must still verify
  afterwards.

## Shared-secret route

`POST /api/account/retention/run` (header `X-Admin-Token`) mutates with no
attributable principal. **Decision: retire it** in favour of the session-gated
`POST /api/admin/retention/run`, which is audited. The route lives in
`worker/index.js`, which open PRs #86 and #256 also edit. Removing it is a
follow-up once that file is free (#200). Until then it remains the one
unattributed mutation path, and it is listed here so it is not forgotten.
