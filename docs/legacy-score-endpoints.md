# Legacy score endpoints: how the freeze is kept (#180)

For maintainers. What a client can rely on is in [api-migration.md](api-migration.md), published at `/api/migration/`; that page names no file, test or issue.

## The freeze

`test/api-legacy-shapes.mjs` enforces the freeze. It replays every legacy endpoint and compares the keys and types of each response with a golden record (`test/fixtures/legacy-api-shapes.json`). It also pins the bytes of the badge and share card for a fixed stored row, and enumerates the router's imports to check that no unversioned route can reach asset-risk code.

- **Withheld protocol score:** `score` is `null` when it is withheld or the source is unavailable (#119).
- **Badge and share card, stored row unreadable** (no database binding, or the query fails): #591. Whether the answer should be 503 instead of 200 is an open decision in `docs/data-status.md`.
- **Asset alerts:** #116. **Asset risk fields under `/api/v1`:** #179.
- **`POST /api/health-score`:** since #173 it runs the wallet model behind `GET /api/wallet-score`; the older four-pillar arithmetic is no longer served. Deprecated by owner decision, 2026-12-23. The notice of at least 180 days is an owner decision too. The history route is not part of either.

Browser callers of the two health-score routes today:
- `POST /api/health-score`: none. The first-scan step of the welcome dialog and the unused health-score widget read `GET /api/wallet-score`.
- `GET /api/health-score/{wallet}/history?days=365`: `assets/js/dashboard-home.js` and `assets/js/dashboard-score.js` (the score history charts).
- `assets/js/dashboard.js` no longer calls either route; it reads `GET /api/wallet-score`, and only a comment names the old route.

## The additive fields

| Field | Payload | Issue |
|---|---|---|
| `subject` | wallet | #156. The golden record lists it for the three wallet cases, so `test/api-legacy-shapes.mjs` fails if it is removed or reshaped |
| `subject` | protocol | #156, when the slug has a current registry mapping (#159) |
| `scale`, `quantity` | both; `quantity` on the wallet only | #174, #180 |
| `model` | protocol | #180 |
| `critical_condition` | protocol | #525, `docs/models/critical-conditions.md` |

`quantity` is not on the protocol payload: the #174 inventory names it `risk_severity`, and no unversioned route may carry an asset-severity value. The owner ruled on 2026-12-18 that the legacy protocol payload carries no `quantity`.

The values come from `worker/lib/legacy-additive.js`. That module takes the wallet quantity and both scales `{min, max, direction}` from the #174 legacy inventory, and the protocol `model` from the registered legacy model. It leaves the wallet `subject` as it is. It refuses to overwrite any existing key. The protocol fields are added when the answer is served, so the stored copies (score cache, last-good and abstention cache) hold only the handler's own payload. A replay gets the fields once, with the same values.

`test/api-legacy-additive.mjs` checks the real router's HTTP responses:
- the served body, minus the additive keys, run through the module again rebuilds the served body exactly. So every legacy key keeps its value and nothing else was added;
- every `null` on the unscored wallet response is still `null`;
- the wallet `subject` is the served one, unchanged, and no output carries a `{ type, id }` subject;
- the golden shapes still pass;
- a body that already has one of the keys it adds is refused;
- a cache replay carries the same values, and the stored copies have none of the keys;
- an `unavailable` protocol answer keeps its 502, `status` and null `score`, and still states its scale;
- no asset-severity value appears.
