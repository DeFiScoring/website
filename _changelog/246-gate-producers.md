## Unreleased — Each release gate names the script that produces its evidence (#246)

- `GATE_POLICY` in `scripts/release-gates.mjs` now has `producer` and `producer_issue` for each gate, and the gate artifact carries both.
- Two of the six gates have a producer: `no_fabrication` and `workflows`. The other four (`provenance`, `top25_reconciliation`, `control_plane`, `restore_rehearsal`) say `null`, and the artifact notes each one.
- No tolerance changes.
- A feature flag the evidence bundle does not state as on or off is now an evaluation error. It used to count as off, which skipped the gate.
- A waiver now needs its audit row in the bundle, committed and with the same gate, person, role, reason and expiry. A reference on its own is rejected.
