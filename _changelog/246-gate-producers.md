## Unreleased — Each release gate names the script that produces its evidence (#246)

- `GATE_POLICY` in `scripts/release-gates.mjs` now has `producer` and `producer_issue` for each gate, and the gate artifact carries both.
- Two of the six gates have a producer: `no_fabrication` and `workflows`. The other four (`provenance`, `top25_reconciliation`, `control_plane`, `restore_rehearsal`) say `null`, and the artifact notes each one.
- No gate's rule, tolerance or result changes.
