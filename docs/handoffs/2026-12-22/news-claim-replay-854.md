# News claim replay and conflict review

[Issue #854](https://github.com/DeFiScoring/website/issues/854) · Base `9c3cfcd4` · [Replay runner](../../../scripts/replay-news-claims.mjs) · [Written answer key](../../../test/fixtures/news-replay/answer-key.json)

The replay uses invented reports about SYNUSD, shaped by the March 2023 USDC incident. The dates, publishers, values and evidence references below are synthetic. The runner uses the [#853](https://github.com/DeFiScoring/website/issues/853) source register to check the EU owner's display rights as of December 10, 2026. Each replay then selects what was known at its separate observation cutoff. A source removed in a scenario contributes no reports, correction links or average inputs. The correction workflow, independent reconstruction and live-case replay remain tracked in [#750](https://github.com/DeFiScoring/website/issues/750), [#803](https://github.com/DeFiScoring/website/issues/803) and [#826](https://github.com/DeFiScoring/website/issues/826).

## Conflict table excerpt

| Measure and source family | Report or common data origin | Synthetic reading | First observed, UTC | Replay treatment |
| --- | --- | --- | --- | --- |
| Reserve exposure, issuer claim | `r_disc_1`–`r_disc_5`, `orig_issuer_disclosure` | USD 3.3 billion | March 11, 03:21–03:25 | One known disclosure root and one underlying observation. |
| Instantaneous low, venue X | `r_voice_a`, `r_voice_b`, `venue_x_trades` | USD 0.87 | March 11, 04:00 and 04:30 | Two publishers repeat the same data. |
| Instantaneous low, venue X | `r_independent_low`, `own_venue_observer` | USD 0.89 | March 11, 04:00 | The two independent readings disagree on the same basis. The review keeps both readings and their evidence links. |
| Hourly opening price, venue X | `r_hourly`, then `r_hourly_fix`, `venue_x_ohlc` | USD 0.91, corrected to 0.92 | March 11, 04:40 and March 12, 08:00 | A separate measurement window. The earlier cutoff sees 0.91. The later cutoff sees 0.92 and names the superseded report. |
| Point-in-time contract oracle | `r_oracle`, `oracle_feed` | USD 1.00 | March 11, 05:00 | Kept in the oracle family. |
| Point-in-time recovery settlement | `r_settle`, `redemption_ledger` | USD 1.00 | March 13, 10:00 | Kept in the settlement family and absent from the earlier cutoff. |

Times in the excerpt are from the simulated 2026 calendar. The review output includes the exact measurement and first-observation timestamps, issuer or deployment, source family, venue, source and data origins, evidence links and supersession for each entry. Pair labels refer to report IDs. Use the origin groups for independence counts. Different windows, source families, times, venues, units and deployments stay side by side with the reason they cannot be averaged.

## Holdout results

| Inputs | Expected | Observed |
| --- | --- | --- |
| Quiet period, five copies and two publishers sharing trades | Zero pre-event reports, one disclosure root, and one observation for the two publishers. | Matched. Attempts to average the syndicated copies and repeated market data were refused. |
| Instantaneous low against hourly open, and a second independent low | Refuse the cross-window average. Preserve the comparable disagreement. | Matched. The two compatible independent lows can be averaged to 0.88 in isolation, and the review table retains both original values. |
| Withdrawal of `src_wire` | Keep the permitted oracle and market reading. The withdrawn hourly original and correction should be unavailable. | Matched. The runner refused the combination that named a withdrawn input. |
| Unknown time, impossible calendar date and uncertain lineage | Leave the undated reports unplaced and the blog visible as uncertain. | Matched. None of those three entries added an independent observation. |
| Early and late cutoffs, plus an unrelated correction | Preserve the earlier view, retire the hourly original only after its correction is observed, and leave an unrelated correction link unresolved. | Matched. The unrelated report stayed visible without retiring the original. |
| Proposed, voted, executed, scheduled activation and finalized | Expose each stage as known. Efficacy starts at activation and finality cannot make it earlier. | Matched in the holdout and the separate finality regression. |

The runner matched **15/15** cases with **0 erroneous combinations, 0 missed corrections, 0 independence errors and 0 look-ahead cases**. An injected faulty run flagged one bad average, one missed correction and one look-ahead case separately. The news suite passed 75/75 and the local Worker build passed. A temporary merge with [#1293](https://github.com/DeFiScoring/website/pull/1293) at `1b471a4a` passed 92/92 news checks and the same 15 holdout cases. The written key is fixed separately from the replay code and still needs independent human review.

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs scripts/replay-news-claims.mjs
```

The command emits the two conflict tables plus every expected and observed holdout outcome as JSON. This verification used local fixtures. Live publisher or chain provenance, actual USDC prices and production activation were outside the rehearsal.
