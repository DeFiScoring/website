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
| `partial` | Some required inputs observed, others not (or a documented fallback rule applied); `coverage` in [0, 1) is required (`statusValue` refuses a partial without it). | yes, labelled |
| `unavailable` | The source could not be read: timeout, HTTP error, malformed body, quota. | **no** |
| `insufficient` | Sources answered, but the evidence is too thin to score; score withheld. | **no** |
| `unpriced` | A holding was observed but no value could be attached. Listed and counted; excluded from every total and share. | **no** |
| `demo` | Illustrative data. Never mixed into real totals; never labelled with a real wallet or issuer. | **no** |
| `conflicting` | Sources disagree beyond tolerance. The value object's own `value` is `null`; each source's reading is kept, labelled, in `observations` (`[{ value, source, as_of }]`) and is not itself a published value. The consuming rule treats it as `partial` or `insufficient`. | **no** (readings kept) |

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

## Propagation (#124)

**Stored copies.** Cache entries and any persisted copy of a protocol score
carry `status`, `as_of`, `source` and `coverage`. Use `isLabelledEntry()` in
`worker/lib/data-status.js` to check. A reader that finds an entry without
these labels treats it as `unavailable`: it skips the entry and recomputes,
and never reads it as a number.

**Stale.** A failed read may serve the last observed value as `stale` within
a stated budget. A stale response carries its original `as_of`, `age_seconds`
and the failure `reason`. Beyond the budget the value is `unavailable`. The
protocol score's budget is the `protocol_catalog` withhold budget in the
freshness registry (`worker/lib/freshness.js`, #146), currently 3 days; an
`as_of` that is unreadable or in the future is `unavailable`.

**Exposure index.** The wallet exposure scanner (`handleExposure` in
`worker/index.js`) gives each row the protocol's `status`, `reason`,
`coverage`, `as_of`, `source` and `age_seconds` next to `score` and `band`. A withheld
or unavailable score is `score: null, band: null` with its reason, never a
default band. `summary.by_status` counts rows per status.

**Conflicting.** When two or more sources report the same quantity, call
`reconcile(observations, { tolerance })`:

- If the relative spread is at or below the tolerance, the result is
  `observed` with the median value.
- If the spread is above the tolerance, the result is `conflicting` with
  `value: null` and reason `sources_disagree`. The system abstains: no source
  wins.

The tolerance has no default. It is set per quantity after baseline
measurement, and `reconcile` throws without one. No surface has a second
source for the same quantity today, so nothing emits `conflicting` yet. The
badge already renders the state as "Sources disagree", with no number.

**Alerts.** A rule whose input is `unavailable`, `stale` or withheld is "not
ready", which is not a threshold breach. The rule keeps its last observed
snapshot, so the next real reading is compared against that value, never
against null or zero. Recovering from an outage therefore neither re-fires a
known breach nor misses a real change. This covers `health_factor`, `price`,
`score_change` and `liquidation_risk`; `test/status-matrix.mjs` proves each.

**Badge states.** Each state has its own text and an `aria-label`:

- not found
- `unavailable` (with reason)
- `insufficient` ("Not scored", with reason and coverage)
- `stale` ("Stale · 7h", with as-of date and failure)
- `partial` (in the tooltip)
- `conflicting` ("Sources disagree")

A score with no band renders as a neutral "Score". It is never "Medium".

