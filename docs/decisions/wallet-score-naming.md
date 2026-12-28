# Decision card: wallet score naming and permitted use claims (#545)

**State:** decided on 2026-12-26: option 2, qualify. The outcome is at the end; the sections in between are the evidence as it was prepared.
**Deciding role:** the designated owner. Product and risk research prepare the evidence.
**Prepared:** 2026-12-15, S10, from main `4f50091a`.
**Related:** #539 positioning (it takes this card's outcome as an input), #540 claims policy, #174 quantity names, #180 legacy scales, #524 wallet model card, #248/#249 validation, #46.

This card prepares the decision. It decides nothing, and it is not legal advice.

## Options

| Option | Product name | Consumer-score comparison ("FICO-style") | Lending and underwriting use claims | API, scale and bands |
|---|---|---|---|---|
| 1. Keep | "on-chain credit score" | kept, with a validation-status sentence wherever it appears | kept, with the same sentence | unchanged |
| 2. Qualify | "credit score" kept | removed | removed until outcome validation exists (#248, #249) | unchanged |
| 3. Rename | a wallet-health or rule-based index name, chosen by the owner | removed | removed | field names, the 300–850 scale and bands frozen; only the public label changes |

For the chosen option, the owner also records:
- which use claims may be published now;
- the evidence that would permit stronger ones;
- whether the search keywords and structured data change;
- whether the `wallet_creditworthiness` quantity name changes. That is a contract change owned by #174.

## Evidence

| Evidence | State on 2026-12-15 | Where |
|---|---|---|
| Legal review of the "credit score" name, the consumer-score comparison and lending-use claims for an unvalidated rule-based index | **Not obtained.** The statutory texts were collected by the owner on 2026-12-14 (US 15 U.S.C. 1681g(f)(2)(A) and 1681a(d); EU AI Act Annex III 5(b); UK RAO art. 89A/89B). They are texts, not advice. | #545 body |
| Validation state of the wallet model | Rule-based index. No outcome validation is recorded, and the card is not validated against outcomes. | `methodology.md:28`, #524 |
| Methodology's own disclaimer | "not a creditworthiness guarantee and not financial advice" | `methodology.md:276` |
| Search and referral dependence on "credit score" terms | **Not measured.** The owner holds any such data. | — |
| What integrators and badge embedders rely on | One external request (#46). The badge page sells a "credit-score badge". | `badge/index.html:5` |

If legal review is not obtained, the record must say so and state that the risk is accepted. It must not be left blank.

## Surfaces carrying the name or a use claim

Repository search on main `4f50091a`, made 2026-12-15:

```
git grep -n -i -E "credit score|credit-score|creditworth|FICO|underwrit|lender|lending decision"
```

The search excludes `docs/`, `test/`, `validation/` and fixtures. It found 46 lines in 11 files.

| File | Lines | What it carries |
|---|---|---|
| `index.html` | 4, 5, 6, 26, 27, 32, 44, 45, 65, 117, 196, 261, 336, 337, 344, 345, 373, 475, 476, 490 | Title, description and keywords ("DeFi FICO", "on-chain FICO"); HowTo and FAQ structured data ("FICO-style rating"); hero; gauge label; "underwrite a DeFi wallet"; lender and protocol use claims. Line 261 already says the gauge is a wallet score and not an asset or protocol rating. |
| `_config.yml` | 14, 15, 16 | Site tagline, description and keywords, including "DeFi FICO", "DeFi lending risk" and "DeFi underwriting". |
| `pricing/index.html` | 6, 15, 33 | Keywords; "the full 300–850 credit score". |
| `api.md` | 5, 15, 239, 656 | "wallet credit score"; "higher means more creditworthy". |
| `methodology.md` | 19, 28, 207, 276 | "Higher = more creditworthy"; "FICO-style index"; the disclaimer. |
| `badge/index.html` | 5 | "DeFi credit-score badge". |
| `dashboard/score.html` | 7 | "Rule-based DeFi credit score". |
| `audits/index.html` | 17, 20 | "DeFi credit scores …"; "underwrite". |
| `api/migration.md`, `CHANGELOG.md`, `threat_model.md` | 4, 3 and 1 lines | Historical and contract references. A rename keeps these as history. |

## What each option changes in the tests (none changed here)
- **Keep.** `test/claims.mjs` pins the validation-status sentence next to every comparison and use claim.
- **Qualify.** `test/claims.mjs` rejects "FICO" and "underwrit*" and any lender or protocol use claim in site copy. The name "credit score" stays allowed.
- **Rename.** `test/claims.mjs` and `test/facts.mjs` pin the new label. API field names, the scale and bands are asserted unchanged (`api.md:656`, the legacy-contract suites).

## Until decided (history)
- No new lending, underwriting or consumer-score claim is added. The #540 claims lint enforces this.
- No copy is rewritten under this card. A follow-up implementation issue is opened once the owner decides.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Option chosen | 2, qualify: keep the name "credit score"; remove the FICO comparison and the lending claims until outcomes are validated |
| Date | 2026-12-26 |
| Deciding role | Designated owner ([record](https://github.com/DeFiScoring/website/issues/200)) |
| Use claims allowed now | None about lending, underwriting or credit decisions |
| Evidence needed for stronger claims | Outcome validation (#248, #249). The owner has not named a threshold |
| Legal review | **Not stated.** Obtain it, or record that the risk is accepted |
| Keywords and structured data | Changed with the copy: the comparison and the lending terms are gone |
| `wallet_creditworthiness` quantity name | Not decided. It stays, as a contract name, until #174 changes it |
| Follow-up issue | None needed: the copy, the registers and the check changed together |

`test/claims.mjs` refuses "FICO", "creditworthy" and lending use claims in the site's copy.
