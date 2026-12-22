## Unreleased — Mixed-version retry ordering and malformed envelopes (#1240, #756)

- A duplicate transport delivery is a no-op for the business sequence watermark.
- Refuse malformed expiry, sequence and absent payload fields, and require the
  duplicate identity to match the verified payload digest.
- Five offline regression checks cover delayed corrections and valid work after
  a malformed envelope; no hosted queue or production binding is enabled.
