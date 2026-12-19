## Unreleased — Mixed-version jobs: outbox envelope, consumer and rollback rules (#756)

- `worker/lib/reliability/version-compat.js` 1.1.0 adds a versioned outbox
  envelope with a payload digest, a consumer that applies, holds (expired, older
  recovery generation, beyond the redrive window) or quarantines each message,
  dead-letter redrive, writer-deploy and rollback rules, and redrive-window
  arithmetic against dedup retention.
- Fix: transport attempt ids are now scoped to their event; a different event
  that reused an attempt id was previously dropped as a duplicate.
