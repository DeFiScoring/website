# Node operations: design role map vs the #292 matrix (owner decision)

Status: **decided 2026-12-10 by the repository owner: keep #292 (option 1).**
The server keeps enforcing #292's `MATRIX` (`worker/lib/permissions.js`):
the infrastructure operator runs nodes, the owner governs. The nodes console
(#438) stays read-only for now and renders what the server returns; node
actions are rehearsed at API level (#359) until action UI is reconsidered
after router wiring. The #214 role map is a design input, not policy:
`node-ops-payloads` keeps reporting the 12 cells as observations.

## Where they differ

The #214 frame index role map (`test/fixtures/node-ops/design-role-map.json`,
transcribed by S13 for #427) is compared with #292 for every (action, role)
pair by `node test/node-ops-payloads.mjs`. In a tree that holds both #427's
payloads and #292's roles, it reports **12 cells** as observations, in three
themes:

| Theme | Cells | Design (#214) | #292 today |
|---|---|---|---|
| A. The owner operates nodes | 6: register/verify/shadow and retire (`registry.endpoint.update`), canary and allocation (`traffic.allocate`), roll back and quarantine (`endpoint.quarantine`), rotate or revoke a connector credential (`credentials.rotate`) | owner: allowed with step-up | owner: denied. The owner is deliberately narrow: roles, recovery and policy only, "not needed for day-to-day operation" (separation of duties, #239). |
| B. The owner reads node evidence | 1: `registry.read` | owner: yes | owner: denied (the owner has `audit.read` and `health.read`, not `registry.read`) |
| C. The infrastructure operator's reach | 5: canary and allocation, roll back, quarantine, credential rotation, retire | infra_operator: no | infra_operator: allowed (the role is defined as registry, credentials by reference, routing, allocation and quarantine) |

The auditor agrees everywhere (read only, no mutation).

## Options

1. **Keep #292.** The design's role map is updated so the operator runs nodes
   and the owner governs. There is no code change.
2. **Adopt the design.** The owner gains node mutations behind step-up, and the
   infrastructure operator is reduced to register/verify/shadow. Both are
   `MATRIX` edits in #292's file, plus `roles` and `admin-authz` test updates.
   This reverses #239's separation of duties.
3. **Split.** Theme B (owner read) is low risk on its own. A and C are decided
   together, because removing operator rights without granting them elsewhere
   leaves rollback and quarantine with no holder.

## Constraints whichever option is chosen

- Rollback and quarantine must keep at least one holder that does not need the
  owner. They are the incident controls.
- Step-up (#340, carried by #359) applies to whichever role mutates.
- The view follows the server's 403 and step-up responses and never infers a
  permission from the role name (`admin-nodes-view`, "a role denial … goes to
  the gate").

Reproduce: run `node test/node-ops-payloads.mjs` on a merge of #438 and #359
(0 conflicts). The 12 lines starting `OBS` are the cells above.
