# Node operator screens: payloads from the real modules (#209, #214, #244)

`test/sim/ops-payloads.mjs` builds the payloads the node screens would be given. It does this by running session 08's actual modules over the #206 journey fixture (`test/sim/scenarios/node-journey.mjs`):

- registry and `routability` (#204);
- `probeEndpoint`, `adminHealthView` and `freshness` (#209);
- the checkpointer (#208);
- `resolveEffective` and the policy router (#258);
- `traceInput` and `ownerAdapterGaps` (#388);
- when present on the base, `authorizeRoles` (#292) and `TRANSITIONS` (#359).

Rendering stays with the console owners.

## CLI runner

```bash
node test/node-ops-payloads.mjs --print fleet --role auditor --width 390
```

```bash
node test/node-ops-payloads.mjs --print node --endpoint OWN --role auditor
```

```bash
node test/node-ops-payloads.mjs --print routing --variant no_spare
```

```bash
node test/node-ops-payloads.mjs --print maintenance --endpoint INC --variant no_spare
```

```bash
node test/node-ops-payloads.mjs --print score --variant outage
```

Each variant stages one incident:
- `steady`: INC primary, OWN canary, SB standby.
- `no_spare`: OWN and SB quarantined.
- `outage`: every source disconnected.
- `stale`: the clock is past the freshness budget.

Running with `NODE_OPS_PAYLOADS_OUT=<dir>` writes every payload as JSON.

## What the acceptance run asserts (`node test/node-ops-payloads.mjs`)

Frame names below refer to the frame index posted on #214 (Claude Design canvas, 2026-12-09). The designs are drawn but not built.

| Design frame (#214 frame index) | Assertion |
|---|---|
| Fleet overview, desktop | The four dimensions (transport, chain verification, routing eligibility, scoring source) are separate fields. Every health and eligibility code that the real modules produced across the four incidents has operator wording (`test/fixtures/node-ops/health-glossary.json`). A wrong-genesis node reads "connected, wrong network, ineligible", not one merged red. A simulator source is labelled and ineligible in production. |
| Fleet, every role | The Fleet is **read-only for every role**, per the owner's decision of 2026-12-09. Actions live on Node detail. |
| Node detail, desktop | The infrastructure operator gets node actions, each with its #292 permission. The auditor sees no action and reads "You can inspect but not change routing." |
| Fleet and Node detail, 390px | Read-only triage: no action, even for the infrastructure operator. The four dimensions, health wording and fallback state are present. |
| Node detail and score impact | Steady: current, traced to endpoint, version, block, checkpoint and revision. Stale: shown stale with its age. Outage: **withheld**, value `null`, never 0. A source that never verified reads "Unknown", and an expired probe reads "Unknown: no recent probe", never healthy. |
| Routing workbench | The actual provider-chain choice is the router's served endpoint, with provider and owner class. Owner-node coverage is shown per chain; a chain served by third parties only is worded as a gap. With no spare there is one primary, no standby, and the exclusions are worded. |
| Maintenance and incident recovery | The drain preview classes spares by failure domain. With no independent spare, the drain is `blocked_without_force` and says why. |
| Roles (#292) | `support` gets no endpoint data. `model_publisher` reads only. A customer account with no role is denied, and the console shows "Not found". The auditor's drain is `not_permitted`. |

## Design role map vs #292: recorded, not decided

`test/fixtures/node-ops/design-role-map.json` transcribes the Readiness frame's role/action map, with each action mapped to the #292 permission a route would check. The run compares it with `authorizeRoles` for owner, infrastructure operator and auditor. It prints each disagreement as an `OBS` line and asserts neither side. At #359 `c5bd82e` there are **12 disagreements**, and they all have the same cause:
- The design gives approve canary, change allocation, roll back, quarantine, credential rotation and retire to **Super Admin only**, which is the owner.
- #292 gives those permissions to `infra_operator` and none of them to `owner`. In #292 the owner is not a day-to-day role (#239).

This is an owner decision, recorded on #214 and #292.

## Status

| Base | Result |
|---|---|
| This branch (#411 → #388 @ `a458767`) | 26/26. 3 checks not applicable: #292 roles, the role-map comparison and #359 transitions are absent. |
| The same, with #359 (`c5bd82e`, which carries #292) merged locally | 34/34, with 12 `OBS` lines for the role map. |

Several breaks were made in the real modules and fixture, one at a time and reverted afterwards. Each was caught:
- an expired probe counted as fresh;
- `simulator_in_production` removed;
- the auditor given `traffic.allocate`;
- a missing glossary entry.

The wording in the glossary is a **proposal**. The codes are the modules' own. The step-up policy (#242) and the screens belong to the console owners and session 08.
