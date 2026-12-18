# Buyer, comprehension, pilot and economics studies (S1 #801, S5 #805, S6 #830, S7 #831)

These are pure gate calculations over synthetic, de-identified records. None of them recruits, contacts, offers, charges or changes pricing or the asset cohort.

## `scripts/validation/wtp-study.mjs` (#801)
- The protocol is frozen and hashed before recruitment. Contact and spending each need a dated owner authorization tied to that hash. Without contact authorization the study is `deferred`.
- Interviews under a changed protocol, incentives without spending authorization, and identifying notes are rejected. Individuals and organisations are counted separately; declined, incomplete and negative interviews are kept.
- The gate counts the first six eligible organisations in recruitment order. At least four must meet all four criteria; `unknown` never meets one. Fewer than six eligible organisations is `inconclusive`.
- `capabilityComparison` compares the Pro report, team workflow and machine feed on the same decision. Stated willingness, accepted scope, payment and renewal stay separate.
- `decide` returns deferred, narrow, stop or proceed. `researchSummary` replaces organisation names with O1, O2 and so on.

## `scripts/validation/mobile-study.mjs` (#805)
These are four separate studies and their results are never combined.
- Comprehension: 8 users from at least 4 organisations, with counterbalanced books. It needs at least 6 correct unaided completions and no critical error. A missing observation, uncovered probe or colour cue makes the run incomplete. A wrong direction, stale-as-current or false completeness stops it.
- Handoff: 4 pairs reconstruct all six items. A wrong client, lost correction, changed historical value or omitted restriction blocks distribution.
- Privacy: 6 participants from at least 3 organisations explain sample versus private data and the redaction preview.
- Accessibility: 2 accessibility reviewers and 2 users complete six tasks with a keyboard and assistive technology. A pass is a task result, never a compliance claim.
- `failureMap` requires a screen, severity, owner and retest for every failure.

## `scripts/validation/pilot-economics.mjs` (#830, #831)
- `preOnboarding` checks every promised input and output against the rights matrix and an independently reviewed boundary. A failure limits the pilot to synthetic data; with no live authorization the pilot is deferred.
- `startGate` needs at least 2 independent buyers accepting dated, priced scopes. Trials and positive reactions do not count. Acceptance is counted per qualified organisation that received an offer.
- `repeatUseGate` needs at least 2 teams with qualified reviews in at least 3 of 4 eligible weeks, each including a self-initiated review. Eligibility must be defined before observation. A no-change review needs evidence and a reason. Fewer than four eligible weeks is incomplete.
- `pilotOutcome` waits until issues are reconciled and excludes avoided-loss and leadership claims.
- `economics` separates setup and R&D from the seven recurring cost lines, applies allocation rules (usage, equal or direct) across the low, central and high scenarios, and reports cost per completed review and workspace contribution. A missing cost blocks margin claims; zero completions give a `null` unit cost.
- `continuationGate` (2 paid continuations with a sustainable scope), `apiGate` (4 qualified interviews, 2 independent teams on the same recurring job), `expansionGate` (2 teams and six readiness gates; unsupported chains excluded; cohort and pricing unchanged) and `comparisonGate` (4 frozen questions, 3 permitted products, unknown where inaccessible, no publishable claim) complete the module.
