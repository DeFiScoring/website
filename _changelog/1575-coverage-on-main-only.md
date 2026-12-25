## Unreleased — Coverage records run on main only (#1575)

- The "Coverage records (not required)" job no longer runs on pull requests. It
  repeated the whole test suite and slowed the queue (#1077). The required
  checks still run every test on every pull request.
