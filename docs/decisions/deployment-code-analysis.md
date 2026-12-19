# Decision package: deployment-level code analysis in the product (#510)

**Status:** decided 2026-12-19 by the designated owner (package proposed 2026-12-15). Nothing is run or purchased by this record.

**Decision:** option 2, evidence-only use, with option 1's public statement kept. Findings produced by others are recorded as evidence items with scope, tool version and limitations; the platform runs no analyser. This matches what the product already says and needs no compute, no tool licence review and no new liability. `test/facts.mjs` checks that no published page claims the platform runs an analyser.

## Current position (repository at this record)

- [`methodology.md`](../../methodology.md) states that the protocol score "does not perform static analysis of contract logic".
- The one code-reading feature is a language-model review (#181); its output does not feed the score.
- #188 and #181 list static analysis as out of scope.

That is option 1 in practice, never recorded as a decision.

## Options

| Option | What it means | Needs | Fits M0–M2? |
| :--- | :--- | :--- | :--- |
| 1. No code analysis | Ratings come from dated control, audit and loss-event evidence only, and the product says so | Nothing | Yes |
| 2. Evidence-only use | Findings produced by others (auditors, protocol teams) are recorded as evidence items with scope, tool version and limitations; nothing is run by the platform | The control and audit evidence contract (#506), which proceeds under every option | Yes |
| 3. Bounded own runs | One open-source analyser on a fixed, published set of verified contracts, as a non-scoring signal with triage and false-positive tracking | A #202 register row (outside compute, see [`outside-compute.md`](../architecture/outside-compute.md)), a licence review, a private trial measuring triage cost and precision; M3 at the earliest | No |
| 4. Full layered programme | Fuzzing, invariants and formal methods | Option 3 run first with measured precision | No |

## Evidence considered

| Evidence | Status |
| :--- | :--- |
| Demand: do prospective users ask for code findings, or for control and audit evidence? | Not obtained. Owner's customer conversations. |
| Legal review of publishing findings about third-party contracts, including responsible disclosure | Not obtained. |
| Triage cost and false-positive rate on a private trial | Not measured. Required only if option 3 is considered. |
| Tool licence and maintenance | Owner's primary-source table on #510 (retrieved 2026-12-14). Slither, Echidna and Halmos are AGPL-3.0, which has obligations if offered to users over a network; Mythril and Halmos have had no release or commit for over a year. Licences were re-read from the repositories; release dates are as reported. |
| Compute cost | No register row approved; `outside-cpu-batch-compute` is undecided (#528). |

## Consequences per option

- **Options 1–2:** no M0–M2 issue depends on running an analyser. Public copy keeps the methodology sentence above; a claims check should assert that no page claims code analysis (follow-up once decided).
- **Options 3–4:** the #202 row is approved before any work is scheduled, and any precision or coverage target is set after baseline measurement.
- **All options:** no finding about a live third-party deployment is discussed in a public issue (#127).

## Revisit condition

Reopen when either holds: recorded user demand for code-level findings, or a licensed, maintained analyser with a measured false-positive rate on a private trial.
