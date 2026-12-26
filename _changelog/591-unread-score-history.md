## Unreleased — A score history that could not be read is not shown as empty (#591, #240)

- Fixed: when the stored scores could not be read, `GET /api/health-score/{wallet}/history`
  answered with an empty history, and the dashboard said that the trend would appear later.
  The route now answers `503 history_unavailable`, and the dashboard says that the history
  could not be read.
- Fixed: when a member's plan could not be read, the same route cut the history to the free
  window and the dashboard suggested an upgrade. It now answers `503` too.
- `POST /api/health-score` still returns the score, with `history_unavailable: true`.
- A sign-in whose one-time code could not be checked now answers `503` instead of `401`.
