## Unreleased — One operator notice for each automatic quarantine (#115, #214)

- When the automatic guard quarantines an endpoint, `worker/lib/chain/endpoint-notices.js` can now send operators one notice. Until now the event was stored and nothing read it.
  - Overlapping runs send it once. A refused send is retried up to four times. When it is not known whether a notice went out, it is recorded as such and not repeated.
  - Quarantines without a confirmed notice are listed for a person to check.
- Migration `0084_endpoint_notices.sql` adds one table. No existing table changes.
- Not active: no route or scheduled job calls it, and no recipient is set. That is for the owner to decide.
