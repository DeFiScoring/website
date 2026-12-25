# Recurring AI review evidence (#861)

[Recurring consent #861](https://github.com/DeFiScoring/website/issues/861) · [UI review gate #833](https://github.com/DeFiScoring/website/issues/833)

The fixture uses a solo Pro payer for Book North. Dashboard → Usage and AI costs → Weekly review opens the recurring section at `/dashboard/usage/#pu-recurring` with `pro_shell`. Back to Reports returns to `/dashboard/reports/` when `pro_reports` is on. Portfolio is the return path when the report preview is off. A report viewer cannot access the recurring controls. A payer with a withdrawn analysis grant can inspect the paused fixture and cancel it.

The editable frames use the existing #716 dashboard components. [Markup](../../../dashboard/usage.html) · [Interactions](../../../assets/js/pro/usage-app.js) · [Fixture generator](../../../scripts/usage-sample.mjs) · [Browser runner](../../../test/pro-usage.cjs)

## Frames

| Frame | Observed state |
| --- | --- |
| [Phone · 390×844](recurring-390-preview.png) and [desktop · 1440×900](recurring-1440-preview.png) | Book North and its payer, the two spending caps, next scheduled check, next estimated eligible review, end date and data scope. The preview states four December occurrences and room for two reviews at the full maximum. |
| [Price change · 390×844](recurring-390-price-confirmation.png) | Paused review. The confirmation repeats the new price revision, per-review and monthly caps, recurrence and consent scope. Escape dismisses it without resuming. |
| [Withdrawn grant · 390×844](recurring-390-permission-denied.png) and [missing billing evidence · 390×844](recurring-390-evidence-missing.png) | The pause reason is visible. Resume and reconfirmation actions are unavailable while these fixture conditions persist. |
| [320×568 reflow at 200% text](recurring-320-200pct.png) | The recurring section fits the viewport with doubled text sizes and no horizontal document scroll. |
| [Budget skip · 390×844](recurring-390-skipped.png) | The third occurrence records zero billed usage. Included alerts continue and the draft remains unissued and unsent. |

## Consent and state checks

The isolated payer Durable Object records the consent, local-week claims and reservation in SQLite. The consent digest binds book, payer, models, data categories, local schedule, end date, price revision and the two spending caps. Approval requires the shown digest and an explicit confirmation. Wider scope, changed price or schedule terms, and a higher cap use a fresh consent version. A new version preserves the existing local ISO-week claims.

| Redacted fixture | Expected | Observed |
| --- | --- | --- |
| Monday 08:00 Europe/Zurich, Book North owner, two Workers AI models, positions and flows, consent through 2027-03-31 | Show a $0.02295 per-review maximum and $0.05 separate monthly ceiling. Keep included alerts independent | The first two occurrences held $0.0459. The third recorded one nonbillable notice and an unissued, unsent draft. The December 28 check remained visible. The next review that fits the scheduled ceiling was shown as January 4 at 08:00 local, subject to a fresh budget and access check. |
| 15 overlapping clock deliveries and local workerd restart | One weekly claim, hold and draft. Replay or reconfirmation must keep the old claim | Exactly one hold and one draft for the first week. The third week's notice remained a single item after restart and reconfirming a higher ceiling. |
| New York spring gap, Lord Howe half-hour fold, missed week and New York end date | Shift to the first valid local minute in a gap, use the earlier repeated time, skip elapsed weeks, honor the local end date | Preview reported 03:00 in the gap and chose 14:45 UTC for the first occurrence of the repeated Lord Howe 01:45. A prior week's missed occurrence did not start in the following week. The New York June 30 consent expired at July 1 04:00 UTC. |
| Downgrade, changed book, denied data, missing billing evidence, price change or withdrawn grant | Stop new spending. Release a still-pending scheduled hold when the grant is withdrawn | Scheduler fixtures reported the corresponding pause reasons. Isolated workerd rejected dispatch after grant withdrawal and released the open hold. |
| User pause, resume, cancel and confirmed terms change | No next eligible review while paused or canceled. Require fresh consent after a policy pause. Keep safe focus in confirmation | Keyboard tests opened the preview, paused and resumed a user pause, canceled with confirmation and verified that Escape kept a changed-price schedule paused. Explicit acceptance resumed the changed-price fixture with the new caps. |

The #848 observation harness verifies that zero AI balance and a blocked assistant do not suppress deterministic alerts. Scheduled AI reservations use the #859 ledger separately. The recurring fixture records drafts only. It never issues, emails or publishes them. [Observation tests](../../../test/shared-observation-store-d1.mjs) · [Consent and calendar tests](../../../test/usage-statement.mjs) · [SQLite workerd tests](../../../test/payer-ledger-do.mjs)

## Verification limits

Chromium 156 exercised the local Worker-target build with a mocked solo Pro owner. Checks covered 320, 360, 375, 390, 430, 768 and 1440 CSS pixels, 200% computed text at 320, keyboard focus, visible labels, status text and safe cancellation. Physical iOS Safari, Android Chrome, screen readers, browser-native zoom, customer-facing scheduling delivery, live billing, provider calls, background alarms and recovery from an entire stale production backup remain unrun. The local billing-month fixture uses UTC. SQLite restart evidence covers one isolated runtime. No feature flag or production binding is changed.
