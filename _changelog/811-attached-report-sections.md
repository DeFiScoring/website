## Unreleased — Incidents and research sections can be added to a report (#811)

Covers #808–#815.

Behind `pro_shell` and `pro_reports`, both still off. Everything runs on simulated fixtures.

- An alert case can be added to a report from the risk inbox. The report keeps
  the original time and evidence, every replacement, gap and false recovery,
  the assignment and any blocked delivery. It is frozen in the revision and
  appears the same way in the print preview, CSV and JSON (#811).
- New `/dashboard/dossiers/` screen with three tabs: protocol dossier (#813),
  asset-class sections (#814) and look-through exposure (#815). Each tab can
  add its section to a report.
- A failed sign-in, a rejected watch, a dismissed onboarding dialog and Back
  from a report draft all return to the route and filters you started from.
  A rejected watch now gives its reason in words and puts focus back on the
  address (#809).
- The diligence annex (#808) is in its own pull request and is not part of
  this change. Reports still work without it.
