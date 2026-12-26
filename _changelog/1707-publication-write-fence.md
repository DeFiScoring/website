## Unreleased — The database refuses a publication from an old recovery generation (#1707, #755)

- The recovery fence checked the generation before a publication started. A
  whole recovery could finish between that check and the write. The write
  itself now tests the generation, so a late publication stores nothing.
- Rankings and coverage answer "registry unavailable" while the database is
  marked closed for recovery.
- Migration 0090. Until the control record is copied into the database, nothing
  changes. The control record is not bound in production.
