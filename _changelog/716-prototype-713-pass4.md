## Unreleased — Risk prototype pass 4 for ten design briefs (#716)

- Covers #716–#722, #724, #725 and #728 (issue #713 prototype). New research prototype pages under `prototype/713/pass4/` (noindex, simulated data, not linked
  from site navigation), built from `docs/design/issue-713/pass4/`. Each brief has a phone page at
  390, a reflow page at 320 and a desktop page at 1440:
  - shared frame, state labels and fixture viewer (#716);
  - landing and sample portfolio (#717);
  - phone navigation, deep links and first-run recovery (#718);
  - watchlist changes and unknown positions (#719);
  - health factor and liquidation sensitivity (#720);
  - alert rules, escalation with reassign, and retractions (#721);
  - score scales, missing inputs and evidence changes (#722);
  - Pro report creation and CSV/JSON export on the device, with no AI tokens (#724);
  - plan boundaries on mobile (#725);
  - discovery, comparable peers and point-in-time rankings (#728).
- Browser checks at 390, 320 and 1440 px cover every state, reflow and 31 behaviours
  (`test/prototype-713-pass4.cjs`). Not tested with people, devices or assistive technology.
