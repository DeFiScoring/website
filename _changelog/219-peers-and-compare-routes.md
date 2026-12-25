## Unreleased — Peer groups and asset comparison served by the read API (#219)

- `GET /api/v1/assets/{id}/peers` gives an asset's peer group, its published
  definition and the peers in the ranking. A peer group is the same recorded
  class and sub-class. An asset without them has no peer group, and the answer
  says why.
- `GET /api/v1/compare?ids=` puts two to four assets side by side and says
  whether they are comparable: same subject type, peer group and model version,
  and ratings dated within 24 hours. An asset without a rating fails the checks
  that need one.
- Every compared value is the one on the asset's own page. If any part cannot
  be read, nothing is compared.
- The compare page and the asset page's Peers section use these routes in live
  mode, which is still off.
