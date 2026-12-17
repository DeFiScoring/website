## Unreleased — Tenant-scoped ratings, evidence and stress API, not routed (#797)

- `worker/handlers/ratings-v2.js` and `worker/lib/ratings-v2.js`:
  `GET /api/v2/ratings/{kind}/{subject}`, `GET /api/v2/evidence/{id}` and
  `POST /api/v2/stress`.
  - **Not routed.** The line is requested from S03 on #200.
  - **Off by default.** It answers only when `RATINGS_V2_ENABLED` is `"true"`.
  - **No legacy route changes.**
- **Resolution order:** tenant, subject, grant, quota, data rights,
  publication revision, evidence pointer, before anything is read.
- **Values:** typed decimal strings with scale and direction. Null is never a
  score.
- **Errors:** typed refusals, including 422, 429 and 503 stale.
- **History:** historical `as_of` reads, and a superseded revision names its
  successor.
- **Stress:** bounded input, computed on a frozen report revision only.
  - EX-104 −15% gives HF 1.0625 with a 500 buffer, the same as the Pro report
    preview for the same digest.
  - Cross-book and non-final evidence are refused.
- **Contract:** `docs/data-contracts/ratings-v2.md` and an OpenAPI document
  whose examples come from the handler. The deprecation rules are proposed
  for the owner.
- `test/ratings-v2.mjs`: 58 checks.
