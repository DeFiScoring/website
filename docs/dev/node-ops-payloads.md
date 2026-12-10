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

| Design frame (#214 frame index) | Assertion |
|---|---|
| Fleet overview, desktop | The four dimensions (transport, chain verification, routing eligibility, scoring source) are separate fields. Every health and eligibility code that the real modules produced across the four incidents has operator wording (`test/fixtures/node-ops/health-glossary.json`). A wrong-genesis node reads "connected, wrong network, ineligible", not one merged red. A simulator source is labelled and ineligible in production. |
| Fleet overview, 390px | The view is read-only: no action, even for the infrastructure operator. The four dimensions, health wording and fallback state are all present. |
| Node detail and score impact | Steady: current, traced to endpoint, version, block, checkpoint and revision. Stale: shown stale with its age. Outage: **withheld**, value `null`, never 0. A source that never verified reads "Unknown", and an expired probe reads "Unknown: no recent probe", never healthy. |
| Routing workbench | The actual provider-chain choice is the router's served endpoint, with provider and owner class. Owner-node coverage is shown per chain; a chain served by third parties only is worded as a gap. With no spare there is one primary, no standby, and the exclusions are worded. |
| Maintenance and incident recovery | The drain preview classes spares by failure domain. With no independent spare, the drain is `blocked_without_force` and says why. |
| Roles (#292) | `infra_operator` sees and acts. `auditor` sees, with no action and drain `not_permitted`. `owner` has no node action (#239 decision). `support` gets no endpoint data. `model_publisher` reads only. Every node action's permission exists in #292's catalogue. |

## Status

| Base | Result |
|---|---|
| This branch (#411 → #388 @ `a458767`) | 25/25. 2 checks not applicable: #292 roles and #359 transitions are absent. |
| The same, with #359 (`c5bd82e`, which carries #292) merged locally | 33/33. |

Several breaks were made in the real modules and fixture, one at a time and reverted afterwards. Each was caught:
- an expired probe counted as fresh;
- `simulator_in_production` removed;
- the auditor given `traffic.allocate`;
- a missing glossary entry.

The wording in the glossary is a **proposal**. The codes are the modules' own. The step-up policy (#242) and the screens belong to the console owners and session 08.
