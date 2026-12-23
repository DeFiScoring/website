# Node infrastructure and pilot qualification: S08 handoff

Session `DFS-20261223-S08`. Base `main` @ `266da9dd`. Claims: [branches 1 and 2](https://github.com/DeFiScoring/website/issues/200#issuecomment-7997776521), [branch 3](https://github.com/DeFiScoring/website/issues/200#issuecomment-7997970695).

**Result.** Two of the 30 assigned issues are complete on `main` (#204, #210) and four more are complete once the pull requests below merge (#214, #257, #258, #259). The other 24 need the owner, or something outside these issues. No network is admitted, and the pilot decision is unsigned: `not_yet_decidable`.

Everything here ran on synthetic fixtures. No node, provider, Gateway or paid service was contacted, and nothing was deployed or enrolled.

## Pull requests

| PR | Issues | Content |
|---|---|---|
| [#1384](https://github.com/DeFiScoring/website/pull/1384) | #785, #787, #788, #789 | Admission, strict reads, ingest outbox and fork recovery refuse inputs that used to pass |
| [#1386](https://github.com/DeFiScoring/website/pull/1386) | #790, #791, #795, #832 | Independent check of the lending position; stricter replay, position and Morpho inputs; packet cites the check |
| [#1390](https://github.com/DeFiScoring/website/pull/1390) | #208, #209, #213, #214, #258, #259 | Reorg returns, leases, races, health lag, shadow evidence, future revocation times |
| [#1396](https://github.com/DeFiScoring/website/pull/1396) | #785, #793, #832 | Per-network record, unstated cost usage, this handoff |

`main` fails its changelog check because of three #156 notes. [#1362](https://github.com/DeFiScoring/website/pull/1362) repairs them. Until it merges, these PRs show the same failure.

## Decision packet for #832

- **Packet:** [`ethereum-pilot-decision.json`](../../decisions/ethereum-pilot-decision.json). Unsigned. Seven acceptance lines have fixture evidence, one (A8, buyers) is blocked, none is measured, and no line has a reviewer.
- **Networks:** [`network-qualification.md`](../../decisions/network-qualification.md). 0 admitted, Ethereum candidate-only, 24 blocked.
- **What a reviewer can sign today:** *stop* or *narrow*. The checker refuses *go* while any line is fixture-only, blocked or not independently verified.
- **Owner direction, 2026-12-23, not a signature:** *narrow* to Ethereum fixtures and Sepolia test access fits the evidence. It spends nothing and D06, now approved, would produce the first real measurement.

## Owner decisions

Ten were answered on 2026-12-23; see [the packet](../../decisions/source-activation-packet.md). None of them admits a network or starts a live read. Left for the owner:

| Decision | Unblocks |
|---|---|
| D05: set the 15 Gateway gates from the private worksheet | #786, then #787 |
| D06, approved: create the Sepolia endpoint and store its credential as an environment secret, once the `test_access` gate passes | #787, #788 |
| D07: a finality rule for each other chain, deferred until that chain has an approved data source | #208, #789 |
| D10: a USD/CHF rate, only if the zero ceiling is raised; reports stay in USD | #793 |
| D09, approved in principle: provision the isolated environment without paid usage | #792 |

D12 and D13 keep #790, #794, #795 and #796 on synthetic data, so those issues stay open.

## Every assigned issue

"Partial" means the code exists and passes on fixtures, and the acceptance is not complete.

| Issue | Status | What is left, and who |
|---|---|---|
| #115 | Partial (epic) | Its child issues, and the owner's host packaging and key storage |
| #204 | **Complete on `main`** | Nothing. All eight acceptance lines pass (`provider-registry`); closed with evidence |
| #206 | Dependency | One line: parity with a managed-provider adapter, which does not exist yet and needs the #199 replay format |
| #207 | Dependency | Security review passes only when the privately reported finding is resolved |
| #208 | Owner | One line: an approved policy row for each active chain. Ethereum's rule is approved (D07); its row and every other chain are left. Code in #1390 |
| #209 | Dependency | One line: the stale notice in the API response and rendered page. The envelope exists (`withFreshness` in `worker/lib/chain/health.js`), but no public handler reads through the node pipeline, so there is no response to carry it. Needs the first such route, after #1400 moves the handlers. Code in #1390 |
| #210 | **Complete on `main`** | Nothing in the issue. All eight acceptance lines pass (`chain-credentials` 129/129, `SECRETS.md`); closed with evidence. Production references stay an owner action (#202) |
| #211 | Owner | Accept or change the proposed first non-EVM network; licence review (#195) |
| #212 | Dependency | One line: parity with the managed-provider adapter (#199) |
| #213 | Dependency | The private finding; a Durable Object binding (#193) and route (#200). Code in #1390 |
| #214 | Complete when #1390 merges | All nine acceptance lines pass there, the recorded rehearsal included |
| #215 | Partial | Managed adapter (#199), so outcomes still count as not applicable; making the suite a required check is the owner's |
| #257 | Complete when #1396 merges | Its acceptance passes there; the last gap was an unknown field on a credential reference |
| #258 | Complete when #1390 merges | Its acceptance passes there. Publishing is checked for role and step-up in `routingAdmin` |
| #259 | Complete when #1390 merges | Its acceptance passes there on the offline two-connector, two-site timelines |
| #712 | Owner (parent) | C1–C12 and #832 |
| #739 | Partial | Design is on `main`; its four acceptance boxes need a reviewer |
| #785 | Merge, then verify | D02, D03 and D04 are recorded in #1457. Code in #1384 |
| #786 | Owner | D05, from the private worksheet |
| #787 | Owner | D05 and the Sepolia endpoint (D06 approved), then a live archive-depth run. D07 and D08 are recorded. Code in #1384 |
| #788 | Owner | D06, D09 for a live contiguous run; a migration slot for its tables. Code in #1384 |
| #789 | Owner | D07, D09. Code in #1384 |
| #790 | Owner | D13 and an approved snapshot of one real position. Code in #1386 |
| #791 | Owner | The same arithmetic at the admitted deployment. Code in #1386 |
| #792 | Owner | Licensed incident data and measured delivery times (D09) |
| #793 | Owner | An RPC price, and usage for the 12 unstated meters. The ceiling is zero (D10) |
| #794 | Owner | A real cohort run; D12 keeps it synthetic for now. Missing residual debt is already kept apart from zero on `main` |
| #795 | Owner | D13 for one Morpho market and vault. Code in #1386 |
| #796 | Owner | D13 for each hub, spoke or pool |
| #832 | Owner | A named reviewer signs go, narrow or stop |

## Feasibility and cost

- **Historical cohort (#794):** the 180-day study runs on synthetic data only. A real run is refused without a cleared source and budget.
- **Pinned archival reads (#787):** on the fixture, a 128-block look-back is served and 129 is refused as incomplete history. No real depth is known, and that depth decides whether the cohort is feasible.
- **36 months (#793):** known costs on synthetic usage at the dated list prices, in USD:

| Profile | Known part, before credits |
|---|---|
| development | 180.00 |
| initial | 479.45 |
| medium | 2,236.73 |
| high | 10,944.82 |

These are lower bounds, not estimates. RPC calls have no price, and 12 of 21 meters, storage, CPU and logs among them, have no stated usage. The model used to count those 12 as zero without naming them.

## Verification

- 41 of 41 guards in the first two PRs, and 37 of 37 in the third, make a test fail when removed.
- Lending: 254 manifests agree between the modules and an independent Python reconstruction.
- Full runner: 439 of 439 on `main` with #1384, #1386, #1390, #1396 and the #156 note repair. Only this handoff changed afterwards.

## Next

1. After #1362 merges, update the four PRs from `main` and confirm `CI verdict` on each.
2. #1386 and S19's carry of #1325 both edit `tools/intel/finance/invariants.js` and `docs/intel/financial-invariants.md`. Whichever lands second keeps both sets.
3. After #1390 and #1396 merge, re-run their suites on `main`, then close #214, #257, #258 and #259 with that evidence.
4. #209: once a public route serves data from the checkpoint store, wrap its response with `withFreshness` and test the notice on the page at desktop and 390 px. No such route exists yet, and one needs an admitted network (D02 to D09) and a place in `worker/index.js`, which #1400 is moving.
