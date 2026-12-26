# Session 03 overnight handoff: reliability, nodes and the lending pilot (2026-12-25)

Session `DFS-20261225-S03O`. It continues the infrastructure and pilot handoff in DeFiScoring/website#1564 and is checked against `main` at `8bb446d2`. Synthetic data only. This session merged and deployed nothing, activated no source and spent nothing.

## New pull requests

| PR | Head | What it does | Merge after |
|---|---|---|---|
| #1655 | `2082c938` | One recovery fence, required at publication (#755) | nothing. Conflicts with #1601; its description has the resolution |
| #1660 | `f91e22c9` | A late response no longer replaces a newer correction (#162) | #1548, #1557, #1503, #1631 (all contained) |
| #1667 | `70d368e6` | Stored endpoint health and its admin section (#209); migration 0089 | the migration hold |
| #1668 | `ca6a873d` | Morpho model checked against the v1.0.0 contract (#795) | #1457, #1531, #1630, #1604 (all contained) |
| #1679 | `5d5cfb31` | Aave rules by contract version, 3.0 to 3.7 (#790) | the same four (all contained) |
| #1672 | `b91caa2b` | What each infrastructure topic still needs, and the owner decisions | nothing |
| #1676 | `8adb661c` | Replica controller and notices in a real Worker; nine defects fixed (#259, #214, #257) | #1591, #1594, #1632 (all contained) and the migration hold |

**A PR that contains others can merge in their place.** #1631 contains #1548 and #1557, and all of #1503 except its copy of #1596, which is on `main`. #1630 contains #1457 and #1531. #1632 contains #1591 and #1594.

**Migration hold.** Session 01 asked on #200 that nothing touching `migrations/` merges until it says the deploy is done. That covers #1591, #1592, #1594, #1632, #1667 and #1676. Slot 0087 is claimed by `DFS-20261225-S08B`, 0088 by `DFS-20261225-S02B` (#1665), and #1667 uses 0089. The next free slot is 0090.

## Conflicts and how to resolve them

| Pull requests | File | Resolution |
|---|---|---|
| #1577 and #1633 | `docs/data-contracts/evidence-types.md` | Keep #1633's `/api/nfts` row and #1577's `/api/score/{slug}` row |
| #1667 and #1591, #1594, #1632 or #1676 | `docs/contract-index.json` | Keep the entries from both |
| #1604 and #1630 | `aave-replay.js`, `cohort-study.js` | Already resolved in #1668 and #1679. The changelog note 790 of #1604 is renamed to 1604 there |

## Phase 1: ingestion, by requirement

Checked on #1660, which holds the whole chain, with local D1 and R2.

| Requirement | Result | Shown by |
|---|---|---|
| Atomic writes, replay without duplicates | Met | 42 storage calls in a run, each failing before and after it acts |
| Evidence stored before a value is published | Met | A response that can't be stored gives no row; every price and supply row has a manifest row |
| Accurate cost records | Met | The run counts the same requests and rows as the source and the database saw, backfill included |
| Bounded retries and explicit failures | Met | Budget per tick, back-off with a reason; a page that stays unavailable is a gap, never complete |
| Late and corrected data | Met, after #1660 | The published cutoff is an owner decision (E2 in #1672) |
| Conflicting sources | Met | Withheld as `conflicting-sources`, with no rank |
| The last complete cohort is kept | Met | A failed, empty or partial run doesn't replace it |

#194: every criterion is met in code. Close it when #1577 and #1633 are on `main` and both are verified there.

## Issues

| Issue | Now | Still needed |
|---|---|---|
| #115, #215 | Unchanged | The markers for stale data in the public response and page (outcome 4) |
| #209 | #1667 | The merge. The health probe is not scheduled, and nothing selects a route by health |
| #259 | #1676 | May a drained replica serve again without failback evidence? The decision card is in #1676. Decide before 0083 merges: two of the three options change it |
| #214, #257 | #1676 | Routes behind step-up, who gets notices, an environment outside production |
| #753 | On `main`, including missed runs on the admin page | Design frames |
| #755 | #1655 | The control record connected in an isolated environment, then a restore rehearsal |
| #789 | #1630 | Bounded reorganisation and saved finality are there; measured timings are not |
| #790 | #1679 | Which version a real pool runs; admission (D13) |
| #791 | Stored revision not shown on the report | No report shows a lending position until a source is admitted |
| #795 | #1668 | Admission of a market (D13); recorded data under a licence |
| #712, #832 | `not_yet_decidable` | An independent reviewer and a signature |

For every other assigned issue, the blocker is in the owner decision document in #1672. Most need a decision, a production resource or a recorded period of real runs. `node scripts/verification/operational-evidence.mjs` prints the infrastructure part of that list. Ethereum is a candidate only, 24 networks are blocked and none is admitted.

## Test results

| What was tested | Result |
|---|---|
| The seven pull requests above with #1577 and #1633, merged on `main` at `8bb446d2`: 597 suites, listed and deferred | 593 pass |
| #1667's browser suite, on its own branch | 41 of 41 |

After that run, #1667 moved its migration from slot 0088 to 0089; its seven related suites pass again.

The four that fail:
- `intel-model-validation`, `mcp-hosts` and `mcp-portfolio` also fail on `main`. #1418 and #1438 are listed as their fixes in #1564.
- `crypto-known-answers` fails one check, because the test machine has `@noble/hashes` 2.5.0 and the lockfile says 2.5.1.

Except for #1667's browser suite, the browser suites that CI runs as separate steps were not run on the combined tree. No single branch had a full run. GitHub's checks had not finished when this was written.

No result here comes from a live chain, a hosted Cloudflare environment or a real node.

## Next tasks

1. When the migration hold ends: #1632 or #1676, then #1667.
2. Close #194 after its two merges.
3. After the answer on #259, change the drain states and migration 0083 before it merges, or add a migration if it already has.
4. #215: show the stale marker in the public response and page.
5. Record one week of the health baseline and check it with the command from #1672.
