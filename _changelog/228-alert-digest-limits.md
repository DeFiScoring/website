## Unreleased — Alert digests: bounded size, cross-runtime limit checks, subject-rule library (#228, #227)

- Quiet-period digests are split at `digest_max_items` (default 50, provisional),
  oldest first. Each part is its own message and claim, and every event keeps its
  original time.
- `test/alert-store-d1-limits.mjs` checks the D1 alert store under D1's
  100-parameter limit on the node shim and, with `--workerd`, on local workerd D1:
  claims of 48 and 150 ids, 101-item reads and inserts, and a 120-event digest
  through the pipeline. Both runtimes must give identical results.
- The D1 alert store suite now checks that a send with an unknown outcome is never
  resent across restarts, and that a durable retry is sent once.
- `worker/lib/alert-rules-v1.js` (#227) adds a library, with no route yet, for
  rules on assets, watchlists and portfolios. It offers only metrics whose data
  source can produce events, and refuses the rest with a reason. It validates
  rules, labels dry runs as replays of past data, and provides a CRUD service with
  quota and version checks. Legacy wallet rules are unchanged.
