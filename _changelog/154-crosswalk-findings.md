## Unreleased — Crosswalk findings are kept, and provider coverage reconciles to the registry (#154)

- Provider reconciliation findings are now stored by migration
  `0056_crosswalk_findings.sql`, with a ledger row for every provider run:
  - each finding keeps both sides' values, their sources, the observation
    time and a stable dedupe key;
  - running the same listing again changes nothing.
- A partial, failed or empty provider run is recorded but clears no finding
  and changes no mapping. An outage is never read as a resolution.
- A finding a steward has dismissed or accepted is not reopened by later
  runs.
- A coverage summary per provider and chain, as of any time, counts every
  registry deployment once as mapped, disputed or unmapped. Its totals
  equal the registry's own.
- Nothing schedules the runs yet, and no public route serves the summary
  (#109, #157).
