## Unreleased — A second push no longer waits behind a cancelled CI run (#1682, #571)

- Each CI job that does work has its own cancel group. The summary jobs of a
  cancelled run can no longer hold up the run that replaced it.
