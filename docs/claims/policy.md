# Claims policy (#540)

Status: **draft for owner approval**. Prepared by S15 on 2026-12-14. Enforced by `test/claims.mjs` through `scripts/claims-lint.mjs` against [`register.json`](register.json).

## Rule

A claim-class phrase may appear in published output only when a current row in the register covers it. The row gives the phrase, the class, the allowed surfaces and an evidence link (a test, a measurement, a decision record or a disclosure), and its review date must not have passed. Wording that still needs work may stay under an **exception** row, which has a reason, an owning issue and an expiry. When the exception expires, the lint fails.

If there is no evidence record, the claim is not used. A claim is never softened in place of evidence.

## Classes and the evidence each needs

| Class | Examples | Evidence required before use |
|---|---|---|
| `immediacy` | real-time, live data/prices/feeds, instant(ly) | A published latency and cadence measurement (#254) beside the phrase. A coverage label ("N% live data") is registered as a status label, not a speed claim |
| `probability` | probability of loss/default/liquidation | Not used. Scores are not probabilities (#178, #249) |
| `credit_rating` | FICO, credit rating, creditworthy | Not used as a comparison. A negation ("not a creditworthiness guarantee") is a registered disclosure. The name "credit score" stays (#545, decided 2026-12-26) |
| `lending_use` | underwriting, lenders pricing risk, credit decisions, loan approval | Not used until outcomes are validated (#545, decided 2026-12-26; #248, #249). A sentence that says the score is not for such a decision is fine |
| `ai_quality` | AI-powered, AI-driven, AI-verified | Not used as a quality claim. Published scores are rule-based (#101, #181) |
| `grade_audit` | institutional-grade, bank-grade, audited | Third-party audit records with the report linked; never a claim that this service is audited |
| `compliance` | compliant, compliance grade/score, regulator-approved | Not used about the platform or a rated subject (#544). Control facets are evidence, never a compliance score |
| `coverage` | supports all chains, complete coverage | A coverage inventory row (`docs/coverage-inventory.json`) |
| `customer_count` | N customers / users / teams | A dated, owner-attested count |
| `uptime` | uptime, or an availability percentage | Attainment published by #254 |
| `certification` | SOC 2, ISO 27001, certified, penetration-tested | Not claimed for this service. A third party's report named as a source is a registered disclosure |

## Scope of the lint

The lint walks the **built site** (`scripts/build-site.mjs` output), so it checks what is actually published. That covers every page, layouts and `_data` after rendering, `<meta>` keywords and descriptions, JSON-LD blocks, `feed.xml`, and every non-admin script and data file under `assets/`. The file list is derived from the build output (207 files at `df2de95`), never fixed by hand. Admin pages and admin scripts are excluded (#540: "non-admin scripts").

Customer-facing scripts that are not site files (sales or demo scripts, e-mail templates) do not exist in the repository at `df2de95`. If any is added, it goes under a published path or into the lint's input.

## Rules that are not lint rules

- **Experiment rule.** Copy tests may vary only the headline, the call to action and the page order. They never vary risk disclosures, data-status labels or how a rating is presented. No tooling is added for this.
- **Statistics rule.** A public figure states its source, its as-of time and its caveat, or it is not published.
- **Copy ownership.** This register does not edit copy. Rewording goes through the owning session: S11 for home and navigation copy, #128/#129 for RWA pages. Each exception row names the change it is waiting for.

## Current register (2026-12-14)

Counts of 2026-12-14; the FICO, "creditworthy" and lending rows left on 2026-12-27 with the wording itself (#545).

24 rows: 8 `registered` (evidence linked), 16 `exception` (expiring between 2027-01-31 and 2027-03-31). Highest priority, all expiring 2027-01-31 unless S11 lands the copy patch first:

1. `legal-compliance-grade`: the legal-compliance dashboard renders a "compliance grade" / "Compliance score" (#544 rule).
2. `ai-powered-dashboard-badge`: "New · AI-powered".
3. `realtime-tvl-dashboard`, `instantly-free-score`: speed claims with no published measurement.

Acceptance still open on #540: owner approval of this policy and register; removal or rewording of the exception hits (S11); a "real-time" phrase only beside a #254 measurement.

## Running it

```bash
npm run build && node scripts/claims-lint.mjs dist
```

`--today YYYY-MM-DD` evaluates expiries at another date. `CLAIMS_TODAY` does the same inside `test/claims.mjs`.
