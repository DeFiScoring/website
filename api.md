---
layout: default
title: API Documentation
permalink: /api/
description: "Programmatic access to the DeFi Scoring Protocol Safety Score and the multi-chain wallet credit score."
toc: true
crumb: API Documentation
---


<div class="legal-page" markdown="1">

# API Documentation

<div class="legal-meta">Cloudflare Workers backend · Updated December 8, 2026</div>

The DeFi Scoring API provides programmatic access to two scores: a 0–100 Protocol Safety Score for a DeFi protocol, where higher means safer, and a 300–850 credit score for a wallet, where higher means a stronger on-chain record under fixed rules. The wallet score has not been validated against outcomes and is not a basis for a lending decision. The two are different quantities on different scales and are not comparable with each other. Our backend runs on Cloudflare Workers, so endpoints are served from the network edge with low latency worldwide.

Every request shown in a `http` block on this page, and the response beneath it, is replayed against the API router by our test suite, so the paths, status codes and field names here are the ones the API serves. Values are illustrative. The `/api/v1` examples in [§9](#directory-and-capitalization-reads-apiv1-beta) are replayed against a synthetic registry, at a fixed time.

**Related documents**

- [Scoring methodology](/methodology/): how both scores are computed, and when there is none.
- [API migration notes](/api/migration/): the frozen score fields and the versioning rules.

## 1. General Information

- **Base URL:** `https://defiscoring.com`
- **Format:** All responses are returned in `application/json`.
- **Rate limits:** without a key, `GET /api/wallet-score` is served under a shared limit of **30 requests/minute per IP** and **10 requests/minute per wallet address**. Presenting a key replaces the shared limit with your account's metered daily budget ([§2](#authentication)). `GET /api/score/{slug}` has no per-request limit; it is cached instead ([§3 A](#a-protocol-safety-score)).
- **Errors:** on the routes in [§3](#endpoints), every error is JSON of the form `{ "success": false, "error": "…" }`. Branch on the HTTP status and the `error` string. `/api/v1` errors use the envelope described in [§9](#directory-and-capitalization-reads-apiv1-beta).

## 2. Authentication

**No key is required to read a score.** `GET /api/wallet-score` is public and
stays that way, under a shared per-IP rate limit. To look at one address in a
browser instead, use the [public score page](/dashboard/score/?wallet=).

A key changes *which budget you spend*, not what you can reach. Present one and
your requests are metered against your plan's own daily quota instead of the
shared public limit — which is what makes the API usable from a server that
would otherwise share an IP bucket with everyone else.

```text Header
Authorization: Bearer dfs_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are issued and revoked in **Settings → API keys** on the dashboard. Notes:

* The key is shown **once**, at creation. We store only a SHA-256 hash, so we
  cannot recover it for you — issue a new one and revoke the old.
* Revocation takes effect immediately; the next request with that key gets
  `401 api_key_revoked`.
* A key that is present but unknown or revoked is an **error**, never a silent
  fall back to anonymous access. If it were, a revoked key would appear to keep
  working intermittently.
* Daily quota is per **account**, not per key, so adding keys does not add
  budget. Per-key request counts are shown in the dashboard so you can tell
  which integration is spending it.
* The daily window is **rolling, not calendar-aligned**: it opens the first
  time you spend the quota in a period and closes exactly 24 hours later, so
  there is no midnight-UTC reset to schedule against. `retry_at` on a 429 is
  the authoritative time. The dashboard's *per-key* counter is a UTC calendar
  day, so it and the account meter can legitimately disagree.
* Metering applies to `GET /api/wallet-score`, which is the only route that
  accepts a key today.

| Plan | Requests / day with a key |
|---|---|
| Free | — (no key issuance) |
| Pro | — (no key issuance) |
| Plus | 100 |
| Enterprise | Custom |

When the account's daily budget is spent, every keyed request answers `429`
until `retry_at` (unix ms), and sends a `Retry-After` header:

```http
GET /api/wallet-score?address=0x71c7656ec7ab88b098defb751b7401b5f6d8976f
Authorization: Bearer dfs_live_1111111111111111111111111111111111111111
```

```json
// 429 — daily budget exhausted
{ "success": false, "error": "api_quota_exceeded",
  "used": 100, "limit": 100, "retry_at": 1793491200000 }
```

## 3. Endpoints

### A. Protocol Safety Score

Not yet validated against outcomes. It does not state a probability of default, loss or exploit.

<span class="method-get">GET</span><span class="endpoint">/api/score/{slug}</span>

Returns a 0–100 Protocol Safety Score for one protocol (higher means safer), with the three pillars it is
built from. `{slug}` is the protocol's [DeFiLlama](https://defillama.com)
slug (`aave-v3`, `uniswap-v3`, `lido`, …): letters, digits and hyphens only.

```text Formula
S = 0.4 × Trust + 0.3 × Liveness + 0.3 × Security
```

* **Trust** — contract age (half, capped at two years) and audit count from
  DeFiLlama (half: 2+ audits = 50, 1 = 25).
* **Liveness** — TVL relative to market cap (half) and 7-day TVL stability
  (half; a 20% drop or worse scores 0).
* **Security** — source verified on Etherscan (60) and not an upgradeable
  proxy (40). `security.real` is `false`, and the pillar's `value` is `null`
  (it earns no points), when no primary contract could be resolved or
  Etherscan did not answer.

**Data status and abstention.** Every pillar and component carries a
`status`, whose words are fixed by `status_version` (now `"1"`). A component that was not observed earns no points —
an unknown 7-day TVL change is `unavailable`, not 50. `coverage` is the share
of the composite weight backed by observed components. Below `min_coverage`
(0.5 today; read it from the response, the threshold is provisional) the score
is withheld: `score` and `band` are `null`, `status` is
`insufficient` and `reason` is `coverage_below_minimum`. Otherwise `status` is
`observed` (coverage 1) or `partial` with a `reason`. `inputs` lists each raw
input as `{ status, value, as_of, source, reason? }`; an observed TVL of zero
is `observed_zero`, distinct from an unknown TVL (`unavailable`, `value: null`).
Branch on `score === null`, never on `band`.

A withheld score looks like this (abridged):

```json Part of a response
{
  "success": true,
  "score": null, "band": null,
  "status": "insufficient", "reason": "coverage_below_minimum",
  "status_version": "1", "coverage": 0, "min_coverage": 0.5,
  "pillars": { "liveness": { "value": null, "status": "unavailable",
    "components": { "tvl_stability": { "status": "unavailable", "points": null,
      "max": 50, "weight": 0.15, "reason": "tvl_history_missing" } } } }
}
```

`band` is `green` (80+), `yellow` (50–79) or `red` (below 50).

**Caching and rate limits.** A computed score is cached for **6 hours**. A
withheld score (`score: null`) is cached separately for **5 minutes**, labelled
without a numeric score or band. Replay adds `cached: true`; after expiry the
next request reads the sources again.
Within the six hours every request returns the cached payload with
`cached: true`, and `timestamp` stays the time the score was *computed*, not
the time it was served. This route applies no per-request rate limit; polling
it more often than every few hours returns the same payload.

```http
GET /api/score/aave-v3
```

```json
// 200
{
  "success": true,
  "protocol": {
    "slug": "aave-v3",
    "name": "Aave V3",
    "category": "Lending",
    "url": "https://aave.com",
    "logo": "https://icons.llama.fi/aave-v3.png",
    "contract": { "chainId": 1, "address": "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2" }
  },
  "score": 88,
  "band": "green",
  "status": "observed",
  "status_version": "1",
  "coverage": 1,
  "min_coverage": 0.5,
  "pillars": {
    "trust": {
      "weight": 0.4,
      "value": 100,
      "age_days": 1300,
      "age_component": 50,
      "audit_count": 2,
      "audit_component": 50
    },
    "liveness": {
      "weight": 0.3,
      "value": 100,
      "tvl_usd": 23400000000,
      "mcap_usd": 4200000000,
      "tvl_mcap_ratio": 5.571,
      "tvl_change_7d_pct": 1.52,
      "ratio_component": 50,
      "stability_component": 50
    },
    "security": {
      "weight": 0.3,
      "value": 60,
      "real": true,
      "source_verified": true,
      "is_proxy": true,
      "verified": 60,
      "non_proxy": 0
    }
  },
  "methodology": "S = 0.4*Trust + 0.3*Liveness + 0.3*Security; unobserved components earn no points; score withheld below 50% coverage",
  "sources": ["defillama", "etherscan"],
  "source": "defillama+etherscan",
  "evidence_type": "derived",
  "cached": false,
  "timestamp": "2026-12-08T16:00:00.000Z",
  "as_of": "2026-12-08T16:00:00.000Z",
  "disclaimer": "Not financial advice. DeFi Scoring outputs are research opinions, not audits and not investment guidance. See https://defiscoring.com/disclaimer/."
}
```

`evidence_type` says what kind of evidence a figure is: `derived` for the score, which is computed.
Each entry of `inputs` has its own. It is `null` when no kind applies.

`protocol.contract` is `null` when DeFiLlama lists no primary contract for
the protocol; contract age and the security pillar then have no input.

A slug DeFiLlama does not know:

```http
GET /api/score/not-a-protocol
```

```json
// 404
{ "success": false, "error": "Protocol not found on DeFiLlama" }
```

A slug with characters outside `a-z`, `0-9` and `-`:

```http
GET /api/score/aave_v3
```

```json
// 400
{ "success": false, "error": "Invalid protocol slug" }
```

If DeFiLlama itself is unreachable or errors, or answers with something that
is not a protocol object (non-JSON, `null`, an array or a string), the route
answers `502` with `"error": "DeFiLlama fetch failed: …"`, `"score": null`,
`"status": "unavailable"` and a `reason` (`upstream_unreachable`,
`upstream_http_<code>`, `upstream_non_json`, `upstream_null_body`,
`upstream_malformed_body`). A numeric-free unavailable response is cached for
up to five minutes, retaining HTTP 502 on replay. After expiry a retry fetches
afresh.

**Last observed score when the feed fails.** Every scored response is
also kept as the protocol's last observed score, currently for 3 days. If
DeFiLlama then fails within that time, the route answers
`200` with that last score labelled `"status": "stale"`. The response keeps
the original `as_of`, adds `age_seconds` and `stale_budget_seconds`, carries
the failure in `reason` (for example `upstream_http_503`), and puts the status
the score had when observed in `observed_status`. After that time the
answer is the `502` above. A stale score is never relabelled as `observed`.

Every stored copy (the 6-hour cache and the last observed copy) carries
`status`, `as_of`, `source` and `coverage`. An entry missing any of them is
not read as a value: the cache is skipped and the score is recomputed, and
the last observed copy is not served.

### B. Wallet credit score

Not yet validated against outcomes. It does not state a probability of default, loss or exploit.

<span class="method-get">GET</span><span class="endpoint">/api/wallet-score</span>

Scores a wallet from its on-chain history across chains on a 300–850 scale.
Pass the wallet as `?address=` or, equivalently, `?wallet=`.

| Parameter | Required | Meaning |
|---|---|---|
| `address` or `wallet` | yes | A `0x…` address (40 hex characters). Case-insensitive. |
| `tier` | no | `all` scans every supported chain. Omitted, the Tier 1 chains are scanned. |
| `chains` | no | Comma-separated chain ids (`ethereum,base`) to scan instead. |
| `fiat` | no | Display currency for portfolio figures. Defaults to `USD`. |

No key is needed ([§2](#authentication)). A key changes the budget you spend, not the response.

```http
GET /api/wallet-score?address=0x71c7656ec7ab88b098defb751b7401b5f6d8976f
```

```json
// 200
{
  "success": true,
  "wallet": "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
  "scored": true,
  "score": 557,
  "score_band": "poor",
  "model": "2026.11",
  "coverage": 0.5,
  "raw_h_s": 55.75,
  "pillars": {
    "loan_reliability": {
      "weight": 0.35,
      "real": false,
      "value": 50,
      "lowestHealthFactor": null,
      "totalCollateralUsd": 0,
      "totalDebtUsd": 0,
      "protocols": [],
      "rationale": "No Aave V3, Spark, Compound V3 or Morpho Blue positions found across any chain — neutral score."
    },
    "portfolio_health": {
      "weight": 0.25,
      "real": true,
      "value": 50,
      "totalUsd": 4500,
      "activeChains": 1,
      "topPositionShare": 1,
      "top3Share": 1,
      "rationale": "$4,500 across 1 chain(s); top position 100% of portfolio."
    },
    "liquidity_provision": {
      "weight": 0.15,
      "real": false,
      "value": 50,
      "lpCount": 0,
      "rationale": "No Uniswap V3 LP positions found; Base is not checked yet — neutral score."
    },
    "governance": {
      "weight": 0.1,
      "real": true,
      "value": 55,
      "voteCount": 2,
      "uniqueDaos": 2,
      "rationale": "2 Snapshot votes across 2 DAOs."
    },
    "account_age": {
      "weight": 0.15,
      "real": true,
      "value": 85,
      "ageDays": 900,
      "firstTxAt": "2024-06-21T16:00:00.000Z",
      "firstTxChain": "Ethereum",
      "rationale": "900 days since first transaction (oldest on Ethereum)."
    }
  },
  "adjustments": [
    { "name": "over_concentrated", "delta": -50, "reason": "100% in single position" }
  ],
  "methodology": "Hs = 0.35*Lr + 0.25*Ph + 0.15*Lp + 0.10*Gv + 0.15*Ag, mapped to 300..850. Bonuses: +50 HF>2, +30 multichain. Penalties: -150 HF<1, -50 concentration>80%.",
  "timestamp": "2026-12-08T16:00:00.000Z",
  "as_of": "2026-12-08T16:00:00.000Z",
  "freshness": {
    "dataset": "wallet_score",
    "state": "fresh",
    "age_seconds": 0,
    "stale_budget_seconds": 1209600,
    "budget": "provisional"
  }
}
```

`wallet` works in place of `address`, and the body has the same fields (abridged):

```http
GET /api/wallet-score?wallet=0x1111111111111111111111111111111111111111
```

```json
// 200
{
  "success": true,
  "wallet": "0x1111111111111111111111111111111111111111",
  "scored": true,
  "score": 557,
  "coverage": 0.5
}
```

**Read `coverage` before you act on `score`.** Each pillar carries a `real`
flag: `true` when it was computed from data we observed for this wallet,
`false` when that data was absent or a provider did not answer, in which case
the pillar sits at a neutral 50. `coverage` is the **sum of the weights of the
`real` pillars** — not the share of pillars. In the example above three of
five pillars are real, but they weigh 0.25 + 0.10 + 0.15, so `coverage` is
`0.5`: half of the score rests on observed data and half on neutral
placeholders. A 720 at `coverage: 1.0` and a 720 at `coverage: 0.4` are not
the same claim, and the API tells you which one you have.

**Why a pillar is `real: false`.** For loan reliability, portfolio health and
liquidity provision it means that nothing was found, unless `inputs_failed` or
`inputs_unread` (both below) names one of that pillar's reads. Then nobody
knows, and the pillar must not be read as "no loans" or "no liquidity".
Governance and account age are `false` only when their read failed: zero votes
and a wallet without transactions are results of their own, with `real: true`.

**`as_of` and `freshness`.** Every wallet score response, scored or
not, carries `as_of`, the time the score describes (the same instant as
`timestamp`), and `freshness`, which says how old that is.
`freshness.state` is `fresh`, `stale` (served and labelled), `expired`,
`unknown-age` or `invalid-age`. `age_seconds` is the age at serve time,
`stale_budget_seconds` the age after which a score is no longer used (currently
14 days), and `budget` is `provisional` while that limit is not final. This route scores
live, so its answer is `fresh` with `age_seconds` 0. Both fields are additive
and never stored with the score.

`score_band` is `excellent` (720+), `good` (660–719), `fair` (580–659) or
`poor` (300–579). `model` names the scoring model version; when it changes, a
wallet's score can move without its on-chain position changing.

**Failed inputs.** A scored response carries `status`. It is `observed`
when every portfolio, DeFi, governance and account-age read answered, apart
from the position reads named in `inputs_unread`. It is
`partial` when any of those reads failed, with the exceptions for the account
age described below; the response then lists
`inputs_failed`, each entry an `{ input, chain, source }` failure class with
no provider message. A failed read is scored like an empty one (a neutral
pillar; the account age is neutral only when no date is known), so a `partial` number can differ from the wallet's real score. It
is therefore **not stored**: score history, the badge and `score_change`
alerts only ever compare scores with the status `observed`.

**Unread positions.** `inputs_unread` lists, in the same form, the position
reads that got no answer and that `status` does not count as failed. The score
treats them as "no position". The field is absent when there are none, and it
is not stored with the score.

**When the account age is a lower bound.** The first transaction is looked up
on the five Tier 1 chains. When only some of them could be read, `account_age`
carries `chainsUnread`, a list of `{ chain, reason }` for the others, and the
`rationale` names them. `reason` is `read_failed` (no answer) or
`chain_not_scanned` (the explorer's plan leaves the chain out).

- With a date from another chain, `ageDays` and `firstTxAt` are a **lower
  bound**: the wallet is at least that old and may be older.
- With no date, `real` is `false`, `value` is 50 and there is no `ageDays`. The
  age is unknown, which is not the same as no history.

A `read_failed` chain is also listed in `inputs_failed`, as
`{ "input": "account_age", "chain": "base", "source": "first_tx" }`, unless
`value` is already 100: no older transaction could raise that. A
`chain_not_scanned` chain is listed there only when there is no date. When no
chain could be read at all, there is one entry with `"chain": null` and no
`chainsUnread`.

`chainsQueried` and `chainsAnswered` count the chains asked in this scan. Once a
date is known, a chain that has answered is not asked again for 30 days, and a
chain that the plan leaves out is asked about once a day, so both can be 0.

**Unscored wallets.** A wallet with no on-chain footprint, or one for which
too little could be read to tell, is not given a number. `explanation` says what
was not read. The response is still `200`,
with `scored: false`, `score: null`, `score_band: "unscored"`, no `coverage`,
and a machine-readable `reason` (`no_onchain_history` or `data_unavailable`).
`pillars` still carries all five pillar objects, so you can see what was
looked for and found empty:

```http
GET /api/wallet-score?wallet=0x00000000000000000000000000000000000000e1
```

```json
// 200
{
  "success": true,
  "wallet": "0x00000000000000000000000000000000000000e1",
  "scored": false,
  "score": null,
  "score_band": "unscored",
  "model": "2026.11",
  "reason": "no_onchain_history",
  "explanation": "This wallet has no on-chain footprint yet — no transactions, balances, DeFi positions, or governance votes were found on any scanned chain. A score would be meaningless; use the wallet and re-scan.",
  "pillars": {
    "loan_reliability": {
      "weight": 0.35,
      "real": false,
      "value": 50,
      "lowestHealthFactor": null,
      "totalCollateralUsd": 0,
      "totalDebtUsd": 0,
      "protocols": [],
      "rationale": "No Aave V3, Spark, Compound V3 or Morpho Blue positions found across any chain — neutral score."
    },
    "portfolio_health": {
      "weight": 0.25,
      "real": false,
      "value": 50,
      "totalUsd": 0,
      "activeChains": 0,
      "rationale": "No portfolio value detected — neutral score."
    },
    "liquidity_provision": {
      "weight": 0.15,
      "real": false,
      "value": 50,
      "lpCount": 0,
      "rationale": "No Uniswap V3 LP positions found; Base is not checked yet — neutral score."
    },
    "governance": {
      "weight": 0.1,
      "real": true,
      "value": 30,
      "voteCount": 0,
      "uniqueDaos": 0,
      "rationale": "0 Snapshot votes across 0 DAOs."
    },
    "account_age": {
      "weight": 0.15,
      "real": true,
      "value": 20,
      "ageDays": 0,
      "firstTxAt": null,
      "rationale": "No transaction history found on any Tier-1 chain."
    }
  },
  "adjustments": [],
  "timestamp": "2026-12-08T16:00:00.000Z"
}
```

When nothing was found and only some chains gave their transaction history, the
`reason` is still `no_onchain_history`, and the `explanation` names the chains
that were not read.

An address that is not 40 hex characters:

```http
GET /api/wallet-score?wallet=0x1234
```

```json
// 400
{ "success": false, "error": "invalid wallet address" }
```

**With a key.** Send it as a bearer token ([§2](#authentication)). A key that is well-formed but
unknown or revoked is refused rather than downgraded to anonymous access:

```http
GET /api/wallet-score?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f
Authorization: Bearer dfs_live_0000000000000000000000000000000000000000
```

```json
// 401
{ "success": false, "error": "invalid_api_key" }
```

A revoked key answers `401` with `api_key_revoked`; a key whose account's plan
no longer includes API access answers `402` with `api_access_not_in_plan`; a
spent daily budget answers `429` with `api_quota_exceeded` ([§2](#authentication)).

Without a key, two shared limits apply: 30 requests a minute from one IP, and
10 requests a minute for one wallet address from any number of IPs. Either
answers `429` with a `Retry-After` header in seconds, and the `error` string
says which one you hit. The per-IP limit:

```http
GET /api/wallet-score?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f
```

```json
// 429 — anonymous, per-IP limit
{ "success": false, "error": "Rate limit exceeded. Try again shortly." }
```

The per-address limit:

```http
GET /api/wallet-score?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f
```

```json
// 429 — anonymous, per-address limit
{ "success": false, "error": "Rate limit exceeded for this address. Try again shortly." }
```

Successful wallet scores are sent with `Cache-Control: public, max-age=120`.

### C. NFT collections

<span class="method-get">GET</span><span class="endpoint">/api/nfts</span>

NFT collections held by a wallet, per chain. Pass the wallet as `?wallet=`
(or `?address=`) and optionally `?chains=ethereum,base`. Providers are tried
in order (Moralis, then the keyless Reservoir tier).

Every chain row and the response carry a `status` (`status_version` `"1"`):

* `observed` / `observed_zero` — a provider answered; `observed_zero` means it
  affirmatively reported no collections.
* `unavailable` — every provider failed for that chain. `collections`,
  `totalCount` and `totalFloorEth` are `null` (not `[]` or `0`), with a
  `reason` and a per-provider `tiers` list of reason classes (`not_configured`,
  `unsupported_chain`, `http_<code>`, `timeout`, `network_error`, `malformed`).
* Top level: `partial` when some chains are unavailable — totals then cover
  `chains_observed` of `chains_requested` only, `coverage` is that share and
  `reason` is `some_chains_unavailable`; `unavailable` when none answered,
  with every total `null` and the chains' `reason` (or
  `all_chains_unavailable` when they differ). `as_of` is the oldest answering
  chain's `as_of` and `source` the answering providers, so the response is a
  data-status value object on its own.

A collection whose floor price is unknown has `floorEth: null`; it is left out
of `totalFloorEth` and counted in `floor_excluded`. A collection whose held
count is missing or unreadable is still listed, with `count: null`. It is left
out of every total and counted in `count_excluded`, and the response is then
`partial` (`reason: some_counts_unreadable`). `coverage` is the share of
chains that answered times the share of listed collections with a readable
count. An answer is cached for
five minutes only when a provider actually answered; failures are never
cached. Only `observed` and `observed_zero` responses are sent with
`Cache-Control: public, max-age=120`; others are `no-store`.

```http
GET /api/nfts?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f&chains=ethereum
```

```json
// 200
{
  "success": true,
  "address": "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
  "status": "observed",
  "status_version": "1",
  "chains_requested": 1,
  "chains_observed": 1,
  "coverage": 1,
  "as_of": "2026-12-09T12:00:00.000Z",
  "source": "reservoir",
  "totalCollections": 1,
  "totalNfts": 2,
  "totalFloorEth": 1,
  "floor_excluded": 0,
  "chains": [
    {
      "chain": "ethereum",
      "chainName": "Ethereum",
      "chainId": 1,
      "status": "observed",
      "as_of": "2026-12-09T12:00:00.000Z",
      "source": "reservoir",
      "cached": false,
      "collections": [
        {
          "chain": "ethereum",
          "chainName": "Ethereum",
          "contract": "0xcccccccccccccccccccccccccccccccccccccccc",
          "name": "Example Collection",
          "symbol": null,
          "standard": "ERC721",
          "count": 2,
          "image": null,
          "floorEth": 0.5,
          "verified": false,
          "source": "reservoir"
        }
      ],
      "totalCount": 2,
      "totalFloorEth": 1,
      "floor_excluded": 0
    }
  ],
  "updatedAt": "2026-12-09T12:00:00.000Z"
}
```

When no provider can be read:

```http
GET /api/nfts?wallet=0x00000000000000000000000000000000000000e1&chains=ethereum
```

```json
// 200
{
  "success": true,
  "address": "0x00000000000000000000000000000000000000e1",
  "status": "unavailable",
  "status_version": "1",
  "chains_requested": 1,
  "chains_observed": 0,
  "coverage": 0,
  "as_of": null,
  "source": null,
  "reason": "all_providers_failed",
  "totalCollections": null,
  "totalNfts": null,
  "totalFloorEth": null,
  "floor_excluded": null,
  "chains": [
    {
      "chain": "ethereum",
      "chainName": "Ethereum",
      "chainId": 1,
      "status": "unavailable",
      "as_of": null,
      "source": null,
      "reason": "all_providers_failed",
      "tiers": [
        { "source": "moralis", "reason": "not_configured" },
        { "source": "reservoir", "reason": "http_503" }
      ],
      "cached": false,
      "collections": null,
      "totalCount": null,
      "totalFloorEth": null,
      "floor_excluded": null
    }
  ],
  "updatedAt": "2026-12-09T12:00:00.000Z"
}
```

### D. Portfolio figures and display currency

<span class="method-get">GET</span><span class="endpoint">/api/portfolio</span>

Token balances and their value, per chain, for the dashboard. Pass the wallet as
`?wallet=` or `?address=`. `?fiat=` asks for a display currency (an ISO 4217
code, default `USD`). Display only: the wallet score is always computed in USD.

**Which currency the figures are in.** `fiat` is the currency every
amount in the response is actually in. It is the requested currency only when
the USD→currency rate was read; otherwise the whole portfolio is priced in USD
and says so: `fiat: "USD"`, `requested_fiat` holds what was asked for, and `fx`
is `unavailable` with a `reason` (`http_<status>`, `rate_missing`, `malformed`,
`network_error`). Dollars are never relabelled as another currency, and no rate
is ever assumed. A malformed `?fiat=` is not echoed; it is treated as `USD`.

**Legacy field names.** `total_value_usd`, `positions[].price_usd`,
`positions[].value_usd` and `chainSummaries[].total_value_usd` keep their old
names for the existing dashboard, but hold amounts **in `fiat`**, the same as
`portfolioFiat`, `chains[].totalFiat` and `chains[].tokens[].valueFiat`. Read
them with `fiat`, never as dollars. A holding no source could price has
`price_status: "unpriced"`, a null price and value, and is left out of every
total.

**Tokens left out as likely spam.** Tokens whose name or symbol looks like a
phishing lure are in no list and no total. `chains[].hiddenTokenCount` says how
many of the wallet's tokens that was. It is `null`, never `0`, when the chain's
tokens could not be read, or when the source lists received tokens without
their balances. The top-level `hiddenTokenCount` adds up the chains with a
count. `hiddenTokenStatus` is `complete`, `partial` (at least one chain has no
count) or `unavailable` (none has). Real tokens that look like spam are allowed
by contract, so a copy at another address is still left out.

```http
GET /api/portfolio?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f&chains=ethereum&fiat=JPY
```

```json
// 200 — the USD→JPY rate could not be read, so the figures are USD
{
  "success": true,
  "address": "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
  "fiat": "USD",
  "requested_fiat": "JPY",
  "fx": {
    "status": "unavailable",
    "requested_fiat": "JPY",
    "rate": null,
    "as_of": null,
    "source": "coingecko:usd-coin",
    "reason": "rate_missing"
  },
  "portfolioFiat": 4500,
  "total_value_usd": 4500,
  "positions": [{
    "name": "Native ETH", "chain": "Ethereum", "chainId": "ethereum",
    "amount": 1.5, "symbol": "ETH",
    "price_usd": 3000, "value_usd": 4500, "price_status": "priced"
  }]
}
```

With the rate read, `fiat` is `JPY`, `fx` is `observed` with its `rate`, `as_of`
and `source`, and every amount, including the `*_usd`-named ones, is in yen.

Two related routes follow the same rule:

- <span class="endpoint">/api/defi</span> (lending and LP positions) reports
  only USD amounts (`totalCollateralUsd`, `totalDebtUsd`, `totalNetUsd`), so its
  `fiat` is always `USD`. A non-USD `?fiat=` is echoed as `requested_fiat`, with
  `fx` `unavailable` and reason `usd_only`.
  `healthSummary.complete` is `false` when a lending read failed, or a wallet has
  more Morpho markets than one scan reads: a position or a lower health factor
  may then be missing. `healthSummary.band` is `no-debt`
  only when every lending read answered and none found a debt. It is `unknown`
  when a read failed, or a debt has no readable health factor. Protocol rows
  whose read failed carry `readFailed: true`. A row with reason
  `chain_not_scanned` was not checked, which is not a failure.
- <span class="endpoint">/api/onchain/snapshot</span> (native balances) keeps
  `price_usd` and `value_usd` in dollars. `price` and `value` are in `fiat`: the
  requested currency when its rate was read, otherwise USD with `requested_fiat`
  and `fx` as above. A balance with no usable price is `price_status: "unpriced"` with an `unpriced_reason` and null prices and values, never 0.

```http
GET /api/onchain/snapshot?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f&chains=ethereum&fiat=JPY
```

```json
// 200
{
  "success": true,
  "fiat": "USD",
  "requested_fiat": "JPY",
  "fx": { "status": "unavailable", "rate": null, "reason": "rate_missing" },
  "positions": [{
    "symbol": "ETH", "amount": 1.5, "price_status": "priced",
    "price_usd": 3000, "value_usd": 4500, "price": 3000, "value": 4500
  }]
}
```

```http
GET /api/defi?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f&chains=ethereum&fiat=JPY
```

```json
// 200
{
  "success": true,
  "fiat": "USD",
  "requested_fiat": "JPY",
  "fx": { "status": "unavailable", "rate": null, "reason": "usd_only" },
  "totalCollateralUsd": 0,
  "totalDebtUsd": 0,
  "totalNetUsd": 0
}
```

#### Concentration index

The look-through concentration read returns an `index` beside its rows. It is
the Herfindahl-Hirschman index (`name: "HHI"`): the sum of the squares of
`share_of_valued` over the identified rows, rounded to 12 decimal places.

- A share is a row's value divided by the total value of the priced holdings,
  so the index runs from near 0 (many small rows) to 1 (one identified row
  holds everything).
- `opaque` and `unknown` rows are left out of the sum. Their combined share is
  in `excluded_share`: read the two together, because a low index with a high
  excluded share does not show a spread portfolio.
- `index` is `null` for the bridge view and when nothing is valued. It is never
  filled with 0.

## 4. Error Codes

| Code | Meaning |
| :--- | :--- |
| **400** | Invalid protocol slug, invalid wallet address, or a `chains` filter naming no known chain. |
| **401** | `invalid_api_key` or `api_key_revoked`. Only sent when an `Authorization` header carries a key. |
| **402** | `api_access_not_in_plan`: the key's account is on a plan without API access. |
| **403** | `Request blocked.` — the request names an address on a sanctions list. No further detail is given. |
| **404** | The protocol slug is not known to DeFiLlama. |
| **429** | Anonymous: you exceeded the shared per-IP limit (`Rate limit exceeded. Try again shortly.`) or per-address limit (`Rate limit exceeded for this address. Try again shortly.`). With a key: your account's daily budget is spent (`api_quota_exceeded`). All send `Retry-After`. |
| **502** | DeFiLlama could not be reached while computing a protocol score. |

## 5. Integration Example

Scoring a wallet from your own backend, with a key:

```javascript
const WALLET = "0x71c7656ec7ab88b098defb751b7401b5f6d8976f";

const res = await fetch(
  `https://defiscoring.com/api/wallet-score?wallet=${WALLET}`,
  { headers: { Authorization: `Bearer ${process.env.DEFISCORING_API_KEY}` } }
);

if (res.status === 429) {
  // Daily budget exhausted. Retry-After is in seconds.
  const wait = Number(res.headers.get("Retry-After") || 3600);
  throw new Error(`Quota exhausted, retry in ${wait}s`);
}
if (res.status === 401) throw new Error("Key invalid or revoked");

const data = await res.json();
if (!data.scored) console.log("unscored:", data.reason);
else console.log(data.score, data.score_band, data.coverage);
```

The same call works with no `Authorization` header at all — it is then subject
to the shared public rate limit rather than your plan's budget.

```bash
curl "https://defiscoring.com/api/wallet-score?wallet=0x71c7656ec7ab88b098defb751b7401b5f6d8976f"
curl "https://defiscoring.com/api/score/aave-v3"
```

## 6. Webhooks (Plus and Enterprise)

Alert rules on a watched wallet (health factor, liquidation risk, score
change, price, token approvals) can deliver to an HTTPS
webhook as well as to email or Telegram. Webhook channels are available on the
**Plus** and **Enterprise** plans; alert rules themselves start at Pro. Add the
channel on the [Alerts page](/dashboard/alerts/) of the dashboard. As with every
alert channel, alerts are sent once the channel is confirmed.

**Confirming the endpoint.** When you add the channel, and each time you choose
**Send a new code**, we send one test event to your URL:

```json
// channel.confirmation
{
  "event": "channel.confirmation",
  "sent_at": 1796745000000,
  "code": "48210573",
  "expires_at": 1796746800000,
  "message": "This endpoint was added to an account on DeFi Scoring (defiscoring.com) to receive its alerts. To confirm it, enter the code on the Alerts page within 30 minutes. If you did not ask for this, ignore this message. No alerts are sent here unless the code is entered.",
  "alerts_url": "https://defiscoring.com/dashboard/alerts/"
}
```

Enter the `code` on the Alerts page. It is valid for 30 minutes and five
attempts, and a new code replaces the one before. The event has the same headers
and the same signature as an alert, so an endpoint that refuses unsigned
requests needs the signing secret first. If it answers with an error, or not
within 5 seconds, the code is withdrawn: correct the endpoint and send a new
one. We send at most 3 codes to one URL, and 10 for one account, in 10 minutes.
A code that your endpoint answered with an error or a redirect is not counted.
An account can ask for a code at most 30 times in 10 minutes.

**Alerts.** When a rule fires we send one `POST` with a JSON body to your URL:

```json
// alert.fired
{
  "event": "alert.fired",
  "fired_at": 1796745600000,
  "rule": {
    "id": "01JEV7Q8M2ZK4T6N9B3XWHC5RD",
    "kind": "score_change",
    "wallet_address": "0x1111111111111111111111111111111111111111"
  },
  "reason": "score_changed_by_-62",
  "snapshot": { "score": 598, "previous": 660, "delta": -62 },
  "dashboard_url": "https://defiscoring.com/dashboard/score/?wallet=0x1111111111111111111111111111111111111111"
}
```

`fired_at` is Unix milliseconds. `snapshot` depends on the rule's `kind`.

`sent_at` and `expires_at` above are Unix milliseconds too. Headers sent with
every delivery:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-DeFiScoring-Event` | `alert.fired`, or `channel.confirmation` for the test event |
| `X-DeFiScoring-Delivery` | A delivery id, unique per delivery. |
| `X-DeFiScoring-Signature` | `t=<unix_ms>,v1=<hex>` |

**Verifying the signature.** When you add the channel you receive a signing
secret (`whsec_…`). It is shown once and cannot be retrieved later. `v1` is
the hex HMAC-SHA256, keyed with that secret, of the string
`` `${t}.${rawBody}` `` — the timestamp from the header, a dot, and the raw
request body exactly as received. Recompute it over the raw bytes (not a
re-serialised parse), compare in constant time, and reject a `t` outside your
tolerance window to defeat replays.

```javascript
import crypto from "node:crypto";

function verify(rawBody, header, secret, toleranceMs = 5 * 60 * 1000) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (Math.abs(Date.now() - Number(t)) > toleranceMs) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return v1.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}
```

**Delivery rules.** The URL must be `https` on port 443 with a public hostname
(no IP literals, no embedded credentials, no `localhost` or internal names).
Redirects are not followed. A non-2xx response or a redirect is recorded as a
failed delivery. No response within 5 seconds is recorded as not confirmed,
because your endpoint may have received the event. Deliveries are not retried
automatically. Your other rules that are sent only to that endpoint then wait
until the next check, about five minutes later. A rule that is also sent
somewhere else does not wait: the event for the endpoint is listed as failed. A
new token approval does not wait either: it is listed as failed.

**When your plan changes.** Without a paid plan your rules are not checked and
nothing is sent. Below Plus nothing is sent to a webhook. Your rules and
channels are kept, and go on when your plan includes them again.

## 7. Versioning and legacy scales

The score endpoints on this page are a frozen legacy surface. Their paths, field names, types, scales (300–850 for the wallet, where higher means a stronger on-chain record; 0–100 for protocols, where higher means safer), band keys and status codes will not change. New fields may be added, so ignore keys you do not recognise. Asset risk ratings are a different quantity, served only under the versioned `/api/v1` namespace. They are not comparable with either score here, and there is no conversion between them. See the [API migration notes](/api/migration/) for each field's meaning and for the versioning rules.

**Older wallet routes.** Two health-score routes from before the wallet score are not documented here. The one that scores a wallet is deprecated: use `GET /api/wallet-score`. It keeps answering until a removal date is announced, and for at least 180 days after that. The [migration notes](/api/migration/) name both routes and map each field.

## 8. Status

There is no separate status page yet. If you suspect a degradation, email `admin@defiscoring.com`.

## 9. Directory and capitalization reads (`/api/v1`, beta)

The `/api/v1` namespace serves the asset directory, corrections, capitalization, rankings, snapshot history and coverage. It is marked **beta** until its first full release. After that, a breaking change needs `/api/v2`. The routes in [§3](#endpoints) are unchanged.

**No key, cookie or wallet is needed.** Every `/api/v1` read is public.

**What these figures are.** The examples below run on a synthetic registry, made only to check these examples. The ids, tickers, prices and caps in it describe no real asset. No live market figure is published here yet. Each third-party source first needs a recorded licence and redistribution class, and until it has one its values are withheld.

### Envelope

Every `/api/v1` response from the directory, corrections, rankings, capitalization and coverage routes, error or not, has the same four keys. Snapshot reads use the body described under Snapshot reads.

- `data`: the item, the list, or `{ "error": { "code", "message" } }`.
- `meta`:
  - `as_of`: the time the data describes;
  - `known_at`: what had been recorded by then;
  - `generated_at`;
  - `schema_version`, `policy_version`, `methodology_url`, `license_notice`;
  - `coverage`: on list responses.
- `status`: one of `populated`, `partial`, `empty`, `none-yet`, `stale`, `unavailable` or `error`.
- `links`: `self`, and `next` when there is another page.

A value that is not known is `null`, and its reason is in `null_reasons` or `reason`. It is never `0`. A field withheld under a source licence is `null` with reason `licence`.

**Errors.** Branch on the HTTP status and on `data.error.code`, not on the message text. Codes include `invalid_parameter`, `invalid_as_of`, `invalid_id`, `invalid_cursor`, `not_found`, `method_not_allowed`, `payload_too_large`, `rate_limited` and `registry_unavailable`. A path in this namespace that no route owns is a JSON `404`, never an HTML page. Storage that cannot be read is a `503` with `cache-control: no-store`, never an empty list.

**Time travel.** Reads take `as_of`, the time to describe, and `known_at`, what had been recorded by then. Both are ISO 8601 and default to now. A read whose answer can no longer change, such as one addressed by `snapshot=` or fully pinned in time, is cached for five minutes, because a source licence can still end. Other reads are cached for 60 seconds and carry an `ETag`. The answer to `POST /api/v1/corrections`, every `429` and every `503` are `no-store`.

**Pagination.** List responses are ordered by canonical id, or by rank for rankings. Pass `limit` (1–200), then follow `links.next`. The cursor carries the `as_of` and `known_at` of the first page, so a walk sees one consistent view, even if rows are added during it.

**Counts.** `meta.coverage` counts **catalogued subjects**: assets the registry holds and has decided on. It is not a count of the whole market. The directory list states how many subjects matched your filters, and how many of them are included, unranked, excluded or pending.

| Route | Returns |
|---|---|
| `GET /api/v1/assets` | Directory list. Filters: `class`, `chain`, `issuer`, `decision`, `q`. |
| `GET /api/v1/assets/{id}` | One asset: deployments, issuer, control facets, relationships, inclusion decision and corrections marker. A retired id answers `200` with `status: tombstoned` and its successor. |
| `GET /api/v1/resolve` | `?ticker=`, `?name=`, `?chain=&address=`, `?address=` alone or `?provider=&provider_id=`. The `resolution` is `resolved`, `ambiguous` (with every candidate listed), `tombstoned` or `not-found`. A ticker, name or bare address never resolves to one guess when several subjects match. |
| `GET /api/v1/excluded` | The excluded queue, with reason codes. `as_of` and `known_at` read it as it was. |
| `GET /api/v1/entities/{id}` | An issuer or custodian, and its linked assets. |
| `GET /api/v1/registry/changes` | Public feed of lifecycle events and corrections. `as_of` keeps the changes in effect by then. |
| `GET /api/v1/corrections`, `GET /api/v1/assets/{id}/corrections` | Public corrections log. Reporter contact details are never published. |
| `POST /api/v1/corrections` | Submit a correction request. Rate-limited, and no account is needed. |
| `GET /api/v1/rankings/{cohort}` | Ranking rows from a published snapshot. `snapshot=` pins one snapshot. `class=`, `backing=` (stablecoins) and `chain=` select rows; ranks stay those of the whole cohort. |
| `GET /api/v1/rankings/{cohort}/snapshots` | The cohort's published snapshots and their restatements. |
| `GET /api/v1/assets/{id}/capitalization` | Cap, price and supply, with source ids and observation times, for one snapshot. |
| `GET /api/v1/assets/{id}/capitalization/history` | The asset in each published snapshot revision. |
| `GET /api/v1/assets/{id}/evidence` | The evidence of one asset in one published risk snapshot. The synthetic registry below has no risk snapshot, so the example is the unknown-subject answer. |
| `GET /api/v1/coverage` | Entity and cap-weighted coverage. Filter by `cohort` or `snapshot`, plus `chain`, `metric`, and `from`/`to` for a time range. `scope=crosswalk` gives instead, per provider and chain, how many registered deployments are mapped, and how old the newest compared listing is (`last_complete`). |
| `GET /api/v1/models` | Every registered model version: family, version, class, quantity, state, parameter hash, card and effective dates. |
| `GET /api/v1/models/{id}` | One version, with its parameters and state history. The id is `<family>@<version>`. A version that has never been active shows its parameter hash, and `params` is null with `params_withheld`. An asset severity model also lists the reasons a rating can be withheld for, in `abstention_contract`. |
| `GET /api/v1/models/{id}/transitions` | The state history alone. Roles and reasons, no names. |
| `GET /api/v1/models/changelog` | Promoted versions of one `family`, newest first. |
| `GET /api/v1/models/history` | For one `family`: the periods in which each version was active. |
| `GET /api/v1/coverage/history` | For one `cohort`: one row per snapshot date, with rated, withheld and excluded counts. |
| `GET /api/v1/revisions` | For one `cohort`: every changed field of its corrected snapshots, with the superseded value. |
| `GET /api/v1/snapshots/latest` | The cohort's current snapshot. `cohort` is required. With none published yet the status is `no_snapshot_yet`. |
| `GET /api/v1/snapshots/{id}` | One snapshot and its items. An unknown id answers `unknown_id`. |
| `GET /api/v1/snapshots/{id}/items/{subject_type}/{subject_id}` | One published item. |
| `GET /api/v1/snapshots/{id}/items/{subject_type}/{subject_id}/reconstruct` | The published item beside the values recomputed from its inputs. An input whose source licence does not allow it is `null`, with the reason. |

**Measures stay separate.** A ranking row carries one measure:
- `circulating_market_cap`: circulating supply × price;
- `indicative_value`: for the NFT cohort, floor × eligible supply, labelled indicative, not a market cap.

Fully diluted valuation and protocol TVL are never put under a capitalization key. Where the capitalization detail reports them, they are separate fields. A row without the observations it needs is `withheld` with a reason, and gets no rank.

### Directory

```http
GET /api/v1/assets?limit=2
```

```json
// 200
{
  "data": [
    {
      "subject": { "subject_type": "asset", "subject_id": "ast_02053gr4j9xgxs3snbjpe9346r" },
      "id": "ast_02053gr4j9xgxs3snbjpe9346r",
      "canonical_path": "/api/v1/assets/ast_02053gr4j9xgxs3snbjpe9346r",
      "status": "active",
      "as_of": "2026-11-04T00:00:00.000Z",
      "ticker": "PL1",
      "display_name": null,
      "class": null,
      "inclusion": {
        "decision": "included",
        "reasons": [],
        "policy_version": "1.0.0",
        "decided_at": "2026-11-01T00:00:00.000Z"
      },
      "null_reasons": { "display_name": "not-recorded", "class": "not-recorded" },
      "provenance": [
        {
          "field": "subject",
          "source_ref": "steward",
          "observed_at": "2026-10-03T00:00:00.000Z",
          "recorded_at": "2026-10-03T00:00:01.000Z",
          "evidence_locator": "fixture:v1-payloads#c1",
          "evidence_hash": null
        }
      ]
    }
  ],
  "meta": {
    "as_of": "2026-11-04T00:00:00.000Z",
    "known_at": "2026-11-04T00:00:00.000Z",
    "generated_at": "2026-11-04T00:00:00.000Z",
    "schema_version": "1.0.0-beta",
    "policy_version": "1.0.0",
    "methodology_url": "/methodology/",
    "license_notice": "Directory data is published for reference. Fields withheld under a source licence are null with reason \"licence\".",
    "coverage": {
      "scope": "catalogue",
      "catalogued": 11,
      "matched": 11,
      "included": 6,
      "unranked": 0,
      "excluded": 1,
      "pending": 4
    }
  },
  "status": "populated",
  "links": {
    "self": "/api/v1/assets?limit=2",
    "next": "/api/v1/assets?limit=2&cursor=eyJhZnRlciI6ImFzdF8wNHB2eWExMnlmcWo5dnpjcnQyZHhlbWRmaiIsImFzX29mIjoxNzkzNzUwNDAwMDAwLCJrbm93bl9hdCI6MTc5Mzc1MDQwMDAwMH0"
  }
}
```

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb
```

```json
// 200
{
  "data": {
    "id": "ast_5nq739atpdgetmqt0shkh58pwb",
    "status": "active",
    "ticker": "PL0",
    "deployments": [],
    "issuer": {
      "id": "ent_1pp8whwmv2eycssn5hmkt07vf7",
      "canonical_path": "/api/v1/entities/ent_1pp8whwmv2eycssn5hmkt07vf7"
    },
    "control_facets": [
      {
        "facet": "issuer_control",
        "value_state": "unknown",
        "value": null,
        "reason": "not-assessed",
        "as_of": null,
        "source_ref": null
      }
    ],
    "relationships": [
      {
        "kind": "issued_by",
        "from": "ast_5nq739atpdgetmqt0shkh58pwb",
        "to": "ent_1pp8whwmv2eycssn5hmkt07vf7",
        "ratio": null,
        "valid_from": "2026-10-03T00:00:00.000Z",
        "valid_to": null
      }
    ],
    "inclusion": { "decision": "included", "reasons": [] },
    "corrections": {
      "marker": "none",
      "log": "/api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/corrections"
    }
  },
  "meta": { "as_of": "2026-11-04T00:00:00.000Z", "schema_version": "1.0.0-beta" },
  "status": "populated"
}
```

A retired identifier never answers `404`:

```http
GET /api/v1/assets/ast_7j4wvvgc52h15hg3386q54k7mh
```

```json
// 200
{
  "data": {
    "id": "ast_7j4wvvgc52h15hg3386q54k7mh",
    "status": "tombstoned",
    "tombstone": {
      "reason": "redenominated",
      "effective_at": "2023-11-16T22:13:20.000Z",
      "successor": "ast_4ja9gwe5fz95tyjpgq8h1wcj7t",
      "successor_links": ["/api/v1/assets/ast_4ja9gwe5fz95tyjpgq8h1wcj7t"]
    }
  },
  "status": "populated"
}
```

```http
GET /api/v1/assets?limit=abc
```

```json
// 400
{
  "data": { "error": { "code": "invalid_parameter", "message": "limit must be 1–200" } },
  "meta": { "as_of": null, "schema_version": "1.0.0-beta" },
  "status": "error",
  "links": { "self": "/api/v1/assets?limit=abc", "next": null }
}
```

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb
```

```json
// 503 — storage unavailable
{
  "data": { "error": { "code": "registry_unavailable" } },
  "status": "unavailable"
}
```

### Resolve

Two assets held the ticker `ABC` at the same time. Asked with what had been recorded by then (`known_at`), the answer lists both and picks neither:

```http
GET /api/v1/resolve?ticker=ABC&as_of=2023-11-16T00:00:00Z&known_at=2023-11-16T00:00:00Z
```

```json
// 200
{
  "data": {
    "by": "ticker",
    "resolution": "ambiguous",
    "subject_id": null,
    "candidates": [
      {
        "id": "ast_4vb8fxxe6d84t6e1fs4614xtr6",
        "canonical_path": "/api/v1/assets/ast_4vb8fxxe6d84t6e1fs4614xtr6"
      },
      {
        "id": "ast_7mvm03n55bqa28jw889c5502rj",
        "canonical_path": "/api/v1/assets/ast_7mvm03n55bqa28jw889c5502rj"
      }
    ],
    "tombstone": null
  },
  "meta": { "as_of": "2023-11-16T00:00:00.000Z", "known_at": "2023-11-16T00:00:00.000Z" },
  "status": "populated"
}
```

The second asset's ticker was later corrected (see the corrections log below). Asked with what is known today, the same ticker and date resolve to one asset:

```http
GET /api/v1/resolve?ticker=ABC&as_of=2023-11-16T00:00:00Z
```

```json
// 200
{
  "data": {
    "by": "ticker",
    "resolution": "resolved",
    "subject_id": "ast_4vb8fxxe6d84t6e1fs4614xtr6",
    "candidates": [
      {
        "id": "ast_4vb8fxxe6d84t6e1fs4614xtr6",
        "canonical_path": "/api/v1/assets/ast_4vb8fxxe6d84t6e1fs4614xtr6"
      }
    ]
  },
  "status": "populated"
}
```

### Excluded queue, entities and the change feed

```http
GET /api/v1/excluded
```

```json
// 200
{
  "data": [
    {
      "subject": { "subject_type": "asset", "subject_id": "ast_2e190n8mp5mfk1vxz20fct2wnq" },
      "status": "excluded",
      "reasons": ["ticker-clone-impersonation"],
      "policy_version": "1.0.0",
      "decided_at": "2026-11-01T00:00:00.000Z",
      "class": "protocol_token",
      "chains": ["eip155:990001"],
      "under_review": false,
      "provenance": [{ "field": "decision", "source_ref": "inclusion-policy/1.0.0", "recorded_at": "2026-11-01T00:00:00.000Z" }]
    }
  ],
  "meta": {
    "coverage": {
      "scope": "catalogue",
      "included": 6,
      "unranked": 0,
      "excluded": 1,
      "pending": 5,
      "catalogued": 12,
      "inclusion_policy_url": "/methodology/inclusion-policy/"
    }
  },
  "status": "populated"
}
```

```http
GET /api/v1/entities/ent_1pp8whwmv2eycssn5hmkt07vf7
```

```json
// 200
{
  "data": {
    "id": "ent_1pp8whwmv2eycssn5hmkt07vf7",
    "kind": "issuer",
    "status": "active",
    "legal_name": null,
    "assets": [
      {
        "id": "ast_5nq739atpdgetmqt0shkh58pwb",
        "relationship": "issued_by",
        "canonical_path": "/api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb"
      }
    ],
    "null_reasons": { "legal_name": "not-recorded" }
  },
  "status": "populated"
}
```

```http
GET /api/v1/registry/changes?limit=1
```

```json
// 200
{
  "data": [
    {
      "seq": 1,
      "op": "create-asset",
      "subject": { "subject_type": "asset", "subject_id": "ast_4vb8fxxe6d84t6e1fs4614xtr6" },
      "subject_id": "ast_4vb8fxxe6d84t6e1fs4614xtr6",
      "reason": "list A",
      "effective_at": "2023-11-14T22:13:20.000Z",
      "recorded_at": "2023-11-14T22:14:20.000Z",
      "evidence_locator": "fixture:01-ticker-collision#1"
    }
  ],
  "status": "populated",
  "links": {
    "self": "/api/v1/registry/changes?limit=1",
    "next": "/api/v1/registry/changes?limit=1&cursor=eyJhZnRlciI6IjEiLCJhc19vZiI6MTc5Mzc1MDQwMDAwMCwia25vd25fYXQiOjE3OTM3NTA0MDAwMDB9"
  }
}
```

### Corrections

The global log, then one asset's log. An accepted correction links to the record as it was before and after it was applied. A rejected one keeps its reason. `subject` says what each entry is about, in the same shape as every other `/api/v1` item; the flat `subject_id` and `subject_type` hold the same values.

```http
GET /api/v1/corrections
```

```json
// 200
{
  "data": [
    {
      "request_id": "crq_hwqexpqx278cda5cckwcxa5j6d",
      "subject": { "subject_type": "asset", "subject_id": "ast_7mvm03n55bqa28jw889c5502rj" },
      "subject_id": "ast_7mvm03n55bqa28jw889c5502rj",
      "field": "ticker",
      "state": "accepted",
      "reason_category": "applied-as-requested",
      "old_value": { "value": "abc" },
      "new_value": { "value": "ABD", "corrects": 2 },
      "effective_at": "2026-11-02T02:00:00.000Z",
      "recorded_at": "2026-11-02T02:00:00.000Z",
      "lifecycle_event_key": "corr:crq_hwqexpqx278cda5cckwcxa5j6d",
      "reporter_kind": "anonymous",
      "links": {
        "before": "/api/v1/assets/ast_7mvm03n55bqa28jw889c5502rj?known_at=1793584800999",
        "after": "/api/v1/assets/ast_7mvm03n55bqa28jw889c5502rj?known_at=1793584801000"
      }
    },
    {
      "request_id": "crq_z37r10sc4fanrx9gb9fvwg89mz",
      "field": "issuer",
      "state": "rejected",
      "reason_category": "evidence-insufficient",
      "old_value": null,
      "new_value": null
    }
  ],
  "meta": {
    "coverage": {
      "scope": "corrections",
      "open": 0,
      "accepted": 1,
      "rejected": 1,
      "duplicate": 0,
      "withdrawn": 0,
      "total": 2,
      "median_handling_ms": 5400000
    }
  },
  "status": "populated"
}
```

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/corrections
```

```json
// 200
{
  "data": {
    "subject": { "subject_type": "asset", "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb" },
    "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb",
    "marker": "none",
    "entries": [
      {
        "request_id": "crq_z37r10sc4fanrx9gb9fvwg89mz",
        "field": "issuer",
        "state": "rejected",
        "reason_category": "evidence-insufficient"
      }
    ]
  },
  "status": "populated"
}
```

### Rankings and capitalization

A ranking is read from a published snapshot. The snapshot names its time, tie policy, policy versions and universe in `meta.coverage.snapshot`. This one has a withheld row (conflicting price sources), so the list is `partial`. `ticker`, `display_name` and `class` are the registry's values at the snapshot time, as known when it was published. A missing one is `null` with a reason; a ticker is not an identifier.

```http
GET /api/v1/rankings/fungible?limit=1
```

```json
// 200
{
  "data": [
    {
      "subject": { "subject_type": "asset", "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb" },
      "ticker": "PL0",
      "display_name": null,
      "class": null,
      "null_reasons": { "display_name": "not-recorded", "class": "not-recorded" },
      "rank": 1,
      "rank_status": "ranked",
      "tie": false,
      "previous_rank": null,
      "reason": null,
      "circulating_market_cap": {
        "value": "10500000.000000",
        "unit": "USD",
        "reason": null,
        "cap_status": "computed"
      },
      "inputs": {
        "price_obs_id": "pob_8df436caa49da031ebf9dab206730564",
        "supply_obs_id": "sob_fd45aadc1846bf30de9ce4d50b1d867e",
        "fx_obs_id": null
      }
    }
  ],
  "meta": {
    "as_of": "2026-11-02T00:00:00.000Z",
    "known_at": "2026-11-02T02:00:00.000Z",
    "coverage": {
      "scope": "catalogue",
      "catalogued": 6,
      "eligible": 5,
      "ranked": 4,
      "withheld": 1,
      "excluded": 1,
      "pending": 0,
      "snapshot": {
        "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
        "snapshot_at": "2026-11-02T00:00:00.000Z",
        "revision": 1,
        "status": "published",
        "content_hash": "9bb88f1055961d6717426888301f0dd5b3c08529476253e19b8fc86647d58b37",
        "measure": "circulating_market_cap",
        "unit": "USD",
        "tie_policy": {
          "compare": "published value at 6 decimal places (half-even)",
          "equal_values": "distinct-ranks",
          "tiebreak": "subject_id ascending (byte order)",
          "version": "1.0.0"
        },
        "policy_versions": {
          "inclusion": "1.0.0",
          "source": "1.0.0",
          "netting": "1.0.0",
          "arithmetic": "1.0.0",
          "builder": "1.0.0"
        }
      },
      "age_seconds": 172800
    }
  },
  "status": "partial"
}
```

The same snapshot, addressed by id. Its figures never change, but a source licence can end, so it is cached for five minutes:

```http
GET /api/v1/rankings/fungible?snapshot=rsn%3Afungible%3A2026-11-02T00%3A00%3A00.000Z%3Ar1&limit=1
```

```json
// 200
{
  "data": [
    {
      "rank": 1,
      "rank_status": "ranked",
      "circulating_market_cap": { "value": "10500000.000000", "unit": "USD" }
    }
  ],
  "meta": {
    "as_of": "2026-11-02T00:00:00.000Z",
    "coverage": {
      "snapshot": {
        "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
        "current_alias": null
      }
    }
  },
  "status": "partial"
}
```

```http
GET /api/v1/rankings/fungible/snapshots
```

```json
// 200
{
  "data": [
    {
      "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
      "snapshot_at": "2026-11-02T00:00:00.000Z",
      "revision": 1,
      "status": "published",
      "published_at": "2026-11-02T02:00:00.000Z",
      "supersedes": null,
      "superseded_by": null,
      "restatement_note": null,
      "universe": {
        "catalogued": 6,
        "eligible": 5,
        "ranked": 4,
        "withheld": 1,
        "excluded": 1,
        "pending": 0
      },
      "link": "/api/v1/rankings/fungible?snapshot=rsn%3Afungible%3A2026-11-02T00%3A00%3A00.000Z%3Ar1"
    }
  ],
  "status": "populated"
}
```

The capitalization detail names the price and supply observations behind the cap, with their sources and times:

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/capitalization
```

```json
// 200
{
  "data": {
    "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
    "status": "computed",
    "rank": 1,
    "rank_status": "ranked",
    "circulating_market_cap": {
      "value": "10500000.000000",
      "unit": "USD",
      "reason": null,
      "cap_status": "computed"
    },
    "price": {
      "obs_id": "pob_8df436caa49da031ebf9dab206730564",
      "source_id": "src:fixture",
      "observed_at": "2026-11-01T23:00:00.000Z",
      "ingested_at": "2026-11-01T23:00:01.000Z",
      "value": "10.5",
      "quote_currency": "USD"
    },
    "supply": {
      "obs_id": "sob_fd45aadc1846bf30de9ce4d50b1d867e",
      "source_id": "src:fixture",
      "observed_at": "2026-11-01T23:00:00.000Z",
      "value": "1000000000000000000000000",
      "decimals": 18,
      "definition": "circulating",
      "attribution": "third_party_computed"
    },
    "fx": null,
    "staleness": { "max_observation_age_s": 86400, "price_age_s": 3600, "supply_age_s": 3600 },
    "source_verdict": "agreed",
    "divergent_definitions": { "alternatives": 1, "spread_bps": null },
    "representations_netted": [],
    "represents": null,
    "netting_status": null,
    "netting_reason": null,
    "fully_diluted_valuation": null,
    "protocol_tvl": null,
    "null_reasons": {
      "protocol_tvl": "not-applicable",
      "fully_diluted_valuation": "not-recorded",
      "fx": "not-applicable"
    }
  },
  "status": "populated"
}
```

`representations_netted` lists each bridged part that is not counted, with its
reason and the deployment that backs it. Its `amount_base` is `null`, with
`amount_reason`, when that figure's source licence does not allow it. `represents` is set on a wrapped token
or a receipt: `kind`, and in `of` the asset it is counted through. Both are
given for ranked, withheld and excluded rows.

A withheld row has no cap and no rank, and says why:

```http
GET /api/v1/assets/ast_02053gr4j9xgxs3snbjpe9346r/capitalization
```

```json
// 200
{
  "data": {
    "status": "withheld",
    "rank": null,
    "rank_status": "withheld",
    "reason": "conflicting-sources",
    "circulating_market_cap": {
      "value": null,
      "unit": "USD",
      "reason": "conflicting-sources",
      "cap_status": null
    },
    "source_verdict": "conflicting"
  },
  "status": "populated"
}
```

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/capitalization/history
```

```json
// 200
{
  "data": [
    {
      "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
      "snapshot_at": "2026-11-02T00:00:00.000Z",
      "revision": 1,
      "rank": 1,
      "rank_status": "ranked",
      "circulating_market_cap": { "value": "10500000.000000", "unit": "USD", "reason": null }
    }
  ],
  "status": "populated"
}
```

### Coverage

Cap-weighted coverage needs a reference total with a named source and date. With no reference total it is `not-available`, never `1`. Entity coverage gives its numerator, its denominator and, in `remainder`, the subjects that were not ranked, by reason.

```http
GET /api/v1/coverage?cohort=fungible
```

```json
// 200
{
  "data": [
    {
      "snapshot_id": "rsn:fungible:2026-11-02T00:00:00.000Z:r1",
      "cohort": "fungible",
      "chain": "*",
      "metric": "cap_weighted",
      "status": "not-available",
      "numerator": "33000000.000000",
      "denominator": null,
      "ratio": null,
      "reason": "no-reference-total",
      "reference": { "source": null, "as_of": null, "licence": null }
    },
    {
      "metric": "entity",
      "status": "computed",
      "numerator": "4",
      "denominator": "6",
      "ratio": "0.666666",
      "remainder": { "excluded:outside-cohort-size": 1, "withheld:conflicting-sources": 1 },
      "rules_version": "1.1.0"
    }
  ],
  "meta": { "policy_version": "1.1.0" },
  "status": "populated"
}
```

### Submitting a correction

The request body follows the headers, after a blank line. `reporter_contact` is optional, and it is never published.

```http
POST /api/v1/corrections
Content-Type: application/json

{
  "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb",
  "field": "ticker",
  "claimed_value": "PLX",
  "evidence_links": ["https://issuer.example/notice"]
}
```

```json
// 202
{
  "data": { "recorded": true, "state": "received", "duplicate_of": null },
  "status": "populated"
}
```

A request is recorded only when the answer says `"recorded": true`. If storage is down, the answer is an error and nothing was recorded.

### Model registry

A model's state says how it is used: `draft`, `shadow`, `canary`, `active`, `retired` or `rolled_back`. Only an `active` version produces public scores. The registry lists models; it holds no scores. With nothing registered, the list is empty and `status` is `none-yet`.

```http
GET /api/v1/models/wallet-credit@2026.11
```

```json
// 200
{
  "data": {
    "version_id": "wallet-credit@2026.11",
    "family_id": "wallet-credit",
    "version": "2026.11",
    "quantity": "wallet_creditworthiness",
    "state": "active",
    "legacy": true
  },
  "status": "populated"
}
```

```http
GET /api/v1/models/wallet-credit@2026.11/transitions
```

```json
// 200
{
  "data": [{ "from_state": "draft", "to_state": "active", "actor_role": "migration" }],
  "status": "populated"
}
```

```http
GET /api/v1/models
```

```json
// 200
{
  "data": [{ "version_id": "protocol-safety@legacy-2026", "state": "active" }],
  "status": "populated"
}
```

No version has gone through a recorded promotion yet, so the changelog is empty:

```http
GET /api/v1/models/changelog?family=wallet-credit
```

```json
// 200
{ "data": [], "status": "none-yet" }
```

### Model and coverage history

These three routes answer from stored records only. Nothing in them is a forecast.

- `models/history` lists a period each time a version became active. A rolled-back version keeps its period. `versions_without_period` lists versions that rated published items but were never active. `documented_history` lists the wallet versions described in the methodology before dates were recorded. `validation_report` is null until a report is published.
- `coverage/history` returns up to 31 snapshot dates, newest page first, oldest date first within a page. A date on which publication failed has status `unknown` and null counts.
- `revisions` returns up to 5 corrected snapshots. `reason` is null when no reason code was recorded.

Use `limit` for smaller pages and follow `links.next` for older ones. A cohort or family with no records answers `none-yet`.

```http
GET /api/v1/models/history?family=wallet-credit
```

```json
// 200
{
  "data": {
    "history_payload_version": "1",
    "model_history": [
      { "class": "wallet", "version": "2026.11", "status": "active", "effective_to": null }
    ]
  },
  "status": "populated"
}
```

```http
GET /api/v1/coverage/history?cohort=fungible
```

```json
// 200
{ "data": { "recording_started": null, "coverage_history": [] }, "status": "none-yet" }
```

```http
GET /api/v1/revisions?cohort=fungible
```

```json
// 200
{ "data": { "recording_started": null, "revisions": [] }, "status": "none-yet" }
```

### Snapshot reads

These four routes answer with this handler's own JSON body: a string `status` or `error`. A rating body also carries `snapshot_id` and `as_of`. The synthetic registry below has no published risk snapshot, so the examples are the empty and unknown answers.

`GET /api/v1/snapshots/latest` needs `cohort`. While nothing is published it is cached for 60 seconds. An unknown snapshot id, and an item or reconstruction under that id, is `no-store`.

```http
GET /api/v1/snapshots/latest?cohort=fungible
```

```json
// 404
{ "status": "no_snapshot_yet", "cohort_id": "fungible" }
```

```http
GET /api/v1/snapshots/0000000000000000000000000000000000000000000000000000000000000000
```

```json
// 404
{ "status": "unknown_id" }
```

```http
GET /api/v1/snapshots/0000000000000000000000000000000000000000000000000000000000000000/items/asset/ast_5nq739atpdgetmqt0shkh58pwb
```

```json
// 404
{ "status": "unknown_id" }
```

```http
GET /api/v1/snapshots/0000000000000000000000000000000000000000000000000000000000000000/items/asset/ast_5nq739atpdgetmqt0shkh58pwb/reconstruct
```

```json
// 404
{ "status": "unknown_id" }
```

### Asset evidence

The evidence of one asset in a published risk snapshot. The answer names the asset in `subject { subject_type, subject_id }`; `asset.asset_id` holds the same id. This synthetic registry has no risk snapshot, so a known directory id answers `unknown_subject` and points at the directory record.

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/evidence
```

```json
// 404
{
  "data": {
    "error": {
      "code": "not_found",
      "message": "no published snapshot holds asset ast_5nq739atpdgetmqt0shkh58pwb",
      "reason": "unknown_subject",
      "hint": { "resolver": "/api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb", "candidates": [] }
    }
  },
  "status": "error"
}
```

### Ratings

The published rating of every asset, one row each, in identifier order. `value` is risk severity from 0 to 100, and higher means more risk. A row without a figure has a `withheld_reason`. An asset without a row was never rated. Page with `limit` and `cursor`; add `as_of` for a past date.

```http
GET /api/v1/ratings
```

```json
// 200
{
  "data": [],
  "meta": {
    "coverage": { "scope": "published-ratings", "assets": 0, "rated": 0, "snapshots": [] }
  },
  "status": "none-yet",
  "links": { "self": "/api/v1/ratings", "next": null }
}
```

### Peers and comparison

The peer group of an asset is its recorded class and sub-class. `peers` lists the assets of the published ranking in the same group, `others` the rest. An asset without a recorded class has no peer group, and `reason` says so.

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/peers
```

```json
// 200
{
  "data": {
    "subject": { "subject_type": "asset", "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb" },
    "status": "no_peer_group",
    "reason": "no class is recorded",
    "peer_group": null,
    "peers": [],
    "members_not_ranked": 0,
    "others": [
      {
        "asset_id": "ast_3cy62fav4addjp93b11y6vt57v",
        "symbol": "PL2",
        "rank": 2,
        "peer_group_id": null,
        "rating_summary": { "status": "not_published", "value": null, "band": null },
        "critical_condition": null
      }
    ],
    "ratings_status": "read"
  },
  "status": "populated"
}
```

A comparison takes two to four asset identifiers in `ids`. Read `comparability.comparable` before you compare the values: it is true only if all four checks pass, and a check that cannot be made has failed. The answer never names a better asset.

```http
GET /api/v1/compare?ids=ast_5nq739atpdgetmqt0shkh58pwb,ast_3cy62fav4addjp93b11y6vt57v
```

```json
// 200
{
  "data": {
    "subjects": [
      {
        "status": "ok",
        "asset_id": "ast_5nq739atpdgetmqt0shkh58pwb",
        "symbol": "PL0",
        "peer_group": null,
        "peer_group_reason": "no class is recorded",
        "rank": 1,
        "rank_status": "ranked",
        "cap_usd": "10500000.000000",
        "rating": { "status": "not_published", "value": null, "band": null, "as_of": null },
        "model_version": null,
        "dimensions": []
      }
    ],
    "trimmed": [],
    "max": 4,
    "comparability": {
      "comparable": false,
      "as_of_spread_hours": null,
      "max_spread_hours": 24,
      "checks": [
        {
          "key": "subject_type",
          "ok": true,
          "label": "Same subject type",
          "detail": "All are assets."
        },
        {
          "key": "peer_group",
          "ok": false,
          "label": "Same peer group",
          "detail": "Not true peers: PL0 has no peer group (no class is recorded); PL2 has no peer group (no class is recorded)."
        }
      ]
    }
  },
  "status": "partial"
}
```

### Asset timeline

The dated history of one asset, newest first: ratings, band and model changes, days left out of the ratings, corrections and registry events. Filter with `types`, `from` and `to`; follow `links.next` for more. `attribution` says whether the model, the inputs or missing data moved a rating, and is `null` when that was not recorded. The history names bands and gives no scores.

```http
GET /api/v1/assets/ast_5nq739atpdgetmqt0shkh58pwb/timeline
```

```json
// 200
{
  "data": {
    "subject": { "subject_type": "asset", "subject_id": "ast_5nq739atpdgetmqt0shkh58pwb" },
    "events": [
      {
        "id": "registry:18",
        "type": "identifier_event",
        "occurred_at": "2026-10-03T00:00:00.000Z",
        "recorded_at": "2026-10-03T00:00:01.000Z",
        "snapshot_id": null,
        "model_version": null,
        "summary": "Name or ticker changed.",
        "attribution": null,
        "evidence_ids": [],
        "status": "recorded"
      }
    ],
    "coverage": { "from": null, "to": null, "gaps": [] }
  },
  "status": "populated"
}
```

### Methodology changes

What changed in how ratings are made, newest first: model versions put into use or withdrawn, and reissued ratings. Filter with `type`, `model` and `since`. Every entry comes from a stored record; `types_recorded` names the types that have one. A type without records answers an empty list.

```http
GET /api/v1/methodology/changes?model=wallet-credit
```

```json
// 200
{
  "data": {
    "entries": [
      {
        "id": "cl-model-1",
        "at": "2026-10-03T00:00:00.000Z",
        "date": "2026-10-03",
        "type": "model",
        "title": "wallet-credit@2026.11 put into use",
        "summary": "No change note was recorded for this version.",
        "effect": null,
        "model_versions": ["wallet-credit@2026.11"],
        "asset_ids": [],
        "snapshot_id": null,
        "url": "/research/changelog/#cl-model-1"
      }
    ],
    "types_recorded": ["model", "correction"]
  },
  "status": "populated"
}
```

### Unknown routes

```http
GET /api/v1/nothing
```

```json
// 404
{
  "data": { "error": { "code": "not_found", "message": "no such /api/v1 route" } },
  "status": "error"
}
```

</div>

