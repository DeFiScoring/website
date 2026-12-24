## Unreleased — A job keeps one current inclusion decision per asset (#1507)

- The job reads stored evidence, applies the published inclusion policy and
  records a decision with its reasons only where it changed. It never replaces
  a steward override in force. It is off, and it calls no provider.
