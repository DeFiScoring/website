## Unreleased — Withdrawn report access stays closed after replay and restore (#1030, #751)

Fixture-only changes to the Pro recipient path:

- A recipient link opens only while the book's owner still consents to
  sharing that book, and only for a copy of that book. Withdrawing the
  sharing consent also ends the book's existing links, so consenting again
  later does not re-open them.
- Withdrawing archive consent after a report is queued stops the copy from
  being stored. Replaying the job changes nothing.
- After a restore from backup, consent withdrawals are re-applied with the
  other revocations. The restore check refuses to resume when the
  revocation log is missing, older, edited or contains an unknown record.
- An offline restore report counts affected objects, denied reads, reads
  still open and copies already downloaded (which cannot be recalled).
- An independent oracle checks the observed, available and restated
  history selectors (#746).

No migration, route, setting or production data changed.
