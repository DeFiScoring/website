## Unreleased — Node health is measured on a schedule and can steer routing (#1712, #209)

- The node controller's alarm now probes every node once a minute and keeps
  its 15-minute window when the object restarts.
- A node on another network, or with another block at the finalized
  checkpoint, is quarantined and the operator gets a notice.
- Routing can avoid unhealthy nodes. This is off, and so is the probe itself:
  nothing binds the object that runs it.
- A measurement now counts as current for 150 seconds instead of 60, so a
  probe that runs once a minute does not flicker between healthy and unknown.
