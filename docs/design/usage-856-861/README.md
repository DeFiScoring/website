# Usage and AI costs evidence (#860)

[Usage issue #860](https://github.com/DeFiScoring/website/issues/860) · [UI release gate #833](https://github.com/DeFiScoring/website/issues/833)

The review uses Book North and a simulated Pro owner. Dashboard → Usage and AI costs opens `/dashboard/usage/` with `pro_shell`. Back to Reports returns to `/dashboard/reports/` with `pro_reports`, or to Portfolio when the report preview is disabled. The account rights, wallet transitions and standalone personal report rehearsal are documented with #856. [Plan rights evidence](../issue-713/plan-rights/README.md)

The editable implementation uses existing #716 dashboard components. The payer and book selectors expose an owner scope, an empty personal archive and a shared Studio book whose payer's finances are denied. All balances, grants, dispute IDs, account names and quoted rates are synthetic. The review neither collects payment nor invokes a model. [Screen markup](../../../dashboard/usage.html) · [Interactions](../../../assets/js/pro/usage-app.js) · [Fixture generator](../../../scripts/usage-sample.mjs)

## Frames

Chromium 156 captured these frames from the local Cloudflare Worker-target build with `pro_shell: true`, `pro_reports: true` and the shared dashboard sign-in stubbed. [Browser suite](../../../test/pro-usage.cjs)

| Frame | Observed state |
| --- | --- |
| [Phone receipt · 390×844](usage-390-receipt.png) and [desktop quote · 1440×900](usage-1440-quote.png) | Keyboard focus moves from explicit acceptance to the receipt. The quote shows both model rates, estimate, maximum, validity and allowance. The receipt has input and output counts by task, a shared editor, and a waived internal retry. |
| [Desktop statement · 1440×900](usage-1440-statement.png) | Subscription, API quota, held usage, settlement, reversal, credits and unknown invoice amount are separate. The statement shows dispute `DSP-SAMPLE-01` and includes it in the CSV. |
| [Short allowance · 390×844](usage-390-tight.png) and [smaller receipt · 390×844](usage-390-smaller-receipt.png) | Selecting the smaller quote clears confirmation. Its distinct receipt shows $0.007575 and the sub-cent label. |
| [Revoked grant · 390×844](usage-390-revoked.png) | Shows the reason and a keyboard-accessible return to Reports. Quote, receipt, history, ceiling values and export are unavailable. |
| [Unavailable · 390×844](usage-390-unavailable.png) | Missing statement evidence is shown as unknown. The fixture retry can be canceled and then completed. |
| [Reflow · 320×568, 200% text](usage-320-200pct.png) | Doubling computed text sizes in the quote, history and statement produces no horizontal document scroll. |

## State table and fixture results

| State or input | Expected | Observed |
| --- | --- | --- |
| Book North, three 20b specialists at 2,000 input / 350 output tokens and one 120b editor at 3,000 / 450, fivefold synthetic tariff | Show the model rates, 9,000 estimated input / 1,500 output tokens, $0.0145125 estimate, $0.02295 maximum, 10-minute expiration, $0.04 quote allowance and the included alternative | All visible before confirmation. The accepted fixture reports $0.0145125 billed and $0.0084375 released. |
| Short allowance of $0.012 or a ceiling lowered below the $0.0195125 already held or billed | Offer a fresh, explicitly confirmed smaller quote when it fits. Otherwise leave the included calculation and personal work available | The smaller quote held $0.01125, billed $0.007575 and released $0.003675. Lowering the ceiling to $0.01 disabled acceptance without changing held or billed amounts. |
| Expired quote | Refuse acceptance and offer a freshly dated quote | Refresh restored 10 minutes of validity and required a separate confirmation. |
| Canceled, pending reconciliation and duplicate requests | Keep statuses explicit. Canceled work bills $0, pending work shows its hold, and a replay adds no new charge | History shows $0 canceled and $0.006 held. The duplicate names the original run and leaves three rows in history. |
| Invoice, disputed charge, reversal and statement download | Keep the invoice unknown, record the dispute and reconcile the exact and rounded totals | The $0.001 reversal leaves an exact $0.0135125 and once-rounded $0.01. The CSV contains both totals and `DSP-SAMPLE-01`. |
| Empty archive, another payer, report viewer or revoked grant | Scope changes clear quote confirmation. Unauthorized views contain no payer statement, amounts or export | The archive shows no hosted runs or statement. Studio, viewer and revoked samples render no financial details. Returning to Book North requires fresh opt-in and confirmation. |
| Loading, missing evidence and retry interruption | Withhold amounts and offer cancel or safe return | Cancel returned to the unavailable state. Completing the simulated retry restored the same statement. |

## Accessibility and limits

- The usage fixture passed 52 checks, the statement contract passed 50, and the browser suite passed 58. The parent plan-rights browser suite verified the keyboard sidebar entry, local report return and flag-off route.
- Reflow passed in local Chromium at 320, 360, 375, 390, 430, 768 and 1440 CSS pixels. The 320 test doubles computed text sizes in the billing panels. Browser-native zoom and physical touch stress were unrun.
- Keyboard checks cover separate opt-in, confirmation, focus on receipt, Cancel and Escape behavior, and returning from the revoked view. The simulated payer and book change resets confirmation. Current section and controls remain labelled.
- Automated checks cover visible control names, 44 px action targets, 24 px checkboxes, captions and scoped headers, status text and live regions, and at least 4.5:1 text contrast against the nearest opaque background. A reduced-motion run exercises scope changes. These checks cover the fixture, with no manual assistive-technology review.
- Physical iOS Safari, Android Chrome, screen readers, human review, live permission changes, offline backend recovery and live billing remain unrun. Billing controls use generated contract outputs and make no checkout, collection, billing or inference calls. The default route flags remain off. The plan-to-quote adapter and effective-dated plan price lookup remain tracked in #1021.
