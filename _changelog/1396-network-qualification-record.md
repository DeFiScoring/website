## Unreleased — One qualification record per network, and unstated costs named (#1396, #257, #785, #793, #832)

Records and offline tooling only. No network is admitted and the pilot decision stays unsigned.

- #785/#832: `docs/decisions/network-qualification.md` shows, for each of the 25 networks, the decision, identity, registry row, adapter, evidence and what is missing. It is generated from the existing records. A test fails if it is stale, or if a network looks further along than its evidence.
- #793: the cost model names meters whose usage a profile does not state and marks the total a lower bound. It counted them as 0. Every committed profile leaves out 12 of 21, including storage, CPU and logs. No total changed. The category that holds such a meter is a lower bound too. A missing or undated plan fee is unknown, not $0, and a fraction of a GB-month is no longer cut to 0.
- #257: a node manifest's credential reference may hold only its name and state. Any other field is refused, and its content is not echoed.
- Handoff for the node and pilot qualification issues: `docs/handoffs/2026-12-23/`.
