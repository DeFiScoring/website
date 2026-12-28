# Subject alert scan (#227, #228, #811)

`worker/handlers/subject-alerts.js`, on migration 0071. Tests: `node test/subject-alert-scan.mjs`.
It evaluates the rules of `alert-rules-v1.md` and sends their alerts. The
wallet rules of `/api/alerts/rules` keep their own scan in `worker/handlers/cron.js`.

## Off by default

Nothing runs unless `SUBJECT_ALERTS_ENABLED` is exactly `"true"`. The variable
is not set in any environment. To turn it on, the owner:

1. applies migrations 0060, 0071 and 0075;
2. sets `ACCOUNT_RISK_API_ENABLED` (rules can be created) and `SUBJECT_ALERTS_ENABLED`;
3. adds `subject-alert-scan` to `JOB_CATALOG` in `worker/lib/job-lag.js`, so that a stopped job is reported.

## One run (every 5 minutes)

| Step | Rule |
|---|---|
| Accounts | Not suspended, on a paid plan now (`onPlanSql`, as for wallet alerts), with an active rule or an open delivery. Taken in id order from where the last run stopped. An account that needs more than a whole D1 budget is taken first in its run, longest unchecked rules first, and finished over later runs. |
| Observe | The current published item (`worker/lib/subject-alert-source.js`). A snapshot that fails its integrity check, a withdrawn model, an asset in no current snapshot and a list the user does not own are gaps, never values. |
| Commit | New state, observation and events in one batch, with compare-and-set on the state version. |
| Plan | Every committed event with no delivery row, for all of the account's rules together. |
| Record, claim, send | One row per event and channel, then a claim, then the send. |
| Sweep | Held alerts whose quiet hours ended, retries, and rows an earlier run left unclaimed for 10 minutes. |

An event is planned from the table, not from memory, so a run that stops after
the commit loses nothing. The next run sends it. After 24 hours it is no longer
sent. The event stays readable, with a `suppressed: expired` row.

### The database budget

`SUBJECT_ALERT_D1_BUDGET` is the most database calls one run may make. Unset
means no limit, so set it before switching the job on. The suite uses 100. Below
42 the job reports `d1_budget_too_small` and does nothing.

- **Sending comes first.** What an account still has to send reserves budget
  before its rules are checked, so alerts cannot pile up until they expire.
- **A message that does not fit is not claimed.** Its rows stay `queued` or
  `retry_scheduled`, and a later run sends them, after the 10 minute lease for a
  new alert. The run reports `waiting` and `capped`, and its outcome is `aborted`.
- **Waiting alerts count for the hourly limit of their channel,** and are checked
  again for quiet hours, a removed channel and a suspended account when they go.
- **Held alerts cost by message, not by alert:** each step of the sweep writes
  its rows in one call.

## Outcomes of a send

| Answer | Recorded | Sent again |
|---|---|---|
| Accepted | `sent` | no |
| 408, 429, 5xx except the next row, mail token failure | `retry_scheduled` | yes, up to 4 attempts, same idempotency key |
| Other 3xx or 4xx, unsafe address, channel removed or unverified | `failed: rejected` | no |
| Timeout, connection lost, a gateway without an answer (502, 504, 520, 522, 524), anything unclear | `failed: outcome_unknown` | no: the receiver may have it |

A retry that falls into quiet hours waits until they end. A group or digest is
retried as one message with the same key.

A held or waiting alert is not sent to a channel that its rule no longer names
(`suppressed: recipient_removed`). The channel and the account are read again
at each send, so a removed or unverified channel, or an account suspended or
without its plan in the middle of a run, receives nothing more.

A webhook needs Plus. Below it the channel gets a `suppressed:
webhook_not_in_plan` row and no request.

## Missing data

A gap keeps the state. After 15 minutes the rule records `coverage_lost`, once,
and says that it cannot check. It is never reported as cleared. With
`notify_coverage_loss: false` the event is recorded with `notify: false` and
nothing is sent. No maximum age is set for a snapshot, because no freshness
budget has been approved. `maxAgeSeconds` applies one, and an older snapshot
is then a gap.

A watchlist takes its worst asset. If the asset past the limit is the one that
lost its data, the other assets do not clear the rule: the run is a gap, and
the `coverage_lost` event names no other asset's figure.

## Corrections

When the current snapshot revises the one an alert cited, directly or through
revisions published in between:

- still past the limit with another value: one `corrected` event per revision, with both values and the published reason;
- back inside the limit: the `cleared` event carries `correction.corrects_event_id`.

The first event is not changed.

## Edited rules

`config_key` stores the levels a state belongs to. New levels start again. A
new waiting time keeps the state. Both restart the observation log, so
`verifyReplay()` still holds. Observations older than 30 days are folded into
the replay seed by the daily job.

## Reading it back

`GET /api/v1/alerts/events?limit=&before=` (signed in, behind
`ACCOUNT_RISK_API_ENABLED`) lists the caller's events, newest first, each with
its deliveries. It shows a reason code and its text, not the receiver's own error text, and
never an address. The account export has `subject_alert_events` and
`subject_alert_deliveries`, and account deletion removes all four tables.

## Acknowledging, and following a correction (#721)

`POST /api/v1/alerts/events/{id}/acknowledge` stores the time in
`subject_alert_acks` (migration 0075), once. A repeat answers with the first
time. Another account's alert is 404, like a missing one.

Each event has `acknowledged_at` and `corrected_by`: the later events that
revise it. The other direction is `content.correction.corrects_event_id`.
Four times stay apart: figure observed (`content.as_of`), detected (`at`),
sent (`deliveries[].delivered_at`) and acknowledged.

An alert belongs to one account, so there is nobody to reassign it to. That
needs teams.

## Page

`/research/alerts/` shows the alerts, the rules that cannot be checked now, and
quiet hours (`/api/v1/alerts/preferences`). It is not in the navigation while
the service is off. Test: `test/alert-inbox-a11y.cjs`.

## Not in this slice

- Portfolio rules: no dated portfolio series is recorded yet.
- Evaluation at the moment of publication. The scan picks a new snapshot up within 5 minutes.
- Assignment of an alert to another person (#721).
- Quiet hours of a single channel: the page keeps them and cannot edit them.
- The rate ceiling counts these alerts only, not wallet alerts on the same channel.
