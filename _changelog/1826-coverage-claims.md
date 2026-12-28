## Unreleased — Service totals count each request once, and gaps give no claim (#1826, #753)

- In the offline reliability model, a repeated telemetry row no longer adds to the excluded requests.
- One clean window after 29 missing ones gives no claim for the period.
- Diagnostic rows keep a value only when it has its attribute's own shape. A wallet of another chain, a name or a nested value is redacted.
