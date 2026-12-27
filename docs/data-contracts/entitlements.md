# Entitlements: what a plan includes, and what decides it (#1019, #856, #774)

This is the one contract for plan rights. Each right has one deciding module, one switch and one denial vocabulary. If a page, handler or report needs to know whether an account may do something, it asks the module named here. It does not compare plan names itself.

Nothing on this page sets a price or turns a feature on. Every switch below is off in the committed configuration.

## Who the account is

`subscriptions.tier` stores `free`, `pro`, `plus` or `enterprise`. Plan rights call the top plan `organization`. `assets/js/pro/plan-kinds.js` is the only conversion, and the browser and the Worker both use it. Two more account kinds have no tier: `expired` (the paid period ended) and `restricted`. A tier or kind that is not listed is refused as `unknown_account` or `plan_unknown`, never treated as Free.

`accountFor()` in `worker/handlers/reports-v2.js` and `getSubscription()` in `worker/lib/tiers.js` use the same end-of-period cutoff. A subscription row that cannot be read gives an unknown plan, and nothing new starts.

## The rights

| Right | Decided by | Switch | Free | Pro | Plus | Enterprise | Never needs |
|---|---|---|---|---|---|---|---|
| Public research, local toolkit export | `capabilities.js` | none | yes | yes | yes | yes | an account |
| Personal reports: create, save, preview, PDF, CSV, JSON | `personal-report-rights.js` | `pro_reports` on | no | yes | yes | yes | AI balance, reviewer seat, mandate |
| Treasury and performance sections, JSON and CSV | `personal-report-rights.js`, then `sectionAccess()` | `pro_reports` and `REPORT_SECTIONS_ENABLED` on | preview | yes | yes | yes | AI balance, reviewer seat, mandate |
| Personal reports, PDF only | `personal-report-rights.js` | `pro_reports` off | no | no | yes | yes | AI balance, reviewer seat, mandate |
| Linked wallets | `tiers.js` via `wallet-capacity.js` | none | 1 | 3 | 10 | by contract | a report right |
| Watched wallets | `tiers.js` via `wallet-capacity.js` | none | 5 | 50 | 500 | by contract | a report right |
| Included daily AI explanations | `plan-rights.js` | none | 0 | 20 | 200 | by contract | a paid AI budget |
| Hosted AI review, paid per use | `plan-rights.js`, then the payer ledger | `plan_rights_v2` | opt-in | opt-in | opt-in | opt-in | a report right |
| Draft sync | `capabilities.js` | `report_sync` | own grant | own grant | own grant | own grant | |
| Client books and independent review | `capabilities.js`, then `authorizeBook()` | `client_books` | own grant | own grant | own grant | own grant | |
| Issued copies and archive | `capabilities.js`, then `authorizeBook()` | `report_issuance` | own grant | own grant | own grant | own grant | |
| Recipient sharing | `capabilities.js`, then the link grant | `report_sharing` | own grant | own grant | own grant | own grant | |

"By contract" is a technical ceiling in `tiers.js`, not a published allowance. "Own grant" means a server-side permission for that account, besides the switch. Buying a plan never creates one.

## One switch for personal reports

`pro_reports` decides when personal reports become a plan right. Five places read it:

| Reader | Source of the value |
|---|---|
| Pricing table, sidebar and page entry points | `pro_reports` in `_config.yml` |
| `GET /api/v2/reports/capabilities` | `pro_reports` in the Worker's `PRO_REPORT_FLAGS` JSON |
| `POST /api/v1/report-sections` | the same `PRO_REPORT_FLAGS` JSON, through `worker/lib/pro/flags.js` |
| `capabilities.js` | `ctx.flags.pro_reports` |
| `plan-rights.js` | `ctx.flags.pro_reports` |

Only the value `true` turns it on. Missing, malformed or non-boolean values leave it off. `test/report-entitlement.mjs` compares the rendered pricing row, both deciders and the Worker route for every plan, status, action and switch state. It also fails if the committed site and Worker values differ. The static site and the Worker deploy separately, so a release turns on the Worker first and the site second; a rollback goes the other way.

`plan_rights_v2` is a different switch. It covers hosted AI only, and neither switch turns on the other.

**Owner decision still open.** The switch is off. Turning it on moves PDF export from "Plus and above" to "Pro and above". That is option A of decision D2 in [design owner decisions](../decisions/design-owner-decisions-2026-12-22.md), which has not been recorded.

## When a right ends

| Event | New work | Work already on the device | Records on the server |
|---|---|---|---|
| Plan lapses | refused, `plan_expired` | a revision already previewed can be reopened and exported | kept |
| Downgrade to Free | refused, `plan_required` | same | kept |
| `pro_reports` turned back off | refused, `feature_disabled` or `plan_required_pdf` | same | kept |
| Plan cannot be read | refused, `plan_unknown` | same | kept |
| Wallet limit drops | the member chooses which linked wallets stay active | | history kept; scheduled work for the others pauses |
| Mandate or membership revoked | refused | refused, `membership_revoked` | kept for the record |

Alert rules are checked while the account has a paid plan, and a webhook gets alerts while the plan is Plus or Enterprise. After that the rules and channels are kept, and go on when the plan includes them again. The scheduled run asks `onPlanSql()` in `worker/lib/tiers.js`, which gives the same answer as `getSubscription()`.

## Three kinds of consumption

- **None.** Reports, exports, scenarios, alerts, cache hits and reads from an external assistant use no paid AI.
- **Included allowance.** Daily AI explanations count against the plan's daily number. When it is used up the request is refused. It never becomes a paid request.
- **Metered.** A hosted AI review needs `plan_rights_v2`, a separate opt-in and a budget reservation. The plan decision alone never authorizes a charge.

A hosted review goes through these steps, each of which can refuse:

| Step | Decided by | Refusals |
|---|---|---|
| 1. The account may use hosted AI | `PayerLedger.hostedEntitlement()`, which calls `plan-rights.js` | `not_entitled`, `not_offered_before_flag`, `separate_opt_in_required`, `authority_unavailable` |
| 2. The member accepted this exact price | `price-acceptance.js` | `price_not_accepted`, `quote_expired`, `above_accepted_maximum` |
| 3. The budget holds the maximum | `PayerLedger.reserve()`, in one step per payer | `entitlement_required`, `stale_entitlement`, `over_*_cap` |
| 4. Work starts | `PayerLedger.dispatch()`, which checks step 1 again | the same as step 1 |
| 5. Accepted work is charged once | `PayerLedger.settle()` | no charge for undelivered, canceled or withdrawn work |

Step 1 returns a reference that names the payer, member, book, plan, policy and opt-in. The hold records it. A changed plan or a withdrawn opt-in makes it stale.

A recurring review uses the same steps. Its consent names a separate monthly ceiling, and its price acceptance replaces step 2. Each scheduled run asks for a fresh step 1 decision. If that decision is refused, the schedule pauses and its waiting hold is released. The price in step 2 is bound to one [analysis plan](analysis-plan.md): a quote accepted for one plan cannot pay for another.

See [usage ledger invariants](usage-ledger-invariants.md).

## From an AI review to a report note

`worker/lib/pro/commentary.js` is the only way a run's text reaches a report.

1. `reportFacts` gives the run the report's own figures, with opaque account ids. No address, alias or note leaves the report.
2. `commentaryFromRun` attaches the text only when the run completed and settled, ran this exact plan on this report's evidence, and every supported claim matches a figure in the report.
3. The note is a separate section. Removing it changes no figure and not the report's digest. Opening, previewing and exporting never charge.
4. `commentaryProvider` rechecks consent and plan each time the report route asks. Anything but a clear yes leaves the note out, and the report still opens.

The live router has no provider, so no note is served until the commentary release gate is approved.

The payer ledger returns the monthly statement (`statement`, read only) to the payer or its finance role. Anyone else gets no figures.

`test/pro-e2e.mjs` runs the whole path: two wallets, frozen report, quote, hold, mock model, settlement, note, three exports and statement.

## Changing this contract

1. Change the deciding module, not a caller.
2. Update the table above and the published pricing row in the same change.
3. Run `node test/report-entitlement.mjs`, `node test/plan-rights.mjs` and `node test/integration-pi-s36.mjs`.
4. A price, an allowance or a switch default is an owner decision.
