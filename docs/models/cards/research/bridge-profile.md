# Research card: bridge dependency profile · dependency-profiles@0.1.0-draft

**Issue:** #521 (parent #113). **Status:** `draft` research card. Fixture-only. **Not reviewed:** review by risk research is an owner action.
- Reference functions: [`worker/lib/dependency-profiles.js`](../../../../worker/lib/dependency-profiles.js).
- Tests: [`test/dependency-profiles.mjs`](../../../../test/dependency-profiles.mjs).
- Companion: [oracle profile](oracle-profile.md).

A bridge profile is a set of dated facts and findings about one bridge and what rests on it. **It is not a rating** until it passes the #186 gate. It carries no score, band or severity, and no probability of compromise is given.

## What a profile holds

### Facts

Each fact is read from dated observations `{ key, value, as_of, source, evidence_id }`.
- Only observations at or before the evaluation time are visible.
- The latest date decides.
- A fact's state is `value`, `none` (a recorded absence, such as no rate limit), `unknown` (nothing observed), `stale` (older than its age limit) or `conflicting` (two sources disagree at the latest date, in either order). The order of keys inside a value does not matter.
- An observation with no value records nothing.

| Fact | Unit | Evidence type (#194) | Source class | Availability |
|---|---|---|---|---|
| `verification_design` | enum: external_validators \| optimistic \| light_client \| validity_proof \| native_burn_mint \| custodial | `issuer_disclosure` | project_documentation | M2-external |
| `verifier_set` | list of verifier entity ids + reviewed independence statement | `curated_research` | steward_review | M2-external |
| `signing_threshold` | m-of-n (two integers) | `chain_state` | contract_read | M2-external |
| `upgrade_authority` | holder type (eoa \| multisig \| governance \| timelock) + delay in seconds | `chain_state` | contract_read | M2-external |
| `pause_authority` | holder type + delay in seconds | `chain_state` | contract_read | M2-external |
| `rate_limit` | amount per period (token units), or none | `chain_state` | contract_read | M2-external |
| `withdrawal_delay` | seconds | `chain_state` | contract_read | M2-external |
| `escrowed_supply` | token units of the canonical asset | `chain_state` | contract_read | M2-external |
| `minted_supply` | token units of the representation | `chain_state` | contract_read | M2-external |
| `source_finality_assumption` | blocks or seconds, with the network's finality rule | `issuer_disclosure` | project_documentation | M2-external |
| `recorded_loss_events` | list of loss-event ids (#507) | `curated_research` | loss_event_record | M2-external |

- `escrowed_supply` and `minted_supply` are per representation, and are compared by `reconcileBacking()`.
- `verifier_set` independence is a reviewed statement (`curated_research`). It is never inferred from a count of signers.
- **No M2 fact needs an owner-operated node.** Contract reads go through the existing public read path, under the #114 and #195 rules for its source. Any fact that would need one is tagged `later-first-party`.

### Profile states

| State | Rule |
|---|---|
| `withheld` | no fact observed |
| `draft` | any fact is `unknown`, `stale` or `conflicting` |
| `facts-only` | every fact is `value` or `none` |
| `gate-passed` | only when #186's recorded outcome is passed; this module never decides it |

## Bridge exposure

`bridgeExposure(view, bridge_id, caps, { as_of, contract_balance })` adds up the total value of all representations resting on the bridge.

- **Which representations.** The representations are the subjects with a current `depends_on` edge, `dependency_type: bridge`, to the bridge, in the #517 as-of view. Each counts once, however many edges or observations it has. Closed and disputed edges are not followed.
- **Values.** Values are capitalization observations (#111). For each representation, its latest observation at or before `as_of` is used. Different values at that date are `conflicting`, and neither is picked. A negative value is not a value. A representation without one value is listed under `unpriced`, and the unpriced share is shown by count, because its value is unknown.
- **Contract balance.** The bridge contract balance is shown beside the total. Neither is derived from the other.
- **Backing.** `reconcileBacking({ escrowed, minted })` returns `unreconciled`, with the gap, when escrow is below minted supply (the #164 state). A negative supply is `unknown`.

**Fixture.** Two priced representations on one bridge (1000 and 250.5) give 1250.5. A third representation is unpriced, so the unpriced share by count is 0.333333333333. An asset on another bridge is not counted. An escrow of 990 against 1000 minted gives `unreconciled` with a gap of 10.

## Failure paths, in words

`failurePaths()` holds the paths as data: `{ condition, limits_damage, recovery_depends_on, evidence_id }`.
- Each path cites an evidence item or is marked `not evidenced`.
- A path may not carry a field naming a probability, likelihood, chance, score or rating, or state a probability in its words; such a path is refused. The same fields are refused inside an observed fact.
- Manipulation-cost analysis appears only as a feasibility note tagged `later-first-party`. An untagged path about manipulation is refused.

Paths every bridge profile is expected to state. This card describes no particular bridge, so all four are `not evidenced` here; a profile replaces the mark with its own evidence item:
1. The signing threshold of the verifier set signs a forged message. What limits the damage: rate limits and withdrawal delay. What recovery depends on: the operator's or governance's discretion. *(not evidenced)*
2. An upgrade replaces the escrow or minting logic. What limits the damage: the upgrade delay and who holds the upgrade authority. *(not evidenced)*
3. The source network reorganises past the bridge's finality assumption. *(not evidenced)*
4. A pause freezes funds in transit. What recovery depends on: who holds the pause authority. *(not evidenced)*

## Critical findings

`criticalFindings()` reports facts that **qualify dependents' status rather than being blended** into a number. For a bridge this is `backing_unreconciled`, per representation, with its gap. The mechanism that applies a finding to dependents is owned by #178 and #184. This module only reports it, with `blended: false`.

## How consumers would read a profile

Formulas change only through a #185 model version.
- **#191 (derivative and bridged positions):** the bridge factor would read `verification_design`, `signing_threshold`, `recorded_loss_events` and `backing_unreconciled` from the profile instead of constants.
- **#189 (stablecoins):** a bridged stablecoin's representation reads `backing_unreconciled` as a qualifying condition.
- **Protocol track (#505):** a protocol whose deployment depends on a bridge reads the profile state through its dependency edge.

## Constants this would replace (through #185)

These are in `worker/lib/class-derivative.js`, in the bridge factor of the derivative-position model:
- `P.bridge.security_model_severity[security_model]`: one constant per security model (four values);
- `P.bridge.unremediated_severity` and `P.bridge.remediated_severity`: incident constants within `incident_lookback_days`;
- `P.bridge.few_signers_severity` below `min_signers`: the few-signers constant.

The bridge factor's severity is the maximum of the three. A replacement would read the profile's facts and its critical findings. The change is a #185 model version with its own fixtures. Nothing here changes it.

## Subject type

Bridges are not a subject type today (`worker/lib/subject.js`). A `bridge` subject type, or the use of entity ids (`ent_`) as today in the #517 edges, is proposed to #156. That is an owner decision.

## Out of scope

Edge storage (#517), collectors (#182, #115), monitoring the platform's own sources (#201), alert rules (#227), configuration-change events (protocol batch), and choosing or paying for a source (#195).

## Change history

- 0.1.0-draft (2026-12-15): facts, exposure, backing reconciliation, failure paths and critical findings. Reference functions and synthetic fixtures only.
- 2026-12-23: two values for one date no longer depend on the order they arrive in, an observation without a value is ignored instead of failing, and a negative supply is `unknown` (#521).
- 2026-12-25: the listed failure paths carry their evidence mark, and no probability may be stated in a path's words or inside a fact (#521).
