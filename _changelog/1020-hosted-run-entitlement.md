## Unreleased — Verify hosted AI entitlement before reserving budget (#1020)

Hosted AI budget holds record the plan-rights decision that authorized them.
The payer ledger checks the current account, policy, feature flag and opt-in
before it reserves budget or starts dispatch. A plan change or consent
withdrawal requires a fresh decision.

A member who withdraws while a review is running is not charged: no further model
call is made and the held amount is released.
