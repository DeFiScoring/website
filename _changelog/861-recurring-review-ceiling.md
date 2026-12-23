## Unreleased — Recurring reviews reserve against their own monthly ceiling (#861, #860)

The payer ledger keeps the consent for a weekly review and claims each week
once, also after a restart or a repeated clock event. When the ceiling is used
up, the paid review is skipped and alerts and the local draft continue. A
withdrawn permission, an opt-out, a changed plan or a changed price pauses the
schedule and releases its waiting hold.

The usage screen shows the recurring review states and stays off by default.
