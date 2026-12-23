## Unreleased — The legacy score payloads state their scale (#180)

- `GET /api/wallet-score` now adds `quantity` and `scale { min, max, direction, bands_ref }`, whether or not the wallet is scored.
- `GET /api/score/{slug}` now adds `scale` and `model { family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }` to every score-shaped answer, `unavailable` (502) included. An invalid slug or an unknown protocol gets none of them.
- Additive only. No legacy key is removed, renamed, retyped or given a new value. A body that already has one of these keys is refused, never overwritten (`worker/lib/legacy-additive.js`).
- The protocol fields are added when the answer is served. The score cache, last-good and abstention cache hold the handler's own payload, so a replay carries the fields once, with the same values.
- `test/api-legacy-additive.mjs` now checks the real router's HTTP responses (55 checks). That is the follow-up #562 recorded. Reverting either wiring fails the suite: 38/48 for the wallet route, 46/52 for the protocol route.
- The protocol payload gets no `quantity`. The #174 inventory names it `risk_severity`, and `test/api-legacy-shapes.mjs` refuses an asset-severity value on an unversioned route. The owner ruled on 2026-12-18 that the legacy protocol payload carries no `quantity`.
- Updated: `test/protocol-score-status.mjs` and `test/status-matrix.mjs` kept `model` free for this descriptor. They now require it to be exactly the registered one, the same on a fresh answer and a stale replay.
- Not changed: `POST /api/health-score` (#173), and the protocol `subject` (#159).
- `POST /api/health-score` is deprecated in favour of `GET /api/wallet-score`. It keeps answering; no removal date is set. The welcome dialog now reads the current route, names the band like the rest of the site, and says when a score is incomplete.
