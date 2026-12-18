## Unreleased — Diligence annex: missing fields, legal wording and export parity (#1051)

The annex stays off for external use. It runs on synthetic records only and
has no production caller (#808).

- A fact with no reviewer, no verification state or no recheck date is now
  shown as missing. Before, it could appear as verified (S18-F12).
- A fact whose wording implies a legal or accounting status is now withheld
  until a reviewer approves it. This covers "investor-protected",
  "off-balance-sheet", "cash equivalent", "insured" and "guaranteed", and
  wording inside structured values (S18-F11).
- The printable annex now names the version it corrects. The check that the
  printable and machine-readable annexes match now compares every model
  inventory entry, not just their count (S18-F13).
