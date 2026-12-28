# Review packet for the study register, 2026-12-27

For #821, #118 and #249. The register is [`validation/evidence-register/register.json`](../../validation/evidence-register/register.json). Its rules are in [risk-evidence-register.md](../data-contracts/risk-evidence-register.md).

## Second check of the study mapping

The mapping was read again from the text of every issue, with a new parser that uses neither the map nor its generator.

| Checked | Result |
| --- | --- |
| Studies with a lead issue | 141. The issue text or the #715 table supports all 141. |
| Studies without one | 52, the same 52 that the register lists |
| Citations missing from the register | None. #804 names "PG-A01 to PG-A12"; those are its test cases, not studies A01 to A12. |
| Wrong links | None |

Two kinds of lead are weaker than the rest:

- **A00 to A07 and A09 to A17 (17 studies)** point to #821, which is the register itself. No issue implements one of them on its own. Each needs its own issue or a reasoned deferral.
- **R11, R17, R20 and R22 to R25 (7 studies)** come from their place in a list in #715, not from an issue that names them alone.

An agent made this check. It is not the confirmation by a person that #821 asks for.

## What the studies still lack

| Missing | Studies |
| --- | --- |
| A named reviewer | All 193 |
| A dataset of real observations with a cutoff | All 193 |
| A result that someone else can reproduce | 186 have no result. DS-37 to DS-40 and DS-90 to DS-92 have a result on synthetic fixtures only. |

The seven were run again on `main` at `79c4a56f`: `risk-scan-scope` 15, `risk-wallet-completeness` 27 and `risk-performance-ledger` 55, all passing. Their register rows name an old branch instead of a commit, so a reviewer must record the commit they use.

## Packet 1: choose the lead issue for 52 studies

Needs a person who can read the studies. They did not write the map. About seven decisions settle most rows, because the studies come in groups.

| Studies | Choose from |
| --- | --- |
| R06 | #750, #752 |
| R07 | #744, #745, #751, #752, or one of #809 to #820 |
| R12, DS-13 to DS-17, DS-19, DS-20 | One of #785 to #796 |
| DS-01 to DS-12, DS-21 to DS-36 | #105, #547, #712, #801, #825, #826, #830 |
| DS-41 to DS-52 | #745, #750, #760, #812, #824 |
| DS-89 | #767, #768, #784 |
| OPS-EX-06 | One of #753 to #759 |

For each study, record the lead issue, or "deferred" with the reason. Then confirm the 141 proposed leads, or correct them. The register page shows the entry to add.

## Packet 2: experiments that can be bounded now

None has run on real data. Each states when to stop, so that a weak result is recorded and not extended until it looks good.

| # | Question | Ready | Missing | Stop and record when |
| --- | --- | --- | --- | --- |
| 1 | Are the 18 rating cut-offs in [the stability study](risk/X4-824-rating-stability.md) acceptable? (#824) | List, 72 frozen cases, harness | One reviewer who wrote neither the models nor the study | Each of the 18 is accepted with a reason, sent back, or withheld |
| 2 | Do two people label the same loan outcomes the same way? (#249, #748) | [Blind sample and ledger](outcome-cohort.md) | Two qualified reviewers, and loan records with publication rights | The frozen sample is labelled once. Disagreements go to a third person. No labels are changed after the predictions are seen. |
| 3 | Does the loan model order bad outcomes better than simple baselines? (#251, #772) | [Paired comparison](../models/baseline-comparison.md) | The labelled cohort from 2 and approved minimum counts | The registered cohort ends. Below the minimum count, the answer is "insufficient". |
| 4 | Would a person reach the same decision from the information known at the time? (#826) | [Replay and manifest](risk/X6-826-as-known-replay.md) | Admitted source material and one reviewer | Each case is recreated once, and every difference is listed |

Experiment 1 needs no data and no spending, so it can start first.

**Size of experiment 3.** An event rate near 5% known to within 2 points, with 95% confidence, takes about 457 independent loans. Loans hit by one shared shock count as one. This is arithmetic for planning. It is not an approved minimum.

## What the reviewer records

- their role, and that they did not write the model, its parameters or the study; never a name;
- the commit, the command and the dataset version;
- expected and observed results, with failures;
- what they did not look at;
- one conclusion: supported, not supported, or insufficient.

Until such a record exists, no study permits a public claim.
