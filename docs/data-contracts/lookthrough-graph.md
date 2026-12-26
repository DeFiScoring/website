# Reviewed economic look-through graph (#749, evidence G6)

- **Module:** `worker/lib/lookthrough-graph.js` (pure).
- **Tests:** `test/lookthrough-graph.mjs` (suite prints its count).
- **Fixture:** `test/fixtures/lookthrough-graph/portfolio.json`.
- **Contract version:** `1.0.0`.
- **Arithmetic:** exact decimal strings (`worker/lib/decimal.js`).

**Status: fixture only.** The portfolio, identities, amounts and mappings are invented. `synthetic-a` and `synthetic-b` are fixture labels, not reviewers. No review has taken place, and `review.status` is `not_reviewed`. The module connects to no chain, uses no RPC, and has no route, table or UI. Nothing here is a rating or a measured result.

**Reviewers:** use the [review pack](../validation/lookthrough-review/review-pack.md) and do not read this page first. It gives one possible answer.

## Why

#230's `lookThrough()` follows share edges between registry identities and conserves value along them. An accurate edge count can still hide a material exposure error:
- a wrapper counted next to its backing;
- a vault share that pays out more than it is marked at;
- two holders who both expect the same finite exit;
- a disputed mapping hidden inside a total.

This module checks a graph of **economic claims** against what is held, in four views, and blocks any mapping that does not conserve value.

## Revision

A revision is frozen at one common state (`effective_at`) and is known from `known_at`. It contains:

| Field | Meaning |
|---|---|
| `holdings[]` | `{ id, holder, asset_id, quantity, unit_value, kind: asset\|debt, collateral? }`. `unit_value` is the value of one unit at `effective_at`. |
| `unit_values{}` | The value of each identity at the same state. Conversions use it for their target. |
| `claims[]` | `{ id, from, to, kind, state, scenario?, rate?, share?, fee_rate?, decimals?, evidence, uncertainty? }` |
| `facilities[]` | `{ id, capacity, requests: [{ holding, quantity }] }`: a finite liquidity or redemption facility. |
| `dependencies[]` | `{ id, kind, of: [asset_id…] }`: oracle, bridge operator or administrator. |
| `review` | `{ status: not_reviewed\|single_review\|independent_review, reviewers }` |
| `supersedes` | The revision this one corrects. A correction is always a new revision. |

Claim kinds and states:
- **Value claims** (`backing`, `conversion`, `bridge`) move value from a held identity to what backs it.
- **Dependency claims** (`custody`, `oracle`, `bridge_operator`, `administrator`) never create or move an asset.
- **States:** `verified`, `scenario` (named), `disputed` and `masked`.

`validateRevision` refuses:
- non-canonical ids;
- numbers where decimal strings are required;
- a claim without evidence;
- a scenario claim without a name;
- a fee outside [0, 1);
- a share outside [0, 1];
- a cycle of value claims.

## Views

| View | Follows | Disputed or masked link |
|---|---|---|
| `direct` | nothing: each holding at its own identity | — |
| `verified` | `verified` value claims | explicit unresolved residual |
| `scenario` | `verified` plus `scenario` claims with the requested name | explicit residual unless the scenario covers it |
| `unresolved` | the verified view restricted to what is unresolved | listed |

**Conservation is exact in every view.** The test is `held = legs + unresolved`, with no value created. A conversion pays `in × rate − fee`, rounded toward zero to the claim's `decimals`. The fee and the rounding residual are legs of their own.

If the share is marked above what the conversion pays, the gap becomes an unresolved residual (`unexplained_at_common_state`). If a mapping pays out more than went in, it has created value, which means principal was duplicated. The view is then `usable: false` with `blocked_reason: conservation_failed`. `compareViews` reports it blocked and unscored, with the duplicated value.

**Shares.** When an asset has a followed claim beside a disputed or masked one to another target, the followed claim must state its `share`. Without it the split is unknown, and the whole amount is unresolved (`share_not_stated`). A followed claim with no `rate` leaves the amount unresolved too (`rate_not_stated`): it is not one to one. A chain is followed through nine claims; the value beyond that is unresolved (`depth_limit`).

**Facilities.** Requests are filled pro rata up to capacity, rounded toward zero at 12 places, so the total never exceeds capacity. The shortfall is reported.

**Dependencies.** A dependency's exposure is the value of every leg whose path passes through an asset it serves. For example, a vault administrator keeps its exposure after the share is looked through. The same value can count toward several dependencies; net assets never change because of it.

## Comparison

`compareViews(rev, expected, { scenario })` reports, for each view:
- the exposure-weighted error against the expected answers;
- the absolute error;
- duplicated value;
- missed dependencies (an expected dependency with zero exposure, for example after a masked bridge);
- unresolved value;
- whether a concentration alert decision reverses against the reference.

`compareMappings(a, b)` lists the links two mappings disagree on and each mapping's unresolved amount. It does not average or resolve the differences.

**Review status is recorded separately from fixture correctness.** A passing suite says the arithmetic matches the hand-computed expectations. It says nothing about whether the mapping is right; only a recorded `independent_review` can say that.

## Fixture results (rev_001, hand-computed)

| View | ast_eth | ast_usdc | unresolved | exposure-weighted error | alert (ast_usdc > 6.5%) |
|---|---|---|---|---|---|
| reference | 9000 | 671.2345 | 0 | — | alert |
| direct | 6000 | −500 | 0 | 0.862606 | reversed |
| verified | 9000 | 551.2345 | 120 (`clm_xrep:disputed`) | 0.012408 | reversed |
| scenario `assume_backed` | 9000 | 671.2345 | 0 | 0 | same |

Rev_002 corrects the disputed link and becomes known on 2026-12-03, after which the verified view matches the reference. A cutoff before 2026-12-03 still replays rev_001 byte for byte (same `graphHash`). The facility gets two requests of 80 against a capacity of 100: each receives 50, and the shortfall is 60.

## Not claimed

- **No topology score and no loss probability.** No output field is a score, probability or rate. A test scans every key.
- **No real identities.** Real registry identities (`ast_` ids from the asset registry) and real portfolio arithmetic replace the fixture once #517 and #230 supply them. The contract above is what they must meet.
- **Coordination.** #164, #191, #513, #521 and #522 are not blocking. Independent review of a real mapping needs two qualified reviewers. That is an owner item.
