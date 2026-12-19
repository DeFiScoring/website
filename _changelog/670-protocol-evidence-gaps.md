## Unreleased — Protocol track artifacts, control events into deployment evidence, loss-event dataset (#670)

Issues #505, #506, #507 and #508.

- Protocol-risk track (#505): the four #186 artifacts besides the card
  (exclusions, source hierarchy, confidence rules, fixtures) are drafted in
  `docs/models/tracks/protocol.artifacts.json`; all five pass the gate's
  structural checks and only reviewer sign-off is missing. Evidence naming
  another protocol is refused. Thresholds stay null; nothing is activated.
- Deployment evidence 1.1.0 (#506, #508): a #508 control event closes the
  matching control fact and reopens it from the event (`closes_prior`); an
  upgrade reopens the deployment record with an unknown commit, so an audit
  of the earlier commit reads `changed-since`. Audit pages and the audits
  dashboard show as-of, source, correspondence and the limitation statement.
- Loss events 1.1.0 (#507): reviewed dataset file limited to published
  cohorts, with generated coverage. No cohort is published, so it is empty
  and coverage is unknown.
