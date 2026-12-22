# S14 — Institutional diligence annex parity (#808)

Base: main `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Existing S18-F11/F12/F13 fixes are present on main and retained. This is a synthetic model-level implementation and test record, not the institutional product release or independent human approval.

## Reproduction and verification

- Baseline: `node --import ./test/lib/net-guard.mjs test/risk-diligence-annex.mjs` passed 35/35.
- Added ten checks. On the unchanged implementation, provenance, subject headings, classification limitations, extra rows, structural comparison and mutation-isolation checks failed; malformed package checking threw. On the changed implementation: **45/45 checks passed**, under the repository network guard.
- Inputs: existing fictional native asset and receipt, stablecoin, governance token and tokenized claim. The synthetic conflicting record retains both source receipts, and a restricted raw value stays out of both models. A separate fixture has a permitted nested issuance policy. Mutating the PDF model does not change the input annex or its serialized package.
- Expected vs observed: the four existing print cells are unchanged; fifth cell carries only the metadata already admitted into the annex. Subject/kind and classification note match the package. Missing metadata is null. Extra rows and altered source, heading, classification, nested value or inventory cells fail parity; malformed packages fail with an explicit diff.
- Syntax and changed-lines identity hygiene checks pass.

No changes to external-use requirements or source policy, entitlement, report core or production. No actual PDF renderer, full repository runner, live service, design-frame, 320/390/1440 browser, screen-reader or paper-print test was run for this slice. Human independent sign-off, institutional intended-use and source-rights review and the actual reviewed report integration remain open. Do not close #808 on this record alone.
