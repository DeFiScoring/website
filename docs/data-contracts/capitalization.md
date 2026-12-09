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

## History

- Arithmetic 1.0.0: first version (#163).
