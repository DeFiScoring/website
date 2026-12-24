## Unreleased — A deploy needs reviewed proof that the database is migrated (#1519)

- `deploy.yml` refuses to upload unless `release/d1-evidence.json` shows that
  production has every migration of the release, and is at most 24 hours old.
  It checks again after approval, against the exact artifact (#550).
- The release record names the evidence and when it was taken.
- The `D1_SCHEMA_READY_THROUGH` variable is no longer read.
