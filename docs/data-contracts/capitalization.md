# Data contract: capitalization

Status: proposed (parent #111)

This document grows as the issues in #111 land. This version covers the **arithmetic** (#163). The observation tables (#160), the source hierarchy (#161), double-count rules (#164) and rank snapshots (#165) add their own sections.

## Arithmetic (#163)

Library: `worker/lib/cap-math.js`
Library version: 1.0.0 (`CAP_MATH_VERSION`; every result carries it as `libVersion`, and #160 stores it on each `cap_observations` row)
Tests: `test/cap-math.mjs`

### Inputs are exact

| Input | Shape | Rules |
|---|---|---|
| Supply | `{ base, decimals }` | `base` is an integer string of base units (no sign, exponent or leading zeros). `decimals` is 0–36. |
| Price | `{ amount, currency }` | `amount` is a decimal string, positive, with at most 30 fractional digits. `currency` is ISO 4217. It must be the **observed market price**. |
| FX | `{ base, quote, rate, date, kind: 'fiat' }` | One `base` unit equals `rate` `quote` units, observed on `date`. It must be a fiat FX observation. A rate implied by a stablecoin's or any crypto asset's price is refused. |

A JavaScript `number` (or `bigint`) passed for any money or quantity is a programming error and **throws** `TypeError`. A malformed string returns `rejected-input` with a typed reason.

### Internal representation and rounding

- Values are BigInt fixed point: an integer plus a power-of-ten scale. Supply × price × FX is multiplied **exactly**. The exact product has scale ≤ 36 + 30 + 30 = 96, so nothing is lost before the final step.
- The published value is rounded **once**, at the end, using **half-even** (banker's) rounding, to **6 decimal places** (micro-USD). This is `OUTPUT_SCALE`.
- Each result also carries:
  - `exact`, the unrounded canonical decimal string;
  - `sortKey`, an order-preserving string built from the exact value: a 3-digit integer-part length, the integer digits, then the fraction padded to 96 places.

  Two caps that are equal at 6 places still order deterministically. #165 owns the tie policy.
- Sums (`sumCaps`) add exact values, so they are exact and order-independent. A term that is not `computed` or `observed-zero` makes the whole sum `rejected-input`, so a total never silently drops a member. Mixed measures or currencies give `unit-mismatch`.
- No floating-point operation touches money or quantity. The test scans the module for `Number(`, `parseFloat`, `parseInt` and `Math.`.

### Measures

| Measure | Function | Meaning |
|---|---|---|
| `circulating_market_cap` | `circulatingCapUsd(supply, price, fx?)` | circulating supply × observed market price (× FX) |
| `par_value` | `parValueUsd(supply, peg)` | supply × peg. A separately named figure for cohorts that need it (#171). It is never published as a market cap. |

**There is no peg assumption.** A stablecoin observed at 0.87 has a market cap of supply × 0.87.

### Result states

| Status | Meaning |
|---|---|
| `computed` | `value`, `exact`, `currency: 'USD'`, `scale`, `rounding`, `sortKey`, `measure`, `libVersion`, and `fx` when converted |
| `observed-zero` | the supply was observed to be zero. This is a real zero, not a missing value. |
| `rejected-input` | a typed `reason`, for example `price-zero`, `decimals-out-of-range`, `fx-not-fiat-observation` or `fx-date-missing` |
| `unit-mismatch` | wrong FX pair, FX given with a USD price, or mixed measures in a sum |
| `missing-fx` | a non-USD price with no FX observation. There is **no 1:1 fallback**. |

No state produces a number by default. A zero price is rejected because it is not a market observation.

### Replay

Recomputing a result from the same inputs with the same `libVersion` reproduces every string exactly. The replay test against stored `cap_observations` rows is added with #160.

## Rank snapshots (#165)

Code: `worker/lib/rank-snapshot.js`; storage: `migrations/0023_rank_snapshots.sql`;
replay: `scripts/replay-rank-snapshot.mjs`; tests: `test/rank-snapshot.mjs`.

A snapshot ranks one cohort at one declared `snapshot_at`. It has one header
and **one row per catalogued subject**, ranked or not. Subjects are #156
references (`subject_type`, `subject_id`).

### Header

These fields are required. The schema rejects a header without them.

| Field | Meaning |
|---|---|
| `snapshot_at` | The declared as-of time (ISO-8601 UTC). |
| `max_observation_age_s` | The observation-age cut-off. An input older than this, or later than `snapshot_at`, is withheld as `stale-input`. |
| `tie_policy` | See below. It is stored in the header as JSON. |
| `inclusion_policy_version`, `source_policy_version`, `netting_policy_version` | Versions of the upstream decisions (#153, #161, #164). |
| `arithmetic_version`, `builder_version` | The `cap-math` and builder versions. |
| `n_catalogued`, `n_eligible`, `n_ranked`, `n_withheld`, `n_excluded`, `n_pending` | The universe denominator. |
| `coverage` | Null until #167. A snapshot is not public before then. |
| `content_hash` | SHA-256 of the canonical JSON of the hashed header fields and the rows. |

The schema enforces two invariants:
- `n_catalogued = n_ranked + n_withheld + n_excluded + n_pending`
- `n_eligible = n_ranked + n_withheld`

Tombstoned rows are kept in later snapshots and counted with `n_excluded`.

### Tie policy (version 1.0.0)

- **Comparison.** Caps are compared on the published value, rounded half-even to 6 decimal places.
- **Equal values.** They get distinct ranks: the tiebreak is `subject_id` ascending, in byte order.
- **Result.** Ranks are dense, unique and form one total order. The order does not depend on member input order.

### Rows

| `row_status` | `rank` | `reason` |
|---|---|---|
| `ranked` | 1..n | null |
| `withheld` | null | One of: `stale-input`, `conflicting-sources`, `no-attributable-supply`, `unreconciled-representation`, `under-correction`, `licence-restricted`, `no-price`, `observed-zero`, `cap-not-computed`. |
| `excluded` | null | The inclusion-policy reason. |
| `tombstoned` | null | The lifecycle reason, for example `delisted`. |
| `pending` | null | Inclusion is pending. |

A rank exists only on a row whose cap status is `computed`. This is a schema CHECK. A withheld subject is never placed by estimate and never omitted.

### Lifecycle and freezing

Snapshots move through these states:
- `building` → `published`, `incomplete` or `failed`
- `published` → `superseded` or `restated`
- `superseded` → `restated`

Triggers enforce what can change:
- Rows can be inserted only while the header is `building`, and can never be updated or deleted.
- Headers can never be deleted.
- Once a header leaves `building`, only `status`, and `superseded_by` (which can be set once), may change.

`persistSnapshot` writes a snapshot:
- A complete crawl is published.
- An incomplete crawl is stored as `incomplete`, with its reason, and is never public.
- Rebuilding the same content is a `no-op`.
- Rebuilding different content over a frozen snapshot is `rejected-conflict`.

`restateSnapshot` writes a correction as a new revision. The revision sets `supersedes` and requires a restatement note (#158). The original keeps its rows and hash and is marked `restated`.

`currentSnapshot` returns the latest published snapshot time and its age:
- `fresh`, or `stale` when older than the caller's budget. The budget is set after the baseline measurement.
- `none-yet` when nothing has been published.

### Replay

```bash
node scripts/replay-rank-snapshot.mjs test/fixtures/rank-snapshot/archive-01.json
```

The script rebuilds the snapshot from its archived input and policy versions. It exits 0 when the hash matches. On a mismatch it prints each differing row by subject and exits 1.

### Not yet wired

These parts belong to other issues and are not connected yet:
- Input selection (#161), netting (#164), ingestion (#160/#162) and the inclusion evaluator (#153). The builder takes their outputs as declared member inputs.
- The scheduled job in `worker/index.js` (#109).
- The content-addressed immutable copy (#114).

## History

- Arithmetic 1.0.0: first version (#163).
- Rank snapshots: builder 1.0.0 and tie policy 1.0.0 (#165).
