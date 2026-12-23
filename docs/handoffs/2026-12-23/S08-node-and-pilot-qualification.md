# Node infrastructure and pilot qualification: S08 handoff

Session `DFS-20261223-S08`. Base `main` @ `266da9dd`. Claims: [branches 1 and 2](https://github.com/DeFiScoring/website/issues/200#issuecomment-7997776521), [branch 3](https://github.com/DeFiScoring/website/issues/200#issuecomment-7997970695).

**Result.** None of the 30 assigned issues can be closed yet. The code is on `main` or in the four PRs below; what is left needs the owner, or a prerequisite outside these issues. No network is admitted, and the pilot decision is unsigned: `not_yet_decidable`.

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
- **Session view, not a decision:** *narrow* to Ethereum fixtures and Sepolia test access fits the evidence. It spends nothing and D06 would produce the first real measurement.

## Owner decisions that unblock the most

Ids are from [`source-activation-packet.json`](../../decisions/source-activation-packet.json).

| Decision | Unblocks |
|---|---|
| D02, D03: adopt the strict policy; review the 25 decisions | #785, #712 |
| D04: dated hardware figures per node family | #785 |
| D05: set the 15 Gateway gates from the private worksheet | #786, then #787 |
| D06: approve a Sepolia test endpoint | #787, #788 |
| D07: approve a finality rule per chain | #208, #789 |
| D08: decide on receipts and proofs | #787, #790 |
| D09, D10: isolated environment, budget, dated USD/CHF rate | #792, #793 |
| D12: source and budget for a real cohort | #794 |
| D13: admit each Aave, Morpho, hub or pool deployment | #790, #795, #796 |

## Every assigned issue

"Partial" means the code exists and passes on fixtures, and the acceptance is not complete.

| Issue | Status | What is left, and who |
|---|---|---|
| #115 | Partial (epic) | Its child issues, and the owner's host packaging and key storage |
| #204 | Partial | Versioned writers for chains and providers, and the free-text column guard; coordinate the file on #200 |
| #206 | Dependency | Parity with a managed provider needs the #199 dataset |
| #207 | Dependency | Security review passes only when the privately reported finding is resolved |
| #208 | Owner | D07. Code in #1390 |
| #209 | Partial | Public staleness on the page (shared handlers and UI). Code in #1390 |
| #210 | Owner | Step-up freshness and routing-class decisions (#242); live wiring |
| #211 | Owner | Accept or change the proposed first non-EVM network; licence review (#195) |
| #212 | Dependency | Managed parity (#199); moving existing callers onto the profile |
| #213 | Dependency | The private finding; a Durable Object binding (#193) and route (#200). Code in #1390 |
| #214 | Owner | Real shadow thresholds after a baseline (#209); step-up decision. Code in #1390 |
| #215 | Partial | Each outcome is still partly decided by a test double until a real connector is bound |
| #257 | Dependency | The #202 prerequisites and a non-production environment |
| #258 | Owner | Routing approval and step-up decisions. Code in #1390 |
| #259 | Dependency | A bound connector to rehearse against. Code in #1390 |
| #712 | Owner (parent) | C1–C12 and #832 |
| #739 | Partial | Design is on `main`; its four acceptance boxes need a reviewer |
| #785 | Owner | D02–D04. Code in #1384 |
| #786 | Owner | D05, from the private worksheet |
| #787 | Owner | D05, D06, D08, then a live archive-depth run. Code in #1384 |
| #788 | Owner | D06, D09 for a live contiguous run; a migration slot for its tables. Code in #1384 |
| #789 | Owner | D07, D09. Code in #1384 |
| #790 | Owner | D13 and an approved snapshot of one real position. Code in #1386 |
| #791 | Owner | The same arithmetic at the admitted deployment. Code in #1386 |
| #792 | Owner | Licensed incident data and measured delivery times (D09) |
| #793 | Owner | D10, and usage for the 12 unstated meters |
| #794 | Owner | D12. Missing residual debt is already kept apart from zero on `main` |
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
- Full runner: 439 of 439 on `main` with #1384, #1386 (before its packet commit) and the #156 note repair.

## Next

1. After #1362 merges, update the four PRs from `main` and confirm `CI verdict` on each.
2. #1386 and S19's carry of #1325 both edit `tools/intel/finance/invariants.js` and `docs/intel/financial-invariants.md`. Whichever lands second keeps both sets.
3. #204: the chain and provider writers are the largest piece of engineering here that needs no owner decision.
4. `scripts/node-manifest-check.mjs` accepts unknown keys on a credential reference. Known secret shapes are caught; an arbitrary string is not. Close the key set.
