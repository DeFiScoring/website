## Unreleased — Backfill changes and their audit rows commit together (#236)

- Planning, starting, pausing, resuming or cancelling a backfill now commits in
  one batch with its audit row. Before, a failed audit write answered 503 but
  the backfill had already changed. A lost race answers 409 `version_conflict`.
- A credential pasted into an audit reason or an admin note is stored as a
  reference. The rest of the text is kept.
- `GET /api/admin/audit` returns `actor_wallet_status`, and `null` where an old
  row stored an empty wallet.
