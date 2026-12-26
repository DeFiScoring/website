## Unreleased — Outcome labels are right at the exact threshold (#249, #248)

Offline validation tooling only. No real evaluation has been run, so no result changes.

- A price exactly at the peg-loss limit could be labelled a loss, and a fall exactly at the drawdown limit could be missed. Both now follow the written definition.
- A limit that is not set yet is refused. Before, it was read as zero and every series became an event.
- The look-ahead guard refuses a record whose time cannot be read, and two different values recorded at the same moment.
