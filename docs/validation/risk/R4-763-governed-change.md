# Test record: Risk R4 (#763), governed-change reassessment

- Revision: branch `claude/gallant-clarke-365o9k-risk`, base `main` @ `cabd152a`. Synthetic deployments and events.
- Command: `node test/risk-governed-change.mjs` gives 20/20.

| Expected (issue) | Observed |
|---|---|
| 200,000 / 159,600: 80% → 79.5% moves headroom +400 → −600 | `400 clear` → `-600 breach` |
| debt 159,000 after the change: exact equality | `at_threshold` |
| LTV-only change cannot breach | excluded, `not_a_threshold_parameter` |
| proposal or canceled event: no rewrite | rules unchanged, nothing applied |
| cooldown alone: no warning window | `cooldown_only` |
| account-mode exception, unchanged deployment excluded with reasons | `account_mode_exception`, `deployment_unchanged`, `asset_category_unchanged` |
| duplicate replay: no second alert | second run 0 alerts |
| retraction: linked correction, original preserved | correction `corrects` job id; original byte-identical |
| unknown effective version suspends | `effective_version_unknown`, no alert |
| simultaneous price and rule change reconciles | sequential −4,000 + −975 = −4,975; interaction −4,000 − 1,000 + 25 = −4,975 |

Remaining exclusions: events are mapped from the #508 collector by the caller; there is no D1 job table or cron (S06 / S03). #506 deployment evidence and #747 admission are not consulted, and positions are supplied as fixtures.
