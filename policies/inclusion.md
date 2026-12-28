---
layout: default
title: Inclusion policy
permalink: /methodology/inclusion-policy/
description: Which assets and collections are catalogued, ranked by capitalization, or eligible for a risk rating, and why a subject is unranked or excluded.
noindex: true
sitemap: false
toc: true
crumb: Inclusion policy
crumb_parent: { title: Methodology, url: /methodology/ }
---
{%- comment -%}
  Published copy of the inclusion policy (#153). The API links here
  (POLICY_URL in worker/lib/inclusion.js); the permalink keeps that link
  stable. The full text and changelog are docs/methodology/inclusion-policy.md;
  test/inclusion.mjs checks that this page names the same version, effective
  date, decisions and reason codes as the code.
{%- endcomment -%}
<div class="legal-page" markdown="1">

# Inclusion policy

**Version 1.0.0. Effective 2026-12-01.** Part of the [methodology](/methodology/#inclusion).

This policy says which subjects (assets, NFT collections and deployments) are **catalogued**, which are **eligible for a capitalization rank**, and which are **eligible for a risk rating**. Every criterion is a test on recorded evidence. None is an editorial judgement.

Inclusion is not an endorsement, and it is not investment, legal or suitability advice. Exclusion is not an accusation: it records only that the evidence the policy asks for was not there, or that the subject is a second representation of one already listed.

Where these decisions appear on the research pages today, they are computed on demo data, not on a live universe.

## Decisions

Each catalogued subject has exactly one current decision.

| Decision | Meaning | In the queue |
|---|---|---|
| `pending` | Catalogued, not yet evaluated. A catalogued subject with no decision counts as pending. | no |
| `included` | Eligible for a capitalization rank. | no |
| `unranked` | Listed, but the rank is withheld. The reason is shown. | yes |
| `excluded` | Not a distinct, identifiable subject. Left out of ranks and listed in the queue. | yes |

## Criteria, in order

1. **Catalogued.** The identity resolves to one canonical subject. Otherwise: excluded, `identity-unresolved`.
2. **Impersonation.** Excluded with `ticker-clone-impersonation` only when the subject shows an impersonation signal (a chain's native ticker on a token that is not that native asset, a link-like or "claim" marker in its name, or another registered asset's ticker) **and** has no corroborating independent source. A signal alone excludes nothing.
3. **Duplicates.** A second representation of a listed subject is excluded with `duplicate-representation`. The canonical subject keeps its own decision.
4. **Ranking.** A subject that passes the tests above is `unranked`, with every reason that applies, when:
   - no class is assigned: `class-unassigned`;
   - its class is outside the [classification vocabulary](/methodology/#classification): `class-unsupported`;
   - it has fewer than 2 independent sources: `insufficient-independent-sources`;
   - its supply cannot be attributed to it: `supply-not-attributable`;
   - its newest data is older than 48 hours, or undated: `stale-data`;
   - a licence restricts publication of a required input: `licensing-restriction`.
5. **Risk rating.** The subject is `included` and has at least 2 independent sources.

A subject not yet evaluated carries `not-evaluated`. A steward override carries `steward-decision`; it records the actor, the reason and an expiry, and after it expires the policy applies again. Until the policy has been applied, the subject is `pending` with `not-evaluated`: it is not ranked, and it is not shown as decided. Renewing an override, or changing its reason or expiry, is a new decision.

## Changes

A new version is published with a later effective date. Decisions are re-evaluated from that date and recorded as new rows; earlier decisions stay readable, and published rank snapshots are never rewritten.

### Changelog

- **1.0.0** (2026-12-01): first published version.

</div>
