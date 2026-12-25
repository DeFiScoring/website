# Inclusion policy

**Version 1.0.0. Effective 2026-12-01.**
Published at `/methodology/inclusion-policy/` from `policies/inclusion.md`, which the API links; `test/inclusion.mjs` keeps the two in step.
Code: `worker/lib/inclusion.js` (`POLICY_V1`). Storage: `migrations/0024_inclusion_decisions.sql`. Issue #153.

This policy says which subjects (assets, NFT collections, deployments) are
**catalogued**, which are **eligible for a capitalization rank**, and which are
**eligible for a risk rating**. Every criterion is a test on recorded evidence:
- whether the identity is resolved;
- whether a class is assigned;
- how many independent sources there are;
- whether the supply can be attributed;
- how old the data is.

None of the criteria is an editorial judgement.

Inclusion is not an endorsement. It is not investment, legal or suitability
advice, and it gives no guarantee about any asset. Exclusion is not an
accusation. It records only that the evidence the policy asks for was not
there, or that the subject is a second representation of something already
listed.

## Decisions

Each catalogued subject has exactly one current decision. Decisions are
dated, carry the policy version that produced them, and are never edited. A
new decision supersedes the old one, and the old one stays readable for the
time it was in force.

| Decision | Meaning | Shown in the queue |
|---|---|---|
| `pending` | Catalogued but not yet evaluated. A catalogued subject with no decision row counts as pending. | no |
| `included` | Eligible for ranking. Eligible for a risk rating when the risk criterion below is also met. | no |
| `unranked` | Discoverable, but the rank is withheld. The reason is shown. | yes |
| `excluded` | Not a distinct, identifiable subject. It is left out of ranks and listed in the queue. | yes |

**Under review** is a marker that can sit on any of the four decisions while a
correction is open (#158). It is not a fifth decision, and it does not change
the counts.

The counts always reconcile to the universe denominator used by rank
snapshots (#165): included + unranked + excluded + pending = catalogued.

## Criteria (version 1.0.0)

The policy applies these tests in order.

1. **Catalogued.** The subject's identity is resolved. An `unresolved` or
   `ambiguous` identity means the subject is excluded with
   `identity-unresolved`.
2. **Impersonation.** A subject is excluded with
   `ticker-clone-impersonation` only when two conditions hold together:
   - it shows an impersonation signal;
   - it has fewer than 1 corroborating independent source.

   A signal alone excludes nothing. A token whose ticker equals a chain's
   native ticker, but whose identity is resolved and corroborated, is
   included. The public policy does not inherit the wallet dashboard's spam
   filter.

   The policy looks for these signals:
   - **Native-ticker collision.** The ticker is one of ETH, BTC, BNB, MATIC,
     POL, AVAX, FTM, SOL, TRX, ARB, OP, CELO, GNO, XDAI, GLMR, MOVR, KAVA,
     CRO or METIS, on a token that is not that chain's native asset.
   - **Lure marker.** The symbol or name contains one of `://`, `www.`,
     `.com`, `.io`, `.org`, `.xyz`, `.net`, `claim`, `visit`, `airdrop`,
     `reward`, `voucher` or `redeem`.
   - **Registered-ticker collision.** The ticker belongs to a different
     registered asset (#155).
3. **Duplicates.** A second representation of a subject already in the
   registry is excluded with `duplicate-representation`. The canonical
   subject keeps its own decision (#164).
4. **Ranking.** A subject that passes the tests above is `unranked` if any
   of the following is true. Every applicable reason is recorded.
   - No class is assigned (#151), or it is `unclassified`: `class-unassigned`.
   - Its class is not in the #151 vocabulary: `class-unsupported`.
   - It has fewer than 2 independent sources: `insufficient-independent-sources`.
   - Its supply is not independently attributable: `supply-not-attributable`.
   - Its newest data is older than 48 hours, or it has no dated data: `stale-data`.
   - A licence restricts publication of a required input (#114, #195): `licensing-restriction`.
5. **Risk rating.** The subject must be `included` and have at least 2
   independent sources.

## Reason codes

Codes are added over time and are never renamed.

| Code | Decision | Meaning |
|---|---|---|
| `identity-unresolved` | excluded | The identity is not resolved to one canonical subject. |
| `ticker-clone-impersonation` | excluded | The subject shows an impersonation signal and has no corroborating source. |
| `duplicate-representation` | excluded | The subject is another representation of a listed subject. |
| `class-unassigned` | unranked | No class has been assigned yet. |
| `class-unsupported` | unranked | The assigned class is not one of the #151 classes, so it cannot be ranked or rated as one. |
| `insufficient-independent-sources` | unranked | The subject has fewer independent sources than the policy requires. |
| `supply-not-attributable` | unranked | No supply figure can be attributed to the subject itself. |
| `stale-data` | unranked | The newest observation is older than the age limit. |
| `licensing-restriction` | unranked | A licence restricts publication of a required input. |
| `not-evaluated` | pending | The subject has not been evaluated yet. |
| `steward-decision` | any but included | A steward override is in force (see below). |

## Steward overrides

A steward override records the actor, a reason and an expiry date. Audit
durability follows #117. While an override is in force, scheduled
re-evaluation does not replace it. After it expires, the next evaluation
applies the policy again.

## Policy changes

A new policy version is published with a later effective date. Decisions are
re-evaluated from that date onward and recorded as new rows. Earlier decisions
stay readable, and published rank snapshots are never rewritten.

## Changelog

- 1.0.0 (2026-12-01): first published version. Corrected before it was first
  served: a class outside the #151 vocabulary had been treated as assigned.
  It is now `unranked` with the new code `class-unsupported`.

## How the evidence is read (for maintainers)

`runInclusionEvaluation()` (`worker/handlers/evaluate-inclusion.js`) evaluates every catalogued fungible asset from stored rows and records a decision only where it changed. It is off (`INCLUSION_JOB_ENABLED`) and calls no provider.

| Fact | Read from |
|---|---|
| Identity | `ambiguous` when an open mapping conflict names the asset (#154), `resolved` when it has a published deployment, else `unresolved` |
| Independent sources | Distinct independence groups among registered sources that reported a price. Age is judged separately, so an outage never makes a real asset look like a clone |
| Attributable supply | A supply from a registered source, of any definition except maximum supply |
| Age of the data | The newest price or supply |
| Duplicate | Exactly one evidenced, undisputed `wraps`, `receipt_of` or `bridged_from` record names the original (#164) |
| Licence | Every source of the price, or every source of the supply, has a licence class that may not be published (#161) |
| Under review | An open correction that disputes the record (#158) |

- Without a source register the job does nothing, so a missing register never makes an asset look unsourced. An input that cannot be read stops the run for the same reason.
- NFT collections are not evaluated yet. They stay `pending` (#172).
