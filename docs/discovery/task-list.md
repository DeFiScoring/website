# Moderated task list (#542, option C). Prepared, not yet used.

This list reuses the fixed-question, task-time protocol of #253 and #247 (`docs/validation/operating-metrics.md` §4; `docs/validation/benchmark-protocol.md` criterion 6):
- one task at a time, with the question read verbatim;
- timing starts when the question is read and stops at the participant's answer or at the time limit;
- each attempt records success, partial or fail, and the reason;
- the report gives sessions, successes, and the median seconds among successes;
- think-aloud notes are kept private.

A task is run only when its journey is usable on the participant build. Synthetic data is used throughout, and no participant's own holdings are used.

| Task | Journey | Fixed question | Success when | Limit |
|---|---|---|---|---|
| T1 | #216 research | "Find the published rating for asset X and the date it was computed." | Rating and as-of time stated | 3 min |
| T2 | #216 research | "Why is asset X withheld? What would change that?" | Withheld reason and missing input named | 4 min |
| T3 | #224 portfolio | "Import the sample holdings file and tell me the largest issuer exposure." | Issuer and share stated, after look-through | 6 min |
| T4 | #224 portfolio | "Run the peg-loss scenario and say which holding contributes most to the loss." | Holding named, and the horizon and assumptions read back | 6 min |
| T5 | #224 alerts | "Set an alert for when asset X's liquidity metric goes below the sample threshold. What happens if the data is missing?" | Rule saved in dry run, and missing-data behaviour stated | 5 min |
| T6 | #225 reviewer | "Open the newest alert and say whether the change came from the model or the market." | Attribution stated with its evidence | 5 min |
| T7 | #225 reviewer | "Download the report, then confirm it regenerates to the same content." | Report downloaded and verification passes | 5 min |
| T8 | #225 reviewer | "Record a disposition for this incident." | Disposition recorded with a reason | 3 min |
