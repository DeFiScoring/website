## Unreleased — Model history, coverage history and revisions in the API (#252)

- **Added:** `GET /api/v1/models/history`, `GET /api/v1/coverage/history` and `GET /api/v1/revisions`. They read stored records and hold no forecast.
- The two cohort reads are paged, newest first. A date on which publication failed is shown as unknown, never as zero coverage.
- An unreadable database answers 503, never an empty history.
