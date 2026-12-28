---
layout: default
title: API migration notes
permalink: /api/migration/
description: "Legacy score endpoints, their frozen fields and the versioning rules for /api/v1."
toc: true
crumb: Migration notes
crumb_parent: { title: API Documentation, url: /api/ }
---
{%- comment -%}
  Published copy of docs/api-migration.md (#555): docs/ is never published.
  test/site-build.mjs holds this body equal to that file; edit both.
{%- endcomment -%}
<div class="legal-page" markdown="1">

# API migration notes: legacy score endpoints and `/api/v1`

The unversioned score endpoints are **frozen**. Their paths, field names, JSON types, scales, band keys and HTTP status codes will not change. New fields may be added, so a client must ignore keys it does not know.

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
| `score` | Protocol Safety Score, or `null` when it is withheld or the source is unavailable | 0–100; higher is safer | The wallet credit score, and any asset risk severity (where higher means more risk) |
| `band` | `green`, `yellow` or `red`; `null` when the score is withheld | Fixed keys | Wallet bands and asset risk bands |

### Other legacy surfaces

- **Badge (`/badge/{wallet}.svg`) and share card (`/card/{wallet}.svg`).** Both draw the latest stored wallet score, 300–850. When the stored score cannot be read they say "unavailable", not "no scan yet" or "Not scored". That answer is sent with `cache-control: no-store` and `x-defiscoring-data-status: unavailable`. Its HTTP status is still `200`.
- **Webhook `alert.fired` (`score_change`).** Scores and deltas are in wallet points and stay in wallet points. If alerts on assets are added, they will say which quantity they carry.
- **`POST /api/health-score`: deprecated.** Use `GET /api/wallet-score?wallet=`. Both run the same wallet model, and both answer `scored: false` with `score: null` when there is no score. The old route keeps answering until a removal date is announced here, and for at least 180 days after that announcement.
- **`GET /api/health-score/{wallet}/history`.** The shape of its response is frozen, and it is not deprecated. When the history or the member's plan cannot be read it answers `503 history_unavailable`, never an empty list.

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

Asset risk severity, model confidence, coverage and published snapshots are served only under `/api/v1`. They never appear on an unversioned path, and never in a field called `score` without a `quantity`.

Asset risk severity is a different quantity for a different kind of subject. It is not comparable with the wallet credit score or the Protocol Safety Score. **There is no conversion formula between them, and none will be published or implemented.** If a successor protocol model is ever registered, the legacy protocol endpoint will keep serving the registered legacy model's output and add a `superseded_by` link.

## Versioning rules for `/api/v1`

- **Additive, allowed within v1:** new optional response fields, new endpoints, new enum values in fields documented as open-ended, and new query parameters with defaults that keep current behaviour.
- **Breaking, requires `/api/v2`:** removing, renaming or retyping a field; changing a scale, a direction or a band key; changing what a status code means; changing a default.
- **Retirement:** there will be a minimum notice period before any retirement. Once a retirement is announced, responses carry `Deprecation` and `Sunset` headers. A retired path answers `410` with a pointer to its replacement. No retirement date is set today.

## Additive fields on the legacy payloads

These fields were added to the frozen payloads. Clients must ignore unknown keys until the [API reference](/api/) marks these stable.

**On the wallet payload** (`GET /api/wallet-score`):

- `subject: { subject_type, subject_id }`. `subject_type` is `wallet` and `subject_id` is the address in lower case.
- `scale: { min, max, direction, bands_ref }` and `quantity` (`wallet_creditworthiness`), whether or not the wallet is scored.
- `model` stays what it was, a version string.

**On the protocol payload** (`GET /api/score/{slug}`):

- `scale: { min, max, direction, bands_ref }`. Every score-shaped answer carries it, including partial, stale, withheld and `unavailable` (502) answers. An invalid slug (400) or an unknown protocol (404) does not.
- `model: { family_id, version, superseded_by }`: `protocol-safety`, `legacy-2026` and `null`.
- `subject: { subject_type, subject_id }`, when the protocol is in the registry. `subject_id` is a `prt_…` registry id, not a slug. A protocol that is not in the registry has no `subject`, so do not require it.
- `critical_condition: { state, codes, as_of, text }`, beside `subject`. It lists the critical conditions that reviewers have recorded and that are in force at the time of the answer. It never changes the score. `state` is `none_recorded`, `active` or `review_overdue`. If the records cannot be read, the key is absent; absence is not "none recorded".

**Not served:**

- `quantity` and `scale` on `POST /api/health-score`, which is deprecated. It does carry `subject`.
- `quantity` on the protocol payload. `scale.direction` (`higher_is_safer`) says how the number reads.

</div>
