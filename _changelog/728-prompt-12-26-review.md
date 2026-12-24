## Unreleased — Design prototype: high findings from the prompt 12 to 26 review fixed (#728, #713)

- A review of the #713 boards for prompts 12 to 26 confirmed 21 high findings.
  All 21 are fixed, with the same faults found on neighbouring boards.
- A role that is refused a page or record no longer sees any of it. Private
  notes, client IDs, wallet addresses, incident details and other people's
  changes are left out of the page, not only hidden.
- Stale values stay withheld or dated after a recovery until they are read
  again, and each page says what was re-read.
- Approving external AI access needs the client's consent and a permitted
  person. After consent is withdrawn, book figures are not sent. A change made
  offline reads as queued until it is synced.
- Records stay with their own book, person and environment: report replays, API
  keys, mandate versions, receipts and drafts.
- Imports, manual entries and watched addresses share one duplicate check.
- `test/prototype-713-states.cjs` runs 324 checks and can fill in fields.
