# Data-status contract

`status_version: "1"` · owner: #119 · module: `worker/lib/data-status.js`

One vocabulary for "what do we actually know about this value", used by every
integrity fix under #106 (protocol score #119, RWA export #120, RWA asset score
#121, portfolio RWA exposure #122, NFT reader #123, consumers #124, FX #73) and
extended — never redefined — by the class models in #112.

The rule behind it: **a failed lookup is never presented as an observation.**
No neutral defaults, no zero-fill presented as data, no sample values in real
totals.

## Words

| status | meaning | usable in a score or total? |
|---|---|---|
| `observed` | Read from a source, with `as_of` and `source`. | yes |
| `observed_zero` | The source affirmatively reported zero / empty. A real answer, distinct from a gap. | yes (as 0) |
| `stale` | Last good observation is older than its freshness budget; shown with its age. | yes, labelled |
| `partial` | Some required inputs observed, others not (or a documented fallback rule applied); coverage stated. | yes, labelled |
| `unavailable` | The source could not be read: timeout, HTTP error, malformed body, quota. | **no** |
| `insufficient` | Sources answered, but the evidence is too thin to score; score withheld. | **no** |
| `unpriced` | A holding was observed but no value could be attached. Listed and counted; excluded from every total and share. | **no** |
| `demo` | Illustrative data. Never mixed into real totals; never labelled with a real wallet or issuer. | **no** |
| `conflicting` | Sources disagree beyond tolerance. Both values kept; the consuming rule treats it as `partial` or `insufficient`. | per rule |

The list is frozen at `status_version: "1"`. Adding or renaming a word is a
contract change: bump `STATUS_VERSION`, note it in `CHANGELOG.md` and `api.md`.
`findVocabularyViolations()` fails a test when any `status` / `*_status`
field in a payload holds a word outside this list.

## Value object

```json
{ "status": "observed", "value": 1500000000, "as_of": "2026-12-09T12:00:00.000Z", "source": "defillama" }
{ "status": "unavailable", "value": null, "as_of": null, "source": "defillama", "reason": "tvl_missing" }
```

- `value` is `null` for every status that is not usable.
- `reason` is a machine-readable string, required for every status other than
  `observed` and `observed_zero`.
- `as_of` is the time the value describes (not the time it was served).

A scored object adds `coverage` (share of weight backed by usable inputs,
0–1, rounded to 4 places as in `coverageOf`) and, when it abstains,
`score: null` with `status` `insufficient` or `unavailable` and a `reason`.

## Request errors are not data statuses

Invalid input (HTTP 400) and "not found upstream" (HTTP 404) keep their codes
and carry no `status`. An upstream that cannot be read answers 502 with
`status: "unavailable"` and a `reason`, and is not cached.

## Mapping of existing fields

| existing field | status |
|---|---|
| `real: true` (wallet and protocol pillars) | `observed` |
| `real: false` | `unavailable` |
| wallet score `scored: false`, `reason: "data_unavailable"` | `unavailable` |
| wallet score `scored: false`, `reason: "no_onchain_history"` | `insufficient` |
| wallet score `coverage < 1` | `partial` |
| protocol score `score: null` | `insufficient` (thin evidence) or `unavailable` (upstream unreadable) |

The wallet score keeps its existing `scored` / `reason` fields;
`fromWalletReason()` maps them.

## Consumers (to adopt this in their own issues)

- **Exports (#120):** one typed snapshot per report; every row and module
  carries a status; `unpriced` rows excluded from totals with the count shown;
  `demo` only without a wallet, watermarked.
- **Exposure / RWA (#121, #122, #128):** unknown issuer → `insufficient`, no
  grade; no invented holding values.
- **NFT (#123, #124):** provider exhaustion → `unavailable`, never `observed_zero`,
  never cached as holdings. A stored entry is replayed only when it is labelled
  (`isReplayableNftEntry`: observed status, matching list, known source tier,
  `as_of` inside the 300 s window); otherwise the providers are asked again.
  There is no stale fallback: past the window an outage is `unavailable`.
  Conflicting: NFT tiers are fallbacks read in order, so the first answering
  tier is the observation and no reconcile step applies. No alert rule or
  export reads NFT data yet (`test/nft-status-matrix.mjs` asserts this).
- **FX (#73):** a missing rate → `unavailable` with `requested_fiat`; amounts
  stay in USD and say so; never relabelled 1:1.
- **Cache, badge, alerts, storage (#124):** carry `status` through; a cached
  abstention replays with its status; an alert never fires on `unavailable`.

Nothing in a status, label or this document states or implies a guarantee of
accuracy: a status describes what was read, not whether it is right.
