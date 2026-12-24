# Handoff: DFS-20261223-S04, asset registry and ranking

- **Base:** `main` @ `266da9dd8f7f40e12789d9467d19dccd45c75af8`. Claim: [#200 comment](https://github.com/DeFiScoring/website/issues/200#issuecomment-7997733449).
- **PRs:** [#1379](https://github.com/DeFiScoring/website/pull/1379) (cohort assembly, publication gate, decision packet) and [#1380](https://github.com/DeFiScoring/website/pull/1380) (dated lifecycle, lookups, filters, crosswalk coverage, rule links). Read their current head and CI there.
- **Publication stays refused.** The open decisions are in the [decision packet](../../validation/cohort-publication-decision-packet.md), referred to below as D1 to D12.
- Synthetic fixtures only. Nothing was deployed, and no setting, credential or production data was touched.

## Issues

"Done after #1380" means every acceptance item has evidence once that PR is on `main`; check it there before closing.

| Issue | State | What remains, and who |
|---|---|---|
| #149 identifiers | implemented | Two recorded approvals, data engineer and risk researcher (#705) |
| #150 schema | done after #1380 | The local wrangler run is `test/migration-ledger.mjs` (77/77). The old-Worker harness runs again with #1380 |
| #151 classes and facets | done after #1380 | #1380 adds the methodology link to the response |
| #152 lifecycle | done after #1380 | #1380 fixes the lifecycle shown for a past `as_of` |
| #153 inclusion | implemented | Recorded copy review; durable override audit (#117) |
| #154 crosswalk | partial | Coverage is served with #1380. The scheduled run is #109; stored listings need a licence decision (#114) |
| #156 subject types | implemented | Risk-research review |
| #157 directory API | partial | Recorded copy review; a freshness budget and KV hot reads (#114) |
| #158 corrections | partial | Steward sign-in (#117) |
| #159 catalogue mapping | partial | Cut-over of the legacy readers (#117) |
| #160 observations | implemented | Retention approval (#114). No table holds bridge escrow balances (slot to request on #200) |
| #161 source policy | partial | D1, D3 |
| #162 ingestion | partial | Cost of a real run; a live adapter needs a licence class (D1, D2) |
| #163 arithmetic | complete on `main` | None |
| #164 double counting | partial | #1380 links the rules. D5. Production legs need escrow storage |
| #165 snapshots | partial | D6, D10 (two tie rules). The scheduled builder is #109; immutable copy is #114 |
| #166 ranking API | partial | Recorded copy review. #1380 adds the class and chain filters |
| #167 coverage | partial | Values need a published snapshot; cap-weighted needs a licensed total (D4); copy review |
| #168 scenarios | partial | Runtime budget; the NFT scenarios wait on #172 |
| #169 first 25 | blocked | D1 to D4, D10 to D12 |
| #170 expansion to 100 | blocked | #169, then D4. #1380 adds the backing filter |
| #171 RWA cohorts | blocked | D7: "represented" boundary, NAV series, NAV age |
| #172 NFT cohort | blocked | D8 |
| #828 rank stability | implemented | D9 |
| #110, #111 epics | open | Their children, above |

## Tests

- #1379: `cohort-reconstruction` 103/103, `source-policy` 45/45, 14 of 14 mutants caught.
- #1380: `read-api-v1` 83/83, `read-api-v1-caps` 173/173, `crosswalk-store` 65/65, `corrections` 87/87, 7 of 7 mutants caught.
- All runner suites were run on each branch before the last small commits, whose affected suites were rerun. `browser-env`, `crypto-known-answers` and `risk-pro-prototype` fail in the session container on clean `main` as well.

## Found, not changed (other owners)

1. **`test/worker-schema-compat.mjs` (#82).** It crashed before checking anything, because it unpacked only `worker/` for old commits. With #1380 it runs: 64 of 68. The old Worker on the new schema passes everywhere. The new Worker on a schema without the later migrations fails for `/api/alerts/deliveries` and `/api/admin/audit` (500, missing columns) and returns a shorter `/api/account/export`. Either list these routes in `NEEDS_MIGRATION` or make them tolerate the older schema.
2. **`main` is red** from three release notes for #156. The fix is #1362; both PRs here carry its commit.
3. **`published-links`** (deferred): five dead links in other modules.

## Next tasks

1. Get #1379 and #1380 to green and merged. Then check #150, #151 and #152 on `main` and close them.
2. Session 03: runner line for `cohort-reconstruction`.
3. Request a migration slot for bridge escrow observations, once D5 is decided.
4. After D1 and D2: a shadow run through `readUniverse` and `assembleCohort`, to measure the baseline for D3 and D4.
