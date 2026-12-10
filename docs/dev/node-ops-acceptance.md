# Node operations: offline outcomes mapped to the console design (#209, #214, #244)

This maps each screen in the #214 Super Admin fleet brief (and #244's
Operations section) to the synthetic fixtures that drive it and the offline
test that shows the behaviour is real. All data is simulator data, labelled
`is_simulator: true`. Nothing here is an implemented endpoint or a real node.

Fixtures:
- `test/fixtures/node-ops/fleet.json` is generated from the fixture chain by `node test/node-ops-fixtures.mjs --write`. It has thirteen endpoints, each with four **separate** dimensions (`transport`, `chain_verification`, `routing_eligibility`, `scoring_source`), plus `health` and the #209 metric fields. It also carries one `score_input_trace` naming the actual source of a published input.
- `test/fixtures/node-ops/operator-actions.json` holds the enrollment and maintenance actions. It records the source states (#204 vocabulary), the required permission (#292 names), proposed step-up flags, the invalid transitions, and one rehearsal walk: onboard → verify → shadow → canary → inspect a score → drain/disconnect → fall back → recover.

| Screen (#214 brief) | Fixtures | Backing offline test |
|---|---|---|
| Fleet overview | All of `fleet.json`. `sim-local-a`/`sim-local-a2` share `host:sim-local-a` (one failure domain); location and connection per record | `node-ops-fixtures`: vocabularies, one scoring source, shared failure domain |
| Register and verify | `sim-unprobed` (awaiting probe: `unknown`, null metrics), `sim-wrong` (reachable, `wrong_network`), `sim-cloud-lag` (lagging sync) | #215 outcome 2; #257 `awaiting_binding`/`blocked` statuses (`node-manifest`) |
| Node detail and score impact | `sim-dropped` (verified, then transport lost), `sim-divergent` (reachable, divergent, quarantined), `score_input_trace` (endpoint → checkpoint/hash → value) | #215 outcomes 1 and 3; `node-ops-fixtures` independence checks |
| Routing workbench | `sim-shadow` (healthy, ineligible by enrollment, never served), `sim-cloud-b` (eligible standby); actions `approve_canary`, `increase_allocation`, `roll_back`, `publish_routing_revision` | #258 is session 08's (PR #320); #215 outcome 1 (same-checkpoint parity) |
| Maintenance and incident recovery | `sim-cloud-b` as the independent spare, `sim-flaky` (unhealthy ⇒ ineligible), `sim-retired`; actions `start_drain`, `cancel_drain`, `failback`, `revoke_connector`, `rotate_credential`, `retire` | #259 `node-ha` scenarios; #215 outcomes 5 and 6 |
| Readiness and configuration | The #215 readiness report (`NODE_READINESS_OUT`) and the #257 manifest statuses | `node-acceptance`, `node-manifest` |

## Keyboard acceptance (desktop)

Each check below is a testable statement for the implementation, written against the fixtures above.

1. Every action in `operator-actions.json` can be reached and completed with the keyboard alone: Tab or Shift+Tab to the control, Enter or Space to open it. Focus order follows the visual order.
2. Opening an action moves focus into its confirmation. Focus stays trapped there until it closes. **Escape cancels with no change** and returns focus to the control that opened it.
3. The confirmation shows a before/after diff and the affected scope, and has a required reason field. It cannot be submitted while the reason is empty, and the error is announced.
4. An action whose `step_up` is `true` asks for step-up *inside* the same flow. An expired step-up returns the user to it without losing the reason they typed.
5. An action that is not allowed from the endpoint's state (see `invalid_transitions`) is not offered. If it is reached anyway, through a stale page or a concurrent change, it fails with a typed error. It is never treated as a silent no-op.
6. The four dimensions are separate, labelled fields read in a fixed order: reachability, chain, eligibility, score use. Colour is never the only signal.
7. An auditor sees every screen with no enabled action. An ordinary customer account gets no endpoint data at all.

## Mobile acceptance (390px)

1. Read-only incident triage: every action has `mobile_390: "read_only"`. No control that changes traffic, credentials or enrollment is rendered at 390px.
2. Each endpoint shows the four dimensions, `health`, last verified block and age, and fallback state, with no horizontal scrolling.
3. A source outage shows as reduced coverage or a withheld rating, never as a price or score of zero. A `null` metric reads "unknown", never "0".
4. Simulator data carries a visible label at both widths.

## Limits

- The step-up flags are **proposals** for the policy owners (#239, #240, #242).
- The screens, routes and handlers belong to the console implementation (#214, #244; session 08 for nodes).
- The fixture thresholds are not recommendations. #209 sets real values after baseline measurement.
