## Unreleased — Saved views have a server (#233)

Off by default. It needs migration 0064, a limit for `saved_views.count` and
`SAVED_VIEWS_API_ENABLED = "true"`.

- New signed-in routes under `/api/v1/views` to list, save, rename, set as
  default and delete views, and to count what changed since a view was opened.
- A view can be pinned to a published snapshot. If that snapshot is gone, the
  answer names the nearest kept date and changes nothing.
- Account export and deletion cover saved views.
- Opening a live view now records that it was opened, so its change count
  starts from there.
