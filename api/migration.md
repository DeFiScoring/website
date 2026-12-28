---
layout: default
title: API migration notes
permalink: /api/migration/
description: "Legacy score endpoints, their frozen fields and the versioning rules for /api/v1."
---
<!-- Published copy of docs/api-migration.md (#555): docs/ is never published.
     test/site-build.mjs holds this body equal to that file; edit both. -->

<div class="legal-page" markdown="1">

# API migration notes: legacy score endpoints and `/api/v1` (#180)

The unversioned score endpoints are **frozen**. Their paths, field names, JSON types, scales, band keys and HTTP status codes will not change. New fields may be added, so a client must ignore keys it does not know.

`test/api-legacy-shapes.mjs` enforces the freeze. It replays every legacy endpoint and compares the keys and types of each response with a golden record (`test/fixtures/legacy-api-shapes.json`). It also pins the bytes of the badge and share card for a fixed stored row.

## Legacy fields

### Wallet credit score (`GET /api/wallet-score`)

| Field | Meaning | Direction and scale | Not comparable with |
|---|---|---|---|
| `score` | Wallet credit score, or `null` when unscored | 300–850 integer; higher is a stronger on-chain record | The Protocol Safety Score and any asset risk severity |
| `score_band` | Band of `score`: `excellent`, `good`, `fair`, `poor`, or `unscored` | Fixed keys | Asset risk bands, which use different keys and labels |
| `model` | Wallet model version (`YYYY.MM`). A change within the 300–850 scale bumps it, and stored history marks the boundary. | — | — |
| `coverage` | Share of the score's inputs that were observed live | 0–1; it is coverage, not confidence | Model confidence |
| `scored` | Whether a score was produced | boolean | — |
| `reason` | Why there is no score, when `scored` is false | string code | — |

### Protocol Safety Score (`GET /api/score/{slug}`)

| Field | Meaning | Direction and scale | Not comparable with |
|---|---|---|---|
| `score` | Protocol Safety Score, or `null` when it is withheld or the source is unavailable (#119) | 0–100; higher is safer | The wallet credit score, and any asset risk severity (where higher means more risk) |
| `band` | `green`, `yellow` or `red`; `null` when the score is withheld | Fixed keys | Wallet bands and asset risk bands |

### Other legacy surfaces
- **Badge (`/badge/{wallet}.svg`) and share card (`/card/{wallet}.svg`).** Both render the latest stored 300–850 wallet row. Their output for a given stored row is pinned byte for byte. When the stored row cannot be read (no database binding, or the query fails) they say "unavailable" rather than "no scan yet" / "Not scored", answer `cache-control: no-store` and carry `x-defiscoring-data-status: unavailable` (#591); the HTTP status is 200 as before, and whether it should be 503 is an open decision in `docs/data-status.md`.
- **Webhook `alert.fired` (`score_change`).** Scores and deltas are in wallet points and stay in wallet points. New asset alerts (#116) will say which quantity they carry.
- **`POST /api/health-score` and `GET /api/health-score/{wallet}/history`.** Legacy, and not documented in `api.md`, which points here. The history endpoint's response shape is frozen here. Since #173 the POST route runs the wallet model behind `GET /api/wallet-score` and answers `scored: false` with `score: null` where that route does; the older four-pillar arithmetic is no longer served. The POST route is deprecated (owner decision, 2026-12-23): use `GET /api/wallet-score?wallet=`. It keeps answering until a removal date is announced here, and for at least 180 days after that announcement (owner decision). The history route is not part of that decision. Browser callers today:
  - `POST /api/health-score`: none. The first-scan step of the welcome dialog and the unused health-score widget read `GET /api/wallet-score`.
  - `GET /api/health-score/{wallet}/history?days=365`: `assets/js/dashboard-home.js` and `assets/js/dashboard-score.js` (the score history charts). When the history or the member's plan cannot be read it answers `503 history_unavailable`, never an empty list.
  - `assets/js/dashboard.js` no longer calls either route; it reads `GET /api/wallet-score`, and only a comment names the old route.

## Moving off `POST /api/health-score`

Both routes run the same wallet model, so for the same readings the score, band, coverage and pillars are the same. Only the request and a few fields differ. The first two rows of the table are what the old route takes in its body; the others are fields of its answer.

| `POST /api/health-score` | Use instead |
|---|---|
| `{ "wallet": "0x1234…" }` | `GET /api/wallet-score?wallet=0x1234…` |
| `history_limit` | `GET /api/health-score/{wallet}/history?days=` |
| `history`, `history_unavailable` | The same history route. It answers `503 history_unavailable` when the history cannot be read. Its rows also carry `model`, which marks a model change. |
| `score`, `score_band`, `scored`, `reason`, `explanation`, `model`, `coverage`, `pillars`, `adjustments`, `raw_h_s`, `methodology`, `scoring_currency`, `subject`, `timestamp`, `wallet`, `success` | The same field names, types and meanings |
| `cached`, `persisted`, `route`, `disclaimer` | No replacement. They describe how the old route answered, not the wallet. |

`GET /api/wallet-score` also carries `quantity`, `scale`, `as_of` and `freshness`, and `inputs_unread` when a source did not answer. The old route has none of these. Check `scored` before you read `score`: an unscored wallet has a null `score` and a `reason` on both routes.

### Stages

| Stage | What a client sees | Where it stands |
|---|---|---|
| Replaced | Both routes answer | Done |
| Announced | A removal date on this page. The old route carries `Deprecation` and `Sunset` headers and keeps answering for at least 180 days. | Not started. No date is set. |
| Removed | `410` with a pointer to `GET /api/wallet-score` | Not started |

The 180 days run from the day the date is on this page and the headers are live, whichever comes later. The history route is not part of this removal.

## Asset risk lives only under `/api/v1`
Asset risk severity, model confidence, coverage and published snapshots (#179) are served only under `/api/v1`. They never appear on an unversioned path, and never in a field called `score` without a `quantity`. The test enumerates the router's imports to check that no unversioned route can reach asset-risk code.

Asset risk severity is a different quantity for a different kind of subject. It is not comparable with the wallet credit score or the Protocol Safety Score. **There is no conversion formula between them, and none will be published or implemented.** If a successor protocol model is ever registered, the legacy protocol endpoint will keep serving the registered legacy model's output and add a `superseded_by` link.

## Versioning rules for `/api/v1`
- **Additive, allowed within v1:** new optional response fields, new endpoints, new enum values in fields documented as open-ended, and new query parameters with defaults that keep current behaviour.
- **Breaking, requires `/api/v2`:** removing, renaming or retyping a field; changing a scale, a direction or a band key; changing what a status code means; changing a default.
- **Retirement:** product sets a minimum notice period before any retirement. Once a retirement is announced, responses carry `Deprecation` and `Sunset` headers. A retired path answers `410` with a pointer to its replacement. No retirement date is set today.

## Additive fields on the legacy payloads
Clients must ignore unknown keys until `api.md` marks these stable.

Served now:
- `subject: { subject_type, subject_id }` on the wallet payload (`GET /api/wallet-score`), since #156. `subject_type` is `wallet` and `subject_id` is the lower-case address. The golden record lists it for the three wallet cases, so `test/api-legacy-shapes.mjs` fails if it is removed or reshaped.
- `scale: { min, max, direction, bands_ref }` (#174) on both score payloads (#180), and `quantity` (`wallet_creditworthiness`) on the wallet payload. The wallet payload states them whether or not it is scored. On `GET /api/score/{slug}` every score-shaped answer carries them, including partial, stale, abstaining and `unavailable` (502) answers. An invalid slug (400) or an unknown protocol (404) does not.
- `model: { family_id, version, superseded_by }` on the protocol payload: `protocol-safety`, `legacy-2026`, `superseded_by: null`. The wallet payload keeps its own `model` (a version string), unchanged.
- `subject: { subject_type, subject_id }` on the protocol payload (#156), when the slug has a current registry mapping (#159). `subject_id` is a `prt_…` registry id, not a slug. A slug without a mapping has no `subject`, so clients must not require it.
- `critical_condition: { state, codes, as_of, text }` on the protocol payload (#525), beside `subject`. It lists the critical conditions reviewers have recorded that are in force at the time of the answer (`docs/models/critical-conditions.md`). It never changes the score. `state` is `none_recorded`, `active` or `review_overdue`. If the records cannot be read, the key is absent; absence is not "none recorded".

Not served yet:
- `quantity` and `scale` on `POST /api/health-score`. The route is deprecated (above). It does carry `subject`.

Not served, by decision:
- `quantity` on the protocol payload. The #174 inventory names it `risk_severity`, and no unversioned route may carry an asset-severity value. The owner ruled on 2026-12-18 that the legacy protocol payload carries no `quantity`. `scale.direction` (`higher_is_safer`) says how the number reads.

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

</div>
