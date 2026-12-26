## Unreleased — The node controller runs in the Worker's own code (#1711, #259, #257, #214)

- The replica controller, the dispatch gate and the operator notices were
  only put together in a test. They now have a host in the Worker: one Durable
  Object per chain, and one function that asks the gate before every read.
- Nothing is bound or switched on. A missing part always means no read.
- After a credential rotation an instance can reconnect without a new
  controller.
