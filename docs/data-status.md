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

The display states built on these words (labels, symbols, what may be printed)
are in `docs/state-vocabulary.md`.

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
- `as_of` is the time the value describes (not the time it was served). The
  protocol score's 7-day TVL change takes it from the last history point when
  that point's date reads as a seconds timestamp no later than a day after the
  reading; any other date (a string, milliseconds, a value no date can hold)
  falls back to the time of the reading and never fails the request.

A scored object adds `coverage` (share of weight backed by usable inputs,
0–1, rounded to 4 places as in `coverageOf`) and, when it abstains,
`score: null` with `status` `insufficient` or `unavailable` and a `reason`.

## Request errors are not data statuses

Invalid input (HTTP 400) and "not found upstream" (HTTP 404) keep their codes
and carry no `status`. An upstream that cannot be read answers 502 with
`status: "unavailable"` and a `reason`. Protocol abstentions may be cached for
five minutes under the rule below; their HTTP 502 status is preserved.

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

**Research rating lifecycle in the export (#119 ruling of 2026-12-10, rule 3; #554).**
`assets/js/research-export.js` writes `rating.status` as a v1 word and keeps the lifecycle word in its own field, `rating.lifecycle`. The CSV has a `rating/overall/lifecycle` row.

| lifecycle | status | notes |
|---|---|---|
| `rated` | `observed` | |
| `partially_assessed` | `partial` | `rating.coverage` in [0, 1), and no overall number |
| `withheld` | `unavailable` | the snapshot's own reason code is kept |
| `pending_review` | `unavailable` | reason code `pending_review` |

**For review.** The ruling's example for `withheld` is a licence reason. None of the fixture ratings is withheld for licence: MIN's reason is `below_onboarding_threshold` and FLX's is `override_withholding`. The export keeps those reasons and does not relabel them, so a reviewer should confirm the mapping on #222. The release gate's `withheld` contract accepts `partial` only together with a coverage figure in [0, 1).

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
- **Truncated provider lists (#119, owner ruling 2026-12-18):** a list whose
  answer carries a next-page marker (Alchemy `pageKey`, Moralis `cursor`,
  Reservoir `continuation`) is not the wallet's list. That tier's read fails
  with reason `truncated` and the next tier is asked. If none answers in full,
  the read is `unavailable` (NFT: `collections: null`, the tier listed in
  `tiers`; ERC-20: a failed `erc20` read). It is never `partial`, never
  labelled `observed` and never cached. Pinned in `test/provider-scenarios.mjs`.
  Not yet covered: the reader's own caps (Alchemy ERC-20 at 100 tokens, the
  Etherscan ERC-20 tier at 8), which drop rows without a provider marker.
- **FX (#73):** a missing rate → `unavailable` with `requested_fiat`; amounts
  stay in USD and say so; never relabelled 1:1. The rule, per surface:
  - `fiat` in a response is the currency its amounts are in, never the
    currency asked for. `requested_fiat` is what was asked for; `fx` is
    `{ status, requested_fiat, rate, as_of, source, reason? }`. A response with
    no `fiat` is USD, and every dashboard formats it as USD, never in the
    locally preferred currency.
  - `/api/portfolio`: the `*_usd`-named legacy fields hold amounts in `fiat`
    (api.md §3.D).
  - `/api/defi`: always `fiat: "USD"`; a non-USD request is `fx` `unavailable`
    with reason `usd_only` (the route never converts).
  - `/api/onchain/snapshot?fiat=`: `price_usd`/`value_usd` are always dollars;
    `price`/`value` are in `fiat`. No usable price → `unpriced` with nulls,
    never 0.
  - UI: the portfolio page and the risk profiler heatmap format in the
    response `fiat` and say "Shown in USD: the USD→JPY rate is unavailable
    right now." when it differs from `requested_fiat`.
  - Alerts and exports are USD-only (price rules are priced in USD; the RWA
    report and exposure state `currency: "USD"`), so an FX outage cannot reach
    them. `test/fx-status.mjs` holds this as the FX-unavailable matrix row.
- **Cache, badge, alerts, storage (#124):** carry `status` through; an alert
  never fires on `unavailable`.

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

The answer itself also has `status`, `reason`, `as_of`, `source` and `coverage`
(chains read / chains asked, `worker/lib/exposure-status.js`). One failed chain
is `partial` (`chain_scan_incomplete`). When every chain fails it is
`unavailable` (`chain_scan_failed`): the empty list then means "not read", not
"no interactions". A scan reads the newest 100 transactions and 100 token
transfers on each chain. A chain that fills either list may have older ones, so it
is in `summary.limited_chains` and the scan is `partial` (`history_limit_reached`).
A scan with a failed chain is not cached. The scanner page says a
wallet's protocols are all at 60 or above only when every chain was read and
every row has a score.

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

## Unavailable inputs and the cache

What the two score routes do today when their inputs cannot be read:

| route | answer | history row | cache write |
|---|---|---|---|
| `GET /api/score/{slug}`, upstream unreadable | 502, `score: null`, `status: unavailable`, `reason` | n/a (not stored) | numeric-free abstention, 300 s |
| `GET /api/score/{slug}`, evidence too thin | 200, `score: null`, `band: null`, `status: insufficient`, `reason`, `coverage` | n/a | numeric-free abstention, 300 s |
| `GET /api/score/{slug}`, DeFiLlama answered, the explorer did not | 200, a score with no points for contract age or source, `status: partial`, `coverage` 0.5, `reason` | n/a | the score, for 120 s (`PARTIAL_CACHE_TTL_SECONDS`), not the six hours an observed score gets (decision 8, owner 2026-12-16); a complete last-good copy that may still be used is unchanged |
| `GET /api/wallet-score`, sources down or no footprint | 200, `scored: false`, `score: null`, `reason` | none | none |
| `POST /api/health-score` (legacy), same engine | same `scored` / `reason` as above | none | labelled abstention under `health:v2:` for `HEALTH_ABSTAIN_TTL_SECONDS` (default 120 s); a `partial` result is cached for the same 120 s, not 1800 s (#551, owner 2026-12-16) |

Rules that hold on every route, tested together in `test/unavailable-inputs.mjs`:

- No cache entry written for an unavailable or withheld answer holds a number.
- A number cached, or a history row written, before an outage is left byte for
  byte as it was by a request made during the outage.
- Entries under the old key prefixes (`score:v1:`, `health:v1:`) carry no
  status and are never read, by the score routes or by the exposure scanner
  (`POST /api/exposure`), which takes `score` and `band` from the protocol
  score's cache entry and leaves a row unscored when there is no number.
- Every history row carries the model that produced it.

## A stored score that cannot be read

The badge, the share card and the share page do not compute anything: they
read the latest stored wallet row. (A badge or shared card leads on to the
public score page, which asks `GET /api/wallet-score` for a current one.) That read has four outcomes, and they are
kept apart (#591, `readLatestScore` in `worker/handlers/badge.js`):

| read | `/badge/{wallet}.svg` | `/card/{wallet}.svg`, `/share/{wallet}` | `cache-control` | `x-defiscoring-data-status` |
|---|---|---|---|---|
| an integer score in 300–850, eligible under #590 | the score and its band | the score card | `public`, 300 s | absent |
| a score, while a feed it needs is stopped (#820, off by default) | "Paused" and the date | "Paused"; "Last scored" and the date | `no-store` | `stale` |
| succeeded, no row | "no scan yet" | "Not scored"; "has not been scored yet" | `public`, 60 s (badge) or 300 s | absent |
| could not be made, or stored score is invalid | "unavailable" | "Unavailable"; "could not be read just now" | `no-store` | `unavailable` |

The header is the machine-readable form of the last row. `scripts/smoke.mjs`
fails its `badge-svg` check on the header or on the word in the label, so a
release that cannot reach its score history is not reported as verified. The
answer is HTTP 200, which the script's 5xx retry does not see, so an
unavailable badge is asked again within the settle window (six re-checks five
seconds apart by default) and fails the check only if it is still unavailable
at the end: one dropped query does not leave a good release unverified. The
same check reads the score token whole: it must be an integer from 300
through 850, or the unscored state.

## A score stored before the fix

The rules so far cover what is written from now on. A row written earlier is
still there. `test/legacy-row-carryover.mjs` starts from one: the row and the
`health:v1:` cache entry that the legacy route produced during a total outage
(575, four pillars at 50, the legacy signals blob with every signal
`real: false`, no model id), kept in `test/fixtures/legacy-outage-row.json`.

| with that row and cache entry already present | today |
|---|---|
| `POST /api/health-score`, `GET /api/wallet-score` during an outage | no number; the `health:v1:` entry is not served; no row is written |
| the stored row | byte-identical afterwards; nothing edits or deletes history |
| `GET /api/health-score/{wallet}/history` | lists the row with `model: null` |
| after a later successful scan | a second, versioned row; the badge shows that one |
| `/badge/{wallet}.svg`, `/card/{wallet}.svg`, `/share/{wallet}` until then | unscored state; no 575 as current (#590) |

The owner chose on 15 December 2026 to withhold only unversioned rows whose
four legacy source flags are explicitly `real: false`. The same rule applies
to explanations (before their cache), watched-wallet enrichment and alert
scans. No older-row fallback is used. The classifier runs on read; history,
exports and retention keep their existing behavior. Corrupt blobs, missing
flags and legacy observed rows are not evidence of a total outage and keep
their existing display behavior. See `docs/legacy-row-options.md` for the
read-only row-class count query. Production aggregate counts were recorded read-only on #590 on 15 December 2026.

## Open decisions

Recorded here so that the code does not take them silently.

1. **Resolved: abstention cache (#551).** Owner decision, 15 December 2026:
   brief, labelled, numeric-free entries are allowed. Wallet POST keeps its
   120-second default; protocol unavailable and insufficient answers use a
   fixed 300-second budget in `score:abstain:v2:`. The private envelope stores
   `body`, `http_status` and `stored_at`, so it cannot be mistaken for a scored
   or last-good observation. Unavailable replays remain HTTP 502; insufficient
   replays remain HTTP 200. The response adds `cached:true` on replay. Recovery
   reads upstream again after expiry. No negative entry overwrites a scored
   or last-good copy. GET wallet-score remains uncached. Existing v1 scored
   entries remain ignored.
2. **Protocol abstention threshold.** `MIN_COVERAGE` (0.5) and the choice not
   to rescale a partial score to the observed weight are provisional, pending
   the risk-research review named in #119. Both are named constants in
   `worker/lib/protocol-score.js`.
3. **Model registration.** `docs/models/registry.md` says the abstaining
   protocol score is registered as a new version when it lands. That lifecycle
   step is not done here: the registry still lists `protocol-safety@legacy-2026`
   and `wallet-health-legacy@legacy` as active, and the protocol payload
   names `protocol-safety` `legacy-2026` (#180).
4. **Resolved: HTTP status of an unreadable badge (#591).** Owner decision,
   15 December 2026: HTTP 200 with an unavailable label, `no-store` and the
   status header, for badge, card and share page.
5. **Resolved: invalid stored scores (#591).** Non-integers and values outside
   300–850 use the same unavailable response; a successful read without a
   row retains the unscored state and normal cache lifetime.
6. **Production canary row (#591).** The smoke check's address may have no row
   in production, in which case the check proves "not unavailable" and cannot
   prove "reads a real score". Seeding a known row is a production data change.
7. **Resolved: prior outage rows (#590).** The policy in "A score stored
   before the fix" applies to all current-score readers. Production row-class
   counts were recorded read-only on #590; no production rows were changed here.
8. **Resolved: a score computed while the explorer was down (#551).** Owner
   decision, 2026-12-16: such a `partial` score is cached for 120 s
   (`PARTIAL_CACHE_TTL_SECONDS`), not six hours, and a `partial` wallet result
   on the legacy `POST /api/health-score` for the same 120 s, not 1800 s. The
   stale-labelled last-good copy keeps its own lifetime. Tested in
   `test/protocol-score-status.mjs`, `test/legacy-health-score.mjs` and
   `test/unavailable-inputs.mjs`. The record before the decision follows.
   When DeFiLlama answers
   and both Etherscan reads fail (timeout, HTTP error, quota, or no API key),
   the protocol route returns a number without contract age or source
   verification: `partial`, coverage 0.5, which is exactly the threshold of
   decision 2. It is cached for the full six hours like any score, so it is
   still served, labelled `partial` and `cached: true`, after the explorer is
   back. The number and its lifetime are what the route did before; only the
   label is new. The exposure scanner reads `score` and `band` from that
   entry without the status and flags the row `high_risk` below 60 (carrying
   the status through consumers is #124). Not decided: cache such a score
   for the full lifetime, briefly, or not at all. Not caching it means every
   request during an explorer outage reads DeFiLlama and the explorer again.
   The helpers also return the same "nothing" for a failed read and for an
   explorer that answered with no transactions or no source record, so the
   two cannot be told apart yet. `test/unavailable-inputs.mjs` pins the
   decided behaviour under this number.
