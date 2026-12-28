## Unreleased — Two Stripe reports at once can no longer undo each other (#1700)

- When two reports about one subscription were handled at the same moment, the
  older answer from Stripe could be stored last: a cancelled plan came back, or
  a paid one was lost. Such a report now asks Stripe again before it writes.
