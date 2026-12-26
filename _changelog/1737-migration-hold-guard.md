## Unreleased — CI refuses a migration during the migration hold (#1737, #1726)

- While `.github/migration-hold.json` is on `main`, `CI verdict` fails for a pull request that touches `migrations/`. Until now the hold was only a comment.
- The marker can be removed only by itself, and only while the D1 evidence passes the release gate.
- Every checkout in every workflow drops its credentials.
