# Decision card: regulatory perimeter, target jurisdictions and customer types (#544)

**State:** decided on 2026-12-26: option A, control facts only. Legal review has **not been commissioned**.
**Deciding role:** the designated owner. Legal advice and jurisdiction analysis stay private.
**Prepared:** 2026-12-15, S10, from main `4f50091a`.
**Related:** #128 and #129 (RWA legal module), #151, #188 and #190 (control facets), #540 (claims lint), #545 (naming; it carries the statutory texts the owner collected on 2026-12-14), #202.

This card is not legal advice. It makes no finding that any regime applies.

## Options

| Option | What is published | Revisit trigger (owner sets) |
|---|---|---|
| A. No regulatory content | Control facts only, with no reference to any regime | e.g. the first paid customer in a named jurisdiction |
| B. Research only | Nothing. An internal note on which regimes matter for the chosen customer types and jurisdictions | e.g. a customer request for a mapping |
| C. Published control mapping | After legal review, selected control facets are shown beside the question a regime raises, worded "evidence relevant to", with sources and dates | Legal review received; a follow-up issue under #113 defines the mapping first |

## Inputs to record
- **Target customer types:** not decided. The segment list in #542 is research candidates only.
- **Target jurisdictions:** not decided.
- **Legal review:** not commissioned. Any spend is an owner decision; no adviser, price or date is asserted in public.
- **Sanctions-screening product:** stays Planned until its list source, freshness and limits are documented. The OFAC seed and KV overlay are tested (`sanctions` suite), but this card makes no product claim about them.

## Regimes the reports name: research candidates, none asserted to apply
- United States: FCRA definitions of "credit score" and "consumer report" (15 U.S.C. 1681g(f)(2)(A), 1681a(d)).
- European Union:
  - AI Act Annex III 5(b): creditworthiness and credit-scoring AI is listed as high-risk;
  - Consumer Credit Directive 2023/2225, Arts. 18–19;
  - MiCA, for stablecoin and crypto-asset disclosures.
- United Kingdom: RAO articles 89A and 89B (credit information and credit references).
- Supervisory model-risk guidance, used descriptively only (for example the model-governance vocabulary in the model cards).

## Rules under every option
- No compliance score, grade, or "registered / not registered" determination is published.
- No statement says the platform or a rated subject is compliant, approved or certified. The #540 claims lint enforces this, and `test/class-gate.mjs` already bans "compliant", "certified" and "certify" in model cards.
- No published page presents a control facet as a compliance determination. This follows the #128 acceptance, which is referenced here, not duplicated.
- Processors for any later outside compute are reviewed with the #202 register entry that introduces them.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Option | A. The site mentions no regulatory regime; it states control facts only |
| Date | 2026-12-26 ([record](https://github.com/DeFiScoring/website/issues/200)) |
| Customer types and jurisdictions (or "not decided") | **Not stated** with the answer |
| Legal review: not commissioned / commissioned / received | Not commissioned |
| Revisit trigger | **Not stated.** Proposed: the first paid customer in a named jurisdiction |
| Follow-up issue (option C) | Not needed under option A |

The RWA pages follow this since 2026-12-27: `/dashboard/legal-compliance/` shows where an issuer is registered, its identity checks and its transfer restrictions, without a regime, score or trend, and `test/rwa-dossier-modules.mjs` keeps regimes out. Two other places name one and are left for the owner: the privacy page (a reader's rights) and the pricing page (the name of a planned sanctions list product).
