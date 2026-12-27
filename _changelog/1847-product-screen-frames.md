## Unreleased — call an unconfirmed alert what it is, and frames of seven built screens (#1847, #757, #809, #810, #812, #814, #815, #816, #725)

- A member's alert whose result was never stored reads "Not confirmed: it may have arrived; not resent automatically".
  It read "Sending" or "Failed".
- The staff alert list calls the same delivery "outcome unknown", and says why a delivery was held back.
- Staff who may only read alerts are no longer offered buttons that the server refuses. The refusal closed the console.
- On a phone each delivery in the staff list is a card, so its status and actions are on the screen.
- `scripts/validation/product-frames.cjs` makes phone and desktop frames of the seven screens and checks the keyboard,
  seven widths, 200% text and the way back. The frames and results are in `docs/design/issue-713/product-screens/`.
- The plan board P09 has its own checks at 320, 360, 390 and 1440 px, and its frames show the current board.

Synthetic data in an emulated browser. No physical device or screen reader was used. No migration.
