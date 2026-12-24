## Unreleased — Model checks catch NaN inputs and undated values (#250)

- The outage checks now cover an input that says it was observed but whose value is null, absent, NaN or infinite. A model must treat it as a gap with a reason.
- The stale-data check now expects a value with no date, an unreadable date or a future date to be excluded, not treated as fresh.
- Tests only. No model, score or API changes.
