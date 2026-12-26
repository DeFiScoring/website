## Unreleased — Model history, coverage history and revisions in the API (#252)

- **Added:** `GET /api/v1/models/history`, `GET /api/v1/coverage/history` and `GET /api/v1/revisions`. They read stored records and hold no forecast.
- The two cohort reads are paged, newest first. A date on which publication failed is shown as unknown, never as zero coverage.
- An unreadable database answers 503, never an empty history.
- **Added:** the page `/methodology/history/` shows which model version was in use when, the coverage of each snapshot and every changed value.
- **Added:** the page `/methodology/validation/` shows each class's validation report. None has been published, so every class reads "No validation report yet".
- **Added:** `models/history` also returns the wallet versions described in the methodology and versions that only ran in a trial.
