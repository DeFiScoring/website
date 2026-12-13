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
| Roles | The node screens follow the design map (below). `support` gets no endpoint data. A customer account with no role is denied, and the console shows "Not found". Roles the frame does not list (`analyst`, `model_publisher`) take no node action. |

## Design role map: authoritative (owner decision 2026-12-10)

`test/fixtures/node-ops/design-role-map.json` transcribes the Readiness frame's role/action map. Each row names the #292 permission a route would check and the node actions it covers. Super Admin is #292's `owner`.

**The owner decided that the design is authoritative** (answer 1a on 2026-12-10). On 2026-12-13 the owner added that **publishing a routing revision and draining are Super Admin only**. Drain stays under "change allocation" (`traffic.allocate`). Publishing has its own row (`routing.publish`), because the frame has none.

What the screens offer:

| Role | Node detail and maintenance |
|---|---|
| Super Admin (`owner`) | every node action, each behind step-up, including drain and publishing a routing revision |
| Infrastructure operator | register, verify and start shadow only, behind step-up; no canary, allocation, drain, routing publish, rollback, quarantine, rotate or retire |
| Auditor | reads everything, takes no action |

These checks are **pass/fail** and need only the fixture, so they run on every base. Each offered action also carries `server_allows`, which is what #292 answers today, so a mismatch between the screen and the server is visible.

**#292 against the design.** With #292 present, every (action, role) pair is compared with `authorizeRoles`:
- A disagreement that the decision already resolved is listed in `pending_292_changes` and printed as `PEND`.
- Any other disagreement **fails** as new drift.
- A pending pair that now agrees prints `DONE`.
- `NODE_OPS_STRICT_ROLES=1` also fails on `PEND`. Use it once session 08 has changed #292.

At #359 `ab9a9ce` there are 14 pending changes for #292 (session 08):
- `owner` gains `registry.read`, `registry.endpoint.update`, `traffic.allocate`, `routing.publish`, `endpoint.quarantine` and `credentials.rotate`, all behind step-up.
- `infra_operator` loses `traffic.allocate`, `routing.publish`, `endpoint.quarantine` and `credentials.rotate`.
- Retire needs its own permission. The operator may register but not retire, and both share `registry.endpoint.update` today.

## Status

| Base | Result |
|---|---|
| This branch (#307's branch @ `63af343`) | 33/33. 3 checks are not applicable: #292 denial and `server_allows`, the #292 comparison, and #359 transitions. |
| The same, with #359 (`ab9a9ce`, which carries #292) merged locally | 39/39, with 14 `PEND`. Strict mode: 39/40. |

Breaks made in the real modules and the fixture, one at a time and reverted afterwards, were each caught:
- an expired probe counted as fresh;
- `simulator_in_production` removed;
- the auditor given `traffic.allocate` (new drift);
- node detail following #292 instead of the design;
- the operator given routing publish in the design map;
- a missing glossary entry.

The wording in the glossary is a **proposal**. The codes are the modules' own. The step-up policy (#242) and the screens belong to the console owners and session 08.
