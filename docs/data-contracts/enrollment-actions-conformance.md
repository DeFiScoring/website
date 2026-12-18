# Enrollment engine vs operator-action fixtures (#214)

`test/enrollment-actions-conformance.mjs` checks the #359 enrollment engine
(`worker/lib/chain/enrollment.js`) against Session 13's #375 operator-action
fixtures (`test/fixtures/node-ops/operator-actions.json`). Offline only: simulated
endpoints, generated keys, the D1 shim, network disabled.

## What it checks

1. Every `invalid_transitions` case in the fixtures is refused by the engine
   with the expected code, and the refusal writes no audit row.
2. Each fixture action is either implemented by #359 or mapped to the PR that
   owns it:

   | Action | Owner |
   |---|---|
   | publish_routing_revision | #320 |
   | rotate_credential | #360 |
   | revoke_connector | #360 / #421 |
   | start_drain, cancel_drain, failback | #425 |

3. The rehearsal walk runs end to end. Each step either drives the engine or
   points at the suite that covers it:

   | Step | Result |
   |---|---|
   | onboard local node (outbound connector) | registered |
   | verify | verifying |
   | wrong network refused at verification | covered by endpoint-enrollment (wrong genesis) |
   | shadow | shadow |
   | canary after step-up | canary |
   | inspect a score's actual source | read-only, #388 input trace |
   | drain the local node | #259 drain-cancel-mid-read |
   | disconnect; fall back | #215 outcome 3; #259 site-loss |
   | recover: re-verify and fail back | #259 restart-restore, divergent-failback |
   | divergence quarantines automatically | quarantined (actor `system:guard`, evidence linked) |
   | retire, keeping evidence | retired, history kept |

   The audited history is
   `register → start_verification → verification_passed → approve_canary → guard_quarantine → retire`.

4. Differences between the engine and the fixtures must equal
   `KNOWN_DIFFERENCES`. A difference on either side that is not listed fails
   the suite, so neither side can drift silently.

## Known differences (for the policy owners)

- `roll_back` permission: #359 uses `endpoint.quarantine`; #375 uses `traffic.allocate`.
- Shadow entry: #359 enters shadow automatically when verification passes; #375 has a separate `start_shadow` action.
- `verification_failed` is an explicit state in #359; #375 shows it as `verifying` with `last_verification=fail`.
- `start_verification` and `retire` also accept `verification_failed` in #359.

## Run

```bash
node test/enrollment-actions-conformance.mjs
```

Set `REHEARSAL_OUT=<file>` to write the rehearsal walk.
