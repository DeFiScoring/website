# Staff Health view: overdue slots, disabled jobs and missing telemetry · #753

Frames of the real page `/admin/` (Health tab), taken by `test/admin-health-ui.mjs` in Chromium. Every value is synthetic.

| Case | What the page shows | Frames |
|---|---|---|
| Overdue slot | `alert-scan`: 1 missed and 1 failed slot of 288 in 24 hours | [Desktop 1440](evidence/desktop-1440.png) · [Phone 390, last column](evidence/phone-390-slots.png) · [Phone 320, last column](evidence/phone-320-slots.png) |
| Disabled job | `ingest`: DISABLED with its reason, and no slot figures | [Phone 390](evidence/phone-390.png) · [Phone 320](evidence/phone-320.png) |
| Missing telemetry | `rescore`: NOT CONFIRMED, with the last completed run in UTC | the same frames |
| No record at all | `build-snapshot`: NO RUNS YET, no time shown | the same frames |
| Recovery | One completed run brings HEALTHY back. The missed slot stays counted | [Desktop 1440](evidence/recovered-1440.png) |

**Component and field:** the pill is `job_queues[].state`. The line below it is `disabled.reason` or `monitoring.last_good_at`. The last column is `slots.counts`.

**Tested:** the working and the incomplete case, recovery, reflow at 390 and 320 px, and the keyboard: Tab reaches the table, the arrow keys scroll it to its last column, and the focus ring is visible. Each state has a word, so none depends on colour.

**Not run:** a screen reader, a real phone, and a review by a person. The sortable table of 48 slots from the design prompt is not built; the page shows totals for 24 hours.

## Take the frames again

```bash
FRAMES_DIR=docs/design/issue-713/operator-health/evidence node test/admin-health-ui.mjs
```
