## Unreleased — Challenge a figure, blind review and corrected report, on fixtures (#752)

A research prototype behind the `challenge_journey` preview gate. Simulated data only; no route, notice or deletion is live.

- A recipient of a dated Pro or advisor report can challenge one figure or one
  wallet association in the exact version they hold. A repeat submission
  returns the same case. Their case status never shows reviewer identity,
  private notes or another book.
- Two reviewers seal judgments without seeing each other's. A conflict
  recuses and returns the case for assignment. Insufficient evidence, no
  judgment, disputed and publication pending are separate states. An edit
  after approval stops the approval from publishing.
- A correction links the original and the replacement both ways, lists what
  changed and what still stands, and is told apart from a later event.
  Revoked or restricted access gets a minimal status. No text claims that a
  downloaded copy was deleted.
- Report history, the HTML page and print show the same version status line.
- Revocation and restore are synthetic inputs until #751 lands.
