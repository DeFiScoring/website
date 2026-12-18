## Unreleased — Independent oracle for the validation math (#248, #249, #251)

Verification only. No product claim, displayed number, route or model changes.

- New suite `s28-validation-oracle`. It re-derives these from the written specs and agrees exactly on seeded synthetic cases:
  - concordance;
  - Spearman correlation;
  - lead-time quartiles, missed events, false alarms and censoring;
  - peg-loss, drawdown and liquidity-shock labels;
  - the volatility baseline;
  - walk-forward event attribution.
- Ten divergences from the specs and two open questions are recorded for their owners. Each one is pinned to `docs/verification/s28/evidence-records.json`. Among them:
  - a missing price is labelled as a peg loss or a 100% drawdown;
  - abstaining before an event removes the event from the walk-forward counts;
  - the comparison counts unresolved horizons as non-events;
  - the comparison checks its minimum on decision rows rather than distinct, paired events.
