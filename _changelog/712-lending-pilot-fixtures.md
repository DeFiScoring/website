## Unreleased — Lending pilot fixtures and the source activation packet (#712)

Offline modules and suites for the five Cloudflare qualification items that
PR #884 does not build:

- an Aave replay from a pinned manifest (#790);
- shared repricing compared with periodic alerts on one fixture (#792);
- a preregistered outcome cohort study (#794);
- a Morpho market and vault look-through (#795);
- hub/spoke and hooked-pool topology with per-deployment admission (#796).

The Aave and Morpho fixtures are reconciled against independent Python
references.

Also added:

- `docs/decisions/source-activation-packet.{json,md}`, the owner decision
  packet for #195 and #785–#787. It lists 13 decisions, the evidence for each
  of the 25 network decisions, the Gateway gates, the pinned-read assumptions
  and the assurance levels.
- A gate that keeps reachability separate from permission to use and
  redistribute data.
- Independent probes for the #884 fixtures.

No source is enabled, nothing is purchased, and no setting, secret or route
changed.
