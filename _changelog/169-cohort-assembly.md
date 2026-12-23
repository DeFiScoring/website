## Unreleased — cohort assembly from stored rows, and a publication gate that refuses by default (#169, #161, #164, #165, #167, #170)

The ranking kernels were on `main` but only tests joined them, and no single check stood between a built snapshot and the public API. Nothing is published by this change.

- `worker/lib/cohort-assembly.js`: reads the registry, decisions and observations at a declared time and as known at another, and returns the input of a rank snapshot. The same tables replay a snapshot as published, or give its corrected view.
- `worker/lib/publication-gate.js`: refuses unless source rights, numeric thresholds, an independent human reconstruction and the designated owner's approval are all recorded for that exact content. All thresholds are unset.
- `worker/lib/source-policy.js`: when one source stated two values for the same instant, the cap depended on the order the rows were read in. It is now `conflicting`, with no cap.
- `worker/lib/cohort-selection.js`: a change of a cited netting leg counts as an input change in the shadow comparison.
- `test/cohort-reconstruction.mjs`: first 25 and first 100 against an oracle that shares no kernel code, one asset per defect, historical replay, restatement and the gate.
- Docs: `docs/data-contracts/cohort-assembly.md` and the decision packet `docs/validation/cohort-publication-decision-packet.md`.

No migration, no route, no cron entry.
