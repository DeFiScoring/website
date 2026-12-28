# Claims policy (#540)

**Status: PROPOSED.** This policy needs the designated owner's approval before it applies. Until then, `docs/claims-register.json` and `test/claims-register.mjs` record the current state and stop new claims from being added unnoticed. They do not settle any wording.

**Scope.** Every page, layout, include, data file and non-admin script that the site publishes. The list is derived from the tree minus the `_config.yml` excludes, so a new page is covered without being listed. JSON-LD blocks and script strings are included.

**Out of scope:**
- RWA page wording (#128, #129);
- AI-generated values (#181);
- peer comparisons (#253);
- rating citations (#220);
- band and probability rules (#178, #249);
- legal review of terms.

Where a register entry touches one of these, it names that issue as its decision.

## The rule

A claim from one of the classes below appears only when an evidence record backs it. A claim that has no evidence is removed or reworded. It is never softened into something vaguer.

## Claim classes

| Class | Examples | Evidence it needs before it may appear |
|---|---|---|
| `immediacy` | "real-time", "instant", "live prices" | A published latency and cadence measurement next to the phrase (#254). |
| `probability` | "probability of default", "likelihood of loss" | None is enough. A score is not a probability (#178, #249). Allowed only in a negation. |
| `credit_rating` | "credit score", "FICO", "creditworthy" | Only the name "credit score" (#545, decided 2026-12-26). No comparison with a consumer score, no "creditworthy" and no lending use until outcomes are validated (#248, #249). |
| `ai_quality` | "AI-powered", "AI-driven" | A model card stating what the AI component decides and how it is validated (#181). |
| `grade_audit` | "institutional-grade", "audited by", "fully audited" | A dated audit report or external review record (#544). |
| `compliance` | "MiCA-compliant", "SEC-compliant", "ensures compliance" | A legal review record. The site makes no compliance determination (#543). |
| `coverage` | "every protocol", "500+ assets" | A test that pins the claimed set to the code's list, as `test/facts.mjs` does for chains. |
| `customer_count` | "trusted by", "40 institutions" | A dated count from the account store, and the customers' consent. |
| `uptime` | "N% uptime", "SLA" | A measured attainment record (#254) or a signed contract term. |
| `certification` | "SOC 2 certified" | The certificate, with its scope and expiry. |
| `safety_guarantee` | "risk-free", "guaranteed returns", "fully secure" | None. The site makes no safety guarantee. Allowed only as a defined financial term (for example, "the risk-free rate"). |

The class patterns are in `docs/claims-register.json` (`classes`). Logos, certifications and customer counts have no entries today, because the site shows none.

## Register entries

Each match of a class pattern in a published file needs a register entry with the same **class**, **file** and **matched text**. The entry's `count` must equal the number of matches. This has two effects:
- a new occurrence fails the test until it is registered;
- a removed occurrence also fails, until its entry is lowered or retired.

Each entry has a `reason` and a `review_by` date. An entry past its date fails.

| Disposition | Meaning | Required fields |
|---|---|---|
| `evidenced` | The claim is true, and an evidence record proves it. | `evidence`: a test, measurement or decision record. |
| `descriptive` | Not a claim about the service. Examples: a data-status label, a negation ("not a live feed"), a code comment, or a third party's own name or terms ("audited by \<auditor\>", an issuer's "Instant" redemption). | `reason`. |
| `pending_decision` | Exemption: an owner decision is open. | `decision` (an issue), `added`, and a `review_by` no more than 120 days after `added`. |
| `reword_proposed` | Exemption: the text should change. | As `pending_decision`, plus `proposed`, the replacement wording. |

The test does not decide whether a match is a real claim. It only makes sure that a person has decided, and that the decision has a reason and a date.

## Experiment rule

A copy test may vary only the headline, the call to action and the page order. It may never vary risk disclosures, data-status labels or how a rating is presented. This is a rule for whoever designs a test. No tooling is added.

## Statistics rule

A public figure states its source, its as-of time and its caveat. Otherwise it is not published.

## State at registration (2026-12-15)

There were 96 matches in 52 entries:

| Disposition | Entries |
|---|---|
| `descriptive` | 23 |
| `pending_decision` | 20: 17 product-name lines awaiting #545, 2 "Instant" tagline lines (#539), and "SLA by contract" (#223) |
| `reword_proposed` | 9 |

The `reword_proposed` entries (nine at proposal; six remain):
- "Real-time TVL" on the dashboard;
- "free score instantly" on pricing;
- ~~"Every protocol score linked to its … audits"~~: reworded 2026-12-26 (the page names the summaries it lists). The entry is removed;
- ~~"detect every protocol you've interacted with"~~: reworded 2026-12-26. The entry is removed;
- the "AI-powered" badge;
- ~~the disclaimer's "AI-driven analysis"~~: reworded 2026-12-16 (scores are rule-based; AI-written text is labelled as commentary). The entry is removed;
- three issuer compliance or grade phrases in the RWA scripts (#128).

No copy is changed by this proposal. Each reword waits for the owner to approve the policy and the proposed text.

**Approval record (to be filled in by the owner):**

| Item | Decision | Date |
|---|---|---|
| Policy | — | — |
| Reword proposals | — | — |
