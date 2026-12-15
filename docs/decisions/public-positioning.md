# Decision card: public positioning and product-line naming (#539)

**State:** undecided. The public identity on main is still the wallet score.
**Deciding role:** the designated owner, with product.
**Prepared:** 2026-12-15, S10, from main `4f50091a`.
**Input from #545:** whether the wallet number keeps the name "credit score". This card does not decide that.
**Related:** #136, #156, #174, #180, #183, #220, #223, #540, #542.

This card prepares the decision. It decides nothing and rewrites no copy.

## Options

| Option | Public category | Wallet score | Trigger |
|---|---|---|---|
| A. Keep | Wallet credit scoring leads; asset risk is a second product line | Lead product | — |
| B. Reposition | DeFi risk intelligence | A named wallet-health product beside it, on its own scale | — |
| C. Staged | A until the trigger, then B | As A, then as B | The first published risk snapshot (#183) |

The record also fixes:
- the product-line names, each with one status (available, preview or planned);
- the target-audience wording. "Institutional" is candidate copy from the research reports. It has no stated basis yet.
- whether a demo or contact call to action exists, and who answers it;
- the order of headline, proof and calls to action on the home page.

## Evidence

| Evidence | State on 2026-12-15 |
|---|---|
| Rated subject types with a published snapshot | **None.** #169 (first 25 fungibles) and #183 (first published snapshot) are both open. |
| Discovery interviews | **Not run.** #542 is undecided, and no participant evidence exists. |
| Search and referral dependence on "credit score" wording | **Not measured.** The owner holds any such data. |
| Current public identity | The title and hero read "on-chain credit score" (`index.html:4`, `index.html:117`). The footer tagline reads "On-chain credit scoring, portfolio risk, and scheduled wallet alerts" (`_data/footer.yml`). Pricing reads "the full 300–850 credit score" (`pricing/index.html:15`). |
| Separation already in copy | `index.html:261` says the gauge is a wallet score and not an asset or protocol rating. |

## Product lines and status
A proposal for the owner to edit. No line may be called available before its release gate (#105, #246).

| Line | Maps to | Status today (from repository facts) |
|---|---|---|
| Wallet score (name per #545) | existing `/api/wallet-score` | available (legacy contract, `api.md:656`) |
| Protocol safety score | existing `/api/score` | available (legacy contract) |
| Asset risk research (signed-out index, detail, compare) | #108, #216–#220 | preview (`research_entry` flag off) |
| Portfolio exposure and stress | #116, #224, #230, #231 | planned (fixture-verified slices, not served) |
| Alerts on assets, watchlists and portfolios | #226–#228 | planned (the existing wallet alerts are a separate, available feature) |
| Reviewer workflow and reports | #225, #232, #234 | planned |

## Rules under every option
- The wallet index stays on its own 300–850 scale. It is never shown as an input label for asset, protocol or portfolio risk (#174, #180).
- No accuracy, compliance or suitability wording is used, and no audience claim is made without a stated basis (#540).

## What each option changes in the tests (none changed here)
- **A.** `test/claims.mjs` keeps today's pins. New product-line names are pinned with their status.
- **B.** `test/claims.mjs` and `test/facts.mjs` pin the new title, tagline and hero order. The wallet-health name is pinned beside the risk lines.
- **C.** As A until #183 publishes, then as B. The trigger is checked by the snapshot's presence, not by a date.

## Follow-ups after the decision (to open under #108)
- Home page hierarchy and copy.
- Footer tagline (`_data/footer.yml`).
- Pricing lead sentence.
- `api.md` front matter.
- Title and description front matter across pages.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Option | |
| Date | |
| Product lines and statuses | |
| Audience wording and its basis | |
| Demo or contact call to action, and who answers it | |
| Follow-up issues | |
