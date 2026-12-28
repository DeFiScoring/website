## Unreleased — Network risk: typed facts, settlement path and critical facts (#1822, #514)

- `worker/lib/network-facts.js` checks the value of every network factor and works out producers needed for control, time left to leave before an upgrade, halted share and settlement time.
- Six critical facts are listed one by one, and a network inherits those of the network it settles to. There is no overall value.
- Contract: `docs/models/network-facts.md`. Research only: no page uses it and no real network has been read.
