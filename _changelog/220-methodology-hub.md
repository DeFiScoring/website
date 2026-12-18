## Unreleased — Methodology hub: one page per model card (#220)

New public pages at `/methodology/models/`, linked from the methodology
page. No route, flag, migration or rating changes.

- The hub lists every rating model with its registered version, registry
  state, readiness-gate state and whether its overall ratings are published.
  Today it states that 0 of 6 asset classes have passed the gate, so every
  overall asset rating is withheld.
- Each model card has its own page: what it measures, its direction and
  horizon, required inputs, intended and prohibited uses, exclusions, known
  limitations, validation status and change history.
- The pages are generated from the model cards and the model registry by
  `scripts/methodology-hub.mjs`; a test fails if a committed page drifts from
  them, so no version or gate state is typed by hand.
