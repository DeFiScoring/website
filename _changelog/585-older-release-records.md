## Unreleased — A busy merge day no longer hides the last release (#585, #553)

- The release report and the deploy's rollback plan read the 50 newest deploy
  runs. When superseded runs filled that window, the release in production was
  reported as "never published by the deploy workflow", and no rollback target
  was named. Older release records are now found by name and read as well.
- If those records cannot be listed, the publisher is "unknown", not "never
  published".
- Refused and superseded deploys leave records too. The search goes on past
  them until it reaches a verified release, up to 100 older records.
